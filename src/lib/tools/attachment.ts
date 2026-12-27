import { tool } from "ai";
import { z } from "zod";
import { readFile, unlink } from "fs/promises";
import path from "path";

/**
 * 附件读取工具。
 *
 * 与通用 readFile 工具的区别（很重要）：
 * - readFile 允许模型访问整个项目目录，而 data/uploads 就在项目目录内，
 *   意味着模型只要猜到路径就能读到别人的附件、chat.db、.env.local。
 * - 本工具只接受「附件 id」，真实路径由后端从白名单里查出来拼接，
 *   模型完全接触不到文件系统路径，也无法越权访问其他用户的文件。
 */

// ========== 类型与常量 ==========

/** 附件元数据（上传时生成，随消息 metadata 持久化） */
export interface Attachment {
    id: string;
    name: string;
    type: string;
    size: number;
    /** 相对路径：{userId}/{filename} */
    path: string;
}

/** 单个文件最多注入/返回的字符数 */
export const MAX_CHARS_PER_FILE = 8000;

/** 上传根目录 */
const UPLOADS_ROOT = path.join(process.cwd(), "data", "uploads");

// ========== 工具函数 ==========

/** 判断是否为可读取内容的文本文件 */
export function isTextFile(mime: string): boolean {
    return (
        mime.startsWith("text/") ||
        mime.includes("json") ||
        mime.includes("javascript") ||
        mime.includes("typescript") ||
        mime.includes("xml") ||
        mime.includes("yaml") ||
        mime.includes("csv")
    );
}

/** 人类友好的文件大小 */
export function humanSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 把附件的相对路径解析为绝对路径，并确保它真的落在 uploads/{userId}/ 内。
 *
 * 只检查 path.startsWith(userId + '/') 是不够的：
 *   "{userId}/../../../.env.local" 能通过前缀检查却指向项目根。
 * 所以必须 resolve 之后再比较前缀。
 */
export function resolveAttachmentPath(userId: string, relPath: string): string | null {
    if (!relPath) return null;

    const userRoot = path.join(UPLOADS_ROOT, userId);
    const resolved = path.resolve(UPLOADS_ROOT, relPath);

    // 必须严格位于该用户目录之下（加 path.sep 防止 /uploads/u1 命中 /uploads/u123）
    if (resolved !== userRoot && !resolved.startsWith(userRoot + path.sep)) {
        return null;
    }
    return resolved;
}

// ========== 清理 ==========

/** 只取出附件路径所需的最小消息形状，避免依赖 ai 的 UIMessage 类型 */
type MessageLike = { metadata?: unknown };

/**
 * 从一批消息中收集所有附件的相对路径（去重）。
 *
 * 注意调用时机：messages 表对 sessions 有 ON DELETE CASCADE，
 * 一旦删了 session 就查不到消息了，所以必须在删除之前先收集。
 */
export function collectAttachmentPaths(messages: MessageLike[]): string[] {
    const paths = new Set<string>();

    for (const m of messages) {
        const atts = (m?.metadata as { attachments?: Attachment[] } | undefined)?.attachments;
        for (const att of atts ?? []) {
            if (att?.path) paths.add(att.path);
        }
    }
    return Array.from(paths);
}

/**
 * 从一批消息中收集所有附件 id（去重）。
 * 用于清理知识库里对应的切块 —— chunks 表是按 file_id 组织的。
 * 同样必须在删 session 之前调用。
 */
export function collectAttachmentIds(messages: MessageLike[]): string[] {
    const ids = new Set<string>();

    for (const m of messages) {
        const atts = (m?.metadata as { attachments?: Attachment[] } | undefined)?.attachments;
        for (const att of atts ?? []) {
            if (att?.id) ids.add(att.id);
        }
    }
    return Array.from(ids);
}

/**
 * 删除指定用户的若干附件文件。
 *
 * - 路径仍走 resolveAttachmentPath 校验：库里的数据也可能被污染过
 * - 单个文件删除失败只记日志，不抛异常：用户要的是"会话消失"，
 *   文件残留是运维问题，不该让删除接口 500
 * - 同时清理 `${file}.txt` 旁路文件（未来加 PDF/docx 解析时会用到）
 */
export async function deleteAttachmentFiles(
    userId: string,
    relPaths: string[]
): Promise<{ deleted: number; failed: number }> {
    let deleted = 0;
    let failed = 0;

    for (const rel of relPaths) {
        const abs = resolveAttachmentPath(userId, rel);
        if (!abs) {
            console.warn(`[attachment] 跳过非法路径: ${rel}`);
            failed++;
            continue;
        }

        try {
            await unlink(abs);
            deleted++;
        } catch (err) {
            // ENOENT 说明文件本来就没了，视作已清理
            if ((err as { code?: string })?.code === "ENOENT") {
                deleted++;
            } else {
                console.error(`[attachment] 删除失败 ${rel}:`, err);
                failed++;
            }
        }

        // 解析产物（如果存在）一并清理，不存在就忽略
        await unlink(`${abs}.txt`).catch(() => {});
    }

    return { deleted, failed };
}

/**
 * 读取单个附件的文本内容（含截断）。失败时返回错误描述而不抛异常。
 *
 * 非纯文本（PDF/docx）读的是上传时生成的 `{file}.txt` 抽取缓存，
 * 这样这里不需要再碰一次解析器，也避免每次提问都重新解析一遍 PDF。
 */
export async function readAttachmentText(
    userId: string,
    att: Attachment,
    maxChars: number = MAX_CHARS_PER_FILE
): Promise<{ content?: string; error?: string; truncated?: boolean; totalChars?: number }> {
    const fullPath = resolveAttachmentPath(userId, att.path);
    if (!fullPath) {
        return { error: "附件路径不合法或不属于当前用户" };
    }

    const plain = isTextFile(att.type);
    const target = plain ? fullPath : `${fullPath}.txt`;

    let raw: string;
    try {
        raw = await readFile(target, "utf-8");
    } catch (err) {
        if (!plain) {
            // 缓存不存在 = 上传时没抽取成功（扫描版 PDF、缺依赖、图片等）
            return {
                error: `该文件（${att.type}）没有可读取的文本内容，可能是扫描件或不支持的格式`,
            };
        }
        console.error(`readAttachmentText failed for ${att.name}:`, err);
        return { error: "读取失败（文件可能已被删除）" };
    }

    const truncated = raw.length > maxChars;
    return {
        content: truncated ? raw.slice(0, maxChars) : raw,
        truncated,
        totalChars: raw.length,
    };
}

// ========== 工具工厂 ==========

/**
 * 为当前请求创建附件读取工具。
 *
 * @param userId  当前登录用户
 * @param allowed 本次请求允许访问的附件白名单（来自该用户自己的会话历史）
 */
export const createAttachmentTools = (
    userId: string,
    allowed: Attachment[]
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Record<string, any> => {
    // id → 附件，模型只能按 id 寻址
    const index = new Map<string, Attachment>();
    for (const att of allowed) {
        if (att?.id) index.set(att.id, att);
    }

    const available = allowed
        .map((a) => `${a.id}（${a.name}）`)
        .join("、");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const readAttachmentTool: any = tool({
        description: `读取用户在本次对话中上传的附件内容。
当用户的问题涉及之前上传的文件（例如"那个文件里写了什么""第 3 行是什么意思"）时调用。
${available ? `当前可读取的附件：${available}` : "当前对话没有可读取的附件。"}
注意：只能按 attachmentId 读取，不要猜测或构造文件路径。`,
        parameters: z.object({
            attachmentId: z.string().describe("附件 id，取自对话中提供的附件清单"),
        }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        execute: async (input: any) => {
            const attachmentId = String(input?.attachmentId ?? "");
            const att = index.get(attachmentId);

            if (!att) {
                return {
                    error: `找不到 id 为 ${attachmentId} 的附件`,
                    availableIds: Array.from(index.keys()),
                };
            }

            const result = await readAttachmentText(userId, att);
            if (result.error) {
                return { name: att.name, type: att.type, error: result.error };
            }

            return {
                name: att.name,
                type: att.type,
                size: humanSize(att.size),
                content: result.content,
                ...(result.truncated
                    ? { note: `内容已截断，原文共 ${result.totalChars} 字符` }
                    : {}),
            };
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    return { readAttachment: readAttachmentTool };
};
