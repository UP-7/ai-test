import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { writeFile, mkdir } from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { extractToText, isExtractable } from '@/lib/rag/extract';
import { chunkText } from '@/lib/rag/chunk';
import { chunksRepo } from '@/lib/rag/repo';
import { enqueueEmbedding } from '@/lib/rag/queue';

/** 允许上传的最大文件大小（10MB） */
const MAX_FILE_SIZE = 10 * 1024 * 1024;

/** 允许的文件类型（MIME 前缀或完整 MIME） */
const ALLOWED_TYPES = [
    // 图片
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
    'image/svg+xml',
    // 文本 / 代码
    'text/',
    'application/json',
    'application/xml',
    'application/javascript',
    'application/typescript',
    // 文档
    'application/pdf',
    'application/vnd.openxmlformats-officedocument', // docx/xlsx/pptx
];

function isAllowedType(mime: string): boolean {
    return ALLOWED_TYPES.some((t) => mime.startsWith(t));
}

/** 从文件名获取安全扩展名 */
function safeExt(filename: string): string {
    const ext = path.extname(filename).toLowerCase();
    // 只保留字母数字和点
    return ext.replace(/[^a-z0-9.]/g, '') || '.bin';
}

/**
 * 抽取文本 → 切块 → 写入知识库。
 *
 * 几个刻意的设计：
 * - **永不抛异常**：索引是附加能力，索引失败不能让"文件上传成功"变成 500。
 * - **session_id 传 null**：此刻还不知道文件会被用在哪个会话（用户可能上传完
 *   又切走），由 chat API 首次用到时回填；顺带让 `session_id IS NULL` 成为
 *   孤儿块的判据。
 * - **落一份 `{file}.txt` 旁路文件**：PDF/docx 的抽取结果缓存下来，后续
 *   readAttachment 直接读它即可，不用每次重新解析。清理逻辑已在
 *   deleteAttachmentFiles 里预埋。
 */
async function indexAttachment(input: {
    userId: string;
    fileId: string;
    filePath: string;
    fileName: string;
    mime: string;
}): Promise<{ indexed: boolean; chunkCount: number; note?: string }> {
    const { userId, fileId, filePath, fileName, mime } = input;

    if (!isExtractable(mime, fileName)) {
        return { indexed: false, chunkCount: 0 };
    }

    try {
        const result = await extractToText(filePath, mime, fileName);
        if (!result.ok) {
            return { indexed: false, chunkCount: 0, note: result.reason };
        }

        // 纯文本文件原文就是抽取结果，没必要再存一份
        if (result.source !== 'plain') {
            await writeFile(`${filePath}.txt`, result.text, 'utf-8').catch((e) => {
                console.warn('[upload] 写入抽取缓存失败（忽略）', e);
            });
        }

        const chunks = chunkText(result.text);
        const chunkIds = chunksRepo.indexFile({
            userId,
            sessionId: null,
            fileId,
            fileName,
            chunks,
        });

        // 向量化排到后台队列：一个 50 页 PDF 能切出 300 多块，远程 embedding
        // 要走 10 次 HTTP。这里只入队立即返回，期间检索走纯 BM25，向量补齐后
        // 自动升级为混合检索 —— 用户完全无感。
        enqueueEmbedding(chunkIds);

        return {
            indexed: chunkIds.length > 0,
            chunkCount: chunkIds.length,
            ...(result.truncated
                ? { note: '文档过长，仅索引了前面部分内容' }
                : {}),
        };
    } catch (e) {
        console.error('[upload] 索引失败（忽略）', e);
        return { indexed: false, chunkCount: 0 };
    }
}

export const POST = async (req: Request) => {
    try {
        // 1. 鉴权
        const user = await getCurrentUser();
        if (!user) {
            return NextResponse.json({ error: '未登录' }, { status: 401 });
        }

        // 2. 解析 multipart 表单
        const formData = await req.formData();
        const file = formData.get('file') as File | null;

        if (!file) {
            return NextResponse.json({ error: '没有选择文件' }, { status: 400 });
        }

        // 3. 校验文件大小
        if (file.size > MAX_FILE_SIZE) {
            return NextResponse.json(
                { error: `文件过大，最大允许 ${MAX_FILE_SIZE / 1024 / 1024}MB` },
                { status: 400 }
            );
        }

        // 4. 校验文件类型
        if (!isAllowedType(file.type)) {
            return NextResponse.json(
                { error: `不支持的文件类型: ${file.type}` },
                { status: 400 }
            );
        }

        // 5. 生成唯一文件名，避免冲突和路径穿越攻击
        const fileId = crypto.randomUUID();
        const ext = safeExt(file.name);
        const safeFilename = `${fileId}${ext}`;

        // 6. 确保用户目录存在
        const uploadDir = path.join(process.cwd(), 'data', 'uploads', user.id);
        await mkdir(uploadDir, { recursive: true });

        // 7. 写入磁盘
        const filePath = path.join(uploadDir, safeFilename);
        const buffer = Buffer.from(await file.arrayBuffer());
        await writeFile(filePath, buffer);

        // 8. 抽取文本并建立知识库索引（失败绝不阻断上传）
        const indexing = await indexAttachment({
            userId: user.id,
            fileId,
            filePath,
            fileName: file.name,
            mime: file.type,
        });

        // 9. 返回文件元数据
        const metadata = {
            id: fileId,
            name: file.name,
            type: file.type,
            size: file.size,
            // 用于后端读取的相对路径（不暴露绝对路径）
            path: `${user.id}/${safeFilename}`,
            // 知识库索引结果，前端可据此提示"该 PDF 是扫描件，无法读取文字"
            indexed: indexing.indexed,
            chunkCount: indexing.chunkCount,
            ...(indexing.note ? { note: indexing.note } : {}),
        };

        return NextResponse.json({ file: metadata });
    } catch (e) {
        console.error('upload error', e);
        return NextResponse.json({ error: '上传失败' }, { status: 500 });
    }
};
