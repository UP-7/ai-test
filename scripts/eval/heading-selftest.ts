/**
 * 标题识别自检 —— 在跑任何 PDF 评测之前，先确认这个函数没把正文当标题。
 *
 * ========== 为什么这个自检比功能本身更重要 ==========
 *
 * 两类错误的代价**极不对称**：
 *   漏识别一个标题  → 那一段的 headingPath 少一层，检索略微变弱
 *   误识别一行正文  → 它**之后的所有内容**都被挂到这个假标题下面，
 *                     整篇文档的结构被带偏
 *
 * 所以下面的负样本（不该识别的）比正样本更多，也更重要。
 *
 *   npx tsx scripts/eval/heading-selftest.ts
 */
import { detectPlainHeading, splitByHeadings } from "../../src/lib/rag/chunk";
import { padW } from "./metrics";

interface Probe {
    line: string;
    /** null 表示「不该被识别为标题」 */
    expect: number | null;
    why: string;
}

const PROBES: Probe[] = [
    // ---- 正样本：中文公文编号 ----
    { line: "第三章 考勤管理", expect: 1, why: "最典型的章标题" },
    { line: "第十二章 附则", expect: 1, why: "中文数字两位" },
    { line: "第3章 薪酬", expect: 1, why: "阿拉伯数字写法" },
    { line: "第二节 年假", expect: 2, why: "节 → 二级" },
    { line: "第十五条 违规处理", expect: 3, why: "条 → 三级" },
    { line: "第一章：总则", expect: 1, why: "冒号分隔" },
    { line: "附录A 报销标准表", expect: 1, why: "附录按一级" },
    { line: "第四章", expect: 1, why: "只有编号没有标题文字" },

    // ---- 正样本：数字编号 ----
    { line: "2.1 数据分级", expect: 2, why: "两级数字编号" },
    { line: "3.2.1 境外出差", expect: 3, why: "三级数字编号" },
    { line: "1.1 账号管理", expect: 2, why: "两级" },

    // ---- 负样本：正文句子（最重要）----
    {
        line: "员工入职满一年后开始享受带薪年休假，当年度年假按入职日期折算。",
        expect: null,
        why: "完整句子，带句号",
    },
    {
        line: "公司实行标准工时制，每周工作五天，周六周日为公休日",
        expect: null,
        why: "含逗号的长句，无句号也不该中招",
    },
    {
        line: "报销金额不得超过 3.5 倍标准",
        expect: null,
        why: "句中含小数，不能被数字规则误抓",
    },
    {
        line: "1 填写申请单并提交直属领导审批",
        expect: null,
        why: "单数字开头的列表项，不是标题",
    },
    {
        line: "第三章 考勤管理........12",
        expect: null,
        why: "目录行，结尾是页码",
    },
    {
        line: "第二条规定了员工应当遵守考勤制度。",
        expect: null,
        why: "正文里引用条款，带句号",
    },
    {
        line: "申请流程如下：第一步提交申请，第二步等待审批，第三步领取凭证。",
        expect: null,
        why: "长句且含多个句末标点",
    },
];

/**
 * 无编号标题的用例 —— 必须带上下文才能判，所以单独一组。
 *
 * 这组是误判风险最高的，负样本尤其重要：PDF 里的页眉、页脚、
 * 表格单元格、日期全都是"短行独立成段"。
 */
const BARE_PROBES: Array<{
    line: string;
    prev: string;
    next: string;
    expect: boolean;
    why: string;
}> = [
    {
        line: "请假怎么请",
        prev: "",
        next: "事假、病假、年假都在企业微信里提交。",
        expect: true,
        why: "FAQ 式口语标题，这组规则就是为它加的",
    },
    {
        line: "加班和调休怎么算",
        prev: "",
        next: "工作日加班满两小时可申请调休。",
        expect: true,
        why: "同上",
    },
    {
        line: "入职头几天",
        prev: "",
        next: "",
        expect: true,
        why: "后面隔空行再跟内容，仍算标题",
    },
    // ---- 负样本 ----
    {
        line: "来晚了的话：15 分钟以内算迟到",
        prev: "",
        next: "超过 15 分钟要扣绩效奖金。",
        expect: false,
        why: "含标点，是正文",
    },
    {
        line: "星海科技有限公司",
        prev: "正文结尾。",
        next: "第 3 页",
        expect: false,
        why: "上一行非空 → 不是独立成段，排除页眉",
    },
    {
        line: "12",
        prev: "",
        next: "下一页内容",
        expect: false,
        why: "纯数字页码",
    },
    {
        line: "• 携带身份证原件",
        prev: "",
        next: "• 携带学历证书",
        expect: false,
        why: "列表项符号",
    },
    {
        line: "CONFIDENTIAL DOCUMENT",
        prev: "",
        next: "正文",
        expect: false,
        why: "纯英文大写，典型页眉",
    },
];

function runBare(): { pass: number; total: number } {
    console.log(`\n【无编号标题】${BARE_PROBES.length} 条（需上下文）`);
    console.log("═".repeat(88));
    let pass = 0;

    for (const p of BARE_PROBES) {
        const r = detectPlainHeading(p.line, { prev: p.prev, next: p.next });
        const got = r?.relative === true;
        const ok = got === p.expect;
        if (ok) pass++;

        const shown = p.line.length > 30 ? p.line.slice(0, 28) + "…" : p.line;
        console.log(
            `  ${ok ? "✓" : "✗"} ${padW(shown, 32)}` +
                `识别为标题 ${padW(String(got), 7)}(期望 ${p.expect})`
        );
        if (!ok) console.log(`      ↳ ${p.why}`);
    }
    return { pass, total: BARE_PROBES.length };
}

function runUnit(): { pass: number; total: number } {
    console.log(`\n【单行识别】${PROBES.length} 条`);
    console.log("═".repeat(88));
    let pass = 0;

    for (const p of PROBES) {
        const r = detectPlainHeading(p.line);
        const got = r ? r.level : null;
        const ok = got === p.expect;
        if (ok) pass++;

        const shown = p.line.length > 34 ? p.line.slice(0, 32) + "…" : p.line;
        console.log(
            `  ${ok ? "✓" : "✗"} ${padW(shown, 36)}` +
                `level ${padW(String(got), 7)}(期望 ${padW(String(p.expect), 7)})`
        );
        if (!ok) console.log(`      ↳ ${p.why}`);
    }
    return { pass, total: PROBES.length };
}

/** 整篇切分：确认 Markdown 文档的行为一个字都没变 */
function runIsolation(): boolean {
    console.log(`\n【隔离验证】Markdown 文档不得受启发式影响`);
    console.log("═".repeat(88));

    const md = [
        "# 员工手册",
        "",
        "## 第一章 考勤管理",
        "正文一。",
        "",
        "### 1.1 工作时间",
        "正文二。",
    ].join("\n");

    const sections = splitByHeadings(md);
    const paths = sections.map((s) => s.headingPath);
    const expected = [
        "员工手册 > 第一章 考勤管理",
        "员工手册 > 第一章 考勤管理 > 1.1 工作时间",
    ];

    const ok =
        paths.length === expected.length &&
        paths.every((p, i) => p === expected[i]);

    console.log(`  ${ok ? "✓" : "✗"} 含 ATX 标题的文档走纯 Markdown 路径`);
    for (const p of paths) console.log(`      ${p}`);
    if (!ok) {
        console.log(`      ↳ 期望：`);
        for (const e of expected) console.log(`        ${e}`);
    }
    return ok;
}

/** 纯文本（模拟 PDF 抽取结果）能否恢复出层级 */
function runPlainText(): boolean {
    console.log(`\n【PDF 形态】无 # 的纯文本应能恢复层级`);
    console.log("═".repeat(88));

    const plain = [
        "星海科技员工手册",
        "",
        "第一章 考勤管理",
        "公司实行标准工时制，每周工作五天。",
        "",
        "1.1 工作时间",
        "标准上班时间为上午 9 点 30 分。",
        "",
        "第二章 请假制度",
        "员工请假须提前在系统中提交申请。",
    ].join("\n");

    const sections = splitByHeadings(plain);
    console.log(`  切出 ${sections.length} 个 section：`);
    for (const s of sections) {
        console.log(`      [${s.headingPath || "（无标题）"}] ${s.body.slice(0, 20)}…`);
    }

    // 关键断言：至少要认出两个章，且不能整篇退化成一个无标题 section
    const named = sections.filter((s) => s.headingPath).length;
    const ok = named >= 2 && sections.length >= 3;
    console.log(`  ${ok ? "✓" : "✗"} 恢复出 ${named} 个带标题的 section`);
    return ok;
}

const unit = runUnit();
const bare = runBare();
const iso = runIsolation();
const plain = runPlainText();

console.log();
console.log("═".repeat(88));
const allOk =
    unit.pass === unit.total && bare.pass === bare.total && iso && plain;
console.log(
    `  单行 ${unit.pass}/${unit.total}　无编号 ${bare.pass}/${bare.total}　` +
        `隔离 ${iso ? "通过" : "失败"}　PDF 形态 ${plain ? "通过" : "失败"}`
);
if (!allOk) {
    console.log(`  ✗ 标题识别未达标，不要拿它去跑 PDF 评测。`);
    process.exitCode = 1;
} else {
    console.log(`  ✓ 标题识别可用。`);
}
console.log();
