import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { IpcMain } from 'electron';
import { beforeAll, afterAll, beforeEach, it, expect, vi } from 'vitest';
import { initDatabase, closeDatabase, run, queryOne } from '../src/main/db.js';
import { registerDesignTaskIpc } from '../src/main/ipc/design-task.js';
import {
  getOrCreateConvState,
  removeConversationState,
  setConversationPermissionMode,
} from '../src/main/ipc/conversation-state.js';
import { SYSTEM_PROMPT, buildContextMessages } from '../src/main/ipc/chat-context.js';
import { getDesignTask, type DesignTask } from '../src/services/design-task.js';

const dataRoot = path.join(os.tmpdir(), `linggan-task-ipc-${process.pid}-${Date.now()}`);
vi.mock('../src/config/index.js', () => ({
  getDataPath: () => dataRoot,
  getConfig: () => ({ llm: { context_window: 100000, context_reserve_ratio: 0.25 } }),
}));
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

type Handler = (
  event: unknown,
  raw: unknown,
) => Promise<{ success: boolean; data?: DesignTask; error?: string }>;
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
  removeConversationState('conv');
  removeConversationState('other-conv');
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
  run("INSERT INTO conversations (id, project_id, title) VALUES ('conv', 'proj', '设计讨论')");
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

const createTask = (conversationId = 'conv') =>
  handlers.get('design-task:create')!(null, {
    projectId: 'proj',
    conversationId,
    goal: '设计战斗系统',
    primaryDimensionIds: ['systems'],
    relatedDimensionIds: ['economy_numbers'],
  });

it('面板创建草稿、列表读取、确认绑定到对话并恢复阶段上下文', async () => {
  const created = await createTask();
  expect(created.success).toBe(true);
  const task = created.data!;
  expect(task.status).toBe('draft');
  expect(task.skeleton.map((stage) => stage.stage)).toEqual([2, 3, 5]);
  const conv = getOrCreateConvState('conv', 'proj', SYSTEM_PROMPT);
  expect(buildContextMessages(conv, 'proj', undefined)[0].content).toContain(task.id);
  const listed = await handlers.get('design-task:list')!(null, { projectId: 'proj' });
  expect(listed.data).toEqual(expect.arrayContaining([expect.objectContaining({ id: task.id })]));
  const confirmed = await handlers.get('design-task:confirm')!(null, {
    taskId: task.id,
    conversationId: 'conv',
  });
  expect(confirmed.success).toBe(true);
  expect(getDesignTask(task.id)).toMatchObject({ status: 'running', lastConversationId: 'conv' });
  expect(buildContextMessages(conv, 'proj', undefined)[0].content).toContain('当前设计任务');
  expect(
    (await handlers.get('design-task:confirm')!(null, { taskId: task.id, conversationId: 'conv' }))
      .success,
  ).toBe(false);
});

it('Ask 模式不能从面板创建或确认，草稿状态保持不变', async () => {
  const created = await createTask();
  setConversationPermissionMode(getOrCreateConvState('conv', 'proj', SYSTEM_PROMPT), 'ask');
  expect(await createTask()).toMatchObject({
    success: false,
    error: expect.stringContaining('Ask'),
  });
  expect(
    await handlers.get('design-task:confirm')!(null, {
      taskId: created.data!.id,
      conversationId: 'conv',
    }),
  ).toMatchObject({ success: false });
  expect(getDesignTask(created.data!.id)?.status).toBe('draft');
});

it('拒绝不存在或其他项目的对话；确认失败不改变状态与绑定', async () => {
  expect((await createTask('missing')).success).toBe(false);
  const created = await createTask();
  run("INSERT INTO projects (id, name) VALUES ('other', '另一个项目')");
  run(
    "INSERT INTO conversations (id, project_id, title) VALUES ('other-conv', 'other', '其他对话')",
  );
  expect((await createTask('other-conv')).success).toBe(false);
  expect(
    (
      await handlers.get('design-task:confirm')!(null, {
        taskId: created.data!.id,
        conversationId: 'other-conv',
      })
    ).success,
  ).toBe(false);
  expect(getDesignTask(created.data!.id)).toMatchObject({
    status: 'draft',
    lastConversationId: 'conv',
  });
});

it('同一对话不同时确认两个运行任务，生成期间不创建草稿', async () => {
  const first = await createTask();
  const second = await createTask();
  await handlers.get('design-task:confirm')!(null, {
    taskId: first.data!.id,
    conversationId: 'conv',
  });
  expect(
    (
      await handlers.get('design-task:confirm')!(null, {
        taskId: second.data!.id,
        conversationId: 'conv',
      })
    ).success,
  ).toBe(false);
  expect(getDesignTask(second.data!.id)?.status).toBe('draft');
  getOrCreateConvState('conv', 'proj', SYSTEM_PROMPT).abortController = new AbortController();
  expect((await createTask()).success).toBe(false);
});

it('暂停任务续作同样校验 Ask 权限并绑定当前对话', async () => {
  const created = await createTask();
  const taskId = created.data!.id;
  await handlers.get('design-task:confirm')!(null, { taskId, conversationId: 'conv' });
  await handlers.get('design-task:pause')!(null, { taskId });
  const conv = getOrCreateConvState('conv', 'proj', SYSTEM_PROMPT);
  setConversationPermissionMode(conv, 'ask');
  expect(
    (await handlers.get('design-task:resume')!(null, { taskId, conversationId: 'conv' })).success,
  ).toBe(false);
  expect(getDesignTask(taskId)?.status).toBe('paused');
  setConversationPermissionMode(conv, 'edit');
  expect(
    (await handlers.get('design-task:resume')!(null, { taskId, conversationId: 'conv' })).success,
  ).toBe(true);
});
