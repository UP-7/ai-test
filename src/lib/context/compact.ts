/**
 * 上下文压缩原语（上下文管理阶段 2）
 *
 * 这里只做三件纯函数的事，不碰 LLM、不碰 DB：
 *   1. 把扁平的 ModelMessage[] 切成「轮次」（turn），保证 tool-call / tool-result 不被拆散
 *   2. 折叠旧轮次里的大块工具结果（保留头部摘要）
 *   3. 按 token 预算从旧到新丢弃整轮
 *
 * ⚠️ 为什么必须按「轮」而不是按「条」裁剪：
 *   assistant 发出的 tool-call 和随后 tool 消息里的 tool-result 是靠 toolCallId 配对的。
 *   只要按条数丢弃，就有概率丢掉 assistant 却留下它的 tool-result，
 *   或者反过来 —— OpenAI 兼容接口会直接 400：
 *   "messages with role 'tool' must be a response to a preceding message with 'tool_calls'"。
 *   这是裁剪历史最容易踩、而且只在长会话才暴露的坑，所以这里把「成组」作为硬约束。
 */
import type { ModelMessage } from 'ai';
import { estimateMessageTokens, estimateJsonTokens, estimateTokens } from './tokens';

// ========== 配置 ==========

/** 单个工具结果超过这么多 token 才值得折叠（小结果折了也省不下什么，反而丢信息） */
const FOLD_MIN_TOKENS = 120;

/** 折叠后保留的头部字符数，让模型仍知道这个工具当时大致返回了什么 */
const FOLD_KEEP_CHARS = 160;

/** 工具入参超过这么多 token 就截断（极少见，防御 writeFile 把整个文件塞进入参） */
const MAX_TOOL_INPUT_TOKENS = 400;

// ========== 轮次切分 ==========

export interface Turn {
    /** 本轮包含的消息（user + assistant + tool...），顺序不变 */
    messages: ModelMessage[];
    /** 本轮估算 token 数 */
    tokens: number;
    /** 是否包含 user 消息（首组可能是孤立的 assistant，视为非标准轮） */
    hasUser: boolean;
}

function makeTurn(messages: ModelMessage[]): Turn {
    let tokens = 0;
    for (const m of messages) tokens += estimateMessageTokens(m);
    return {
        messages,
        tokens,
        hasUser: messages.some((m) => m.role === 'user'),
    };
}

/**
 * 以 user 消息为分界，把消息序列切成轮次。
 * user 之后到下一个 user 之前的 assistant / tool 消息，全部归属于这一轮。
 */
export function groupIntoTurns(messages: ModelMessage[]): Turn[] {
    const turns: Turn[] = [];
    let buffer: ModelMessage[] = [];

    for (const m of messages) {
        if (m.role === 'user' && buffer.length > 0) {
            turns.push(makeTurn(buffer));
            buffer = [];
        }
        buffer.push(m);
    }

    if (buffer.length > 0) turns.push(makeTurn(buffer));
    return turns;
}

/** 把轮次重新摊平成消息数组 */
export function flattenTurns(turns: Turn[]): ModelMessage[] {
    return turns.flatMap((t) => t.messages);
}

/**
 * 按**同一套切分规则**计算每一轮的锚点消息 id（取该轮最后一条消息的 id）。
 *
 * 为什么需要它：摘要缓存要用消息 id 做锚点，但 ModelMessage 没有 id ——
 * id 只存在于 UIMessage 上。好在 convertToModelMessages 不改变 role 序列，
 * 而切分只看 user 的位置，所以「UIMessage 轮数」与「ModelMessage 轮数」一致，
 * 可以按下标一一对应。
 *
 * 调用方必须校验长度相等（见 index.ts），不等时说明这个假设被破坏了，
 * 应退化为"不锚定"而不是错误对应 —— 错配比没有缓存糟糕得多。
 */
export function uiTurnAnchorIds(messages: Array<{ role: string; id?: string }>): string[] {
    const anchors: string[] = [];
    let last: string | null = null;
    let started = false;

    for (const m of messages) {
        if (m.role === 'user' && started) {
            anchors.push(last ?? '');
            last = null;
        }
        started = true;
        last = m.id ?? last;
    }

    if (started) anchors.push(last ?? '');
    return anchors;
}

export function totalTokens(turns: Turn[]): number {
    let sum = 0;
    for (const t of turns) sum += t.tokens;
    return sum;
}

// ========== 工具结果折叠 ==========

/** 从各种 ToolResultOutput 形态里取出可读文本，用于生成折叠后的头部摘要 */
function outputToText(output: unknown): string {
    if (output == null) return '';
    if (typeof output === 'string') return output;

    if (typeof output === 'object') {
        const o = output as { type?: string; value?: unknown };
        if (o.type === 'text' || o.type === 'error-text') {
            return typeof o.value === 'string' ? o.value : String(o.value ?? '');
        }
        if (o.type === 'json') return estimateJsonTokens(o.value) ? safeStringify(o.value) : '';
    }

    return safeStringify(output);
}

function safeStringify(value: unknown): string {
    try {
        return JSON.stringify(value) ?? '';
    } catch {
        return '';
    }
}

/**
 * 折叠一条工具结果：保留工具名 + 头部摘要，丢弃主体。
 * 明确告诉模型"结果已折叠、需要可重新调用"，避免它把折叠占位当成真实答案。
 */
function foldOutput(toolName: string, output: unknown): { type: 'text'; value: string } {
    const text = outputToText(output);
    const head = text.slice(0, FOLD_KEEP_CHARS).replace(/\s+/g, ' ').trim();

    return {
        type: 'text',
        value:
            `[历史工具结果已折叠以节省上下文 | 工具=${toolName} | 原始长度=${text.length} 字符]` +
            (head ? `\n开头片段：${head}…` : '') +
            `\n如果回答当前问题仍然需要这份完整结果，请重新调用该工具。`,
    };
}

/** 截断过长的工具入参 */
function foldInput(input: unknown): unknown {
    const text = safeStringify(input);
    if (estimateTokens(text) <= MAX_TOOL_INPUT_TOKENS) return input;
    return { _folded: true, preview: text.slice(0, FOLD_KEEP_CHARS) + '…' };
}

type MutablePart = {
    type?: string;
    toolName?: string;
    output?: unknown;
    input?: unknown;
    [k: string]: unknown;
};

/**
 * 折叠单条消息中的工具 part。
 * 返回新对象，不修改入参 —— 入参里的 message 可能是直接从 DB 反序列化出来、
 * 还要原样返回给前端展示的，就地改会把"界面上看得见的历史"一起破坏掉。
 */
function foldMessage(message: ModelMessage): { message: ModelMessage; saved: number } {
    if (!Array.isArray(message.content)) return { message, saved: 0 };

    let saved = 0;
    const parts = (message.content as MutablePart[]).map((raw) => {
        const part = raw ?? {};

        if (part.type === 'tool-result') {
            const before = estimateJsonTokens(part.output);
            if (before < FOLD_MIN_TOKENS) return part;

            const folded = foldOutput(String(part.toolName ?? 'unknown'), part.output);
            saved += before - estimateJsonTokens(folded);
            return { ...part, output: folded };
        }

        if (part.type === 'tool-call') {
            const before = estimateJsonTokens(part.input);
            if (before <= MAX_TOOL_INPUT_TOKENS) return part;

            const folded = foldInput(part.input);
            saved += before - estimateJsonTokens(folded);
            return { ...part, input: folded };
        }

        return part;
    });

    if (saved === 0) return { message, saved: 0 };

    return {
        message: { ...message, content: parts } as ModelMessage,
        saved,
    };
}

export interface FoldResult {
    turns: Turn[];
    /** 省下的 token 数 */
    savedTokens: number;
    /** 被折叠的工具结果条数 */
    foldedParts: number;
}

/**
 * 折叠「保护窗口之外」的所有轮次里的工具结果。
 *
 * keepFullTurns：最近 N 轮保持原样。模型经常需要连续引用上一步的工具输出
 * （读文件 → 改文件 → 提交），最近几轮折了会直接导致它反复重读同一个文件，
 * 省下的 token 很快又被重复调用吃回去。
 */
export function foldOldToolResults(turns: Turn[], keepFullTurns: number): FoldResult {
    const foldBefore = Math.max(0, turns.length - keepFullTurns);
    if (foldBefore <= 0) return { turns, savedTokens: 0, foldedParts: 0 };

    let savedTokens = 0;
    let foldedParts = 0;

    const next = turns.map((turn, idx) => {
        if (idx >= foldBefore) return turn;

        let turnSaved = 0;
        const messages = turn.messages.map((m) => {
            const { message, saved } = foldMessage(m);
            if (saved > 0) {
                turnSaved += saved;
                foldedParts++;
            }
            return message;
        });

        if (turnSaved === 0) return turn;
        savedTokens += turnSaved;
        return { ...turn, messages, tokens: turn.tokens - turnSaved };
    });

    return { turns: next, savedTokens, foldedParts };
}

// ========== 按预算裁剪 ==========

export interface TrimResult {
    /** 保留下来的轮次 */
    kept: Turn[];
    /** 被移出上下文的轮次（交给摘要层处理） */
    dropped: Turn[];
}

/**
 * 从最旧的一端开始丢弃整轮，直到总量落入预算。
 *
 * minKeepTurns：无论预算多紧都要保住的最近轮数。极端情况下（单轮就超预算）
 * 宁可让这一轮自己去撞上下文上限并被 emergency 层处理，也不能把当前问题丢掉 ——
 * 丢掉当前问题等于答非所问，比报错更糟。
 */
export function trimToBudget(
    turns: Turn[],
    budgetTokens: number,
    minKeepTurns: number
): TrimResult {
    const dropped: Turn[] = [];
    const kept = [...turns];
    let total = totalTokens(kept);

    while (total > budgetTokens && kept.length > minKeepTurns) {
        const removed = kept.shift();
        if (!removed) break;
        dropped.push(removed);
        total -= removed.tokens;
    }

    return { kept, dropped };
}

/**
 * 应急压缩：只保留最后一轮，且把其中所有工具结果全部折叠。
 * 仅在常规压缩后仍然超预算时启用。
 */
export function emergencyCompact(turns: Turn[]): Turn[] {
    const last = turns.slice(-1);
    return foldOldToolResults(last, 0).turns;
}
