import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { IpcMain } from 'electron';
import { beforeAll, afterAll, beforeEach, it, expect, vi } from 'vitest';
import { initDatabase, closeDatabase, run, queryOne } from '../src/main/db.js';
import { registerDesignTaskIpc } from '../src/main/ipc/design-task.js';

const dataRoot = path.join(os.tmpdir(), `linggan-task-ipc-${process.pid}-${Date.now()}`);
vi.mock('../src/config/index.js', () => ({ getDataPath: () => dataRoot }));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../src/main/main.js', () => ({
  getMainWebContents: () => ({ send, isDestroyed: () => false }),
}));
vi.mock('../src/main/services/document.js', async () => {
  const db = await import('../src/main/db.js');
  return {
    getDocumentById: (id: string) => db.queryOne('SELECT * FROM documents WHERE id = ?', [id]),
  };
});

type Handler = (event: unknown, raw: unknown) => Promise<{ success: boolean }>;
const handlers = new Map<string, Handler>();
beforeAll(async () => {
  await initDatabase();
  registerDesignTaskIpc({
    handle: (name: string, handler: Handler) => handlers.set(name, handler),
  } as unknown as IpcMain);
});
afterAll(async () => {
  await closeDatabase();
  fs.rmSync(dataRoot, { recursive: true, force: true });
});
beforeEach(() => {
  run('DROP TRIGGER IF EXISTS reject_setting');
  run('DELETE FROM projects');
  run("INSERT INTO projects (id, name) VALUES ('proj', '测试')");
  run("INSERT INTO documents (id, project_id, title) VALUES ('doc', 'proj', '战斗')");
  run(
    `INSERT INTO design_tasks (id, project_id, goal, target_doc_ids) VALUES ('task', 'proj', '设计', '["doc"]')`,
  );
  run(
    "INSERT INTO design_questions (id, task_id, project_id, question) VALUES ('q', 'task', 'proj', '生命值？')",
  );
  send.mockClear();
});

const resolve = () =>
  handlers.get('design-task:resolve-question')!(null, {
    questionId: 'q',
    resolution: '150',
    target: 'key_setting',
    keySetting: { key: '生命值', concept: 'hp', value: '150' },
  });
const question = () =>
  queryOne<{ status: string; resolution: string | null }>(
    'SELECT status, resolution FROM design_questions WHERE id = ?',
    ['q'],
  );

it('来源文档已删除时保留未决状态，允许改用仅记录重试', async () => {
  run("DELETE FROM documents WHERE id = 'doc'");
  expect((await resolve()).success).toBe(false);
  expect(question()).toEqual({ status: 'open', resolution: null });
  expect(
    (
      await handlers.get('design-task:resolve-question')!(null, {
        questionId: 'q',
        resolution: '150',
        target: 'none',
      })
    ).success,
  ).toBe(true);
});

it('关键设定写入失败时回滚裁决；重试后两项一起提交且不重复', async () => {
  run(
    "CREATE TRIGGER reject_setting BEFORE INSERT ON key_settings BEGIN SELECT RAISE(ABORT, 'test failure'); END",
  );
  expect((await resolve()).success).toBe(false);
  expect(question()).toEqual({ status: 'open', resolution: null });
  expect(send).not.toHaveBeenCalled();
  run('DROP TRIGGER reject_setting');
  expect((await resolve()).success).toBe(true);
  expect(question()).toEqual({ status: 'resolved', resolution: '150' });
  expect(queryOne<{ value: string }>('SELECT value FROM key_settings')).toEqual({ value: '150' });
  expect((await resolve()).success).toBe(false);
  expect(queryOne<{ count: number }>('SELECT count(*) AS count FROM key_settings')?.count).toBe(1);
});
