/**
 * 前后端共享的上下文元数据契约。
 *
 * 单独成文件、且**不 import 任何东西**：它会被客户端组件引用，
 * 放进 budget.ts 的话会把 process.env 读取一起带进浏览器包。
 *
 * 随 assistant 消息的 metadata 下发，并跟着消息一起落库 ——
 * 所以刷新页面、切回旧会话时，这条消息当时的上下文状态依然看得到。
 */

export type CompactionLevelName = 'none' | 'fold' | 'summarize' | 'emergency';

export interface ContextMeta {
    /** 本轮压缩到了哪一级 */
    level: CompactionLevelName;
    /** 压缩后真正送出去的历史 token（估算） */
    usedTokens: number;
    /** 历史预算上限 */
    budgetTokens: number;
    /** 压缩前的历史 token（估算） */
    originalTokens: number;
    /** 摘要占用的 token */
    summaryTokens: number;
    turnsTotal: number;
    turnsKept: number;
    turnsDropped: number;
    foldedParts: number;
    savedTokens: number;
    /** 是否因上下文超长触发过降级重试 */
    overflowRetried?: boolean;
}

/** 挂在 UIMessage.metadata 上的形状 */
export interface ContextMessageMetadata {
    context?: ContextMeta;
}

/** 1234 → "1.2K"，用于紧凑展示 */
export function formatTokens(n: number): string {
    if (!Number.isFinite(n) || n < 0) return '0';
    if (n < 1000) return String(Math.round(n));
    return `${(n / 1000).toFixed(1)}K`;
}

export const LEVEL_LABEL: Record<CompactionLevelName, string> = {
    none: '未压缩',
    fold: '已折叠旧工具结果',
    summarize: '已压缩历史',
    emergency: '已应急压缩',
};
