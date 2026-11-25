'use client';

import { memo, useState, useCallback } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import type { Components } from 'react-markdown';

// highlight.js 代码高亮主题（深色）
import 'highlight.js/styles/github-dark.css';

/* ─── 复制按钮 ─── */
function CopyButton({ text }: { text: string }) {
    const [copied, setCopied] = useState(false);

    const handleCopy = useCallback(async () => {
        try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
        } catch {
            /* clipboard API 不可用时静默失败 */
        }
    }, [text]);

    return (
        <button
            onClick={handleCopy}
            className='absolute top-2 right-2 px-2 py-1 rounded text-xs
                       bg-white/10 hover:bg-white/20 text-gray-300 hover:text-white
                       transition-all duration-200 opacity-0 group-hover:opacity-100'
            title='复制代码'
        >
            {copied ? '✅ 已复制' : '📋 复制'}
        </button>
    );
}

/* ─── 自定义渲染组件 ─── */
const components: Components = {
    // 代码块：带语言标签 + 复制按钮
    pre({ children }) {
        // 从 <pre><code>...</code></pre> 中提取纯文本
        const codeElement = children as React.ReactElement<{
            className?: string;
            children?: React.ReactNode;
        }>;
        const className = codeElement?.props?.className ?? '';
        const lang = className.replace(/^language-/, '').replace(/^hljs\s*/, '');

        // 递归提取纯文本用于复制
        function extractText(node: React.ReactNode): string {
            if (typeof node === 'string') return node;
            if (Array.isArray(node)) return node.map(extractText).join('');
            if (node && typeof node === 'object' && 'props' in node) {
                return extractText((node as React.ReactElement<{ children?: React.ReactNode }>).props.children);
            }
            return '';
        }

        const rawText = extractText(codeElement?.props?.children).replace(/\n$/, '');

        return (
            <div className='group relative my-3'>
                {lang && (
                    <div className='absolute top-0 left-0 px-3 py-1 text-[10px] font-mono
                                    text-gray-400 bg-gray-800 rounded-br-lg rounded-tl-lg uppercase tracking-wider'>
                        {lang}
                    </div>
                )}
                <CopyButton text={rawText} />
                <pre className='!bg-[#1e1e2e] !text-gray-200 rounded-lg p-4 pt-8 overflow-x-auto
                               text-sm leading-relaxed border border-gray-700/50'>
                    {children}
                </pre>
            </div>
        );
    },

    // 行内代码
    code({ className, children, ...props }) {
        // 如果有 className（由 rehype-highlight 加的 language-xxx），说明是代码块内的 <code>
        // 代码块的样式由 <pre> 控制，这里原样返回
        if (className) {
            return <code className={className} {...props}>{children}</code>;
        }
        // 行内代码
        return (
            <code className='px-1.5 py-0.5 rounded bg-gray-100 text-pink-600 text-[0.85em] font-mono' {...props}>
                {children}
            </code>
        );
    },

    // 表格
    table({ children }) {
        return (
            <div className='my-3 overflow-x-auto rounded-lg border border-gray-200'>
                <table className='min-w-full divide-y divide-gray-200 text-sm'>
                    {children}
                </table>
            </div>
        );
    },
    thead({ children }) {
        return <thead className='bg-gray-50'>{children}</thead>;
    },
    th({ children }) {
        return (
            <th className='px-4 py-2 text-left text-xs font-semibold text-gray-600 uppercase tracking-wider'>
                {children}
            </th>
        );
    },
    td({ children }) {
        return <td className='px-4 py-2 text-gray-700 border-t border-gray-100'>{children}</td>;
    },

    // 链接
    a({ href, children }) {
        return (
            <a
                href={href}
                target='_blank'
                rel='noopener noreferrer'
                className='text-blue-600 hover:text-blue-800 underline underline-offset-2 decoration-blue-300 hover:decoration-blue-500 transition-colors'
            >
                {children}
            </a>
        );
    },

    // 列表
    ul({ children }) {
        return <ul className='my-2 ml-4 list-disc space-y-1 marker:text-gray-400'>{children}</ul>;
    },
    ol({ children }) {
        return <ol className='my-2 ml-4 list-decimal space-y-1 marker:text-gray-500'>{children}</ol>;
    },
    li({ children }) {
        return <li className='pl-1 leading-relaxed'>{children}</li>;
    },

    // 引用块
    blockquote({ children }) {
        return (
            <blockquote className='my-3 border-l-4 border-blue-300 bg-blue-50/50 pl-4 py-2 text-gray-600 italic rounded-r-lg'>
                {children}
            </blockquote>
        );
    },

    // 标题
    h1({ children }) {
        return <h1 className='text-xl font-bold mt-5 mb-2 text-gray-800 border-b border-gray-200 pb-1'>{children}</h1>;
    },
    h2({ children }) {
        return <h2 className='text-lg font-bold mt-4 mb-2 text-gray-800'>{children}</h2>;
    },
    h3({ children }) {
        return <h3 className='text-base font-semibold mt-3 mb-1 text-gray-700'>{children}</h3>;
    },

    // 分割线
    hr() {
        return <hr className='my-4 border-gray-200' />;
    },

    // 段落
    p({ children }) {
        return <p className='my-1.5 leading-relaxed'>{children}</p>;
    },

    // 加粗 / 斜体
    strong({ children }) {
        return <strong className='font-semibold text-gray-900'>{children}</strong>;
    },
    em({ children }) {
        return <em className='italic text-gray-600'>{children}</em>;
    },

    // 图片
    img({ src, alt }) {
        return (
            <img
                src={src}
                alt={alt ?? ''}
                className='my-3 rounded-lg max-w-full h-auto shadow-sm border border-gray-200'
                loading='lazy'
            />
        );
    },
};

/* ─── 主组件 ─── */
function MarkdownRendererInner({ content }: { content: string }) {
    return (
        <div className='markdown-body prose-sm max-w-none'>
            <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                rehypePlugins={[rehypeHighlight]}
                components={components}
            >
                {content}
            </ReactMarkdown>
        </div>
    );
}

// memo 避免无关 re-render（流式渲染时 messages 数组频繁更新）
export const MarkdownRenderer = memo(MarkdownRendererInner);
