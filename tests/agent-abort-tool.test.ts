/**
 * Agent 取消安全性回归测试
 *
 * 背景（2026-08-29 卡死 bug）：
 * 工具内部可能 await 一个永不结算的 Promise（如 embedding Worker 挂起），
 * 旧实现直接 `await executeToolCall(...)`，abort 打不断不结算的 await，
 * 导致用户点"停止"无效、UI 永久卡在生成中。
 *
 * 修复：executeSingleTool 内用 abortableToolRun 竞速包装，
 * signal abort 时无论底层工具是否结算都让 Agent 循环退出。
 *
 * 本测试锁定：工具 Promise 永不结算 + 用户 abort → runAgentStream 必须以 AbortError 退出。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LLMMessage, ToolCall } from '../src/services/llm.js';
import type { AgentContext } from '../src/agents/tools.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/utils/error.js', () => ({
  toErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

const { mockChatStream, mockExecuteToolCall } = vi.hoisted(() => ({
  mockChatStream: vi.fn(),
  mockExecuteToolCall: vi.fn(),
}));

vi.mock('../src/services/llm.js', () => ({
  getLLMProvider: () => ({ chatStream: mockChatStream }),
  estimateMessagesTokens: () => 100,
  estimateTokens: () => 50,
  // agent.ts 命名导入兜底：现有用例不传 providerId，工厂永不触发
  createLLMProviderFor: () => ({ provider: null, ok: false }),
}));

vi.mock('../src/config/index.js', () => ({
  getConfig: () => ({ llm: { context_window: 256000 } }),
}));

vi.mock('../src/agents/tools.js', () => ({
  toolsToFunctionSchema: () => [
    {
      type: 'function',
      function: {
        name: 'search_docs',
        description: 'search',
        parameters: { type: 'object', properties: {} },
      },
    },
  ],
  executeToolCall: mockExecuteToolCall,
  getTool: () => undefined,
  READ_ONLY_TOOLS: ['search_docs'],
  WRITE_TOOLS: ['search_docs'],
  SUB_AGENT_TOOLS: ['search_docs'],
}));

import { runAgentStream } from '../src/agents/agent.js';

const makeContext = (): AgentContext => ({
  projectId: 'proj_test',
  conversationId: 'conv_test',
  permissionMode: 'edit',
  dataDir: '/tmp/test',
});

const toolCallStream = (
  _msgs: LLMMessage[],
  onToken: (t: string) => void,
  opts: {
    onToolCallStart?: (e: { index: number; id: string; name: string }) => void;
    onToolCallReady?: (e: {
      index: number;
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }) => void;
  },
) => {
  onToken('让我搜索一下');
  opts.onToolCallStart?.({ index: 0, id: 'call_1', name: 'search_docs' });
  opts.onToolCallReady?.({
    index: 0,
    id: 'call_1',
    name: 'search_docs',
    arguments: { query: '核心玩法' },
  });
  const tool_calls: ToolCall[] = [
    {
      id: 'call_1',
      type: 'function',
      function: { name: 'search_docs', arguments: JSON.stringify({ query: '核心玩法' }) },
    },
  ];
  return { content: '让我搜索一下', tool_calls, finishReason: 'tool_calls' as const };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Agent 取消安全性 — 工具挂起时 abort 仍可退出', () => {
  it('A1: 工具 Promise 永不结算，用户 abort 后 runAgentStream 以 AbortError 退出', async () => {
    mockChatStream.mockImplementation(async (msgs, onToken, opts) =>
      toolCallStream(msgs, onToken, opts),
    );

    let toolStarted = false;
    // 模拟挂死的工具（如 Worker 消息丢失）：Promise 永不 resolve/reject
    mockExecuteToolCall.mockImplementation(() => {
      toolStarted = true;
      return new Promise(() => {});
    });

    const controller = new AbortController();
    const runPromise = runAgentStream(
      [{ role: 'user', content: '搜索文档' }] as LLMMessage[],
      makeContext(),
      () => {},
      { maxIterations: 3, signal: controller.signal },
      () => {},
    );

    // 等工具真正开始执行
    for (let i = 0; i < 100 && !toolStarted; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(toolStarted).toBe(true);

    controller.abort();

    // 若竞速包装失效，此处会永久挂起（测试超时即回归失败）
    await expect(runPromise).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('A2: signal 已预先 abort 时，工具不应被执行', async () => {
    mockChatStream.mockImplementation(async (msgs, onToken, opts) =>
      toolCallStream(msgs, onToken, opts),
    );
    mockExecuteToolCall.mockImplementation(async () => ({
      content: '不应出现',
      toolName: 'search_docs',
    }));

    const controller = new AbortController();
    controller.abort();

    await expect(
      runAgentStream(
        [{ role: 'user', content: '搜索文档' }] as LLMMessage[],
        makeContext(),
        () => {},
        { maxIterations: 3, signal: controller.signal },
        () => {},
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(mockExecuteToolCall).not.toHaveBeenCalled();
  });
});
