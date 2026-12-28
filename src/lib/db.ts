/**
 * SQLite 数据层 - 三张表：users / sessions / messages
 * 用原生 better-sqlite3 同步 API，Next.js server 侧使用。
 */
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import type { UIMessage } from 'ai';

// ---------- 初始化 ----------

const DB_DIR = path.join(process.cwd(), 'data');
const DB_PATH = path.join(DB_DIR, 'chat.db');

if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });

// 用 globalThis 缓存，防止 Next.js dev 热重载重复打开
declare global {
    var __chatDb: Database.Database | undefined;
}

const db =
    globalThis.__chatDb ??
    (() => {
        const instance = new Database(DB_PATH);
        instance.pragma('journal_mode = WAL');
        instance.pragma('foreign_keys = ON');

        instance.exec(`
            CREATE TABLE IF NOT EXISTS users (
                id            TEXT PRIMARY KEY CHECK(length(id) > 0),
                username      TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                created_at    INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                id         TEXT PRIMARY KEY CHECK(length(id) > 0),
                user_id    TEXT NOT NULL CHECK(length(user_id) > 0),
                title      TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_sessions_user_updated
                ON sessions(user_id, updated_at DESC);

            CREATE TABLE IF NOT EXISTS messages (
                id         TEXT PRIMARY KEY CHECK(length(id) > 0),
                session_id TEXT NOT NULL CHECK(length(session_id) > 0),
                role       TEXT NOT NULL,
                parts      TEXT NOT NULL,
                metadata   TEXT,
                created_at INTEGER NOT NULL,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_messages_session
                ON messages(session_id, created_at);
        `);

        // ---------- 迁移：给已存在的旧表补上 CHECK(length(id) > 0) ----------
        // SQLite 不支持 ALTER TABLE ADD CONSTRAINT，只能建新表 → 拷贝 → 换名。
        // 用 sqlite_master.sql 中是否含 'CHECK(length(id)' 作为幂等判据。
        migrateAddIdCheck(instance);

        // ---------- 迁移：给 messages 补 metadata 列（附件元数据等） ----------
        migrateAddMessageMetadata(instance);

        return instance;
    })();

/**
 * 一次性迁移：给旧库的 users/sessions/messages 表补上 id CHECK 约束。
 * 已带约束时直接跳过；不会重复执行。
 */
function migrateAddIdCheck(instance: Database.Database): void {
    const tables: Array<{
        name: string;
        newSql: string;
        columns: string;
    }> = [
        {
            name: 'users',
            newSql: `CREATE TABLE users_new (
                id            TEXT PRIMARY KEY CHECK(length(id) > 0),
                username      TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                created_at    INTEGER NOT NULL
            )`,
            columns: 'id, username, password_hash, created_at',
        },
        {
            name: 'sessions',
            newSql: `CREATE TABLE sessions_new (
                id         TEXT PRIMARY KEY CHECK(length(id) > 0),
                user_id    TEXT NOT NULL CHECK(length(user_id) > 0),
                title      TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            )`,
            columns: 'id, user_id, title, created_at, updated_at',
        },
        {
            name: 'messages',
            newSql: `CREATE TABLE messages_new (
                id         TEXT PRIMARY KEY CHECK(length(id) > 0),
                session_id TEXT NOT NULL CHECK(length(session_id) > 0),
                role       TEXT NOT NULL,
                parts      TEXT NOT NULL,
                metadata   TEXT,
                created_at INTEGER NOT NULL,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            )`,
            columns: 'id, session_id, role, parts, created_at',
        },
    ];

    for (const t of tables) {
        const row = instance
            .prepare(
                `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`
            )
            .get(t.name) as { sql: string } | undefined;

        // 表不存在（首次运行），CREATE TABLE IF NOT EXISTS 已经建好带 CHECK 的表，跳过。
        if (!row) continue;
        // 已含 CHECK(length(id)，说明是新建或已迁移过，跳过。
        if (row.sql.includes('CHECK(length(id)')) continue;

        // 迁移前先清一遍脏数据，避免拷贝时被 CHECK 拒。
        instance.exec(`DELETE FROM ${t.name} WHERE id IS NULL OR length(id) = 0;`);

        const tx = instance.transaction(() => {
            instance.exec(t.newSql);
            instance.exec(
                `INSERT INTO ${t.name}_new (${t.columns}) SELECT ${t.columns} FROM ${t.name};`
            );
            instance.exec(`DROP TABLE ${t.name};`);
            instance.exec(`ALTER TABLE ${t.name}_new RENAME TO ${t.name};`);
        });
        tx();
    }

    // 索引在 DROP TABLE 时会一起消失，重建一遍（IF NOT EXISTS 幂等）。
    instance.exec(`
        CREATE INDEX IF NOT EXISTS idx_sessions_user_updated
            ON sessions(user_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_messages_session
            ON messages(session_id, created_at);
    `);
}

/**
 * 一次性迁移：给 messages 表补 metadata 列。
 * SQLite 支持 ADD COLUMN，用 PRAGMA table_info 判断是否已有该列，幂等。
 */
function migrateAddMessageMetadata(instance: Database.Database): void {
    const cols = instance.prepare(`PRAGMA table_info(messages)`).all() as {
        name: string;
    }[];
    if (cols.some((c) => c.name === 'metadata')) return;
    instance.exec(`ALTER TABLE messages ADD COLUMN metadata TEXT;`);
}

/**
 * RAG 知识库表：chunks（切块正文）+ chunks_fts（FTS5 全文索引）。
 *
 * 放在 IIFE 外部、模块级执行：全部语句幂等，dev 热重载复用缓存连接时
 * 也能补建缺失的表，不会因为连接被缓存而跳过迁移。
 *
 * 几个关键决策：
 * - session_id 允许为 NULL：上传时还不知道属于哪个会话，由 chat API 首次
 *   使用时回填。顺带让 `session_id IS NULL` 成为「孤儿块」的判据。
 * - FTS5 用 external content（content='chunks'）：正文只存一份，索引表只存
 *   倒排数据，省一半空间；代价是必须自己写三个触发器维护同步。
 * - tokenize='trigram'：默认分词器不切中文，整段中文会被当成一个 token，
 *   导致任何中文查询都搜不到。trigram 按 3 字滑窗建索引，代价是索引膨胀
 *   3~5 倍、且查询词必须 >= 3 个字符。
 */
function ensureChunkTables(instance: Database.Database): void {
    instance.exec(`
        CREATE TABLE IF NOT EXISTS chunks (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id        TEXT    NOT NULL CHECK(length(user_id) > 0),
            session_id     TEXT,
            file_id        TEXT    NOT NULL CHECK(length(file_id) > 0),
            file_name      TEXT    NOT NULL,
            chunk_index    INTEGER NOT NULL,
            heading_path   TEXT,
            content        TEXT    NOT NULL,
            parent_content TEXT,
            created_at     INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_chunks_user_file
            ON chunks(user_id, file_id);
        CREATE INDEX IF NOT EXISTS idx_chunks_user_session
            ON chunks(user_id, session_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_chunks_file_index
            ON chunks(file_id, chunk_index);
    `);

    // FTS5 可能在某些 better-sqlite3 构建里缺失，失败时降级为「无全文检索」
    try {
        instance.exec(`
            CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
                content,
                heading_path,
                content='chunks',
                content_rowid='id',
                tokenize='trigram'
            );

            CREATE TRIGGER IF NOT EXISTS chunks_fts_ai AFTER INSERT ON chunks BEGIN
                INSERT INTO chunks_fts(rowid, content, heading_path)
                VALUES (new.id, new.content, new.heading_path);
            END;

            CREATE TRIGGER IF NOT EXISTS chunks_fts_ad AFTER DELETE ON chunks BEGIN
                INSERT INTO chunks_fts(chunks_fts, rowid, content, heading_path)
                VALUES ('delete', old.id, old.content, old.heading_path);
            END;

            CREATE TRIGGER IF NOT EXISTS chunks_fts_au AFTER UPDATE ON chunks BEGIN
                INSERT INTO chunks_fts(chunks_fts, rowid, content, heading_path)
                VALUES ('delete', old.id, old.content, old.heading_path);
                INSERT INTO chunks_fts(rowid, content, heading_path)
                VALUES (new.id, new.content, new.heading_path);
            END;
        `);
    } catch (err) {
        console.error('[db] FTS5 初始化失败，全文检索将不可用:', err);
    }

    // ---------- 向量表（RAG 阶段 3） ----------
    // SQLite 没有原生向量索引，这里就是老实存 BLOB + 检索时暴力扫描点积。
    // 单用户几千个块的量级，全表扫一遍是毫秒级，没必要上 sqlite-vec 扩展。
    //
    // model 列很关键：换 embedding 模型后维度和语义空间都变了，旧向量必须
    // 被识别出来并排除，否则检索结果会是一堆噪声。
    instance.exec(`
        CREATE TABLE IF NOT EXISTS chunk_vectors (
            chunk_id   INTEGER PRIMARY KEY,
            model      TEXT    NOT NULL,
            dim        INTEGER NOT NULL,
            vec        BLOB    NOT NULL,
            created_at INTEGER NOT NULL,
            FOREIGN KEY (chunk_id) REFERENCES chunks(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_chunk_vectors_model
            ON chunk_vectors(model);
    `);
}

/**
 * 上下文管理相关的两张表。
 *
 * context_summaries：历史摘要缓存。
 *   没有缓存的话，每轮对话都要为"被挤出窗口的旧历史"重新调一次模型做摘要，
 *   成本会随轮次线性叠加 —— 压缩本身变成了新的开销来源。
 *
 *   covered_message_id 记录"已摘要到哪一条消息"，下一轮只对它之后新增的部分做增量。
 *   ⚠️ 这里刻意用**消息 id** 而不是"已摘要的条数"做锚点：
 *   条数只在"历史是只追加的"前提下才能唯一定位进度。一旦 messagesRepo.replaceAll
 *   重写了历史、或用户删掉了早期某几条，"第 8 条"指向的就不再是同一批消息，
 *   摘要会和实际历史错位 —— 表现为模型保留着一些已经被删掉的"记忆"，极难排查。
 *   用 id 做锚点后，锚点找不到即判定缓存失效并整体重建，对历史重写天然免疫。
 *
 * usage_logs：每轮真实 token 消耗 + 压缩决策的留痕。
 *   估算（estimateTokens）必须有真实值来校准，否则预算参数全是拍脑袋。
 *   刻意不加外键：onFinish 是流结束后异步触发的，此时会话可能已被用户删除，
 *   加了 FK 会让落库抛错并吞掉整条记录。用量数据独立于会话生命周期更合理。
 */
function ensureContextTables(instance: Database.Database): void {
    // 迁移：旧版用 covered_count（条数）做锚点，改为 covered_message_id（消息 id）。
    // 这是一张**纯缓存表**，丢了最多多花一次摘要调用，所以直接 DROP 重建，
    // 不做数据搬迁 —— 旧的 count 值在新语义下本来也无法安全转换成 id。
    const summaryCols = instance
        .prepare(`PRAGMA table_info(context_summaries)`)
        .all() as { name: string }[];
    if (
        summaryCols.length > 0 &&
        !summaryCols.some((c) => c.name === 'covered_message_id')
    ) {
        instance.exec(`DROP TABLE context_summaries;`);
    }

    instance.exec(`
        CREATE TABLE IF NOT EXISTS context_summaries (
            session_id         TEXT PRIMARY KEY CHECK(length(session_id) > 0),
            covered_message_id TEXT    NOT NULL,
            summary            TEXT    NOT NULL,
            tokens             INTEGER NOT NULL,
            updated_at         INTEGER NOT NULL,
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS usage_logs (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id        TEXT    NOT NULL,
            user_id           TEXT    NOT NULL,
            model             TEXT    NOT NULL,
            -- 真实用量（来自 provider）
            input_tokens      INTEGER,
            output_tokens     INTEGER,
            total_tokens      INTEGER,
            steps             INTEGER,
            -- 压缩决策留痕（来自本地估算）
            estimated_input   INTEGER NOT NULL,
            level             TEXT    NOT NULL,
            turns_kept        INTEGER NOT NULL,
            turns_dropped     INTEGER NOT NULL,
            folded_parts      INTEGER NOT NULL,
            saved_tokens      INTEGER NOT NULL,
            summary_tokens    INTEGER NOT NULL,
            duration_ms       INTEGER,
            created_at        INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_usage_logs_user_created
            ON usage_logs(user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_usage_logs_session
            ON usage_logs(session_id, created_at);
    `);
}

ensureChunkTables(db);
ensureContextTables(db);

/** 本机 SQLite 是否成功建起了 FTS5 索引表 */
let _ftsAvailable: boolean | null = null;

export function isFtsAvailable(): boolean {
    if (_ftsAvailable !== null) return _ftsAvailable;
    const row = db
        .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chunks_fts'`
        )
        .get();
    _ftsAvailable = Boolean(row);
    return _ftsAvailable;
}

if (process.env.NODE_ENV !== 'production') globalThis.__chatDb = db;

export { db };

// ---------- 类型 ----------

export type DbUser = {
    id: string;
    username: string;
    password_hash: string;
    created_at: number;
};

export type DbSession = {
    id: string;
    user_id: string;
    title: string;
    created_at: number;
    updated_at: number;
};

export type DbMessage = {
    id: string;
    session_id: string;
    role: string;
    parts: string; // JSON
    created_at: number;
};

const genId = (): string => {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
        return crypto.randomUUID();
    }
    return `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
};

// ---------- Users ----------

export const usersRepo = {
    findByUsername(username: string): DbUser | undefined {
        return db
            .prepare('SELECT * FROM users WHERE username = ?')
            .get(username) as DbUser | undefined;
    },

    findById(id: string): DbUser | undefined {
        return db.prepare('SELECT * FROM users WHERE id = ?').get(id) as DbUser | undefined;
    },

    create(username: string, passwordHash: string): DbUser {
        const user: DbUser = {
            id: genId(),
            username,
            password_hash: passwordHash,
            created_at: Date.now(),
        };
        db.prepare(
            'INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)'
        ).run(user.id, user.username, user.password_hash, user.created_at);
        return user;
    },
};

// ---------- Sessions ----------

export type SessionSummary = {
    id: string;
    title: string;
    createdAt: number;
    updatedAt: number;
};

export const sessionsRepo = {
    listByUser(userId: string): SessionSummary[] {
        const rows = db
            .prepare(
                'SELECT id, title, created_at as createdAt, updated_at as updatedAt FROM sessions WHERE user_id = ? ORDER BY updated_at DESC'
            )
            .all(userId) as SessionSummary[];
        return rows;
    },

    get(id: string, userId: string): DbSession | undefined {
        return db
            .prepare('SELECT * FROM sessions WHERE id = ? AND user_id = ?')
            .get(id, userId) as DbSession | undefined;
    },

    create(userId: string, title = '新对话'): DbSession {
        const now = Date.now();
        const session: DbSession = {
            id: genId(),
            user_id: userId,
            title,
            created_at: now,
            updated_at: now,
        };
        db.prepare(
            'INSERT INTO sessions (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
        ).run(session.id, session.user_id, session.title, session.created_at, session.updated_at);
        return session;
    },

    updateTitle(id: string, userId: string, title: string): void {
        db.prepare(
            'UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?'
        ).run(title, Date.now(), id, userId);
    },

    touch(id: string): void {
        db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(Date.now(), id);
    },

    remove(id: string, userId: string): void {
        db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').run(id, userId);
    },
};

// ---------- Messages ----------

export const messagesRepo = {
    listBySession(sessionId: string): UIMessage[] {
        const rows = db
            .prepare(
                'SELECT id, role, parts, metadata FROM messages WHERE session_id = ? ORDER BY created_at ASC'
            )
            .all(sessionId) as {
                id: string;
                role: string;
                parts: string;
                metadata: string | null;
            }[];

        return rows.map((r) => {
            const msg = {
                id: r.id,
                role: r.role as UIMessage['role'],
                parts: JSON.parse(r.parts),
            } as UIMessage;

            // metadata 是可选列（旧数据为 NULL），解析失败时忽略而不是让整个会话挂掉
            if (r.metadata) {
                try {
                    (msg as { metadata?: unknown }).metadata = JSON.parse(r.metadata);
                } catch {
                    /* 坏数据直接丢弃 */
                }
            }
            return msg;
        });
    },

    upsert(sessionId: string, message: UIMessage): void {
        // 兜底：绝不允许空/未定义的 id 作为主键，否则会互相覆盖。
        const id = message.id && message.id.length > 0 ? message.id : genId();
        db.prepare(
            `INSERT INTO messages (id, session_id, role, parts, metadata, created_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                role = excluded.role,
                parts = excluded.parts,
                metadata = excluded.metadata`
        ).run(
            id,
            sessionId,
            message.role,
            JSON.stringify(message.parts ?? []),
            message.metadata === undefined ? null : JSON.stringify(message.metadata),
            Date.now()
        );
    },

    /** 统计某会话的消息条数（上下文层判断摘要缓存是否过期用） */
    countBySession(sessionId: string): number {
        const row = db
            .prepare('SELECT COUNT(*) as n FROM messages WHERE session_id = ?')
            .get(sessionId) as { n: number };
        return row?.n ?? 0;
    },

    replaceAll(sessionId: string, messages: UIMessage[]): void {
        const tx = db.transaction((msgs: UIMessage[]) => {
            db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
            const stmt = db.prepare(
                'INSERT INTO messages (id, session_id, role, parts, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?)'
            );
            let ts = Date.now();
            for (const m of msgs) {
                const id = m.id && m.id.length > 0 ? m.id : genId();
                stmt.run(
                    id,
                    sessionId,
                    m.role,
                    JSON.stringify(m.parts ?? []),
                    m.metadata === undefined ? null : JSON.stringify(m.metadata),
                    ts++
                );
            }
        });
        tx(messages);
    },
};

// ---------- 上下文摘要缓存 ----------

export type DbContextSummary = {
    session_id: string;
    /** 摘要已覆盖到的最后一条消息 id（锚点，见 ensureContextTables 的说明） */
    covered_message_id: string;
    summary: string;
    tokens: number;
    updated_at: number;
};

export const contextSummaryRepo = {
    get(sessionId: string): DbContextSummary | undefined {
        return db
            .prepare('SELECT * FROM context_summaries WHERE session_id = ?')
            .get(sessionId) as DbContextSummary | undefined;
    },

    upsert(
        sessionId: string,
        coveredMessageId: string,
        summary: string,
        tokens: number
    ): void {
        db.prepare(
            `INSERT INTO context_summaries (session_id, covered_message_id, summary, tokens, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(session_id) DO UPDATE SET
                covered_message_id = excluded.covered_message_id,
                summary            = excluded.summary,
                tokens             = excluded.tokens,
                updated_at         = excluded.updated_at`
        ).run(sessionId, coveredMessageId, summary, tokens, Date.now());
    },

    remove(sessionId: string): void {
        db.prepare('DELETE FROM context_summaries WHERE session_id = ?').run(sessionId);
    },
};

// ---------- 用量日志 ----------

export type UsageLogInput = {
    sessionId: string;
    userId: string;
    model: string;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    steps?: number;
    estimatedInput: number;
    level: string;
    turnsKept: number;
    turnsDropped: number;
    foldedParts: number;
    savedTokens: number;
    summaryTokens: number;
    durationMs?: number;
};

export const usageRepo = {
    log(input: UsageLogInput): void {
        db.prepare(
            `INSERT INTO usage_logs (
                session_id, user_id, model,
                input_tokens, output_tokens, total_tokens, steps,
                estimated_input, level, turns_kept, turns_dropped,
                folded_parts, saved_tokens, summary_tokens, duration_ms, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            input.sessionId,
            input.userId,
            input.model,
            input.inputTokens ?? null,
            input.outputTokens ?? null,
            input.totalTokens ?? null,
            input.steps ?? null,
            input.estimatedInput,
            input.level,
            input.turnsKept,
            input.turnsDropped,
            input.foldedParts,
            input.savedTokens,
            input.summaryTokens,
            input.durationMs ?? null,
            Date.now()
        );
    },

    /**
     * 估算准确度校准：对比本地 estimateTokens 与 provider 返回的真实 input_tokens。
     * ratio > 1 说明估算偏保守（实际更少），< 1 说明估算偏乐观（有爆窗风险）。
     */
    calibration(userId: string, limit = 200): {
        samples: number;
        avgEstimated: number;
        avgActual: number;
        ratio: number;
    } {
        const row = db
            .prepare(
                `SELECT COUNT(*) as samples,
                        AVG(estimated_input) as avgEstimated,
                        AVG(input_tokens)    as avgActual
                 FROM (
                    SELECT estimated_input, input_tokens FROM usage_logs
                    WHERE user_id = ? AND input_tokens IS NOT NULL
                    ORDER BY created_at DESC LIMIT ?
                 )`
            )
            .get(userId, limit) as {
                samples: number;
                avgEstimated: number | null;
                avgActual: number | null;
            };

        const avgEstimated = row?.avgEstimated ?? 0;
        const avgActual = row?.avgActual ?? 0;

        return {
            samples: row?.samples ?? 0,
            avgEstimated: Math.round(avgEstimated),
            avgActual: Math.round(avgActual),
            ratio: avgActual > 0 ? Number((avgEstimated / avgActual).toFixed(3)) : 0,
        };
    },

    /** 某会话的累计消耗，用于前端展示"这个会话花了多少" */
    sessionTotals(sessionId: string): {
        turns: number;
        inputTokens: number;
        outputTokens: number;
    } {
        const row = db
            .prepare(
                `SELECT COUNT(*) as turns,
                        COALESCE(SUM(input_tokens), 0)  as inputTokens,
                        COALESCE(SUM(output_tokens), 0) as outputTokens
                 FROM usage_logs WHERE session_id = ?`
            )
            .get(sessionId) as {
                turns: number;
                inputTokens: number;
                outputTokens: number;
            };
        return row ?? { turns: 0, inputTokens: 0, outputTokens: 0 };
    },
};
