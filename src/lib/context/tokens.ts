/**
 * Token 估算（上下文管理阶段 1）
 *
 * 为什么不用真的 tokenizer：
 *   gpt-tokenizer / tiktoken 这类库要么只对 OpenAI BPE 准、对 DeepSeek 偏差一样存在，
 *   要么要额外加载几 MB 的词表进 serverless 冷启动。我们要的不是"精确计费"，
 *   而是"在装进上下文窗口之前知道大概多大"，估算 + 安全余量就够。
 *   真实值由 streamText 返回的 usage 事后校准（见 lib/context/usage.ts）。
 *
 * 为什么不能用 text.length：
 *   项目之前所有预算都是按字符数算的（MAX_CHARS_TOTAL / substring(0, 3000)）。
 *   中文 1 个字 ≈ 1 token，英文 1 token ≈ 3.5~4 个字符，两者差 3~4 倍。
 *   同样 "3000 字符"，纯中文是 3000 token，纯英文只有 ~800 token ——
 *   用字符数做预算，要么白白浪费 3/4 的窗口，要么以为还有余量其实早就爆了。
 */

/** 每条消息的固定开销：role 标记、分隔符等，各家实现都在 3~5 token */
const PER_MESSAGE_OVERHEAD = 4;

/** 每个 tool-call / tool-result part 的结构化开销（id、函数名包装） */
const PER_TOOL_PART_OVERHEAD = 10;

/** 非 CJK 文本的字符→token 比率（经验值，英文 + 代码混合约 3.5） */
const LATIN_CHARS_PER_TOKEN = 3.5;

/**
 * CJK 判定：中日韩统一表意文字 + 扩展A + 兼容表意 + 全角标点 + 假名。
 * 这些字符在主流 BPE 里基本是 1 字 1~2 token，按 1 算是偏保守的下界，
 * 配合最终的安全余量够用。
 */
const CJK_REGEX =
    /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

/** 估算一段文本的 token 数 */
export function estimateTokens(text: string): number {
    if (!text) return 0;

    const cjkCount = text.match(CJK_REGEX)?.length ?? 0;
    const restCount = text.length - cjkCount;

    return Math.ceil(cjkCount + Math.max(0, restCount) / LATIN_CHARS_PER_TOKEN);
}

/**
 * 估算任意结构体序列化后的 token 数。
 * 工具的入参/出参都是 JSON，直接 stringify 后按文本算，
 * 顺带把 JSON 的括号引号开销自然算进去。
 */
export function estimateJsonTokens(value: unknown): number {
    if (value === undefined || value === null) return 0;
    if (typeof value === 'string') return estimateTokens(value);
    try {
        return estimateTokens(JSON.stringify(value));
    } catch {
        // 循环引用等异常结构：给个保守的固定值，不让估算函数本身抛错
        return 64;
    }
}

type AnyPart = {
    type?: string;
    text?: string;
    input?: unknown;
    output?: unknown;
    [k: string]: unknown;
};

/** 估算单条 ModelMessage 的 token 数（含结构开销） */
export function estimateMessageTokens(message: {
    role: string;
    content: unknown;
}): number {
    let total = PER_MESSAGE_OVERHEAD + estimateTokens(message.role);

    const content = message.content;

    if (typeof content === 'string') {
        return total + estimateTokens(content);
    }

    if (!Array.isArray(content)) {
        return total + estimateJsonTokens(content);
    }

    for (const raw of content as AnyPart[]) {
        const part = raw ?? {};

        switch (part.type) {
            case 'text':
                total += estimateTokens(part.text ?? '');
                break;

            case 'tool-call':
                total += PER_TOOL_PART_OVERHEAD + estimateJsonTokens(part.input);
                break;

            case 'tool-result':
                total += PER_TOOL_PART_OVERHEAD + estimateJsonTokens(part.output);
                break;

            case 'image':
            case 'file':
                // 图片按 provider 的 patch 数计费，文字模型下我们也不会真的传图，
                // 给个固定估值占位，避免被当成 0 token 而漏算。
                total += 800;
                break;

            default:
                total += estimateJsonTokens(part);
        }
    }

    return total;
}

/** 估算整个消息数组的 token 数 */
export function estimateMessagesTokens(
    messages: Array<{ role: string; content: unknown }>
): number {
    let total = 0;
    for (const m of messages) total += estimateMessageTokens(m);
    return total;
}
