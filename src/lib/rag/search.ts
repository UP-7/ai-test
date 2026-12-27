/**
 * 统一检索入口（RAG 阶段 3 + 4）
 *
 * 完整链路：
 *
 *   问题 ─▶ 查询改写（指代消解 + 同义派生）
 *            │
 *            ├─▶ BM25 检索  × N 个查询   （稀疏：精确命中术语、数字、专名）
 *            └─▶ 向量检索   × N 个查询   （稠密：扛同义改写）
 *            │
 *            ▼
 *          RRF 融合（倒数排名）
 *            │
 *            ▼
 *          父块归并 → 单文件配额 → Top-K
 *
 * 为什么用 RRF 而不是加权分数相加：
 * BM25 的分是无界的（取决于词频和文档长度），余弦相似度在 [0,1]，
 * 两者量纲完全不同，直接加权必须调一堆超参，而且换个模型就得重调。
 * RRF 只看**排名**不看分值，天然免归一化，是工业界混合检索的默认选择。
 *
 * 降级路径（都必须可用）：
 *   - 没配 embedding      → 纯 BM25
 *   - FTS5 不可用         → 纯向量
 *   - 改写失败/超时       → 用原问题
 *   - 全都不可用          → 返回空结果，由调用方告诉模型"知识库里没找到"
 */
import { chunksRepo, type SearchHit } from "./repo";
import { vectorSearchMulti } from "./vector";
import { rewriteQuery, type HistoryTurn } from "./rewrite";
import { rerankScores } from "./rerank";
import { isFtsAvailable } from "@/lib/db";

// ========== 参数 ==========

/**
 * RRF 的平滑常数。
 * 原论文推荐 60：它让第 1 名和第 10 名的差距不至于悬殊到一路通吃，
 * 又保证前几名明显优于长尾。
 *
 * ⚠️ RRF 分数不能当作「相关性置信度」用。这是实测过的结论：
 *
 * 用 rag-eval 的 dev 集量过一次 Top1 融合分的分布 ——
 *   应有答案的：0.0098 … 0.0542（最低 0.0098）
 *   应该拒答的：0.0098 … 0.0306（最高 0.0306）
 * 两段完全重叠。任何能拦住噪声的阈值都会同时误杀真实命中。
 *
 * 原因是设计使然：RRF **只看排名不看分值**，这正是它免归一化的来源，
 * 也意味着它丢掉了"到底有多相关"这个维度。一个块只要在某一路里排第一，
 * 不管它和问题其实有多无关，拿到的分都一样。
 *
 * 所以「知识库里没有答案」这件事，RRF 这一层判断不了，
 * 必须靠下游能给出绝对相关性分的环节（rerank）来兜。
 */
const RRF_K = 60;

/** 单路检索各取多少候选（要大于最终 limit，给融合留出重排空间） */
const PER_QUERY_LIMIT = 10;

// ========== 可消融配置 ==========

/**
 * 检索链路的可调参数。
 *
 * 为什么要把这些从模块常量提升成参数：
 *
 * 做消融实验时必须能**一次只关掉一个组件**，否则测不出单个组件的净贡献。
 * 之前踩过的坑：用 EMBEDDING_DISABLED 环境变量关向量，结果 FTS 召回数不变、
 * 子串兜底的触发条件跟着不变，于是"关掉向量"实际测的是「BM25 + 子串」，
 * 而不是干净的「BM25 only」。报出来的数字标签是错的。
 *
 * 用环境变量还有个硬伤：同一个进程里切不了。A/B Runner 要在一轮里跑完
 * 七八个配置，env 改完得重置各处模块缓存，极易漏。显式传参没这个问题。
 *
 * 生产调用方完全不用感知这个结构 —— 不传就是全开。
 */
export interface RetrievalConfig {
    /** BM25 全文检索（FTS5） */
    fts: boolean;
    /** 向量语义检索 */
    vector: boolean;
    /** 子串 LIKE 兜底（仅在 FTS 召回不足时触发） */
    substring: boolean;
    /** 查询改写（指代消解 + 同义派生） */
    rewrite: boolean;
    /** 父块归并（small-to-big 的后半段） */
    parentMerge: boolean;
    /** 单文件配额，0 表示不限制 */
    perFileQuota: number;
    /** 各路 RRF 权重 */
    weights: { fts: number; vector: number; substring: number };
    /** FTS 总命中低于此值时启用子串兜底 */
    substringThreshold: number;
    /** RRF 平滑常数，越小越偏向「某一路的第一名」 */
    rrfK: number;
    /**
     * 父块归并时，同一父块里每多命中一个子块加多少分。
     * 默认 0 —— 原因见 DEFAULT_RETRIEVAL_CONFIG 上的说明。
     */
    mergeBonus: number;

    // ---- 重排 ----

    /** 是否启用 cross-encoder 重排 */
    rerank: boolean;
    /**
     * 送多少个候选给 reranker。
     *
     * 这个数**必须明显大于 limit**，否则重排没意义：
     * 只重排最终要的那 5 条，等于在已经选定的答案里换顺序，
     * 真正被 RRF 漏到第 8 名的正确答案根本没机会翻身。
     * 「扩大召回 + 精确重排」是一对，少一个都不成立。
     */
    rerankCandidates: number;
    /**
     * 绝对分数地板。低于此分的候选直接丢弃 —— 这是解决拒答的关键。
     * 0 表示不过滤。
     */
    rerankMinScore: number;
    /**
     * 拿什么文本去重排。
     *   parent —— 实际会喂给模型的父块，评分最贴合最终效果，但长文本会稀释相关性
     *   child  —— 子块，语义集中、信噪比高，但和最终喂给模型的内容不完全一致
     * 哪个好不靠猜，用 `rag-ab --suite rerank` 测。
     */
    rerankOn: "parent" | "child";
    /**
     * 低置信度标记线。Top1 重排分低于此值时，结果照常返回，但打上
     * `lowConfidence` 标记交给生成层。
     *
     * **它和 rerankMinScore 是两种东西，别混为一谈**：
     *   rerankMinScore 删数据 —— 定错了就丢答案，所以必须精确；
     *   这一项只加一句提示 —— 定松了几乎没代价，所以不必精确。
     * 正因如此，这个值刻意取得偏宽松，宁可多标也不漏标。
     */
    lowConfidenceBelow: number;
}

/**
 * 默认配置 = 当前生产行为。
 *
 * 权重里向量略高（1.2）：它更能抗用户的口语化表述。
 * 子串权重最低（0.6）：它只是字面包含，没有任何相关性度量。
 *
 * ========== mergeBonus 为什么是 0 ==========
 *
 * 这一项原本是 0.3，含义是「一个父块里多个子块都被搜到，说明这块区域
 * 整体相关，应该加分」。听起来很合理，实际是**负优化**，被 A/B 跑出来了：
 *
 *     bonus    hit@1(dev)   hit@1(test)
 *     0.3        76.2%        75.0%     ← 原默认值
 *     0.1        76.2%        77.3%
 *     0          85.7%        81.8%     ← 现默认值
 *
 * dev +9.5pt、test +6.8pt（≈3 条 case，超过 2.3pt 的噪声带），两边都复现。
 *
 * 错在哪：**它奖励的是长度，不是相关性**。长小节天然被切成更多子块，
 * 也就天然更容易「多个子块都被召回」，于是白拿 bonus。典型的 length bias。
 *
 * 实际翻车的 case（test 集，4 条，全是同一个模式）：
 *   问"数据分级一共分几级" → 正确答案「2.1 数据分级」单块命中 0.0361，
 *   输给了「2.2 数据传输与存储」—— 它有两个子块被召回，靠 bonus 拿到 0.0458。
 *   问"生病请假期间工资怎么发" → 「2.2 病假与医疗期」输给「2.3 事假、婚假与产假」，
 *   同样是因为后者更长、被切得更碎。
 *
 * 注意归并本身没问题，有问题的只是这个加分项：
 *   bonus=0 的 hit@3 是 100%（dev），而完全关掉归并只有 95.2%。
 *   去重和 small-to-big 该留，聚集加分该删。
 *
 * ========== 重排的三个参数怎么定的 ==========
 *
 * 同样是 rag-ab 跑出来的，不是拍脑袋。
 *
 * rerankOn = "parent"（test 集，vs 基线无重排）：
 *     child    hit@1 86.4%  NDCG 0.643
 *     parent   hit@1 88.6%  NDCG 0.666   ← 选它
 *   父块赢是因为**评分对象和最终喂给模型的文本一致**。拿子块评分、却把
 *   父块交给模型，等于在给另一样东西打分。
 *
 * rerankCandidates = 20：
 *   候选 10 / 20 / 30 的 hit@1 都是 88.6%，但 hit@3 分别是
 *   97.7% / 100% / 100%。20 是达到饱和的最小值，再大只是白费调用。
 *
 * rerankMinScore = 0.01（dev 集扫描）：
 *     地板     hit@1    拒答
 *     0        90.5%     0.0%    ← 不过滤，等于白接了 reranker
 *     0.005    90.5%    75.0%
 *     0.01     90.5%    75.0%    ← 选它，取区间上沿留余量
 *     0.05     85.7%    75.0%    ← 开始误杀真实命中
 *     0.3      71.4%   100.0%    ← 拒答满分，但砍掉近两成正确答案
 *   0.005~0.01 是一段平台：拒答从 0 跳到 75%，命中率一分没掉。
 *   0.3 那行很有教育意义 —— 拒答刷到 100% 是可以做到的，代价是
 *   把五分之一的正确答案一起扔了。单看一个指标永远会得出错误结论。
 *
 * ========== 为什么地板停在 0.01，不再往上调 ==========
 *
 * `scripts/eval/score-dist.ts` 把 65 条应回答和 12 条应拒答的 Top1 分数
 * 全量拉出来比过一次，结论是**两组分布重叠，单阈值无解**：
 *
 *     应回答最低分  0.0340（"领导口头同意我请假了还用在系统里提吗"）
 *     应拒答最高分  0.1045（"如何申请调岗到另一个部门"）
 *
 * 也就是说，有一条该拒答的 case，分数比三条该回答的还高。想靠抬地板
 * 挡住它，就必须连那三条一起砍掉 —— 这不是调参能解决的问题。
 *
 * 全量地板扫描（误杀 = 应回答却被清空，挡住 = 应拒答且被清空）：
 *     0.010   误杀 0/65   挡住  9/12   ← 现默认值
 *     0.020   误杀 0/65   挡住  9/12     与 0.01 完全等价
 *     0.030   误杀 0/65   挡住 10/12     看着免费，但见下
 *     0.035   误杀 1/65   挡住 11/12     越过此点开始付代价
 *     0.120   误杀 3/65   挡住 12/12     代价不可接受
 *
 * 0.03 看起来是免费的 Pareto 最优点，**但没有采用**，三个理由：
 *   1. dev 上 0.01/0.02/0.03 的 hit@1 和拒答率一字不差（90.5% / 75.0%），
 *      收益只在 test 上可见 —— 拿 test 调参，test 就退化成第二个 dev。
 *   2. 安全余量只有 0.004（应回答最低 0.0340 vs 应拒答次高 0.0341，
 *      差 0.0001）。这不是边界，是 65 条样本上的巧合。
 *   3. 就算改了也只能到 10/12，顽固的那两条原理上挡不住。
 *
 * 结论：检索层的拒答能力到此为止。"调岗"这类 case 语义上真的沾边
 * （语料里确实写了绩效不合格可能调岗），只是不构成"怎么申请"的答案 ——
 * 这个判断**必须读完整段文字才能做出**，而检索层只有一个分数。
 * 所以剩下的交给 lowConfidenceBelow，让有这个能力的那一层去做。
 *
 * ========== lowConfidenceBelow = 0.15 ==========
 *
 * 承接上面：低分不再意味着"删掉"，而是"提醒生成层小心"。
 * 代价结构完全不对称，这决定了阈值该往哪边偏：
 *   误标一条有答案的 → prompt 多一句话，模型看到答案照样答，几乎零成本
 *   漏标一条该拒答的 → 模型拿着不相关的片段硬凑，直接产生幻觉
 * 所以宁可多标。
 *
 * 取 0.15 的依据（同一份全量分布）：
 *   覆盖 12/12 的应拒答 case（最高才 0.1045），一条不漏；
 *   误标 4/65 的应回答 case（6%），警告不至于泛滥成"狼来了"。
 * 这个数不需要精确 —— 真要较真，0.1201 和 0.1575 两条贴着它，
 * 但标错它们的后果只是多一句提示，所以不值得为小数点后第三位纠结。
 *
 * ⚠️ **这个机制目前没有被证明有效，别把它当成既成战绩。**
 *
 * `scripts/rag-e2e.ts` 拿真实回答做过 A/B（警告开 / 关，其余完全一致）：
 *     关闭警告   n=11   如实拒答 100.0%
 *     开启警告   n=11   如实拒答 100.0%   → 增量 +0.0pt
 * 也就是说，deepseek-chat 在**没有**这条警告时就已经全部如实拒答了。
 * 甚至把 rerankMinScore 地板一起关掉、把低分片段全塞进上下文，结论不变。
 *
 * 为什么还留着它：
 *   1. n=11 只够证明"当前模型 + 当前语料下看不出增量"，不足以证明无用；
 *      换成更弱的模型、或"看着很相关但答非所问"的刁钻 case，结论可能翻转。
 *   2. 代价接近于零 —— prompt 里多一句话，实测过度拒答 0/4。
 * 但在拿到正面证据之前，**不要在任何地方把它算作防幻觉的功劳**。
 *
 * 顺带一个被这组实验改写的认知：rerankMinScore 地板的价值**不在拒答**
 * （生成层自己就兜住了），而在于省 token、省延迟，以及不把防线
 * 全部押在生成模型的素质上。这才是它该被保留的理由。
 */
export const DEFAULT_RETRIEVAL_CONFIG: RetrievalConfig = {
    fts: true,
    vector: true,
    substring: true,
    rewrite: true,
    parentMerge: true,
    perFileQuota: 3,
    weights: { fts: 1.0, vector: 1.2, substring: 0.6 },
    substringThreshold: 3,
    rrfK: RRF_K,
    mergeBonus: 0,
    rerank: true,
    rerankCandidates: 20,
    rerankMinScore: 0.01,
    rerankOn: "parent",
    lowConfidenceBelow: 0.15,
};

function resolveConfig(partial?: Partial<RetrievalConfig>): RetrievalConfig {
    if (!partial) return DEFAULT_RETRIEVAL_CONFIG;
    return {
        ...DEFAULT_RETRIEVAL_CONFIG,
        ...partial,
        // weights 是嵌套对象，浅合并会整个覆盖掉没写的那几项
        weights: { ...DEFAULT_RETRIEVAL_CONFIG.weights, ...partial.weights },
    };
}

// ========== 类型 ==========

export interface FusedHit {
    id: number;
    fileId: string;
    fileName: string;
    chunkIndex: number;
    headingPath: string | null;
    content: string;
    parentContent: string | null;
    /** RRF 融合分 */
    score: number;
    /** 被几路检索命中（1 = 只有一路找到，可信度偏低） */
    matchedBy: number;
    /** 归并进来的相邻子块数量（父块归并后 > 1） */
    mergedChunks: number;
}

export interface KnowledgeSearchParams {
    userId: string;
    question: string;
    sessionId?: string | null;
    /** 限定在某些文件内检索 */
    fileIds?: string[];
    limit?: number;
    /** 最近几轮对话，用于指代消解 */
    history?: HistoryTurn[];
    /** 关掉改写（测试或已知查询已完整时用）。等价于 config.rewrite，保留向后兼容 */
    rewrite?: boolean;
    /** 消融 / 调参用。不传即生产默认行为 */
    config?: Partial<RetrievalConfig>;
}

export interface KnowledgeSearchResult {
    hits: FusedHit[];
    /** 实际用于检索的查询（便于调试和给模型展示） */
    queries: string[];
    rewritten: boolean;
    usedFts: boolean;
    usedVector: boolean;
    /** 是否真的跑了重排（没配 provider 或调用失败时为 false） */
    reranked: boolean;
    /**
     * Top1 的重排分，0~1。没跑重排时为 null —— 注意**不要退化成 0**，
     * 那会让"没测量"和"测出来很低"两件事变得无法区分。
     */
    confidence: number | null;
    /**
     * Top1 分数低于 lowConfidenceBelow。含义是「检索到了东西，但很可能
     * 答非所问」，供生成层决定要不要如实说"文档里没有"。
     * 没跑重排时恒为 false：没有依据就不要制造依据。
     */
    lowConfidence: boolean;
}

// ========== RRF ==========

/**
 * Reciprocal Rank Fusion。
 *
 * 每个结果列表里，排名第 r 的文档贡献 weight / (K + r) 分，多路累加。
 * 被多路同时命中的文档会自然浮到前面 —— 这正是混合检索的价值所在。
 */
export function rrfFuse(
    lists: Array<{ hits: SearchHit[]; weight: number }>,
    k: number = RRF_K
): Map<number, { hit: SearchHit; score: number; matchedBy: number }> {
    const acc = new Map<
        number,
        { hit: SearchHit; score: number; matchedBy: number }
    >();

    for (const { hits, weight } of lists) {
        for (let i = 0; i < hits.length; i++) {
            const hit = hits[i];
            const contribution = weight / (k + i + 1);

            const existing = acc.get(hit.id);
            if (existing) {
                existing.score += contribution;
                existing.matchedBy += 1;
            } else {
                acc.set(hit.id, { hit, score: contribution, matchedBy: 1 });
            }
        }
    }

    return acc;
}

// ========== 父块归并 ==========

/**
 * 把命中同一父块的多个子块合并成一条。
 *
 * 子块重叠 80 字，一个问题的答案经常跨两三个相邻子块，
 * 不合并的话 Top-5 里可能有 3 条内容高度重复 —— 既浪费上下文窗口，
 * 又会让模型以为"这件事被反复强调"。
 *
 * 合并后用父块正文作为输出内容，这就是 small-to-big：小块负责被搜到，
 * 大块负责被读懂。
 */
function mergeByParent(
    entries: Array<{ hit: SearchHit; score: number; matchedBy: number }>,
    enabled = true,
    bonus = 0
): FusedHit[] {
    // 消融用的直通模式：每个子块单独成条，不做任何合并。
    // 对照组的意义在于量化「归并到底值多少」——它既可能提升（去重、补全上下文），
    // 也可能伤害（把一个强相关子块的分摊进一堆弱相关邻居里）。
    if (!enabled) {
        return entries.map(({ hit, score, matchedBy }) => ({
            id: hit.id,
            fileId: hit.fileId,
            fileName: hit.fileName,
            chunkIndex: hit.chunkIndex,
            headingPath: hit.headingPath,
            content: hit.content,
            parentContent: hit.parentContent,
            score,
            matchedBy,
            mergedChunks: 1,
        }));
    }

    const groups = new Map<string, FusedHit>();

    for (const { hit, score, matchedBy } of entries) {
        // 父块没有单独的 id，用「文件 + 父块正文」做分组键。
        // 父块为空说明子块本身就是整个父块，退化为按 chunk id 分组。
        const parentKey = hit.parentContent
            ? `${hit.fileId}::${hit.parentContent.length}::${hit.parentContent.slice(0, 64)}`
            : `${hit.fileId}::chunk::${hit.id}`;

        const existing = groups.get(parentKey);
        if (!existing) {
            groups.set(parentKey, {
                id: hit.id,
                fileId: hit.fileId,
                fileName: hit.fileName,
                chunkIndex: hit.chunkIndex,
                headingPath: hit.headingPath,
                content: hit.content,
                parentContent: hit.parentContent,
                score,
                matchedBy,
                mergedChunks: 1,
            });
            continue;
        }

        // 同组内取最高分。bonus 是「一个父块里多个子块都被搜到，说明这块
        // 区域整体相关」的加分，但它是否真的成立由 rag-ab 的 merge suite 说了算
        existing.score = Math.max(existing.score, score) + score * bonus;
        existing.matchedBy = Math.max(existing.matchedBy, matchedBy);
        existing.mergedChunks += 1;
        // 保留 chunkIndex 更小的那条，输出顺序更接近原文
        if (hit.chunkIndex < existing.chunkIndex) {
            existing.chunkIndex = hit.chunkIndex;
            existing.content = hit.content;
        }
    }

    return Array.from(groups.values());
}

/** 单文件配额：保证结果来自多个文档，而不是一份文档的连续五段 */
function applyPerFileQuota(hits: FusedHit[], maxPerFile: number): FusedHit[] {
    const count = new Map<string, number>();
    const out: FusedHit[] = [];

    for (const h of hits) {
        const n = count.get(h.fileId) ?? 0;
        if (n >= maxPerFile) continue;
        count.set(h.fileId, n + 1);
        out.push(h);
    }

    return out;
}

// ========== 对外入口 ==========

/**
 * 检索知识库。
 *
 * 绝不抛异常：任何一路挂了都走降级，最差返回空 hits。
 */
export async function searchKnowledge(
    params: KnowledgeSearchParams
): Promise<KnowledgeSearchResult> {
    const { userId, question, sessionId, fileIds, limit = 5, history = [] } = params;

    // params.rewrite 是老接口，config.rewrite 是新接口。
    // 两个都没传才用默认值 true，显式传的 false 不能被覆盖掉。
    const cfg = resolveConfig({
        ...params.config,
        rewrite: params.config?.rewrite ?? params.rewrite ?? DEFAULT_RETRIEVAL_CONFIG.rewrite,
    });

    const q = question.trim();
    if (!q) {
        return {
            hits: [],
            queries: [],
            rewritten: false,
            usedFts: false,
            usedVector: false,
            reranked: false,
            confidence: null,
            lowConfidence: false,
        };
    }

    // ① 查询改写
    const rw = cfg.rewrite
        ? await rewriteQuery(q, history)
        : { queries: [q], rewritten: false };
    const queries = rw.queries.length > 0 ? rw.queries : [q];

    // ② 两路检索并行。
    //    BM25 是同步的（better-sqlite3 没有异步 API），包一层 Promise 只是
    //    为了和向量检索一起 await；它实际会阻塞事件循环几毫秒，可以接受。
    const ftsPromise = Promise.resolve().then(() => {
        if (!cfg.fts || !isFtsAvailable()) return [] as SearchHit[][];
        return queries.map((query) =>
            chunksRepo.search({ userId, query, sessionId, fileIds, limit: PER_QUERY_LIMIT })
        );
    });

    const vectorPromise = !cfg.vector
        ? Promise.resolve(queries.map(() => [] as SearchHit[]))
        : vectorSearchMulti({
              userId,
              queries,
              sessionId,
              fileIds,
              limit: PER_QUERY_LIMIT,
          }).catch((err) => {
              console.error("[rag/search] 向量检索失败，降级为纯 BM25:", err);
              return queries.map(() => [] as SearchHit[]);
          });

    const [ftsLists, vectorLists] = await Promise.all([ftsPromise, vectorPromise]);

    const usedFts = ftsLists.some((l) => l.length > 0);
    const usedVector = vectorLists.some((l) => l.length > 0);

    // ③ 子串兜底：FTS 召回太少时补一路 LIKE。
    //    典型触发场景是用户只打了两个字（"退款""迟到"）—— trigram 索引
    //    要求查询至少 3 字符，这类查询在 FTS 里是零命中。
    //    因为要全表扫描，所以只在确实不够用的时候才跑。
    //
    //    ⚠️ 消融时注意：关掉 FTS 会让 ftsHitCount 恒为 0，这一路就被动全开了。
    //    想测「纯向量」必须同时把 substring 也关掉，否则测的是「向量 + 子串」。
    const ftsHitCount = ftsLists.reduce((n, l) => n + l.length, 0);
    let substringLists: SearchHit[][] = [];

    if (cfg.substring && ftsHitCount < cfg.substringThreshold) {
        substringLists = queries.map((query) =>
            chunksRepo.searchSubstring({
                userId,
                query,
                sessionId,
                fileIds,
                limit: PER_QUERY_LIMIT,
            })
        );
    }

    // ④ RRF 融合：各路 × N 个查询
    const fused = rrfFuse(
        [
            ...ftsLists.map((hits) => ({ hits, weight: cfg.weights.fts })),
            ...vectorLists.map((hits) => ({ hits, weight: cfg.weights.vector })),
            ...substringLists.map((hits) => ({ hits, weight: cfg.weights.substring })),
        ],
        cfg.rrfK
    );

    // ⑤ 父块归并 → 按 RRF 分排序
    const merged = mergeByParent(Array.from(fused.values()), cfg.parentMerge, cfg.mergeBonus);
    merged.sort((a, b) => b.score - a.score);

    // ⑥ 重排（cross-encoder）
    //
    //    放在归并之后是刻意的：归并已经去过重，送去评分的候选不会有
    //    内容高度重复的几条，省调用也省 token。
    //
    //    注意这里用**原始问题**而不是改写后的查询去重排。改写是为了扩大
    //    召回（多几个同义说法好让 BM25/向量多捞一点），而重排要回答的是
    //    「这段内容能不能回答用户真正问的那个问题」—— 拿派生出来的查询去问，
    //    等于用自己的猜测替换了用户的原话。
    let reranked = false;
    let candidates = merged;

    if (cfg.rerank && merged.length > 0) {
        const pool = merged.slice(0, cfg.rerankCandidates);
        const scores = await rerankScores(
            q,
            pool.map((h) => ({
                // 带上标题路径：孤立一段"超过 30 天一律不予受理"脱离章节标题
                // 是看不懂的，reranker 和人一样需要这个上下文
                text:
                    (h.headingPath ? `${h.headingPath}\n` : "") +
                    (cfg.rerankOn === "parent" && h.parentContent
                        ? h.parentContent
                        : h.content),
            }))
        ).catch((err) => {
            console.error("[rag/search] 重排失败，保持 RRF 排序:", err);
            return null;
        });

        if (scores) {
            // 用重排分覆盖 RRF 分。两者量纲完全不同（RRF ~0.05 量级，
            // rerank 是 0~1 的概率），混在一起比较没有意义，直接替换。
            const scored = pool.map((h, i) => ({ ...h, score: scores[i] }));
            scored.sort((a, b) => b.score - a.score);

            // 绝对地板：这是 RRF 做不到、而 cross-encoder 能做到的事 ——
            // 它的分是"这段内容到底有多相关"，不是"它在某一路里排第几"。
            candidates =
                cfg.rerankMinScore > 0
                    ? scored.filter((h) => h.score >= cfg.rerankMinScore)
                    : scored;
            reranked = true;
        }
    }

    // ⑦ 单文件配额 → 截断
    const quoted =
        cfg.perFileQuota > 0 ? applyPerFileQuota(candidates, cfg.perFileQuota) : candidates;
    const hits = quoted.slice(0, limit);

    // ⑧ 置信度。只在真的跑了重排时才有意义 —— RRF 分是"在各路里排第几"的
    //    加权倒数，和"有多相关"没有关系，拿它当置信度是彻头彻尾的误用。
    const confidence = reranked && hits.length > 0 ? hits[0].score : null;
    const lowConfidence = confidence !== null && confidence < cfg.lowConfidenceBelow;

    return {
        hits,
        queries,
        rewritten: rw.rewritten,
        usedFts: usedFts || substringLists.some((l) => l.length > 0),
        usedVector,
        reranked,
        confidence,
        lowConfidence,
    };
}

/**
 * 把检索结果渲染成给模型看的文本。
 *
 * 带上来源标注（文件名 + 标题路径）是刻意的：模型据此能在回答里说
 * "根据《员工手册》第二章"，用户也就能自己去核对，大幅降低幻觉的危害。
 */
export function formatHitsForPrompt(hits: FusedHit[]): string {
    if (hits.length === 0) return "（知识库中没有找到相关内容）";

    return hits
        .map((h, i) => {
            const where = h.headingPath
                ? `${h.fileName} › ${h.headingPath}`
                : h.fileName;
            const body = h.parentContent && h.parentContent.length > 0
                ? h.parentContent
                : h.content;
            return `[${i + 1}] 来源：${where}\n${body}`;
        })
        .join("\n\n---\n\n");
}
