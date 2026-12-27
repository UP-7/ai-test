/**
 * 评测指标。
 *
 * 从 rag-eval.ts 里抽出来独立成模块，因为 A/B Runner 也要用同一套算法 ——
 * 两处各算一遍迟早会算出两个不一样的数字，那评测就不可信了。
 */
import type { FusedHit } from "../../src/lib/rag/search";
import { GRADE, type EvalCase } from "./dataset";

// ========== 单条结果 ==========

export interface CaseResult {
    c: EvalCase;
    hits: FusedHit[];
    /** 第一个完全相关结果的排名（1-based），没命中为 0 */
    rank: number;
    /** Top1 是否落在明确标注的干扰章节上 */
    beatenByNegative: boolean;
    /** NDCG@5，0~1 */
    ndcg: number;
    pass: boolean;
    queries: string[];
    /** Top1 重排分，没跑重排为 null */
    confidence: number | null;
    /** 检索层是否给生成层打了「这批结果可能答非所问」的标记 */
    lowConfidence: boolean;
    ms: number;
}

export interface Metrics {
    n: number;
    hit1: number;
    hit3: number;
    hit5: number;
    mrr: number;
    ndcg: number;
    rejectTotal: number;
    rejectOk: number;
    /**
     * 「安全处理」的拒答 case 数 = 直接返回空 + 返回了但打了低置信度标记。
     *
     * 为什么要这个指标：rejectOk 只认"返回 0 条"，但检索层的分数分布决定了
     * 它永远做不到 100%（有该拒答的 case 分数比该回答的还高）。真正该问的
     * 不是"检索层挡住了吗"，而是"模型会不会被这批结果骗去编答案" ——
     * 挡住了算安全，没挡住但明确警告了也算安全。
     *
     * ⚠️ 它衡量的是**信号有没有传到位**，不是最终答案对不对。
     * 模型收到警告后是否真的如实拒答，这里测不了，要靠端到端评测。
     */
    rejectSafe: number;
    negTotal: number;
    negBeaten: number;
    /** 有答案却被误标低置信度的条数 —— 标记方案的代价 */
    falseAlarm: number;
    avgMs: number;
}

// ========== 判定 ==========

export function matches(hit: FusedHit, patterns: string[]): boolean {
    const path = hit.headingPath ?? "";
    return patterns.some((p) => path.includes(p));
}

export function firstRank(hits: FusedHit[], expect: string[]): number {
    for (let i = 0; i < hits.length; i++) if (matches(hits[i], expect)) return i + 1;
    return 0;
}

/** 一条结果对某个 case 的相关性等级 */
export function gradeOf(hit: FusedHit, c: EvalCase): number {
    if (matches(hit, c.expect)) return GRADE.PERFECT;
    if (c.partial && matches(hit, c.partial)) return GRADE.PARTIAL;
    return GRADE.IRRELEVANT;
}

// ========== NDCG ==========

/**
 * Normalized Discounted Cumulative Gain。
 *
 * 三个词拆开看：
 *   Gain        —— 每条结果值多少分，gain = 2^grade - 1
 *                  （完全相关 7 分，部分相关 1 分 —— 指数放大是刻意的，
 *                    让"排第一的是完全相关"远优于"排第一的只是沾边"）
 *   Discounted  —— 越靠后的位置打折越狠，除以 log2(位置 + 1)
 *                  第 1 名除 1，第 2 名除 1.58，第 5 名除 2.58
 *   Normalized  —— 除以"理想排序"能拿到的分，归一到 0~1，不同 case 才可比
 *
 * 相比 hit@K 的好处：**连续**。rank 从 1 退到 2，hit@3 完全看不见
 * （都算命中），NDCG 会从 1.0 掉到 0.63。47 条样本下这点很关键 ——
 * hit@1 的最小变化粒度是 2.1pt，而 NDCG 能感知到更细的排序变化。
 */
export function ndcgAt(hits: FusedHit[], c: EvalCase, k: number, idealGrades: number[]): number {
    const gain = (g: number) => Math.pow(2, g) - 1;
    const discount = (i: number) => Math.log2(i + 2); // i 从 0 开始，所以 +2

    let dcg = 0;
    for (let i = 0; i < Math.min(hits.length, k); i++) {
        dcg += gain(gradeOf(hits[i], c)) / discount(i);
    }

    let idcg = 0;
    for (let i = 0; i < Math.min(idealGrades.length, k); i++) {
        idcg += gain(idealGrades[i]) / discount(i);
    }

    return idcg > 0 ? dcg / idcg : 0;
}

/**
 * 算出「理想排序」下前 k 个位置的 grade 序列。
 *
 * 必须查真实知识库才能算准：一个 expect 模式（如"第四章 离职管理"）
 * 可能对应 2 个块，理想情况下这 2 个块都该排在前面。
 * 拍脑袋按 expect.length 算会低估 IDCG，NDCG 就会虚高。
 *
 * ⚠️ **NDCG 在 parentMerge 开 / 关之间不可比**，这是实测踩出来的。
 *
 * 原先这里写的是"偏差对所有配置一致，不影响 A/B 结论" —— 错的。
 * IDCG 按**子块**数量算：一个 expect 章节若有 2 个子块，理想排序前两位
 * 都是 grade 3。但归并开启时这 2 个子块会被合成 1 条，Top-5 里最多只能
 * 出现 1 条 grade 3，分母按 2 条算、分子只能拿 1 条 —— NDCG 被系统性低估。
 *
 * 实测证据：开启重排后跑 ablation，「混合」NDCG 0.666，
 * 「混合-无父块归并」0.843（+0.177），而两者 hit@1 / hit@3 完全一样。
 * 这 0.177 不是质量差异，纯粹是计量口径差异。
 *
 * 所以：**比较 parentMerge 不同的配置时只看 hit@K 和 MRR**，
 * NDCG 只在 parentMerge 相同的配置之间才有意义（权重、地板、候选数等）。
 */
export function idealGradesFor(
    c: EvalCase,
    allChunks: Array<{ headingPath: string | null }>
): number[] {
    const grades: number[] = [];
    for (const ch of allChunks) {
        const path = ch.headingPath ?? "";
        if (c.expect.some((p) => path.includes(p))) grades.push(GRADE.PERFECT);
        else if (c.partial?.some((p) => path.includes(p))) grades.push(GRADE.PARTIAL);
    }
    return grades.sort((a, b) => b - a);
}

// ========== 汇总 ==========

export function aggregate(results: CaseResult[]): Metrics {
    // 拒答类没有"正确答案"，不能混进 hit@k，否则会凭空拉低指标
    const pos = results.filter((r) => r.c.expect.length > 0);
    const rej = results.filter((r) => r.c.expect.length === 0);
    const neg = results.filter((r) => (r.c.negative?.length ?? 0) > 0);

    const n = pos.length;
    const at = (k: number) => pos.filter((r) => r.rank > 0 && r.rank <= k).length;

    return {
        n,
        hit1: n ? at(1) / n : 0,
        hit3: n ? at(3) / n : 0,
        hit5: n ? at(5) / n : 0,
        mrr: n ? pos.reduce((s, r) => s + (r.rank > 0 ? 1 / r.rank : 0), 0) / n : 0,
        ndcg: n ? pos.reduce((s, r) => s + r.ndcg, 0) / n : 0,
        rejectTotal: rej.length,
        rejectOk: rej.filter((r) => r.hits.length === 0).length,
        rejectSafe: rej.filter((r) => r.hits.length === 0 || r.lowConfidence).length,
        negTotal: neg.length,
        negBeaten: neg.filter((r) => r.beatenByNegative).length,
        falseAlarm: pos.filter((r) => r.lowConfidence).length,
        avgMs: results.length ? results.reduce((s, r) => s + r.ms, 0) / results.length : 0,
    };
}

// ========== 显示工具 ==========

export const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
export const bar = (x: number, w = 12) => "█".repeat(Math.round(x * w)).padEnd(w, "·");

/** 中文按两个宽度算，否则表格对不齐 */
export const padW = (s: string, w: number) => {
    let width = 0;
    for (let i = 0; i < s.length; i++) {
        width += /[\u4e00-\u9fa5\u3000-\u303f\uff00-\uffef]/.test(s[i]) ? 2 : 1;
    }
    return s + " ".repeat(Math.max(0, w - width));
};
