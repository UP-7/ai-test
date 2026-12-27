/**
 * 文本切块（RAG 阶段 2）
 *
 * 策略 = 结构化切分 + 递归切分 + 父子块（small-to-big）：
 *
 * 1. **结构化**：先按 Markdown 标题层级把文档拆成 section，
 *    每个 section 带 headingPath（如「第三章 > 3.2 退款规则」）。
 *    这一步决定了检索质量的下限 —— 跨章节的块几乎必然语义混杂。
 *
 * 2. **递归**：section 太大时按「段落 → 换行 → 句末标点 → 逗号 → 空格 → 硬切」
 *    逐级降级切分，保证尽量不在句子中间断开。
 *
 * 3. **父子块**：检索用的是小块（精准命中），喂给模型的是它所属的大块
 *    （上下文完整）。小块只负责"被搜到"，大块负责"被读懂"。
 */

// ========== 参数 ==========

/** 子块目标长度（检索单元）。中文 1 字 ≈ 1 token 量级，500 字约等于 1~2 段。 */
export const CHILD_SIZE = 500;

/** 子块重叠长度，防止答案正好跨在切口上 */
export const CHILD_OVERLAP = 80;

/** 父块目标长度（喂给模型的上下文单元） */
export const PARENT_SIZE = 1600;

/** 小于这个长度的块直接丢弃（标题残片、页码之类的噪声） */
const MIN_CHUNK_CHARS = 8;

/** 单个文件最多生成的子块数，防止超大文档把库写爆 */
export const MAX_CHUNKS_PER_FILE = 600;

/** 递归切分的分隔符，按「语义完整度」从高到低排列 */
const SEPARATORS = [
    "\n\n",   // 段落
    "\n",     // 行
    "。", "！", "？", "；", "…",  // 中文句末
    ". ", "! ", "? ", "; ",      // 英文句末
    "，", ", ",                  // 从句
    " ",                         // 词
    "",                          // 硬切（兜底）
];

// ========== 类型 ==========

export interface Chunk {
    /** 在文件内的顺序号，从 0 开始 */
    index: number;
    /** 标题路径，无标题结构时为空串 */
    headingPath: string;
    /** 子块内容（检索单元） */
    content: string;
    /** 所属父块内容（上下文单元）；与 content 相同时存空串以省空间 */
    parentContent: string;
}

interface Section {
    headingPath: string;
    body: string;
}

// ========== 结构化切分 ==========

/** Markdown ATX 标题：# ~ ###### */
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;

/**
 * 按标题层级切分。
 *
 * 维护一个标题栈：遇到 h2 就把栈截断到 1 层再压入，
 * 于是任意时刻栈里就是当前位置的完整标题路径。
 */
export function splitByHeadings(text: string): Section[] {
    const lines = text.split("\n");
    const sections: Section[] = [];
    const stack: string[] = [];
    let buffer: string[] = [];

    const flush = () => {
        const body = buffer.join("\n").trim();
        if (body) sections.push({ headingPath: stack.join(" > "), body });
        buffer = [];
    };

    for (const line of lines) {
        const m = HEADING_RE.exec(line);
        if (!m) {
            buffer.push(line);
            continue;
        }

        // 标题本身不进正文，但要先把上一段收尾
        flush();
        const level = m[1].length;
        stack.length = Math.min(stack.length, level - 1);
        stack[level - 1] = m[2].trim();
        // 中间层级缺失时（h1 直接跳 h3）补空位，避免 undefined 进 join
        for (let i = 0; i < stack.length; i++) if (!stack[i]) stack[i] = "";
    }
    flush();

    // 整篇没有标题 → 一个无标题 section
    if (sections.length === 0) {
        const body = text.trim();
        if (body) sections.push({ headingPath: "", body });
    }
    return sections;
}

// ========== 递归切分 ==========

/**
 * 把文本按分隔符拆成「原子片段」，保留分隔符本身（否则重组后标点会丢）。
 */
function splitKeepSep(text: string, sep: string): string[] {
    const parts = text.split(sep);
    const out: string[] = [];
    for (let i = 0; i < parts.length; i++) {
        const piece = i < parts.length - 1 ? parts[i] + sep : parts[i];
        if (piece.length > 0) out.push(piece);
    }
    return out;
}

/**
 * 把原子片段合并成接近 size 的块，块间保留 overlap 字符的重叠。
 *
 * 重叠的实现方式是「回退窗口」：输出一块后，不是清空缓冲区，
 * 而是从头部弹出片段直到剩余长度 <= overlap，剩下的作为下一块的开头。
 */
function mergeWithOverlap(pieces: string[], size: number, overlap: number): string[] {
    const out: string[] = [];
    let buf: string[] = [];
    let bufLen = 0;

    for (const piece of pieces) {
        if (bufLen + piece.length > size && buf.length > 0) {
            out.push(buf.join(""));

            if (overlap <= 0) {
                buf = [];
                bufLen = 0;
            } else {
                while (buf.length > 0 && bufLen > overlap) {
                    bufLen -= buf[0].length;
                    buf.shift();
                }
                // 单个片段本身就超过 overlap 时上面会把它留下，这里兜底防死循环
                if (bufLen > size) {
                    buf = [];
                    bufLen = 0;
                }
            }
        }
        buf.push(piece);
        bufLen += piece.length;
    }

    if (buf.length > 0) out.push(buf.join(""));
    return out;
}

/**
 * 递归切分：优先用语义完整度最高、且文本中真实存在的分隔符。
 * 切完仍有超长片段时，用下一级分隔符继续切。
 */
export function recursiveSplit(
    text: string,
    size: number,
    overlap: number,
    separators: string[] = SEPARATORS
): string[] {
    if (text.length <= size) {
        const t = text.trim();
        return t ? [t] : [];
    }

    const sepIdx = separators.findIndex((s) => s === "" || text.includes(s));
    const sep = sepIdx >= 0 ? separators[sepIdx] : "";
    const rest = sepIdx >= 0 ? separators.slice(sepIdx + 1) : [];

    // 兜底层：文本里一个分隔符都没有（例如一整段无标点的中文），
    // 直接按定长滑窗硬切。不能走 split("")，10 万字会变成 10 万个元素的数组。
    if (sep === "") {
        const out: string[] = [];
        const step = Math.max(1, size - overlap);
        for (let i = 0; i < text.length; i += step) {
            const piece = text.slice(i, i + size).trim();
            if (piece) out.push(piece);
            if (i + size >= text.length) break;
        }
        return out;
    }

    const atoms: string[] = [];
    for (const piece of splitKeepSep(text, sep)) {
        if (piece.length > size && rest.length > 0) {
            // 这个片段自己还太长（比如一个没有标点的超长段落）→ 降级再切
            atoms.push(...recursiveSplit(piece, size, 0, rest));
        } else {
            atoms.push(piece);
        }
    }

    return mergeWithOverlap(atoms, size, overlap)
        .map((s) => s.trim())
        .filter(Boolean);
}

// ========== 对外入口 ==========

/**
 * 把整篇文本切成带标题路径和父块的子块列表。
 *
 * @param text 已归一化的纯文本（见 extract.normalizeText）
 */
export function chunkText(
    text: string,
    opts?: { childSize?: number; childOverlap?: number; parentSize?: number }
): Chunk[] {
    const childSize = opts?.childSize ?? CHILD_SIZE;
    const childOverlap = opts?.childOverlap ?? CHILD_OVERLAP;
    const parentSize = opts?.parentSize ?? PARENT_SIZE;

    const chunks: Chunk[] = [];
    let index = 0;

    outer: for (const section of splitByHeadings(text)) {
        // 父块不重叠：它只是上下文容器，重叠会让返回给模型的内容大量重复
        const parents = recursiveSplit(section.body, parentSize, 0);

        for (const parent of parents) {
            const children = recursiveSplit(parent, childSize, childOverlap);

            for (const child of children) {
                if (child.length < MIN_CHUNK_CHARS) continue;

                chunks.push({
                    index: index++,
                    headingPath: section.headingPath,
                    content: child,
                    // 父块等于子块时不重复存储
                    parentContent: parent === child ? "" : parent,
                });

                if (chunks.length >= MAX_CHUNKS_PER_FILE) break outer;
            }
        }
    }

    return chunks;
}

/**
 * 块的展示文本：带上标题路径，让模型知道这段话出自文档的哪一节。
 * 检索结果拼 prompt 时用。
 */
export function formatChunkForPrompt(c: {
    fileName: string;
    headingPath: string | null;
    content: string;
    parentContent: string | null;
}): string {
    const where = c.headingPath ? `${c.fileName} › ${c.headingPath}` : c.fileName;
    const body = c.parentContent && c.parentContent.length > 0 ? c.parentContent : c.content;
    return `【${where}】\n${body}`;
}
