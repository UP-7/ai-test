/**
 * 用量分账实验台
 *
 *   pnpm usage:lab
 *
 * 这套用例守的是**分账正确性**，不是"能不能记上"：
 *
 *   1. 环节归因   —— 六类调用各自落到自己的 kind 上。漏记一类，成本就
 *      系统性低估，而且低估的方向恰好是最贵的子 agent。
 *   2. trace 串联 —— 一次用户请求内的所有调用必须汇总到同一个 traceId，
 *      否则"这次请求真实花了多少"永远算不出来。
 *   3. 旧查询不被污染 —— 新增 kind 维度后，calibration 这类既有聚合
 *      必须显式限定范围。这是加维度最容易踩、而且不会报错的坑。
 *   4. 失败调用照样记账 —— 超时的调用 provider 侧已经收了 input token。
 *   5. ALS 透传   —— 深层模块不传参也能拿到 traceId。
 *   6. 成本折算   —— 输入输出分别计价；未配价返回 null 而不是 0。
 *
 * 用真实 SQLite，独立 userId 命名空间，跑完清理。
 */
import { usageRepo, db } from '../src/lib/db';
import { trackUsage, trackEmbedding } from '../src/lib/usage/track';
import { runWithTrace, currentTrace, newTraceId } from '../src/lib/usage/trace';
import { estimateCost, resetPriceTable } from '../src/lib/usage/pricing';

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

function section(title: string): void {
    console.log(`\n${title}`);
    console.log('='.repeat(78));
}

const NS = `usagelab_${Date.now()}`;
const userA = `${NS}_a`;
const sessionA = `${NS}_s1`;

// 包成 async main 而不是用顶层 await：tsx 默认编到 CJS，顶层 await 直接报错。
// 其余 lab 脚本是纯同步的所以没遇到，这里要测 ALS 跨 await 的透传，必须异步。
async function main(): Promise<void> {
try {
    // ========================================================================
    section('[1] 环节归因 —— 六类调用各自落到自己的 kind');

    const trace1 = newTraceId();
    const base = { userId: userA, sessionId: sessionA, traceId: trace1 };

    trackUsage({
        ...base,
        kind: 'chat',
        model: 'deepseek-chat',
        usage: { inputTokens: 10_000, outputTokens: 800, steps: 3 },
        // 真实链路里 recordUsage 一定会带上估算值，用例必须照着真实形态造数据，
        // 否则 [3] 的污染检测会失去判别力
        compaction: { estimatedInput: 11_000, level: 'fold' },
    });
    trackUsage({
        ...base,
        kind: 'summary',
        model: 'deepseek-chat',
        usage: { inputTokens: 3_000, outputTokens: 400 },
    });
    trackUsage({
        ...base,
        kind: 'rewrite',
        model: 'deepseek-chat',
        usage: { inputTokens: 500, outputTokens: 60 },
    });
    trackUsage({
        ...base,
        kind: 'subagent',
        label: 'workReporter',
        model: 'deepseek-chat',
        usage: { inputTokens: 40_000, outputTokens: 3_000, steps: 12 },
    });
    trackUsage({
        ...base,
        kind: 'embedding',
        model: 'remote:bge-m3',
        usage: { inputTokens: 1_200 },
    });

    const byKind = usageRepo.byKind(userA);
    const kinds = new Set(byKind.map((r) => r.kind));

    check('五类 kind 全部落库', kinds.size === 5, [...kinds].join(','));
    check(
        'subagent 带 label',
        byKind.some((r) => r.kind === 'subagent' && r.label === 'workReporter')
    );

    // 这条断言是整个改造的核心论证：
    // 主调用 10000 input，而本次请求真实消耗 54700 —— 只记 chat 会低估 82%。
    const chatIn = byKind.find((r) => r.kind === 'chat')?.inputTokens ?? 0;
    const totalIn = byKind.reduce((s, r) => s + r.inputTokens, 0);
    check(
        '主调用之外的开销被捕获',
        totalIn > chatIn * 5,
        `chat=${chatIn} total=${totalIn}（只记 chat 会低估 ${(
            (1 - chatIn / totalIn) * 100
        ).toFixed(0)}%）`
    );

    check(
        'byKind 按消耗降序',
        byKind[0].kind === 'subagent',
        `最贵的是 ${byKind[0].kind}/${byKind[0].label ?? '-'}`
    );

    // ========================================================================
    section('[2] trace 串联 —— 一次请求的真实总消耗');

    const t1 = usageRepo.traceTotals(trace1);
    check('trace 聚合到 5 次调用', t1.calls === 5, `calls=${t1.calls}`);
    check(
        'trace 总 input 正确',
        t1.inputTokens === 10_000 + 3_000 + 500 + 40_000 + 1_200,
        `${t1.inputTokens}`
    );
    check('trace 总 output 正确', t1.outputTokens === 800 + 400 + 60 + 3_000, `${t1.outputTokens}`);

    // 另起一个 trace，验证不串账
    const trace2 = newTraceId();
    trackUsage({
        userId: userA,
        sessionId: sessionA,
        traceId: trace2,
        kind: 'chat',
        model: 'deepseek-chat',
        usage: { inputTokens: 999, outputTokens: 11 },
        compaction: { estimatedInput: 1_100 },
    });
    check('不同 trace 互不混入', usageRepo.traceTotals(trace2).calls === 1);
    check('旧 trace 不受影响', usageRepo.traceTotals(trace1).calls === 5);

    // ========================================================================
    section('[3] 旧查询不被污染 —— 加维度最容易踩的坑');

    // calibration 只该看 kind='chat'。上面写入的 summary/rewrite/subagent
    // 的 estimated_input 都是 0，若不过滤会把 avgEstimated 拉到地板上。
    trackUsage({
        userId: userA,
        sessionId: sessionA,
        traceId: trace2,
        kind: 'chat',
        model: 'deepseek-chat',
        usage: { inputTokens: 1_000, outputTokens: 10 },
        compaction: { estimatedInput: 1_100 },
    });

    const cal = usageRepo.calibration(userA);
    check('calibration 只统计 chat', cal.samples === 3, `samples=${cal.samples}（总行数 7）`);

    // 判别力所在：3 条 chat 的 estimated/actual 都在 1.1 附近。
    // 若 calibration 漏掉 kind 过滤，4 条 estimated_input=0 的辅助调用会把
    // ratio 拉到 0.5 以下 —— 而 SAFETY_RATIO 一旦照着这个假偏差去调，
    // 历史预算会被白白砍掉一半。
    check(
        'ratio 未被辅助调用的 0 值拉低',
        cal.ratio > 1.0 && cal.ratio < 1.2,
        `ratio=${cal.ratio}（未过滤时约 0.47）`
    );

    // sessionTotals：turns 只数 chat，token 要全 kind
    const st = usageRepo.sessionTotals(sessionA);
    check('sessionTotals.turns 只数对话轮', st.turns === 3, `turns=${st.turns}`);
    check('sessionTotals.calls 数全部调用', st.calls === 7, `calls=${st.calls}`);
    check(
        'sessionTotals.token 含辅助调用',
        st.inputTokens === 10_000 + 3_000 + 500 + 40_000 + 1_200 + 999 + 1_000,
        `${st.inputTokens}`
    );

    // ========================================================================
    section('[4] 失败调用照样记账');

    const trace3 = newTraceId();
    trackUsage({
        userId: userA,
        sessionId: sessionA,
        traceId: trace3,
        kind: 'rewrite',
        model: 'deepseek-chat',
        ok: false,
        durationMs: 8_000,
    });

    const t3 = usageRepo.traceTotals(trace3);
    check('失败调用留下记录', t3.calls === 1);
    check('失败被标记', t3.failed === 1, `failed=${t3.failed}`);

    const failRow = db
        .prepare(
            `SELECT input_tokens, ok FROM usage_logs WHERE trace_id = ?`
        )
        .get(trace3) as { input_tokens: number | null; ok: number };
    check(
        '失败行 token 为 NULL 而非 0',
        failRow.input_tokens === null,
        'NULL=未知，0=确定没花，两者不能混'
    );

    // ========================================================================
    section('[5] AsyncLocalStorage 透传 —— 深层不传参也能拿到 trace');

    const trace4 = newTraceId();

    // 模拟深层模块：不接收任何 trace 参数
    function deepModuleCall(): void {
        trackUsage({ kind: 'summary', model: 'deepseek-chat', usage: { inputTokens: 123 } });
    }

    // 模拟多层异步，验证跨 await 仍然可见
    async function middleLayer(): Promise<void> {
        await new Promise((r) => setTimeout(r, 1));
        check('跨 await 后仍能读到 trace', currentTrace()?.traceId === trace4);
        deepModuleCall();
    }

    await runWithTrace(
        { traceId: trace4, userId: userA, sessionId: sessionA },
        async () => {
            check('同步读取 trace', currentTrace()?.traceId === trace4);
            await middleLayer();
        }
    );

    const t4 = usageRepo.traceTotals(trace4);
    check('深层调用自动归入当前 trace', t4.calls === 1 && t4.inputTokens === 123);
    check('离开上下文后读不到 trace', currentTrace() === null);

    // 上下文之外的调用不该崩，而是记为 system
    trackUsage({ kind: 'embedding', model: 'remote:bge-m3', usage: { inputTokens: 50 } });
    const orphan = db
        .prepare(
            `SELECT user_id, trace_id FROM usage_logs
             WHERE user_id = 'system' ORDER BY id DESC LIMIT 1`
        )
        .get() as { user_id: string; trace_id: string | null };
    check(
        '无上下文时降级为 system 而非抛错',
        orphan?.user_id === 'system' && orphan?.trace_id === null
    );

    // ========================================================================
    section('[6] 本地 embedding 跳过记账');

    const before = usageRepo.byKind(userA).find((r) => r.kind === 'embedding')?.calls ?? 0;
    runWithTrace({ traceId: newTraceId(), userId: userA, sessionId: sessionA }, () => {
        trackEmbedding({ model: 'local:bge-small', inputTokens: 500, ok: true, skip: true });
    });
    const after = usageRepo.byKind(userA).find((r) => r.kind === 'embedding')?.calls ?? 0;
    check('本地 provider 不落账', before === after, '免费调用会稀释报表均值');

    // ========================================================================
    section('[7] 成本折算');

    resetPriceTable();

    const c1 = estimateCost({ model: 'deepseek-chat', inputTokens: 1_000_000, outputTokens: 0 });
    const c2 = estimateCost({ model: 'deepseek-chat', inputTokens: 0, outputTokens: 1_000_000 });
    check('输入输出分别计价', c1 !== null && c2 !== null && c2 > c1, `in=${c1} out=${c2}`);

    const c3 = estimateCost({ model: 'deepseek-chat-v3-0324', inputTokens: 1_000_000 });
    check('前缀匹配带版本号的模型名', c3 === c1, `${c3}`);

    const c4 = estimateCost({ model: 'remote:text-embedding-3-small', inputTokens: 1_000_000 });
    check('剥离 remote: 前缀后匹配', c4 !== null, `${c4}`);

    const c5 = estimateCost({ model: 'some-unknown-model', inputTokens: 1_000_000 });
    check('未配价返回 null 而不是 0', c5 === null, 'null=不知道，0=确定免费');

    // ========================================================================
    section('结果');
    console.log(`\n  通过 ${passed} / 失败 ${failed}\n`);
} finally {
    const n = db
        .prepare(`DELETE FROM usage_logs WHERE user_id = ? OR user_id = 'system'`)
        .run(userA).changes;
    console.log(`[cleanup] 清理 ${n} 条测试数据`);
}
}

main().then(() => process.exit(failed > 0 ? 1 : 0));
