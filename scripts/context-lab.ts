/**
 * 上下文管理实验台 —— 验证压缩策略的纯函数部分
 *
 *   pnpm tsx scripts/context-lab.ts
 *
 * 只覆盖不依赖 LLM / DB 的部分（估算、轮次切分、折叠、裁剪）。
 * 摘要层依赖模型调用，由真实对话的 usage_logs 验证。
 *
 * 最重要的断言是 **tool-call / tool-result 配对完整性** ——
 * 这是裁剪历史唯一会导致 400 硬错误的失败模式，必须有自动化保证。
 */
import type { ModelMessage } from 'ai';
import { estimateTokens, estimateMessagesTokens } from '../src/lib/context/tokens';
import {
    groupIntoTurns,
    flattenTurns,
    foldOldToolResults,
    trimToBudget,
    emergencyCompact,
    totalTokens,
    uiTurnAnchorIds,
} from '../src/lib/context/compact';
import { allocateBudget } from '../src/lib/context/budget';
import { isContextOverflowError } from '../src/lib/context/overflow';

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail = ''): void {
    if (cond) {
        passed++;
        console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`);
    } else {
        failed++;
        console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
    }
}

// ========== 构造一段带工具调用的长会话 ==========

function buildTurn(i: number, toolOutputSize: number): ModelMessage[] {
    const callId = `call_${i}`;
    return [
        { role: 'user', content: `第 ${i} 轮：帮我看看 src/app/page.tsx 这个文件有什么问题` },
        {
            role: 'assistant',
            content: [
                { type: 'text', text: '我先读一下文件。' },
                {
                    type: 'tool-call',
                    toolCallId: callId,
                    toolName: 'readFile',
                    input: { path: 'src/app/page.tsx' },
                },
            ],
        },
        {
            role: 'tool',
            content: [
                {
                    type: 'tool-result',
                    toolCallId: callId,
                    toolName: 'readFile',
                    output: { type: 'text', value: '代'.repeat(toolOutputSize) },
                },
            ],
        },
        { role: 'assistant', content: `第 ${i} 轮结论：这个组件缺少错误边界。` },
    ] as ModelMessage[];
}

function buildConversation(turnCount: number, toolOutputSize = 1200): ModelMessage[] {
    const out: ModelMessage[] = [];
    for (let i = 1; i <= turnCount; i++) out.push(...buildTurn(i, toolOutputSize));
    return out;
}

/** 校验 tool-call 与 tool-result 一一配对（provider 的硬性要求） */
function checkPairing(messages: ModelMessage[]): { ok: boolean; reason: string } {
    const calls = new Set<string>();
    const results = new Set<string>();

    for (const m of messages) {
        if (!Array.isArray(m.content)) continue;
        for (const raw of m.content as Array<{ type?: string; toolCallId?: string }>) {
            if (raw?.type === 'tool-call' && raw.toolCallId) calls.add(raw.toolCallId);
            if (raw?.type === 'tool-result' && raw.toolCallId) results.add(raw.toolCallId);
        }
    }

    for (const id of results) {
        if (!calls.has(id)) return { ok: false, reason: `孤儿 tool-result: ${id}` };
    }
    for (const id of calls) {
        if (!results.has(id)) return { ok: false, reason: `孤儿 tool-call: ${id}` };
    }
    return { ok: true, reason: `${calls.size} 对完整` };
}

// ========== 1. token 估算 ==========

console.log('\n[1] token 估算');
{
    const cn = '这是一段纯中文文本用来测试估算器的准确度';
    const en = 'This is a plain English sentence used to test the estimator.';

    const cnTok = estimateTokens(cn);
    const enTok = estimateTokens(en);

    check('中文按约 1 字 1 token', cnTok >= cn.length * 0.9, `${cn.length} 字 → ${cnTok} tok`);
    check(
        '英文按约 3.5 字符 1 token',
        enTok < en.length / 2,
        `${en.length} 字符 → ${enTok} tok`
    );
    check(
        '中英差异被正确区分（这正是 length 做预算会错 3~4 倍的原因）',
        cnTok / cn.length > (enTok / en.length) * 2
    );
    check('空字符串为 0', estimateTokens('') === 0);

    const toolMsg: ModelMessage[] = [
        {
            role: 'tool',
            content: [
                {
                    type: 'tool-result',
                    toolCallId: 'x',
                    toolName: 'readFile',
                    output: { type: 'text', value: '代'.repeat(1000) },
                },
            ],
        } as ModelMessage,
    ];
    check(
        '工具结果计入估算',
        estimateMessagesTokens(toolMsg) > 900,
        `${estimateMessagesTokens(toolMsg)} tok`
    );
}

// ========== 2. 轮次切分 ==========

console.log('\n[2] 轮次切分');
{
    const conv = buildConversation(5);
    const turns = groupIntoTurns(conv);

    check('5 轮对话切成 5 个 turn', turns.length === 5, `实际 ${turns.length}`);
    check('每轮都含 user 消息', turns.every((t) => t.hasUser));
    check(
        '摊平后与原序列等长',
        flattenTurns(turns).length === conv.length,
        `${flattenTurns(turns).length} vs ${conv.length}`
    );
    check('每轮 token 数 > 0', turns.every((t) => t.tokens > 0));
    check(
        '切分不破坏配对',
        checkPairing(flattenTurns(turns)).ok,
        checkPairing(flattenTurns(turns)).reason
    );
}

// ========== 3. 工具结果折叠 ==========

console.log('\n[3] 工具结果折叠');
{
    const turns = groupIntoTurns(buildConversation(6));
    const before = totalTokens(turns);
    const folded = foldOldToolResults(turns, 2);
    const after = totalTokens(folded.turns);

    // 6 轮里保护最近 2 轮，可折叠的只有 4 轮 → 理论上限约省 2/3，
    // 实测 ~50%（assistant 文本和 user 提问本来就不折）。
    check(
        '折叠确实省下了 token',
        after < before * 0.6,
        `${before} → ${after} tok（省 ${Math.round((1 - after / before) * 100)}%）`
    );
    check('折叠了 4 条（6 轮 - 保护最近 2 轮）', folded.foldedParts === 4, `实际 ${folded.foldedParts}`);
    check('轮数不变（折叠不丢轮）', folded.turns.length === turns.length);
    check(
        '折叠不破坏配对',
        checkPairing(flattenTurns(folded.turns)).ok,
        checkPairing(flattenTurns(folded.turns)).reason
    );

    // 保护窗口内的最近 2 轮必须保持原样
    const lastTwo = flattenTurns(folded.turns.slice(-2));
    const stillFull = lastTwo.some(
        (m) =>
            Array.isArray(m.content) &&
            (m.content as Array<{ type?: string; output?: { value?: string } }>).some(
                (p) => p?.type === 'tool-result' && (p.output?.value?.length ?? 0) > 500
            )
    );
    check('保护窗口内的工具结果未被折叠', stillFull);

    // 折叠占位必须显式告知模型，而不是伪装成真实结果
    const foldedText = JSON.stringify(flattenTurns(folded.turns.slice(0, 1)));
    check('折叠占位含「已折叠」提示', foldedText.includes('已折叠'));
    check('折叠占位提示可重新调用', foldedText.includes('重新调用'));
}

// ========== 4. 按预算裁剪 ==========

console.log('\n[4] 按预算裁剪');
{
    const turns = groupIntoTurns(buildConversation(10));
    const budget = 4000;
    const { kept, dropped } = trimToBudget(turns, budget, 1);

    check('裁剪后落入预算', totalTokens(kept) <= budget, `${totalTokens(kept)} / ${budget}`);
    check('丢弃的是最旧的轮次', dropped.length > 0 && kept.length + dropped.length === 10);
    check(
        '裁剪不破坏配对（最关键的一条）',
        checkPairing(flattenTurns(kept)).ok,
        checkPairing(flattenTurns(kept)).reason
    );

    // 极端：单轮就超预算，也必须保住最近一轮
    const huge = groupIntoTurns(buildConversation(3, 20000));
    const r = trimToBudget(huge, 100, 1);
    check('预算极紧时仍保住最近 1 轮', r.kept.length === 1, `保留 ${r.kept.length} 轮`);
    check('保住的是最后一轮', JSON.stringify(r.kept[0].messages).includes('第 3 轮'));
    check('应急模式仍保证配对', checkPairing(flattenTurns(emergencyCompact(huge))).ok);

    const emergency = emergencyCompact(huge);
    check(
        '应急压缩大幅缩减体积',
        totalTokens(emergency) < totalTokens(huge) * 0.1,
        `${totalTokens(huge)} → ${totalTokens(emergency)} tok`
    );
}

// ========== 5. 预算分配 ==========

console.log('\n[5] 预算分配');
{
    const b = allocateBudget(1500);

    check('可用窗口 < 物理窗口（留了安全余量）', b.usable < 65536);
    check('为输出预留', b.reserveOutput > 0, `${b.reserveOutput} tok`);
    check(
        '为 agent 循环预留（最容易被漏掉的一项）',
        b.reserveLoop > 0,
        `${b.reserveLoop} tok ≈ 8 步工具往返`
    );
    check(
        '各项预留之和不超过可用窗口',
        b.system + b.reserveOutput + b.reserveLoop + b.reserveSummary + b.history <= b.usable + 1,
        `history=${b.history}`
    );

    const tight = allocateBudget(60000);
    check('system 极大时历史仍有地板值', tight.history >= 2000, `${tight.history} tok`);
}

// ========== 6. 溢出错误识别 ==========

console.log('\n[6] 溢出错误识别');
{
    check(
        'OpenAI 风格 code',
        isContextOverflowError({ code: 'context_length_exceeded' })
    );
    check(
        'DeepSeek 风格纯文本 message',
        isContextOverflowError(
            new Error('This model\'s maximum context length is 65536 tokens')
        )
    );
    check(
        '嵌套 error 对象',
        isContextOverflowError({ error: { message: 'Please reduce the length of the messages' } })
    );
    check('Anthropic 风格', isContextOverflowError('prompt is too long: 250000 tokens'));
    check('普通错误不误判', !isContextOverflowError(new Error('fetch failed')));
    check('限流错误不误判', !isContextOverflowError({ code: 'rate_limit_exceeded' }));
    check('空值不误判', !isContextOverflowError(null) && !isContextOverflowError(undefined));
}

// ========== 7. 摘要锚点（covered_message_id） ==========

console.log('\n[7] 摘要锚点');
{
    // UIMessage 侧：一轮 = user + assistant（带 tool part 的 assistant 仍是一条 UIMessage）
    const ui = [
        { role: 'user', id: 'u1' },
        { role: 'assistant', id: 'a1' },
        { role: 'user', id: 'u2' },
        { role: 'assistant', id: 'a2' },
        { role: 'user', id: 'u3' },
        { role: 'assistant', id: 'a3' },
    ];
    const anchors = uiTurnAnchorIds(ui);

    check('每轮产出一个锚点', anchors.length === 3, `[${anchors.join(', ')}]`);
    check('锚点取该轮最后一条消息 id', anchors[0] === 'a1' && anchors[2] === 'a3');

    // 与 ModelMessage 侧轮数必须一致 —— 这是按下标对应的前提
    const conv = buildConversation(3);
    check(
        '与 ModelMessage 轮数一致（下标对应的前提）',
        anchors.length === groupIntoTurns(conv).length,
        `ui=${anchors.length} model=${groupIntoTurns(conv).length}`
    );

    // 增量定位：上次覆盖到 a1，这次丢了 2 轮 → 只需压缩第 2 轮
    check('能按锚点定位增量起点', anchors.indexOf('a1') === 0);
    check(
        '锚点失效时返回 -1（触发整段重建）',
        anchors.indexOf('deleted-id') === -1,
        '历史被重写/删除的免疫机制'
    );

    // 边界：末轮只有 user（用户刚发出、assistant 还没回）
    const pending = uiTurnAnchorIds([
        { role: 'user', id: 'u1' },
        { role: 'assistant', id: 'a1' },
        { role: 'user', id: 'u2' },
    ]);
    check('末轮仅 user 时锚点为该 user', pending.length === 2 && pending[1] === 'u2');

    check('空输入返回空数组', uiTurnAnchorIds([]).length === 0);

    // 缺 id 时降级为空串：空串匹配不上任何真实 id → 下轮必然重建，不会错配
    const missing = uiTurnAnchorIds([{ role: 'user' }, { role: 'assistant' }]);
    check('缺 id 时降级为空串而非崩溃', missing.length === 1 && missing[0] === '');

    // 模拟 summarize 里的 anchored 判定：含空串必须整体判为不可用，
    // 否则两个"缺 id"的轮次会因 '' === '' 命中一次错误的缓存复用
    const isAnchored = (ids: string[], turnCount: number) =>
        ids.length === turnCount && ids.every((id) => id.length > 0);
    check('全部有 id → 锚点可用', isAnchored(['a1', 'a2'], 2));
    check('含空串 → 锚点整体不可用', !isAnchored(['a1', ''], 2));
    check('数量不符 → 锚点不可用', !isAnchored(['a1'], 2));
}

// ========== 汇总 ==========

console.log(`\n${'='.repeat(50)}`);
console.log(`通过 ${passed} / 失败 ${failed}`);
console.log('='.repeat(50));

process.exit(failed > 0 ? 1 : 0);
