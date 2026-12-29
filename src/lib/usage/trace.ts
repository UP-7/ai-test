/**
 * 请求级 trace 上下文
 *
 * 解决的问题：一次用户请求内部会发生 6 类模型调用（主对话、摘要、查询改写、
 * 子 agent、embedding…），它们分散在 src/lib 下互不相识的模块里。要把这些
 * 调用归到同一笔账下，每条记录都需要带上同一个 traceId。
 *
 * === 为什么用 AsyncLocalStorage 而不是层层传参 ===
 *
 * traceId 是典型的**横切关注点**：它和业务逻辑无关，但每一层都要用到。
 * 层层传参的代价：
 *   route → buildManagedContext → buildHistorySummary        （3 层）
 *   route → tools/knowledge → rag/search → embedQuery        （4 层）
 * 要给这 7 个函数的签名都塞一个 traceId，而且以后每新增一个调用点，
 * 整条链路都要再改一遍。签名污染会一直蔓延到纯函数层（budget / compact
 * 这些刻意保持无副作用的模块）。
 *
 * AsyncLocalStorage 是 Node 原生的，在同一条异步调用链里自动透传，
 * 中间层完全不需要感知。
 *
 * === 必须可降级 ===
 *
 * 拿不到上下文时一律返回 null 而不是抛错：trace 丢失只是少一个归因维度，
 * 而漏记整条用量才是真正的损失。离线脚本（索引文档、跑 lab）本来就不在
 * 请求上下文里，traceId=null 是它们的正常状态，不是异常。
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface TraceContext {
    traceId: string;
    userId: string;
    sessionId: string;
}

const storage = new AsyncLocalStorage<TraceContext>();

export function newTraceId(): string {
    return (
        globalThis.crypto?.randomUUID?.() ??
        `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
    );
}

/** 在给定 trace 上下文中执行。内部所有异步调用都能读到它 */
export function runWithTrace<T>(ctx: TraceContext, fn: () => T): T {
    return storage.run(ctx, fn);
}

/**
 * 在**当前**执行上下文里就地绑定 trace，不需要回调包裹。
 *
 * 和 runWithTrace 的取舍：
 *   run()       作用域明确，但要求把整段逻辑塞进回调 —— 对一个已有的
 *               三百行 route handler 来说，等于整体缩进一级，改动面巨大
 *               且全是噪声 diff。
 *   enterWith() 零侵入，代价是作用域隐式（从调用点一直延续到当前异步
 *               上下文结束）。
 *
 * 这里选 enterWith 是安全的，前提很具体：Node 为**每个 HTTP 请求**创建独立的
 * 异步资源，一个请求里 enterWith 设置的 store 不会泄漏到另一个请求。
 * 换句话说，"隐式作用域"的边界恰好就是我们想要的边界——一次请求。
 *
 * ⚠️ 但它管不到"请求已经返回之后才执行"的回调。流式响应的 onFinish 就是
 * 这种情况，那里必须显式传 traceId，不能依赖本函数。
 */
export function enterTrace(ctx: TraceContext): void {
    storage.enterWith(ctx);
}

/** 读取当前 trace 上下文，不在上下文内时返回 null */
export function currentTrace(): TraceContext | null {
    return storage.getStore() ?? null;
}
