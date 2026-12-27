'use client';

import { useState, useRef, useCallback } from 'react';

// ==================== 类型定义 ====================

/** 一个已上传文件的元数据 */
export interface UploadedFile {
    id: string;
    name: string;
    type: string;
    size: number;
    /** 后端返回的相对路径（供 chat API 读文件用） */
    path: string;
    /** 前端预览用的临时 URL（仅图片） */
    previewUrl?: string;
    /**
     * 是否成功建立了知识库索引。
     *
     * 这两个字段后端一直在返回，但前端原先没接 —— 后果是**静默失败**：
     * PDF 传上去显示成功，一提问却说"知识库里没有这份文档"，
     * 用户完全无从判断是检索不准还是压根没索引上。
     * 扫描件、缺解析依赖、文档过长都会走到这里。
     */
    indexed?: boolean;
    /** 索引失败或部分成功的原因，直接展示给用户 */
    note?: string;
}

interface FileUploadProps {
    /** 当前已选的附件列表 */
    files: UploadedFile[];
    /** 附件变化时回调 */
    onChange: (files: UploadedFile[]) => void;
    /** 是否正在发送消息（禁用上传） */
    disabled?: boolean;
}

// ==================== 常量 ====================

const MAX_FILES = 5; // 单条消息最多附件数
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

/** 人类友好的文件大小 */
function humanSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 根据 MIME 类型返回图标 */
function fileIcon(type: string): string {
    if (type.startsWith('image/')) return '🖼️';
    if (type.startsWith('text/') || type.includes('json') || type.includes('javascript')) return '📄';
    if (type.includes('pdf')) return '📕';
    if (type.includes('spreadsheet') || type.includes('excel')) return '📊';
    if (type.includes('document') || type.includes('word')) return '📝';
    return '📎';
}

// ==================== 组件 ====================

export function FileUpload({ files, onChange, disabled }: FileUploadProps) {
    const [uploading, setUploading] = useState(false);
    const [dragOver, setDragOver] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    /** 上传单个文件到后端 */
    const uploadOne = useCallback(async (file: File): Promise<UploadedFile | null> => {
        // 前端预校验
        if (file.size > MAX_FILE_SIZE) {
            setError(`文件 ${file.name} 过大（最大 10MB）`);
            return null;
        }

        const formData = new FormData();
        formData.append('file', file);

        const res = await fetch('/api/upload', { method: 'POST', body: formData });
        if (!res.ok) {
            const data = await res.json().catch(() => ({ error: '上传失败' }));
            setError(data.error || '上传失败');
            return null;
        }

        const data = await res.json();
        const uploaded: UploadedFile = data.file;

        // 图片生成前端预览 URL
        if (file.type.startsWith('image/')) {
            uploaded.previewUrl = URL.createObjectURL(file);
        }

        return uploaded;
    }, []);

    /** 处理文件选择（来自按钮或拖拽） */
    const handleFiles = useCallback(async (fileList: FileList | File[]) => {
        setError(null);
        const toUpload = Array.from(fileList);

        // 检查数量限制
        if (files.length + toUpload.length > MAX_FILES) {
            setError(`最多附加 ${MAX_FILES} 个文件`);
            return;
        }

        setUploading(true);
        try {
            const results = await Promise.all(toUpload.map(uploadOne));
            const successful = results.filter((r): r is UploadedFile => r !== null);
            if (successful.length > 0) {
                onChange([...files, ...successful]);
            }
        } finally {
            setUploading(false);
        }
    }, [files, onChange, uploadOne]);

    // ---- 拖拽处理 ----
    const handleDragOver = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setDragOver(true);
    }, []);

    const handleDragLeave = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setDragOver(false);
    }, []);

    const handleDrop = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setDragOver(false);
        if (e.dataTransfer.files.length > 0) {
            handleFiles(e.dataTransfer.files);
        }
    }, [handleFiles]);

    /** 删除一个附件 */
    const removeFile = useCallback((id: string) => {
        const removed = files.find(f => f.id === id);
        if (removed?.previewUrl) {
            URL.revokeObjectURL(removed.previewUrl);
        }
        onChange(files.filter((f) => f.id !== id));
    }, [files, onChange]);

    return (
        <div>
            {/* 错误提示 */}
            {error && (
                <div className="text-xs text-red-500 mb-1 px-1">
                    {error}
                    <button
                        onClick={() => setError(null)}
                        className="ml-2 text-red-400 hover:text-red-600"
                    >
                        ✕
                    </button>
                </div>
            )}

            {/* 文件预览条 */}
            {files.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-2 px-1">
                    {files.map((f) => (
                        <div
                            key={f.id}
                            className="flex items-center gap-1.5 bg-gray-50 border border-gray-200 rounded-lg px-2 py-1.5 text-xs group"
                        >
                            {/* 图片缩略图 or 文件图标 */}
                            {f.previewUrl ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                    src={f.previewUrl}
                                    alt={f.name}
                                    className="w-8 h-8 object-cover rounded"
                                />
                            ) : (
                                <span className="text-base">{fileIcon(f.type)}</span>
                            )}

                            <div className="flex flex-col min-w-0">
                                <span className="truncate max-w-[120px] text-gray-700">
                                    {f.name}
                                </span>
                                {/* 索引失败时把原因顶替掉文件大小 —— 大小不重要，
                                    "这份文档问不出内容"才是用户需要立刻知道的 */}
                                {f.indexed === false && f.note ? (
                                    <span
                                        className="truncate max-w-[120px] text-amber-600"
                                        title={f.note}
                                    >
                                        ⚠ {f.note}
                                    </span>
                                ) : (
                                    <span className="text-gray-400">
                                        {humanSize(f.size)}
                                    </span>
                                )}
                            </div>

                            {/* 删除按钮 */}
                            <button
                                onClick={() => removeFile(f.id)}
                                className="text-gray-300 hover:text-red-500 transition ml-1"
                                title="移除"
                            >
                                ✕
                            </button>
                        </div>
                    ))}
                </div>
            )}

            {/* 上传按钮 + 拖拽区域指示 */}
            <div
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={`inline-flex ${dragOver ? 'ring-2 ring-blue-400 ring-offset-1 rounded-lg' : ''}`}
            >
                <button
                    type="button"
                    onClick={() => inputRef.current?.click()}
                    disabled={disabled || uploading || files.length >= MAX_FILES}
                    className="text-gray-400 hover:text-blue-500 disabled:opacity-30 disabled:cursor-not-allowed transition p-2 rounded-lg hover:bg-blue-50"
                    title={uploading ? '上传中…' : '附加文件（最多 5 个，单个最大 10MB）'}
                >
                    {uploading ? (
                        <svg className="w-5 h-5 animate-spin" viewBox="0 0 24 24" fill="none">
                            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                        </svg>
                    ) : (
                        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13" />
                        </svg>
                    )}
                </button>

                {/* 隐藏的 file input */}
                <input
                    ref={inputRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                        if (e.target.files && e.target.files.length > 0) {
                            handleFiles(e.target.files);
                            e.target.value = ''; // 允许重复选同一文件
                        }
                    }}
                    accept="image/*,text/*,.json,.md,.csv,.py,.js,.ts,.jsx,.tsx,.html,.css,.sql,.yml,.yaml,.xml,.pdf,.docx,.xlsx"
                />
            </div>
        </div>
    );
}
