import { tool } from "ai";
import { z } from "zod";
import fs from "fs";
import path from "path";
import { guardProjectPath } from "./pathGuard";

/**
 * 项目文件读写工具。
 *
 * 路径安全统一交给 guardProjectPath：除了「必须在项目目录内」，
 * 还禁止访问 data/（数据库 + 用户附件）、.env*、.git/、*.db 等敏感路径。
 * 用户上传的附件请走 readAttachment 工具，不要用这里的 readFile 去猜路径。
 *
 * 校验失败返回 { error }，而不是 throw —— 工具抛异常会中断整个流式响应，
 * 返回错误对象则模型能看到原因并转述给用户。
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const readFileTool: any = tool({
    description: `读取项目源码文件内容。
禁止访问 data/ 目录、.env 文件和数据库文件。
用户上传的附件请改用 readAttachment 工具。`,
    parameters: z.object({
        filePath: z.string().describe("文件路径，相对于项目根目录，如 'src/app/page.tsx'"),
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    execute: async (input: any) => {
        const filePath = input?.filePath ?? "";
        const guard = guardProjectPath(filePath);
        if (!guard.ok) return { filePath, error: guard.error };

        if (!fs.existsSync(guard.abs)) {
            return { filePath: guard.rel, error: `文件不存在: ${guard.rel}` };
        }
        if (fs.statSync(guard.abs).isDirectory()) {
            return { filePath: guard.rel, error: `这是一个目录，请用 listFiles: ${guard.rel}` };
        }

        const content = fs.readFileSync(guard.abs, "utf-8");
        return { filePath: guard.rel, content: content.substring(0, 5000) }; // 截断
    },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const writeFileTool: any = tool({
    description: `写入或覆盖项目源码文件。用于创建新文件或修改已有文件。
禁止写入 data/ 目录、.env 文件和数据库文件。`,
    parameters: z.object({
        filePath: z.string().describe("文件路径，相对于项目根目录"),
        content: z.string().describe("要写入的完整文件内容"),
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    execute: async (input: any) => {
        const filePath = input?.filePath ?? "";
        const content = input?.content ?? "";

        // 写入同样要守卫：否则模型能覆盖 .env.local 或污染 data/
        const guard = guardProjectPath(filePath);
        if (!guard.ok) return { filePath, error: guard.error };

        const dir = path.dirname(guard.abs);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        fs.writeFileSync(guard.abs, content, "utf-8");
        return { filePath: guard.rel, result: `已写入: ${guard.rel} (${content.length} 字符)` };
    },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const listFilesTool: any = tool({
    description: `列出项目目录下的文件。禁止列出 data/ 等敏感目录。`,
    parameters: z.object({
        dirPath: z.string().optional().describe("目录路径，默认 src/"),
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    execute: async (input: any) => {
        const dirPath = input?.dirPath || "src";
        const guard = guardProjectPath(dirPath);
        if (!guard.ok) return { dirPath, error: guard.error };

        if (!fs.existsSync(guard.abs)) {
            return { dirPath: guard.rel, error: `目录不存在: ${guard.rel}` };
        }

        const files = fs
            .readdirSync(guard.abs, { withFileTypes: true })
            // 列目录时也把禁访项隐藏掉，避免模型看到后反复尝试
            .filter((f) => guardProjectPath(path.join(guard.rel, f.name)).ok)
            .map((f) => (f.isDirectory() ? `${f.name}/` : f.name));

        return { dirPath: guard.rel || ".", files };
    },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const fileTools: Record<string, any> = {
    readFile: readFileTool,
    writeFile: writeFileTool,
    listFiles: listFilesTool,
};
