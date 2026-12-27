/**
 * 副作用模块：加载 .env.local 到 process.env。
 *
 * 为什么要单独成文件，而不是在脚本里写个 IIFE：
 * ESM 的 import 语句会被**提升**到模块顶部求值，写在 import 之间的普通
 * 语句实际上在所有 import 之后才执行。所以这段代码必须自己是一个 import，
 * 并且放在 import 列表的第一行 —— ESM 保证 import 的求值顺序和书写顺序一致。
 *
 * Next.js 会自动加载 .env.local，独立脚本（tsx）不会。
 */
import fs from "fs";
import path from "path";

const envPath = path.join(process.cwd(), ".env.local");

if (fs.existsSync(envPath)) {
    for (const raw of fs.readFileSync(envPath, "utf-8").split("\n")) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;

        const eq = line.indexOf("=");
        if (eq <= 0) continue;

        const key = line.slice(0, eq).trim();
        // 外部显式指定的优先，方便临时覆盖做对比实验
        if (process.env[key] !== undefined) continue;

        let value = line.slice(eq + 1).trim();
        if (
            (value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))
        ) {
            value = value.slice(1, -1);
        }
        process.env[key] = value;
    }
}
