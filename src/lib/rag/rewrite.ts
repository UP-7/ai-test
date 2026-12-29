/**
 * 查询改写（RAG 阶段 4）
 *
 * 解决的是检索里最常见、也最致命的一类失败：**用户的问题不能直接拿去检索**。
 *
 *   用户：「这份手册讲了什么？」→ 之后追问「那退款呢？」
 *   直接拿"那退款呢"去检索：3 个字，没有任何上下文，BM25 和向量都抓不准。
 *
 * 两件事：
 *   1. **指代消解**：结合最近几轮对话，把"那个""它""上面说的"还原成具体实体，
 *      输出一个能独立成立的问句。
 *   2. **Multi-Query**：再派生 1~2 个换了说法的查询。中文同一概念说法太多
 *      （"退款" / "退货退费" / "申请退钱"），多路召回再融合比单路稳得多。
 *
 * 成本控制：改写走一次小模型调用，限制输出 token、8 秒超时、失败就用原问题。
 * 宁可不改写，也不能让用户多等。
 */
import { createOpenAI } from "@ai-sdk/openai";
import { trackedGenerateText } from "@/lib/usage/track";

// ========== 配置 ==========

/**
 * 改写用的模型可以和主对话模型不同 —— 这是个纯结构化的小任务，
 * 用便宜快的模型更合适，没必要占用主模型的上下文和费用。
 */
/**
 * 惰性创建 client，不在模块顶层。
 *
 * 顶层 `createOpenAI({ apiKey: process.env.X })` 有个隐患：它在模块被 import
 * 的瞬间就读环境变量。Next.js 里没问题（env 先于代码加载），但独立脚本里
 * import 是提升的 —— 手动加载 .env 的代码还没跑，这里已经拿到 undefined 了。
 * 惰性化之后，env 什么时候就绪都不影响。
 */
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

const REWRITE_MODEL =
    process.env.LLM_REWRITE_MODEL ?? process.env.LLM_MODEL ?? "deepseek-chat";

/** 改写超时：超过就用原问题，别让用户干等 */
const TIMEOUT_MS = 8_000;

/** 参与指代消解的最近对话轮数 */
const HISTORY_TURNS = 4;

/** 单条历史消息截断长度（防止把长回答全塞进 prompt） */
const HISTORY_CHARS = 300;

/** 最多产出几个检索查询（含消解后的主查询） */
const MAX_QUERIES = 3;

/** 短于这个长度的问题一定要改写（大概率是追问） */
const ALWAYS_REWRITE_UNDER = 15;

// ========== 类型 ==========

export interface RewriteResult {
    /** 实际用于检索的查询列表，第一个是主查询 */
    queries: string[];
    /** 是否真的调用了模型 */
    rewritten: boolean;
}

export interface HistoryTurn {
    role: "user" | "assistant";
    text: string;
}

// ========== Prompt ==========

const SYSTEM_PROMPT = `你是检索查询改写器。把用户的问题改写成适合在文档库里做关键词和语义检索的查询。

规则：
1. 结合对话历史，把代词和省略（"那个""它""上面说的""那退款呢"）还原成完整、能独立理解的问句。
2. 再给出 1-2 个换用不同说法的等价查询，覆盖同义表达（例如"退款"也可能写作"退货退费""申请退钱"）。
3. 每个查询都要简短（不超过 20 个字），只保留检索有用的名词和动词，去掉"请问""帮我看看""是什么意思"这类废话。
4. 不要回答问题本身，不要解释，不要编造文档里可能不存在的专有名词。

严格只输出 JSON，不要加 markdown 代码块：
{"queries": ["主查询", "等价查询1", "等价查询2"]}`;

function buildUserPrompt(question: string, history: HistoryTurn[]): string {
    if (history.length === 0) return `当前问题：${question}`;

    const lines = history.map(
        (h) => `${h.role === "user" ? "用户" : "助手"}：${h.text.slice(0, HISTORY_CHARS)}`
    );
    return `对话历史：\n${lines.join("\n")}\n\n当前问题：${question}`;
}

// ========== 解析 ==========

/**
 * 从模型输出里抠出 queries。
 * 模型经常不听话地包一层 ```json，或者在 JSON 前后加一句说明，
 * 所以先剥 code fence，再退化为"取第一个 {...}"。
 */
function parseQueries(raw: string): string[] {
    let text = raw.trim();

    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text);
    if (fence) text = fence[1].trim();

    if (!text.startsWith("{")) {
        const start = text.indexOf("{");
        const end = text.lastIndexOf("}");
        if (start === -1 || end <= start) return [];
        text = text.slice(start, end + 1);
    }

    try {
        const parsed = JSON.parse(text) as { queries?: unknown };
        if (!Array.isArray(parsed.queries)) return [];

        return parsed.queries
            .filter((q): q is string => typeof q === "string")
            .map((q) => q.trim())
            .filter((q) => q.length >= 2 && q.length <= 60);
    } catch {
        return [];
    }
}

// ========== 对外入口 ==========

/** 从完整对话里取出最近几轮纯文本，供改写使用 */
export function toHistoryTurns(
    messages: Array<{ role: string; parts?: unknown }>
): HistoryTurn[] {
    const turns: HistoryTurn[] = [];

    for (const m of messages) {
        if (m.role !== "user" && m.role !== "assistant") continue;

        const parts = (m.parts ?? []) as Array<{ type?: string; text?: string }>;
        const text = parts
            .filter((p) => p?.type === "text" && typeof p.text === "string")
            .map((p) => p.text as string)
            .join("\n")
            .trim();

        if (text) turns.push({ role: m.role, text });
    }

    return turns.slice(-HISTORY_TURNS);
}

/**
 * 改写查询。
 *
 * 任何失败路径都返回 `{ queries: [原问题], rewritten: false }` ——
 * 检索能降级跑，但绝不能因为改写失败而中断。
 */
export async function rewriteQuery(
    question: string,
    history: HistoryTurn[] = []
): Promise<RewriteResult> {
    const original = question.trim();
    const fallback: RewriteResult = { queries: [original], rewritten: false };

    if (!original) return { queries: [], rewritten: false };

    // 问题够长、又没有历史可参考时，改写的收益很小，省掉这次调用
    if (history.length === 0 && original.length >= ALWAYS_REWRITE_UNDER * 2) {
        return fallback;
    }

    try {
        // 记账的另一个收益在这里特别明显：这个调用点曾经因为漏了 .chat()
        // 而**每次都失败并静默降级**，功能等于从未生效。有了 ok=0 的落库，
        // 这类"降级太干净以至于无人察觉"的故障能在报表里直接看见失败率。
        const { text } = await trackedGenerateText(
            { kind: 'rewrite', model: REWRITE_MODEL },
            {
                // 必须是 .chat(...)：直接 client(id) 会走 OpenAI 的 Responses API，
                // 而 DeepSeek 只实现了 Chat Completions。项目里其余 5 处调用都用的
                // .chat()，这里漏了 —— 后果是改写每次都失败后静默降级，
                // 功能等于从未生效过，而且因为降级太干净完全没暴露。
                model: getClient().chat(REWRITE_MODEL),
                system: SYSTEM_PROMPT,
                prompt: buildUserPrompt(original, history),
                temperature: 0,
                maxOutputTokens: 200,
                abortSignal: AbortSignal.timeout(TIMEOUT_MS),
            }
        );

        const queries = parseQueries(text);
        if (queries.length === 0) return fallback;

        // 始终把原问题也留在候选里：改写有可能把关键术语改丢，
        // 多一路原文召回当保险，成本只是一次额外的 BM25。
        const merged: string[] = [];
        const seen = new Set<string>();
        for (const q of [...queries, original]) {
            const key = q.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(q);
            if (merged.length >= MAX_QUERIES + 1) break;
        }

        return { queries: merged, rewritten: true };
    } catch (err) {
        console.warn("[rag/rewrite] 改写失败，使用原问题:", err);
        return fallback;
    }
}
