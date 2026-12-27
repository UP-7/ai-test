/**
 * 向量化后台队列（RAG 阶段 3）
 *
 * 为什么必须异步：
 * 一个 50 页的 PDF 能切出 300 多个块，远程 embedding 按 32 条一批要走
 * 10 次 HTTP。放在上传请求里同步做，用户要对着转圈等十几秒 —— 而且
 * 这段时间里切块早就写好了，BM25 检索已经可用，没有理由阻塞。
 *
 * 所以上传链路只做「切块入库」，向量化丢进这个进程内串行队列慢慢补。
 * 期间检索自动退化为纯 BM25，向量补齐后无感升级为混合检索。
 *
 * 为什么是串行：embedding 服务基本都有 RPM 限流，并发只会换来 429。
 *
 * 注意适用边界：这是**进程内**队列，依赖长驻进程（next dev / next start）。
 * 若将来迁到 serverless，请换成外部队列或改为检索时懒向量化。
 */
import { embedChunks, findPendingChunkIds } from "./vector";
import { getEmbeddingProvider } from "./embedding";

/** 一次从库里捞多少个待处理块 */
const SWEEP_BATCH = 100;

/** 连续失败多少次后进入冷却 */
const MAX_CONSECUTIVE_FAILURES = 3;

/** 冷却时长：embedding 服务挂了的时候别死命重试 */
const COOLDOWN_MS = 60_000;

interface QueueState {
    pending: number[];
    running: boolean;
    failures: number;
    cooldownUntil: number;
    /** 累计统计，调试用 */
    done: number;
}

// dev 热重载会重新求值模块，但队列状态必须延续，否则会出现两个 drain 并发跑
declare global {
    var __ragEmbedQueue: QueueState | undefined;
}

const state: QueueState =
    globalThis.__ragEmbedQueue ??
    (globalThis.__ragEmbedQueue = {
        pending: [],
        running: false,
        failures: 0,
        cooldownUntil: 0,
        done: 0,
    });

/**
 * 把块加入向量化队列并尝试启动消费。
 * 立即返回，不等待向量化完成。
 */
export function enqueueEmbedding(chunkIds: number[]): void {
    if (chunkIds.length === 0) return;
    state.pending.push(...chunkIds);
    kick();
}

/**
 * 启动消费循环（幂等）。
 *
 * 用 setImmediate 而不是直接 await：调用方往往是 HTTP handler，
 * 必须让它立刻返回响应，向量化在同一进程的后续 tick 里跑。
 */
export function kick(): void {
    if (state.running) return;
    if (Date.now() < state.cooldownUntil) return;

    state.running = true;
    setImmediate(() => {
        void drain().finally(() => {
            state.running = false;
        });
    });
}

async function drain(): Promise<void> {
    const provider = await getEmbeddingProvider();
    if (!provider) {
        // 没配 embedding：清掉队列，别让它一直堆在内存里
        state.pending.length = 0;
        return;
    }

    while (true) {
        if (Date.now() < state.cooldownUntil) return;

        let batch = state.pending.splice(0, SWEEP_BATCH);

        // 显式入队的消化完了，再去库里扫一遍漏网的。
        // 这一步同时承担两个职责：
        //   1. 补上进程重启前没来得及向量化的块
        //   2. 换 embedding 模型后自动重建全部向量（model 不匹配即视为缺失）
        if (batch.length === 0) {
            batch = findPendingChunkIds(provider.model, SWEEP_BATCH);
            if (batch.length === 0) return;
        }

        try {
            const n = await embedChunks(batch);

            if (n === 0) {
                // embedChunks 返回 0 = provider 失效或整批失败
                state.failures++;
                if (state.failures >= MAX_CONSECUTIVE_FAILURES) {
                    state.cooldownUntil = Date.now() + COOLDOWN_MS;
                    state.failures = 0;
                    console.warn(
                        `[rag/queue] 连续失败，冷却 ${COOLDOWN_MS / 1000}s 后重试`
                    );
                    return;
                }
                // 失败的批次不重新入队：findPendingChunkIds 下一轮会把它们再捞出来，
                // 重新 push 反而可能和 sweep 结果重复。
                continue;
            }

            state.failures = 0;
            state.done += n;
        } catch (err) {
            // embedChunks 内部已经吞了大部分异常，这里兜数据库层面的意外
            console.error("[rag/queue] 批次异常:", err);
            state.failures++;
            if (state.failures >= MAX_CONSECUTIVE_FAILURES) {
                state.cooldownUntil = Date.now() + COOLDOWN_MS;
                state.failures = 0;
                return;
            }
        }
    }
}

/**
 * 等待队列排空（仅供脚本和测试用）。
 * 生产代码不要调用 —— 那就等于把异步又变回同步了。
 */
export async function waitForDrain(timeoutMs = 120_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    kick();

    while (Date.now() < deadline) {
        if (!state.running && state.pending.length === 0) {
            const provider = await getEmbeddingProvider();
            if (!provider) return true;
            if (findPendingChunkIds(provider.model, 1).length === 0) return true;
            kick();
        }
        await new Promise((r) => setTimeout(r, 200));
    }
    return false;
}

export function queueStats(): {
    pending: number;
    running: boolean;
    done: number;
    coolingDown: boolean;
} {
    return {
        pending: state.pending.length,
        running: state.running,
        done: state.done,
        coolingDown: Date.now() < state.cooldownUntil,
    };
}
