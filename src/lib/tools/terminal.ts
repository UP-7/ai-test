import { tool } from "ai";
import { z } from "zod";
import { execSync } from "child_process";

/**
 * 终端命令工具。
 *
 * 安全模型是三层，缺一不可：
 * 1. 可执行程序白名单 —— 挡住 node -e / python -c 这类"用解释器绕过一切限制"
 * 2. 危险操作黑名单   —— 挡住 rm -rf、sudo、重定向写文件、反引号/管道套娃
 * 3. 敏感路径黑名单   —— 挡住 cat .env.local、cat data/chat.db
 *
 * 只靠黑名单是不够的：`node -e "require('fs').readFileSync('.env.local')"`
 * 不含任何危险关键词，却能读走所有密钥。所以白名单是第一道也是最关键的一道。
 */

/** 允许执行的程序（命令首个词） */
const ALLOWED_BIN = new Set([
    "npm", "pnpm", "npx", "yarn",
    "git",
    "ls", "cat", "head", "tail", "wc", "grep", "find", "echo", "pwd", "which",
    "tsc", "eslint", "jest", "vitest",
]);

/** 危险操作模式 */
const DANGEROUS_PATTERNS: RegExp[] = [
    /\brm\s+-[rf]/i,                    // rm -rf / rm -f
    /\b(sudo|su)\b/i,
    /\b(curl|wget|nc|ncat|telnet|ssh|scp)\b/i,  // 外联，防数据外传
    /\b(shutdown|reboot|halt|mkfs|fdisk)\b/i,
    /\bdd\s+if=/i,
    /\b(chmod|chown)\b/i,
    /\b(node|python|python3|ruby|perl|php|bash|sh|zsh)\s+-/i, // 解释器执行内联代码
    /\b(eval|exec)\b/i,
    />{1,2}/,                           // 输出重定向写文件
    /[`$]\(/,                           // 命令替换 `cmd` / $(cmd)
    /\|\s*(sh|bash|zsh|node|python)/i,  // 管道进解释器
];

/** 敏感路径（出现在命令任意位置即拒绝） */
const SENSITIVE_PATH_PATTERNS: RegExp[] = [
    /\.env/i,
    /\bdata\//i,                        // 数据库 + 所有用户上传的附件
    /\.(db|sqlite|sqlite3|key|pem|p12|pfx)\b/i,
    /\.git\//i,
    /\bid_rsa\b/i,
];

type CheckResult = { ok: true } | { ok: false; error: string };

/** 命令安全检查 */
function checkCommand(command: string): CheckResult {
    const cmd = command.trim();
    if (!cmd) return { ok: false, error: "命令不能为空" };

    // 多条命令拼接（; && ||）：逐条都要过检查，否则 "ls && cat .env" 会漏
    const segments = cmd.split(/;|&&|\|\|/).map((s) => s.trim()).filter(Boolean);
    if (segments.length > 1) {
        for (const seg of segments) {
            const r = checkCommand(seg);
            if (!r.ok) return r;
        }
        return { ok: true };
    }

    for (const re of DANGEROUS_PATTERNS) {
        if (re.test(cmd)) {
            return { ok: false, error: `禁止执行危险命令（匹配规则 ${re.source}）` };
        }
    }

    for (const re of SENSITIVE_PATH_PATTERNS) {
        if (re.test(cmd)) {
            return {
                ok: false,
                error: "禁止访问敏感路径（.env / data/ / 数据库 / 密钥文件）。用户上传的附件请用 readAttachment 工具",
            };
        }
    }

    const bin = cmd.split(/\s+/)[0];
    if (!ALLOWED_BIN.has(bin)) {
        return {
            ok: false,
            error: `不允许执行 ${bin}，仅支持: ${Array.from(ALLOWED_BIN).join(", ")}`,
        };
    }

    return { ok: true };
}

/**
 * 执行终端命令，返回输出。5 秒超时，1MB 输出限制。
 */
function runCommand(command: string): string {
    try {
        return execSync(command, {
            cwd: process.cwd(),
            encoding: "utf-8",
            timeout: 5000,
            maxBuffer: 1024 * 1024,
        }).trim();
    } catch (e) {
        const err = e as { stdout?: Buffer; stderr?: Buffer; message: string };
        // 即使命令失败，也可能有 stdout（如 lint 错误）
        const stdout = err.stdout?.toString().trim() || "";
        const stderr = err.stderr?.toString().trim() || "";
        return stdout || stderr || err.message;
    }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const terminalTool: any = tool({
    description: `在项目根目录执行终端命令。常用：
- npm run lint / npm run build: 代码检查与构建
- git status / git diff / git log: 查看仓库状态
- ls / cat / grep / find: 查看项目源码
限制：仅允许白名单程序；禁止 rm -rf、sudo、外联命令、解释器内联代码（node -e 等）、
输出重定向，以及访问 .env / data/ / 数据库 / 密钥文件。`,
    parameters: z.object({
        command: z.string().describe("要执行的命令，如 'npm run lint'"),
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    execute: async (input: any) => {
        const command: string = input?.command ?? "";

        const check = checkCommand(command);
        if (!check.ok) {
            console.warn(`[terminal] 拒绝: ${command} —— ${check.error}`);
            return { command, error: check.error };
        }

        console.log(`[terminal] 执行: ${command}`);
        const output = runCommand(command);
        console.log(`[terminal] 输出: ${output.substring(0, 200)}`);

        return { command, output: output.substring(0, 4000) }; // 截断，防止 token 溢出
    },
});
