/**
 * Agent B5 sequential 调度集成测试
 *
 * 验证点（agent.ts 433-449 行的 sequential 调度逻辑）：
 * - 同轮有 sequential 工具时，整轮按 tool_call 顺序串行执行
 * - check_consistency（executionMode: 'sequential'）与 edit_document 同轮时，
 *   edit_document 先执行完毕，check_consistency 后执行——保证读到编辑后的内容
 * - 无 sequential 工具时，走 parallel 路径（Promise.all）
 *
 * 这是 check_consistency 工具的核心保障：若走 parallel，同轮 edit + check 会读到旧内容，
 * 返回假阴性。此测试锁定 sequential 调度不被回退。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LLMMessage, ToolCall } from '../src/services/llm.js';
import type { AgentContext } from '../src/agents/tools.js';

// ============ Mock ============

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/utils/error.js', () => ({
  toErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

const { mockChatStream, mockExecuteToolCall, mockGetTool } = vi.hoisted(() => ({
  mockChatStream: vi.fn(),
  mockExecuteToolCall: vi.fn(),
  mockGetTool: vi.fn(),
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
  // 必须返回非空数组，否则 agent.ts 第 163 行 hasTools=false 会直接返回不执行工具
  toolsToFunctionSchema: (allowedTools?: string[]) =>
    [
      {
        type: 'function',
        function: {
          name: 'edit_document',
          description: 'edit',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'check_consistency',
          description: 'check',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_document',
          description: 'get',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'search_docs',
          description: 'search',
          parameters: { type: 'object', properties: {} },
        },
      },
    ].filter((tool) => !allowedTools || allowedTools.includes(tool.function.name)),
  executeToolCall: mockExecuteToolCall,
  getTool: mockGetTool,
  READ_ONLY_TOOLS: ['check_consistency', 'get_document', 'search_docs'],
  WRITE_TOOLS: ['edit_document', 'check_consistency', 'get_document', 'search_docs'],
  SUB_AGENT_TOOLS: ['search_docs', 'get_document'],
}));

import { runAgentStream } from '../src/agents/agent.js';

// ============ Helpers ============

const makeContext = (): AgentContext => ({
  projectId: 'proj_test',
  conversationId: 'conv_test',
  permissionMode: 'edit',
  dataDir: '/tmp/test',
});

/**
 * 模拟 chatStream：第一轮返回 tool_calls，第二轮返回最终回答
 */
const simulateStream = (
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
  content: string,
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
) => {
  if (content) onToken(content);
  toolCalls.forEach((tc, idx) => {
    opts.onToolCallStart?.({ index: idx, id: tc.id, name: tc.name });
    opts.onToolCallReady?.({ index: idx, id: tc.id, name: tc.name, arguments: tc.args });
  });
  const apiToolCalls: ToolCall[] = toolCalls.map((tc) => ({
    id: tc.id,
    type: 'function' as const,
    function: { name: tc.name, arguments: JSON.stringify(tc.args) },
  }));
  return {
    content,
    tool_calls: apiToolCalls,
    finishReason: toolCalls.length > 0 ? ('tool_calls' as const) : ('stop' as const),
  };
};

beforeEach(() => {
  vi.clearAllMocks();
});

// ============ 测试 ============

describe('B5 sequential 调度 — check_consistency 与 edit_document 同轮', () => {
  it('S1: check_consistency 声明 sequential 时，整轮串行执行，edit_document 先于 check_consistency', async () => {
    let firstCallDone = false;
    mockChatStream.mockImplementation(async (msgs, onToken, opts) => {
      if (!firstCallDone) {
        firstCallDone = true;
        // 同轮返回两个 tool_call：edit_document 在前，check_consistency 在后
        return simulateStream(onToken, opts, '我先修改文档，然后检查一致性', [
          {
            id: 'call_edit',
            name: 'edit_document',
            args: { doc_id: 'doc_1', old_text: 'A', new_text: 'B' },
          },
          { id: 'call_check', name: 'check_consistency', args: { doc_id: 'doc_1' } },
        ]);
      }
      return simulateStream(onToken, opts, '修改完成，一致性检查通过', []);
    });

    // getTool: check_consistency 返回 sequential，edit_document 返回 undefined（默认 parallel）
    mockGetTool.mockImplementation((name: string) => {
      if (name === 'check_consistency') {
        return { executionMode: 'sequential' };
      }
      return undefined;
    });

    // executeToolCall: 记录调用顺序
    const callOrder: string[] = [];
    mockExecuteToolCall.mockImplementation(async (tc) => {
      callOrder.push(tc.name);
      // 模拟工具执行耗时，确保串行时顺序可见
      await new Promise((r) => setTimeout(r, 10));
      return { content: '工具结果', toolName: tc.name };
    });

    await runAgentStream(
      [{ role: 'user', content: '修改文档并检查一致性' }] as LLMMessage[],
      makeContext(),
      () => {},
      { maxIterations: 3 },
      () => {},
    );

    // 核心断言：edit_document 先于 check_consistency 执行
    expect(callOrder).toEqual(['edit_document', 'check_consistency']);
  });

  it('同轮有写工具时，后续读取等待写入完成', async () => {
    let firstCallDone = false;
    mockChatStream.mockImplementation(async (_msgs, onToken, opts) => {
      if (!firstCallDone) {
        firstCallDone = true;
        return simulateStream(onToken, opts, '', [
          { id: 'call_edit', name: 'edit_document', args: { doc_id: 'doc_1' } },
          { id: 'call_read', name: 'get_document', args: { doc_id: 'doc_1' } },
        ]);
      }
      return simulateStream(onToken, opts, '完成', []);
    });
    mockGetTool.mockReturnValue(undefined);

    let editFinished = false;
    mockExecuteToolCall.mockImplementation(async (tc) => {
      if (tc.name === 'edit_document') {
        await new Promise((resolve) => setTimeout(resolve, 10));
        editFinished = true;
      } else {
        expect(editFinished).toBe(true);
      }
      return { success: true, content: '完成' };
    });

    await runAgentStream(
      [{ role: 'user', content: '先修改再读取' }] as LLMMessage[],
      makeContext(),
      () => {},
      { maxIterations: 3 },
      () => {},
    );
    expect(mockExecuteToolCall.mock.calls.map(([tc]) => tc.name)).toEqual([
      'edit_document',
      'get_document',
    ]);
  });

  it('文档工具失败时仍回传目标文档 ID 与失败状态', async () => {
    let firstCallDone = false;
    mockChatStream.mockImplementation(async (_msgs, onToken, opts) => {
      if (!firstCallDone) {
        firstCallDone = true;
        return simulateStream(onToken, opts, '', [
          { id: 'call_edit', name: 'edit_document', args: { doc_id: 'doc_1' } },
        ]);
      }
      return simulateStream(onToken, opts, '修改失败', []);
    });
    mockGetTool.mockReturnValue(undefined);
    mockExecuteToolCall.mockResolvedValue({
      success: false,
      content: '错误：文档已被删除',
      error: '文档已被删除',
    });
    const statuses: Array<Record<string, unknown>> = [];

    await runAgentStream(
      [{ role: 'user', content: '修改文档' }] as LLMMessage[],
      makeContext(),
      () => {},
      { maxIterations: 3 },
      (status) => statuses.push(status),
    );
    const failed = statuses.find((status) => status.phase === 'tool_call');
    expect(failed?.toolData).toMatchObject({
      success: false,
      documentId: 'doc_1',
      error: '文档已被删除',
    });
  });

  it('S2: 两个 parallel 工具同轮时走 Promise.all（不强制顺序）', async () => {
    let firstCallDone = false;
    mockChatStream.mockImplementation(async (msgs, onToken, opts) => {
      if (!firstCallDone) {
        firstCallDone = true;
        return simulateStream(onToken, opts, '并行读取', [
          { id: 'call_1', name: 'get_document', args: { doc_id: 'doc_1' } },
          { id: 'call_2', name: 'search_docs', args: { query: 'test' } },
        ]);
      }
      return simulateStream(onToken, opts, '完成', []);
    });

    // 两个工具都返回 undefined（默认 parallel）
    mockGetTool.mockReturnValue(undefined);

    const callOrder: string[] = [];
    mockExecuteToolCall.mockImplementation(async (tc) => {
      callOrder.push(tc.name);
      await new Promise((r) => setTimeout(r, 10));
      return { content: '结果', toolName: tc.name };
    });

    await runAgentStream(
      [{ role: 'user', content: '并行查询' }] as LLMMessage[],
      makeContext(),
      () => {},
      { maxIterations: 3 },
      () => {},
    );

    // parallel 路径：两个工具都被执行（顺序不强制，但都应存在）
    expect(callOrder).toContain('get_document');
    expect(callOrder).toContain('search_docs');
    expect(callOrder.length).toBe(2);
  });

  it('S3: 任一工具声明 sequential 即触发整轮串行（即使另一个是 parallel）', async () => {
    let firstCallDone = false;
    mockChatStream.mockImplementation(async (msgs, onToken, opts) => {
      if (!firstCallDone) {
        firstCallDone = true;
        // check_consistency 在前，edit_document 在后
        return simulateStream(onToken, opts, '先检查再修改', [
          { id: 'call_check', name: 'check_consistency', args: { doc_id: 'doc_1' } },
          {
            id: 'call_edit',
            name: 'edit_document',
            args: { doc_id: 'doc_1', old_text: 'A', new_text: 'B' },
          },
        ]);
      }
      return simulateStream(onToken, opts, '完成', []);
    });

    // 只有 check_consistency 声明 sequential
    mockGetTool.mockImplementation((name: string) => {
      if (name === 'check_consistency') return { executionMode: 'sequential' };
      return undefined;
    });

    const callOrder: string[] = [];
    mockExecuteToolCall.mockImplementation(async (tc) => {
      callOrder.push(tc.name);
      await new Promise((r) => setTimeout(r, 10));
      return { content: '结果', toolName: tc.name };
    });

    await runAgentStream(
      [{ role: 'user', content: '检查并修改' }] as LLMMessage[],
      makeContext(),
      () => {},
      { maxIterations: 3 },
      () => {},
    );

    // 串行执行：按 tool_call 顺序（check_consistency 先，edit_document 后）
    expect(callOrder).toEqual(['check_consistency', 'edit_document']);
  });
  it('enforces the per-run LLM request ceiling and output-token cap', async () => {
    mockChatStream.mockImplementation(async (_messages, onToken, opts) =>
      simulateStream(onToken, opts, '', [
        { id: 'call_read', name: 'get_document', args: { doc_id: 'doc_1' } },
      ]),
    );
    mockExecuteToolCall.mockResolvedValue({ success: true, content: 'document contents' });
    const telemetry: Array<Record<string, unknown>> = [];

    await expect(
      runAgentStream(
        [{ role: 'user', content: 'read this document' }] as LLMMessage[],
        makeContext(),
        () => {},
        {
          maxIterations: 4,
          maxLLMRequests: 1,
          maxOutputTokensPerRequest: 321,
          onLLMRequest: (event) => telemetry.push(event),
        },
      ),
    ).rejects.toThrow('Agent LLM request limit reached (1)');

    expect(mockChatStream).toHaveBeenCalledTimes(1);
    expect(mockChatStream.mock.calls[0][2]).toMatchObject({ max_tokens: 321 });
    expect(telemetry).toMatchObject([
      { phase: 'start', index: 1, kind: 'agent', maxOutputTokens: 321 },
      { phase: 'finish', index: 1, kind: 'agent', maxOutputTokens: 321 },
    ]);
    expect(JSON.stringify(telemetry)).not.toContain('document contents');
  });
});

describe('runAgentStream — 本次运行工具白名单', () => {
  it('将有效工具白名单传给执行端，即使模型返回未授权工具调用', async () => {
    let firstResponse = true;
    let schemaNames: string[] = [];
    mockChatStream.mockImplementation(async (_messages, onToken, opts) => {
      schemaNames = (opts.tools ?? []).map((tool) => tool.function.name);
      if (firstResponse) {
        firstResponse = false;
        return simulateStream(onToken, opts, '', [
          { id: 'call_web', name: 'web_search', args: { query: 'must be blocked' } },
        ]);
      }
      return simulateStream(onToken, opts, '已拒绝未授权工具', []);
    });
    mockExecuteToolCall.mockResolvedValue({ success: false, content: '白名单拒绝' });

    await runAgentStream(
      [{ role: 'user', content: '仅允许读取文档' }] as LLMMessage[],
      makeContext(),
      () => {},
      { maxIterations: 2, allowedTools: ['get_document'] },
      () => {},
    );

    expect(schemaNames).not.toContain('web_search');
    expect(mockExecuteToolCall).toHaveBeenCalledTimes(1);
    expect(mockExecuteToolCall.mock.calls[0]?.[2]).toEqual(['get_document']);
  });
});
