/**
 * 分数分布诊断 —— 回答一个问题：rerank 分数这个信号，到底能不能用来拒答？
 *
 * 做法：关掉地板（rerankMinScore=0），让所有候选都返回，
 * 然后把「应回答」和「应拒答」两组的 Top1 分数并排打出来。
 *
 * 如果两组的分数区间不重叠 → 存在一个完美阈值，调参就能解决。
 * 如果重叠 → 单阈值无解，必须换方案。这正是本脚本要证伪的东西。
 *
 *   npx tsx scripts/eval/score-dist.ts --split all
 */
import "../load-env";

import { seedCorpus, loadAllChunkPaths, selectCases, runCases } from "./harness";
import { padW } from "./metrics";

function arg(name: string, fallback: string) {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main() {
    const split = arg("split", "all") as "dev" | "test" | "all";
    await seedCorpus(false, true);

    const cases = selectCases(split, null);
    const allChunks = loadAllChunkPaths();

    // 关键：地板设为 0，否则低分候选已经被砍掉，看不到真实分布
    const results = await runCases({
        cases,
        config: { rerankMinScore: 0 },
        allChunks,
    });

    const answer: Array<{ q: string; s: number; rank: number; split: string }> = [];
    const refuse: Array<{ q: string; s: number; split: string }> = [];

    for (const r of results) {
        const top1 = r.hits[0]?.score ?? 0;
        if (r.c.expect.length === 0) {
            refuse.push({ q: r.c.q, s: top1, split: r.c.split });
        } else {
            answer.push({ q: r.c.q, s: top1, rank: r.rank, split: r.c.split });
        }
    }

    answer.sort((a, b) => a.s - b.s);
    refuse.sort((a, b) => b.s - a.s);

    const line = "─".repeat(78);

    console.log(`\n应回答 ${answer.length} 条 —— 按 Top1 分数升序（最前面的最危险，地板一抬就被误杀）`);
    console.log(line);
    for (const a of answer.slice(0, 12)) {
        console.log(
            `  ${a.s.toFixed(4)}  ${padW(a.q, 34)} rank=${a.rank}  [${a.split}]`
        );
    }
    if (answer.length > 12) console.log(`  …余下 ${answer.length - 12} 条分数更高`);

    console.log(`\n应拒答 ${refuse.length} 条 —— 按 Top1 分数降序（最前面的最难挡）`);
    console.log(line);
    for (const r of refuse) {
        console.log(`  ${r.s.toFixed(4)}  ${padW(r.q, 34)} [${r.split}]`);
    }

    const minAnswer = answer[0]?.s ?? 0;
    const maxRefuse = refuse[0]?.s ?? 0;

    console.log(`\n结论`);
    console.log(line);
    console.log(`  应回答最低分  ${minAnswer.toFixed(4)}`);
    console.log(`  应拒答最高分  ${maxRefuse.toFixed(4)}`);
    if (maxRefuse < minAnswer) {
        const mid = (maxRefuse + minAnswer) / 2;
        console.log(`  ✓ 不重叠。存在完美阈值，取中点 ${mid.toFixed(4)} 即可。`);
    } else {
        const trapped = answer.filter((a) => a.s <= maxRefuse).length;
        console.log(
            `  ✗ 重叠。要挡住全部拒答例，地板必须 > ${maxRefuse.toFixed(4)}，` +
                `那会连带误杀 ${trapped} 条有答案的 case。单阈值无解。`
        );
    }

    // 逐级扫描：每个候选地板的代价/收益
    console.log(`\n地板扫描（误杀 = 应回答却被砍空，挡住 = 应拒答且被砍空）`);
    console.log(line);
    const floors = [0, 0.005, 0.01, 0.015, 0.02, 0.025, 0.03, 0.035, 0.04, 0.05, 0.08, 0.12];
    console.log(`  ${padW("地板", 10)}${padW("误杀", 12)}挡住`);
    for (const f of floors) {
        const killed = answer.filter((a) => a.s < f).length;
        const blocked = refuse.filter((r) => r.s < f).length;
        const mark = f === 0.01 ? "  ← 当前默认" : "";
        console.log(
            `  ${padW(f.toFixed(3), 10)}${padW(`${killed}/${answer.length}`, 12)}` +
                `${blocked}/${refuse.length}${mark}`
        );
    }
    console.log();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
