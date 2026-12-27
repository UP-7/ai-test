/**
 * 评测执行器 —— 灌库 + 跑一组 case，返回原始结果。
 *
 * rag-eval（单配置细看）和 rag-ab（多配置对比）共用这一份，
 * 保证两边算出来的数字一定一致。
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve, basename } from "node:path";

import { chunkText } from "../../src/lib/rag/chunk";
import { chunksRepo } from "../../src/lib/rag/repo";
import { embedChunks } from "../../src/lib/rag/vector";
import { getEmbeddingProvider } from "../../src/lib/rag/embedding";
import { searchKnowledge, type RetrievalConfig } from "../../src/lib/rag/search";
import { db } from "../../src/lib/db";
import { DATASET, type EvalCase } from "./dataset";
import {
    firstRank,
    matches,
    ndcgAt,
    idealGradesFor,
    padW,
    type CaseResult,
} from "./metrics";

export const EVAL_USER = "__rag_eval__";
export const CORPUS_DIR = resolve(__dirname, "corpus");
export const TOP_K = 5;

// ========== 灌库 ==========

export async function seedCorpus(force: boolean, quiet = false) {
    const files = readdirSync(CORPUS_DIR).filter((f) => f.endsWith(".md")).sort();
    const existing = db
        .prepare(`SELECT COUNT(*) n FROM chunks WHERE user_id = ?`)
        .get(EVAL_USER) as { n: number };

    if (existing.n > 0 && !force) {
        if (!quiet) {
            console.log(`知识库已就绪：${existing.n} 个块 / ${files.length} 份文档（--reseed 重灌）`);
        }
        return;
    }

    db.prepare(`DELETE FROM chunks WHERE user_id = ?`).run(EVAL_USER);

    const allIds: number[] = [];
    let chars = 0;
    for (const f of files) {
        const text = readFileSync(resolve(CORPUS_DIR, f), "utf-8");
        chars += text.length;
        const chunks = chunkText(text);
        const ids = chunksRepo.indexFile({
            userId: EVAL_USER,
            sessionId: null,
            fileId: `eval::${f}`,
            fileName: basename(f, ".md"),
            chunks,
        });
        allIds.push(...ids);
        if (!quiet) {
            const withParent = chunks.filter((c) => c.parentContent.length > 0).length;
            console.log(
                `  ${padW(f, 24)}${String(text.length).padStart(5)} 字 → ` +
                    `${String(ids.length).padStart(2)} 块（父子块分离 ${withParent}）`
            );
        }
    }
    if (!quiet) console.log(`灌入 ${files.length} 份文档，共 ${chars} 字 / ${allIds.length} 块`);

    const provider = await getEmbeddingProvider();
    if (provider) {
        const n = await embedChunks(allIds);
        if (!quiet) console.log(`向量化 ${n}/${allIds.length} 块（${provider.model}）`);
    } else if (!quiet) {
        console.log(`向量化：跳过（未配置 embedding）`);
    }
}

/** 取出库里所有块的标题路径，用于算 NDCG 的理想排序 */
export function loadAllChunkPaths(): Array<{ headingPath: string | null }> {
    return db
        .prepare(`SELECT heading_path AS headingPath FROM chunks WHERE user_id = ?`)
        .all(EVAL_USER) as Array<{ headingPath: string | null }>;
}

// ========== 选 case ==========

export function selectCases(split: "dev" | "test" | "all", tag?: string | null): EvalCase[] {
    let cases = DATASET;
    if (split !== "all") cases = cases.filter((c) => c.split === split);
    if (tag) cases = cases.filter((c) => c.tags.includes(tag));
    return cases;
}

// ========== 跑 ==========

export interface RunOptions {
    cases: EvalCase[];
    config: Partial<RetrievalConfig>;
    allChunks: Array<{ headingPath: string | null }>;
    /**
     * 查哪个库。默认 EVAL_USER。
     * rag-pdf-ab 需要在同一次运行里对比多个独立灌的库，所以要能指定。
     */
    userId?: string;
    /** 每跑完一条回调，用于打进度 */
    onCase?: (r: CaseResult, i: number) => void;
}

/**
 * 跑一组 case。
 *
 * 串行执行：每条都要打 embedding 接口，并发容易撞限流；
 * 评测不在乎快慢，只在乎数字稳定可复现。
 */
export async function runCases(opts: RunOptions): Promise<CaseResult[]> {
    const results: CaseResult[] = [];

    for (let i = 0; i < opts.cases.length; i++) {
        const c = opts.cases[i];
        const t0 = Date.now();
        const r = await searchKnowledge({
            userId: opts.userId ?? EVAL_USER,
            question: c.q,
            limit: TOP_K,
            config: opts.config,
        });
        const ms = Date.now() - t0;

        const rank = c.expect.length > 0 ? firstRank(r.hits, c.expect) : 0;
        const beaten =
            (c.negative?.length ?? 0) > 0 && r.hits.length > 0 && matches(r.hits[0], c.negative!);
        const ndcg =
            c.expect.length > 0
                ? ndcgAt(r.hits, c, TOP_K, idealGradesFor(c, opts.allChunks))
                : 0;
        const pass =
            c.expect.length === 0 ? r.hits.length === 0 : rank > 0 && rank <= 3 && !beaten;

        const result: CaseResult = {
            c,
            hits: r.hits,
            rank,
            beatenByNegative: beaten,
            ndcg,
            pass,
            queries: r.queries,
            confidence: r.confidence,
            lowConfidence: r.lowConfidence,
            ms,
        };
        results.push(result);
        opts.onCase?.(result, i);
    }

    return results;
}
