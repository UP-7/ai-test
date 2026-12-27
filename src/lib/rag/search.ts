/**
 * 统一检索入口（RAG 阶段 3 + 4）
 *
 * 完整链路：
 *
 *   问题 ─▶ 查询改写（指代消解 + 同义派生）
 *            │
 *            ├─▶ BM25 检索  × N 个查询   （稀疏：精确命中术语、数字、专名）
 *            └─▶ 向量检索   × N 个查询   （稠密：扛同义改写）
 *            │
 *            ▼
 *          RRF 融合（倒数排名）
 *            │
 *            ▼
 *          父块归并 → 单文件配额 → Top-K
 *
 * 为什么用 RRF 而不是加权分数相加：
 * BM25 的分是无界的（取决于词频和文档长度），余弦相似度在 [0,1]，
 * 两者量纲完全不同，直接加权必须调一堆超参，而且换个模型就得重调。
 * RRF 只看**排名**不看分值，天然免归一化，是工业界混合检索的默认选择。
 *
 * 降级路径（都必须可用）：
 *   - 没配 embedding      → 纯 BM25
 *   - FTS5 不可用         → 纯向量
 *   - 改写失败/超时       → 用原问题
 *   - 全都不可用          → 返回空结果，由调用方告诉模型"知识库里没找到"
 */
import { chunksRepo, type SearchHit } from "./repo";
import { vectorSearchMulti } from "./vector";
import { rewriteQuery, type HistoryTurn } from "./rewrite";
import { isFtsAvailable } from "@/lib/db";

// ========== 参数 ==========

/**
 * RRF 的平滑常数。
 * 原论文推荐 60：它让第 1 名和第 10 名的差距不至于悬殊到一路通吃，
 * 又保证前几名明显优于长尾。
 */
const RRF_K = 60;

/** 单路检索各取多少候选（要大于最终 limit，给融合留出重排空间） */
const PER_QUERY_LIMIT = 10;

/** 同一个文件最多贡献几个结果，防止一份长文档霸占全部 Top-K */
const MAX_PER_FILE = 3;

/** 各路权重。向量略高一点：它更能抗用户的口语化表述。 */
const WEIGHT_FTS = 1.0;
const WEIGHT_VECTOR = 1.2;
/** 子串兜底权重最低：它只是字面包含，没有任何相关性度量 */
const WEIGHT_SUBSTRING = 0.6;

/** FTS 总命中数低于这个值时，启用子串兜底 */
const SUBSTRING_FALLBACK_THRESHOLD = 3;

// ========== 类型 ==========

export interface FusedHit {
    id: number;
    fileId: string;
    fileName: string;
    chunkIndex: number;
    headingPath: string | null;
    content: string;
    parentContent: string | null;
    /** RRF 融合分 */
    score: number;
    /** 被几路检索命中（1 = 只有一路找到，可信度偏低） */
    matchedBy: number;
    /** 归并进来的相邻子块数量（父块归并后 > 1） */
    mergedChunks: number;
}

export interface KnowledgeSearchParams {
    userId: string;
    question: string;
    sessionId?: string | null;
    /** 限定在某些文件内检索 */
    fileIds?: string[];
    limit?: number;
    /** 最近几轮对话，用于指代消解 */
    history?: HistoryTurn[];
    /** 关掉改写（测试或已知查询已完整时用） */
    rewrite?: boolean;
}

export interface KnowledgeSearchResult {
    hits: FusedHit[];
    /** 实际用于检索的查询（便于调试和给模型展示） */
    queries: string[];
    rewritten: boolean;
    usedFts: boolean;
    usedVector: boolean;
}

// ========== RRF ==========

/**
 * Reciprocal Rank Fusion。
 *
 * 每个结果列表里，排名第 r 的文档贡献 weight / (K + r) 分，多路累加。
 * 被多路同时命中的文档会自然浮到前面 —— 这正是混合检索的价值所在。
 */
export function rrfFuse(
    lists: Array<{ hits: SearchHit[]; weight: number }>
): Map<number, { hit: SearchHit; score: number; matchedBy: number }> {
    const acc = new Map<
        number,
        { hit: SearchHit; score: number; matchedBy: number }
    >();

    for (const { hits, weight } of lists) {
        for (let i = 0; i < hits.length; i++) {
            const hit = hits[i];
            const contribution = weight / (RRF_K + i + 1);

            const existing = acc.get(hit.id);
            if (existing) {
                existing.score += contribution;
                existing.matchedBy += 1;
            } else {
                acc.set(hit.id, { hit, score: contribution, matchedBy: 1 });
            }
        }
    }

    return acc;
}

// ========== 父块归并 ==========

/**
 * 把命中同一父块的多个子块合并成一条。
 *
 * 子块重叠 80 字，一个问题的答案经常跨两三个相邻子块，
 * 不合并的话 Top-5 里可能有 3 条内容高度重复 —— 既浪费上下文窗口，
 * 又会让模型以为"这件事被反复强调"。
 *
 * 合并后用父块正文作为输出内容，这就是 small-to-big：小块负责被搜到，
 * 大块负责被读懂。
 */
function mergeByParent(
    entries: Array<{ hit: SearchHit; score: number; matchedBy: number }>
): FusedHit[] {
    const groups = new Map<string, FusedHit>();

    for (const { hit, score, matchedBy } of entries) {
        // 父块没有单独的 id，用「文件 + 父块正文」做分组键。
        // 父块为空说明子块本身就是整个父块，退化为按 chunk id 分组。
        const parentKey = hit.parentContent
            ? `${hit.fileId}::${hit.parentContent.length}::${hit.parentContent.slice(0, 64)}`
            : `${hit.fileId}::chunk::${hit.id}`;

        const existing = groups.get(parentKey);
        if (!existing) {
            groups.set(parentKey, {
                id: hit.id,
                fileId: hit.fileId,
                fileName: hit.fileName,
                chunkIndex: hit.chunkIndex,
                headingPath: hit.headingPath,
                content: hit.content,
                parentContent: hit.parentContent,
                score,
                matchedBy,
                mergedChunks: 1,
            });
            continue;
        }

        // 同组内取最高分，并累计命中数 —— 一个父块里多个子块都被搜到，
        // 说明这块区域整体相关，应该加分
        existing.score = Math.max(existing.score, score) + score * 0.3;
        existing.matchedBy = Math.max(existing.matchedBy, matchedBy);
        existing.mergedChunks += 1;
        // 保留 chunkIndex 更小的那条，输出顺序更接近原文
        if (hit.chunkIndex < existing.chunkIndex) {
            existing.chunkIndex = hit.chunkIndex;
            existing.content = hit.content;
        }
    }

    return Array.from(groups.values());
}

/** 单文件配额：保证结果来自多个文档，而不是一份文档的连续五段 */
function applyPerFileQuota(hits: FusedHit[], maxPerFile: number): FusedHit[] {
    const count = new Map<string, number>();
    const out: FusedHit[] = [];

    for (const h of hits) {
        const n = count.get(h.fileId) ?? 0;
        if (n >= maxPerFile) continue;
        count.set(h.fileId, n + 1);
        out.push(h);
    }

    return out;
}

// ========== 对外入口 ==========

/**
 * 检索知识库。
 *
 * 绝不抛异常：任何一路挂了都走降级，最差返回空 hits。
 */
export async function searchKnowledge(
    params: KnowledgeSearchParams
): Promise<KnowledgeSearchResult> {
    const {
        userId,
        question,
        sessionId,
        fileIds,
        limit = 5,
        history = [],
        rewrite = true,
    } = params;

    const q = question.trim();
    if (!q) {
        return { hits: [], queries: [], rewritten: false, usedFts: false, usedVector: false };
    }

    // ① 查询改写
    const rw = rewrite
        ? await rewriteQuery(q, history)
        : { queries: [q], rewritten: false };
    const queries = rw.queries.length > 0 ? rw.queries : [q];

    // ② 两路检索并行。
    //    BM25 是同步的（better-sqlite3 没有异步 API），包一层 Promise 只是
    //    为了和向量检索一起 await；它实际会阻塞事件循环几毫秒，可以接受。
    const ftsPromise = Promise.resolve().then(() => {
        if (!isFtsAvailable()) return [] as SearchHit[][];
        return queries.map((query) =>
            chunksRepo.search({ userId, query, sessionId, fileIds, limit: PER_QUERY_LIMIT })
        );
    });

    const vectorPromise = vectorSearchMulti({
        userId,
        queries,
        sessionId,
        fileIds,
        limit: PER_QUERY_LIMIT,
    }).catch((err) => {
        console.error("[rag/search] 向量检索失败，降级为纯 BM25:", err);
        return queries.map(() => [] as SearchHit[]);
    });

    const [ftsLists, vectorLists] = await Promise.all([ftsPromise, vectorPromise]);

    const usedFts = ftsLists.some((l) => l.length > 0);
    const usedVector = vectorLists.some((l) => l.length > 0);

    // ③ 子串兜底：FTS 召回太少时补一路 LIKE。
    //    典型触发场景是用户只打了两个字（"退款""迟到"）—— trigram 索引
    //    要求查询至少 3 字符，这类查询在 FTS 里是零命中。
    //    因为要全表扫描，所以只在确实不够用的时候才跑。
    const ftsHitCount = ftsLists.reduce((n, l) => n + l.length, 0);
    let substringLists: SearchHit[][] = [];

    if (ftsHitCount < SUBSTRING_FALLBACK_THRESHOLD) {
        substringLists = queries.map((query) =>
            chunksRepo.searchSubstring({
                userId,
                query,
                sessionId,
                fileIds,
                limit: PER_QUERY_LIMIT,
            })
        );
    }

    // ④ RRF 融合：各路 × N 个查询
    const fused = rrfFuse([
        ...ftsLists.map((hits) => ({ hits, weight: WEIGHT_FTS })),
        ...vectorLists.map((hits) => ({ hits, weight: WEIGHT_VECTOR })),
        ...substringLists.map((hits) => ({ hits, weight: WEIGHT_SUBSTRING })),
    ]);

    // ⑤ 父块归并 → 排序 → 单文件配额 → 截断
    const merged = mergeByParent(Array.from(fused.values()));
    merged.sort((a, b) => b.score - a.score);

    const hits = applyPerFileQuota(merged, MAX_PER_FILE).slice(0, limit);

    return {
        hits,
        queries,
        rewritten: rw.rewritten,
        usedFts: usedFts || substringLists.some((l) => l.length > 0),
        usedVector,
    };
}

/**
 * 把检索结果渲染成给模型看的文本。
 *
 * 带上来源标注（文件名 + 标题路径）是刻意的：模型据此能在回答里说
 * "根据《员工手册》第二章"，用户也就能自己去核对，大幅降低幻觉的危害。
 */
export function formatHitsForPrompt(hits: FusedHit[]): string {
    if (hits.length === 0) return "（知识库中没有找到相关内容）";

    return hits
        .map((h, i) => {
            const where = h.headingPath
                ? `${h.fileName} › ${h.headingPath}`
                : h.fileName;
            const body = h.parentContent && h.parentContent.length > 0
                ? h.parentContent
                : h.content;
            return `[${i + 1}] 来源：${where}\n${body}`;
        })
        .join("\n\n---\n\n");
}
