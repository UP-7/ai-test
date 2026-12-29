/**
 * 历史摘要（上下文管理阶段 3）
 *
 * 被预算挤出窗口的旧轮次不能就这么人间蒸发 —— 用户第 30 轮说"按我前面提的那个方案改"，
 * 如果前面的轮次被静默丢弃，模型只会开始编。所以丢弃前先压成一段摘要，
 * 以 system prompt 的形式常驻。
 *
 * 两个关键设计：
 *
 * 1. **增量摘要**：摘要结果带 covered_count 落库。下一轮只对"新被挤出来的那几条"
 *    做增量（旧摘要 + 新内容 → 新摘要），而不是每轮重新读一遍全部历史。
 *    否则压缩本身的成本会随会话长度线性增长，成了新的烧钱点。
 *
 * 2. **只摘要、不保真**：摘要里明确要求保留"决定、结论、未完成事项、用户偏好"，
 *    丢弃寒暄和工具的中间输出。上下文管理的本质是取舍，不是无损压缩。
 */
import { createOpenAI } from '@ai-sdk/openai';
import type { ModelMessage } from 'ai';
import { contextSummaryRepo } from '@/lib/db';
import { trackedGenerateText } from '@/lib/usage/track';
import { estimateTokens } from './tokens';

// ========== 配置 ==========

/** 摘要用便宜的小模型，没必要占用主模型的额度 */
const SUMMARY_MODEL =
    process.env.LLM_SUMMARY_MODEL ?? process.env.LLM_REWRITE_MODEL ?? 'deepseek-chat';

/** 摘要调用超时：超了就降级用旧摘要，绝不让用户干等 */
const TIMEOUT_MS = 12_000;

/** 摘要输出上限，同时也是它在上下文里的占用上限 */
const MAX_SUMMARY_TOKENS = 600;

/** 喂给摘要模型的原文上限（再长就先截，摘要本身不能反过来撑爆小模型） */
const MAX_SOURCE_CHARS = 12_000;

/** 单条消息渲染进摘要原文时的截断长度 */
const PER_MESSAGE_CHARS = 500;

// 惰性创建 client：顶层读 env 在独立脚本里会拿到 undefined（见 rag/rewrite.ts 同款说明）
let cachedClient: ReturnType<typeof createOpenAI> | null = null;

function getClient() {
    if (!cachedClient) {
        cachedClient = createOpenAI({
            apiKey: process.env.LLM_API_KEY,
            baseURL: process.env.LLM_BASE_URL ?? 'https://api.deepseek.com/v1',
        });
    }
    return cachedClient;
}

// ========== 原文渲染 ==========

type AnyPart = { type?: string; text?: string; toolName?: string };

/**
 * 把 ModelMessage 渲染成给摘要模型看的纯文本。
 * 工具调用只保留"调用了什么工具"，不保留出参 —— 工具的原始输出正是我们要丢的东西，
 * 把它塞进摘要原文等于白压缩。
 */
function renderMessage(message: ModelMessage): string {
    const roleLabel =
        message.role === 'user' ? '用户' : message.role === 'assistant' ? '助手' : '工具';

    const content = message.content;

    if (typeof content === 'string') {
        return `${roleLabel}：${content.slice(0, PER_MESSAGE_CHARS)}`;
    }

    if (!Array.isArray(content)) return '';

    const chunks: string[] = [];
    for (const raw of content as AnyPart[]) {
        const part = raw ?? {};
        if (part.type === 'text' && part.text) {
            chunks.push(part.text.slice(0, PER_MESSAGE_CHARS));
        } else if (part.type === 'tool-call') {
            chunks.push(`[调用工具 ${part.toolName ?? 'unknown'}]`);
        } else if (part.type === 'tool-result') {
            chunks.push(`[工具 ${part.toolName ?? 'unknown'} 已返回结果]`);
        }
    }

    if (chunks.length === 0) return '';
    return `${roleLabel}：${chunks.join(' ')}`;
}

function renderMessages(messages: ModelMessage[]): string {
    const lines: string[] = [];
    let used = 0;

    // 从新到旧填充：预算不够时，优先保住离当前更近的内容
    for (let i = messages.length - 1; i >= 0; i--) {
        const line = renderMessage(messages[i]);
        if (!line) continue;
        if (used + line.length > MAX_SOURCE_CHARS) break;
        used += line.length;
        lines.push(line);
    }

    return lines.reverse().join('\n');
}

// ========== Prompt ==========

const SYSTEM_PROMPT = `你是对话历史压缩器。把给定的早期对话压缩成一段简明摘要，供后续对话作为背景参考。

必须保留：
1. 用户明确提出的目标、需求和约束
2. 已经做出的决定和结论（含被否决的方案及原因）
3. 涉及的文件路径、分支名、函数名等具体标识
4. 尚未完成的待办事项
5. 用户表达过的偏好和习惯

必须丢弃：
- 寒暄、客套、重复确认
- 工具调用的具体输出内容（只需说明"查过某文件""跑过某命令"）
- 已经被推翻或失效的中间过程

要求：用中文，分条陈述，不超过 400 字。只输出摘要正文，不要前言和解释。
不确定的内容宁可不写，绝不编造。`;

// ========== 对外入口 ==========

export interface SummaryResult {
    /** 可直接拼进 system prompt 的文本（空串表示没有摘要） */
    text: string;
    tokens: number;
    /** 本次是否真的调用了模型 */
    regenerated: boolean;
    /** 缓存锚点失效、整段重建（用于观测历史是否被重写过） */
    rebuilt: boolean;
}

/**
 * 被挤出窗口、待压缩的历史。
 *
 * 按「轮」组织而不是扁平数组，是为了让锚点能和内容一一对应：
 * anchorIds[i] 是 messagesByTurn[i] 这一轮的最后一条消息 id。
 */
export interface DroppedHistory {
    messagesByTurn: ModelMessage[][];
    /** 与 messagesByTurn 等长；为空数组表示"无法锚定"，此时每轮都会重建 */
    anchorIds: string[];
}

const EMPTY: SummaryResult = { text: '', tokens: 0, regenerated: false, rebuilt: false };

function wrap(summary: string): string {
    return (
        '\n\n【早先对话摘要】\n' +
        '以下是本次会话中已超出上下文窗口、被压缩保存的早期内容。' +
        '可作为背景参考，但其中不含细节原文；需要确切信息时请重新查证，不要据此推断具体数值或代码。\n' +
        summary
    );
}

/**
 * 为被丢弃的历史生成（或复用）摘要。
 *
 * 任何失败路径都降级为"复用旧摘要"或"返回空"，绝不让摘要失败阻断主对话 ——
 * 和 rag/rewrite 同一个原则：辅助链路永远可降级。
 */
export async function buildHistorySummary(
    sessionId: string,
    dropped: DroppedHistory
): Promise<SummaryResult> {
    const cached = contextSummaryRepo.get(sessionId);
    const reuse = (): SummaryResult => ({
        text: wrap(cached!.summary),
        tokens: cached!.tokens,
        regenerated: false,
        rebuilt: false,
    });

    const { messagesByTurn, anchorIds } = dropped;

    if (messagesByTurn.length === 0) {
        // 这一轮没有新丢弃，但历史上丢过 —— 摘要必须继续挂着，
        // 否则"压缩过的内容"会随着某一轮预算变宽而忽隐忽现，模型记忆跳变。
        return cached ? reuse() : EMPTY;
    }

    // 锚点可用的条件：数量对得上，且每个 id 都非空。
    // 空串必须判为不可用 —— 否则两个"缺 id"的轮次会因为 '' === '' 而被当成
    // 同一个锚点，命中一次错误的缓存复用。宁可多花一次摘要调用。
    const anchored =
        anchorIds.length === messagesByTurn.length &&
        anchorIds.every((id) => id.length > 0);
    const newAnchor = anchored ? anchorIds[anchorIds.length - 1] : '';

    // 边界没动：丢弃范围和上次摘要覆盖的完全一致，直接复用，不花这次调用。
    // 典型场景是"前面贴过大文件、后面都是短问答"—— 每轮新增的 token 不足以
    // 把丢弃边界再往前推一轮，这时连续多轮都应该命中缓存。
    if (cached && anchored && cached.covered_message_id === newAnchor) {
        return reuse();
    }

    // 增量：在本次丢弃的轮次里找到上次的锚点，只压缩它之后的部分。
    // 找不到 = 历史被重写/删除过 → 锚点失效 → 整段重建（这正是用 id 的意义）。
    let incrementalTurns = messagesByTurn;
    let rebuilt = true;

    if (cached && anchored) {
        const idx = anchorIds.indexOf(cached.covered_message_id);
        if (idx >= 0) {
            incrementalTurns = messagesByTurn.slice(idx + 1);
            rebuilt = false;
        } else {
            console.warn(
                '[context/summarize] 摘要锚点已失效（历史可能被重写），整段重建'
            );
        }
    }

    const source = renderMessages(
        (incrementalTurns.length > 0 ? incrementalTurns : messagesByTurn).flat()
    );

    if (!source.trim()) {
        return cached ? reuse() : EMPTY;
    }

    // 只有"在旧摘要基础上增量合并"时才带上旧摘要；重建时必须丢弃旧摘要，
    // 否则会把可能已经不存在的历史又续写回新摘要里。
    const base = cached && !rebuilt ? cached.summary : null;

    const prompt = base
        ? `已有的早期摘要：\n${base}\n\n新增的待压缩对话：\n${source}\n\n` +
          `请把两者合并成一段新的摘要，保持总长度不超过 400 字，优先保留仍然有效的信息。`
        : `待压缩的对话：\n${source}`;

    try {
        // 走 trackedGenerateText 而不是裸 generateText：摘要是**压缩带来的新开销**，
        // 不记账的话，"压缩省了多少 token"这个数字天然偏乐观 ——
        // 省下的是主调用的 input，花出去的是这次额外调用，两边不在一本账上
        // 就会得出"压缩永远划算"的错误结论。
        const { text } = await trackedGenerateText(
            { kind: 'summary', model: SUMMARY_MODEL, sessionId },
            {
                // 必须 .chat()：直接 client(id) 会走 Responses API，DeepSeek 只实现了 Chat Completions
                model: getClient().chat(SUMMARY_MODEL),
                system: SYSTEM_PROMPT,
                prompt,
                temperature: 0.2,
                maxOutputTokens: MAX_SUMMARY_TOKENS,
                abortSignal: AbortSignal.timeout(TIMEOUT_MS),
            }
        );

        const summary = text.trim();
        if (!summary) throw new Error('empty summary');

        const tokens = estimateTokens(wrap(summary));

        // 无法锚定时写空串：空串永远匹配不上任何真实 id，
        // 下一轮必然重建 —— 宁可多花调用，也不留一个会错配的锚点。
        contextSummaryRepo.upsert(sessionId, newAnchor, summary, tokens);

        return { text: wrap(summary), tokens, regenerated: true, rebuilt };
    } catch (err) {
        console.warn('[context/summarize] 摘要生成失败，降级:', err);
        return cached ? reuse() : EMPTY;
    }
}
