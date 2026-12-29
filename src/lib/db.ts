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
 * usage_logs：每一次模型调用的真实 token 消耗 + 压缩决策的留痕。
 *   估算（estimateTokens）必须有真实值来校准，否则预算参数全是拍脑袋。
 *   刻意不加外键：onFinish 是流结束后异步触发的，此时会话可能已被用户删除，
 *   加了 FK 会让落库抛错并吞掉整条记录。用量数据独立于会话生命周期更合理。
 *
 *   ⚠️ 粒度是「一次模型调用」而不是「一轮对话」。这个区别很重要：
 *   一轮对话内部除了主 streamText，还有摘要、查询改写、子 agent、embedding
 *   等多次独立调用。早期只记主调用，导致成本被系统性低估，而且低估比例
 *   随 agent 复杂度上升（work-reporter 自己就能跑 15 步）。
 *   kind 标明调用属于哪个环节，trace_id 把同一次用户请求的所有调用串起来。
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
            -- 归因维度
            kind              TEXT    NOT NULL DEFAULT 'chat',
            label             TEXT,
            trace_id          TEXT,
            -- 真实用量（来自 provider）
            input_tokens      INTEGER,
            output_tokens     INTEGER,
            total_tokens      INTEGER,
            steps             INTEGER,
            -- 压缩决策留痕（来自本地估算，仅 kind='chat' 有意义）
            estimated_input   INTEGER NOT NULL DEFAULT 0,
            level             TEXT    NOT NULL DEFAULT '',
            turns_kept        INTEGER NOT NULL DEFAULT 0,
            turns_dropped     INTEGER NOT NULL DEFAULT 0,
            folded_parts      INTEGER NOT NULL DEFAULT 0,
            saved_tokens      INTEGER NOT NULL DEFAULT 0,
            summary_tokens    INTEGER NOT NULL DEFAULT 0,
            duration_ms       INTEGER,
            ok                INTEGER NOT NULL DEFAULT 1,
            created_at        INTEGER NOT NULL
        );
    `);

    // ⚠️ 顺序约束：补列必须在建索引**之前**。
    // 对已存在的老表，上面的 CREATE TABLE IF NOT EXISTS 是空操作 —— 新列
    // 并不会凭空出现。此时若先执行 CREATE INDEX ... (trace_id)，SQLite 直接
    // 报 "no such column: trace_id"，而这发生在模块顶层的建表阶段，
    // 整个应用起不来。新库测不出这个问题，只有带存量数据的库才会炸。

    // 迁移：给老库补上新增列。
    //
    // 这里用 ALTER TABLE 而不是 DROP 重建，和上面 context_summaries 的处理
    // 刚好相反 —— 判断依据是**数据能不能重新生成**：摘要是纯缓存，丢了最多
    // 多花一次调用；用量日志是唯一的历史成本记录，丢了就永远找不回来，
    // 而且 SAFETY_RATIO 的校准全靠它的历史样本。
    //
    // 老行的 kind 走 DEFAULT 'chat' 是正确的：改造之前落库的本来就只有主调用。
    const usageCols = new Set(
        (instance.prepare(`PRAGMA table_info(usage_logs)`).all() as { name: string }[]).map(
            (c) => c.name
        )
    );
    const addColumn = (name: string, ddl: string): void => {
        if (usageCols.size > 0 && !usageCols.has(name)) {
            instance.exec(`ALTER TABLE usage_logs ADD COLUMN ${ddl};`);
        }
    };
    addColumn('kind', `kind TEXT NOT NULL DEFAULT 'chat'`);
    addColumn('label', `label TEXT`);
    addColumn('trace_id', `trace_id TEXT`);
    addColumn('ok', `ok INTEGER NOT NULL DEFAULT 1`);

    // 索引放最后：此刻无论新库还是老库，所有列都已就位
    instance.exec(`
        CREATE INDEX IF NOT EXISTS idx_usage_logs_user_created
            ON usage_logs(user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_usage_logs_session
            ON usage_logs(session_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_usage_logs_trace
            ON usage_logs(trace_id);
        CREATE INDEX IF NOT EXISTS idx_usage_logs_kind
            ON usage_logs(user_id, kind, created_at DESC);
    `);
}

/**
 * 长期记忆表。
 *
 * 原先存在 data/memory/<userId>.json，换过来是为了解决两个真问题：
 *
 * 1. **并发写丢数据**：旧实现是 load → push → writeFileSync 的
 *    read-modify-write，中间没有任何锁。两个请求同时写，后写的会把先写的
 *    覆盖掉。而且 writeFileSync 不是原子操作，写到一半进程挂掉文件就坏了。
 *    SQLite 的单条 UPSERT 天然原子。
 *
 * 2. **矛盾累积**：旧实现只有 push，没有 update / delete。用户 1 月说
 *    "我用 Vue"、6 月说"转 React 了"，两条会同时留在 system prompt 里，
 *    模型看到互相矛盾的事实，行为不可预测。这是长期记忆最典型的失败模式 ——
 *    比"存不下"严重得多，因为它静默地劣化模型表现。
 *
 * === topic 是这张表的核心 ===
 *
 * UNIQUE(user_id, kind, topic) + UPSERT 的组合，让"同一主题的新认知覆盖旧认知"
 * 成为写入时的默认行为。矛盾在产生的那一刻就被消灭，而不是靠事后清理。
 *
 * 选择 topic 的责任交给模型（见 tools/memory.ts 的 description）：
 * 记"用户用 Vue"和"用户用 React"时都该给 topic="前端框架"。
 * 这件事模型做得并不完美，但即便 topic 选错，退化结果也只是回到旧实现的
 * "多存一条"，不会比原来更糟 —— 这是一个安全的失败方向。
 *
 * 不加外键到 users：记忆是用户级资产，删号场景由上层显式清理即可，
 * 不值得为此在每次写入时付外键检查的成本。
 */
function ensureMemoryTables(instance: Database.Database): void {
    instance.exec(`
        CREATE TABLE IF NOT EXISTS memories (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id    TEXT NOT NULL CHECK(length(user_id) > 0),
            kind       TEXT NOT NULL CHECK(kind IN ('preference', 'fact')),
            topic      TEXT NOT NULL CHECK(length(topic) > 0),
            content    TEXT NOT NULL CHECK(length(content) > 0),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE(user_id, kind, topic)
        );

        -- 注入 prompt 时按 updated_at 取最近 N 条，方向要和查询一致
        CREATE INDEX IF NOT EXISTS idx_memories_user_updated
            ON memories(user_id, updated_at DESC);
    `);
}

ensureChunkTables(db);
ensureContextTables(db);
ensureMemoryTables(db);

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

/**
 * 调用环节。分账的一级归因维度。
 *
 * 枚举保持粗粒度（固定这几类，便于按维度出报表），更细的区分放 label，
 * 例如 kind='subagent' + label='codeReview'。
 * 不把两者编成 'subagent:codeReview' 一个字符串，是因为报表要 GROUP BY 一级
 * 维度，字符串拼接会逼着查询去做 substr / LIKE，索引也用不上。
 */
export type UsageKind = 'chat' | 'summary' | 'rewrite' | 'subagent' | 'embedding';

export type UsageLogInput = {
    sessionId: string;
    userId: string;
    model: string;
    kind: UsageKind;
    /** 同一 kind 下的细分标识，如 codeReview / workReporter */
    label?: string;
    /** 同一次用户请求内所有调用共享，为空表示在请求上下文之外发生（如离线索引） */
    traceId?: string | null;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    steps?: number;
    /** 调用是否成功。失败的调用同样花钱，必须记 */
    ok?: boolean;
    /** 以下压缩指标仅 kind='chat' 有意义，其余环节留空 */
    estimatedInput?: number;
    level?: string;
    turnsKept?: number;
    turnsDropped?: number;
    foldedParts?: number;
    savedTokens?: number;
    summaryTokens?: number;
    durationMs?: number;
};

export type UsageByKind = {
    kind: string;
    label: string | null;
    calls: number;
    inputTokens: number;
    outputTokens: number;
};

export const usageRepo = {
    log(input: UsageLogInput): void {
        db.prepare(
            `INSERT INTO usage_logs (
                session_id, user_id, model, kind, label, trace_id,
                input_tokens, output_tokens, total_tokens, steps, ok,
                estimated_input, level, turns_kept, turns_dropped,
                folded_parts, saved_tokens, summary_tokens, duration_ms, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            input.sessionId,
            input.userId,
            input.model,
            input.kind,
            input.label ?? null,
            input.traceId ?? null,
            input.inputTokens ?? null,
            input.outputTokens ?? null,
            input.totalTokens ?? null,
            input.steps ?? null,
            input.ok === false ? 0 : 1,
            input.estimatedInput ?? 0,
            input.level ?? '',
            input.turnsKept ?? 0,
            input.turnsDropped ?? 0,
            input.foldedParts ?? 0,
            input.savedTokens ?? 0,
            input.summaryTokens ?? 0,
            input.durationMs ?? null,
            Date.now()
        );
    },

    /**
     * 按环节分账：各 kind / label 消耗了多少。
     *
     * 这是整个分账的主报表 —— 回答"辅助调用占总成本多少"。
     * 如果摘要环节占比明显，说明"摘要用便宜小模型"这个决策有数据支撑；
     * 如果子 agent 占大头，说明真正该优化的不是主链路的上下文压缩。
     */
    byKind(userId: string, sinceMs?: number): UsageByKind[] {
        const since = sinceMs ?? 0;
        return db
            .prepare(
                `SELECT kind,
                        label,
                        COUNT(*)                        as calls,
                        COALESCE(SUM(input_tokens), 0)  as inputTokens,
                        COALESCE(SUM(output_tokens), 0) as outputTokens
                 FROM usage_logs
                 WHERE user_id = ? AND created_at >= ?
                 GROUP BY kind, label
                 ORDER BY inputTokens + outputTokens DESC`
            )
            .all(userId, since) as UsageByKind[];
    },

    /**
     * 一次用户请求的真实总消耗（含该请求内的全部辅助调用与子 agent）。
     *
     * 这正是加 trace_id 之前拿不到的数字：此前只能看到主调用那一行。
     */
    traceTotals(traceId: string): {
        calls: number;
        inputTokens: number;
        outputTokens: number;
        failed: number;
    } {
        const row = db
            .prepare(
                `SELECT COUNT(*)                        as calls,
                        COALESCE(SUM(input_tokens), 0)  as inputTokens,
                        COALESCE(SUM(output_tokens), 0) as outputTokens,
                        COALESCE(SUM(1 - ok), 0)        as failed
                 FROM usage_logs WHERE trace_id = ?`
            )
            .get(traceId) as {
                calls: number;
                inputTokens: number;
                outputTokens: number;
                failed: number;
            };
        return row ?? { calls: 0, inputTokens: 0, outputTokens: 0, failed: 0 };
    },

    /**
     * 估算准确度校准：对比本地 estimateTokens 与 provider 返回的真实 input_tokens。
     * ratio > 1 说明估算偏保守（实际更少），< 1 说明估算偏乐观（有爆窗风险）。
     *
     * ⚠️ 必须限定 kind='chat'。estimated_input 只在主链路有意义 ——
     * 摘要、改写、子 agent 这些环节不走 allocateBudget，这一列是 0。
     * 把它们混进来会把 avgEstimated 拉低、ratio 虚低，反过来诱导
     * SAFETY_RATIO 被调得过于保守。这是加 kind 字段后必须同步修的旧查询：
     * 新增一个维度，等于让所有既有聚合查询的默认全表范围变得不再正确。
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
                    WHERE user_id = ? AND kind = 'chat' AND input_tokens IS NOT NULL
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

    /**
     * 某会话的累计消耗，用于前端展示"这个会话花了多少"。
     *
     * turns 只数 kind='chat' —— 一轮对话内部会产生多条日志，
     * 直接 COUNT(*) 会把"轮数"算成"调用次数"，数字凭空翻几倍。
     * token 则要全 kind 累加：辅助调用的钱也是这个会话花的。
     */
    sessionTotals(sessionId: string): {
        turns: number;
        calls: number;
        inputTokens: number;
        outputTokens: number;
    } {
        const row = db
            .prepare(
                `SELECT SUM(CASE WHEN kind = 'chat' THEN 1 ELSE 0 END) as turns,
                        COUNT(*)                        as calls,
                        COALESCE(SUM(input_tokens), 0)  as inputTokens,
                        COALESCE(SUM(output_tokens), 0) as outputTokens
                 FROM usage_logs WHERE session_id = ?`
            )
            .get(sessionId) as {
                turns: number | null;
                calls: number;
                inputTokens: number;
                outputTokens: number;
            };
        if (!row) return { turns: 0, calls: 0, inputTokens: 0, outputTokens: 0 };
        return { ...row, turns: row.turns ?? 0 };
    },
};

// ---------- 长期记忆 ----------

export type MemoryKind = 'preference' | 'fact';

export type DbMemory = {
    id: number;
    kind: MemoryKind;
    topic: string;
    content: string;
    created_at: number;
    updated_at: number;
};

/**
 * 单个用户最多保留的记忆条数。
 *
 * 这个上限是必须的，而且理由和"省空间"无关：记忆是**全量拼进 system prompt**
 * 的，而 system 不受上下文压缩管辖（压缩只处理 history）。没有上限的话，
 * 记忆会成为唯一一条可以无限增长、且绕过所有预算控制的路径。
 *
 * 40 条按每条 ~20 字估算约 800 token，相对 36K 的历史预算是可接受的占比。
 */
export const MAX_MEMORIES_PER_USER = 40;

export const memoriesRepo = {
    /**
     * 写入一条记忆。同一 (user, kind, topic) 已存在则**覆盖**。
     *
     * 整个操作包在事务里：UPSERT 和 LRU 淘汰必须一起成功或一起失败，
     * 否则可能出现"写进去了但没淘汰"导致条数越界，或者反过来先淘汰了
     * 却写入失败，白白丢一条旧记忆。
     *
     * @returns 被覆盖则 replaced=true；因超限被淘汰的条数 evicted
     */
    upsert(input: {
        userId: string;
        kind: MemoryKind;
        topic: string;
        content: string;
    }): { replaced: boolean; evicted: number; total: number } {
        const { userId, kind, topic, content } = input;
        const now = Date.now();

        const run = db.transaction(() => {
            const existing = db
                .prepare(
                    `SELECT id FROM memories
                     WHERE user_id = ? AND kind = ? AND topic = ?`
                )
                .get(userId, kind, topic) as { id: number } | undefined;

            db.prepare(
                `INSERT INTO memories (user_id, kind, topic, content, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(user_id, kind, topic) DO UPDATE SET
                    content    = excluded.content,
                    updated_at = excluded.updated_at`
            ).run(userId, kind, topic, content, now, now);

            // LRU 淘汰：保留最近更新的 MAX 条。用 id 做第二排序键是必要的 ——
            // 同一毫秒内写入的多条 updated_at 完全相同，只按它排序结果不稳定，
            // 淘汰哪一条会变成随机行为。
            const evicted = db
                .prepare(
                    `DELETE FROM memories
                     WHERE user_id = ?
                       AND id NOT IN (
                           SELECT id FROM memories WHERE user_id = ?
                           ORDER BY updated_at DESC, id DESC LIMIT ?
                       )`
                )
                .run(userId, userId, MAX_MEMORIES_PER_USER).changes;

            const total = (
                db
                    .prepare(`SELECT COUNT(*) as n FROM memories WHERE user_id = ?`)
                    .get(userId) as { n: number }
            ).n;

            return { replaced: Boolean(existing), evicted, total };
        });

        return run();
    },

    /** 按用户列出全部记忆，最近更新的在前 */
    list(userId: string): DbMemory[] {
        return db
            .prepare(
                `SELECT id, kind, topic, content, created_at, updated_at
                 FROM memories WHERE user_id = ?
                 ORDER BY updated_at DESC, id DESC`
            )
            .all(userId) as DbMemory[];
    },

    /**
     * 按主题删除。
     *
     * 不传 kind 时删该主题下的所有记忆 —— 用户说"别记我的前端框架了"，
     * 不该要求他还得分清这是 preference 还是 fact。
     */
    forget(userId: string, topic: string, kind?: MemoryKind): number {
        if (kind) {
            return db
                .prepare(
                    `DELETE FROM memories WHERE user_id = ? AND topic = ? AND kind = ?`
                )
                .run(userId, topic, kind).changes;
        }
        return db
            .prepare(`DELETE FROM memories WHERE user_id = ? AND topic = ?`)
            .run(userId, topic).changes;
    },

    /** 清空某用户的全部记忆 */
    clear(userId: string): number {
        return db.prepare(`DELETE FROM memories WHERE user_id = ?`).run(userId).changes;
    },
};
