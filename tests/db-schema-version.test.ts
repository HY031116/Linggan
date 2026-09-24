import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import initSqlJs, { type Database as SqlJsDatabase } from 'sql.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDatabase, initDatabase, query } from '../src/main/db.js';
import { setDataPath } from '../src/config/index.js';

let SQL: Awaited<ReturnType<typeof initSqlJs>>;
let dataDir = '';

beforeAll(async () => {
  SQL = await initSqlJs();
});

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-schema-version-'));
  setDataPath(dataDir);
});

afterEach(async () => {
  await closeDatabase();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const writeDatabase = (db: SqlJsDatabase): void => {
  fs.writeFileSync(path.join(dataDir, 'linggan.db'), Buffer.from(db.export()));
  db.close();
};

const openDatabaseFile = (): SqlJsDatabase =>
  new SQL.Database(fs.readFileSync(path.join(dataDir, 'linggan.db')));

const createUnversionedLegacyDatabase = (): SqlJsDatabase => {
  const db = new SQL.Database();
  db.run(`CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')),
    last_opened_at TEXT DEFAULT (datetime('now'))
  )`);
  db.run(`CREATE TABLE documents (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
    template_id TEXT DEFAULT '', file_path TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')),
    word_count INTEGER DEFAULT 0
  )`);
  db.run(`CREATE TABLE conversations (
    id TEXT PRIMARY KEY, project_id TEXT, title TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
  )`);
  db.run(`CREATE TABLE messages (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL,
    content TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')), token_count INTEGER DEFAULT 0,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  )`);
  db.run(`CREATE TABLE message_attachments (
    id TEXT PRIMARY KEY, message_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
    project_id TEXT, kind TEXT NOT NULL CHECK(kind IN ('image')), path TEXT NOT NULL,
    media_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE,
    FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
  )`);
  db.run(`CREATE TABLE agent_memories (
    id TEXT PRIMARY KEY, project_id TEXT, type TEXT NOT NULL,
    content TEXT NOT NULL, source_conversation_id TEXT, importance INTEGER NOT NULL DEFAULT 3,
    verified_by_user INTEGER NOT NULL DEFAULT 0, last_used_at TEXT, use_count INTEGER NOT NULL DEFAULT 0,
    tags TEXT NOT NULL DEFAULT '[]', created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
  )`);
  db.run("INSERT INTO projects (id,name) VALUES ('p1','项目')");
  db.run("INSERT INTO conversations (id,project_id,title) VALUES ('c1','p1','历史对话')");
  db.run(
    "INSERT INTO messages (id,conversation_id,role,content) VALUES ('m1','c1','user','历史内容')",
  );
  db.run(
    "INSERT INTO message_attachments (id,message_id,conversation_id,project_id,kind,path,media_type,size_bytes) VALUES ('a1','m1','c1','p1','image','assets/old.png','image/png',42)",
  );
  db.run(
    "INSERT INTO agent_memories (id,project_id,type,content,source_conversation_id) VALUES ('mem1','p1','lesson','历史教训','c1')",
  );
  return db;
};

describe('schema version migrations', () => {
  it('adopts an unversioned old database, preserves user data, and is idempotent', async () => {
    writeDatabase(createUnversionedLegacyDatabase());

    await initDatabase();
    expect(query<{ user_version: number }>('PRAGMA user_version')[0].user_version).toBe(1);
    expect(query<{ id: string; content: string }>('SELECT id, content FROM messages')).toEqual([
      { id: 'm1', content: '历史内容' },
    ]);
    expect(query<{ id: string; path: string }>('SELECT id, path FROM message_attachments')).toEqual(
      [{ id: 'a1', path: 'assets/old.png' }],
    );
    expect(
      query<{ id: string; source_conversation_id: string }>(
        'SELECT id, source_conversation_id FROM agent_memories',
      ),
    ).toEqual([{ id: 'mem1', source_conversation_id: 'c1' }]);
    expect(query<{ name: string }>('PRAGMA table_info(messages)').map((row) => row.name)).toContain(
      'agent_meta',
    );
    await closeDatabase();

    await initDatabase();
    expect(query<{ user_version: number }>('PRAGMA user_version')[0].user_version).toBe(1);
    expect(query<{ id: string }>('SELECT id FROM messages')).toEqual([{ id: 'm1' }]);
  });

  it('rejects a database from a newer app without modifying its file', async () => {
    const db = new SQL.Database();
    db.run('CREATE TABLE future_data (id TEXT PRIMARY KEY)');
    db.run("INSERT INTO future_data VALUES ('preserve-me')");
    db.run('PRAGMA user_version = 99');
    writeDatabase(db);

    await expect(initDatabase()).rejects.toThrow(/高于当前应用支持的版本/);
    const reopened = openDatabaseFile();
    expect(reopened.exec('PRAGMA user_version')[0].values[0][0]).toBe(99);
    expect(reopened.exec('SELECT id FROM future_data')[0].values[0][0]).toBe('preserve-me');
    expect(reopened.exec("SELECT name FROM sqlite_master WHERE name = 'projects'")).toHaveLength(0);
    reopened.close();
  });

  it('does not persist a failed legacy baseline or advance its version', async () => {
    const db = new SQL.Database();
    db.run('CREATE TABLE messages (id TEXT PRIMARY KEY)');
    writeDatabase(db);

    await expect(initDatabase()).rejects.toThrow();
    const reopened = openDatabaseFile();
    expect(reopened.exec('PRAGMA user_version')[0].values[0][0]).toBe(0);
    expect(reopened.exec('PRAGMA table_info(messages)')[0].values.map((row) => row[1])).toEqual([
      'id',
    ]);
    reopened.close();
  });
});
