/**
 * PDF 链路冒烟测试 —— 用真实 PDF 文件走一遍完整链路。
 *
 * 为什么需要它：rag-pdf-ab.ts 是把 Markdown 剥掉 `#` 来**模拟** PDF 形态的，
 * 它验证的是「丢失标题标记」这一个变量。但真实 PDF 还要先经过
 * unpdf 抽取这一步，那一步会不会把文本搞成另一副样子（页眉混入、
 * 硬换行把句子切碎、空格丢失），模拟实验完全覆盖不到。
 *
 * 所以这里用 macOS 自带的 textutil + cupsfilter 把语料转成真 PDF，
 * 再走 extractToText → chunkText，看抽出来的文本和切块结果到底长什么样。
 *
 *   npx tsx scripts/eval/pdf-smoke.ts
 */
import "../load-env";

import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { extractToText } from "../../src/lib/rag/extract";
import { chunkText, splitByHeadings } from "../../src/lib/rag/chunk";
import { CORPUS_DIR } from "./harness";

const TMP = resolve(__dirname, "../../.tmp-pdf-smoke");

/** 用 macOS 自带工具把纯文本转成 PDF，避免引入新依赖 */
function makePdf(text: string, name: string): string | null {
    mkdirSync(TMP, { recursive: true });
    const txt = resolve(TMP, `${name}.txt`);
    const pdf = resolve(TMP, `${name}.pdf`);
    writeFileSync(txt, text, "utf-8");

    try {
        // 直接 txt → pdf。三个踩过的坑：
        //   1. cupsfilter 在 /usr/sbin，不在默认 PATH，必须写全路径
        //   2. **stderr 必须丢弃**：它会往 stdout 混 DEBUG 日志，
        //      不重定向的话产出的"PDF"实际是一堆 ASCII 文本
        //   3. 不要走 textutil 生成的 rtf —— 这台机器的 CUPS 没有
        //      rtf→pdf 滤镜（报"无滤镜可从 text/rtf 转换成 application/pdf"），
        //      而 text/plain 有内建滤镜
        execSync(`/usr/sbin/cupsfilter "${txt}" 2>/dev/null > "${pdf}"`, {
            stdio: "pipe",
        });
        return existsSync(pdf) ? pdf : null;
    } catch (e) {
        console.log(
            `  （生成 PDF 失败：${e instanceof Error ? e.message.split("\n")[0] : e}）`
        );
        return null;
    }
}

async function main() {
    console.log("\nPDF 链路冒烟测试\n" + "═".repeat(80));

    // 取员工手册前半部分，够看出章节结构就行
    const md = readFileSync(resolve(CORPUS_DIR, "01-员工手册.md"), "utf-8");
    const plain = md
        .split("\n")
        .map((l) => l.replace(/^(#{1,6})\s+/, ""))
        .join("\n")
        .slice(0, 3000);

    const pdfPath = makePdf(plain, "handbook");
    if (!pdfPath) {
        console.log("  ⚠️  无法生成测试 PDF（textutil/cupsfilter 不可用），跳过");
        return;
    }
    console.log(`  已生成测试 PDF：${pdfPath}`);

    // ---- 1. 抽取 ----
    const r = await extractToText(pdfPath, "application/pdf", "handbook.pdf");
    if (!r.ok) {
        console.log(`  ✗ 抽取失败：[${r.code}] ${r.reason}`);
        process.exitCode = 1;
        return;
    }
    console.log(`  ✓ 抽取成功：${r.text.length} 字符 / ${r.pages ?? "?"} 页`);
    console.log(`\n  抽取结果前 200 字符（看有没有页眉混入、换行是否被打碎）：`);
    console.log("  " + "─".repeat(76));
    console.log(
        r.text
            .slice(0, 200)
            .split("\n")
            .map((l) => "  │ " + l)
            .join("\n")
    );
    console.log("  " + "─".repeat(76));

    // ---- 2. 标题识别 ----
    const sections = splitByHeadings(r.text);
    const named = sections.filter((s) => s.headingPath).length;
    console.log(`\n  切出 ${sections.length} 个 section，其中 ${named} 个带标题路径：`);
    for (const s of sections.slice(0, 10)) {
        console.log(`    [${s.headingPath || "（无标题）"}]`);
    }
    if (sections.length > 10) console.log(`    …余 ${sections.length - 10} 个`);

    // ---- 3. 切块 ----
    const chunks = chunkText(r.text);
    const withPath = chunks.filter((c) => c.headingPath).length;
    console.log(`\n  切出 ${chunks.length} 个子块，${withPath} 个带标题路径`);

    // ---- 结论 ----
    console.log("\n" + "═".repeat(80));
    const ok = named >= 2 && withPath > 0;
    if (ok) {
        console.log(`  ✓ 链路通：PDF → 文本 → 章节识别 → 切块，标题路径未丢失`);
    } else {
        console.log(`  ✗ 链路有问题：标题路径没能恢复（named=${named} withPath=${withPath}）`);
        process.exitCode = 1;
    }

    if (!process.argv.includes("--keep")) {
        rmSync(TMP, { recursive: true, force: true });
        console.log(`  已清理临时文件（--keep 可保留）`);
    }
    console.log();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
