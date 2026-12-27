/**
 * 向量存储与检索（RAG 阶段 3）
 *
 * 实现方式是「SQLite 存 BLOB + JS 里暴力扫描点积」，不上向量索引扩展。
 * 理由：单用户知识库通常是几百到几千个块，4000 个 512 维向量全扫一遍
 * 约 200 万次浮点乘加，在 Node 里是个位数毫秒 —— 比引入 sqlite-vec 原生
 * 扩展（要编译、要跟着 better-sqlite3 版本走）划算得多。
 *
 * 真正到了几十万块的量级再换 HNSW，届时只需替换本文件。
 */
import { db } from "@/lib/db";
import {
    blobToVec,
    dot,
    embedTexts,
    getEmbeddingProvider,
    vecToBlob,
} from "./embedding";
import type { SearchHit } from "./repo";

/** 单次扫描的最大候选数，防止库异常膨胀时把内存吃满 */
const MAX_SCAN_ROWS = 50_000;

// ========== 写入 ==========

/**
 * 给指定块补向量。
 *
 * @param chunkIds 要向量化的块 id；内部会自己去库里取正文
 * @returns 实际写入的向量数（0 表示 embedding 不可用或全部失败）
 */
export async function embedChunks(chunkIds: number[]): Promise<number> {
    if (chunkIds.length === 0) return 0;

    const provider = await getEmbeddingProvider();
    if (!provider) return 0;

    const placeholders = chunkIds.map(() => "?").join(",");
    const rows = db
        .prepare(
            `SELECT id, heading_path AS headingPath, content
             FROM chunks WHERE id IN (${placeholders})`
        )
        .all(...chunkIds) as Array<{
            id: number;
            headingPath: string | null;
            content: string;
        }>;

    if (rows.length === 0) return 0;

    // 把标题路径拼进待向量化文本。
    // 子块常常是"超过 30 天一律不予退款"这种脱离上下文就看不懂的句子，
    // 带上"员工手册 > 第二章 退款规则"能显著改善语义匹配。
    const texts = rows.map((r) =>
        r.headingPath ? `${r.headingPath}\n${r.content}` : r.content
    );

    const result = await embedTexts(texts);
    if (!result) return 0;

    const now = Date.now();
    const tx = db.transaction(() => {
        const stmt = db.prepare(
            `INSERT INTO chunk_vectors (chunk_id, model, dim, vec, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(chunk_id) DO UPDATE SET
                model = excluded.model,
                dim = excluded.dim,
                vec = excluded.vec,
                created_at = excluded.created_at`
        );
        for (let i = 0; i < rows.length; i++) {
            stmt.run(
                rows[i].id,
                result.model,
                result.dim,
                vecToBlob(result.vectors[i]),
                now
            );
        }
    });
    tx();

    return rows.length;
}

// ========== 待处理队列查询 ==========

/**
 * 找出还没向量化（或向量来自旧模型）的块 id。
 * 换模型后这个查询会自然把全部块重新纳入待处理集合。
 */
export function findPendingChunkIds(model: string, limit = 200): number[] {
    const rows = db
        .prepare(
            `SELECT c.id
             FROM chunks c
             LEFT JOIN chunk_vectors v ON v.chunk_id = c.id AND v.model = ?
             WHERE v.chunk_id IS NULL
             ORDER BY c.id ASC
             LIMIT ?`
        )
        .all(model, limit) as Array<{ id: number }>;

    return rows.map((r) => r.id);
}

/** 某个文件还有多少块没向量化 */
export function countPendingByFile(
    userId: string,
    fileId: string,
    model: string
): number {
    const row = db
        .prepare(
            `SELECT COUNT(*) AS n
             FROM chunks c
             LEFT JOIN chunk_vectors v ON v.chunk_id = c.id AND v.model = ?
             WHERE c.user_id = ? AND c.file_id = ? AND v.chunk_id IS NULL`
        )
        .get(model, userId, fileId) as { n: number };
    return row.n;
}

// ========== 检索 ==========

export interface VectorSearchParams {
    userId: string;
    query: string;
    sessionId?: string | null;
    fileIds?: string[];
    limit?: number;
}

/**
 * 相似度过滤 = 绝对地板 + 相对地板，两道都必须有。
 *
 * 这里前后踩了两次坑，值得记下来：
 *
 * 坑一：最初只写死 `score > 0.3`。余弦分数的分布**强依赖具体模型** ——
 *   有的模型连无关文本都给 0.6，有的模型相关文本也只有 0.35。
 *   换个模型就可能把所有结果过滤光，向量检索变成摆设，而且不报错。
 *
 * 坑二：于是矫枉过正，把绝对地板降到 0.05 只靠相对地板。结果更糟 ——
 *   相对地板是拿 Top1 当基准的，当**整体都不相关**时，最差里面最好的
 *   那个会成为基准，于是一堆垃圾全部通过。实测问"量子力学的波函数坍缩"，
 *   员工手册的 5 个块全被召回（Top1 仅 0.265）。
 *
 * 两道地板各管一件事，缺一不可：
 *   绝对地板 → 挡住「整篇文档都和问题无关」
 *   相对地板 → 挡住「有强相关结果时跟在后面的长尾噪声」
 *
 * 绝对地板的值和 embedding 模型强相关，所以做成可配置。
 *
 * 默认值 0.45 由 scripts/rag-eval.ts 扫出。最近一次扫描（bge-m3，
 * 59 块 / 4 份文档，**只看 dev 集**，25 条）：
 *
 *     阈值    hit@1    应拒答
 *     0.35    71.4%     0.0%
 *     0.45    76.2%     0.0%   ← 当前默认
 *     0.50    76.2%     0.0%
 *     0.55    76.2%     0.0%
 *     0.60    81.0%     0.0%
 *     0.65    81.0%     0.0%   ← hit@3 开始掉
 *
 * 两条结论，都和直觉相反：
 *
 * 1. **拒答率全程纹丝不动（0%）**。说明无关查询的噪声根本不是向量路
 *    放进来的 —— 调这个参数对拒答毫无帮助，是在错误的地方使劲。
 *    噪声来自 BM25 和子串兜底，那两路压根没有"相关性强度"的概念。
 *
 * 2. 0.60 看着比 0.45 高 4.8pt，但 dev 只有 21 条正例，4.8pt 正好
 *    等于 1 条 case。**这在统计上就是噪声**，不足以支撑改默认值。
 *    所以这次什么都不改 —— 评测集的作用既包括"证明该改"，
 *    也包括"证明还不该改"。
 *
 * 换 embedding 模型或换语料后这张表立刻作废，必须重跑 rag-eval 重扫。
 */
const MIN_SIMILARITY = (() => {
    const raw = Number(process.env.EMBEDDING_MIN_SCORE);
    return Number.isFinite(raw) && raw >= 0 && raw < 1 ? raw : 0.45;
})();

const RELATIVE_FLOOR = 0.5;

/**
 * 多查询向量检索。
 *
 * 之所以要有「多查询」版本而不是循环调用单查询版：
 *   - embedding 一次请求就能把 3 个查询都向量化，省 2 次 HTTP 往返
 *   - 候选集和过滤条件完全一样，DB 只需要扫一遍，省 2 次全表扫描
 * 查询改写会产出 2~4 个查询，这个优化直接把检索延迟砍到 1/3。
 *
 * @returns 与 queries 等长的结果列表数组；向量检索不可用时返回全空数组
 */
export async function vectorSearchMulti(params: {
    userId: string;
    queries: string[];
    sessionId?: string | null;
    fileIds?: string[];
    limit?: number;
}): Promise<SearchHit[][]> {
    const { userId, queries, sessionId, fileIds, limit = 8 } = params;

    const empty = queries.map(() => [] as SearchHit[]);
    if (queries.length === 0) return [];

    const provider = await getEmbeddingProvider();
    if (!provider) return empty;

    const q = await embedTexts(queries);
    if (!q || q.vectors.length !== queries.length) return empty;

    const conds: string[] = ["c.user_id = ?", "v.model = ?", "v.dim = ?"];
    const args: unknown[] = [userId, q.model, q.dim];

    if (sessionId) {
        conds.push("(c.session_id = ? OR c.session_id IS NULL)");
        args.push(sessionId);
    }
    if (fileIds && fileIds.length > 0) {
        conds.push(`c.file_id IN (${fileIds.map(() => "?").join(",")})`);
        args.push(...fileIds);
    }
    args.push(MAX_SCAN_ROWS);

    const rows = db
        .prepare(
            `SELECT c.id, c.file_id AS fileId, c.file_name AS fileName,
                    c.chunk_index AS chunkIndex, c.heading_path AS headingPath,
                    c.content, c.parent_content AS parentContent, v.vec
             FROM chunk_vectors v
             JOIN chunks c ON c.id = v.chunk_id
             WHERE ${conds.join(" AND ")}
             LIMIT ?`
        )
        .all(...(args as never[])) as Array<
            Omit<SearchHit, "score"> & { vec: Buffer }
        >;

    if (rows.length === 0) return empty;

    // BLOB → Float32Array 只做一次，多个查询复用
    const decoded = rows.map((r) => {
        const { vec, ...rest } = r;
        return { meta: rest, v: blobToVec(vec) };
    });

    return q.vectors.map((qv) => {
        const scored: SearchHit[] = [];
        for (const { meta, v } of decoded) {
            const score = dot(qv, v);
            if (score > MIN_SIMILARITY) scored.push({ ...meta, score });
        }
        scored.sort((a, b) => b.score - a.score);

        if (scored.length === 0) return scored;

        // 相对地板：有强相关结果时，砍掉跟在后面的长尾噪声
        const floor = scored[0].score * RELATIVE_FLOOR;
        return scored.filter((h) => h.score >= floor).slice(0, limit);
    });
}

/**
 * 单查询向量检索。
 *
 * 返回空数组的情况：embedding 不可用、查询向量化失败、库里没有同模型的向量。
 * 这些都是正常降级路径，调用方只要还有 BM25 结果就能照常工作。
 */
export async function vectorSearch(
    params: VectorSearchParams
): Promise<SearchHit[]> {
    const { query, ...rest } = params;
    const lists = await vectorSearchMulti({ ...rest, queries: [query] });
    return lists[0] ?? [];
}

/** 向量检索是否可用（不触发模型加载判断，仅看 provider 探测结果） */
export async function isVectorSearchReady(): Promise<boolean> {
    return (await getEmbeddingProvider()) !== null;
}
