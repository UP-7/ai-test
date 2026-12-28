/**
 * 上下文预算分配（纯函数，无 DB / 无 LLM 依赖）
 *
 * 单独成文件是为了可测：预算是整套上下文管理的"地基参数"，
 * 必须能在不碰 SQLite、不发请求的前提下断言（见 scripts/context-lab.ts）。
 */

const num = (v: string | undefined, fallback: number): number => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** 模型上下文窗口。DeepSeek chat 系列默认 64K，换模型时用 env 覆盖 */
export const CONTEXT_WINDOW = num(process.env.LLM_CONTEXT_WINDOW, 65_536);

/**
 * 安全余量：本地是估算而非真 tokenizer，必须留出偏差空间。
 * 实际偏差可以用 usageRepo.calibration() 拿真实 usage 校准后再调这个值。
 */
export const SAFETY_RATIO = num(process.env.LLM_SAFETY_RATIO, 0.9);

/** 为模型输出预留 */
const RESERVE_OUTPUT = num(process.env.LLM_RESERVE_OUTPUT, 8_000);

/** agent 循环最大步数（与 route 里的 stopWhen 必须一致，所以在这里统一导出） */
export const MAX_STEPS = num(process.env.LLM_MAX_STEPS, 8);

/** 单步工具调用的上下文增量估值：一次 tool-call + 一个被截断的 tool-result */
const PER_STEP_TOKENS = 1_500;

/** 循环预留的上限：不能为了防爆把历史压没了，封顶在可用窗口的 35% */
const LOOP_RESERVE_CAP_RATIO = 0.35;

/** 为摘要预留的位置（摘要实际生成前就要先把坑占住，否则加完摘要又超） */
export const RESERVE_SUMMARY = 700;

/** 折叠时保护最近几轮不动 */
export const KEEP_FULL_TOOL_TURNS = num(process.env.LLM_KEEP_FULL_TOOL_TURNS, 2);

/** 无论预算多紧都要保住的最近轮数 */
export const MIN_KEEP_TURNS = 1;

/** 历史预算的地板值：再怎么挤也要留点位置，否则等于没有多轮对话 */
const HISTORY_FLOOR = 2_000;

export interface Budget {
    usable: number;
    system: number;
    reserveOutput: number;
    reserveLoop: number;
    reserveSummary: number;
    history: number;
}

/**
 * 分配本次请求的 token 预算。
 *
 * === 这里最关键、也最容易被忽略的是 reserveLoop ===
 * 这是个 agent：stopWhen=stepCountIs(MAX_STEPS) 意味着一次请求内部最多还会
 * 往上下文里追加 MAX_STEPS 轮 tool-call + tool-result。
 * 只按"发出去的首帧"卡预算，首帧刚好塞满窗口的会话会在第 3、4 步才爆 ——
 * 那时 token 已经花掉了，用户还拿不到答案，而且错误发生在循环内部更难定位。
 */
export function allocateBudget(systemTokens: number): Budget {
    const usable = Math.floor(CONTEXT_WINDOW * SAFETY_RATIO);

    const reserveLoop = Math.min(
        MAX_STEPS * PER_STEP_TOKENS,
        Math.floor(usable * LOOP_RESERVE_CAP_RATIO)
    );

    const history = Math.max(
        HISTORY_FLOOR,
        usable - systemTokens - RESERVE_OUTPUT - reserveLoop - RESERVE_SUMMARY
    );

    return {
        usable,
        system: systemTokens,
        reserveOutput: RESERVE_OUTPUT,
        reserveLoop,
        reserveSummary: RESERVE_SUMMARY,
        history,
    };
}

// ========== 压缩分级 ==========

/**
 * L0 none       预算够用，原样放行
 * L1 fold       折叠保护窗口外的大块工具结果
 * L2 summarize  整轮丢弃 + 把丢掉的压成摘要
 * L3 emergency  只留最后一轮并全量折叠
 */
export type CompactionLevel = 'none' | 'fold' | 'summarize' | 'emergency';

export interface ContextStats {
    level: CompactionLevel;
    /** 压缩前的历史 token 估算 */
    originalTokens: number;
    /** 压缩后真正送出去的历史 token 估算 */
    finalTokens: number;
    /** 含 system + 摘要的首帧总估算 */
    estimatedInput: number;
    historyBudget: number;
    systemTokens: number;
    summaryTokens: number;
    turnsTotal: number;
    turnsKept: number;
    turnsDropped: number;
    foldedParts: number;
    savedTokens: number;
    /** 摘要是否真的调了模型（用于区分缓存命中） */
    summaryRegenerated: boolean;
    /** 摘要锚点失效、整段重建（历史被重写过的信号） */
    summaryRebuilt: boolean;
}
