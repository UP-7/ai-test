/**
 * 向量化（RAG 阶段 3）
 *
 * 为什么要做可插拔 provider：
 * 本项目的对话模型走 DeepSeek，而 **DeepSeek 不提供 embedding 接口**，
 * 所以向量化必须另找来源。三档策略，按优先级自动选择：
 *
 *   1. remote —— 任意 OpenAI 兼容的 /embeddings 接口（硅基流动、百炼、
 *      OpenAI、本地 ollama 都行）。**零新依赖**，配环境变量即用，首选。
 *   2. local  —— @huggingface/transformers 跑 bge-small-zh。可选依赖，
 *      没装就跳过（和 extract.ts 里 unpdf/mammoth 一个套路）。
 *   3. none   —— 两者都没有，向量检索整体关闭，检索退化为纯 BM25。
 *
 * 关键点：第 3 档必须真的能用。知识库不能因为"没配 embedding"就瘫掉，
 * BM25 单独跑在中文短查询上效果本来就不差。
 *
 * 环境变量：
 *   EMBEDDING_BASE_URL   例如 https://api.siliconflow.cn/v1
 *   EMBEDDING_API_KEY    不填则回退用 LLM_API_KEY
 *   EMBEDDING_MODEL      例如 BAAI/bge-m3
 *   EMBEDDING_DISABLED   设为 1 可强制关闭向量检索
 */
import { trackEmbedding } from "@/lib/usage/track";

// ========== 常量 ==========

/** 单次请求最多送多少段文本（多数服务的上限在 32~64） */
const BATCH_SIZE = 32;

/** 单段文本送去向量化前的截断长度（embedding 模型普遍 512 token 窗口） */
const MAX_TEXT_CHARS = 1200;

/** HTTP 超时 */
const TIMEOUT_MS = 30_000;

/** 失败重试次数（不含首次） */
const RETRIES = 1;

/** 本地模型（仅 local provider 用） */
const LOCAL_MODEL = "Xenova/bge-small-zh-v1.5";

// ========== 类型 ==========

export interface EmbeddingProvider {
    /** 入库时记在 chunk_vectors.model 上，换模型后据此识别旧向量 */
    readonly model: string;
    readonly kind: "remote" | "local";
    embed(texts: string[]): Promise<Float32Array[]>;
}

// ========== 向量工具 ==========

/**
 * L2 归一化。
 * 归一化之后余弦相似度就等于点积，检索时每次比较省掉两个 sqrt，
 * 几千个块的暴力扫描因此快一个量级。
 */
export function normalizeVec(v: Float32Array): Float32Array {
    let sum = 0;
    for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
    const norm = Math.sqrt(sum);
    if (norm === 0 || !Number.isFinite(norm)) return v;

    const out = new Float32Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = v[i] / norm;
    return out;
}

/** 点积。两边都已归一化时即余弦相似度，取值 [-1, 1]。 */
export function dot(a: Float32Array, b: Float32Array): number {
    if (a.length !== b.length) return 0;
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
}

/** Float32Array ↔ SQLite BLOB */
export function vecToBlob(v: Float32Array): Buffer {
    return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

export function blobToVec(buf: Buffer): Float32Array {
    // Buffer 可能不是 4 字节对齐（SQLite 返回的切片），对齐不了就拷一份
    if (buf.byteOffset % 4 === 0) {
        return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    }
    const copy = Buffer.from(buf);
    return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
}

// ========== remote provider ==========

type EmbeddingApiResponse = {
    data?: Array<{ embedding?: number[]; index?: number }>;
    /** OpenAI 兼容接口会回传真实消耗，有就用它，没有再退回字符数估算 */
    usage?: { prompt_tokens?: number; total_tokens?: number };
    error?: { message?: string };
};

/** 本批次真实 token 数。provider 不返回 usage 时由调用方估算 */
let lastBatchTokens: number | null = null;

async function postEmbeddings(
    baseUrl: string,
    apiKey: string,
    model: string,
    texts: string[]
): Promise<Float32Array[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
        const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/embeddings`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({ model, input: texts, encoding_format: "float" }),
            signal: controller.signal,
        });

        if (!res.ok) {
            const body = await res.text().catch(() => "");
            throw new Error(`embedding API ${res.status}: ${body.slice(0, 200)}`);
        }

        const json = (await res.json()) as EmbeddingApiResponse;
        if (json.error) throw new Error(json.error.message ?? "embedding API error");

        lastBatchTokens = json.usage?.prompt_tokens ?? json.usage?.total_tokens ?? null;

        const data = json.data;
        if (!Array.isArray(data) || data.length !== texts.length) {
            throw new Error(
                `embedding API 返回条数不匹配: 期望 ${texts.length}，实际 ${data?.length ?? 0}`
            );
        }

        // 按 index 回排：有的服务不保证返回顺序，错位会让向量和文本对不上
        const sorted = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
        return sorted.map((d) => {
            if (!Array.isArray(d.embedding)) throw new Error("embedding 字段缺失");
            return normalizeVec(Float32Array.from(d.embedding));
        });
    } finally {
        clearTimeout(timer);
    }
}

function createRemoteProvider(): EmbeddingProvider | null {
    const baseUrl = process.env.EMBEDDING_BASE_URL?.trim();
    const model = process.env.EMBEDDING_MODEL?.trim();
    // 很多服务 embedding 和 chat 共用一个 key，省掉重复配置
    const apiKey = process.env.EMBEDDING_API_KEY?.trim() || process.env.LLM_API_KEY?.trim();

    if (!baseUrl || !model || !apiKey) return null;

    return {
        model: `remote:${model}`,
        kind: "remote",
        async embed(texts) {
            return postEmbeddings(baseUrl, apiKey, model, texts);
        },
    };
}

// ========== local provider（可选依赖） ==========

type TransformersModule = {
    pipeline: (
        task: string,
        model: string,
        opts?: Record<string, unknown>
    ) => Promise<
        (
            input: string[],
            opts?: Record<string, unknown>
        ) => Promise<{ tolist: () => number[][] }>
    >;
};

/** 本地模型加载很慢（首次要下载权重），缓存住 */
let localExtractor: Promise<
    ((input: string[], opts?: Record<string, unknown>) => Promise<{ tolist: () => number[][] }>) | null
> | null = null;

async function loadLocalExtractor() {
    if (localExtractor) return localExtractor;

    localExtractor = (async () => {
        // 变量 specifier：依赖没装时 TS 不报错、打包器也不介入，交给运行时解析
        const name = "@huggingface/transformers";
        let mod: TransformersModule | null = null;
        try {
            mod = (await import(/* webpackIgnore: true */ name)) as TransformersModule;
        } catch {
            return null;
        }
        if (!mod?.pipeline) return null;

        try {
            return await mod.pipeline("feature-extraction", LOCAL_MODEL);
        } catch (err) {
            console.error("[rag/embedding] 本地模型加载失败:", err);
            return null;
        }
    })();

    return localExtractor;
}

function createLocalProvider(): EmbeddingProvider {
    return {
        model: `local:${LOCAL_MODEL}`,
        kind: "local",
        async embed(texts) {
            const extractor = await loadLocalExtractor();
            if (!extractor) throw new Error("本地 embedding 模型不可用");

            const out = await extractor(texts, { pooling: "mean", normalize: true });
            return out.tolist().map((arr) => normalizeVec(Float32Array.from(arr)));
        },
    };
}

// ========== provider 选择 ==========

/** 'pending' 表示还没探测过；null 表示探测过且不可用 */
let resolvedProvider: EmbeddingProvider | null | "pending" = "pending";

/**
 * 选择 provider。
 * remote 只看环境变量就能判定；local 必须真的加载一次才知道行不行，
 * 所以 local 的探测是异步的 —— 这也是本函数返回 Promise 的原因。
 */
export async function getEmbeddingProvider(): Promise<EmbeddingProvider | null> {
    if (resolvedProvider !== "pending") return resolvedProvider;

    if (process.env.EMBEDDING_DISABLED === "1") {
        resolvedProvider = null;
        return null;
    }

    const remote = createRemoteProvider();
    if (remote) {
        resolvedProvider = remote;
        console.log(`[rag/embedding] 使用远程 provider: ${remote.model}`);
        return remote;
    }

    const extractor = await loadLocalExtractor();
    if (extractor) {
        resolvedProvider = createLocalProvider();
        console.log(`[rag/embedding] 使用本地 provider: ${LOCAL_MODEL}`);
        return resolvedProvider;
    }

    resolvedProvider = null;
    console.log("[rag/embedding] 未配置 embedding，向量检索关闭（仅用 BM25）");
    return null;
}

/** 测试用：清掉探测缓存 */
export function resetEmbeddingProvider(): void {
    resolvedProvider = "pending";
    localExtractor = null;
}

// ========== 对外入口 ==========

export interface EmbedResult {
    model: string;
    dim: number;
    vectors: Float32Array[];
}

/**
 * provider 不返回 usage 时的 token 估算兜底。
 *
 * 用 2.5 字符 ≈ 1 token 粗估（中英混排的经验值）。精度不重要 ——
 * embedding 单价比 chat 低一到两个数量级，这一项在成本报表里的作用是
 * "确认它确实不是大头"，而不是精确计费。
 */
function estimateEmbedTokens(texts: string[]): number {
    let chars = 0;
    for (const t of texts) chars += t.length;
    return Math.ceil(chars / 2.5);
}

/**
 * 批量向量化。
 *
 * 返回 null 的两种情况：没有可用 provider、或全部重试都失败。
 * 调用方一律按「向量检索不可用」处理，不要抛错 —— 这条链路上游是
 * 用户上传和对话，不能因为 embedding 服务抖动就报错。
 */
export async function embedTexts(texts: string[]): Promise<EmbedResult | null> {
    if (texts.length === 0) return null;

    const provider = await getEmbeddingProvider();
    if (!provider) return null;

    const prepared = texts.map((t) => t.slice(0, MAX_TEXT_CHARS));
    const vectors: Float32Array[] = [];

    for (let i = 0; i < prepared.length; i += BATCH_SIZE) {
        const batch = prepared.slice(i, i + BATCH_SIZE);

        let lastErr: unknown = null;
        let ok = false;

        for (let attempt = 0; attempt <= RETRIES; attempt++) {
            const startedAt = Date.now();
            lastBatchTokens = null;
            try {
                vectors.push(...(await provider.embed(batch)));
                ok = true;
                // 按**批次**记账而不是按整次调用：重试过的批次会落多条，
                // 这是刻意的 —— 失败重试真实地多花了一次 input token，
                // 合并成一条会让"重试造成的浪费"从账上消失。
                trackEmbedding({
                    model: provider.model,
                    inputTokens: lastBatchTokens ?? estimateEmbedTokens(batch),
                    durationMs: Date.now() - startedAt,
                    ok: true,
                    skip: provider.kind === "local",
                });
                break;
            } catch (err) {
                lastErr = err;
                trackEmbedding({
                    model: provider.model,
                    inputTokens: estimateEmbedTokens(batch),
                    durationMs: Date.now() - startedAt,
                    ok: false,
                    skip: provider.kind === "local",
                });
                // 简单退避，避免限流时连环撞墙
                if (attempt < RETRIES) await new Promise((r) => setTimeout(r, 800));
            }
        }

        if (!ok) {
            console.error("[rag/embedding] 批次失败，放弃本次向量化:", lastErr);
            return null;
        }
    }

    const dim = vectors[0]?.length ?? 0;
    if (dim === 0) return null;

    // 维度不一致说明服务端行为异常，宁可整批丢弃也不要写进库里污染检索
    if (vectors.some((v) => v.length !== dim)) {
        console.error("[rag/embedding] 返回向量维度不一致，丢弃");
        return null;
    }

    return { model: provider.model, dim, vectors };
}

/** 向量化单条文本（查询侧用） */
export async function embedQuery(text: string): Promise<EmbedResult | null> {
    const r = await embedTexts([text]);
    return r && r.vectors.length > 0 ? r : null;
}
