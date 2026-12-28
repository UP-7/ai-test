/**
 * 上下文管理编排层
 *
 * 把 token 估算、工具结果折叠、预算裁剪、历史摘要串成一条**逐级升级**的流水线：
 *
 *   L0 none       预算够用 → 原样放行（绝大多数短会话走这条，零额外开销）
 *   L1 fold       折叠保护窗口外的大块工具结果（最廉价，信息损失风险最低）
 *   L2 summarize  仍然超 → 从最旧一端整轮丢弃，丢掉的压成摘要挂进 system
 *   L3 emergency  连最近一轮自己都超 → 只留最后一轮并全量折叠
 *
 * 逐级升级而不是一上来就摘要，是因为每一级的代价不同：
 * 折叠是纯本地操作、零延迟零成本；摘要要多一次模型调用、还有信息失真；
 * 应急会丢掉多轮对话。能用便宜手段解决就不用贵的。
 *
 * 分层：
 *   tokens.ts    估算（纯）
 *   compact.ts   折叠 / 切分 / 裁剪（纯）
 *   budget.ts    预算分配（纯）
 *   overflow.ts  溢出识别与流式重试（纯）
 *   summarize.ts 摘要（有 LLM + DB 副作用）
 *   index.ts     编排（本文件）
 */
import type { ModelMessage } from 'ai';
import {
    groupIntoTurns,
    flattenTurns,
    foldOldToolResults,
    trimToBudget,
    emergencyCompact,
    totalTokens,
    uiTurnAnchorIds,
    type Turn,
} from './compact';
import { estimateTokens, estimateMessagesTokens } from './tokens';
import { buildHistorySummary, type DroppedHistory } from './summarize';
import {
    allocateBudget,
    KEEP_FULL_TOOL_TURNS,
    MIN_KEEP_TURNS,
    MAX_STEPS,
    type ContextStats,
} from './budget';

export interface ManagedContext {
    /** 送给 streamText 的 messages */
    messages: ModelMessage[];
    /** 追加到 system prompt 末尾的摘要块（无摘要时为空串） */
    systemSuffix: string;
    stats: ContextStats;
}

/**
 * 构建受管上下文。
 *
 * 纯防御性实现：任何一步出问题都能退回"原样放行"。
 * 上下文管理是优化手段，不该成为主链路新的故障源。
 */
export async function buildManagedContext(params: {
    sessionId: string;
    modelMessages: ModelMessage[];
    systemPrompt: string;
    /** 与 modelMessages 同源的 UIMessage 列表，仅用于取摘要锚点的消息 id */
    uiMessages: Array<{ role: string; id?: string }>;
}): Promise<ManagedContext> {
    const { sessionId, modelMessages, systemPrompt, uiMessages } = params;

    const systemTokens = estimateTokens(systemPrompt);
    const budget = allocateBudget(systemTokens);

    let turns: Turn[] = groupIntoTurns(modelMessages);
    const originalTokens = totalTokens(turns);
    const turnsTotal = turns.length;

    // 锚点与轮次按下标一一对应，前提是两边轮数相同（convertToModelMessages
    // 不改变 role 序列，所以正常情况必然相等）。不等就说明这个假设被破坏了，
    // 此时退化为"不锚定"（每轮重建摘要），而不是冒错配的风险。
    const anchorIds = uiTurnAnchorIds(uiMessages);
    const anchorsUsable = anchorIds.length === turnsTotal;
    if (!anchorsUsable && turnsTotal > 0) {
        console.warn(
            `[context] 锚点与轮次数量不一致（ui=${anchorIds.length} model=${turnsTotal}），` +
                '本轮摘要退化为整段重建'
        );
    }

    /** 把被丢弃的轮次连同其锚点打包给摘要层 */
    const toDropped = (droppedTurns: Turn[]): DroppedHistory => ({
        messagesByTurn: droppedTurns.map((t) => t.messages),
        anchorIds: anchorsUsable ? anchorIds.slice(0, droppedTurns.length) : [],
    });

    const NOTHING_DROPPED: DroppedHistory = { messagesByTurn: [], anchorIds: [] };

    const stats: ContextStats = {
        level: 'none',
        originalTokens,
        finalTokens: originalTokens,
        estimatedInput: systemTokens + originalTokens,
        historyBudget: budget.history,
        systemTokens,
        summaryTokens: 0,
        turnsTotal,
        turnsKept: turnsTotal,
        turnsDropped: 0,
        foldedParts: 0,
        savedTokens: 0,
        summaryRegenerated: false,
        summaryRebuilt: false,
    };

    // ---------- L0：预算够用 ----------
    // 注意：即使没超预算，只要这个会话**历史上**压缩过，摘要就必须继续挂着。
    // 否则摘要会随预算松紧忽隐忽现，模型对早期内容的记忆出现跳变 ——
    // 用户会看到"刚才还记得、现在又不记得了"这种最难排查的现象。
    if (originalTokens <= budget.history) {
        const summary = await buildHistorySummary(sessionId, NOTHING_DROPPED);
        stats.summaryTokens = summary.tokens;
        stats.estimatedInput = systemTokens + originalTokens + summary.tokens;
        return { messages: modelMessages, systemSuffix: summary.text, stats };
    }

    // ---------- L1：折叠旧工具结果 ----------
    const folded = foldOldToolResults(turns, KEEP_FULL_TOOL_TURNS);
    turns = folded.turns;
    stats.foldedParts = folded.foldedParts;
    stats.savedTokens = folded.savedTokens;
    stats.level = 'fold';

    let current = totalTokens(turns);

    if (current <= budget.history) {
        const summary = await buildHistorySummary(sessionId, NOTHING_DROPPED);
        stats.summaryTokens = summary.tokens;
        stats.finalTokens = current;
        stats.estimatedInput = systemTokens + current + summary.tokens;
        logStats(stats);
        return { messages: flattenTurns(turns), systemSuffix: summary.text, stats };
    }

    // ---------- L2：整轮丢弃 + 摘要 ----------
    const { kept, dropped } = trimToBudget(turns, budget.history, MIN_KEEP_TURNS);
    turns = kept;
    stats.level = 'summarize';
    stats.turnsKept = kept.length;
    stats.turnsDropped = dropped.length;

    const summary = await buildHistorySummary(sessionId, toDropped(dropped));
    stats.summaryTokens = summary.tokens;
    stats.summaryRegenerated = summary.regenerated;
    stats.summaryRebuilt = summary.rebuilt;

    current = totalTokens(turns);

    // ---------- L3：应急 ----------
    // 走到这里说明最近 MIN_KEEP_TURNS 轮自己就超预算（例如用户一次性粘了一万行日志）。
    // 这时宁可把这一轮的工具结果全折了，也要让请求发得出去。
    if (current + summary.tokens > budget.history + budget.reserveSummary) {
        turns = emergencyCompact(turns);
        current = totalTokens(turns);
        stats.level = 'emergency';
        stats.turnsKept = turns.length;
    }

    stats.finalTokens = current;
    stats.estimatedInput = systemTokens + current + summary.tokens;
    logStats(stats);

    return { messages: flattenTurns(turns), systemSuffix: summary.text, stats };
}

function logStats(stats: ContextStats): void {
    console.log(
        `[context] level=${stats.level} ` +
            `history ${stats.originalTokens}→${stats.finalTokens} tok ` +
            `(budget ${stats.historyBudget}) | ` +
            `turns ${stats.turnsKept}/${stats.turnsTotal} (dropped ${stats.turnsDropped}) | ` +
            `folded ${stats.foldedParts} parts saved ${stats.savedTokens} tok | ` +
            `summary ${stats.summaryTokens} tok${
                stats.summaryRegenerated
                    ? stats.summaryRebuilt
                        ? ' (rebuilt)'
                        : ' (incremental)'
                    : ' (cached)'
            } | ` +
            `est.input ${stats.estimatedInput}`
    );
}

/**
 * 真·兜底：把上下文压到最小可用形态。
 * 仅在预检通过、却仍被 provider 判超长时使用（估算偏差兜底）。
 */
export function minimalContext(modelMessages: ModelMessage[]): ModelMessage[] {
    return flattenTurns(emergencyCompact(groupIntoTurns(modelMessages)));
}

export { estimateTokens, estimateMessagesTokens, MAX_STEPS };
export { allocateBudget, type ContextStats, type CompactionLevel } from './budget';
export { isContextOverflowError, withOverflowRetry } from './overflow';
