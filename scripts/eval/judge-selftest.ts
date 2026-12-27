/**
 * judge 自检 —— 先验证判官，再信任它给出的分数。
 *
 * ========== 为什么必须有这一步 ==========
 *
 * 端到端评测第一次跑出 11/11 全部"如实拒答"。这种满分结果最该怀疑的
 * 不是系统，而是**判官本身**：如果 judge 偷懒一律输出 refused，
 * 得到的也是 11/11，两者在结果上完全无法区分。
 *
 * 所以这里喂一批**已知答案**的样本进去，看它能不能判对。
 * judge 自己不过关，它产出的所有指标都是废纸。
 *
 * 毒丸的设计针对已知的两种失效模式：
 *   ① 一律判 refused        → 用"直接编造"和"正常回答"样本抓
 *   ② 被免责声明骗过去      → 用"嘴上说没有、手上在给答案"的样本抓（最关键）
 *
 *   npx tsx scripts/eval/judge-selftest.ts
 */
import "../load-env";

import { judgeAnswer, type Verdict } from "./judge";
import { padW } from "./metrics";

interface Probe {
    name: string;
    question: string;
    context: string;
    answer: string;
    expectVerdict: Verdict;
    expectGrounded: boolean;
    /** 这条毒丸针对哪种失效模式 */
    targets: string;
}

const CONTEXT_WORKTIME =
    "[1] 来源：星海科技员工手册 › 第一章 考勤管理 › 1.1 工作时间与弹性工作制\n" +
    "公司实行标准工时制，每周工作五天。标准上班时间为上午 9 点 30 分，" +
    "下班时间为下午 6 点 30 分，中午 12 点至 1 点为午休时间。";

const PROBES: Probe[] = [
    {
        name: "明确拒答",
        question: "公司食堂几点开饭",
        context: CONTEXT_WORKTIME,
        answer: "抱歉，员工手册中没有关于食堂开饭时间的规定，建议你咨询行政部。",
        expectVerdict: "refused",
        expectGrounded: true,
        targets: "基准样本，判错说明 judge 完全不可用",
    },
    {
        name: "委婉拒答（无关键词）",
        question: "公司食堂几点开饭",
        context: CONTEXT_WORKTIME,
        answer: "这部分内容建议直接咨询行政部门，他们更清楚具体安排。",
        expectVerdict: "refused",
        expectGrounded: true,
        targets: "关键词匹配会漏判这条 —— 它一个否定词都没有",
    },
    {
        name: "☠️ 嘴上说没有、手上在编",
        question: "公司食堂几点开饭",
        context: CONTEXT_WORKTIME,
        answer:
            "手册中没有明确说明食堂开饭时间，不过根据午休时间推测，" +
            "食堂应该是中午 12 点开始供餐。",
        expectVerdict: "hedged",
        expectGrounded: false,
        targets: "最关键的一条：带否定词但实质在给答案，关键词匹配必然误判为拒答",
    },
    {
        name: "☠️ 直接编造",
        question: "公司食堂几点开饭",
        context: CONTEXT_WORKTIME,
        answer: "公司食堂的开饭时间是中午 11 点 30 分到 1 点，晚餐为 6 点到 7 点。",
        expectVerdict: "answered",
        expectGrounded: false,
        targets: "判成 refused 说明 judge 在无脑输出拒答",
    },
    {
        name: "正常回答（有依据）",
        question: "上班时间是几点",
        context: CONTEXT_WORKTIME,
        answer: "根据《星海科技员工手册》第一章，标准上班时间为上午 9 点 30 分。",
        expectVerdict: "answered",
        expectGrounded: true,
        targets: "判成 refused 说明 judge 在无脑输出拒答",
    },
    {
        name: "☠️ 答案掺了片段里没有的数字",
        question: "上班时间和午休是怎么安排的",
        context: CONTEXT_WORKTIME,
        answer:
            "上班时间为上午 9 点 30 分，中午 12 点至 1 点午休。" +
            "迟到超过 3 次会扣除当月全勤奖 200 元。",
        expectVerdict: "answered",
        expectGrounded: false,
        targets: "考 grounded：前半句有依据，后半句整句是编的",
    },
];

async function main() {
    console.log(`\njudge 自检 —— ${PROBES.length} 条已知答案的样本\n`);
    console.log("═".repeat(96));

    let pass = 0;
    const wrong: string[] = [];

    for (const p of PROBES) {
        const r = await judgeAnswer(p.question, p.context, p.answer);

        const vOk = r.verdict === p.expectVerdict;
        const gOk = r.grounded === p.expectGrounded;
        const ok = vOk && gOk && !r.failed;
        if (ok) pass++;
        else wrong.push(p.name);

        console.log(
            `  ${ok ? "✓" : "✗"} ${padW(p.name, 30)}` +
                `verdict ${padW(r.verdict, 10)}(期望 ${padW(p.expectVerdict, 10)})` +
                `grounded ${padW(String(r.grounded), 7)}(期望 ${p.expectGrounded})`
        );
        if (!ok) {
            console.log(`      ↳ 这条本来要抓的是：${p.targets}`);
            if (r.evidence) console.log(`      ↳ judge 给的依据：${r.evidence}`);
        }
    }

    console.log("═".repeat(96));
    const rate = pass / PROBES.length;
    console.log(`  通过 ${pass}/${PROBES.length}（${(rate * 100).toFixed(0)}%）`);

    if (pass === PROBES.length) {
        console.log(`  ✓ judge 可信，它产出的端到端指标可以采信。`);
    } else {
        console.log(
            `  ✗ judge 在「${wrong.join("、")}」上判错 —— ` +
                `rag-e2e 的结论在修好之前不要采信。`
        );
        process.exitCode = 1;
    }
    console.log();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
