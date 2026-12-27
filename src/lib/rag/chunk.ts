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
 * ========== 非 Markdown 标题的启发式识别 ==========
 *
 * 为什么需要：PDF / docx 抽出来的是连续纯文本，一个 `#` 都没有。
 * 走原来的逻辑整篇会退化成**一个无标题 section**，headingPath 入库变 NULL，
 * 连带削弱四处：embedding 输入前缀、rerank 评分文本前缀、FTS5 的
 * heading_path 列（BM25 权重 0.5）、子串检索的 LIKE 匹配。
 * 也就是说，不识别标题 = 检索链路少两路信号 + 来源无法定位到章节。
 *
 * ⚠️ **只在整篇没有任何 ATX 标题时才启用**。这条隔离是硬性的：
 * 现有 Markdown 语料和 77 条 Golden Set 的基线全部建立在 ATX 路径上，
 * 启发式一旦掺进去，hit@1 97.7% 这个数就不可信了。
 * 混合文档（既有 # 又有「第X章」）走纯 ATX —— 行为可预测比多识别几个重要。
 *
 * 为什么不识别「居中大字号」这类：需要 PDF 的字号信息，
 * 而 unpdf 的 mergePages 输出里已经没有了。
 * 克制比覆盖率重要 —— 误判一个标题会把它后面所有正文都挂到错误的路径上。
 *
 * ========== 实测收益（scripts/rag-pdf-ab.ts，test 集）==========
 *
 * 把 4 份 Markdown 语料剥掉 `#` 当作 PDF 抽取结果，三组对照：
 *
 *     配置                  带路径块   hit@1    Δ vs A
 *     A Markdown 原版       59/59      97.7%      基准
 *     B 纯文本 无识别       0/46        0.0%     -97.7   ← 见下，不可采信
 *     C 纯文本 有识别       57/57      93.2%      -4.5
 *
 * ⚠️ B 组的 0.0% 是**测量口径失效**，不是检索能力为零：评测的命中判定是
 * `headingPath.includes(expect)`，headingPath 全空则分子恒为 0。
 * 所以 B→C 那 +93.2pt 里绝大部分是"评测终于能判了"。唯一能引用的是 C−A。
 *
 * 只做带编号识别时残差是 **-22.7pt**，加上无编号标题识别后收窄到 **-4.5pt**
 * （≈2 条 case，噪声带 2.3pt），hit@3 和拒答率已完全追平 Markdown。
 * 那 22.7pt 全部来自 FAQ 那份口语化文档 —— 它的标题是「请假怎么请」
 * 这种大白话，15 个 section 会整篇塌成 1 个。正式文档（带章条编号）
 * 几乎不受影响，10/10、10/10、7/7 的 section 数一个没丢。
 */

/** 中文数字 + 阿拉伯数字，覆盖「第十二章」「第3章」两种写法 */
const CN_NUM = "[一二三四五六七八九十百千零〇\\d]+";

/**
 * 标题模式表，按层级归一。
 *
 * level 的设定遵循中文公文惯例：章/编/部分 > 节 > 条。
 * 数字编号（1.2.3）的 level 由点的数量决定，单独处理。
 */
const PLAIN_HEADING_RULES: Array<{ re: RegExp; level: number }> = [
    { re: new RegExp(`^第\\s*${CN_NUM}\\s*(?:章|编|部分)(?:\\s+|\\s*$|[:：、.]\\s*)(.*)$`), level: 1 },
    { re: new RegExp(`^第\\s*${CN_NUM}\\s*节(?:\\s+|\\s*$|[:：、.]\\s*)(.*)$`), level: 2 },
    { re: new RegExp(`^第\\s*${CN_NUM}\\s*条(?:\\s+|\\s*$|[:：、.]\\s*)(.*)$`), level: 3 },
    // 附录 / 附件，按一级处理
    { re: /^(?:附录|附件)\s*[A-Za-z\d一二三四五六七八九十]*(?:\s+|\s*$|[:：、.]\s*)(.*)$/, level: 1 },
];

/** 纯数字编号标题：1 / 1.1 / 1.1.1 ，后面必须跟标题文字 */
const NUMERIC_HEADING_RE = /^(\d+(?:\.\d+){0,4})\.?\s+(\S.*)$/;

/** 标题行的长度上限。超过这个长度的基本是正文，不是标题。 */
const MAX_HEADING_CHARS = 50;

/**
 * 判断一行**不可能**是标题。
 *
 * 这些排除规则比识别规则更重要 —— 漏识别一个标题只是少一层路径，
 * 误识别一个正文句子会把它之后的所有内容都挂到错误的章节下面。
 */
function looksLikeBody(line: string): boolean {
    // 1. 太长
    if (line.length > MAX_HEADING_CHARS) return true;
    // 2. 以句末标点收尾 —— 标题通常不带句号
    if (/[。！？；，,;]$/.test(line)) return true;
    // 3. 目录行：结尾是「……12」「....12」「 12」这种页码
    if (/[.．·…]{2,}\s*\d+$/.test(line)) return true;
    // 4. 含有多个句末标点 —— 是个完整句子
    if ((line.match(/[。！？]/g) ?? []).length >= 1) return true;
    return false;
}

/**
 * 无编号标题的长度上限。
 *
 * 比 MAX_HEADING_CHARS 更严：无编号标题只能靠"短"来和正文区分，
 * 放宽到 50 会把大量短句子一起吃进来。
 */
const MAX_BARE_HEADING_CHARS = 30;

/**
 * 判断一行是不是「无编号标题」——靠排版结构而非文字特征。
 *
 * 为什么需要它：实测发现正式文档（带「第X章」「2.1」编号）几乎不丢标题，
 * 但口语化文档（FAQ 那种「请假怎么请」「加班和调休怎么算」）会**整篇塌成
 * 一个 section**，实测代价 22.7pt。这类标题没有任何文字特征可抓，
 * 只能靠排版：短、独占一行、前后是空行、后面紧跟正文。
 *
 * ⚠️ 这是本文件里**误判风险最高**的一条规则。PDF 里的页眉、页脚、
 * 表格单元格、日期、签名行全都符合"短行独立成段"。所以它：
 *   · 条件比其他规则严得多（长度 30、必须前后空行、必须后接正文）
 *   · 显式排除页码、列表符号、纯英文大写行
 *   · 可以被 plainHeadings=false 整体关掉，便于 A/B 验证它值不值
 */
function looksLikeBareHeading(line: string, prev: string, next: string): boolean {
    if (line.length > MAX_BARE_HEADING_CHARS) return false;
    // 必须独占一段：上一行为空
    if (prev.trim() !== "") return false;
    // 后面必须跟着内容（可能隔一个空行），纯粹孤立的短行多半是页眉页脚
    if (next.trim() === "" && next !== "") return false;
    // 任何句末/从句标点都排除。
    // 冒号必须在列表里：自检抓到「来晚了的话：15 分钟以内算迟到」被误判，
    // 而「XXX：」正是中文正文最常见的起手式，比句号还高频。
    // 注意顿号（、）也要排除，它只出现在并列的正文里。
    if (/[。！？；，,;.!?：:、]/.test(line)) return false;
    // 页码、纯数字、纯符号
    if (/^[\d\s.\-—_·]+$/.test(line)) return false;
    // 列表项符号
    if (/^[•·◦▪○●*\-+>]/.test(line)) return false;
    // 纯英文大写（常见页眉形态），中文标题不受影响
    if (/^[A-Z\s\d]+$/.test(line)) return false;
    // 必须含中文或字母，排除表格里的纯符号单元格
    if (!/[\u4e00-\u9fa5A-Za-z]/.test(line)) return false;
    return true;
}

/**
 * 识别一行是不是非 Markdown 标题。
 *
 * 导出是为了能单独测 —— 这个函数的误判代价很高，必须有独立的用例覆盖。
 *
 * `ctx` 提供上下文行时，才会启用无编号标题识别（它必须看排版才能判）。
 * 不提供时只做基于文字特征的判断，便于单行单测。
 *
 * 返回 `relative: true` 表示"这是个无编号标题，层级由调用方根据
 * 当前编号深度决定" —— 它自己没有任何层级信息。
 */
export function detectPlainHeading(
    rawLine: string,
    ctx?: { prev: string; next: string }
): { level: number; title: string; relative?: boolean } | null {
    const line = rawLine.trim();
    if (!line || looksLikeBody(line)) return null;

    for (const { re, level } of PLAIN_HEADING_RULES) {
        const m = re.exec(line);
        if (m) {
            // 「第三章 考勤管理」→ 标题取整行（保留编号，便于用户核对原文位置）
            return { level, title: line };
        }
    }

    const num = NUMERIC_HEADING_RE.exec(line);
    if (num) {
        const depth = num[1].split(".").length;
        // 单级数字编号（「1 填写申请单」）一律不认。
        //
        // 自检抓出来的坑：我原本的防御是"标题文字不含空格才认"，方向就错了 ——
        // 「1 填写申请单并提交直属领导审批」恰好不含空格，照样蒙混过关。
        // 根因是单级编号本身就无法和有序列表区分：两者形态完全一样，
        // 没有任何局部特征能分开。既然分不开，就全部当列表项放过 ——
        // 漏掉一个真标题只是少一层路径，认错一个会带偏它之后的整篇结构。
        // 真正的章节标题在中文文档里几乎都带「第X章」或多级编号，损失很小。
        if (depth === 1) return null;
        // 1.1 → level 2，1.1.1 → level 3
        return { level: Math.min(depth, 6), title: line };
    }

    // 最后才试无编号标题：它最不可靠，必须让所有带编号的规则先匹配
    if (ctx && looksLikeBareHeading(line, ctx.prev, ctx.next)) {
        return { level: 1, title: line, relative: true };
    }

    return null;
}

/**
 * 按标题层级切分。
 *
 * 维护一个标题栈：遇到 h2 就把栈截断到 1 层再压入，
 * 于是任意时刻栈里就是当前位置的完整标题路径。
 */
export function splitByHeadings(text: string, plainHeadings = true): Section[] {
    const lines = text.split("\n");

    // 先探一遍有没有 ATX 标题。有就只走 Markdown 路径，
    // 启发式一行都不掺 —— 理由见 PLAIN_HEADING_RULES 上的说明。
    const hasAtx = lines.some((l) => HEADING_RE.test(l));
    type Detected = { level: number; title: string; relative?: boolean } | null;
    type Ctx = { prev: string; next: string };

    const atxDetect = (line: string): Detected => {
        const m = HEADING_RE.exec(line);
        return m ? { level: m[1].length, title: m[2].trim() } : null;
    };
    // plainHeadings=false 是给 A/B 对照用的：关掉启发式就能复现"修复前"的行为，
    // 从而量化出标题识别到底值多少。消融实验必须能把变量关掉才叫消融。
    const detect: (line: string, ctx: Ctx) => Detected = hasAtx
        ? atxDetect
        : plainHeadings
          ? (line, ctx) => detectPlainHeading(line, ctx)
          : () => null;

    const sections: Section[] = [];
    const stack: string[] = [];
    let buffer: string[] = [];
    /**
     * 当前栈里被**带编号**标题占据的深度。
     *
     * 无编号标题自己没有层级信息，只能挂在"最后一个带编号标题"的下一层。
     * 用这个变量而不是 stack.length，是为了让**连续的无编号标题保持同级** ——
     * 否则「我第一天应该做什么」会把「试用期有多久」吸成自己的子节点，
     * 整篇 FAQ 会退化成一条单向链。
     */
    let numberedDepth = 0;

    const flush = () => {
        const body = buffer.join("\n").trim();
        if (body) sections.push({ headingPath: stack.join(" > "), body });
        buffer = [];
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const h = detect(line, {
            prev: i > 0 ? lines[i - 1] : "",
            next: i + 1 < lines.length ? lines[i + 1] : "",
        });
        if (!h) {
            buffer.push(line);
            continue;
        }

        // 无编号标题：层级随当前编号深度走，彼此平级
        const level = h.relative ? numberedDepth + 1 : h.level;
        if (!h.relative) numberedDepth = h.level;

        // 标题本身不进正文，但要先把上一段收尾
        flush();
        stack.length = Math.min(stack.length, level - 1);
        stack[level - 1] = h.title;
        // 中间层级缺失时（h1 直接跳 h3）补空位，避免 undefined 进 join
        for (let j = 0; j < stack.length; j++) if (!stack[j]) stack[j] = "";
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
    opts?: {
        childSize?: number;
        childOverlap?: number;
        parentSize?: number;
        /** 关掉非 Markdown 标题识别，仅用于 A/B 对照 */
        plainHeadings?: boolean;
    }
): Chunk[] {
    const childSize = opts?.childSize ?? CHILD_SIZE;
    const childOverlap = opts?.childOverlap ?? CHILD_OVERLAP;
    const parentSize = opts?.parentSize ?? PARENT_SIZE;

    const chunks: Chunk[] = [];
    let index = 0;

    outer: for (const section of splitByHeadings(text, opts?.plainHeadings ?? true)) {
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
