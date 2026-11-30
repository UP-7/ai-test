import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { writeFile, mkdir } from 'fs/promises';
import path from 'path';
import crypto from 'crypto';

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

        // 8. 返回文件元数据
        const metadata = {
            id: fileId,
            name: file.name,
            type: file.type,
            size: file.size,
            // 用于后端读取的相对路径（不暴露绝对路径）
            path: `${user.id}/${safeFilename}`,
        };

        return NextResponse.json({ file: metadata });
    } catch (e) {
        console.error('upload error', e);
        return NextResponse.json({ error: '上传失败' }, { status: 500 });
    }
};
