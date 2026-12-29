/**
 * 长期记忆（跨会话的用户画像）
 *
 * 存储已从 data/memory/<userId>.json 迁到 SQLite 的 memories 表，
 * 原因见 db.ts 里 ensureMemoryTables 上的说明（并发安全 + 矛盾累积）。
 *
 * ========== 这一层在整个记忆体系里的位置 ==========
 *
 *   短期  messages 表        会话内原始对话
 *   中期  context_summaries  被挤出窗口后压成的摘要
 *   长期  memories 表        ← 本文件，跨会话
 *   外部  chunks + 向量      文档知识库，模型按需检索
 *
 * 前三层是**推进 prompt** 的（不管用不用都占 token），第四层是**拉取**的。
 * 长期记忆之所以能用推的方式，前提是它有条数上限（MAX_MEMORIES_PER_USER）——
 * 没有上限就必须改成检索式注入，否则它会绕过所有预算控制无限增长。
 */
import {
    memoriesRepo,
    MAX_MEMORIES_PER_USER,
    type MemoryKind,
    type DbMemory,
} from "@/lib/db";

export type { MemoryKind };

export interface MemoryItem {
    kind: MemoryKind;
    topic: string;
    content: string;
    updatedAt: number;
}

export interface MemorySnapshot {
    preferences: MemoryItem[];
    facts: MemoryItem[];
    total: number;
    limit: number;
}

/** 主题键归一：大小写和首尾空白不该产生两条独立记忆 */
export function normalizeTopic(raw: string): string {
    return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

const toItem = (row: DbMemory): MemoryItem => ({
    kind: row.kind,
    topic: row.topic,
    content: row.content,
    updatedAt: row.updated_at,
});

/**
 * 读取某用户的全部记忆。
 *
 * 读失败返回空快照而不抛异常：记忆是增强能力，读不出来不该让对话挂掉。
 */
export function loadMemory(userId: string): MemorySnapshot {
    let rows: DbMemory[] = [];
    try {
        rows = memoriesRepo.list(userId);
    } catch (err) {
        console.error("[memory] 读取失败（降级为空记忆）:", err);
    }

    return {
        preferences: rows.filter((r) => r.kind === "preference").map(toItem),
        facts: rows.filter((r) => r.kind === "fact").map(toItem),
        total: rows.length,
        limit: MAX_MEMORIES_PER_USER,
    };
}

export interface RememberResult {
    ok: boolean;
    /** 覆盖了同主题的旧记忆 */
    replaced: boolean;
    /** 因超出上限被淘汰的条数 */
    evicted: number;
    total: number;
    error?: string;
}

/**
 * 记住一条信息。同一 (kind, topic) 会**覆盖**旧值。
 *
 * 入参校验放在这里而不是依赖数据库 CHECK：CHECK 失败会抛异常，
 * 而这个函数的调用方是工具层，必须拿到可读的错误信息返回给模型。
 */
export function remember(input: {
    userId: string;
    kind: MemoryKind;
    topic: string;
    content: string;
}): RememberResult {
    const topic = normalizeTopic(input.topic ?? "");
    const content = (input.content ?? "").trim();

    const fail = (error: string): RememberResult => ({
        ok: false,
        replaced: false,
        evicted: 0,
        total: 0,
        error,
    });

    if (!topic) return fail("topic 不能为空");
    if (!content) return fail("content 不能为空");

    try {
        const r = memoriesRepo.upsert({
            userId: input.userId,
            kind: input.kind,
            topic,
            content,
        });
        return { ok: true, ...r };
    } catch (err) {
        console.error("[memory] 写入失败:", err);
        return fail("记忆写入失败");
    }
}

/** 按主题忘记。不传 kind 则该主题下的偏好和事实一并删除 */
export function forget(
    userId: string,
    topic: string,
    kind?: MemoryKind
): { removed: number } {
    const normalized = normalizeTopic(topic ?? "");
    if (!normalized) return { removed: 0 };

    try {
        return { removed: memoriesRepo.forget(userId, normalized, kind) };
    } catch (err) {
        console.error("[memory] 删除失败:", err);
        return { removed: 0 };
    }
}

/**
 * 生成 system prompt 里的记忆片段。
 *
 * 带上 topic 是刻意的：它让模型知道这条记忆的"主题键"是什么，
 * 用户说"别记我的编辑器偏好了"时，模型才能把它映射到正确的 topic 去调 forget。
 * 不显示 topic 的话，forget 的参数只能靠猜。
 *
 * 无记忆时返回空串，一个 token 都不占。
 */
export function memoryContext(userId: string): string {
    const { preferences, facts } = loadMemory(userId);
    const parts: string[] = [];

    const render = (items: MemoryItem[]): string =>
        items.map((i) => `- [${i.topic}] ${i.content}`).join("\n");

    if (preferences.length > 0) {
        parts.push(`【用户偏好】\n${render(preferences)}`);
    }
    if (facts.length > 0) {
        parts.push(`【已知信息】\n${render(facts)}`);
    }

    return parts.length > 0 ? `\n\n${parts.join("\n\n")}` : "";
}
