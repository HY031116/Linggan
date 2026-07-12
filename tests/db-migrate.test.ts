import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { migrateProjectDocsDir } from '../src/main/db.js';

let SQL: Awaited<ReturnType<typeof initSqlJs>>;

beforeAll(async () => {
  SQL = await initSqlJs();
});

const createOldSchemaDb = (): SqlJsDatabase => {
  const db = new SQL.Database();
  db.run(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      last_opened_at TEXT DEFAULT (datetime('now'))
    )
  `);
  db.run("INSERT INTO projects (id, name, description) VALUES ('p1', '旧项目', '')");
  return db;
};

const createNewSchemaDb = (): SqlJsDatabase => {
  const db = new SQL.Database();
  db.run(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT DEFAULT '',
      docs_dir TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      last_opened_at TEXT DEFAULT (datetime('now'))
    )
  `);
  return db;
};

const hasDocsDirColumn = (db: SqlJsDatabase): boolean => {
  const rows = db.exec("SELECT sql FROM sqlite_master WHERE type='table' AND name='projects'");
  if (rows.length === 0 || rows[0].values.length === 0) return false;
  const schema = String(rows[0].values[0][0] || '');
  return schema.includes('docs_dir');
};

const getDocsDirValue = (db: SqlJsDatabase, id: string): string | null => {
  const rows = db.exec('SELECT docs_dir FROM projects WHERE id = ?', [id]);
  if (rows.length === 0 || rows[0].values.length === 0) return null;
  return String(rows[0].values[0][0] ?? '');
};

describe('migrateProjectDocsDir', () => {
  it('旧 schema 缺 docs_dir 时，迁移后字段存在且已有数据保留', () => {
    const db = createOldSchemaDb();
    expect(hasDocsDirColumn(db)).toBe(false);

    migrateProjectDocsDir(db);

    expect(hasDocsDirColumn(db)).toBe(true);
    expect(getDocsDirValue(db, 'p1')).toBe('');
  });

  it('迁移后可对 docs_dir 写入并读取', () => {
    const db = createOldSchemaDb();
    migrateProjectDocsDir(db);

    db.run('UPDATE projects SET docs_dir = ? WHERE id = ?', ['/tmp/docs', 'p1']);
    expect(getDocsDirValue(db, 'p1')).toBe('/tmp/docs');
  });

  it('新 schema 已含 docs_dir 时，迁移为幂等 no-op', () => {
    const db = createNewSchemaDb();
    db.run("INSERT INTO projects (id, name, docs_dir) VALUES ('p2', '新项目', '/custom')");
    expect(hasDocsDirColumn(db)).toBe(true);

    migrateProjectDocsDir(db);

    expect(hasDocsDirColumn(db)).toBe(true);
    expect(getDocsDirValue(db, 'p2')).toBe('/custom');
  });

  it('空 db（无 projects 表）时迁移不抛错', () => {
    const db = new SQL.Database();
    expect(() => migrateProjectDocsDir(db)).not.toThrow();
  });
});
