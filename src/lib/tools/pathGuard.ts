import path from "path";

/**
 * 项目文件访问的共享路径守卫。
 *
 * 原来的实现只判断「路径在项目目录内」，而 data/（SQLite 数据库 + 所有用户上传的附件）
 * 和 .env.local 恰好都在项目目录内，等于没限制。这里加上 denylist + 真实边界校验。
 *
 * 三件事必须同时成立：
 * 1. resolve 之后仍在项目目录内（挡住 ../ 穿越）
 * 2. 不在禁访目录下（data/、.git/、node_modules/、.next/）
 * 3. 文件名不是敏感配置（.env*、*.db、*.key 等）
 */

export const PROJECT_ROOT = process.cwd();

/** 禁止访问的顶层目录 */
const DENY_TOP_DIRS = new Set(["data", ".git", "node_modules", ".next"]);

/** 禁止访问的文件名模式 */
const DENY_NAME_PATTERNS: RegExp[] = [
    /^\.env/i,
    /\.(db|sqlite|sqlite3|key|pem|p12|pfx|crt)$/i,
];

export type PathGuardResult =
    | { ok: true; abs: string; rel: string }
    | { ok: false; error: string };

/**
 * 校验一个「相对项目根目录」的路径是否允许模型访问。
 *
 * @param input 用户/模型给出的路径，如 "src/app/page.tsx" 或 "./src/../src/lib/db.ts"
 */
export function guardProjectPath(input: unknown): PathGuardResult {
    if (typeof input !== "string" || input.trim() === "") {
        return { ok: false, error: "路径不能为空" };
    }

    const abs = path.resolve(PROJECT_ROOT, input);

    // ① 必须仍在项目目录内。
    //    加 path.sep 是必要的：只写 startsWith(PROJECT_ROOT) 会让
    //    /Users/x/my-app-evil 这种同前缀的兄弟目录通过检查。
    if (abs !== PROJECT_ROOT && !abs.startsWith(PROJECT_ROOT + path.sep)) {
        return { ok: false, error: `禁止访问项目目录外的路径: ${input}` };
    }

    const rel = path.relative(PROJECT_ROOT, abs).split(path.sep).join("/");

    // 项目根目录本身允许（listFiles 需要），但没有文件名可检查
    if (rel === "") return { ok: true, abs, rel };

    const segments = rel.split("/");

    // ② 顶层目录 denylist
    if (DENY_TOP_DIRS.has(segments[0])) {
        return {
            ok: false,
            error: `禁止访问 ${segments[0]}/ 目录（含数据库与用户上传的附件）`,
        };
    }

    // ③ 任意层级的 .env 文件
    if (segments.some((s) => /^\.env/i.test(s))) {
        return { ok: false, error: "禁止访问环境变量文件" };
    }

    // ④ 敏感扩展名（只看文件名，避免把 src/db.ts 误判）
    const base = segments[segments.length - 1] ?? "";
    if (DENY_NAME_PATTERNS.some((re) => re.test(base))) {
        return { ok: false, error: `禁止访问敏感文件: ${base}` };
    }

    return { ok: true, abs, rel };
}
