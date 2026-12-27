/**
 * 附件文本抽取（RAG 阶段 1）
 *
 * 职责：把上传的文件统一变成「纯文本」，供后续切块 / 索引 / 检索使用。
 *
 * 设计要点：
 * 1. 纯文本类（txt/md/csv/json/代码）直接读，零依赖。
 * 2. PDF 走 unpdf、docx 走 mammoth —— 这两个是**可选依赖**：
 *    用动态 import 加载，未安装时返回 ok:false 而不是让整个上传 500。
 *    依赖装好后无需改代码即生效。
 * 3. 一律带超时（抽取是同步阻塞在上传请求里的，不能让坏文件把请求挂死）。
 * 4. 抽取结果有总长上限，防止一个 300 页 PDF 生成上万个块。
 */
import { readFile } from "fs/promises";
import path from "path";

// ========== 常量 ==========

/** 单次抽取的最长耗时 */
const EXTRACT_TIMEOUT_MS = 15_000;

/** 抽取文本的总长上限（约 10 万汉字，足够覆盖绝大多数文档） */
export const MAX_EXTRACT_CHARS = 200_000;

/** 抽取出的有效文本低于这个长度，视为「没抽到东西」（典型场景：扫描版 PDF） */
const MIN_USEFUL_CHARS = 20;

/** 纯文本类扩展名兜底（有些浏览器给的 mime 不靠谱，例如 .md → application/octet-stream） */
const PLAIN_EXTS = new Set([
    ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".xml", ".yaml", ".yml",
    ".log", ".ini", ".conf", ".js", ".jsx", ".ts", ".tsx", ".py", ".java", ".go",
    ".rs", ".c", ".h", ".cpp", ".cs", ".rb", ".php", ".sh", ".sql", ".html", ".css", ".scss",
]);

// ========== 类型 ==========

export type ExtractSource = "plain" | "pdf" | "docx";

export type ExtractResult =
    | {
        ok: true;
        text: string;
        source: ExtractSource;
        /** 是否因超过 MAX_EXTRACT_CHARS 被截断 */
        truncated: boolean;
        /** PDF 专有 */
        pages?: number;
    }
    | {
        ok: false;
        /** 给人看的原因，会回传到前端提示 */
        reason: string;
        /** 机器可判别的类别，便于前端区分「不支持」和「装了依赖就行」 */
        code: "unsupported" | "missing_dep" | "empty" | "timeout" | "error";
    };

// ========== 类型归一 ==========

function extOf(name: string): string {
    return path.extname(name).toLowerCase();
}

/** 是否纯文本（mime 或扩展名任一命中即可） */
export function isPlainText(mime: string, name: string): boolean {
    if (
        mime.startsWith("text/") ||
        mime.includes("json") ||
        mime.includes("xml") ||
        mime.includes("yaml") ||
        mime.includes("csv") ||
        mime.includes("javascript") ||
        mime.includes("typescript")
    ) {
        return true;
    }
    return PLAIN_EXTS.has(extOf(name));
}

export function isPdf(mime: string, name: string): boolean {
    return mime === "application/pdf" || extOf(name) === ".pdf";
}

export function isDocx(mime: string, name: string): boolean {
    return (
        mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
        extOf(name) === ".docx"
    );
}

/** 这个文件有没有可能抽出文本（上传前/索引前的快速判断，不读文件内容） */
export function isExtractable(mime: string, name: string): boolean {
    return isPlainText(mime, name) || isPdf(mime, name) || isDocx(mime, name);
}

// ========== 工具 ==========

class TimeoutError extends Error {}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            p,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new TimeoutError()), ms);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * 文本归一化。
 * 抽取出来的原始文本往往有大量 \r、连续空行、行尾空格和软连字符，
 * 这些噪声会直接污染切块边界和 FTS 索引，先统一清掉。
 */
export function normalizeText(raw: string): string {
    return raw
        .replace(/\r\n?/g, "\n")
        .replace(/\u00ad/g, "") // 软连字符
        .replace(/\u00a0/g, " ") // 不换行空格
        .replace(/[ \t]+$/gm, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function finish(text: string, source: ExtractSource, pages?: number): ExtractResult {
    const normalized = normalizeText(text);
    if (normalized.length < MIN_USEFUL_CHARS) {
        return {
            ok: false,
            code: "empty",
            reason:
                source === "pdf"
                    ? "该 PDF 没有可提取的文字层（可能是扫描件或纯图片），需要 OCR 才能识别内容"
                    : "文件内容为空或没有可提取的文字",
        };
    }

    const truncated = normalized.length > MAX_EXTRACT_CHARS;
    return {
        ok: true,
        text: truncated ? normalized.slice(0, MAX_EXTRACT_CHARS) : normalized,
        source,
        truncated,
        ...(pages !== undefined ? { pages } : {}),
    };
}

/**
 * 加载可选依赖。
 *
 * 用变量做 specifier 是刻意的：这样 TS 不会在依赖未安装时报「找不到模块」，
 * webpackIgnore 则让打包器原样保留 import 交给 Node 运行时解析。
 * 依赖装好后，可以安全改成顶部静态 import。
 */
async function loadOptional<T>(name: string): Promise<T | null> {
    try {
        return (await import(/* webpackIgnore: true */ name)) as T;
    } catch {
        return null;
    }
}

// ========== 各格式抽取 ==========

type UnpdfModule = {
    getDocumentProxy: (data: Uint8Array) => Promise<unknown>;
    extractText: (
        pdf: unknown,
        opts?: { mergePages?: boolean }
    ) => Promise<{ text: string; totalPages: number }>;
};

type MammothModule = {
    extractRawText: (input: { path: string }) => Promise<{ value: string }>;
};

async function extractPdf(absPath: string): Promise<ExtractResult> {
    const unpdf = await loadOptional<UnpdfModule>("unpdf");
    if (!unpdf?.getDocumentProxy) {
        return {
            ok: false,
            code: "missing_dep",
            reason: "服务端缺少 PDF 解析依赖（unpdf），暂时无法读取 PDF 内容",
        };
    }

    const buf = await readFile(absPath);
    const pdf = await unpdf.getDocumentProxy(new Uint8Array(buf));
    const { text, totalPages } = await unpdf.extractText(pdf, { mergePages: true });
    return finish(text ?? "", "pdf", totalPages);
}

async function extractDocx(absPath: string): Promise<ExtractResult> {
    const mammoth = await loadOptional<MammothModule>("mammoth");
    if (!mammoth?.extractRawText) {
        return {
            ok: false,
            code: "missing_dep",
            reason: "服务端缺少 Word 解析依赖（mammoth），暂时无法读取 .docx 内容",
        };
    }

    const { value } = await mammoth.extractRawText({ path: absPath });
    return finish(value ?? "", "docx");
}

async function extractPlain(absPath: string): Promise<ExtractResult> {
    // 只读前 MAX_EXTRACT_CHARS * 2 字节左右即可，但纯文本上限本就 10MB，直接读更简单
    const raw = await readFile(absPath, "utf-8");
    return finish(raw, "plain");
}

// ========== 对外入口 ==========

/**
 * 把文件抽成纯文本。
 *
 * 绝不抛异常：所有失败都以 { ok: false } 返回，由调用方决定是否降级。
 *
 * @param absPath 绝对路径（必须由调用方先做过归属/越界校验）
 * @param mime    上传时记录的 MIME
 * @param name    原始文件名（用于扩展名兜底判断）
 */
export async function extractToText(
    absPath: string,
    mime: string,
    name: string
): Promise<ExtractResult> {
    let runner: (() => Promise<ExtractResult>) | null = null;

    if (isPdf(mime, name)) runner = () => extractPdf(absPath);
    else if (isDocx(mime, name)) runner = () => extractDocx(absPath);
    else if (isPlainText(mime, name)) runner = () => extractPlain(absPath);

    if (!runner) {
        return {
            ok: false,
            code: "unsupported",
            reason: `暂不支持从 ${mime || name} 中提取文本`,
        };
    }

    try {
        return await withTimeout(runner(), EXTRACT_TIMEOUT_MS);
    } catch (err) {
        if (err instanceof TimeoutError) {
            console.warn(`[rag/extract] 超时: ${name}`);
            return { ok: false, code: "timeout", reason: "文件解析超时，已跳过内容提取" };
        }
        console.error(`[rag/extract] 失败: ${name}`, err);
        return { ok: false, code: "error", reason: "文件解析失败，已跳过内容提取" };
    }
}
