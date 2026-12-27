/**
 * 重排序（RAG 阶段 5）
 *
 * ========== 为什么需要它 ==========
 *
 * BM25 和向量检索有一个共同的根本局限：它们都是**独立编码**的。
 * 查询编码成一个向量、文档编码成另一个向量，然后比较两者的距离 ——
 * 编码文档的时候，模型根本不知道查询是什么。
 *
 * 这叫 bi-encoder（双塔），好处是文档向量可以预先算好存库，
 * 检索时只算一次查询编码，所以能在百万级文档上做到毫秒响应。
 * 代价是精度：把一整段话压成一个 1024 维向量，细节必然丢失。
 *
 * Reranker 是 cross-encoder（交叉编码）：把「查询 + 文档」拼成一个序列
 * 一起送进模型，让注意力机制在两者之间自由交互，直接输出一个相关性分。
 * 精度高得多，代价是**无法预计算** —— 每个候选都要跑一次模型。
 *
 * 所以工业界的标准做法是两阶段：
 *   召回（bi-encoder，快而粗）→ 几万篇里捞出几十篇
 *   重排（cross-encoder，慢而准）→ 几十篇里精选出几篇
 *
 * ========== 本项目要靠它解决的两个具体问题 ==========
 *
 * 1. **拒答**（基线仅 12.5%）。RRF 分数不能当置信度用 —— 实测应有答案的
 *    Top1 分落在 0.0098~0.0542，应该拒答的落在 0.0098~0.0306，完全重叠。
 *    因为 RRF 只看排名不看分值，它压根不知道"有多相关"。
 *    而 reranker 给的是绝对分，实测能跨 5 个数量级：
 *      正确答案 0.922 / 同主题答不全 0.025 / 不相关 0.00025 / 无关 0.000016
 *    这才是能设阈值的信号。
 *
 * 2. **同义改写**（hit@1 仅 60%）。向量点积对"换个说法问同一件事"只能
 *    抓个大概，cross-encoder 能真正读懂两边在说同一件事。
 *
 * ========== 环境变量 ==========
 *   RERANK_BASE_URL   例如 https://api.siliconflow.cn/v1
 *   RERANK_API_KEY    不填则依次回退 EMBEDDING_API_KEY → LLM_API_KEY
 *   RERANK_MODEL      例如 BAAI/bge-reranker-v2-m3
 *   RERANK_DISABLED   设为 1 可强制关闭
 */

// ========== 常量 ==========

/** 单次请求最多送多少个候选（多数服务上限在 100 左右） */
const BATCH_SIZE = 64;

/**
 * 单个候选送去重排前的截断长度。
 * bge-reranker-v2-m3 窗口 8192 token，父块最长 1600 字，本来放得下；
 * 留这个限制是为了防御异常长的文档拖垮延迟。
 */
const MAX_DOC_CHARS = 2000;

const TIMEOUT_MS = 20_000;

/** 失败重试次数（不含首次） */
const RETRIES = 1;

// ========== 类型 ==========

export interface RerankProvider {
    readonly model: string;
    /** 返回与 documents 等长的分数数组，顺序对齐输入 */
    score(query: string, documents: string[]): Promise<number[]>;
}

// ========== remote provider ==========

type RerankApiResponse = {
    results?: Array<{ index?: number; relevance_score?: number }>;
    error?: { message?: string };
};

async function postRerank(
    baseUrl: string,
    apiKey: string,
    model: string,
    query: string,
    documents: string[]
): Promise<number[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
        const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/rerank`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                model,
                query,
                documents,
                top_n: documents.length, // 要全部分数，排序在本地做
                return_documents: false, // 原文我们本来就有，省带宽
            }),
            signal: controller.signal,
        });

        if (!res.ok) {
            const body = await res.text().catch(() => "");
            throw new Error(`rerank API ${res.status}: ${body.slice(0, 200)}`);
        }

        const json = (await res.json()) as RerankApiResponse;
        if (json.error) throw new Error(json.error.message ?? "rerank API error");

        const results = json.results;
        if (!Array.isArray(results)) throw new Error("rerank 返回缺少 results");

        // 服务端按分数降序返回，必须用 index 回填到原始顺序 ——
        // 直接按返回顺序取分数会让分数和文档完全错位
        const scores = new Array<number>(documents.length).fill(0);
        for (const r of results) {
            const i = r.index ?? -1;
            if (i >= 0 && i < scores.length) scores[i] = r.relevance_score ?? 0;
        }
        return scores;
    } finally {
        clearTimeout(timer);
    }
}

function createRemoteProvider(): RerankProvider | null {
    const baseUrl = process.env.RERANK_BASE_URL?.trim() || process.env.EMBEDDING_BASE_URL?.trim();
    const model = process.env.RERANK_MODEL?.trim();
    // 多数服务 rerank / embedding / chat 共用一个 key，省掉重复配置
    const apiKey =
        process.env.RERANK_API_KEY?.trim() ||
        process.env.EMBEDDING_API_KEY?.trim() ||
        process.env.LLM_API_KEY?.trim();

    if (!baseUrl || !model || !apiKey) return null;

    return {
        model: `remote:${model}`,
        async score(query, documents) {
            return postRerank(baseUrl, apiKey, model, query, documents);
        },
    };
}

// ========== provider 选择 ==========

let resolvedProvider: RerankProvider | null | "pending" = "pending";

export function getRerankProvider(): RerankProvider | null {
    if (resolvedProvider !== "pending") return resolvedProvider;

    if (process.env.RERANK_DISABLED === "1") {
        resolvedProvider = null;
        return null;
    }

    const remote = createRemoteProvider();
    resolvedProvider = remote;
    if (remote) {
        console.log(`[rag/rerank] 使用重排 provider: ${remote.model}`);
    } else {
        console.log("[rag/rerank] 未配置 rerank，重排关闭（检索结果按 RRF 排序直接返回）");
    }
    return remote;
}

/** 测试用：清掉探测缓存 */
export function resetRerankProvider(): void {
    resolvedProvider = "pending";
}

// ========== 对外入口 ==========

export interface RerankItem {
    /** 送去评分的文本 */
    text: string;
}

/**
 * 给候选打相关性分。
 *
 * 返回 null 表示「重排不可用」—— 没有 provider、或全部重试都失败。
 * 调用方必须能在 null 时保持原有排序继续走，绝不能因为重排挂了就报错：
 * 这条链路上游是用户对话，降级后的结果虽然差一些，但仍然可用。
 */
export async function rerankScores(
    query: string,
    items: RerankItem[]
): Promise<number[] | null> {
    if (items.length === 0) return null;

    const provider = getRerankProvider();
    if (!provider) return null;

    const docs = items.map((it) => it.text.slice(0, MAX_DOC_CHARS));
    const out: number[] = [];

    for (let i = 0; i < docs.length; i += BATCH_SIZE) {
        const batch = docs.slice(i, i + BATCH_SIZE);

        let ok = false;
        let lastErr: unknown = null;

        for (let attempt = 0; attempt <= RETRIES; attempt++) {
            try {
                const scores = await provider.score(query, batch);
                if (scores.length !== batch.length) {
                    throw new Error(
                        `rerank 返回条数不匹配：期望 ${batch.length}，实际 ${scores.length}`
                    );
                }
                out.push(...scores);
                ok = true;
                break;
            } catch (err) {
                lastErr = err;
                if (attempt < RETRIES) await new Promise((r) => setTimeout(r, 600));
            }
        }

        if (!ok) {
            console.error("[rag/rerank] 批次失败，放弃本次重排:", lastErr);
            return null;
        }
    }

    return out;
}
