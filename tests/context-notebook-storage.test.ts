import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import { initDatabase, closeDatabase, run } from '../src/main/db.js';
import { openContextNotebook } from '../src/main/services/context-notebook.js';
import {
  getMessagesByConversationId,
  clearConversation,
  deleteConversation,
} from '../src/main/services/conversation.js';
import { makeContextLimits } from '../src/services/context-budget.js';

const root = path.join(os.tmpdir(), `linggan-notebook-${process.pid}-${Date.now()}`);
vi.mock('../src/config/index.js', () => ({ getDataPath: () => root }));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
beforeAll(async () => {
  await initDatabase();
  run("INSERT INTO projects (id, name) VALUES ('p', '项目')");
  run("INSERT INTO conversations (id, project_id) VALUES ('c', 'p')");
  run("INSERT INTO conversations (id, project_id) VALUES ('other', 'p')");
  run(
    "INSERT INTO messages (id, conversation_id, role, content) VALUES ('m', 'c', 'user', '拒绝自动拾取')",
  );
});
afterAll(async () => {
  await closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

it('跨重启保留笔记和原始 ID，清空对话后两者均不再召回', async () => {
  const book = openContextNotebook('c', 'p');
  book.capture(getMessagesByConversationId('c'));
  book.save({ content: '用户拒绝自动拾取', sourceIds: ['m'], supersedes: [] });
  await closeDatabase();
  await initDatabase();
  const restored = openContextNotebook('c', 'p');
  restored.capture(getMessagesByConversationId('c'));
  expect(restored.search('自动拾取')).toHaveLength(2);
  expect(restored.read('m').content).toBe('拒绝自动拾取');
  const prepared = await restored.prepare(
    getMessagesByConversationId('c'),
    [],
    makeContextLimits(8000, 1000),
    vi.fn(),
  );
  expect(prepared.messages.some((m) => m.contextType === 'notes')).toBe(true);
  expect(() => openContextNotebook('c', null)).toThrow();
  const other = openContextNotebook('other', 'p');
  expect(other.search('自动拾取')).toHaveLength(0);
  expect(() => other.save({ content: '跨会话来源', sourceIds: ['m'], supersedes: [] })).toThrow();
  run(
    "INSERT INTO messages (id, conversation_id, role, content) VALUES ('removed', 'c', 'user', '旧方案已撤回')",
  );
  const withRemovedSource = openContextNotebook('c', 'p');
  withRemovedSource.capture(getMessagesByConversationId('c'));
  withRemovedSource.save({ content: '旧方案已撤回', sourceIds: ['removed'], supersedes: [] });
  run("DELETE FROM messages WHERE id = 'removed'");
  expect(openContextNotebook('c', 'p').search('旧方案')).toHaveLength(0);
  expect(clearConversation('c')).toBe(true);
  const cleared = openContextNotebook('c', 'p');
  cleared.capture(getMessagesByConversationId('c'));
  expect(cleared.search('自动拾取')).toHaveLength(0);
  expect(() =>
    book.save({ content: '清空后旧执行不能重新写入', sourceIds: ['m'], supersedes: [] }),
  ).toThrow();
  expect(deleteConversation('c')).toBe(true);
  expect(() => openContextNotebook('c', 'p')).toThrow();
});
