/**
 * 上下文溢出兜底重试（上下文管理阶段 5）
 *
 * 预算层（index.ts）是基于**估算**的，而估算必然有偏差：
 * 换模型、换语言配比、provider 侧 system 包装不同，都可能让实际 token 超出预期。
 * 所以除了"事前预防"，还需要"事后能救一次"。
 *
 * 难点在于这是个流式接口 —— Response 一旦返回就不能重来。
 * 这里的解法是**首帧缓冲**：
 *
 *   1. 模型流刚开始时只会吐 start / start-step 这类控制帧，不含任何内容；
 *      先把它们攒在缓冲区里，不往客户端发。
 *   2. 如果在"还没发出任何实质内容"之前收到了上下文超长错误，
 *      就丢掉缓冲、改用压到最小的上下文重开一条流，客户端完全无感。
 *   3. 一旦已经吐出过实质内容（文本/工具调用），就不再重试 ——
 *      此时重来会让用户看到内容被回滚，比直接报错更糟。
 *
 * 之所以能这么做，是因为 AI SDK 的 `result.stream` 是 tee 流：
 * 每次访问拿到的是独立分支，包一层不会影响 consumeStream 的服务端续跑。
 */
// ========== 溢出识别 ==========

const OVERFLOW_PATTERNS = [
    'context_length_exceeded',
    'maximum context length',
    'context length',
    'too many tokens',
    'reduce the length',
    'prompt is too long',
    'exceeds the maximum',
];

/**
 * 判断一个错误是不是"上下文超长"。
 *
 * 只能靠关键词匹配：各家 provider 的报法完全不统一 ——
 * OpenAI 给结构化的 code=context_length_exceeded，
 * DeepSeek 只在 message 里塞一句英文，还有的包了两层 error 对象。
 * 所以这里把所有可能的字段都摊平成一个字符串再匹配。
 */
export function isContextOverflowError(error: unknown): boolean {
    if (!error) return false;

    const bag: string[] = [];
    if (typeof error === 'string') bag.push(error);
    if (error instanceof Error) bag.push(error.message, error.name);

    if (typeof error === 'object') {
        const e = error as Record<string, unknown>;
        for (const key of ['message', 'code', 'type', 'error']) {
            const v = e[key];
            if (typeof v === 'string') {
                bag.push(v);
            } else if (v && typeof v === 'object') {
                const inner = v as Record<string, unknown>;
                if (typeof inner.message === 'string') bag.push(inner.message);
                if (typeof inner.code === 'string') bag.push(inner.code);
            }
        }
    }

    const haystack = bag.join(' ').toLowerCase();
    return OVERFLOW_PATTERNS.some((p) => haystack.includes(p));
}

// ========== 流式重试 ==========

/** 不含实质内容、可以安全缓冲并在重试时丢弃的控制帧 */
const BUFFERABLE_TYPES = new Set(['start', 'start-step']);

type StreamPart = { type?: string; error?: unknown };

export interface OverflowRetryOptions<T extends StreamPart> {
    /** 首次尝试的流 */
    primary: ReadableStream<T>;
    /** 懒创建降级流：只有真的溢出时才会被调用，不会平白多花一次请求 */
    createFallback: () => ReadableStream<T>;
    /** 真的触发了重试时回调（用于打点 / 修正统计） */
    onRetry?: (error: unknown) => void;
}

/**
 * 包装模型流，在"首帧阶段遇到上下文超长"时自动换用降级上下文重开。
 * 其他任何错误、以及内容已开始输出后的错误，都原样透传。
 */
export function withOverflowRetry<T extends StreamPart>(
    options: OverflowRetryOptions<T>
): ReadableStream<T> {
    const { primary, createFallback, onRetry } = options;

    let reader: ReadableStreamDefaultReader<T> = primary.getReader();
    /** 首帧缓冲：还没确定这条流能不能成功之前，控制帧先不外发 */
    let buffer: T[] = [];
    /** 是否已经向客户端发出过实质内容 —— 一旦为 true 就失去重试资格 */
    let committed = false;
    let retried = false;

    const flushBuffer = (controller: ReadableStreamDefaultController<T>) => {
        for (const part of buffer) controller.enqueue(part);
        buffer = [];
    };

    /** 切到降级流；切完之后由 pull 循环继续从新 reader 拉取 */
    const switchToFallback = async (error: unknown): Promise<void> => {
        retried = true;
        buffer = [];
        onRetry?.(error);
        console.warn('[context/overflow] 上下文超长，改用最小上下文重试一次');

        try {
            await reader.cancel();
        } catch {
            /* 原流已经坏了，取消失败无所谓 */
        }

        reader = createFallback().getReader();
    };

    return new ReadableStream<T>({
        async pull(controller) {
            while (true) {
                let result: ReadableStreamReadResult<T>;

                try {
                    result = await reader.read();
                } catch (err) {
                    // 流以 reject 的方式失败（而不是 error 帧）
                    if (!committed && !retried && isContextOverflowError(err)) {
                        await switchToFallback(err);
                        continue;
                    }
                    controller.error(err);
                    return;
                }

                if (result.done) {
                    flushBuffer(controller);
                    controller.close();
                    return;
                }

                const part = result.value;
                const type = part?.type;

                // AI SDK 把模型错误包成 error 帧而不是 reject
                if (type === 'error') {
                    if (!committed && !retried && isContextOverflowError(part.error)) {
                        await switchToFallback(part.error);
                        continue;
                    }
                    flushBuffer(controller);
                    controller.enqueue(part);
                    return;
                }

                // 控制帧：先攒着，等确认这条流活着再发
                if (!committed && type && BUFFERABLE_TYPES.has(type)) {
                    buffer.push(part);
                    continue;
                }

                // 实质内容：把缓冲一起放出去，此后不再具备重试资格
                if (!committed) {
                    committed = true;
                    flushBuffer(controller);
                }

                controller.enqueue(part);
                return;
            }
        },

        async cancel(reason) {
            try {
                await reader.cancel(reason);
            } catch {
                /* ignore */
            }
        },
    });
}
