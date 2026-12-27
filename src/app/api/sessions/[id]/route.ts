import { NextResponse } from 'next/server';
import { sessionsRepo, messagesRepo } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import {
    collectAttachmentPaths,
    collectAttachmentIds,
    deleteAttachmentFiles,
} from '@/lib/tools/attachment';
import { chunksRepo } from '@/lib/rag/repo';

type Ctx = { params: Promise<{ id: string }> };

// GET /api/sessions/[id] → 详情 + messages
export const GET = async (_req: Request, { params }: Ctx) => {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: '未登录' }, { status: 401 });

    const { id } = await params;
    const s = sessionsRepo.get(id, user.id);
    if (!s) return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const messages = messagesRepo.listBySession(id);
    return NextResponse.json({
        session: {
            id: s.id,
            title: s.title,
            createdAt: s.created_at,
            updatedAt: s.updated_at,
        },
        messages,
    });
};

// PATCH /api/sessions/[id] → 改标题
export const PATCH = async (req: Request, { params }: Ctx) => {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: '未登录' }, { status: 401 });

    const { id } = await params;
    const s = sessionsRepo.get(id, user.id);
    if (!s) return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const body = await req.json().catch(() => ({}));
    const title = (body?.title as string | undefined)?.trim();
    if (!title) return NextResponse.json({ error: 'title 必填' }, { status: 400 });

    sessionsRepo.updateTitle(id, user.id, title.slice(0, 100));
    return NextResponse.json({ ok: true });
};

// DELETE /api/sessions/[id]
export const DELETE = async (_req: Request, { params }: Ctx) => {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: '未登录' }, { status: 401 });

    const { id } = await params;

    // 校验归属：没有这一步，下面的 listBySession 会读到别人的会话内容
    const s = sessionsRepo.get(id, user.id);
    if (!s) return NextResponse.json({ ok: true });

    // ① 必须在删库之前收集附件路径。
    //    messages 对 sessions 有 ON DELETE CASCADE，删完就查不到了。
    const messages = messagesRepo.listBySession(id);
    const attachmentPaths = collectAttachmentPaths(messages);
    const attachmentIds = collectAttachmentIds(messages);

    // ② 删数据库（级联带走 messages）
    sessionsRepo.remove(id, user.id);

    // ③ 清理知识库切块。
    //    chunks 没有对 sessions 的外键（session_id 允许为 NULL 代表未绑定），
    //    所以不会被级联带走，必须显式删：
    //    先按附件 id 删（精确），再按 session_id 兜一次（消息里没记全时的保险）。
    try {
        const byFile = chunksRepo.removeByFileIds(user.id, attachmentIds);
        const bySession = chunksRepo.removeBySession(user.id, id);
        if (byFile + bySession > 0) {
            console.log(`[session delete] ${id} 清理切块: ${byFile + bySession} 条`);
        }
    } catch (e) {
        console.error('[session delete] 清理切块失败（忽略）', e);
    }

    // ④ 清理磁盘文件：失败只记日志，不影响接口返回
    if (attachmentPaths.length > 0) {
        const r = await deleteAttachmentFiles(user.id, attachmentPaths);
        console.log(
            `[session delete] ${id} 清理附件: 成功 ${r.deleted} / 失败 ${r.failed}`
        );
    }

    return NextResponse.json({ ok: true });
};
