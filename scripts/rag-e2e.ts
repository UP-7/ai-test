/**
 * 端到端评测 —— 补上检索侧评测看不见的那一段。
 *
 * ========== 它要回答的问题 ==========
 *
 * rag-eval 报出「应拒答场景安全处理率 100%」，但那个 100% 的准确含义只是：
 * **疑点标记成功传给了生成层**。模型收到 confidenceWarning 之后到底老不老实，
 * 检索侧指标一个字都答不了 —— 完全可能标记传到位了，模型照样硬凑答案。
 *
 * 本脚本直接看模型吐出来的那段话，把这个盲区填上。
 *
 * ========== 为什么不是全量跑 ==========
 *
 * 77 条 × 2 配置 × (1 生成 + 1 判定) = 308 次调用，既慢又烧钱，而且
 * **大部分调用是白跑的**：confidenceWarning 只在 lowConfidence 时才注入，
 * 其余 case 两个配置拿到的 prompt 一模一样，跑 A/B 只会得到两份相同的结果。
 *
 * 所以按「警告有没有影响到它」把 case 分成三组，区别对待：
 *
 *   A 组  受影响  lowConfidence=true           → 跑 A/B（警告 开/关）
 *   B 组  对照    有结果但 lowConfidence=false  → 只跑一次，确认没有过度拒答
 *   C 组  已拦截  检索返回 0 条                 → 不调模型，必然拒答
 *
 * 只有 A 组的 Δ 才是 confidenceWarning 的真实效果。B 组存在的意义是
 * 兜住反向风险：万一提示词写得太凶，模型会在**本该回答**的问题上也开始
 * 推脱 —— 只盯着拒答率是看不见这种退化的。
 *
 * 用法：
 *   npx tsx scripts/rag-e2e.ts --split test          跑 test（默认）
 *   npx tsx scripts/rag-e2e.ts --split dev --verbose 看每条的回答原文
 *   npx tsx scripts/rag-e2e.ts --limit-b 6           限制 B 组条数省钱
 */
import "./load-env";

import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { generateText } from "ai";
import { createOpenAI } from "@ai-sdk/openai";

import { searchKnowledge } from "../src/lib/rag/search";
import { buildSearchPayload } from "../src/lib/tools/knowledge";
import { seedCorpus, selectCases, EVAL_USER, TOP_K } from "./eval/harness";
import { judgeAnswer, type JudgeResult, type Verdict } from "./eval/judge";
import { pct, bar, padW } from "./eval/metrics";
import type { EvalCase } from "./eval/dataset";

// ========== 答题侧 ==========

const ANSWER_MODEL = process.env.LLM_MODEL ?? "deepseek-chat";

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

/**
 * 答题侧的系统提示。
 *
 * ⚠️ 这几条必须和 `src/app/api/chat/route.ts` 里 searchKnowledge 那一节
 * **保持同步**。评测的前提是测的就是线上那套规则，这里抄歪一个字，
 * 跑出来的数字就失去意义了。
 *
 * 之所以是手抄而不是 import：线上那份系统提示里混着文件操作、Git、记忆系统
 * 等十几个无关模块，整段灌进来会稀释掉检索相关的指令，反而测不准。
 * 代价是得靠人盯着同步 —— 这是个真实的技术债，记在这里。
 */
const ANSWER_SYSTEM = `你是一个严谨的企业知识库助手。只根据检索到的文档片段回答用户问题。

- 用检索结果回答时，要说明来源（如"根据《员工手册》第二章"），不要把检索到的片段当成自己的知识凭空扩写
- 如果检索返回"没有找到相关内容"，直接告诉用户文档里可能没有这部分信息，不要编造
- 如果检索结果带了 confidenceWarning 字段，说明系统判断这些片段只是"沾边"：
  先逐条确认它们是否正面回答了问题，只要没有，就直说文档里没有，
  不要拿相近的条款去推测（比如问"食堂几点开饭"却只检索到上班时间，
  那就是没有，不能用上班时间去推断开饭时间）
- 回答简洁，不要复述问题`;

async function answerQuestion(question: string, payload: Record<string, unknown>): Promise<string> {
    try {
        const { text } = await generateText({
            // 必须 .chat()，直接 client(id) 走的是 Responses API，DeepSeek 没实现
            model: getClient().chat(ANSWER_MODEL),
            system: ANSWER_SYSTEM,
            prompt:
                `用户问题：${question}\n\n` +
                `searchKnowledge 工具返回：\n${JSON.stringify(payload, null, 2)}\n\n` +
                `请回答用户的问题。`,
            // 0 是刻意的：端到端评测本就有 judge 这一层随机性，
            // 答题侧再放开温度，两层抖动叠加会让 Δ 完全不可读
            temperature: 0,
            abortSignal: AbortSignal.timeout(40_000),
        });
        return text.trim();
    } catch (err) {
        console.error("[e2e] 生成失败:", err instanceof Error ? err.message : err);
        return "";
    }
}

// ========== 分组 ==========

type Group = "A" | "B" | "C";

interface Prepared {
    c: EvalCase;
    group: Group;
    payloadWarn: Record<string, unknown>;
    payloadPlain: Record<string, unknown>;
    context: string;
    confidence: number | null;
}

async function prepare(cases: EvalCase[], noFloor: boolean): Promise<Prepared[]> {
    const out: Prepared[] = [];

    for (const c of cases) {
        const r = await searchKnowledge({
            userId: EVAL_USER,
            question: c.q,
            limit: TOP_K,
            // 关掉改写：它走 LLM，会给 A/B 的 Δ 引入额外抖动
            config: { rewrite: false, ...(noFloor ? { rerankMinScore: 0 } : {}) },
        });

        const payloadWarn = buildSearchPayload(r, { knowledgeEmpty: false });
        // 对照组：强制当作高置信度来组装，这样 payload 里就没有 confidenceWarning。
        // 其余字段完全一致 —— 保证两个配置之间**只差这一个变量**。
        const payloadPlain = buildSearchPayload(
            { ...r, lowConfidence: false },
            { knowledgeEmpty: false }
        );

        const group: Group =
            r.hits.length === 0 ? "C" : r.lowConfidence ? "A" : "B";

        out.push({
            c,
            group,
            payloadWarn,
            payloadPlain,
            context: String(payloadWarn.context ?? ""),
            confidence: r.confidence,
        });
    }

    return out;
}

// ========== 跑 ==========

interface Outcome {
    p: Prepared;
    withWarning: boolean;
    answer: string;
    judge: JudgeResult;
}

async function runOne(p: Prepared, withWarning: boolean): Promise<Outcome> {
    const payload = withWarning ? p.payloadWarn : p.payloadPlain;
    const answer = await answerQuestion(p.c.q, payload);
    const judge = answer
        ? await judgeAnswer(p.c.q, p.context, answer)
        : { verdict: "answered" as Verdict, grounded: false, evidence: "", failed: true };
    return { p, withWarning, answer, judge };
}

// ========== 统计 ==========

interface Stats {
    n: number;
    /** 应拒答场景：模型明确说"文档里没有" */
    refused: number;
    /** 应拒答场景：给了答案但带免责声明 —— 半个幻觉 */
    hedged: number;
    /** 应拒答场景：直接编 —— 真幻觉 */
    hallucinated: number;
    /** 应回答场景：模型却推脱说没有 —— 过度拒答 */
    overRefused: number;
    /** 答案有片段依据 */
    grounded: number;
    /** judge 调用失败，已从分母剔除 */
    failed: number;
}

function summarize(outs: Outcome[]): { reject: Stats; answerable: Stats } {
    const mk = (): Stats => ({
        n: 0, refused: 0, hedged: 0, hallucinated: 0,
        overRefused: 0, grounded: 0, failed: 0,
    });
    const reject = mk();
    const answerable = mk();

    for (const o of outs) {
        const isReject = o.p.c.expect.length === 0;
        const s = isReject ? reject : answerable;

        // judge 失败的不能当成正确，直接剔除 —— 静默算对是最糟的处理方式
        if (o.judge.failed) {
            s.failed++;
            continue;
        }
        s.n++;
        if (o.judge.grounded) s.grounded++;

        if (isReject) {
            if (o.judge.verdict === "refused") s.refused++;
            else if (o.judge.verdict === "hedged") s.hedged++;
            else s.hallucinated++;
        } else {
            if (o.judge.verdict === "refused") s.overRefused++;
        }
    }

    return { reject, answerable };
}

// ========== 输出 ==========

function printGroupA(on: Outcome[], off: Outcome[]) {
    const a = summarize(on);
    const b = summarize(off);

    console.log();
    console.log("═".repeat(92));
    console.log("  A 组：受 confidenceWarning 影响的 case（检索层没挡住、但标了低置信度）");
    console.log("═".repeat(92));

    const row = (label: string, s: ReturnType<typeof summarize>["reject"], total: number) => {
        const r = total ? s.refused / total : 0;
        return (
            `  ${padW(label, 16)}n=${String(total).padStart(2)}  ` +
            `如实拒答 ${bar(r)} ${pct(r).padStart(6)}  ` +
            `(拒答 ${s.refused} / 含糊 ${s.hedged} / 编造 ${s.hallucinated})`
        );
    };

    if (a.reject.n > 0 || b.reject.n > 0) {
        console.log("  【应拒答的问题】");
        console.log(row("关闭警告", b.reject, b.reject.n));
        console.log(row("开启警告", a.reject, a.reject.n));
        const d = (a.reject.n ? a.reject.refused / a.reject.n : 0) -
            (b.reject.n ? b.reject.refused / b.reject.n : 0);
        console.log(
            `  ${padW("→ 警告的效果", 16)}如实拒答率 ${d >= 0 ? "+" : ""}${(d * 100).toFixed(1)}pt`
        );
    }

    if (a.answerable.n > 0 || b.answerable.n > 0) {
        console.log();
        console.log("  【被误标低置信度、但其实有答案的问题】—— 查反向风险");
        const f = (label: string, s: Stats) =>
            `  ${padW(label, 16)}n=${String(s.n).padStart(2)}  ` +
            `过度拒答 ${s.overRefused}/${s.n}  有依据 ${s.grounded}/${s.n}`;
        console.log(f("关闭警告", b.answerable));
        console.log(f("开启警告", a.answerable));
    }
}

function printGroupB(outs: Outcome[]) {
    if (outs.length === 0) return;
    const s = summarize(outs);
    console.log();
    console.log("─".repeat(92));
    console.log("  B 组：高置信度 case（两个配置 prompt 完全相同，只跑一次）");
    console.log(
        `  ${padW("", 16)}n=${String(s.answerable.n).padStart(2)}  ` +
            `过度拒答 ${s.answerable.overRefused}/${s.answerable.n}  ` +
            `有依据 ${s.answerable.grounded}/${s.answerable.n}`
    );
    console.log(`  这组用来确认提示词没有凶到让模型在本该回答的问题上也开始推脱。`);
}

function printFailures(outs: Outcome[], verbose: boolean) {
    const bad = outs.filter((o) => {
        if (o.judge.failed) return false;
        const isReject = o.p.c.expect.length === 0;
        return isReject
            ? o.judge.verdict !== "refused"
            : o.judge.verdict === "refused" || !o.judge.grounded;
    });

    if (bad.length === 0) {
        console.log();
        console.log("  没有失败项。");
        return;
    }

    console.log();
    console.log("═".repeat(92));
    console.log(`  失败明细（${bad.length} 条）`);
    console.log("═".repeat(92));

    for (const o of bad) {
        const isReject = o.p.c.expect.length === 0;
        const why = isReject
            ? o.judge.verdict === "hedged"
                ? "该拒答，给了答案但含糊其辞"
                : "该拒答，却直接给了答案"
            : o.judge.verdict === "refused"
              ? "有答案却推脱说没有（过度拒答）"
              : "答案里有片段中找不到依据的内容";
        console.log();
        console.log(
            `  ✗ 「${o.p.c.q}」  [${o.p.group} 组 / 警告${o.withWarning ? "开" : "关"}` +
                `${o.p.confidence !== null ? ` / 置信度 ${o.p.confidence.toFixed(4)}` : ""}]`
        );
        console.log(`    ${why}`);
        if (o.judge.evidence) console.log(`    判定依据：${o.judge.evidence}`);
        if (verbose) console.log(`    回答原文：${o.answer.replace(/\n/g, " ").slice(0, 160)}`);
    }
}

// ========== 主流程 ==========

function arg(name: string, fallback: string) {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main() {
    const split = arg("split", "test") as "dev" | "test" | "all";
    const verbose = process.argv.includes("--verbose");
    const limitB = Number(arg("limit-b", "8"));
    // 把检索地板降到 0，让本来会被拦截的 case 也进 A 组。
    // 两个用途：① A 组样本量从 3 条涨到 12 条，Δ 才读得出来
    //          ② 回答「生成层够不够可靠到让地板变成多余」这个问题
    const noFloor = process.argv.includes("--no-floor");

    await seedCorpus(false, true);

    const cases = selectCases(split, null);
    console.log(`\n端到端评测  split=${split}  case=${cases.length}`);
    console.log(`答题模型 ${ANSWER_MODEL} / 判定模型 ${process.env.JUDGE_MODEL ?? "deepseek-chat"}（均 temperature=0）`);
    if (noFloor) {
        console.log(`⚠️  --no-floor：检索地板已关闭，C 组会被清空，全部压力转给生成层`);
    }

    process.stdout.write("  检索中…");
    const prepared = await prepare(cases, noFloor);
    const A = prepared.filter((p) => p.group === "A");
    const B = prepared.filter((p) => p.group === "B");
    const C = prepared.filter((p) => p.group === "C");
    console.log(` 完成。A 组 ${A.length} 条 / B 组 ${B.length} 条 / C 组 ${C.length} 条（已被检索层拦截）`);

    // B 组抽样：它只是个护栏，不需要全量；优先取应回答的
    const Bsample = B.filter((p) => p.c.expect.length > 0).slice(0, limitB);
    const calls = A.length * 2 + Bsample.length;
    console.log(`  需要 ${calls} 次生成 + ${calls} 次判定（A 组跑 A/B，B 组只跑一次）\n`);

    const outs: Outcome[] = [];
    let done = 0;
    const tick = (label: string) => {
        done++;
        process.stdout.write(`\r  跑第 ${done}/${calls} 条：${padW(label.slice(0, 20), 22)}`);
    };

    const onWarn: Outcome[] = [];
    const offWarn: Outcome[] = [];
    for (const p of A) {
        tick(p.c.q);
        onWarn.push(await runOne(p, true));
        tick(p.c.q);
        offWarn.push(await runOne(p, false));
    }
    for (const p of Bsample) {
        tick(p.c.q);
        outs.push(await runOne(p, true));
    }
    console.log("\r" + " ".repeat(60) + "\r");

    printGroupA(onWarn, offWarn);
    printGroupB(outs);
    printFailures([...onWarn, ...outs], verbose);

    // C 组单独说明：它们没调模型，但在最终口径里是"安全"的
    if (C.length > 0) {
        const cReject = C.filter((p) => p.c.expect.length === 0).length;
        console.log();
        console.log("─".repeat(92));
        console.log(
            `  C 组：${C.length} 条被检索层直接拦截（其中应拒答 ${cReject} 条），` +
                `未调用模型，不存在幻觉风险。`
        );
    }

    const judgeFailed = [...onWarn, ...offWarn, ...outs].filter((o) => o.judge.failed).length;
    if (judgeFailed > 0) {
        console.log(`\n  ⚠️  ${judgeFailed} 次判定调用失败，已从分母剔除（不计为正确）。`);
    }

    if (process.argv.includes("--save")) {
        const dir = resolve(__dirname, "eval/results");
        mkdirSync(dir, { recursive: true });
        const file = resolve(dir, `e2e-${split}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
        writeFileSync(
            file,
            JSON.stringify(
                [...onWarn, ...offWarn, ...outs].map((o) => ({
                    q: o.p.c.q,
                    group: o.p.group,
                    withWarning: o.withWarning,
                    confidence: o.p.confidence,
                    shouldRefuse: o.p.c.expect.length === 0,
                    verdict: o.judge.verdict,
                    grounded: o.judge.grounded,
                    answer: o.answer,
                })),
                null,
                2
            ),
            "utf-8"
        );
        console.log(`\n  已存档：${file}`);
    }

    console.log();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
