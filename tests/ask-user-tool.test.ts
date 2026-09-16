/**
 * ask_user 交互问答工具测试
 *
 * 覆盖：
 * - 权限分组：READ_ONLY_TOOLS（Ask/Edit 均可用）、不在 SUB_AGENT_TOOLS（专家不能问用户）
 * - 专家子 Agent 调用被权限闸拦截（防多专家并发抢提问通道）
 * - 正常流程：发起提问 → 渲染进程事件（chat:ask-user）→ resolveAskUser 回填 → 工具结果含用户回答
 * - 上下文匹配：跨对话/跨 request 的回答注入被拒绝（工具继续等待）
 * - 取消级联：AbortSignal 触发后以 skipped 收口，不悬挂
 * - skipped / 选项回答的格式化
 * - 参数校验：question 必填、options 数量与长度限制
 *
 * 测试隔离：与 agent-team.test.ts 同构 —— logger/db/config mock，
 * main/main.js mock 捕获 chat:ask-user 事件。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const mocks = vi.hoisted(() => ({
  tempDir: '',
  rendererEvents: [] as Array<{ channel: string; payload: Record<string, unknown> }>,
  mockConfig: {
    llm: { context_window: 256000, provider: 'deepseek', model: 'deepseek-chat' } as Record<
      string,
      unknown
    >,
  },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/config/index.js', () => ({
  getDataPath: () => mocks.tempDir,
  getConfig: () => mocks.mockConfig,
}));

vi.mock('../src/main/db.js', () => ({
  query: vi.fn(() => []),
  queryOne: vi.fn(() => undefined),
  run: vi.fn(),
}));

vi.mock('../src/main/main.js', () => ({
  getMainWebContents: () => ({
    send: (channel: string, payload: Record<string, unknown>) =>
      mocks.rendererEvents.push({ channel, payload }),
    isDestroyed: () => false,
  }),
}));

import {
  resetTools,
  executeToolCall,
  toolsToFunctionSchema,
  READ_ONLY_TOOLS,
  WRITE_TOOLS,
  SUB_AGENT_TOOLS,
  type AgentContext,
  type AgentToolCall,
} from '../src/agents/tools.js';
import {
  registerAskUserTool,
  resolveAskUser,
  cancelPendingAskUsers,
  pendingAskUserCount,
  formatUserAnswer,
} from '../src/agents/builtin-tools/ask-user.js';

const makeMainContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  conversationId: 'conv_test',
  requestId: 'req_test',
  permissionMode: 'edit',
  ...overrides,
});

/** 回答回填必须带完整上下文（与工具发起时的 context 一致才能匹配） */
const makeAnswer = (questionId: string, answer: string, extra: Record<string, unknown> = {}) => ({
  questionId,
  answer,
  projectId: 'proj_test',
  conversationId: 'conv_test',
  requestId: 'req_test',
  ...extra,
});

const makeAskCall = (
  args: Record<string, unknown>,
  overrides: Partial<AgentToolCall> = {},
): AgentToolCall => ({
  id: 'c1',
  name: 'ask_user',
  arguments: args,
  ...overrides,
});

const askEvents = () => mocks.rendererEvents.filter((e) => e.channel === 'chat:ask-user');

beforeEach(() => {
  mocks.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-ask-user-'));
  mocks.rendererEvents.length = 0;
  resetTools();
  registerAskUserTool();
});

afterEach(() => {
  // 清掉可能因用例失败泄漏的等待中的提问，避免跨用例污染
  cancelPendingAskUsers({});
  fs.rmSync(mocks.tempDir, { recursive: true, force: true });
});

describe('ask_user — 权限分组', () => {
  it('归入 READ_ONLY_TOOLS（Ask/Edit 均可用），不在 SUB_AGENT_TOOLS（专家不能问用户）', () => {
    expect(READ_ONLY_TOOLS).toContain('ask_user');
    expect(WRITE_TOOLS).toContain('ask_user');
    expect(SUB_AGENT_TOOLS).not.toContain('ask_user');
  });

  it('主 Agent 工具 schema 可见（含 question / options 参数）', () => {
    const schema = toolsToFunctionSchema([...READ_ONLY_TOOLS]);
    const ask = schema.find((t) => t.function.name === 'ask_user');
    expect(ask).toBeDefined();
    const names = (ask!.function.parameters as { properties: Record<string, unknown> }).properties;
    expect(names.question).toBeDefined();
    expect(names.options).toBeDefined();
  });

  it('专家子 Agent 调用被权限闸拦截（问题统一由主 Agent 汇聚）', async () => {
    const result = await executeToolCall(
      makeAskCall({ question: '选哪个方案？' }),
      makeMainContext({ isSubAgent: true }),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
  });
});

describe('ask_user — 提问与回答流程', () => {
  it('发起提问 → 事件推送渲染进程 → 回答回填 → 工具结果含用户回答', async () => {
    const context = makeMainContext();
    const handlerPromise = executeToolCall(
      makeAskCall({ question: '战斗用回合制还是即时制？', options: ['回合制', '即时制'] }),
      context,
    );

    // handler 阻塞期间事件已送达渲染进程
    await new Promise((r) => setTimeout(r, 20));
    expect(askEvents()).toHaveLength(1);
    const payload = askEvents()[0].payload;
    expect(payload.question).toBe('战斗用回合制还是即时制？');
    expect(payload.options).toEqual(['回合制', '即时制']);
    expect(payload.projectId).toBe('proj_test');
    expect(payload.requestId).toBe('req_test');

    const questionId = payload.questionId as string;
    const matched = resolveAskUser({
      questionId,
      answer: '即时制，手感优先',
      selectedOption: '即时制',
      projectId: 'proj_test',
      conversationId: 'conv_test',
      requestId: 'req_test',
    });
    expect(matched).toBe(true);

    const result = await handlerPromise;
    expect(result.success).toBe(true);
    expect(result.content).toContain('user_answer');
    expect(result.content).toContain('即时制，手感优先');
    expect(pendingAskUserCount()).toBe(0);
  });

  it('自由输入（未选选项）也能回填', async () => {
    const handlerPromise = executeToolCall(
      makeAskCall({ question: '目标玩家是谁？' }),
      makeMainContext(),
    );
    await new Promise((r) => setTimeout(r, 20));
    const questionId = askEvents()[0].payload.questionId as string;
    resolveAskUser(makeAnswer(questionId, '10-14 岁中小学生'));

    const result = await handlerPromise;
    expect(result.content).toContain('10-14 岁中小学生');
  });

  it('上下文不匹配的回答被拒绝：工具继续等待，后续正确回答仍可送达', async () => {
    const handlerPromise = executeToolCall(makeAskCall({ question: 'x' }), makeMainContext());
    await new Promise((r) => setTimeout(r, 20));
    const questionId = askEvents()[0].payload.questionId as string;

    // 跨对话注入被拒
    const rejected = resolveAskUser({
      questionId,
      answer: '恶意注入',
      projectId: 'proj_other',
      conversationId: 'conv_other',
      requestId: 'req_other',
    });
    expect(rejected).toBe(false);
    expect(pendingAskUserCount()).toBe(1);

    // 正确上下文的回答仍可送达
    const matched = resolveAskUser({
      questionId,
      answer: '正常回答',
      projectId: 'proj_test',
      conversationId: 'conv_test',
      requestId: 'req_test',
    });
    expect(matched).toBe(true);
    const result = await handlerPromise;
    expect(result.content).toContain('正常回答');
    expect(result.content).not.toContain('恶意注入');
  });

  it('未知 questionId 的回答返回 false', () => {
    expect(
      resolveAskUser({ questionId: 'ask_ghost', answer: 'x', projectId: 'proj_test' }),
    ).toBe(false);
  });
});

describe('ask_user — 取消级联与跳过', () => {
  it('AbortSignal 触发后以 skipped 收口，不悬挂', async () => {
    const controller = new AbortController();
    const handlerPromise = executeToolCall(
      makeAskCall({ question: 'x' }),
      makeMainContext({ signal: controller.signal }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(askEvents()).toHaveLength(1);

    controller.abort();
    const result = await handlerPromise;
    expect(result.success).toBe(true);
    expect(result.content).toContain('status="skipped"');
    expect(pendingAskUserCount()).toBe(0);
  });

  it('信号已 aborted 时直接 skipped 收口（不发事件）', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await executeToolCall(
      makeAskCall({ question: 'x' }),
      makeMainContext({ signal: controller.signal }),
    );
    expect(result.success).toBe(true);
    expect(result.content).toContain('status="skipped"');
    expect(askEvents()).toHaveLength(0);
  });

  it('cancelPendingAskUsers 按上下文收口所有等待中的提问', async () => {
    const handlerPromise = executeToolCall(makeAskCall({ question: 'x' }), makeMainContext());
    await new Promise((r) => setTimeout(r, 20));

    // 其他上下文的 cancel 不影响当前提问
    expect(cancelPendingAskUsers({ requestId: 'req_other' })).toBe(0);
    expect(pendingAskUserCount()).toBe(1);

    expect(cancelPendingAskUsers({ requestId: 'req_test' })).toBe(1);
    const result = await handlerPromise;
    expect(result.content).toContain('status="skipped"');
    expect(pendingAskUserCount()).toBe(0);
  });

  it('skipped 回答的格式化提示 Agent 不臆测用户偏好', () => {
    const formatted = formatUserAnswer('x', { questionId: 'q', answer: '', skipped: true });
    expect(formatted).toContain('status="skipped"');
    expect(formatted).toContain('不要臆测用户的偏好');
  });
});

describe('ask_user — 参数校验', () => {
  it('question 为空被拒绝', async () => {
    const result = await executeToolCall(makeAskCall({ question: '' }), makeMainContext());
    expect(result.success).toBe(false);
    expect(result.content).toContain('参数错误');
  });

  it('options 数量超限（>6）被拒绝', async () => {
    const result = await executeToolCall(
      makeAskCall({
        question: 'x',
        options: ['1', '2', '3', '4', '5', '6', '7'],
      }),
      makeMainContext(),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('参数错误');
  });

  it('options 少于 2 个被拒绝（单选项没有选择意义）', async () => {
    const result = await executeToolCall(
      makeAskCall({ question: 'x', options: ['唯一项'] }),
      makeMainContext(),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('参数错误');
  });

  it('合法 options 边界（2 与 6 个）通过校验并进入等待', async () => {
    for (const count of [2, 6]) {
      const handlerPromise = executeToolCall(
        makeAskCall({
          question: 'x',
          options: Array.from({ length: count }, (_, i) => `选项${i + 1}`),
        }),
        makeMainContext(),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(askEvents().length).toBeGreaterThan(0);
      const questionId = askEvents().at(-1)!.payload.questionId as string;
      resolveAskUser(makeAnswer(questionId, '选项1'));
      const result = await handlerPromise;
      expect(result.success).toBe(true);
    }
  });
});
