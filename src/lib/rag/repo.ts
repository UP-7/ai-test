/**
 * 知识库数据访问层（RAG 阶段 2）
 *
 * 负责 chunks 表的写入 / 清理 / 全文检索。
 * 向量检索留到阶段 3，届时在 search 外面再包一层 RRF 融合即可，
 * 本层接口不需要改。
 */
import { db, isFtsAvailable } from "@/lib/db";
import type { Chunk } from "./chunk";

// ========== 类型 ==========

export interface ChunkRow {
    id: number;
    user_id: string;
    session_id: string | null;
    file_id: string;
    file_name: string;
    chunk_index: number;
    heading_path: string | null;
    content: string;
    parent_content: string | null;
    created_at: number;
}

export interface SearchHit {
    id: number;
    fileId: string;
    fileName: string;
    chunkIndex: number;
    headingPath: string | null;
    content: string;
    parentContent: string | null;
    /** BM25 分数（负数，越小越相关），已转成「越大越相关」的正向分 */
    score: number;
}

export interface IndexFileInput {
    userId: string;
    sessionId: string | null;
    fileId: string;
    fileName: string;
    chunks: Chunk[];
}

// ========== 查询词构造 ==========

/**
 * 中英文停用词。
 * trigram 索引下，「的」「什么」这类词会匹配到几乎所有文档，
 * 不剔掉会让 BM25 排序完全失效。
 */
const STOPWORDS = new Set([
    "的", "了", "是", "在", "和", "与", "及", "或", "也", "都", "就", "还", "很",
    "吗", "呢", "吧", "啊", "请", "帮我", "告诉我", "什么", "怎么", "如何", "为什么",
    "哪些", "哪个", "这个", "那个", "可以", "需要", "一下", "关于", "介绍", "说明",
    "the", "a", "an", "is", "are", "was", "were", "of", "to", "and", "or", "in",
    "on", "for", "what", "how", "why", "which", "please", "tell", "me", "about",
]);

/** trigram 分词器要求查询串至少 3 个字符 */
const MIN_TERM_LEN = 3;

/**
 * 长词滑窗的窗口大小，从粗到细。
 *
 * 多粒度是必要的：查询"出差住宿费能报多少钱"里，4 字窗口只能产出
 * "出差住宿""差住宿费""住宿费能"，而原文写的是"住宿费标准"——
 * 一个都对不上；补上 3 字窗口才能拿到"住宿费"命中。
 * 3 字是 trigram 的最小可查单位，再小 SQLite 直接返回空。
 */
const WINDOW_LENS = [4, 3];
const WINDOW_STEP = 2;

/** 单次查询最多用多少个词，防止 MATCH 表达式爆炸 */
const MAX_TERMS = 16;

/**
 * 把自然语言问题转成 FTS5 MATCH 表达式。
 *
 * trigram 分词本质是「子串匹配」：查询串必须作为连续子串出现在文档里。
 * 所以不能把整句丢进去（"公司的退款规则是什么" 不会出现在原文中），
 * 必须先切成短片段：
 *   1. 按标点/空白切片 → 2. 去停用词 → 3. 过长片段按滑窗再切 → 4. OR 连接
 *
 * 返回 null 表示「没有可用查询词」，调用方应跳过检索而不是查空串
 * （空 MATCH 表达式会让 SQLite 抛语法错误）。
 */
export function buildFtsQuery(query: string): string | null {
    if (!query) return null;

    // 保留中日韩、字母、数字；其余一律当分隔符
    const raw = query
        .split(/[^\p{Script=Han}\p{L}\p{N}]+/u)
        .map((s) => s.trim())
        .filter(Boolean);

    const terms: string[] = [];
    const seen = new Set<string>();

    const push = (t: string) => {
        const key = t.toLowerCase();
        if (t.length < MIN_TERM_LEN) return;
        if (STOPWORDS.has(key)) return;
        if (seen.has(key)) return;
        seen.add(key);
        terms.push(t);
    };

    for (const token of raw) {
        if (STOPWORDS.has(token.toLowerCase())) continue;

        // 整词先保留：命中整词说明原文有完全一致的表述，BM25 下它贡献的分最高
        push(token);

        // 再补多粒度滑窗。中文没有空格，"差旅报销标准" 这种复合词在原文里
        // 很可能只以 "差旅报销" 甚至 "报销" 的形式出现，不滑窗就是零召回。
        for (const win of WINDOW_LENS) {
            if (token.length <= win) continue;
            for (let i = 0; i + win <= token.length; i += WINDOW_STEP) {
                push(token.slice(i, i + win));
                if (terms.length >= MAX_TERMS) break;
            }
            if (terms.length >= MAX_TERMS) break;
        }
    }

    if (terms.length === 0) return null;

    // FTS5 字符串里的双引号用两个双引号转义
    return terms
        .slice(0, MAX_TERMS)
        .map((t) => `"${t.replace(/"/g, '""')}"`)
        .join(" OR ");
}

// ========== 子串兜底 ==========

/** 兜底检索最多用几个词 */
const MAX_SUBSTRING_TERMS = 6;

/**
 * 提取适合做子串匹配的词。
 *
 * 存在的理由是 trigram 的一个硬限制：**查询串少于 3 个字符就查不到任何东西**。
 * 而中文里双字词恰恰是最高频的查询单位 —— "退款""迟到""报销""住宿"，
 * 用户张口就来。这些词在 FTS5 里是彻底的盲区。
 *
 * 所以额外留一条 LIKE '%词%' 的通路。全表扫描听起来吓人，但知识库是
 * 按用户隔离的，单用户几千行、每行几百字，扫一遍是毫秒级，而且只在
 * FTS 召回不足时才触发。
 */
export function extractSubstringTerms(query: string): string[] {
    if (!query) return [];

    const out: string[] = [];
    const seen = new Set<string>();

    for (const token of query.split(/[^\p{Script=Han}\p{L}\p{N}]+/u)) {
        const t = token.trim();
        if (t.length < 2 || t.length > 8) continue;
        if (STOPWORDS.has(t.toLowerCase())) continue;
        if (seen.has(t)) continue;
        seen.add(t);
        out.push(t);
        if (out.length >= MAX_SUBSTRING_TERMS) break;
    }

    // 长词切出双字片段："迟到怎么算" → "迟到""到怎""怎么""么算"，
    // 其中"迟到"正是原文里的词
    if (out.length < MAX_SUBSTRING_TERMS) {
        for (const token of query.split(/[^\p{Script=Han}]+/u)) {
            if (token.length < 3) continue;
            for (let i = 0; i + 2 <= token.length; i++) {
                const bi = token.slice(i, i + 2);
                if (seen.has(bi) || STOPWORDS.has(bi)) continue;
                seen.add(bi);
                out.push(bi);
                if (out.length >= MAX_SUBSTRING_TERMS) break;
            }
            if (out.length >= MAX_SUBSTRING_TERMS) break;
        }
    }

    return out;
}

/** 转义 LIKE 通配符，防止用户输入的 % 把查询变成全匹配 */
function escapeLike(s: string): string {
    return s.replace(/[\\%_]/g, "\\$&");
}

// ========== Repo ==========

export const chunksRepo = {
    /**
     * 写入一个文件的全部切块（先删旧的，支持重复索引同一文件）。
     * 整体一个事务：要么全有要么全无，避免半个文件被检索到。
     *
     * @returns 新插入的 chunk id 列表，调用方拿它去排向量化队列
     */
    indexFile({ userId, sessionId, fileId, fileName, chunks }: IndexFileInput): number[] {
        if (chunks.length === 0) return [];

        const ids: number[] = [];
        const now = Date.now();
        const tx = db.transaction(() => {
            db.prepare(`DELETE FROM chunks WHERE user_id = ? AND file_id = ?`).run(
                userId,
                fileId
            );

            const stmt = db.prepare(
                `INSERT INTO chunks
                    (user_id, session_id, file_id, file_name, chunk_index,
                     heading_path, content, parent_content, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            );

            for (const c of chunks) {
                const info = stmt.run(
                    userId,
                    sessionId,
                    fileId,
                    fileName,
                    c.index,
                    c.headingPath || null,
                    c.content,
                    c.parentContent || null,
                    now
                );
                ids.push(Number(info.lastInsertRowid));
            }
        });

        tx();
        return ids;
    },

    /**
     * 回填 session_id。
     *
     * 上传时不知道文件属于哪个会话（用户可能上传完又切会话），
     * 所以上传阶段写 NULL，chat API 第一次真正用到这些附件时再绑定。
     * 只更新 session_id IS NULL 的行，避免把已归属的块抢到别的会话。
     */
    bindSession(userId: string, fileIds: string[], sessionId: string): number {
        if (fileIds.length === 0) return 0;

        const placeholders = fileIds.map(() => "?").join(",");
        const info = db
            .prepare(
                `UPDATE chunks SET session_id = ?
                 WHERE user_id = ? AND session_id IS NULL
                   AND file_id IN (${placeholders})`
            )
            .run(sessionId, userId, ...fileIds);

        return info.changes;
    },

    /** 按文件 id 批量删除（会话删除、附件删除时调用） */
    removeByFileIds(userId: string, fileIds: string[]): number {
        if (fileIds.length === 0) return 0;

        const placeholders = fileIds.map(() => "?").join(",");
        const info = db
            .prepare(
                `DELETE FROM chunks WHERE user_id = ? AND file_id IN (${placeholders})`
            )
            .run(userId, ...fileIds);

        return info.changes;
    },

    /** 按会话删除（兜底：消息里没记全附件时也不会残留） */
    removeBySession(userId: string, sessionId: string): number {
        const info = db
            .prepare(`DELETE FROM chunks WHERE user_id = ? AND session_id = ?`)
            .run(userId, sessionId);
        return info.changes;
    },

    /** 某文件已索引的块数（0 表示没索引过） */
    countByFile(userId: string, fileId: string): number {
        const row = db
            .prepare(
                `SELECT COUNT(*) AS n FROM chunks WHERE user_id = ? AND file_id = ?`
            )
            .get(userId, fileId) as { n: number };
        return row.n;
    },

    /** 列出用户已索引的文件（去重），用于给模型展示知识库清单 */
    listFiles(
        userId: string,
        sessionId?: string | null
    ): Array<{ fileId: string; fileName: string; chunkCount: number }> {
        const sql = sessionId
            ? `SELECT file_id AS fileId, file_name AS fileName, COUNT(*) AS chunkCount
               FROM chunks
               WHERE user_id = ? AND (session_id = ? OR session_id IS NULL)
               GROUP BY file_id, file_name
               ORDER BY MAX(created_at) DESC`
            : `SELECT file_id AS fileId, file_name AS fileName, COUNT(*) AS chunkCount
               FROM chunks
               WHERE user_id = ?
               GROUP BY file_id, file_name
               ORDER BY MAX(created_at) DESC`;

        const stmt = db.prepare(sql);
        return (
            sessionId ? stmt.all(userId, sessionId) : stmt.all(userId)
        ) as Array<{ fileId: string; fileName: string; chunkCount: number }>;
    },

    /**
     * BM25 全文检索。
     *
     * 注意过滤顺序：user_id / file_id 的条件写在 WHERE 里和 MATCH 并列，
     * SQLite 会先跑 FTS 匹配、再过滤、最后才 ORDER BY + LIMIT，
     * 所以不会出现「别人的块占满了 limit 导致自己的块被挤掉」的问题。
     */
    search(params: {
        userId: string;
        query: string;
        /** 限定会话（同时包含未绑定会话的块）；不传则搜该用户全部 */
        sessionId?: string | null;
        /** 限定文件范围 */
        fileIds?: string[];
        limit?: number;
    }): SearchHit[] {
        const { userId, query, sessionId, fileIds, limit = 8 } = params;

        if (!isFtsAvailable()) return [];

        const match = buildFtsQuery(query);
        if (!match) return [];

        // 注意：MATCH 左侧和 bm25() 必须写 FTS 表的**真实表名**。
        // 在 JOIN 里给它起别名（FROM chunks_fts f ... WHERE f MATCH ?）会报
        // "no such column: f"，SQLite 只在单表简单查询里认别名。
        const conds: string[] = ["chunks_fts MATCH ?", "c.user_id = ?"];
        const args: unknown[] = [match, userId];

        if (sessionId) {
            conds.push("(c.session_id = ? OR c.session_id IS NULL)");
            args.push(sessionId);
        }
        if (fileIds && fileIds.length > 0) {
            conds.push(`c.file_id IN (${fileIds.map(() => "?").join(",")})`);
            args.push(...fileIds);
        }
        args.push(limit);

        try {
            const rows = db
                .prepare(
                    `SELECT c.id, c.file_id AS fileId, c.file_name AS fileName,
                            c.chunk_index AS chunkIndex, c.heading_path AS headingPath,
                            c.content, c.parent_content AS parentContent,
                            bm25(chunks_fts, 1.0, 0.5) AS bm25Score
                     FROM chunks_fts
                     JOIN chunks c ON c.id = chunks_fts.rowid
                     WHERE ${conds.join(" AND ")}
                     ORDER BY bm25Score ASC
                     LIMIT ?`
                )
                .all(...(args as never[])) as Array<
                    Omit<SearchHit, "score"> & { bm25Score: number }
                >;

            // bm25 越小越相关，翻成正向分方便后续和向量分做 RRF 融合
            return rows.map(({ bm25Score, ...rest }) => ({
                ...rest,
                score: -bm25Score,
            }));
        } catch (err) {
            // MATCH 表达式语法问题不应该让对话挂掉
            console.error("[rag/repo] 全文检索失败:", err, { match });
            return [];
        }
    },

    /**
     * 子串兜底检索（LIKE）。
     *
     * 专治 trigram 的盲区：少于 3 个字符的查询词。
     * 打分很朴素 —— 命中了几个词就是几分，剩下的交给 RRF 去融合。
     * 只在 FTS 召回不足时调用，不是常规路径。
     */
    searchSubstring(params: {
        userId: string;
        query: string;
        sessionId?: string | null;
        fileIds?: string[];
        limit?: number;
    }): SearchHit[] {
        const { userId, query, sessionId, fileIds, limit = 8 } = params;

        const terms = extractSubstringTerms(query);
        if (terms.length === 0) return [];

        const patterns = terms.map((t) => `%${escapeLike(t)}%`);

        // 每个词命中 content 或 heading_path 都算一分
        const scoreExpr = patterns
            .map(
                () =>
                    `(CASE WHEN c.content LIKE ? ESCAPE '\\' OR c.heading_path LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)`
            )
            .join(" + ");

        const scoreArgs: string[] = [];
        for (const p of patterns) scoreArgs.push(p, p);

        const conds: string[] = ["c.user_id = ?"];
        const condArgs: unknown[] = [userId];

        if (sessionId) {
            conds.push("(c.session_id = ? OR c.session_id IS NULL)");
            condArgs.push(sessionId);
        }
        if (fileIds && fileIds.length > 0) {
            conds.push(`c.file_id IN (${fileIds.map(() => "?").join(",")})`);
            condArgs.push(...fileIds);
        }

        try {
            const rows = db
                .prepare(
                    `SELECT c.id, c.file_id AS fileId, c.file_name AS fileName,
                            c.chunk_index AS chunkIndex, c.heading_path AS headingPath,
                            c.content, c.parent_content AS parentContent,
                            (${scoreExpr}) AS hitCount
                     FROM chunks c
                     WHERE ${conds.join(" AND ")}
                     ORDER BY hitCount DESC, c.chunk_index ASC
                     LIMIT ?`
                )
                .all(...([...scoreArgs, ...condArgs, limit] as never[])) as Array<
                    Omit<SearchHit, "score"> & { hitCount: number }
                >;

            return rows
                .filter((r) => r.hitCount > 0)
                .map(({ hitCount, ...rest }) => ({ ...rest, score: hitCount }));
        } catch (err) {
            console.error("[rag/repo] 子串检索失败:", err);
            return [];
        }
    },
};
