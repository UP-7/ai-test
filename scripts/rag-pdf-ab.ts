/**
 * PDF 形态 A/B —— 量化「丢失 Markdown 标题」的代价，以及启发式识别救回多少。
 *
 * ========== 实验设计 ==========
 *
 * 不需要真的 PDF 文件。PDF 抽取出来的就是**连续纯文本**，所以把现有的
 * Markdown 语料剥掉 `#` 标记，就得到了一份内容逐字相同、只差标题标记的对照组。
 * 这比找几份真 PDF 来测干净得多 —— 内容不变，变量只有一个。
 *
 * 三组对比：
 *   A  Markdown 原版              ← 基线，就是那个 hit@1 97.7%
 *   B  纯文本 + 关闭标题识别       ← 复现"修复前"：headingPath 全空
 *   C  纯文本 + 开启标题识别       ← 修复后
 *
 *   B vs C  = 启发式识别的收益（⚠️ 见下，这个数字不可直接采信）
 *   A vs C  = 修完之后，PDF 相比 Markdown 还差多少（这个差距消不掉）
 *
 * ⚠️ **B 组的 hit@1 必然是 0.0%，这是测量口径失效，不是检索能力为零。**
 *
 * 评测的命中判定是 `headingPath.includes(expect)`，而 B 组的 headingPath
 * 全部为空 —— 分子恒为 0，分母照常计数。所以 B→C 的 "+75pt" 里，
 * 绝大部分是"评测终于能判了"，而不是"检索终于能找到了"。
 * B 组真实的检索能力介于两者之间，但**用当前这套标注测不出来**：
 * 要测它得改成按 chunk 内容匹配，那是另一套标注口径。
 *
 * 所以本实验唯一可直接引用的结论是 **C vs A 的残差**。
 * B 组保留的意义只剩一个：证明"不识别标题 = 整套检索链路的标题信号彻底归零"，
 * 当定性证据用，不当定量结论用。
 *
 * ========== 这个实验测不到什么 ==========
 *
 * 它只覆盖「丢失 Markdown 标记」这一个维度。真实 PDF 还有三类问题
 * 本实验完全没有涉及，不要拿这里的数字去宣称"PDF 支持得很好"：
 *   · 页眉页脚重复（每页都混进一行"星海科技员工手册"）
 *   · 硬换行（PDF 常在固定列宽处断行，句子被切碎）
 *   · 表格塌缩成乱序文本、多栏排版左右栏交错
 * 要测这些，必须拿真实 PDF 跑。
 *
 *   npx tsx scripts/rag-pdf-ab.ts --split test
 */
import "./load-env";

import { readFileSync, readdirSync } from "node:fs";
import { resolve, basename } from "node:path";

import { chunkText } from "../src/lib/rag/chunk";
import { chunksRepo } from "../src/lib/rag/repo";
import { embedChunks } from "../src/lib/rag/vector";
import { getEmbeddingProvider } from "../src/lib/rag/embedding";
import { db } from "../src/lib/db";
import { selectCases, runCases, CORPUS_DIR, TOP_K } from "./eval/harness";
import { aggregate, pct, padW, type Metrics } from "./eval/metrics";

/**
 * 把 Markdown 退化成「PDF 抽取后」的形态。
 *
 * 只做一件事：剥掉行首的 `#`，保留标题文字本身。
 * 这正是 PDF 抽取的结果 —— 标题文字还在（它是正文的一部分），
 * 但"这是个标题"这个元信息没了。
 *
 * 刻意**不**模拟页眉/断行/表格塌缩：一次只引入一个变量，
 * 否则跑出来的 Δ 说不清是哪个因素造成的。
 */
function toPlainText(md: string): string {
    return md
        .split("\n")
        .map((l) => l.replace(/^(#{1,6})\s+/, ""))
        .join("\n");
}

type Variant = { name: string; user: string; plain: boolean; heuristic: boolean; note: string };

const VARIANTS: Variant[] = [
    {
        name: "A Markdown 原版",
        user: "__pdfab_md__",
        plain: false,
        heuristic: true,
        note: "基线。ATX 标题完整，启发式不会被触发",
    },
    {
        name: "B 纯文本 无识别",
        user: "__pdfab_raw__",
        plain: true,
        heuristic: false,
        note: "复现修复前：headingPath 全空",
    },
    {
        name: "C 纯文本 有识别",
        user: "__pdfab_fix__",
        plain: true,
        heuristic: true,
        note: "修复后",
    },
];

async function seed(v: Variant): Promise<{ chunks: number; withPath: number }> {
    db.prepare(`DELETE FROM chunks WHERE user_id = ?`).run(v.user);

    const files = readdirSync(CORPUS_DIR).filter((f) => f.endsWith(".md")).sort();
    const allIds: number[] = [];

    for (const f of files) {
        const raw = readFileSync(resolve(CORPUS_DIR, f), "utf-8");
        const text = v.plain ? toPlainText(raw) : raw;
        const chunks = chunkText(text, { plainHeadings: v.heuristic });
        const ids = chunksRepo.indexFile({
            userId: v.user,
            sessionId: null,
            // fileId 必须带上 variant —— chunks 表的唯一约束是
            // (file_id, chunk_index)，**不含 user_id**，三组用同一个
            // fileId 会直接撞 UNIQUE。
            fileId: `pdfab::${v.user}::${f}`,
            fileName: basename(f, ".md"),
            chunks,
        });
        allIds.push(...ids);
    }

    const provider = await getEmbeddingProvider();
    if (provider) await embedChunks(allIds);

    const withPath = db
        .prepare(
            `SELECT COUNT(*) n FROM chunks WHERE user_id = ? AND heading_path IS NOT NULL AND heading_path != ''`
        )
        .get(v.user) as { n: number };

    return { chunks: allIds.length, withPath: withPath.n };
}

function arg(name: string, fallback: string) {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main() {
    const split = arg("split", "test") as "dev" | "test" | "all";
    const cases = selectCases(split, null);

    console.log(`\nPDF 形态 A/B  split=${split}  case=${cases.length}  Top-K=${TOP_K}`);

    const rows: Array<{ v: Variant; m: Metrics; chunks: number; withPath: number }> = [];

    for (const v of VARIANTS) {
        process.stdout.write(`  灌库「${v.name}」…`);
        const { chunks, withPath } = await seed(v);
        process.stdout.write(` ${chunks} 块（带标题路径 ${withPath}）`);

        // 评测要查该 variant 自己的库，所以 allChunks 也得按 user 取
        const allChunks = db
            .prepare(`SELECT heading_path AS headingPath FROM chunks WHERE user_id = ?`)
            .all(v.user) as Array<{ headingPath: string | null }>;

        const t0 = Date.now();
        const results = await runCases({
            cases,
            config: { rewrite: false },
            allChunks,
            // 让 harness 查这个 variant 的库
            userId: v.user,
        });
        console.log(`  跑完 ${((Date.now() - t0) / 1000).toFixed(1)}s`);

        rows.push({ v, m: aggregate(results), chunks, withPath });
    }

    const base = rows[0].m;
    const band = base.n > 0 ? 1 / base.n : 0;

    console.log();
    console.log("═".repeat(100));
    console.log(
        `  ${padW("配置", 22)}${padW("带路径块", 11)}${padW("hit@1", 9)}${padW("Δ vs A", 9)}` +
            `${padW("hit@3", 9)}${padW("MRR", 8)}${padW("NDCG@5", 9)}${padW("拒答", 8)}ms`
    );
    console.log("═".repeat(100));

    rows.forEach(({ v, m, chunks, withPath }, i) => {
        const d = m.hit1 - base.hit1;
        const ds =
            i === 0
                ? "  基准 "
                : ((d >= 0 ? "+" : "") + (d * 100).toFixed(1)).padStart(7);
        const rej = m.rejectTotal ? m.rejectOk / m.rejectTotal : 0;
        console.log(
            `  ${padW((i === 0 ? "▶ " : "  ") + v.name, 22)}` +
                padW(`${withPath}/${chunks}`, 11) +
                padW(pct(m.hit1), 9) +
                padW(ds, 9) +
                padW(pct(m.hit3), 9) +
                padW(m.mrr.toFixed(3), 8) +
                padW(m.ndcg.toFixed(3), 9) +
                padW(pct(rej), 8) +
                `${m.avgMs.toFixed(0)}`
        );
    });

    console.log("─".repeat(100));
    console.log(`  噪声带：1 条 case = ${(band * 100).toFixed(1)}pt（n=${base.n}）`);

    const [a, b, c] = rows;
    const gain = c.m.hit1 - b.m.hit1;
    const residual = c.m.hit1 - a.m.hit1;
    console.log();
    console.log(
        `  C − B = ${(gain * 100 >= 0 ? "+" : "") + (gain * 100).toFixed(1)}pt ` +
            `⚠️ 不可直接引用：B 组 headingPath 全空，命中判定失效，`
    );
    console.log(`        这个差值里绝大部分是"评测终于能判了"，不是"检索终于能找到了"。`);
    console.log(
        `  C − A = ${(residual * 100 >= 0 ? "+" : "") + (residual * 100).toFixed(1)}pt ` +
            `← 本实验唯一可直接引用的结论：修完后 PDF 相比 Markdown 的残差`
    );
    if (Math.abs(residual) < band) {
        console.log(`  ✓ 残差不足一条 case，可认为 PDF 形态已追平 Markdown。`);
    }

    console.log();
    console.log(`  配置说明`);
    for (const { v } of rows) console.log(`    ${padW(v.name, 22)}${v.note}`);

    // 清理：这三个库只为本次实验存在，留着会干扰别的脚本
    if (!process.argv.includes("--keep")) {
        for (const v of VARIANTS) {
            db.prepare(`DELETE FROM chunks WHERE user_id = ?`).run(v.user);
        }
        console.log(`\n  已清理三个临时库（--keep 可保留）`);
    }
    console.log();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
