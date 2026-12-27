/**
 * RAG 实验台 —— 用来「看见」检索的每一步，而不是靠想象。
 *
 * 用法：
 *   npx tsx scripts/rag-lab.ts seed              把示例文档灌进库
 *   npx tsx scripts/rag-lab.ts chunk             观察切块的三个阶段
 *   npx tsx scripts/rag-lab.ts query "退款规则"   观察查询词是怎么造出来的
 *   npx tsx scripts/rag-lab.ts search "退款规则"  观察三路检索 + 融合的全过程
 *   npx tsx scripts/rag-lab.ts search "那退款呢" --rewrite   额外跑一次真实 LLM 改写
 *   npx tsx scripts/rag-lab.ts clean             清掉实验数据
 *
 * 数据写在 user_id = __rag_lab__ 下，和你的真实数据完全隔离。
 */
// ⚠️ 必须是第一个 import：它负责把 .env.local 灌进 process.env，
// 而下面某些模块在加载时就会读环境变量。顺序不能动。
import "./load-env";

import { chunkText, splitByHeadings, recursiveSplit, CHILD_SIZE, CHILD_OVERLAP, PARENT_SIZE } from "../src/lib/rag/chunk";
import { chunksRepo, buildFtsQuery, extractSubstringTerms, type SearchHit } from "../src/lib/rag/repo";
import { vectorSearchMulti, embedChunks } from "../src/lib/rag/vector";
import { getEmbeddingProvider } from "../src/lib/rag/embedding";
import { searchKnowledge, rrfFuse, formatHitsForPrompt } from "../src/lib/rag/search";
import { rewriteQuery } from "../src/lib/rag/rewrite";
import { db, isFtsAvailable } from "../src/lib/db";

const USER = "__rag_lab__";
const FILE = "__rag_lab_doc__";

// 和 search.ts 里保持一致（那边是模块私有常量，这里复制一份用于演示）
const WEIGHT_FTS = 1.0;
const WEIGHT_VECTOR = 1.2;
const WEIGHT_SUBSTRING = 0.6;

// ========== 示例文档 ==========

const DOC = `# 员工手册

本手册适用于全体员工，自 2024 年 1 月 1 日起生效。

## 第一章 报销制度

### 1.1 差旅报销

员工因公出差产生的交通费、住宿费可以凭票报销。住宿费标准为一线城市每晚不超过 600 元，二线城市每晚不超过 400 元。交通费用需提供行程单原件。出差前须填写出差申请单并经直属上级审批。

### 1.2 招待费报销

招待费需提前申请审批，单次招待费用不得超过人均 300 元。超标部分由申请人自行承担。

## 第二章 退款规则

客户在购买后 7 个自然日内可以无理由申请退款，退款将在审核通过后 5 个工作日内退回原支付账户。超过 7 天但在 30 天内的，需提供具体原因并经客服主管审批。超过 30 天一律不予退款。

退款申请需要在后台系统提交，并附上订单号和退款理由。财务会在收到申请后两个工作日内完成初审。

## 第三章 考勤

每日工作时间为上午 9 点至下午 6 点，午休一小时。迟到超过 30 分钟记为旷工半天。每月迟到累计超过三次，将影响当月绩效考核。
`;

// ========== 输出小工具 ==========

const line = (c = "─") => console.log(c.repeat(72));
const title = (s: string) => {
    console.log();
    line("═");
    console.log(`  ${s}`);
    line("═");
};
const step = (s: string) => {
    console.log();
    console.log(`▸ ${s}`);
    line();
};
const preview = (s: string, n = 60) =>
    s.replace(/\n/g, "⏎").slice(0, n) + (s.length > n ? "…" : "");

// ========== 命令：chunk ==========

function cmdChunk() {
    title("切块：一篇文档是怎么被拆开的");

    console.log(`
原始文档 ${DOC.length} 字。为什么不能整篇丢给模型？
  1. 长文档塞满上下文窗口，成本高、而且模型会"读不进去"中间部分
  2. 检索要的是"精准定位到答案所在的那几句"，不是"大概在这份文件里"
所以必须切。切块策略直接决定检索质量的下限 —— 切坏了，后面再怎么优化都救不回来。
`);

    // ---- 阶段 1 ----
    step("阶段 1：按标题层级切（结构化切分）");
    console.log(`先按 Markdown 标题拆，每段记住自己的"标题路径"。
这一步的价值：检索到一段话时，能知道它出自文档的哪一节。\n`);

    const sections = splitByHeadings(DOC);
    for (const s of sections) {
        console.log(`  [${s.headingPath || "(无标题)"}]`);
        console.log(`      ${s.body.length} 字 │ ${preview(s.body, 50)}`);
    }
    console.log(`
→ 切出 ${sections.length} 个 section。注意标题行本身不进正文，
  但它作为 headingPath 被保留了下来 —— 后面向量化时会把它拼回正文前面，
  因为"超过 30 天一律不予退款"这句话脱离"退款规则"这个上下文就看不懂了。`);

    // ---- 阶段 2 ----
    step("阶段 2：递归切分（把太大的 section 继续切小）");
    console.log(`section 可能还是太大。递归切分会按"语义完整度"从高到低尝试分隔符：

    段落(\\n\\n) → 行(\\n) → 句末(。！？) → 从句(，) → 词(空格) → 硬切

找到第一个在文本里真实存在的分隔符就用它，切完还有超长片段就降级再切。
目的是：尽量不要在一句话中间切断。\n`);

    const demo = "第一句话在这里。第二句话稍微长一些在这里。第三句话也在这里。第四句。第五句话收尾。";
    console.log(`  示例文本（${demo.length} 字）：${demo}`);
    for (const size of [20, 40]) {
        const parts = recursiveSplit(demo, size, 0);
        console.log(`\n  切成 ${size} 字/块 → ${parts.length} 块：`);
        parts.forEach((p, i) => console.log(`    ${i}. (${p.length}字) ${p}`));
    }
    console.log(`
→ 每块都以"。"结尾，没有在句子中间断开。这就是递归切分的作用。`);

    // ---- 阶段 3 ----
    step("阶段 3：父子块（small-to-big）");
    console.log(`这是本项目最重要的一个设计。两个互相矛盾的需求：

    检索要精准  → 块越小越好（小块语义集中，不容易被无关内容干扰）
    回答要完整  → 块越大越好（大块上下文齐全，模型才读得懂）

解法：切两种粒度。
    子块 ${CHILD_SIZE} 字（重叠 ${CHILD_OVERLAP} 字）→ 只负责"被搜到"
    父块 ${PARENT_SIZE} 字（不重叠）      → 负责"被读懂"
检索时拿子块去匹配，命中后把它所属的父块返回给模型。\n`);

    console.log(`为什么子块要重叠 ${CHILD_OVERLAP} 字？
因为答案可能正好跨在切口上。重叠相当于在切口处多做一次覆盖。\n`);

    const chunks = chunkText(DOC);
    console.log(`本文档最终切出 ${chunks.length} 个子块：\n`);
    for (const c of chunks) {
        console.log(`  #${c.index} [${c.headingPath}]`);
        console.log(
            `      子块 ${c.content.length} 字 │ 父块 ${c.parentContent.length || "= 子块"}`
        );
        console.log(`      ${preview(c.content, 54)}`);
    }
    console.log(`
→ 这篇文档每段都不长，所以父块 = 子块。
  想看父子块真正分离的效果，把 DOC 里某一章的正文复制粘贴成 3 倍长再跑一次。`);

    console.log(`
💡 动手试试：
   打开 src/lib/rag/chunk.ts，把 CHILD_SIZE 从 ${CHILD_SIZE} 改成 100，
   重跑本命令，观察块数和切口位置的变化。
   块太小会怎样？（提示：一句话被切散，每块都缺上下文）`);
}

// ========== 命令：query ==========

function cmdQuery(q: string) {
    title(`查询词构造：问题"${q}"怎么变成数据库查询`);

    console.log(`
这里有个中文特有的大坑。SQLite 的全文索引（FTS5）默认分词器**不切中文** ——
整段中文会被当成一个词，导致任何中文查询都搜不到东西。

所以本项目用了 tokenize='trigram'：按 3 个字符的滑动窗口建索引。
好处是中文能搜了，代价有两个：
  1. 索引膨胀 3~5 倍
  2. 查询串本质上变成了"子串匹配" —— 必须作为连续子串出现在原文里
`);

    step("第 1 步：切片 + 去停用词");
    console.log(`"${q}" 按标点和空白切开，再扔掉"的""是""什么"这类词。
不扔会怎样？"的"会匹配到几乎每一个块，BM25 排序直接失效。\n`);

    step("第 2 步：多粒度滑窗");
    console.log(`整句不能直接查 —— "公司的退款规则是什么"不会原样出现在文档里。
所以要切成短片段。这里用 4 字和 3 字两种窗口：

  为什么要两种？实测踩过的坑：查"出差住宿费能报多少钱"，
  4 字窗口只能产出"出差住宿""差住宿费""住宿费能"，
  而原文写的是"住宿费标准" —— 一个都对不上。
  补上 3 字窗口才能拿到"住宿费"，命中原文。\n`);

    const match = buildFtsQuery(q);
    console.log(`  最终的 FTS5 MATCH 表达式：`);
    console.log(`  ${match ?? "(null —— 没有可用查询词，会跳过 FTS 检索)"}\n`);
    if (match) {
        const terms = match.split(" OR ");
        console.log(`  共 ${terms.length} 个查询词，用 OR 连接（召回优先，精度交给 BM25 排序）`);
    }

    step("第 3 步：子串兜底词");
    console.log(`trigram 还有个硬限制：**查询串少于 3 个字符就查不到任何东西**。
而中文里双字词恰恰是最高频的查询单位 —— "退款""迟到""报销"，用户张口就来。
这些词在 FTS 里是彻底的盲区，所以额外留一条 LIKE '%词%' 的通路。\n`);

    const subs = extractSubstringTerms(q);
    console.log(`  子串兜底词：${subs.length > 0 ? subs.map((s) => `「${s}」`).join(" ") : "(无)"}`);
    console.log(`
→ 这路只在 FTS 召回不足 3 条时才启用（要全表扫描，不能当常规路径）。

💡 动手试试：
   npx tsx scripts/rag-lab.ts query "退款"
   npx tsx scripts/rag-lab.ts query "住宿费标准是多少钱"
   对比两者的 MATCH 表达式，理解为什么短查询必须靠子串兜底。`);
}

// ========== 命令：seed ==========

async function cmdSeed() {
    title("灌入示例文档");

    db.prepare(`DELETE FROM chunks WHERE user_id = ?`).run(USER);

    const chunks = chunkText(DOC);
    const ids = chunksRepo.indexFile({
        userId: USER,
        sessionId: null,
        fileId: FILE,
        fileName: "员工手册.md",
        chunks,
    });
    console.log(`\n✅ 已写入 ${ids.length} 个块（user_id=${USER}）`);
    console.log(`   FTS5 全文索引：${isFtsAvailable() ? "可用" : "不可用"}`);

    const provider = await getEmbeddingProvider();
    if (!provider) {
        console.log(`   向量检索：未配置 embedding，跳过（检索会降级为纯关键词）`);
        console.log(`\n   想开启向量检索，看 .env.local 末尾的 EMBEDDING_* 配置说明。`);
    } else {
        console.log(`   embedding provider：${provider.model}`);
        const n = await embedChunks(ids);
        console.log(`   ✅ 已向量化 ${n} 个块`);
    }

    console.log(`\n下一步：npx tsx scripts/rag-lab.ts search "退款规则是什么"`);
}

// ========== 命令：search ==========

function showHits(hits: SearchHit[], note = "") {
    if (hits.length === 0) {
        console.log(`    (无命中) ${note}`);
        return;
    }
    hits.forEach((h, i) => {
        console.log(
            `    ${i + 1}. [分 ${h.score.toFixed(3)}] #${h.id} ${h.headingPath || "(无标题)"}`
        );
        console.log(`       ${preview(h.content, 48)}`);
    });
}

async function cmdSearch(question: string, useRewrite: boolean) {
    title(`检索全过程："${question}"`);

    const n = chunksRepo.countByFile(USER, FILE);
    if (n === 0) {
        console.log(`\n⚠️  库里没有数据，先跑：npx tsx scripts/rag-lab.ts seed`);
        return;
    }
    console.log(`\n知识库：${n} 个块`);

    // ---- 查询改写 ----
    step("第 1 步：查询改写");
    let queries = [question];
    if (useRewrite) {
        console.log(`正在调用 LLM 改写（会消耗 token）…\n`);
        const rw = await rewriteQuery(question, [
            { role: "user", text: "帮我看看员工手册里的报销制度" },
            { role: "assistant", text: "员工手册第一章规定了差旅报销和招待费报销的标准。" },
        ]);
        queries = rw.queries;
        console.log(`  改写结果（rewritten=${rw.rewritten}）：`);
        queries.forEach((q, i) =>
            console.log(`    ${i === 0 ? "主查询" : `等价${i}`}：${q}`)
        );
        console.log(`
→ 改写解决的是最致命的一类失败：用户问"那退款呢" —— 三个字，
  不结合上文根本检索不出东西。改写会把它还原成完整问句，
  再派生几个同义说法（"退款"也可能写作"退货退费"）。
  注意原问题始终保留在候选里 —— 改写有可能把关键术语改丢。`);
    } else {
        console.log(`(跳过，加 --rewrite 可以看真实 LLM 改写效果)`);
        console.log(`  查询：${question}`);
    }

    // ---- 三路检索 ----
    step("第 2 步：多路召回");
    console.log(`同一个问题，用三种完全不同的方式去找。为什么不止一路？
  BM25（关键词）  擅长：精确术语、数字、专有名词   不擅长：同义改写
  向量（语义）    擅长：换个说法问同一件事         不擅长：精确匹配数字编号
  子串（LIKE）    擅长：双字短词                   不擅长：一切相关性判断
三路各有盲区，互相补位。\n`);

    const ftsLists = queries.map((q) =>
        chunksRepo.search({ userId: USER, query: q, limit: 10 })
    );
    console.log(`  ── A 路：BM25 全文检索 ──`);
    ftsLists.forEach((hits, i) => {
        console.log(`  查询 ${i + 1}「${queries[i]}」→ ${hits.length} 条`);
        showHits(hits.slice(0, 4));
    });
    console.log(`
  注：BM25 原始分是负数（越小越相关），这里已经翻成正向分便于融合。`);

    const vectorLists = await vectorSearchMulti({
        userId: USER,
        queries,
        limit: 10,
    });
    console.log(`\n  ── B 路：向量语义检索 ──`);
    if (vectorLists.every((l) => l.length === 0)) {
        console.log(`    (未启用或无结果 —— 没配 embedding 时这路为空，检索自动降级)`);
    } else {
        vectorLists.forEach((hits, i) => {
            console.log(`  查询 ${i + 1}「${queries[i]}」→ ${hits.length} 条`);
            showHits(hits.slice(0, 4));
        });
        console.log(`
  注：分数是余弦相似度 [0,1]。这里不用固定阈值过滤 ——
  踩过的坑：写死 score>0.3，换个模型后结果全被过滤光，而且不报错。
  改成了"相对地板"：只保留和 Top1 在同一水平线上的（Top1 的 50% 以上）。`);
    }

    const ftsTotal = ftsLists.reduce((s, l) => s + l.length, 0);
    let subLists: SearchHit[][] = [];
    console.log(`\n  ── C 路：子串兜底 ──`);
    if (ftsTotal < 3) {
        subLists = queries.map((q) =>
            chunksRepo.searchSubstring({ userId: USER, query: q, limit: 10 })
        );
        console.log(`  触发（BM25 只召回 ${ftsTotal} 条 < 3）`);
        subLists.forEach((hits, i) => {
            console.log(`  查询 ${i + 1}「${queries[i]}」→ ${hits.length} 条`);
            showHits(hits.slice(0, 4));
        });
    } else {
        console.log(`  未触发（BM25 已召回 ${ftsTotal} 条，够用了）`);
    }

    // ---- 融合 ----
    step("第 3 步：RRF 融合");
    console.log(`现在有多个排名列表，怎么合并成一个？

  ❌ 加权分数相加：BM25 分无界、余弦在 [0,1]，量纲完全不同。
     要调一堆超参，而且换个 embedding 模型就得全部重调。
  ✅ RRF（倒数排名融合）：**只看排名，不看分值**。
     排第 r 名的贡献 weight / (60 + r) 分，多路累加。
     天然免归一化，是工业界混合检索的默认做法。

  那个 60 是原论文的推荐值：让第 1 名明显优于长尾，
  但又不至于悬殊到一路通吃。\n`);

    const fused = rrfFuse([
        ...ftsLists.map((hits) => ({ hits, weight: WEIGHT_FTS })),
        ...vectorLists.map((hits) => ({ hits, weight: WEIGHT_VECTOR })),
        ...subLists.map((hits) => ({ hits, weight: WEIGHT_SUBSTRING })),
    ]);

    const ranked = Array.from(fused.values()).sort((a, b) => b.score - a.score);
    console.log(`  融合后 ${ranked.length} 个候选（权重 BM25=${WEIGHT_FTS} 向量=${WEIGHT_VECTOR} 子串=${WEIGHT_SUBSTRING}）：\n`);
    ranked.slice(0, 8).forEach((r, i) => {
        console.log(
            `    ${i + 1}. [RRF ${r.score.toFixed(4)}] 被 ${r.matchedBy} 路命中 │ #${r.hit.id} ${r.hit.headingPath || ""}`
        );
    });
    console.log(`
→ 注意 matchedBy 这一列。被多路同时命中的块会自然浮到前面 ——
  这正是混合检索的全部价值所在：三种不同原理都说它相关，可信度就高。`);

    // ---- 最终结果 ----
    step("第 4 步：父块归并 + 单文件配额 + 截断");
    console.log(`最后三道处理：

  1. 父块归并：子块有 ${CHILD_OVERLAP} 字重叠，答案常跨两三个相邻子块。
     不合并的话 Top5 里可能有 3 条内容高度重复 —— 既浪费上下文，
     又会让模型以为"这件事被反复强调"。
  2. 单文件配额（最多 3 条）：防止一份长文档霸占全部结果。
     用户传了 5 份文件，结果全来自同一份，另外 4 份的答案就被埋了。
  3. 截断到 Top-K。\n`);

    const result = await searchKnowledge({
        userId: USER,
        question,
        rewrite: useRewrite,
        limit: 5,
    });

    console.log(`  最终 ${result.hits.length} 条结果：\n`);
    result.hits.forEach((h, i) => {
        console.log(
            `    ${i + 1}. [${h.score.toFixed(4)}] ${h.matchedBy} 路命中 │ 归并了 ${h.mergedChunks} 个子块`
        );
        console.log(`       ${h.fileName} › ${h.headingPath || "(无标题)"}`);
        console.log(`       ${preview(h.content, 50)}`);
    });

    step("第 5 步：喂给模型的最终文本");
    console.log(`带来源标注是刻意的：模型据此能说"根据《员工手册》第二章"，
用户也就能自己去核对，大幅降低幻觉的危害。\n`);
    console.log(
        formatHitsForPrompt(result.hits)
            .split("\n")
            .map((l) => `  │ ${l}`)
            .join("\n")
    );

    console.log(`
💡 动手试试：
   npx tsx scripts/rag-lab.ts search "退款"           → 看子串兜底被触发
   npx tsx scripts/rag-lab.ts search "迟到会怎么样"    → 看换说法后哪一路救了场
   npx tsx scripts/rag-lab.ts search "量子力学"        → 看完全无关的问题会怎样
   npx tsx scripts/rag-lab.ts search "那退款呢" --rewrite  → 看指代消解`);
}

// ========== 命令：clean ==========

function cmdClean() {
    const info = db.prepare(`DELETE FROM chunks WHERE user_id = ?`).run(USER);
    console.log(`\n✅ 已清理 ${info.changes} 个实验块（向量会被 CASCADE 一起带走）`);
}

// ========== 入口 ==========

async function main() {
    const [cmd, ...rest] = process.argv.slice(2);
    const useRewrite = rest.includes("--rewrite");
    const arg = rest.filter((a) => !a.startsWith("--")).join(" ");

    switch (cmd) {
        case "chunk":
            cmdChunk();
            break;
        case "query":
            cmdQuery(arg || "公司的退款规则是什么");
            break;
        case "seed":
            await cmdSeed();
            break;
        case "search":
            await cmdSearch(arg || "退款规则是什么", useRewrite);
            break;
        case "clean":
            cmdClean();
            break;
        default:
            console.log(`
RAG 实验台

  npx tsx scripts/rag-lab.ts chunk              观察切块的三个阶段
  npx tsx scripts/rag-lab.ts query "<问题>"      观察查询词构造
  npx tsx scripts/rag-lab.ts seed               灌入示例文档
  npx tsx scripts/rag-lab.ts search "<问题>"     观察检索全过程
  npx tsx scripts/rag-lab.ts search "<问题>" --rewrite   含 LLM 改写
  npx tsx scripts/rag-lab.ts clean              清理实验数据

建议顺序：chunk → query → seed → search
`);
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
