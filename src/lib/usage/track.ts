/**
 * 统一记账入口
 *
 * === 这个文件存在的理由 ===
 *
 * 改造之前，usage_logs 只在 route.ts 的 onFinish 里写过一次，也就是只记了
 * 主 streamText。但项目里实际有 6 处模型调用：
 *
 *   kind=chat       app/api/chat/route.ts        主对话（含 agent 循环）
 *   kind=summary    lib/context/summarize.ts     历史摘要
 *   kind=rewrite    lib/rag/rewrite.ts           RAG 查询改写
 *   kind=subagent   lib/agents.ts                codeReview / commitMessage / bugFix
 *   kind=subagent   lib/agents/work-reporter.ts  带 15 步工具循环的子 agent
 *   kind=embedding  lib/rag/embedding.ts         索引与检索的向量化
 *
 * 漏记 5/6，成本就会**系统性低估**，而且低估比例随 agent 复杂度上升 ——
 * work-reporter 一次可以跑 15 步，它的消耗完全不出现在主调用的 usage 里。
 * 这不是"统计不全"，是统计结论的方向都可能是错的：你以为该优化上下文压缩，
 * 实际上钱都花在子 agent 上。
 *
 * === 为什么要包一层而不是在每个调用点写 usageRepo.log ===
 *
 * 在调用点直接写有三个问题：
 *   1. 每处都要重复"取 trace、算耗时、try/catch 兜底"这套样板
 *   2. 失败的调用容易被漏记 —— 但失败一样花钱（超时前已经产生了 input token）
 *   3. 新增调用点时很容易忘记记账，而这种遗漏不会报错，只会让数字悄悄变小
 *
 * 包成 trackedGenerateText 之后，"调模型"和"记账"在类型层面绑定：
 * 想调模型就得走这个函数，走了就一定有账。
 */
import { generateText, type ModelMessage } from 'ai';
import { usageRepo, type UsageKind } from '@/lib/db';
import { currentTrace } from './trace';

export type { UsageKind };

export interface TrackOptions {
    kind: UsageKind;
    label?: string;
    model: string;
    /** 不传则从当前 trace 上下文取；都取不到时记为 system / 空会话 */
    userId?: string;
    sessionId?: string;
    traceId?: string | null;
}

/** 当前 trace 之外发生的调用（离线索引、脚本）用这个占位，保持 NOT NULL 约束 */
const OUT_OF_BAND = 'system';

function resolveIdentity(opts: TrackOptions): {
    userId: string;
    sessionId: string;
    traceId: string | null;
} {
    const trace = currentTrace();
    return {
        userId: opts.userId ?? trace?.userId ?? OUT_OF_BAND,
        sessionId: opts.sessionId ?? trace?.sessionId ?? OUT_OF_BAND,
        traceId: opts.traceId !== undefined ? opts.traceId : (trace?.traceId ?? null),
    };
}

export interface UsageNumbers {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    steps?: number;
}

/**
 * 上下文压缩决策指标。只有 kind='chat' 的主链路会填。
 *
 * 单独成一个对象而不是平铺在 TrackOptions 上，是为了让"哪些字段只属于
 * 主链路"在类型上一目了然 —— 平铺的话，摘要/改写的调用点也会看到
 * estimatedInput 这种对它们毫无意义的参数。
 */
export interface CompactionMetrics {
    estimatedInput?: number;
    level?: string;
    turnsKept?: number;
    turnsDropped?: number;
    foldedParts?: number;
    savedTokens?: number;
    summaryTokens?: number;
}

/**
 * 记一条用量。**所有写入 usage_logs 的路径都必须经过这里。**
 *
 * 整个函数体包在 try/catch 里：记账失败绝不能影响业务。
 * 这和 db.ts 里"usage_logs 不加外键"是同一个取向 —— 观测链路永远是
 * 可牺牲的那一方，它不该成为主链路新的故障源。
 *
 * ⚠️ 包装层必须**完整透传**底层字段。这里踩过一次：compaction 这组参数
 * 最初漏在包装层外面，调用方照常传、TypeScript 因对象展开而没报错、
 * 落库却是 0 —— 直接导致 calibration 的 ratio 变成 0。
 * 加一层封装的收益是统一入口，风险就是这种静默丢字段，只能靠用例兜住。
 */
export function trackUsage(
    opts: TrackOptions & {
        usage?: UsageNumbers;
        compaction?: CompactionMetrics;
        durationMs?: number;
        ok?: boolean;
    }
): void {
    try {
        const { userId, sessionId, traceId } = resolveIdentity(opts);
        usageRepo.log({
            sessionId,
            userId,
            model: opts.model,
            kind: opts.kind,
            label: opts.label,
            traceId,
            inputTokens: opts.usage?.inputTokens,
            outputTokens: opts.usage?.outputTokens,
            totalTokens: opts.usage?.totalTokens,
            steps: opts.usage?.steps,
            estimatedInput: opts.compaction?.estimatedInput,
            level: opts.compaction?.level,
            turnsKept: opts.compaction?.turnsKept,
            turnsDropped: opts.compaction?.turnsDropped,
            foldedParts: opts.compaction?.foldedParts,
            savedTokens: opts.compaction?.savedTokens,
            summaryTokens: opts.compaction?.summaryTokens,
            durationMs: opts.durationMs,
            ok: opts.ok,
        });
    } catch (err) {
        console.error('[usage/track] 记账失败（已忽略）:', err);
    }
}

type GenerateTextArgs = Parameters<typeof generateText>[0];

/**
 * generateText 的记账包装。
 *
 * 失败路径同样落库（ok=0）。这点容易被忽略：一次超时的调用，provider 侧
 * 往往已经读完了 prompt，input token 照收。只记成功样本会让"超时率高的
 * 环节"在成本报表上反而显得便宜。
 *
 * 异常原样抛出，不吞 —— 各调用点自己有降级策略（摘要复用旧值、改写回退
 * 原问题），记账层替它们决定怎么降级是越权。
 */
export async function trackedGenerateText(
    opts: TrackOptions,
    args: GenerateTextArgs
): Promise<Awaited<ReturnType<typeof generateText>>> {
    const startedAt = Date.now();
    try {
        const result = await generateText(args);
        trackUsage({
            ...opts,
            usage: {
                inputTokens: result.usage?.inputTokens,
                outputTokens: result.usage?.outputTokens,
                totalTokens: result.usage?.totalTokens,
                steps: result.steps?.length,
            },
            durationMs: Date.now() - startedAt,
            ok: true,
        });
        return result;
    } catch (err) {
        // 失败时拿不到真实 usage，只能记耗时和失败标记。
        // 宁可留一条 token 为 NULL 的记录，也不要让这次调用完全不存在 ——
        // 「某环节失败率 30%」这个事实本身就是观测的目的之一。
        trackUsage({ ...opts, durationMs: Date.now() - startedAt, ok: false });
        throw err;
    }
}

/**
 * embedding 记账。
 *
 * 单独一个函数而不是复用 trackedGenerateText，因为 embedding 走的是裸 fetch，
 * 不经过 AI SDK，拿不到统一的 usage 结构。
 *
 * 本地 provider（transformers.js）不花钱，调用方传 skip=true 直接跳过 ——
 * 把免费调用记成 0 成本看似无害，但会稀释 byKind 报表里的平均值。
 */
export function trackEmbedding(params: {
    model: string;
    /** provider 返回的 prompt_tokens，拿不到时由调用方按字符数估 */
    inputTokens?: number;
    durationMs?: number;
    ok: boolean;
    skip?: boolean;
}): void {
    if (params.skip) return;
    trackUsage({
        kind: 'embedding',
        model: params.model,
        usage: { inputTokens: params.inputTokens },
        durationMs: params.durationMs,
        ok: params.ok,
    });
}

/** 便于单测断言：把 ModelMessage[] 折成可读文本长度，用于 embedding 的 token 估算兜底 */
export function roughTokenCount(texts: string[] | ModelMessage[]): number {
    if (texts.length === 0) return 0;
    if (typeof texts[0] === 'string') {
        return Math.ceil((texts as string[]).join('').length / 2.5);
    }
    return 0;
}
