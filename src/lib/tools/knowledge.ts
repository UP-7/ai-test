import { tool } from "ai";
import { z } from "zod";
import { searchKnowledge, formatHitsForPrompt } from "@/lib/rag/search";
import { chunksRepo } from "@/lib/rag/repo";
import type { HistoryTurn } from "@/lib/rag/rewrite";

/**
 * 知识库检索工具（RAG 阶段 4）
 *
 * 和 readAttachment 的分工 —— 这是整套附件策略的最后一块拼图：
 *
 *   readAttachment   按 id 整篇读取，适合"这份文件讲了什么""帮我总结"
 *                    这类需要通读全文的任务。代价是一次最多 8000 字符。
 *   searchKnowledge  按语义检索片段，适合"退款规则是什么""住宿费标准多少"
 *                    这类在长文档里找特定事实的任务。
 *
 * 为什么 searchKnowledge 更重要：当用户传了 5 份 PDF、总计 20 万字时，
 * readAttachment 已经无能为力（装不进上下文窗口），而检索只取回最相关的
 * 几千字 —— 这正是 RAG 存在的理由。
 *
 * 安全边界和 readAttachment 一致：userId 由后端注入，模型只能传查询词，
 * 碰不到文件路径，也无法越权访问其他用户的知识库。
 */

export interface KnowledgeToolContext {
    userId: string;
    /** 限定检索范围在当前会话（含未绑定会话的新上传） */
    sessionId: string | null;
    /** 最近几轮对话，供查询改写做指代消解 */
    history: HistoryTurn[];
}

/** 一次检索最多返回几个片段 */
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 8;

/**
 * 低置信度警告文案。
 *
 * 为什么是「提醒」而不是在检索层直接删结果：评测数据显示，「该拒答」和
 * 「该回答」两组的相关性分数是**重叠**的 —— 有一条该拒答的问题
 * （"如何申请调岗"，0.1045）得分比三条该回答的还高，因为语料里确实提到过
 * 调岗，只是没说怎么申请。光看一个分数永远分不出这两种情况，读完整段文字才行。
 * 所以检索层只负责把疑点标出来，判断交给能读文字的这一层。
 *
 * 这段文案被 `scripts/rag-e2e.ts` 直接引用，**不要内联回去** ——
 * 评测必须和生产用的是同一个字符串，否则测的是另一个系统。
 */
export const CONFIDENCE_WARNING =
    "以下片段与问题的相关性较低，很可能只是碰巧提到了相同的词。" +
    "请先确认它们是否真的回答了用户的问题：" +
    "如果只是沾边而没有正面回答，请明确告诉用户文档中没有这部分信息，" +
    "不要用相近的条款去推测或凑答案。";

/** 检索无结果时给模型的提示，同样被端到端评测引用 */
export const NO_RESULT_MESSAGE =
    "知识库中没有找到相关内容，请换个说法或告知用户文档中可能没有这部分信息";

/**
 * 把检索结果组装成给模型的工具返回值。
 *
 * 从 tool 的 execute 里抽出来，是为了让端到端评测能复用**完全一样**的
 * 组装逻辑。如果评测自己再拼一遍，两边迟早会漂移，到时候评测结论
 * 就和线上行为对不上了。
 */
export function buildSearchPayload(
    result: Pick<
        Awaited<ReturnType<typeof searchKnowledge>>,
        "hits" | "queries" | "usedVector" | "lowConfidence"
    >,
    opts: { knowledgeEmpty: boolean }
): Record<string, unknown> {
    if (result.hits.length === 0) {
        return {
            found: 0,
            message: opts.knowledgeEmpty
                ? "知识库为空，用户还没有上传文档"
                : NO_RESULT_MESSAGE,
            searchedQueries: result.queries,
        };
    }

    return {
        found: result.hits.length,
        // 文本形式直接给模型读，比嵌套 JSON 更不容易被忽略
        context: formatHitsForPrompt(result.hits),
        sources: result.hits.map((h, i) => ({
            index: i + 1,
            file: h.fileName,
            section: h.headingPath || undefined,
        })),
        searchedQueries: result.queries,
        ...(result.lowConfidence ? { confidenceWarning: CONFIDENCE_WARNING } : {}),
        // 只有 BM25 命中时提示一下：向量还没补齐，召回可能偏窄
        ...(result.usedVector ? {} : { note: "语义检索暂未就绪，本次仅使用关键词检索" }),
    };
}

export const createKnowledgeTools = (
    ctx: KnowledgeToolContext
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Record<string, any> => {
    const { userId, sessionId, history } = ctx;

    // 让描述里带上实际可检索的文件名：模型据此判断"这个问题该不该查知识库"，
    // 比一句笼统的"你可以检索文档"有效得多。
    const indexed = (() => {
        try {
            return chunksRepo.listFiles(userId, sessionId);
        } catch {
            return [];
        }
    })();

    const fileList = indexed
        .map((f) => `《${f.fileName}》`)
        .slice(0, 10)
        .join("、");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const searchKnowledgeTool: any = tool({
        description: `在用户上传的文档中检索与问题相关的片段（混合全文检索 + 语义检索）。

什么时候用：
- 用户的问题可能在上传的文档里有答案，尤其是"文档里关于 X 是怎么规定的""X 的标准是多少"这类找具体事实的问题。
- 文档很长、只需要其中一小部分内容时，优先用本工具而不是 readAttachment 通读全文。

${indexed.length > 0
                ? `当前知识库中的文档：${fileList}（共 ${indexed.length} 份）`
                : "注意：当前知识库为空，用户还没有上传可检索的文档，不要调用本工具。"}

使用要点：
- query 用自然语言描述你要找的内容即可，系统会自动改写和扩展查询。
- 如果第一次检索没找到，可以换个说法或换关键词再试一次，但不要连续调用超过 3 次。
- 回答时请标明来源（返回结果里的"来源"字段），方便用户核对。`,
        parameters: z.object({
            query: z
                .string()
                .describe("要检索的内容，用自然语言描述，例如「差旅住宿费的报销标准」"),
            limit: z
                .number()
                .optional()
                .describe(`返回片段数，默认 ${DEFAULT_LIMIT}，最大 ${MAX_LIMIT}`),
        }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        execute: async (input: any) => {
            const query = String(input?.query ?? "").trim();
            if (!query) return { error: "query 不能为空" };

            const rawLimit = Number(input?.limit);
            const limit = Number.isFinite(rawLimit)
                ? Math.min(Math.max(1, Math.trunc(rawLimit)), MAX_LIMIT)
                : DEFAULT_LIMIT;

            try {
                const result = await searchKnowledge({
                    userId,
                    question: query,
                    sessionId,
                    history,
                    limit,
                });

                // 组装逻辑抽到 buildSearchPayload，和端到端评测共用同一份
                return buildSearchPayload(result, { knowledgeEmpty: indexed.length === 0 });
            } catch (err) {
                // 工具抛异常会直接中断 streamText，一律转成返回值
                console.error("[tool/searchKnowledge] 失败:", err);
                return { error: "知识库检索失败，请稍后重试或改用 readAttachment 读取文件" };
            }
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    return { searchKnowledge: searchKnowledgeTool };
};
