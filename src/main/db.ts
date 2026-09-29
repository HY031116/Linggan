import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import path from 'path';
import fs from 'fs';
import { logger } from '../utils/logger.js';
import { getDataPath } from '../config/index.js';

let db: SqlJsDatabase | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSave: Promise<void> | null = null;
let closingDb: Promise<void> | null = null;
let saveRevision = 0;
const SAVE_DEBOUNCE_MS = 500;
const SAVE_MAX_RETRIES = 5;
const SAVE_RETRY_DELAY_MS = 500;

const getDbPath = (): string => {
  return path.join(getDataPath(), 'linggan.db');
};

const writeDbAtomic = (dbPath: string, buffer: Buffer): void => {
  const dbDir = path.dirname(dbPath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
  const tmpPath = dbPath + '.tmp';
  fs.writeFileSync(tmpPath, buffer);
  fs.renameSync(tmpPath, dbPath);
};

const saveDatabaseAsync = async (): Promise<void> => {
  if (!db) return;
  const dbPath = getDbPath();
  let revision = saveRevision;
  let buffer = Buffer.from(db.export());

  for (let retries = SAVE_MAX_RETRIES; retries >= 0; retries--) {
    try {
      if (revision !== saveRevision) {
        revision = saveRevision;
        buffer = Buffer.from(db.export());
      }
      writeDbAtomic(dbPath, buffer);
      return;
    } catch (error) {
      if (retries === 0) {
        logger.error({ error }, '保存数据库失败');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, SAVE_RETRY_DELAY_MS));
    }
  }
};

const saveDatabaseSync = (): void => {
  if (!db) return;
  const dbPath = getDbPath();
  const data = db.export();
  const buffer = Buffer.from(data);
  try {
    writeDbAtomic(dbPath, buffer);
  } catch (error) {
    logger.error({ error }, '同步保存数据库失败');
  }
};

const scheduleSave = (): void => {
  saveRevision += 1;
  if (saveTimer) {
    clearTimeout(saveTimer);
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    pendingSave = saveDatabaseAsync().finally(() => {
      pendingSave = null;
    });
  }, SAVE_DEBOUNCE_MS);
};

export const initDatabase = async (): Promise<void> => {
  closingDb = null;
  const dbPath = getDbPath();
  const dbDir = path.dirname(dbPath);

  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const SQL = await initSqlJs();

  if (fs.existsSync(dbPath)) {
    const buffer = fs.readFileSync(dbPath);
    db = new SQL.Database(buffer);
    logger.info({ dbPath }, '数据库已加载');
  } else {
    db = new SQL.Database();
    logger.info({ dbPath }, '新数据库已创建');
  }

  try {
    runSchemaMigrations();
  } catch (error) {
    db.close();
    db = null;
    throw error;
  }
  scheduleSave();
  logger.info('数据库初始化完成');
};

const createTables = () => {
  if (!db) return;

  db.run('PRAGMA foreign_keys = ON');

  db.run(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT DEFAULT '',
      docs_dir TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      last_opened_at TEXT DEFAULT (datetime('now'))
    )
  `);

  migrateProjectDocsDir(db);

  db.run(`
    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      template_id TEXT DEFAULT '',
      file_path TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      word_count INTEGER DEFAULT 0,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      token_count INTEGER DEFAULT 0,
      tool_calls TEXT,
      tool_call_id TEXT,
      agent_meta TEXT,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    )
  `);

  // 迁移：为旧库的 messages 表补充工具消息字段与多智能体元数据列
  // （ALTER TABLE ADD COLUMN 幂等性差，需先检查列是否存在）
  migrateMessagesToolColumns();

  // 消息附件（v1 仅图片）：base64 不入库，仅保存项目内相对路径与元数据。
  // 删除消息/对话/项目时靠外键级联清理附件行（资产文件本身保留，可能被其他文档复用）。
  db.run(`
    CREATE TABLE IF NOT EXISTS message_attachments (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      project_id TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('image')),
      path TEXT NOT NULL,
      media_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE,
      FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS doc_chunks (
      id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      content TEXT NOT NULL,
      embedding TEXT,
      position INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (doc_id) REFERENCES documents(id) ON DELETE CASCADE,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS doc_versions (
      id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL,
      content TEXT NOT NULL,
      word_count INTEGER DEFAULT 0,
      reason TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (doc_id) REFERENCES documents(id) ON DELETE CASCADE
    )
  `);

  // Durable marker used by document file-operation recovery. Keep it until filesystem
  // side effects complete and marker deletion has itself been flushed to disk.
  db.run(`
    CREATE TABLE IF NOT EXISTS document_file_operations (
      operation_id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // skill 元数据缓存（内容仍在文件，DB 仅缓存便于免读文件列出 + 存默认挂接态）
  db.run(`
    CREATE TABLE IF NOT EXISTS skills (
      id                TEXT PRIMARY KEY,
      name              TEXT NOT NULL,
      description       TEXT NOT NULL,
      contains_scripts  INTEGER NOT NULL DEFAULT 0,
      default_attached  INTEGER NOT NULL DEFAULT 0,
      file_mtime        INTEGER,
      updated_at        INTEGER NOT NULL
    )
  `);

  // 对话级挂接的 skill
  db.run(`
    CREATE TABLE IF NOT EXISTS conversation_skills (
      conversation_id TEXT NOT NULL,
      skill_id        TEXT NOT NULL,
      PRIMARY KEY (conversation_id, skill_id),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
      FOREIGN KEY (skill_id) REFERENCES skills(id) ON DELETE CASCADE
    )
  `);

  // 文档关键设定摘要（用于跨文档生成时一致性约束）
  db.run(`
    CREATE TABLE IF NOT EXISTS doc_summaries (
      doc_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      key_settings TEXT NOT NULL DEFAULT '[]',
      extracted_from_version TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (doc_id) REFERENCES documents(id) ON DELETE CASCADE,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    )
  `);

  // 项目级硬约束数值表（用户审核入库，区别于 doc_summaries 的 LLM 自治摘要）
  // concept 作为项目内归并键（同一概念只有一个权威值），UNIQUE 约束保证
  db.run(`
    CREATE TABLE IF NOT EXISTS key_settings (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      key TEXT NOT NULL,
      concept TEXT NOT NULL,
      value TEXT NOT NULL,
      value_type TEXT DEFAULT 'string',
      unit TEXT DEFAULT '',
      source_doc_id TEXT NOT NULL,
      source_section TEXT DEFAULT '',
      source_quote TEXT DEFAULT '',
      verified_by_user INTEGER NOT NULL DEFAULT 0,
      verified_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (source_doc_id) REFERENCES documents(id) ON DELETE CASCADE,
      UNIQUE(project_id, concept)
    )
  `);

  // 文档待同步状态（主文档数值更新后，子文档打"待同步"标记）
  db.run(`
    CREATE TABLE IF NOT EXISTS document_sync_status (
      doc_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      pending_changes TEXT NOT NULL DEFAULT '[]',
      pending_since TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (doc_id) REFERENCES documents(id) ON DELETE CASCADE,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    )
  `);

  // Agent 长期记忆（跨会话累积用户偏好/设计决策/教训/项目脉络）
  // 与 key_settings 的边界：
  //   - key_settings = 项目内具体数值（硬约束，可被 check_consistency 校验）
  //   - agent_memories = 软背景（影响生成风格/方向，不参与冲突检测）
  // project_id 为 NULL 表示跨项目用户级记忆（如用户偏好）
  // verified_by_user：0=Agent 自动保存的候选，1=用户确认/手动新增（信任度更高）
  // source_conversation_id ON DELETE SET NULL：对话删除时保留记忆，仅清空来源标注
  db.run(`
    CREATE TABLE IF NOT EXISTS agent_memories (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      type TEXT NOT NULL CHECK(type IN ('preference','design_decision','lesson','project_arc')),
      content TEXT NOT NULL,
      source_conversation_id TEXT,
      importance INTEGER NOT NULL DEFAULT 3 CHECK(importance BETWEEN 1 AND 5),
      verified_by_user INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT,
      use_count INTEGER NOT NULL DEFAULT 0,
      tags TEXT NOT NULL DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (source_conversation_id) REFERENCES conversations(id) ON DELETE SET NULL
    )
  `);

  // 项目级总览摘要缓存：跨文档综合，文档变更时失效
  db.run(`
    CREATE TABLE IF NOT EXISTS project_summaries (
      project_id TEXT PRIMARY KEY,
      summary TEXT NOT NULL DEFAULT '',
      doc_count INTEGER NOT NULL DEFAULT 0,
      source_doc_ids TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    )
  `);

  // Working notes are derived from the immutable conversation archive.
  db.run(`CREATE TABLE IF NOT EXISTS context_notes (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, content TEXT NOT NULL,
    source_ids TEXT NOT NULL, supersedes TEXT NOT NULL DEFAULT '[]', active INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS context_note_coverage (
    conversation_id TEXT NOT NULL, message_id TEXT NOT NULL,
    PRIMARY KEY(conversation_id, message_id),
    FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
    FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
  )`);
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_context_notes_conversation ON context_notes(conversation_id)',
  );

  // 设计任务主表（docs/DESIGN-TASK.md §5）
  // 任务与对话解绑：last_conversation_id 弱引用（无 FK），续作从表重建骨架与进度，不依赖消息回放
  // skeleton 引用框架条目 id 而非拷贝文本（决策 6），框架更新后任务不漂移
  // abort 不删产出：设计任务是增量的，半成品有价值，状态标 paused（决策 3）
  db.run(`
    CREATE TABLE IF NOT EXISTS design_tasks (
      id                    TEXT PRIMARY KEY,
      project_id            TEXT NOT NULL,
      goal                  TEXT NOT NULL,
      genre                 TEXT,
      status                TEXT NOT NULL DEFAULT 'draft'
                            CHECK(status IN ('draft','running','paused','done','aborted')),
      skeleton              TEXT NOT NULL DEFAULT '[]',
      current_stage         INTEGER NOT NULL DEFAULT 0,
      target_doc_ids        TEXT NOT NULL DEFAULT '[]',
      last_conversation_id  TEXT,
      created_at            TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at            TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    )
  `);

  // 未决设计问题表（openQuestions）——用户裁决的主要交互对象
  // 独立表而非 JSON 挂任务：支持项目级未决问题聚合视图（project_id 冗余列）+ 独立 UI 清单逐项裁决
  // 裁决沉淀去向 resolution_target：数值类 → key_setting，方向类 → memory（docs/DESIGN-TASK.md §7）
  db.run(`
    CREATE TABLE IF NOT EXISTS design_questions (
      id                  TEXT PRIMARY KEY,
      task_id             TEXT NOT NULL,
      project_id          TEXT NOT NULL,
      question            TEXT NOT NULL,
      context             TEXT,
      options             TEXT DEFAULT '[]',
      status              TEXT NOT NULL DEFAULT 'open'
                          CHECK(status IN ('open','resolved','dismissed','superseded')),
      resolution          TEXT,
      resolution_target   TEXT CHECK(resolution_target IN ('key_setting','memory','none') OR resolution_target IS NULL),
      source_stage        INTEGER,
      created_at          TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at         TEXT,
      FOREIGN KEY (task_id) REFERENCES design_tasks(id) ON DELETE CASCADE
    )
  `);

  db.run(`CREATE INDEX IF NOT EXISTS idx_documents_project ON documents(project_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(project_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id)`);
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_message_attachments_message ON message_attachments(message_id)`,
  );
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_message_attachments_conversation ON message_attachments(conversation_id)`,
  );
  db.run(`CREATE INDEX IF NOT EXISTS idx_doc_chunks_doc ON doc_chunks(doc_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_doc_chunks_project ON doc_chunks(project_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_doc_versions_doc ON doc_versions(doc_id)`);
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_conversation_skills_conv ON conversation_skills(conversation_id)`,
  );
  db.run(`CREATE INDEX IF NOT EXISTS idx_doc_summaries_project ON doc_summaries(project_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_key_settings_project ON key_settings(project_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_key_settings_source ON key_settings(source_doc_id)`);
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_document_sync_status_project ON document_sync_status(project_id)`,
  );
  db.run(`CREATE INDEX IF NOT EXISTS idx_agent_memories_project ON agent_memories(project_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_agent_memories_type ON agent_memories(type)`);
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_agent_memories_importance ON agent_memories(importance DESC)`,
  );
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_agent_memories_verified ON agent_memories(verified_by_user)`,
  );
  db.run(`CREATE INDEX IF NOT EXISTS idx_design_tasks_project ON design_tasks(project_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_design_tasks_status ON design_tasks(status)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_design_questions_task ON design_questions(task_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_design_questions_project ON design_questions(project_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_design_questions_status ON design_questions(status)`);

  migrateConversationsFK();
  migrateAgentMemoriesSourceConvFK();

  logger.info('数据库表已创建');
};

export const migrateProjectDocsDir = (dbInstance: SqlJsDatabase): void => {
  try {
    const schemaRows = dbInstance.exec(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='projects'",
    );
    if (schemaRows.length === 0 || schemaRows[0].values.length === 0) return;
    const schema = String(schemaRows[0].values[0][0] || '');
    if (schema.includes('docs_dir')) return;

    logger.info('projects 表缺少 docs_dir 字段，开始迁移...');
    dbInstance.run("ALTER TABLE projects ADD COLUMN docs_dir TEXT DEFAULT ''");
    logger.info('projects 表 docs_dir 字段迁移完成');
  } catch (error) {
    logger.error({ error }, 'projects docs_dir 字段迁移失败');
    throw error;
  }
};

const migrateMessagesToolColumns = () => {
  if (!db) return;
  const columns = db.exec('PRAGMA table_info(messages)');
  if (columns.length === 0) return;

  const existingCols = new Set(columns[0].values.map((row) => String(row[1])));
  const needCols: Array<{ name: string; def: string }> = [
    { name: 'tool_calls', def: 'TEXT' },
    { name: 'tool_call_id', def: 'TEXT' },
    // 多智能体协作（docs/MULTI-AGENT.md）：assistant 消息附带的团队讨论 transcript JSON，
    // 仅供前端历史回放重建讨论时间线，不进 LLM 上下文
    { name: 'agent_meta', def: 'TEXT' },
  ];
  for (const col of needCols) {
    if (!existingCols.has(col.name)) {
      db.run(`ALTER TABLE messages ADD COLUMN ${col.name} ${col.def}`);
      logger.info({ column: col.name }, 'messages 表已补充列');
    }
  }
};

const migrateConversationsFK = () => {
  if (!db) return;
  try {
    const schemaRows = db.exec(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='conversations'",
    );
    if (schemaRows.length === 0 || schemaRows[0].values.length === 0) return;
    const schema = String(schemaRows[0].values[0][0] || '');
    if (!schema.includes('ON DELETE SET NULL')) return;

    logger.info('检测到 conversations 表外键为 SET NULL，开始迁移为 CASCADE...');

    const orphanRows = db.exec(
      'SELECT COUNT(*) as cnt FROM conversations WHERE project_id IS NULL',
    );
    const orphanCount =
      orphanRows.length > 0 && orphanRows[0].values.length > 0
        ? Number(orphanRows[0].values[0][0])
        : 0;
    if (orphanCount > 0) {
      logger.info({ orphanCount }, '清理孤立对话（project_id IS NULL）');
      db.run('DELETE FROM conversations WHERE project_id IS NULL');
    }

    db.run('PRAGMA foreign_keys = OFF');
    db.run('BEGIN TRANSACTION');
    try {
      db.run(`
        CREATE TABLE conversations_new (
          id TEXT PRIMARY KEY,
          project_id TEXT,
          title TEXT DEFAULT '',
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now')),
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        )
      `);
      db.run(`
        INSERT INTO conversations_new (id, project_id, title, created_at, updated_at)
        SELECT id, project_id, title, created_at, updated_at FROM conversations
      `);
      db.run('DROP TABLE conversations');
      db.run('ALTER TABLE conversations_new RENAME TO conversations');
      db.run('CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(project_id)');
      const fkCheck = db.exec('PRAGMA foreign_key_check');
      if (fkCheck.length > 0 && fkCheck[0].values.length > 0) {
        throw new Error('外键迁移完整性检查失败');
      }

      db.run('COMMIT');

      logger.info('conversations 表外键迁移完成');
    } catch (err) {
      db.run('ROLLBACK');
      throw err;
    } finally {
      db.run('PRAGMA foreign_keys = ON');
    }
  } catch (error) {
    logger.error({ error }, 'conversations 外键迁移失败');
    throw error;
  }
};

/**
 * 迁移：为 agent_memories.source_conversation_id 添加 FK → conversations(id) ON DELETE SET NULL
 *
 * 背景：v1 表定义中 source_conversation_id 无 FK，删对话后该列保持原值（悬空引用）。
 * 加 FK 后新库自动 SET NULL；老库需重建表以补 FK（sql.js 不支持 ALTER TABLE ADD CONSTRAINT）。
 *
 * 幂等：检测 schema 是否已包含 `FOREIGN KEY (source_conversation_id)`，已含则跳过。
 * 安全：重建前先清理悬空引用（source_conversation_id NOT IN conversations → SET NULL），
 *       避免重建时 FK 校验失败。
 */
const migrateAgentMemoriesSourceConvFK = () => {
  if (!db) return;
  try {
    const schemaRows = db.exec(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='agent_memories'",
    );
    if (schemaRows.length === 0 || schemaRows[0].values.length === 0) return;
    const schema = String(schemaRows[0].values[0][0] || '');
    if (schema.includes('FOREIGN KEY (source_conversation_id)')) return;

    logger.info('检测到 agent_memories.source_conversation_id 缺少 FK，开始迁移...');

    // 清理悬空引用：source_conversation_id 不在 conversations 表中的设为 NULL
    const orphanRows = db.exec(
      'SELECT COUNT(*) as cnt FROM agent_memories WHERE source_conversation_id IS NOT NULL ' +
        'AND source_conversation_id NOT IN (SELECT id FROM conversations WHERE id IS NOT NULL)',
    );
    const orphanCount =
      orphanRows.length > 0 && orphanRows[0].values.length > 0
        ? Number(orphanRows[0].values[0][0])
        : 0;
    if (orphanCount > 0) {
      logger.info({ orphanCount }, '清理 agent_memories 悬空 source_conversation_id');
      db.run(
        'UPDATE agent_memories SET source_conversation_id = NULL ' +
          'WHERE source_conversation_id IS NOT NULL ' +
          'AND source_conversation_id NOT IN (SELECT id FROM conversations WHERE id IS NOT NULL)',
      );
    }

    db.run('PRAGMA foreign_keys = OFF');
    db.run('BEGIN TRANSACTION');
    try {
      db.run(`
        CREATE TABLE agent_memories_new (
          id TEXT PRIMARY KEY,
          project_id TEXT,
          type TEXT NOT NULL CHECK(type IN ('preference','design_decision','lesson','project_arc')),
          content TEXT NOT NULL,
          source_conversation_id TEXT,
          importance INTEGER NOT NULL DEFAULT 3 CHECK(importance BETWEEN 1 AND 5),
          verified_by_user INTEGER NOT NULL DEFAULT 0,
          last_used_at TEXT,
          use_count INTEGER NOT NULL DEFAULT 0,
          tags TEXT NOT NULL DEFAULT '[]',
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now')),
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
          FOREIGN KEY (source_conversation_id) REFERENCES conversations(id) ON DELETE SET NULL
        )
      `);
      db.run(`
        INSERT INTO agent_memories_new
          (id, project_id, type, content, source_conversation_id, importance,
           verified_by_user, last_used_at, use_count, tags, created_at, updated_at)
        SELECT
          id, project_id, type, content, source_conversation_id, importance,
          verified_by_user, last_used_at, use_count, tags, created_at, updated_at
        FROM agent_memories
      `);
      db.run('DROP TABLE agent_memories');
      db.run('ALTER TABLE agent_memories_new RENAME TO agent_memories');

      // 重建索引（DROP TABLE 会一并丢弃索引，需重新创建）
      db.run(`CREATE INDEX IF NOT EXISTS idx_agent_memories_project ON agent_memories(project_id)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_agent_memories_type ON agent_memories(type)`);
      db.run(
        `CREATE INDEX IF NOT EXISTS idx_agent_memories_importance ON agent_memories(importance DESC)`,
      );
      db.run(
        `CREATE INDEX IF NOT EXISTS idx_agent_memories_verified ON agent_memories(verified_by_user)`,
      );

      const fkCheck = db.exec('PRAGMA foreign_key_check');
      if (fkCheck.length > 0 && fkCheck[0].values.length > 0) {
        throw new Error('外键迁移完整性检查失败');
      }

      db.run('COMMIT');

      logger.info('agent_memories.source_conversation_id FK 迁移完成');
    } catch (err) {
      db.run('ROLLBACK');
      throw err;
    } finally {
      db.run('PRAGMA foreign_keys = ON');
    }
  } catch (error) {
    logger.error({ error }, 'agent_memories.source_conversation_id FK 迁移失败');
    throw error;
  }
};

interface SchemaMigration {
  version: number;
  name: string;
  up: () => void;
}

const SCHEMA_MIGRATIONS: SchemaMigration[] = [
  // Existing unversioned databases are adopted through this idempotent baseline migration.
  // New changes must be appended with a monotonically increasing version.
  { version: 1, name: 'baseline-schema', up: createTables },
];

const readSchemaVersion = (): number => {
  if (!db) throw new Error('数据库未初始化');
  const rows = db.exec('PRAGMA user_version');
  return rows.length && rows[0].values.length ? Number(rows[0].values[0][0]) : 0;
};

const runSchemaMigrations = (): void => {
  if (!db) throw new Error('数据库未初始化');
  let version = readSchemaVersion();
  const latestVersion = SCHEMA_MIGRATIONS.at(-1)?.version ?? 0;
  if (version > latestVersion) {
    throw new Error(
      `数据库 schema 版本 ${version} 高于当前应用支持的版本 ${latestVersion}。为避免旧版覆盖新数据，应用已停止数据库写入，请升级到较新版本。`,
    );
  }

  for (const migration of SCHEMA_MIGRATIONS) {
    if (migration.version <= version) continue;
    logger.info({ from: version, to: migration.version, name: migration.name }, '开始数据库迁移');
    migration.up();
    db.run(`PRAGMA user_version = ${migration.version}`);
    version = migration.version;
    logger.info({ version, name: migration.name }, '数据库迁移完成');
  }
};
/** Persist the current SQL.js image now; unlike the debounced path, errors propagate. */
export const flushDatabase = (): void => {
  if (!db) throw new Error('数据库未初始化');
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  saveRevision += 1;
  const dbPath = getDbPath();
  const buffer = Buffer.from(db.export());
  writeDbAtomic(dbPath, buffer);
};

export const closeDatabase = async (): Promise<void> => {
  if (closingDb) return closingDb;
  closingDb = (async () => {
    if (db) {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      if (pendingSave) {
        try {
          await pendingSave;
        } catch {
          // ignore errors from pending save, we'll do a final sync flush
        }
        pendingSave = null;
      }
      saveDatabaseSync();
      db.close();
      db = null;
      logger.info('数据库连接已关闭');
    }
  })();
  return closingDb;
};

/**
 * Export an immutable in-memory database image for a backup job.
 *
 * The returned Uint8Array is detached when transferred to the filesystem worker. Unlike reading
 * linggan.db later, it cannot drift when a subsequent debounced save atomically replaces that file.
 */
export const exportDatabaseSnapshot = (): Uint8Array => {
  if (!db) throw new Error('数据库未初始化，无法创建备份快照');
  return db.export();
};

export const query = <T>(sql: string, params: unknown[] = []): T[] => {
  if (!db) throw new Error('数据库未初始化');
  const stmt = db.prepare(sql);
  if (params.length > 0) {
    stmt.bind(params);
  }
  const results: T[] = [];
  while (stmt.step()) {
    const row = stmt.getAsObject() as T;
    results.push(row);
  }
  stmt.free();
  return results;
};

export const queryOne = <T>(sql: string, params: unknown[] = []): T | null => {
  const results = query<T>(sql, params);
  return results.length > 0 ? results[0] : null;
};

export const run = (sql: string, params: unknown[] = []): void => {
  if (!db) throw new Error('数据库未初始化');
  db.run(sql, params);
  scheduleSave();
};

/** Synchronous writes commit together; savepoints also support an enclosing transaction. */
export const withTransaction = <T>(operation: () => T): T => {
  if (!db) throw new Error('数据库未初始化');
  db.run('SAVEPOINT atomic_write');
  try {
    const result = operation();
    db.run('RELEASE SAVEPOINT atomic_write');
    scheduleSave();
    return result;
  } catch (error) {
    db.run('ROLLBACK TO SAVEPOINT atomic_write');
    db.run('RELEASE SAVEPOINT atomic_write');
    throw error;
  }
};

export default {
  initDatabase,
  closeDatabase,
  query,
  queryOne,
  run,
};
