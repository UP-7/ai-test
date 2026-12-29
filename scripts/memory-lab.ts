/**
 * 长期记忆实验台
 *
 *   pnpm tsx scripts/memory-lab.ts
 *
 * 这套用例要守住的是三件**正确性**问题，不是功能是否可用：
 *
 *   1. 同主题覆盖 —— 旧实现只能 push，导致"我用 Vue"和"我改用 React 了"
 *      同时留在 prompt 里。这是长期记忆最典型的静默失败。
 *   2. 条数上限   —— 记忆全量进 system，而 system 不受上下文压缩管辖，
 *      没有上限它就是唯一一条能绕过所有预算控制无限增长的路径。
 *   3. 用户隔离   —— 跨账号串记忆是安全事故。
 *
 * 用真实 SQLite 跑（记忆层本来就只有 DB 这一条路径，mock 掉等于什么都没测），
 * 用独立的 userId 前缀做命名空间，跑完清理。
 */
import {
    remember,
    forget,
    loadMemory,
    memoryContext,
    normalizeTopic,
} from '../src/lib/memory';
import { memoriesRepo, MAX_MEMORIES_PER_USER } from '../src/lib/db';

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

const NS = `memlab_${Date.now()}`;
const userA = `${NS}_a`;
const userB = `${NS}_b`;

try {
    // ========================================================================
    section('[1] 同主题覆盖 —— 本次改造要解决的核心问题');

    remember({ userId: userA, kind: 'fact', topic: '前端框架', content: '用户用 Vue' });
    let snap = loadMemory(userA);
    check('首次写入', snap.facts.length === 1, snap.facts[0]?.content);

    const r2 = remember({
        userId: userA,
        kind: 'fact',
        topic: '前端框架',
        content: '用户改用 React 了',
    });
    snap = loadMemory(userA);

    check('同主题不新增条目', snap.facts.length === 1, `共 ${snap.facts.length} 条`);
    check(
        '内容已被新认知替换',
        snap.facts[0]?.content === '用户改用 React 了',
        snap.facts[0]?.content
    );
    check('返回 replaced 标志（模型据此回复"已更新"而非"已记住"）', r2.replaced === true);

    const ctx = memoryContext(userA);
    check('旧认知不再出现在 prompt 里（矛盾已消灭）', !ctx.includes('Vue'));
    check('prompt 带上 topic（forget 才有参数可用）', ctx.includes('[前端框架]'));

    // ========================================================================
    section('[2] 主题归一 —— 大小写/空白不该产生两条独立记忆');

    check('首尾空白被裁掉', normalizeTopic('  前端框架  ') === '前端框架');
    check('连续空白折叠', normalizeTopic('front   end') === 'front end');
    check('大小写归一', normalizeTopic('FrontEnd') === 'frontend');

    remember({ userId: userA, kind: 'fact', topic: '  前端框架 ', content: '用户用 Svelte' });
    snap = loadMemory(userA);
    check(
        '带空白的同主题仍然覆盖而非新增',
        snap.facts.length === 1 && snap.facts[0].content === '用户用 Svelte',
        `共 ${snap.facts.length} 条`
    );

    // ========================================================================
    section('[3] kind 隔离 —— 偏好和事实是两个独立命名空间');

    remember({ userId: userA, kind: 'preference', topic: '前端框架', content: '偏好 Vue 风格' });
    snap = loadMemory(userA);
    check(
        '同名 topic 不同 kind 互不覆盖',
        snap.facts.length === 1 && snap.preferences.length === 1,
        `fact=${snap.facts.length} pref=${snap.preferences.length}`
    );

    // ========================================================================
    section('[4] forget');

    remember({ userId: userA, kind: 'fact', topic: '编辑器', content: '用户用 VSCode' });

    const f1 = forget(userA, '编辑器', 'fact');
    check('按 kind 精确删除', f1.removed === 1);

    // 不传 kind：该主题下两类一起删 —— 用户说"别记我的前端框架了"时，
    // 不该要求他还得分清这是 preference 还是 fact
    const f2 = forget(userA, '前端框架');
    check('不传 kind 时跨 kind 一并删除', f2.removed === 2, `删了 ${f2.removed} 条`);

    snap = loadMemory(userA);
    check('删除后记忆为空', snap.total === 0);
    check('空记忆时 prompt 片段为空串（零 token）', memoryContext(userA) === '');

    const f3 = forget(userA, '不存在的主题');
    check('删不存在的主题返回 0 而不是报错', f3.removed === 0);

    // ========================================================================
    section('[5] 条数上限与 LRU 淘汰');

    for (let i = 0; i < MAX_MEMORIES_PER_USER + 5; i++) {
        remember({
            userId: userA,
            kind: 'fact',
            topic: `主题${String(i).padStart(3, '0')}`,
            content: `内容 ${i}`,
        });
    }

    snap = loadMemory(userA);
    check(
        `条数封顶在 ${MAX_MEMORIES_PER_USER}`,
        snap.total === MAX_MEMORIES_PER_USER,
        `实际 ${snap.total}`
    );

    const topics = snap.facts.map((f) => f.topic);
    check('淘汰的是最旧的（主题000 已不在）', !topics.includes('主题000'));
    check('保留了最新的（主题044 还在）', topics.includes(`主题${String(MAX_MEMORIES_PER_USER + 4).padStart(3, '0')}`));

    // 覆盖已有主题不应触发淘汰 —— 总数没变化
    const before = loadMemory(userA).total;
    const rU = remember({
        userId: userA,
        kind: 'fact',
        topic: `主题${String(MAX_MEMORIES_PER_USER + 4).padStart(3, '0')}`,
        content: '更新后的内容',
    });
    check(
        '覆盖写入不会误伤其它记忆',
        loadMemory(userA).total === before && rU.evicted === 0,
        `${before} → ${loadMemory(userA).total}`
    );

    // ========================================================================
    section('[6] 用户隔离');

    remember({ userId: userB, kind: 'fact', topic: '前端框架', content: 'B 用户用 Angular' });

    const snapB = loadMemory(userB);
    check('B 的记忆独立', snapB.total === 1, `B 共 ${snapB.total} 条`);
    check('A 的记忆不受影响', loadMemory(userA).total === MAX_MEMORIES_PER_USER);
    check('A 的 prompt 不含 B 的内容', !memoryContext(userA).includes('Angular'));

    forget(userB, '前端框架');
    check('删 B 不影响 A', loadMemory(userA).total === MAX_MEMORIES_PER_USER);

    // ========================================================================
    section('[7] 入参校验 —— 返回错误而不是抛异常');

    const e1 = remember({ userId: userA, kind: 'fact', topic: '   ', content: 'x' });
    check('空 topic 返回错误对象', e1.ok === false && Boolean(e1.error), e1.error);

    const e2 = remember({ userId: userA, kind: 'fact', topic: 't', content: '  ' });
    check('空 content 返回错误对象', e2.ok === false && Boolean(e2.error), e2.error);

    check('校验失败不写入', loadMemory(userA).total === MAX_MEMORIES_PER_USER);
} finally {
    memoriesRepo.clear(userA);
    memoriesRepo.clear(userB);
}

console.log(`\n${'='.repeat(78)}`);
console.log(`通过 ${passed} / 失败 ${failed}`);
console.log('='.repeat(78));
console.log('  已清理测试数据\n');

process.exit(failed > 0 ? 1 : 0);
