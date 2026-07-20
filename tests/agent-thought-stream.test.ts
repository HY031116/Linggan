import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LLMMessage, ToolCall } from '../src/services/llm.js';
import type { AgentContext } from '../src/agents/tools.js';

// Mock logger
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// Mock tools
const { mockChatStream, mockExecuteToolCall } = vi.hoisted(() => ({
  mockChatStream: vi.fn(),
  mockExecuteToolCall: vi.fn(),
}));

vi.mock('../src/services/llm.js', () => ({
  getLLMProvider: () => ({ chatStream: mockChatStream }),
}));

vi.mock('../src/agents/tools.js', () => ({
  toolsToFunctionSchema: () => [
    { type: 'function', function: { name: 'search_docs', description: 'search', parameters: { type: 'object', properties: {} } } },
  ],
  executeToolCall: mockExecuteToolCall,
  READ_ONLY_TOOLS: new Set(['search_docs']),
  WRITE_TOOLS: new Set(),
}));

import { runAgentStream } from '../src/agents/agent.js';

const makeContext = (): AgentContext => ({
  projectId: 'proj_test',
  conversationId: 'conv_test',
  permissionMode: 'edit',
  dataDir: '/tmp/test',
});

beforeEach(() => {
  vi.clearAllMocks();
});

/**
 * 模拟 chatStream 的完整流式行为：
 * 1. 推送 content tokens（thought 或最终回答）
 * 2. 触发 onToolCallStart（若有工具调用）
 * 3. 触发 onToolCallReady（若有工具调用）
 * 4. 返回最终结果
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
  // 推送 content tokens
  if (content) onToken(content);

  // 触发工具调用事件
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

describe('runAgentStream — ReAct thought 流式回调', () => {
  it('T1: 单轮工具调用 - 应依次 emit thinking_start → thought tokens → thinking_end → tool_start → responding', async () => {
    const thought = '我先搜索一下相关文档';

    let firstCallDone = false;
    mockChatStream.mockImplementation(async (msgs, onToken, opts) => {
      if (!firstCallDone) {
        firstCallDone = true;
        return simulateStream(onToken, opts, thought, [
          { id: 'call_1', name: 'search_docs', args: { query: 'test' } },
        ]);
      }
      return simulateStream(onToken, opts, '最终回答', []);
    });

    mockExecuteToolCall.mockResolvedValue({
      content: '工具结果',
      toolName: 'search_docs',
    });

    const phases: string[] = [];
    const thoughtTokens: string[] = [];

    const result = await runAgentStream(
      [{ role: 'user', content: 'hi' }],
      makeContext(),
      () => {},
      {
        maxIterations: 3,
        onThoughtToken: (t) => thoughtTokens.push(t),
      },
      (status) => phases.push(status.phase),
    );

    // thought token 应被推送（agent 把 onToken 转给 onThoughtToken）
    // 注意：最终回答轮的 content 也会先走 onThoughtToken（流式），再由 responding 事件提升为最终回答
    expect(thoughtTokens).toEqual([thought, '最终回答']);

    // phase 序列应包含关键节点
    expect(phases).toContain('thinking_start');
    expect(phases).toContain('thinking_end');
    expect(phases).toContain('tool_start');
    expect(phases).toContain('responding');

    // 时序：thinking_start < thinking_end < tool_start
    const startIdx = phases.indexOf('thinking_start');
    const endIdx = phases.indexOf('thinking_end');
    const toolStartIdx = phases.indexOf('tool_start');
    expect(startIdx).toBeLessThan(endIdx);
    expect(endIdx).toBeLessThan(toolStartIdx);

    expect(result.content).toBe('最终回答');
  });

  it('T2: 模型直接回答（无工具调用）- 应 emit thinking_start → thinking_end → responding', async () => {
    mockChatStream.mockImplementation(async (msgs, onToken, opts) =>
      simulateStream(onToken, opts, '直接回答', []),
    );

    const phases: string[] = [];
    const thoughtTokens: string[] = [];

    await runAgentStream(
      [{ role: 'user', content: 'hi' }],
      makeContext(),
      () => {},
      { maxIterations: 3, onThoughtToken: (t) => thoughtTokens.push(t) },
      (status) => phases.push(status.phase),
    );

    // 直接回答时 thought token 也会被推送（onToken → onThoughtToken）
    expect(thoughtTokens).toEqual(['直接回答']);
    expect(phases).toContain('thinking_start');
    expect(phases).toContain('thinking_end');
    expect(phases).toContain('responding');
  });

  it('T3: 空 content + tool_calls - onThoughtToken 不被调用，thinking_start/end 仍触发', async () => {
    let firstCallDone = false;
    mockChatStream.mockImplementation(async (msgs, onToken, opts) => {
      if (!firstCallDone) {
        firstCallDone = true;
        return simulateStream(onToken, opts, '', [
          { id: 'call_1', name: 'search_docs', args: {} },
        ]);
      }
      return simulateStream(onToken, opts, '最终回答', []);
    });

    mockExecuteToolCall.mockResolvedValue({
      content: '工具结果',
      toolName: 'search_docs',
    });

    const phases: string[] = [];
    const thoughtTokens: string[] = [];

    await runAgentStream(
      [{ role: 'user', content: 'hi' }],
      makeContext(),
      () => {},
      { maxIterations: 3, onThoughtToken: (t) => thoughtTokens.push(t) },
      (status) => phases.push(status.phase),
    );

    // 空 content 不应触发 onThoughtToken（第一轮）
    // 第二轮最终回答会走 onThoughtToken（流式后提升）
    expect(thoughtTokens).toEqual(['最终回答']);
    expect(phases).toContain('thinking_start');
    expect(phases).toContain('thinking_end');
  });

  it('T4: thinking_end 后到达的 thought token 应被丢弃（守卫生效）', async () => {
    const toolCall = { id: 'call_1', name: 'search_docs', args: {} };

    let firstCallDone = false;
    mockChatStream.mockImplementation(async (msgs, onToken, opts) => {
      if (!firstCallDone) {
        firstCallDone = true;
        // 先推 thought token（thinking_end 前）
        onToken('思考');
        // 触发 tool_call_start → 触发 thinking_end
        opts.onToolCallStart?.({ index: 0, id: toolCall.id, name: toolCall.name });
        opts.onToolCallReady?.({
          index: 0,
          id: toolCall.id,
          name: toolCall.name,
          arguments: toolCall.args,
        });
        // thinking_end 后再推 thought token - 应被丢弃
        onToken('应该被丢弃');
        return {
          content: '思考',
          tool_calls: [
            { id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: '{}' } },
          ],
          finishReason: 'tool_calls' as const,
        };
      }
      return simulateStream(onToken, opts, '最终回答', []);
    });

    mockExecuteToolCall.mockResolvedValue({
      content: '结果',
      toolName: 'search_docs',
    });

    const thoughtTokens: string[] = [];
    await runAgentStream(
      [{ role: 'user', content: 'hi' }],
      makeContext(),
      () => {},
      { maxIterations: 3, onThoughtToken: (t) => thoughtTokens.push(t) },
    );

    // 第二个 token "应该被丢弃" 不应出现（思考_end 后守卫）
    // 注意：第二轮最终回答 '最终回答' 也会走 onThoughtToken
    expect(thoughtTokens).toEqual(['思考', '最终回答']);
  });

  it('T5: onPersistMessage 在工具调用轮次被调用', async () => {
    let firstCallDone = false;
    mockChatStream.mockImplementation(async (msgs, onToken, opts) => {
      if (!firstCallDone) {
        firstCallDone = true;
        return simulateStream(onToken, opts, '思考', [
          { id: 'call_1', name: 'search_docs', args: {} },
        ]);
      }
      return simulateStream(onToken, opts, '最终回答', []);
    });

    mockExecuteToolCall.mockResolvedValue({
      content: '结果',
      toolName: 'search_docs',
    });

    const persistedMessages: LLMMessage[] = [];
    const result = await runAgentStream(
      [{ role: 'user', content: 'hi' }],
      makeContext(),
      () => {},
      {
        maxIterations: 3,
        onPersistMessage: (msg) => persistedMessages.push(msg),
      },
    );

    // 应持久化 assistant (with tool_calls) + tool result
    expect(persistedMessages.length).toBeGreaterThanOrEqual(2);
    expect(persistedMessages[0].role).toBe('assistant');
    expect(persistedMessages[0].tool_calls).toBeDefined();
    expect(result.content).toBe('最终回答');
  });
});
