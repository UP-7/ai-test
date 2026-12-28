'use client';

/**
 * 上下文用量挂件
 *
 * 展示「这一轮实际发给模型的历史有多大 / 预算是多少」，以及压缩做了什么。
 * 数据来自 assistant 消息的 metadata.context（由 chat API 的 messageMetadata 下发），
 * 因为跟着消息一起落库，所以刷新页面、切回旧会话也还在。
 *
 * 取「最后一条带 context 的消息」而不是全局状态：上下文用量本来就是
 * 逐轮变化的量，绑在消息上才能解释"这条回答当时是在多大的上下文下生成的"。
 */
import { useMemo, useState } from 'react';
import {
    formatTokens,
    LEVEL_LABEL,
    type ContextMeta,
    type ContextMessageMetadata,
} from '@/lib/context/meta';

interface ContextMeterProps {
    messages: Array<{ role: string; metadata?: unknown }>;
}

/** 占用比例对应的配色：越满越警示 */
function toneOf(ratio: number): { bar: string; text: string } {
    if (ratio >= 0.9) return { bar: 'bg-red-500', text: 'text-red-600' };
    if (ratio >= 0.7) return { bar: 'bg-amber-500', text: 'text-amber-600' };
    return { bar: 'bg-emerald-500', text: 'text-emerald-600' };
}

export function ContextMeter({ messages }: ContextMeterProps) {
    const [open, setOpen] = useState(false);

    const meta = useMemo<ContextMeta | null>(() => {
        for (let i = messages.length - 1; i >= 0; i--) {
            const m = messages[i];
            if (m.role !== 'assistant') continue;
            const ctx = (m.metadata as ContextMessageMetadata | undefined)?.context;
            if (ctx) return ctx;
        }
        return null;
    }, [messages]);

    // 还没发生过一轮完整对话时不占位，避免首屏多一块空壳
    if (!meta || meta.budgetTokens <= 0) return null;

    const ratio = Math.min(1, meta.usedTokens / meta.budgetTokens);
    const tone = toneOf(ratio);
    const compacted = meta.level !== 'none';

    return (
        <div className='mt-1.5'>
            <button
                type='button'
                onClick={() => setOpen((v) => !v)}
                className='group flex items-center gap-2 text-xs text-gray-500 hover:text-gray-700 transition'
                title='点击查看上下文压缩详情'
            >
                <span className='text-gray-400'>上下文</span>

                <span className={`font-medium tabular-nums ${tone.text}`}>
                    {formatTokens(meta.usedTokens)}
                </span>
                <span className='text-gray-300'>/</span>
                <span className='text-gray-400 tabular-nums'>
                    {formatTokens(meta.budgetTokens)}
                </span>

                <span className='relative w-20 h-1.5 rounded-full bg-gray-200 overflow-hidden'>
                    <span
                        className={`absolute inset-y-0 left-0 rounded-full transition-all duration-500 ${tone.bar}`}
                        style={{ width: `${Math.max(2, ratio * 100)}%` }}
                    />
                </span>

                {compacted && (
                    <span className='px-1.5 py-0.5 rounded bg-blue-50 text-blue-600 text-[10px] font-medium'>
                        {LEVEL_LABEL[meta.level]}
                    </span>
                )}

                {meta.overflowRetried && (
                    <span className='px-1.5 py-0.5 rounded bg-red-50 text-red-600 text-[10px] font-medium'>
                        已降级重试
                    </span>
                )}

                <span
                    className={`text-gray-300 transition-transform ${open ? 'rotate-90' : ''}`}
                >
                    ›
                </span>
            </button>

            {open && (
                <div className='mt-2 rounded-lg border border-gray-200 bg-white/70 px-3 py-2 text-[11px] text-gray-600 space-y-1'>
                    <Row
                        label='历史轮次'
                        value={`保留 ${meta.turnsKept} / 共 ${meta.turnsTotal}${
                            meta.turnsDropped > 0 ? `（丢弃 ${meta.turnsDropped}）` : ''
                        }`}
                    />
                    {meta.originalTokens !== meta.usedTokens && (
                        <Row
                            label='压缩前后'
                            value={`${formatTokens(meta.originalTokens)} → ${formatTokens(
                                meta.usedTokens
                            )} tok`}
                        />
                    )}
                    {meta.foldedParts > 0 && (
                        <Row
                            label='折叠工具结果'
                            value={`${meta.foldedParts} 条，省 ${formatTokens(
                                meta.savedTokens
                            )} tok`}
                        />
                    )}
                    {meta.summaryTokens > 0 && (
                        <Row
                            label='历史摘要'
                            value={`${formatTokens(meta.summaryTokens)} tok（常驻 system）`}
                        />
                    )}
                    <p className='pt-1 text-gray-400 leading-relaxed'>
                        压缩只作用于发送给模型的副本，你看到的对话记录始终完整。
                    </p>
                </div>
            )}
        </div>
    );
}

function Row({ label, value }: { label: string; value: string }) {
    return (
        <div className='flex items-center justify-between gap-4'>
            <span className='text-gray-400'>{label}</span>
            <span className='tabular-nums'>{value}</span>
        </div>
    );
}
