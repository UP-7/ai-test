import { tool } from "ai";
import { z } from "zod";
import { remember, forget, loadMemory } from "@/lib/memory";

/**
 * 为指定用户创建记忆工具集。每次请求都用当前登录用户的 id 生成一份新的实例，
 * 将 userId 闭包进去，从而做到不同账号的记忆互不干扰。
 *
 * ⚠️ userId 刻意**不作为工具参数**暴露给模型：参数里没有这个字段，
 * 模型连"传别人的 userId"这个动作都做不出来。这是消除攻击面，
 * 而不是在事后校验 userId 对不对。
 *
 * ========== topic 为什么要让模型来填 ==========
 *
 * topic 是"同主题覆盖"的依据，它决定了新认知能不能正确替换旧认知。
 * 只有模型知道"用户用 Vue"和"用户改用 React 了"讲的是同一件事，
 * 这个语义判断没法用规则写出来。
 *
 * 风险是模型可能给出不一致的 topic（一次写"前端框架"、一次写"技术栈"），
 * 导致该覆盖的没覆盖。但那只是退化回旧实现的"多存一条"，
 * 不会比原来更糟 —— 失败方向是安全的。所以 description 里给足例子，
 * 尽量提高一致性，但不为此引入额外机制。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const createMemoryTools = (userId: string): Record<string, any> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rememberTool: any = tool({
        description: `记住当前登录用户说的重要信息，下次对话时自动回忆。

- preference（偏好）：希望你怎么做。如"回答简洁一点"、"用中文"
- fact（事实）：关于用户的客观信息。如"项目叫 ai-test"、"在学 AI Agent 开发"

**topic 是同一主题的归类键，同一个 topic 的新内容会覆盖旧内容。**
请为同类信息使用一致的 topic，例如：
- "我用 Vue" → topic: "前端框架"
- 之后"我改用 React 了" → 仍然用 topic: "前端框架"，旧的会被自动替换
其它例子：回复语言、回复风格、当前项目、职业方向、常用编辑器。

如果用户只是陈述一次性的、不会长期有效的信息（如"今天有点累"），不要记。
注意：记忆仅归属当前用户，不会泄露给其他账号。`,
        parameters: z.object({
            type: z
                .enum(["preference", "fact"])
                .describe("类型：preference=偏好，fact=事实"),
            topic: z
                .string()
                .describe("主题键，同一主题会覆盖旧记忆。如「前端框架」「回复语言」"),
            content: z.string().describe("要记住的内容"),
        }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        execute: async (input: any) => {
            const r = remember({
                userId,
                kind: input?.type === "preference" ? "preference" : "fact",
                topic: String(input?.topic ?? ""),
                content: String(input?.content ?? ""),
            });

            if (!r.ok) return { error: r.error };

            return {
                saved: input?.content,
                topic: input?.topic,
                // 告诉模型发生了覆盖，它可以据此回复"已更新"而不是"已记住"
                ...(r.replaced ? { replacedPrevious: true } : {}),
                // 淘汰也要让模型知道，否则用户会以为记忆是无限的
                ...(r.evicted > 0 ? { evictedOldest: r.evicted } : {}),
                total: r.total,
            };
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const forgetTool: any = tool({
        description: `忘记某个主题的记忆。当用户说"别记我的 xxx 了"、"忘掉关于 xxx 的事"时使用。

topic 要和当初记录时用的主题键一致 —— system prompt 里每条记忆都以
[主题] 开头，直接取用即可。不确定时先调 recall 查看。`,
        parameters: z.object({
            topic: z.string().describe("要忘记的主题键"),
            type: z
                .enum(["preference", "fact"])
                .optional()
                .describe("可选。不传则该主题下的偏好和事实一并删除"),
        }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        execute: async (input: any) => {
            const topic = String(input?.topic ?? "");
            const kind =
                input?.type === "preference" || input?.type === "fact"
                    ? input.type
                    : undefined;

            const { removed } = forget(userId, topic, kind);

            if (removed === 0) {
                // 返回现有主题列表，让模型能自我纠正而不是空手而归
                const { preferences, facts } = loadMemory(userId);
                return {
                    removed: 0,
                    message: `没有找到主题为「${topic}」的记忆`,
                    availableTopics: [...preferences, ...facts].map((i) => i.topic),
                };
            }

            return { removed, topic };
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const recallTool: any = tool({
        description: "查看当前登录用户已记住的所有偏好和事实（含主题键）。",
        parameters: z.object({}),
        execute: async () => {
            const { preferences, facts, total, limit } = loadMemory(userId);
            const strip = (items: { topic: string; content: string }[]) =>
                items.map((i) => ({ topic: i.topic, content: i.content }));

            return {
                preferences: strip(preferences),
                facts: strip(facts),
                total,
                limit,
            };
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    return {
        remember: rememberTool,
        forget: forgetTool,
        recall: recallTool,
    };
};
