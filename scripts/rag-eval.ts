/**
 * RAG 检索评测 —— 单配置细看。
 *
 * 想对比多个配置用 scripts/rag-ab.ts，这里专注于「一个配置跑出来，
 * 每条 case 到底怎么样」，尤其是失败明细。
 *
 * ========== 为什么必须有评测脚本 ==========
 *
 * 在写它之前，判断检索好不好的方式是「跑一个 query 看看结果像不像」。
 * 这套方法有两个致命问题：
 *
 *   1. **样本偏差**。人只会去试自己想得到的问题，而想得到的问题往往正好是
 *      当前实现擅长的那类，真正的盲区永远试不出来。
 *   2. **改动无法判断好坏**。调一个权重、换一个阈值，结果"看起来差不多"，
 *      到底变好还是变差？没有数字就只能靠感觉，而感觉会骗人。
 *
 * 真实教训（两个，都是这套脚本逮出来的）：
 *
 *   - rewrite.ts 用错了 API，查询改写**从上线到被发现一次都没成功过**。
 *     每次都是抛错 → catch → 静默降级成原问题。没被发现恰恰因为降级做得
 *     太好 —— 不报错、不中断、照常返回结果。
 *   - 父块归并的「聚集加分」是负优化，关掉它 test 集 hit@1 涨 6.8pt。
 *     这个参数写的时候理由充分，上线后没人验证过。
 *
 * ========== dev / test 纪律 ==========
 *
 * 调参、扫阈值、试新策略，**只许看 dev**。
 * 报告最终效果、对比版本好坏，**只许报 test**。
 * test 的数字难看也不许回头改参数去凑 —— 那样 test 就退化成第二个 dev。
 *
 * 用法：
 *   npx tsx scripts/rag-eval.ts                    跑 test 集（报告用）
 *   npx tsx scripts/rag-eval.ts --split dev        跑 dev 集（调参用）
 *   npx tsx scripts/rag-eval.ts --split all        全集
 *   npx tsx scripts/rag-eval.ts --rewrite          开查询改写（调 LLM，慢）
 *   npx tsx scripts/rag-eval.ts --no-vector        消融：关掉向量路
 *   npx tsx scripts/rag-eval.ts --no-fts           消融：关掉 BM25
 *   npx tsx scripts/rag-eval.ts --no-substring     消融：关掉子串兜底
 *   npx tsx scripts/rag-eval.ts --tag 跨块边界      只跑某一类
 *   npx tsx scripts/rag-eval.ts --verbose          打印每条的 Top3
 *   npx tsx scripts/rag-eval.ts --reseed           改了语料后强制重灌
 *   npx tsx scripts/rag-eval.ts clean              清掉评测数据
 */
// ⚠️ 必须是第一个 import，负责把 .env.local 灌进 process.env
import "./load-env";

import type { RetrievalConfig } from "../src/lib/rag/search";
import { db, isFtsAvailable } from "../src/lib/db";
import {
    EVAL_USER,
    TOP_K,
    seedCorpus,
    loadAllChunkPaths,
    selectCases,
    runCases,
} from "./eval/harness";
import { aggregate, pct, bar, padW, type Metrics, type CaseResult } from "./eval/metrics";
import { DATASET } from "./eval/dataset";

const preview = (s: string, n = 44) =>
    s.replace(/\n/g, "⏎").slice(0, n) + (s.length > n ? "…" : "");

function printMetrics(label: string, m: Metrics) {
    if (m.n > 0) {
        console.log(
            `  ${padW(label, 14)}n=${String(m.n).padStart(2)}  ` +
                `hit@1 ${bar(m.hit1)} ${pct(m.hit1).padStart(6)}  ` +
                `hit@3 ${pct(m.hit3).padStart(6)}  ` +
                `@5 ${pct(m.hit5).padStart(6)}  ` +
                `MRR ${m.mrr.toFixed(3)}  NDCG ${m.ndcg.toFixed(3)}`
        );
    }
    if (m.rejectTotal > 0) {
        const r = m.rejectOk / m.rejectTotal;
        console.log(
            `  ${padW(label, 14)}n=${String(m.rejectTotal).padStart(2)}  ` +
                `拒答  ${bar(r)} ${pct(r).padStart(6)}  (${m.rejectOk}/${m.rejectTotal})`
        );
        // 检索层挡不住的那部分，有没有至少把疑点标出来交给生成层
        const s = m.rejectSafe / m.rejectTotal;
        console.log(
            `  ${padW(label, 14)}n=${String(m.rejectTotal).padStart(2)}  ` +
                `安全  ${bar(s)} ${pct(s).padStart(6)}  (${m.rejectSafe}/${m.rejectTotal}) ` +
                `= 挡住 ${m.rejectOk} + 标记 ${m.rejectSafe - m.rejectOk}`
        );
    }
}

async function main() {
    const argv = process.argv.slice(2);

    if (argv[0] === "clean") {
        const info = db.prepare(`DELETE FROM chunks WHERE user_id = ?`).run(EVAL_USER);
        console.log(`已清理 ${info.changes} 个评测块（向量 CASCADE 一起删）`);
        return;
    }

    const valueOf = (f: string) => {
        const i = argv.indexOf(f);
        return i >= 0 ? (argv[i + 1] ?? null) : null;
    };

    const rawSplit = valueOf("--split");
    const split: "dev" | "test" | "all" =
        rawSplit === "dev" || rawSplit === "all" ? rawSplit : "test";
    const verbose = argv.includes("--verbose");

    const config: Partial<RetrievalConfig> = {
        rewrite: argv.includes("--rewrite"),
        vector: !argv.includes("--no-vector"),
        fts: !argv.includes("--no-fts"),
        substring: !argv.includes("--no-substring"),
    };

    await seedCorpus(argv.includes("--reseed"));
    const allChunks = loadAllChunkPaths();
    const cases = selectCases(split, valueOf("--tag"));

    if (cases.length === 0) {
        console.log(
            `\n没有匹配的 case。可用 tag：` +
                [...new Set(DATASET.flatMap((c) => c.tags))].join(" ")
        );
        return;
    }

    console.log(
        `\n配置：split=${split}  FTS5=${config.fts && isFtsAvailable() ? "on" : "off"}  ` +
            `向量=${config.vector ? "on" : "off"}  子串=${config.substring ? "on" : "off"}  ` +
            `改写=${config.rewrite ? "on" : "off"}  Top-K=${TOP_K}  case=${cases.length}`
    );
    console.log("─".repeat(88));

    const results = await runCases({
        cases,
        config,
        allChunks,
        onCase: (r, i) => {
            const where =
                r.c.expect.length === 0
                    ? `返回 ${r.hits.length} 条`
                    : r.rank > 0
                      ? `rank ${r.rank}${r.beatenByNegative ? " ⚠被干扰" : ""}`
                      : `未命中`;
            console.log(
                `${r.pass ? "✓" : "✗"} ${String(i + 1).padStart(2)}. ` +
                    `${padW(r.c.q, 40)} ${padW(where, 16)} ` +
                    `${r.c.expect.length ? `ndcg ${r.ndcg.toFixed(2)}` : "        "}  ${r.ms}ms`
            );
            if (verbose) {
                r.hits.slice(0, 3).forEach((h, j) =>
                    console.log(`       ${j + 1}) [${h.score.toFixed(4)}] ${h.headingPath}`)
                );
            }
        },
    });

    // ---- 总体 ----
    const overall = aggregate(results);
    console.log();
    console.log("═".repeat(88));
    console.log(`  总体指标（split=${split}）`);
    console.log("═".repeat(88));
    printMetrics("ALL", overall);
    if (overall.negTotal > 0) {
        console.log(
            `  ${padW("被干扰击败", 14)}n=${String(overall.negTotal).padStart(2)}  ` +
                `${overall.negBeaten} 条的 Top1 落在了明确标注的干扰章节上`
        );
    }

    // ---- 分 tag ----
    const tags = [...new Set(cases.flatMap((c) => c.tags))];
    console.log();
    console.log("  分类指标（一条 case 可属于多个类，n 之和会大于总数）");
    console.log("─".repeat(88));
    for (const t of tags) {
        printMetrics(t, aggregate(results.filter((r) => r.c.tags.includes(t))));
    }

    // ---- 失败详情 ----
    const failed = results.filter((r: CaseResult) => !r.pass);
    if (failed.length > 0) {
        console.log();
        console.log("═".repeat(88));
        console.log(`  失败明细（${failed.length}/${results.length}）—— 这里才是真正有信息量的部分`);
        console.log("═".repeat(88));
        for (const f of failed) {
            console.log();
            const why = f.beatenByNegative
                ? "被干扰项抢走 Top1"
                : f.c.expect.length === 0
                  ? "该拒答却返回了内容"
                  : f.rank === 0
                    ? "完全没召回"
                    : `只排到第 ${f.rank} 名`;
            console.log(`  ✗ 「${f.c.q}」  [${f.c.tags.join(" ")}]  → ${why}`);
            console.log(`    期望：${f.c.expect.length ? f.c.expect.join(" / ") : "(无结果)"}`);
            if (f.c.partial) console.log(`    沾边：${f.c.partial.join(" / ")}`);
            if (f.c.negative) console.log(`    干扰：${f.c.negative.join(" / ")}`);
            if (f.c.note) console.log(`    考点：${f.c.note}`);
            if (f.queries.length > 1) console.log(`    改写：${f.queries.join(" | ")}`);
            if (f.hits.length === 0) {
                console.log(`    实际：(无结果)`);
            } else {
                f.hits.slice(0, 3).forEach((h, i) => {
                    console.log(`    实际 ${i + 1}：[${h.score.toFixed(4)}] ${h.headingPath}`);
                    console.log(`           ${preview(h.content)}`);
                });
            }
        }
    }

    // ---- 链路健康度 ----
    const lens = results.map((r) => r.hits.length);
    const merged = results.flatMap((r) => r.hits).filter((h) => h.mergedChunks > 1).length;
    const multiFile = results.filter(
        (r) => new Set(r.hits.map((h) => h.fileName)).size > 1
    ).length;
    console.log();
    console.log("─".repeat(88));
    console.log(`  链路健康度（确认评测确实走到了这些代码路径）`);
    console.log(`    平均耗时      ${overall.avgMs.toFixed(0)}ms/条`);
    console.log(`    返回条数      最多 ${Math.max(...lens)} 条，Top-K=${TOP_K}`);
    console.log(`    父块归并      ${merged} 条结果由多个子块合并而来`);
    console.log(`    跨文档结果    ${multiFile}/${results.length} 条 case 的结果来自多份文档`);
    if (overall.n > 0) {
        const fa = overall.falseAlarm / overall.n;
        console.log(
            `    低置信误标    ${overall.falseAlarm}/${overall.n} 条有答案的 case 被标了低置信度` +
                `（${pct(fa)}）—— 标记方案的代价，只多一句提示，不删结果`
        );
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
