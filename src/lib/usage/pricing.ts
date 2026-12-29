/**
 * 模型单价与成本折算
 *
 * 为什么分账必须算到钱而不是停在 token：
 *   1. 输入和输出**不同价**（通常输出贵 2~4 倍）。只看 total_tokens 会把
 *      "大量输入少量输出"和"少量输入大量输出"算成一样，而这两种负载的
 *      优化方向完全相反（前者该压上下文，后者该限 maxOutputTokens）。
 *   2. 不同环节用**不同模型**。摘要和改写走便宜的小模型，主对话走大模型，
 *      按 token 排名和按钱排名的结果可能是反的。
 *   3. embedding 的单价比 chat 低一到两个数量级，混在一起看 token 会
 *      严重高估它的成本占比。
 *
 * 单价放 env 而不是硬编码：价格会变，而且换 provider 就全变了。
 * 配不全时返回 null —— 宁可不显示成本，也不要展示一个错误的金额。
 */

/** 每百万 token 的价格（单位：元）。key 用模型名前缀匹配 */
type Price = { input: number; output: number };

function parsePriceTable(): Record<string, Price> {
    const raw = process.env.LLM_PRICE_TABLE?.trim();
    if (!raw) return DEFAULT_PRICES;

    try {
        const parsed = JSON.parse(raw) as Record<string, Price>;
        // 只接受结构正确的条目，坏数据按"没配"处理而不是让它算出错误金额
        const clean: Record<string, Price> = {};
        for (const [model, p] of Object.entries(parsed)) {
            if (typeof p?.input === 'number' && typeof p?.output === 'number') {
                clean[model] = { input: p.input, output: p.output };
            }
        }
        return Object.keys(clean).length > 0 ? clean : DEFAULT_PRICES;
    } catch {
        console.warn('[usage/pricing] LLM_PRICE_TABLE 不是合法 JSON，使用默认价表');
        return DEFAULT_PRICES;
    }
}

/**
 * 默认价表（DeepSeek 公开价，元 / 百万 token）。
 * 仅作兜底，真实计费请用 LLM_PRICE_TABLE 覆盖。
 */
const DEFAULT_PRICES: Record<string, Price> = {
    'deepseek-chat': { input: 2, output: 8 },
    'deepseek-reasoner': { input: 4, output: 16 },
    // embedding 普遍只计输入
    'text-embedding': { input: 0.5, output: 0 },
};

let cached: Record<string, Price> | null = null;

function priceTable(): Record<string, Price> {
    if (!cached) cached = parsePriceTable();
    return cached;
}

/** 测试用：清掉价表缓存 */
export function resetPriceTable(): void {
    cached = null;
}

/**
 * 查单价。用**最长前缀匹配**而不是全等：
 * 实际落库的 model 可能带版本后缀或 provider 前缀（如 `remote:bge-m3`），
 * 全等匹配会让这些行一律查不到价。
 */
function findPrice(model: string): Price | null {
    const name = model.replace(/^(remote|local):/, '');
    let best: Price | null = null;
    let bestLen = -1;

    for (const [key, price] of Object.entries(priceTable())) {
        if (name.startsWith(key) && key.length > bestLen) {
            best = price;
            bestLen = key.length;
        }
    }
    return best;
}

/**
 * 折算成本（元）。单价未配置时返回 null。
 *
 * 返回 null 而不是 0 是刻意的：0 表示"确定没花钱"，null 表示"不知道花了多少"。
 * 把未知当成 0 会让汇总金额静默偏小，而且偏小的部分恰恰是你没配价的新模型。
 */
export function estimateCost(params: {
    model: string;
    inputTokens?: number | null;
    outputTokens?: number | null;
}): number | null {
    const price = findPrice(params.model);
    if (!price) return null;

    const input = params.inputTokens ?? 0;
    const output = params.outputTokens ?? 0;
    const cost = (input * price.input + output * price.output) / 1_000_000;

    return Number(cost.toFixed(6));
}
