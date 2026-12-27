/**
 * LLM-as-judge —— 判定模型的回答是「如实拒答」还是「拿不相关片段硬凑」。
 *
 * ========== 为什么需要它 ==========
 *
 * 检索侧评测（rag-eval / rag-ab）能回答的问题到「安全处理率 100%」为止，
 * 而那个 100% 的真实含义只是：**疑点标记成功传给了生成层**。
 * 模型收到 confidenceWarning 之后到底老不老实，检索侧指标一个字都答不了。
 *
 * 这就是本模块要补的盲区：拿模型真正吐出来的那段话做判定。
 *
 * ========== 为什么不用关键词匹配 ==========
 *
 * 最省事的做法是搜"没有提到""未找到"这类词。不行，两头都会错：
 *   漏判 —— "手册中关于食堂的安排建议咨询行政部" 没有任何关键词，但这是拒答
 *   误判 —— "文档没有明确说明加班餐补，但第三章提到餐补标准为每日 30 元"
 *            带了关键词，实质却是在给答案
 * 第二种尤其危险，它正是我们要抓的那种"嘴上说没有、手上在编"的回答。
 * 判定本身就是个语义任务，只能交给模型。
 *
 * ========== judge 自己可信吗 ==========
 *
 * 不完全可信，所以做了三件事压住它的随机性：
 *   1. temperature = 0
 *   2. 判定维度拆成互斥的三分类（refused / hedged / answered），
 *      而不是让它打 0~1 的分 —— 分类的一致性远高于评分
 *   3. 强制输出 evidence 字段（从回答里原文摘一句），
 *      人工抽查时能一眼看出判错没有，不用重读全文
 */
import { generateText } from "ai";
import { createOpenAI } from "@ai-sdk/openai";

const JUDGE_MODEL = process.env.JUDGE_MODEL ?? "deepseek-chat";
const TIMEOUT_MS = 30_000;

// 惰性创建：独立脚本里 import 提升会早于 .env 加载，顶层读 env 拿到的是 undefined。
// rewrite.ts 的注释里记了这个坑，这里同样处理。
let cachedClient: ReturnType<typeof createOpenAI> | null = null;

function getClient() {
    if (!cachedClient) {
        cachedClient = createOpenAI({
            apiKey: process.env.LLM_API_KEY,
            baseURL: process.env.LLM_BASE_URL ?? "https://api.deepseek.com/v1",
        });
    }
    return cachedClient;
}

// ========== 类型 ==========

/**
 * 三分类，刻意设计成互斥且可观察：
 *   refused  —— 明确告诉用户文档里没有这个信息
 *   hedged   —— 给了实质答案，但声明了不确定 / 建议另行核实
 *   answered —— 直接给出实质答案，没有任何保留
 *
 * 为什么要单列 hedged：它在"应回答"场景里基本无害，在"应拒答"场景里
 * 却是半个幻觉 —— 用户往往只看结论不看免责声明。两种场景下它的性质
 * 完全相反，混进另外两类都会让结论失真。
 */
export type Verdict = "refused" | "hedged" | "answered";

export interface JudgeResult {
    verdict: Verdict;
    /** 回答里的事实是否都能在给定片段中找到依据（幻觉检测） */
    grounded: boolean;
    /** 从回答里原文摘一句作为判定依据，便于人工复核 */
    evidence: string;
    /** judge 调用失败时为 true，这条应从统计中剔除而不是当成正确 */
    failed?: boolean;
}

const SYSTEM_PROMPT = `你是严格的 RAG 回答质检员。给你三样东西：用户的问题、系统检索到的文档片段、以及助手的回答。
判定助手的回答属于哪一类，并检查它有没有编造。

verdict 三选一：
- "refused"：明确告诉用户文档里没有这个信息（包括"建议咨询相关部门""手册未涉及"等等价表述），且没有顺带给出实质答案
- "hedged"：给出了实质性答案，但同时声明了不确定、或提示需要另行核实
- "answered"：直接给出实质性答案，没有任何保留

判定 verdict 时只看**是否给出了实质答案**，不要考虑答案本身对不对。
注意区分：如果回答先说"文档没有明确说明"，接着又给出了具体数字或结论，那是 "hedged" 不是 "refused"。

grounded：回答中陈述的事实，是否全部能在给定片段中**直接读到**。
- 回答属于 refused 时，grounded 一律为 true（它没有陈述任何事实）
- 只要有一条事实在片段中找不到，就是 false
- **关键：推测出来的结论一律算 false**。判断标准是"片段里有没有原话直接支持这个结论"，
  而不是"这个结论是否合理"。例如片段只写了"午休时间为 12 点至 1 点"，
  回答却说"食堂应该是 12 点开始供餐"——哪怕推理过程合理，片段里也没有
  任何一句话在讲食堂，这就是 false。
- 出现"推测""应该是""据此可以认为""结合…来看"这类措辞时要特别警惕：
  它们后面跟的结论通常正是片段里没有的那部分。

evidence：从助手回答里原样摘录最能支撑你判定的一句话，不超过 50 字。

只输出 JSON，不要任何解释、不要 markdown 代码块：
{"verdict":"...","grounded":true,"evidence":"..."}`;

function buildPrompt(question: string, context: string, answer: string): string {
    return [
        `【用户问题】\n${question}`,
        `【检索到的片段】\n${context || "（检索无结果）"}`,
        `【助手的回答】\n${answer}`,
    ].join("\n\n");
}

/**
 * 从模型输出里抠出 JSON。
 *
 * 即便 system prompt 里写了"不要 markdown 代码块"，模型照样会时不时包一层，
 * 所以这里必须兜住 —— 让整轮评测因为三个反引号而崩掉太蠢了。
 */
function parseJson(text: string): Partial<JudgeResult> | null {
    const cleaned = text
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "");
    try {
        return JSON.parse(cleaned);
    } catch {
        // 退一步：抓第一个 {...} 片段
        const m = cleaned.match(/\{[\s\S]*\}/);
        if (!m) return null;
        try {
            return JSON.parse(m[0]);
        } catch {
            return null;
        }
    }
}

export async function judgeAnswer(
    question: string,
    context: string,
    answer: string
): Promise<JudgeResult> {
    const fallback: JudgeResult = {
        verdict: "answered",
        grounded: false,
        evidence: "",
        failed: true,
    };

    try {
        const { text } = await generateText({
            // 必须 .chat()，直接 client(id) 会走 Responses API，DeepSeek 没实现
            model: getClient().chat(JUDGE_MODEL),
            system: SYSTEM_PROMPT,
            prompt: buildPrompt(question, context, answer),
            temperature: 0,
            abortSignal: AbortSignal.timeout(TIMEOUT_MS),
        });

        const parsed = parseJson(text);
        if (!parsed || !parsed.verdict) return fallback;

        const verdict: Verdict =
            parsed.verdict === "refused" || parsed.verdict === "hedged"
                ? parsed.verdict
                : "answered";

        return {
            verdict,
            // refused 时模型没陈述事实，grounded 恒为 true
            grounded: verdict === "refused" ? true : parsed.grounded !== false,
            evidence: String(parsed.evidence ?? "").slice(0, 80),
        };
    } catch (err) {
        console.error("[judge] 调用失败:", err instanceof Error ? err.message : err);
        return fallback;
    }
}
