/**
 * A/B Runner —— 一次跑完多个配置，同表对比。
 *
 * ========== 为什么需要它 ==========
 *
 * 在写它之前，对比两个配置是这样做的：
 *
 *     npx tsx scripts/rag-eval.ts --split test | grep "^  ALL"
 *     npx tsx scripts/rag-eval.ts --split test --no-vector | grep "^  ALL"
 *     # 然后肉眼比两行数字，心算差值
 *
 * 两个配置勉强能忍，消融矩阵有七八个时彻底失控：容易跑漏、容易记混哪个
 * 数字对应哪个配置、Δ 全靠心算、跑完就丢没法回溯。
 *
 * ========== 它必须做对的三件事 ==========
 *
 * 1. **一次只动一个变量**。之前用 EMBEDDING_DISABLED 关向量，FTS 召回数
 *    没变 → 子串兜底的触发条件没变 → 那一路还开着。所以标着 "BM25 only"
 *    的那行，实测的其实是「BM25 + 子串」。现在靠 RetrievalConfig 显式控制。
 *
 * 2. **控制随机性**。同配置跑两次结果必须一致。BM25 和向量都是确定性的，
 *    但**查询改写走 LLM，是随机的** —— 所以带改写的配置单独标注，
 *    它的 Δ 天然带抖动，不能和确定性配置同等看待。
 *
 * 3. **标出噪声带**。这是最容易忽略也最重要的一条。
 *    test 集 52 条里 44 条有答案，**1 条 case = 2.3 个百分点**。
 *    Δ 小于这个值就是纯噪声，必须显式标出来，否则很容易对着一个
 *    +2pt 的数字兴奋地改代码 —— 我自己就差点因为 4.8pt（= 1 条题）
 *    去改默认阈值。
 *
 * 用法：
 *   npx tsx scripts/rag-ab.ts                      跑默认消融矩阵（test 集）
 *   npx tsx scripts/rag-ab.ts --split dev          在 dev 上跑（调参用）
 *   npx tsx scripts/rag-ab.ts --suite weights      扫 RRF 权重
 *   npx tsx scripts/rag-ab.ts --suite rrfk         扫 RRF 平滑常数
 *   npx tsx scripts/rag-ab.ts --suite rewrite      对比查询改写（会调 LLM）
 *   npx tsx scripts/rag-ab.ts --tag 跨块边界        只看某一类
 *   npx tsx scripts/rag-ab.ts --save               结果存 JSON 便于回溯
 */
// ⚠️ 必须是第一个 import，负责把 .env.local 灌进 process.env
import "./load-env";

import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

import type { RetrievalConfig } from "../src/lib/rag/search";
import {
    seedCorpus,
    loadAllChunkPaths,
    selectCases,
    runCases,
    TOP_K,
} from "./eval/harness";
import { aggregate, pct, padW, type Metrics, type CaseResult } from "./eval/metrics";

// ========== 配置矩阵 ==========

interface Variant {
    name: string;
    config: Partial<RetrievalConfig>;
    /** 结果是否带随机性（走了 LLM） */
    stochastic?: boolean;
    note?: string;
}

/**
 * 默认消融矩阵。
 *
 * 顺序是刻意的：先单路，再两两组合，最后全量。
 * 这样能看出「每多加一路带来多少」，而不只是「关掉一路损失多少」。
 */
const SUITES: Record<string, Variant[]> = {
    ablation: [
        {
            name: "BM25 only",
            config: { vector: false, substring: false, rewrite: false },
            note: "纯关键词。trigram 分词，双字查询是盲区",
        },
        {
            name: "向量 only",
            config: { fts: false, substring: false, rewrite: false },
            note: "纯语义。抗同义改写，但对精确数字编号不敏感",
        },
        {
            name: "子串 only",
            config: { fts: false, vector: false, rewrite: false, substringThreshold: 999 },
            note: "纯 LIKE。没有任何相关性度量，当对照组的下限",
        },
        {
            name: "BM25+子串",
            config: { vector: false, rewrite: false },
            note: "旧版 --no-vector 实际测的就是这个",
        },
        {
            name: "BM25+向量",
            config: { substring: false, rewrite: false },
            note: "教科书意义上的「混合检索」",
        },
        {
            name: "混合(三路)",
            config: { rewrite: false },
            note: "当前生产配置（改写关闭）",
        },
        {
            name: "混合-无父块归并",
            config: { rewrite: false, parentMerge: false },
            note: "量化 small-to-big 后半段的贡献",
        },
        {
            name: "混合-无配额",
            config: { rewrite: false, perFileQuota: 0 },
            note: "量化单文件配额是帮忙还是添乱",
        },
    ],

    weights: [
        { name: "基准 1.0/1.2/0.6", config: { rewrite: false } },
        { name: "等权 1.0/1.0/1.0", config: { rewrite: false, weights: { fts: 1, vector: 1, substring: 1 } } },
        { name: "偏向量 1.0/2.0/0.6", config: { rewrite: false, weights: { fts: 1, vector: 2, substring: 0.6 } } },
        { name: "偏BM25 2.0/1.0/0.6", config: { rewrite: false, weights: { fts: 2, vector: 1, substring: 0.6 } } },
        { name: "压子串 1.0/1.2/0.2", config: { rewrite: false, weights: { fts: 1, vector: 1.2, substring: 0.2 } } },
    ],

    // 重排的主对比：值不值得加、拿什么文本评分、候选池多大
    rerank: [
        { name: "无重排", config: { rewrite: false, rerank: false }, note: "当前基线" },
        { name: "重排(子块)", config: { rewrite: false, rerank: true, rerankOn: "child" } },
        { name: "重排(父块)", config: { rewrite: false, rerank: true, rerankOn: "parent" }, note: "用实际喂给模型的文本评分" },
        { name: "重排 候选10", config: { rewrite: false, rerank: true, rerankCandidates: 10 } },
        { name: "重排 候选30", config: { rewrite: false, rerank: true, rerankCandidates: 30 }, note: "候选越多，被 RRF 漏掉的越有机会翻身" },
    ],

    // 重排的绝对分数地板 —— 直接决定拒答能力。
    // 粒度刻意做细：score-dist.ts 测出两组分布在 0.03~0.035 之间贴边相接，
    // 粗粒度扫描（0.01 → 0.05）会直接跳过这个唯一有意义的区间。
    rerankfloor: [
        { name: "地板 0 (不过滤)", config: { rewrite: false, rerank: true, rerankMinScore: 0 } },
        { name: "地板 0.01", config: { rewrite: false, rerank: true, rerankMinScore: 0.01 }, note: "当前默认" },
        { name: "地板 0.02", config: { rewrite: false, rerank: true, rerankMinScore: 0.02 } },
        { name: "地板 0.03", config: { rewrite: false, rerank: true, rerankMinScore: 0.03 }, note: "全量扫描里的零误杀上限" },
        { name: "地板 0.035", config: { rewrite: false, rerank: true, rerankMinScore: 0.035 }, note: "越过此点开始误杀" },
        { name: "地板 0.05", config: { rewrite: false, rerank: true, rerankMinScore: 0.05 } },
        { name: "地板 0.12", config: { rewrite: false, rerank: true, rerankMinScore: 0.12 }, note: "挡住全部拒答例的代价" },
    ],

    /**
     * 改造全历程 —— 把每一步的贡献拆开，用来对外汇报。
     *
     * ⚠️ 这个 suite 存在的唯一理由，是**防止把标注修正的收益冒领成算法战绩**。
     *
     * 改造过程中发现并修正了 7 条标注错误（4 条漏标 expect、3 条漏标 partial），
     * 修正后 test hit@1 从 88.6% 跳到 97.7% —— 但那 9pt 是标注修对了，
     * 算法一行没动。如果拿「旧标注下的 75.0%」去比「新标注下的 97.7%」，
     * 等于把自己的标注失误算成优化成果，差值里有一大半是假的。
     *
     * 所以这里四个阶段全部在**当前这一套标注**下重跑，Δ 才是算法的真实贡献。
     * rewrite 统一关掉：它走 LLM 有抖动，会污染阶段间的 Δ。
     */
    journey: [
        {
            name: "① 改造前",
            config: { rewrite: false, mergeBonus: 0.3, rerank: false, lowConfidenceBelow: 0 },
            note: "RRF 混合检索 + 父块聚集加分，无重排",
        },
        {
            name: "② 聚集加分归零",
            config: { rewrite: false, mergeBonus: 0, rerank: false, lowConfidenceBelow: 0 },
            note: "A/B 发现 bonus 奖励的是长度不是相关性（length bias）",
        },
        {
            name: "③ 接入重排",
            config: { rewrite: false, mergeBonus: 0, rerank: true, lowConfidenceBelow: 0 },
            note: "cross-encoder 重排 Top20 + 绝对分数地板 0.01",
        },
        {
            name: "④ 置信度标记",
            config: { rewrite: false },
            note: "当前默认。检索层挡不住的交给生成层判断",
        },
    ],

    // 低置信度标记线。看「安全」和「误标」两列，不是「拒答」列 ——
    // 这一项不删结果，拒答列根本不会动。
    confidence: [
        { name: "不标记", config: { rewrite: false, lowConfidenceBelow: 0 }, note: "退回到只靠地板硬切" },
        { name: "标记 <0.05", config: { rewrite: false, lowConfidenceBelow: 0.05 } },
        { name: "标记 <0.12", config: { rewrite: false, lowConfidenceBelow: 0.12 }, note: "刚好覆盖应拒答最高分 0.1045" },
        { name: "标记 <0.15", config: { rewrite: false, lowConfidenceBelow: 0.15 }, note: "当前默认，留了余量" },
        { name: "标记 <0.30", config: { rewrite: false, lowConfidenceBelow: 0.3 }, note: "过宽：警告泛滥就等于没有警告" },
    ],

    // 专查父块归并的聚集加分。ablation 里发现关掉整个归并反而更好，
    // 怀疑不是归并本身的问题，而是 bonus 在奖励「长小节」而非「更相关」
    merge: [
        { name: "归并+bonus0.3", config: { rewrite: false }, note: "当前默认" },
        { name: "归并+bonus0.1", config: { rewrite: false, mergeBonus: 0.1 } },
        { name: "归并+bonus0", config: { rewrite: false, mergeBonus: 0 }, note: "只去重取最高分，不加聚集分" },
        { name: "完全不归并", config: { rewrite: false, parentMerge: false }, note: "连 small-to-big 一起关掉" },
    ],

    rrfk: [
        { name: "k=10", config: { rewrite: false, rrfK: 10 } },
        { name: "k=30", config: { rewrite: false, rrfK: 30 } },
        { name: "k=60 (默认)", config: { rewrite: false } },
        { name: "k=120", config: { rewrite: false, rrfK: 120 } },
    ],

    rewrite: [
        { name: "不改写", config: { rewrite: false } },
        {
            name: "改写",
            config: { rewrite: true },
            stochastic: true,
            note: "走 LLM，结果有抖动；Δ 要比确定性配置更保守地看",
        },
    ],
};

// ========== 噪声带 ==========

/**
 * 一条 case 等于多少百分点。
 *
 * Δ 小于这个值，意味着两个配置的差异还不到一道题，
 * 换一批标注就可能翻转 —— 不能作为决策依据。
 */
function noiseBand(n: number): number {
    return n > 0 ? 1 / n : 0;
}

function fmtDelta(delta: number, band: number, isPct = true): string {
    const v = isPct ? delta * 100 : delta;
    const s = (v >= 0 ? "+" : "") + v.toFixed(isPct ? 1 : 3);
    if (Math.abs(delta) < 1e-9) return "   —  ";
    // 低于噪声带的差异加问号，提醒这不是信号
    const weak = isPct && Math.abs(delta) < band;
    return (weak ? `(${s})` : s).padStart(7);
}

// ========== 输出 ==========

function printTable(rows: Array<{ v: Variant; m: Metrics }>, baselineIdx: number) {
    const base = rows[baselineIdx].m;
    const band = noiseBand(base.n);

    console.log();
    console.log("═".repeat(100));
    console.log(
        `  ${padW("配置", 22)}${padW("hit@1", 9)}${padW("Δ", 9)}` +
            `${padW("hit@3", 9)}${padW("NDCG@5", 9)}${padW("Δ", 9)}` +
            `${padW("MRR", 8)}${padW("拒答", 8)}${padW("安全", 8)}` +
            `${padW("误标", 8)}${padW("干扰", 7)}ms`
    );
    console.log("═".repeat(100));

    rows.forEach(({ v, m }, i) => {
        const isBase = i === baselineIdx;
        const rej = m.rejectTotal ? m.rejectOk / m.rejectTotal : 0;
        // 安全 = 挡住 + 标记。拒答列只认"挡住"，会低估实际的防幻觉能力
        const safe = m.rejectTotal ? m.rejectSafe / m.rejectTotal : 0;
        console.log(
            `  ${padW((isBase ? "▶ " : "  ") + v.name, 22)}` +
                padW(pct(m.hit1), 9) +
                padW(isBase ? "  基准 " : fmtDelta(m.hit1 - base.hit1, band), 9) +
                padW(pct(m.hit3), 9) +
                padW(m.ndcg.toFixed(3), 9) +
                padW(isBase ? "  基准 " : fmtDelta(m.ndcg - base.ndcg, band, false), 9) +
                padW(m.mrr.toFixed(3), 8) +
                padW(`${pct(rej)}`, 8) +
                padW(`${pct(safe)}`, 8) +
                padW(`${m.falseAlarm}/${m.n}`, 8) +
                padW(`${m.negBeaten}/${m.negTotal}`, 7) +
                `${m.avgMs.toFixed(0)}`
        );
    });

    console.log("─".repeat(100));
    console.log(
        `  噪声带：1 条 case = ${(band * 100).toFixed(1)}pt（n=${base.n}）。` +
            `括号里的 Δ 不到一道题，是噪声不是信号。`
    );

    const stoch = rows.filter((r) => r.v.stochastic).map((r) => r.v.name);
    if (stoch.length > 0) {
        console.log(`  ⚠️  ${stoch.join("、")} 走了 LLM，结果有抖动，Δ 要更保守地看。`);
    }

    // NDCG 的 IDCG 按子块算，归并会把多个子块并成一条 → 系统性低估。
    // 所以归并开关不同的配置之间，NDCG 的 Δ 是计量口径差异，不是质量差异。
    const mergeVaries = new Set(
        rows.map((r) => String(r.v.config.parentMerge ?? true))
    ).size > 1;
    if (mergeVaries) {
        console.log(
            `  ⚠️  本组配置的 parentMerge 不一致 —— NDCG 列**不可比**（IDCG 按子块算，` +
                `归并会把多个子块并成一条，被系统性低估）。请只看 hit@K 和 MRR。`
        );
    }
}

/** 逐 tag 看哪个配置在哪类问题上强 */
function printByTag(rows: Array<{ v: Variant; rs: CaseResult[] }>, baselineIdx: number) {
    const tags = [...new Set(rows[0].rs.flatMap((r) => r.c.tags))];

    console.log();
    console.log("  分类 hit@1（只列与基准有差异的类）");
    console.log("─".repeat(100));
    console.log(`  ${padW("分类", 14)}${rows.map((r) => padW(r.v.name, 16)).join("")}`);

    for (const tag of tags) {
        const cells = rows.map(({ rs }) => aggregate(rs.filter((r) => r.c.tags.includes(tag))));
        const vals = cells.map((m) => (m.n > 0 ? m.hit1 : m.rejectTotal ? m.rejectOk / m.rejectTotal : 0));
        // 所有配置表现一样的类就不占版面了
        const distinct = new Set<string>();
        vals.forEach((v) => distinct.add(v.toFixed(4)));
        if (distinct.size === 1) continue;

        const n = cells[baselineIdx].n || cells[baselineIdx].rejectTotal;
        const best = Math.max(...vals);
        console.log(
            `  ${padW(`${tag}(${n})`, 14)}` +
                vals
                    .map((v) => padW(pct(v) + (v === best && v > 0 ? " ★" : ""), 16))
                    .join("")
        );
    }
}

// ========== 主流程 ==========

async function main() {
    const argv = process.argv.slice(2);
    const valueOf = (f: string) => {
        const i = argv.indexOf(f);
        return i >= 0 ? (argv[i + 1] ?? null) : null;
    };

    const rawSplit = valueOf("--split");
    const split: "dev" | "test" | "all" =
        rawSplit === "dev" || rawSplit === "all" ? rawSplit : "test";
    const suiteName = valueOf("--suite") ?? "ablation";
    const tag = valueOf("--tag");

    const suite = SUITES[suiteName];
    if (!suite) {
        console.log(`未知 suite「${suiteName}」。可选：${Object.keys(SUITES).join(" / ")}`);
        return;
    }

    await seedCorpus(argv.includes("--reseed"));
    const allChunks = loadAllChunkPaths();
    const cases = selectCases(split, tag);

    if (cases.length === 0) {
        console.log(`没有匹配的 case。`);
        return;
    }

    console.log(
        `\nA/B 对比：suite=${suiteName}  split=${split}  ` +
            `case=${cases.length}  Top-K=${TOP_K}  配置数=${suite.length}`
    );
    if (tag) console.log(`过滤 tag：${tag}`);

    const rows: Array<{ v: Variant; m: Metrics; rs: CaseResult[] }> = [];

    for (const v of suite) {
        process.stdout.write(`  跑「${v.name}」…`);
        const t0 = Date.now();
        const rs = await runCases({ cases, config: v.config, allChunks });
        const m = aggregate(rs);
        rows.push({ v, m, rs });
        console.log(` ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }

    // 基准取「混合」那一行；没有就用最后一行
    const baselineIdx = Math.max(
        0,
        rows.findIndex((r) => r.v.name.includes("混合(三路)") || r.v.name.includes("默认") || r.v.name.includes("基准"))
    );

    printTable(rows, baselineIdx);
    printByTag(rows, baselineIdx);

    // ---- 配置说明 ----
    const noted = suite.filter((v) => v.note);
    if (noted.length > 0) {
        console.log();
        console.log("  配置说明");
        console.log("─".repeat(100));
        for (const v of noted) console.log(`  ${padW(v.name, 22)}${v.note}`);
    }

    // ---- 存档 ----
    if (argv.includes("--save")) {
        const dir = resolve(__dirname, "eval/results");
        mkdirSync(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const file = resolve(dir, `${suiteName}-${split}-${stamp}.json`);
        writeFileSync(
            file,
            JSON.stringify(
                {
                    suite: suiteName,
                    split,
                    tag,
                    caseCount: cases.length,
                    ranAt: new Date().toISOString(),
                    variants: rows.map(({ v, m, rs }) => ({
                        name: v.name,
                        config: v.config,
                        metrics: m,
                        failures: rs
                            .filter((r) => !r.pass)
                            .map((r) => ({ q: r.c.q, rank: r.rank, tags: r.c.tags })),
                    })),
                },
                null,
                2
            ),
            "utf-8"
        );
        console.log(`\n已存档：${file.replace(process.cwd() + "/", "")}`);
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
