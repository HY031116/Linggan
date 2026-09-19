/**
 * delete_document 工具单元测试
 *
 * 覆盖：
 * - 权限分组：WRITE_TOOLS（Edit 可用）、不在 READ_ONLY_TOOLS / SUB_AGENT_TOOLS、sequential
 * - Ask 模式 / 专家子 Agent 被权限闸拦截（不弹卡片、不调用删除服务）
 * - 前置校验：无项目 / 文档不存在 / 跨项目文档
 * - 确认卡片流程：确认删除才执行、取消/跳过/abort 一律不删、成功后回调 onDocumentDeleted
 * - 参数校验：doc_id 非空
 *
 * 测试隔离与 ask-user-tool.test.ts 同构：logger/db/config mock + main.js 捕获 chat:ask-user 事件。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  rendererEvents: [] as Array<{ channel: string; payload: Record<string, unknown> }>,
  getDocumentById: vi.fn(),
  deleteDocument: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/main/main.js', () => ({
  getMainWebContents: () => ({
    send: (channel: string, payload: Record<string, unknown>) =>
      mocks.rendererEvents.push({ channel, payload }),
    isDestroyed: () => false,
  }),
}));

vi.mock('../src/main/services/document.js', () => ({
  getDocumentById: mocks.getDocumentById,
  deleteDocument: mocks.deleteDocument,
}));

import {
  resetTools,
  executeToolCall,
  getTool,
  READ_ONLY_TOOLS,
  WRITE_TOOLS,
  SUB_AGENT_TOOLS,
  type AgentContext,
  type AgentToolCall,
} from '../src/agents/tools.js';
import { registerDeleteDocumentTool } from '../src/agents/builtin-tools/doc-delete.js';
import { resolveAskUser, cancelPendingAskUsers } from '../src/agents/builtin-tools/ask-user.js';

const makeCall = (args: Record<string, unknown>): AgentToolCall => ({
  id: 'call_delete',
  name: 'delete_document',
  arguments: args,
});

const makeContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  conversationId: 'conv_test',
  requestId: 'req_test',
  permissionMode: 'edit',
  ...overrides,
});

const doc = { id: 'doc_1', project_id: 'proj_test', title: '战斗系统设计' } as never;

const askEvents = () => mocks.rendererEvents.filter((e) => e.channel === 'chat:ask-user');

/** 回填等待中的确认卡片（上下文必须与发起时一致） */
const confirm = (
  questionId: string,
  answer: { answer: string; selectedOption?: string; skipped?: boolean },
) =>
  resolveAskUser({
    questionId,
    projectId: 'proj_test',
    conversationId: 'conv_test',
    requestId: 'req_test',
    ...answer,
  });

beforeEach(() => {
  mocks.rendererEvents.length = 0;
  resetTools();
  registerDeleteDocumentTool();
  vi.clearAllMocks();
  mocks.getDocumentById.mockReturnValue(doc);
});

afterEach(() => {
  // 清掉可能因用例失败泄漏的等待中的确认卡片，避免跨用例污染
  cancelPendingAskUsers({});
});

describe('delete_document — 注册与权限分组', () => {
  it('注册成功，归入 WRITE_TOOLS，不在 READ_ONLY_TOOLS / SUB_AGENT_TOOLS', () => {
    expect(getTool('delete_document')).toBeDefined();
    expect(WRITE_TOOLS).toContain('delete_document');
    expect(READ_ONLY_TOOLS).not.toContain('delete_document');
    expect(SUB_AGENT_TOOLS).not.toContain('delete_document');
  });

  it('executionMode 为 sequential（危险操作串行执行）', () => {
    expect(getTool('delete_document')?.executionMode).toBe('sequential');
  });

  it('Ask 模式被权限闸拦截：不弹确认卡片、不调用删除服务', async () => {
    const result = await executeToolCall(
      makeCall({ doc_id: 'doc_1' }),
      makeContext({ permissionMode: 'ask' }),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
    expect(askEvents()).toHaveLength(0);
    expect(mocks.deleteDocument).not.toHaveBeenCalled();
  });

  it('专家子 Agent 被权限闸拦截', async () => {
    const result = await executeToolCall(
      makeCall({ doc_id: 'doc_1' }),
      makeContext({ isSubAgent: true }),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
    expect(askEvents()).toHaveLength(0);
    expect(mocks.deleteDocument).not.toHaveBeenCalled();
  });
});

describe('delete_document — 前置校验', () => {
  it('未选择项目时拒绝', async () => {
    const result = await executeToolCall(
      makeCall({ doc_id: 'doc_1' }),
      makeContext({ projectId: null }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('没有选择项目');
    expect(askEvents()).toHaveLength(0);
    expect(mocks.deleteDocument).not.toHaveBeenCalled();
  });

  it('文档不存在时拒绝', async () => {
    mocks.getDocumentById.mockReturnValue(null);
    const result = await executeToolCall(makeCall({ doc_id: 'doc_ghost' }), makeContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('不存在');
    expect(askEvents()).toHaveLength(0);
    expect(mocks.deleteDocument).not.toHaveBeenCalled();
  });

  it('跨项目文档拒绝删除（硬校验归属）', async () => {
    mocks.getDocumentById.mockReturnValue({ ...doc, project_id: 'proj_other' } as never);
    const result = await executeToolCall(makeCall({ doc_id: 'doc_1' }), makeContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('其他项目');
    expect(askEvents()).toHaveLength(0);
    expect(mocks.deleteDocument).not.toHaveBeenCalled();
  });
});

describe('delete_document — 确认卡片流程', () => {
  it('用户点「确认删除」才真正删除：调用服务、触发 onDocumentDeleted、返回删除标记', async () => {
    mocks.deleteDocument.mockReturnValue(true);
    const onDocumentDeleted = vi.fn();
    const handlerPromise = executeToolCall(
      makeCall({ doc_id: 'doc_1' }),
      makeContext({ onDocumentDeleted }),
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(askEvents()).toHaveLength(1);
    const questionId = askEvents()[0].payload.questionId as string;
    expect(askEvents()[0].payload.question).toContain('战斗系统设计');
    confirm(questionId, { answer: '确认删除', selectedOption: '确认删除' });

    const result = await handlerPromise;
    expect(result.success).toBe(true);
    expect(result.documentDeleted).toBe(true);
    expect(result.documentId).toBe('doc_1');
    expect(result.documentTitle).toBe('战斗系统设计');
    expect(mocks.deleteDocument).toHaveBeenCalledTimes(1);
    expect(mocks.deleteDocument).toHaveBeenCalledWith('doc_1');
    expect(onDocumentDeleted).toHaveBeenCalledWith('doc_1');
    expect(result.content).toContain('已永久删除');
    expect(result.content).toContain('assets 图片已保留');
  });

  it('用户点「取消」：不删除，返回友好提示', async () => {
    const handlerPromise = executeToolCall(makeCall({ doc_id: 'doc_1' }), makeContext());

    await new Promise((r) => setTimeout(r, 20));
    const questionId = askEvents()[0].payload.questionId as string;
    confirm(questionId, { answer: '取消', selectedOption: '取消' });

    const result = await handlerPromise;
    expect(result.success).toBe(true);
    expect(result.content).toContain('取消了删除');
    expect(result.documentDeleted).toBeUndefined();
    expect(mocks.deleteDocument).not.toHaveBeenCalled();
  });

  it('停止生成（AbortSignal）以 skipped 收口：不删除、不悬挂', async () => {
    const controller = new AbortController();
    const handlerPromise = executeToolCall(
      makeCall({ doc_id: 'doc_1' }),
      makeContext({ signal: controller.signal }),
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(askEvents()).toHaveLength(1);
    controller.abort();

    const result = await handlerPromise;
    expect(result.success).toBe(true);
    expect(result.content).toContain('取消了删除');
    expect(mocks.deleteDocument).not.toHaveBeenCalled();
  });

  it('用户显式跳过问题卡片：同样不删除', async () => {
    const handlerPromise = executeToolCall(makeCall({ doc_id: 'doc_1' }), makeContext());

    await new Promise((r) => setTimeout(r, 20));
    const questionId = askEvents()[0].payload.questionId as string;
    confirm(questionId, { answer: '', skipped: true });

    const result = await handlerPromise;
    expect(result.success).toBe(true);
    expect(mocks.deleteDocument).not.toHaveBeenCalled();
  });
});

describe('delete_document — 参数校验', () => {
  it('doc_id 为空被拒绝（不弹卡片）', async () => {
    const result = await executeToolCall(makeCall({ doc_id: '' }), makeContext());
    expect(result.success).toBe(false);
    expect(result.content).toContain('参数错误');
    expect(askEvents()).toHaveLength(0);
    expect(mocks.deleteDocument).not.toHaveBeenCalled();
  });
});
