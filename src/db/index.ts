import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import path from 'path';
import fs from 'fs';
import { getConfig } from '../config/index.js';
import { logger } from '../utils/logger.js';

let db: SqlJsDatabase | null = null;

// 获取数据库实例
export const getDatabase = (): SqlJsDatabase => {
  if (!db) {
    throw new Error('数据库未初始化，请先调用 initDatabase()');
  }
  return db;
};

// 保存数据库到文件
const saveDatabase = () => {
  if (!db) return;
  const config = getConfig();
  const data = db.export();
  const buffer = Buffer.from(data);
  fs.writeFileSync(config.storage.db_path, buffer);
};

// 数据库初始化
export const initDatabase = async (): Promise<void> => {
  const config = getConfig();

  // 初始化 SQL.js
  const SQL = await initSqlJs();

  // 确保目录存在
  const dbDir = path.dirname(config.storage.db_path);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  // 加载或创建数据库
  if (fs.existsSync(config.storage.db_path)) {
    const buffer = fs.readFileSync(config.storage.db_path);
    db = new SQL.Database(buffer);
    logger.info({ dbPath: config.storage.db_path }, '数据库已加载');
  } else {
    db = new SQL.Database();
    logger.info({ dbPath: config.storage.db_path }, '新数据库已创建');
  }

  // 创建表
  createTables();

  // 保存到文件
  saveDatabase();

  logger.info('数据库初始化完成');
};

// 创建表
const createTables = () => {
  if (!db) return;

  // 项目表
  db.run(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT DEFAULT '',
      feishu_folder_token TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // 文档表
  db.run(`
    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      feishu_doc_token TEXT,
      local_path TEXT,
      version INTEGER DEFAULT 1,
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    )
  `);

  // 会话表
  db.run(`
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      chat_id TEXT,
      project_id TEXT,
      state TEXT DEFAULT 'idle',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
    )
  `);

  // 消息表
  db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    )
  `);

  // 文档切片表（用于 RAG）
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

  // 反馈表
  db.run(`
    CREATE TABLE IF NOT EXISTS feedback (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // 审计日志表
  db.run(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // 白名单表
  db.run(`
    CREATE TABLE IF NOT EXISTS whitelist (
      user_id TEXT PRIMARY KEY,
      name TEXT,
      added_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // 群绑定表
  db.run(`
    CREATE TABLE IF NOT EXISTS chat_bindings (
      chat_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // 统计表
  db.run(`
    CREATE TABLE IF NOT EXISTS statistics (
      id TEXT PRIMARY KEY,
      date TEXT NOT NULL UNIQUE,
      llm_calls INTEGER DEFAULT 0,
      active_users INTEGER DEFAULT 0,
      tokens_used INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // 数据库迁移：添加缺失的列
  try {
    const columns = db.exec("PRAGMA table_info(conversations)");
    const colNames = columns[0]?.values.map((row: any) => row[1]) || [];
    
    if (!colNames.includes('state_data')) {
      db.run('ALTER TABLE conversations ADD COLUMN state_data TEXT');
      logger.info('迁移: conversations 表添加 state_data 列');
    }
  } catch (e) {
    logger.warn({ error: e }, '数据库迁移跳过');
  }

  // 创建索引
  db.run(`CREATE INDEX IF NOT EXISTS idx_documents_project ON documents(project_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_doc_chunks_doc ON doc_chunks(doc_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_doc_chunks_project ON doc_chunks(project_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs(user_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_statistics_date ON statistics(date)`);

  logger.info('数据库表已创建');
};

// 关闭数据库
export const closeDatabase = () => {
  if (db) {
    saveDatabase();
    db.close();
    db = null;
    logger.info('数据库连接已关闭');
  }
};

// 辅助函数：执行查询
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

// 辅助函数：执行单条查询
export const queryOne = <T>(sql: string, params: unknown[] = []): T | null => {
  const results = query<T>(sql, params);
  return results.length > 0 ? results[0] : null;
};

// 辅助函数：执行更新
export const run = (sql: string, params: unknown[] = []): void => {
  if (!db) throw new Error('数据库未初始化');
  db.run(sql, params);
  saveDatabase();
};

export default {
  initDatabase,
  getDatabase,
  closeDatabase,
  query,
  queryOne,
  run,
};
