import {
    streamText,
    toUIMessageStream,
    createUIMessageStreamResponse,
    convertToModelMessages,
    stepCountIs,
    type UIMessage,
} from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { getWeatherTool } from "@/lib/tools/weather";
import { caculatorTool } from "@/lib/tools/caculator";
import { searchTool } from "@/lib/tools/search";
import { gitTools } from "@/lib/tools/git";
import { terminalTool } from "@/lib/tools/terminal";
import { fileTools } from "@/lib/tools/file";
import { createMemoryTools } from "@/lib/tools/memory";
import { memoryContext } from "@/lib/memory";
import { agentTools } from "@/lib/tools/agents";
import { sessionsRepo, messagesRepo } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import {
    createAttachmentTools,
    readAttachmentText,
    isTextFile,
    humanSize,
    MAX_CHARS_PER_FILE,
    type Attachment,
} from "@/lib/tools/attachment";
import { chunksRepo } from "@/lib/rag/repo";
import { createKnowledgeTools, type KnowledgeToolContext } from "@/lib/tools/knowledge";
import { toHistoryTurns } from "@/lib/rag/rewrite";
import { usageRepo } from "@/lib/db";
import {
    buildManagedContext,
    minimalContext,
    MAX_STEPS,
    type ContextStats,
} from "@/lib/context";
import { withOverflowRetry } from "@/lib/context/overflow";
import { newTraceId, enterTrace } from "@/lib/usage/trace";
import { trackUsage } from "@/lib/usage/track";
import { estimateCost } from "@/lib/usage/pricing";
import type { ContextMessageMetadata } from "@/lib/context/meta";

// ========== LLM 配置 ==========

const deepseek = createOpenAI({
    apiKey: process.env.LLM_API_KEY,
    baseURL: process.env.LLM_BASE_URL ?? "https://api.deepseek.com/v1",
});

const MODEL = process.env.LLM_MODEL ?? "deepseek-v4-pro";

// ========== 工具集 ==========

/** 为当前登录用户构造工具集（memory / attachment / knowledge 类工具需要按用户隔离） */
const buildTools = (
    userId: string,
    attachments: Attachment[],
    knowledgeCtx: KnowledgeToolContext
) => ({
    getWeather: getWeatherTool,
    caculator: caculatorTool,
    search: searchTool,
    terminal: terminalTool,
    ...createMemoryTools(userId),
    ...createAttachmentTools(userId, attachments),
    ...createKnowledgeTools(knowledgeCtx),
    ...agentTools,
    ...fileTools,
    ...gitTools,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
}) as Record<string, any>;

// ========== 附件处理 ==========
//
// 策略（A + C 混合）：
// 1. 本轮刚上传的附件 → 直接读内容注入。用户刚传完就想要答案，
//    不该多花一次工具往返，也不给模型"偷懒不读"的机会。
// 2. 历史消息里的附件 → 只给一行清单（名字 + id），不注入内容。
//    模型需要时自己调 readAttachment 工具去取。
//    这样问"今天天气"这类无关问题时，不会为历史文件付任何 token。

/** 单次请求所有附件合计最多注入的字符数（防止一次传 5 个大文件撑爆上下文） */
const MAX_CHARS_TOTAL = 24000;

/** 从一条消息里取出附件列表 */
function attachmentsOf(message: UIMessage | undefined): Attachment[] {
    if (!message) return [];
    return (message.metadata as { attachments?: Attachment[] } | undefined)?.attachments ?? [];
}

/**
 * 收集历史消息中的附件（不含当前消息），用于：
 * - 构建 readAttachment 工具的白名单
 * - 生成给模型的附件清单
 * 按 path 去重，保留最近出现的在前。
 */
function collectHistoryAttachments(history: UIMessage[]): Attachment[] {
    const seen = new Set<string>();
    const result: Attachment[] = [];

    for (let i = history.length - 1; i >= 0; i--) {
        const m = history[i];
        if (m.role !== 'user') continue;
        for (const att of attachmentsOf(m)) {
            if (!att?.path || !att?.id || seen.has(att.path)) continue;
            seen.add(att.path);
            result.push(att);
        }
    }
    return result;
}

/**
 * 读取本轮附件内容，构建注入 LLM 的上下文文本。
 * 受 MAX_CHARS_TOTAL 总量预算约束，超出的只报存在、不展开内容。
 */
async function buildCurrentTurnContext(
    userId: string,
    attachments: Attachment[]
): Promise<string> {
    if (attachments.length === 0) return '';

    const parts: string[] = [];
    let used = 0;
    let skipped = 0;

    for (let i = 0; i < attachments.length; i++) {
        const att = attachments[i];

        // 总量预算用尽：剩下的不再读内容，只统计数量
        if (used >= MAX_CHARS_TOTAL) {
            skipped = attachments.length - i;
            break;
        }

        if (att.type.startsWith('image/')) {
            // 注：DeepSeek 文字模型不支持直接看图片，这里只做文字描述。
            // 换成支持视觉的模型后，可以在这里改为 image part。
            parts.push(`[📷 图片附件: ${att.name} (${att.type}, ${humanSize(att.size)})]`);
            continue;
        }

        if (!isTextFile(att.type)) {
            parts.push(
                `[📎 附件: ${att.name} (${att.type}, ${humanSize(att.size)}) — 无法读取内容]`
            );
            continue;
        }

        const budget = Math.min(MAX_CHARS_PER_FILE, MAX_CHARS_TOTAL - used);
        const r = await readAttachmentText(userId, att, budget);

        if (r.error) {
            parts.push(`[📎 附件: ${att.name} — ${r.error}]`);
            continue;
        }

        used += r.content?.length ?? 0;
        const tail = r.truncated ? `\n... [已截断，原文共 ${r.totalChars} 字符]` : '';
        parts.push(`📄 文件: ${att.name}\n\`\`\`\n${r.content}${tail}\n\`\`\``);
    }

    if (skipped > 0) {
        parts.push(`[📎 另有 ${skipped} 个附件因长度限制未展开，可用 readAttachment 按需读取]`);
    }

    return '\n\n---\n用户本次上传了以下文件：\n' + parts.join('\n\n');
}

/**
 * 为历史附件生成清单文本（不含内容）。
 * 模型据此知道"有哪些文件可读"，以及读取时该用哪个 id。
 */
function buildHistoryAttachmentList(attachments: Attachment[]): string {
    if (attachments.length === 0) return '';

    const lines = attachments.map(
        (a) => `- ${a.name}（${a.type}, ${humanSize(a.size)}）id=${a.id}`
    );

    return (
        '\n\n【本次对话中早先上传的文件】\n' +
        lines.join('\n') +
        '\n如果用户的问题涉及这些文件：找具体信息用 searchKnowledge({ query })，' +
        '需要通读全文用 readAttachment({ attachmentId })；' +
        '与文件无关的问题不要调用这两个工具。'
    );
}

// ========== 用量与上下文指标落库 ==========

/**
 * 结构化而非 `ReturnType<typeof streamText>`：后者带一长串工具泛型，
 * 这里只需要 usage 和 steps 两个 promise。
 */
type UsageSource = {
    usage: PromiseLike<{
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
    }>;
    steps: PromiseLike<unknown[]>;
};

/**
 * 记录真实 token 消耗 + 本轮的压缩决策。
 *
 * 这两组数要放在同一行里才有意义：
 * estimated_input 是本地估算、input_tokens 是 provider 实测，
 * 两者的比值就是估算器的偏差 —— 预算里的 SAFETY_RATIO 该调成多少，
 * 靠的是这张表而不是拍脑袋（见 usageRepo.calibration）。
 */
async function recordUsage(params: {
    sessionId: string;
    userId: string;
    traceId: string;
    stats: ContextStats;
    result: UsageSource;
    overflowRetried: boolean;
    startedAt: number;
}): Promise<void> {
    const { sessionId, userId, traceId, stats, result, overflowRetried, startedAt } =
        params;

    try {
        const [usage, steps] = await Promise.all([result.usage, result.steps]);

        // 走 trackUsage 而不是直接 usageRepo.log：让所有记账路径收敛到同一个
        // 入口，辅助调用和主调用的字段处理才不会各写各的、慢慢长出差异。
        trackUsage({
            sessionId,
            userId,
            traceId,
            model: MODEL,
            kind: 'chat',
            usage: {
                inputTokens: usage?.inputTokens,
                outputTokens: usage?.outputTokens,
                totalTokens: usage?.totalTokens,
                steps: steps?.length,
            },
            compaction: {
                estimatedInput: stats.estimatedInput,
                // level 上附加两种异常信号，便于回头在 SQL 里直接筛：
                // +retry   预检放行了但实际超长 → 该收紧 SAFETY_RATIO
                // +rebuilt 摘要锚点失效（历史被重写过）→ 排查是否有非预期的历史改写
                level:
                    stats.level +
                    (overflowRetried ? '+retry' : '') +
                    (stats.summaryRebuilt ? '+rebuilt' : ''),
                turnsKept: stats.turnsKept,
                turnsDropped: stats.turnsDropped,
                foldedParts: stats.foldedParts,
                savedTokens: stats.savedTokens,
                summaryTokens: stats.summaryTokens,
            },
            durationMs: Date.now() - startedAt,
        });

        const actual = usage?.inputTokens;
        if (actual && actual > 0) {
            const drift = (stats.estimatedInput / actual).toFixed(2);

            // 主调用之外的开销在这里才第一次变得可见。
            // trace 总额 > 主调用用量，差值就是摘要 / 改写 / 子 agent / embedding
            // 合计花掉的 —— 这个差值以前是完全看不到的。
            const trace = usageRepo.traceTotals(traceId);
            const cost = estimateCost({
                model: MODEL,
                inputTokens: trace.inputTokens,
                outputTokens: trace.outputTokens,
            });

            console.log(
                `[usage] in=${actual} out=${usage?.outputTokens ?? '-'} ` +
                    `steps=${steps?.length ?? '-'} | est/actual=${drift} | ` +
                    `level=${stats.level}${overflowRetried ? '+retry' : ''} | ` +
                    `trace calls=${trace.calls} tok=${trace.inputTokens}/${trace.outputTokens}` +
                    `${trace.failed > 0 ? ` failed=${trace.failed}` : ''}` +
                    `${cost !== null ? ` ≈¥${cost}` : ''} | ` +
                    `${Date.now() - startedAt}ms`
            );
        }
    } catch (err) {
        // 用量统计永远不该影响对话本身
        console.error('[usage] 记录失败（忽略）:', err);
    }
}

// ========== API Route ==========

export const POST = async (req: Request) => {
    try {
        const user = await getCurrentUser();
        if (!user) return new Response("Unauthorized", { status: 401 });

        const body = await req.json();
        const { sessionId, message } = body as {
            sessionId?: string;
            message?: UIMessage;
        };

        if (!sessionId || !message) {
            return new Response("Invalid request: sessionId and message are required", {
                status: 400,
            });
        }

        // 校验 session 归属
        const session = sessionsRepo.get(sessionId, user.id);
        if (!session) {
            return new Response("Session not found", { status: 404 });
        }

        // 绑定 trace：这之后本请求内发生的每一次模型调用（摘要、查询改写、
        // 子 agent、embedding）都会自动带上同一个 traceId，无需逐层传参。
        // 放在归属校验之后，是为了不给被拒绝的请求分配 trace。
        const traceId = newTraceId();
        enterTrace({ traceId, userId: user.id, sessionId });

        // 读历史 + 追加新消息
        const history = messagesRepo.listBySession(sessionId);
        const allMessages: UIMessage[] = [...history, message];

        // 本轮上传的附件：直接读内容注入
        const currentAttachments = attachmentsOf(message);
        // 历史附件：只做清单 + 工具白名单，按需读取
        const historyAttachments = collectHistoryAttachments(history);

        // 路径合法性由 resolveAttachmentPath 统一兜底（防 ../ 穿越），
        // 这里再做一次快速前缀检查，让伪造请求尽早被拒。
        for (const att of currentAttachments) {
            if (!att.path?.startsWith(user.id + '/')) {
                return new Response("Forbidden: invalid attachment path", { status: 403 });
            }
        }

        console.log(
            '[chat API] 本轮附件:', currentAttachments.length,
            '| 历史可读附件:', historyAttachments.length
        );

        // 把本轮附件的知识库切块绑定到当前会话。
        // 上传时还不知道会用在哪个会话，所以写的是 session_id = NULL；
        // 这里是第一次确定归属的时机，也让「session_id 仍为 NULL」成为孤儿块的判据。
        if (currentAttachments.length > 0) {
            try {
                chunksRepo.bindSession(
                    user.id,
                    currentAttachments.map((a) => a.id),
                    sessionId
                );
            } catch (e) {
                console.error('[chat API] 绑定切块会话失败（忽略）', e);
            }
        }

        // 知识库工具上下文。
        // history 传给查询改写做指代消解：用户问"那退款呢"时，光凭这三个字
        // 检索不出任何东西，必须结合上文还原成"员工手册里的退款规则是什么"。
        const knowledgeCtx: KnowledgeToolContext = {
            userId: user.id,
            sessionId,
            history: toHistoryTurns(history),
        };

        // 工具集：把历史附件作为 readAttachment 的白名单传进去
        const tools = buildTools(user.id, historyAttachments, knowledgeCtx);

        // 立即持久化用户消息
        messagesRepo.upsert(sessionId, message);

        // 若 session 还是"新对话"，用首条 user 消息生成标题
        if (session.title === '新对话' && message.role === 'user') {
            const firstText = message.parts?.find(
                (p) => (p as { type: string }).type === 'text'
            ) as { text?: string } | undefined;
            const text = firstText?.text?.trim();
            if (text) {
                const title = text.length > 20 ? `${text.slice(0, 20)}…` : text;
                sessionsRepo.updateTitle(sessionId, user.id, title);
            }
        } else {
            sessionsRepo.touch(sessionId);
        }

        // 只读「本轮」附件内容注入；历史附件交给模型按需调工具
        const attachmentContext = await buildCurrentTurnContext(user.id, currentAttachments);
        if (attachmentContext) {
            console.log('[chat API] 本轮附件上下文长度:', attachmentContext.length);
        }

        const modelMessages = await convertToModelMessages(allMessages);

        // 如果有附件上下文，追加到最后一条用户消息中
        if (attachmentContext && modelMessages.length > 0) {
            const lastMsg = modelMessages[modelMessages.length - 1];
            if (lastMsg.role === 'user') {
                if (typeof lastMsg.content === 'string') {
                    lastMsg.content = lastMsg.content + attachmentContext;
                } else if (Array.isArray(lastMsg.content)) {
                    lastMsg.content.push({ type: 'text', text: attachmentContext });
                }
            }
        }

        const memory = memoryContext(user.id);
        const attachmentList = buildHistoryAttachmentList(historyAttachments);

        // 模型自身没有时钟，system prompt 里不给日期，它就只能按训练数据猜，
        // 而且会以陈述句的口气猜错。凡是涉及"这周""最近""还有几天"的问题都会偏。
        const timeZone = process.env.APP_TIMEZONE ?? 'Asia/Shanghai';
        const nowLine = `当前时间：${new Date().toLocaleString('zh-CN', {
            timeZone,
            dateStyle: 'full',
            timeStyle: 'short',
        })}（${timeZone}）。涉及日期计算时一律以此为准，不要依据训练数据推测当前时间。`;

        const baseSystem = `你是一个 AI 助手，帮助用户完成开发任务。

${nowLine}

你有以下工具：
【信息查询】
- getWeather(city) - 查询天气
- caculator(expression) - 数学计算
- search(query) - 联网搜索
- terminal(command) - 执行终端命令

【文件操作】
- readFile(path) - 读取文件
- writeFile(path, content) - 写入文件
- listFiles(dir) - 列出文件

【用户上传的附件】
- readAttachment(attachmentId) - 整篇读取某个附件的内容
- searchKnowledge(query) - 在所有上传的文档里检索相关片段
- 本轮刚上传的附件内容已直接附在用户消息里，不需要调用工具
- 早先上传的附件只给了清单，需要时按下面的规则取内容：
  · 要通读全文（"这份文件讲了什么""帮我总结"）→ readAttachment
  · 要找具体事实（"退款规则是什么""住宿费标准多少"）→ searchKnowledge
  · 文档很长、或者不确定答案在哪份文件里 → 优先 searchKnowledge
- 用 searchKnowledge 的结果回答时，要说明来源（如"根据《员工手册》第二章"），
  不要把检索到的片段当成自己的知识凭空扩写
- 如果检索返回"没有找到相关内容"，直接告诉用户文档里可能没有这部分信息，
  不要编造，也不要反复检索超过 3 次
- 如果检索结果带了 confidenceWarning 字段，说明系统判断这些片段只是"沾边"：
  先逐条确认它们是否正面回答了问题，只要没有，就直说文档里没有，
  不要拿相近的条款去推测（比如问"食堂几点开饭"却只检索到上班时间，
  那就是没有，不能用上班时间去推断开饭时间）
- 不要用 readFile 去猜附件路径，附件只能通过 readAttachment / searchKnowledge 访问

【记忆系统】
- remember(type, topic, content) - 记住用户偏好或事实。当用户明确说"记住xxx"或表达偏好时使用
- forget(topic) - 忘记某主题的记忆。用户说"别记xxx了"时使用
- recall() - 查看已记住的信息（含主题键）

【Git 操作】
- gitStatus / gitDiff / gitLog / gitBranch / gitNewBranch / gitAdd / gitCommit / gitPush

【Agent 模式】
- workReport(request) - @work-reporter 智能工作总结 Agent。当用户说"@work-reporter"、"总结工作"、"生成报告"、"分析分支"时调用。Agent 会自主收集 Git 信息、分析代码、生成深度报告并保存。

【自动修复流程】：
提交前先 terminal("npm run lint")，有错误就修改后重试。

【并行规则】：
- 当多个操作互相独立时（如同时审查多个文件），一次性发出所有工具调用
- AI SDK 会自动并行执行它们

【规则】：
- 禁止编造数据
- 用户表达偏好时，主动用 remember 工具记住；同一主题请复用同一个 topic，新内容会自动覆盖旧的
- 下面【用户偏好】【已知信息】里每条以 [主题] 开头，那就是该条记忆的 topic${memory}${attachmentList}`;

        // ---------- 上下文管理 ----------
        // 在这里才做压缩，而不是更早：附件注入、记忆、附件清单都已经落进
        // system / messages 了，此刻看到的才是真正会发出去的那份上下文。
        const managed = await buildManagedContext({
            sessionId,
            modelMessages,
            systemPrompt: baseSystem,
            // 摘要缓存用消息 id 做锚点，而 ModelMessage 没有 id，所以把同源的
            // UIMessage 一并传进去取 id（两者轮数一致，按下标对应）
            uiMessages: allMessages,
        });

        const system = baseSystem + managed.systemSuffix;
        const startedAt = Date.now();

        /**
         * 发起一次模型调用。
         * level=minimal 时用压到最小的上下文 —— 只在 provider 实际判定超长
         * （即本地估算偏乐观）时才会被 withOverflowRetry 懒调用。
         */
        const callModel = (level: 'managed' | 'minimal') =>
            streamText({
                model: deepseek.chat(MODEL),
                system,
                messages:
                    level === 'managed'
                        ? managed.messages
                        : minimalContext(managed.messages),
                tools,
                stopWhen: stepCountIs(MAX_STEPS),
            });

        const result = callModel('managed');

        /** 溢出重试会换掉真正产出结果的那条流，用量要按最终生效的那条记 */
        let effective = result;
        let overflowRetried = false;

        const modelStream = withOverflowRetry({
            primary: result.stream,
            createFallback: () => {
                const retry = callModel('minimal');
                effective = retry;
                // 降级流同样要在断连后继续跑完，否则 onFinish 不触发、消息不落库
                retry.consumeStream({
                    onError: (err) => console.error('consumeStream error (retry):', err),
                });
                return retry.stream;
            },
            onRetry: () => {
                overflowRetried = true;
            },
        });

        /**
         * 下发给前端的上下文用量（界面顶部的 ContextMeter 用）。
         * 只在 start / finish 两个节点返回：这两种 part 的 metadata 会被合并进
         * 消息本身，其它 part 返回值会额外产生 message-metadata 帧，纯属浪费带宽。
         *
         * 注：overflowRetried 在 start 时还不可能为 true（重试发生在首帧之后），
         * 所以它只会在 finish 那次被带上 —— 这正是我们想要的时序。
         */
        const messageMetadata = ({ part }: { part: { type: string } }) => {
            if (part.type !== 'start' && part.type !== 'finish') return undefined;

            const s = managed.stats;
            const meta: ContextMessageMetadata = {
                context: {
                    level: s.level,
                    usedTokens: s.finalTokens,
                    budgetTokens: s.historyBudget,
                    originalTokens: s.originalTokens,
                    summaryTokens: s.summaryTokens,
                    turnsTotal: s.turnsTotal,
                    turnsKept: s.turnsKept,
                    turnsDropped: s.turnsDropped,
                    foldedParts: s.foldedParts,
                    savedTokens: s.savedTokens,
                    ...(overflowRetried ? { overflowRetried: true } : {}),
                },
            };
            return meta;
        };

        const uiStream = toUIMessageStream({
            stream: modelStream,
            originalMessages: allMessages,
            tools,
            messageMetadata,
            // 显式给 assistant 消息生成 id，避免 responseMessage.id 为空
            // 导致所有 assistant 行都用 id="" 主键覆盖同一行。
            generateMessageId: () =>
                (globalThis.crypto?.randomUUID?.() ??
                    `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`),
            onFinish: ({ responseMessage }) => {
                // 只落一条助手消息（含 tool-call/tool-result parts）
                if (responseMessage) {
                    messagesRepo.upsert(sessionId, responseMessage as UIMessage);
                }
                sessionsRepo.touch(sessionId);

                // 用量落库：异步进行，不阻塞流结束，失败也不影响对话。
                // traceId 显式传入而非从 AsyncLocalStorage 读 —— onFinish 在
                // 响应返回之后才触发，那时已经脱离了请求的异步上下文。
                void recordUsage({
                    sessionId,
                    userId: user.id,
                    traceId,
                    stats: managed.stats,
                    result: effective,
                    overflowRetried,
                    startedAt,
                });
            },
        });

        // 关键：即使客户端断连（切账号 / 关标签 / 切会话）也让模型层的 stream
        // 在后端继续跑完，确保 toUIMessageStream 的 onFinish 一定触发，助手消息落库不丢。
        result.consumeStream({
            onError: (err) => {
                console.error('consumeStream error:', err);
            },
        });

        return createUIMessageStreamResponse({ stream: uiStream });
    } catch (error) {
        console.error("Chat API error:", error);
        return new Response(
            JSON.stringify({ error: "Internal server error" }),
            { status: 500, headers: { "Content-Type": "application/json" } }
        );
    }
};
