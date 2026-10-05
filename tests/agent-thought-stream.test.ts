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
  estimateMessagesTokens: () => 100,
  estimateTokens: () => 50,
  // agent.ts 命名导入兜底：现有用例不传 providerId，工厂永不触发
  createLLMProviderFor: () => ({ provider: null, ok: false }),
}));

vi.mock('../src/config/index.js', () => ({
  getConfig: () => ({ llm: { context_window: 256000, context_reserve_ratio: 0.25 } }),
}));

vi.mock('../src/agents/tools.js', () => ({
  toolsToFunctionSchema: (allowedTools: string[]) =>
    allowedTools.length > 0
      ? [
          {
            type: 'function',
            function: {
              name: 'search_docs',
              description: 'search',
              parameters: { type: 'object', properties: {} },
            },
          },
        ]
      : [],
  executeToolCall: mockExecuteToolCall,
  // B5: mock getTool 返回 undefined（默认 parallel 执行模式）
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
        return simulateStream(onToken, opts, '', [{ id: 'call_1', name: 'search_docs', args: {} }]);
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
            {
              id: toolCall.id,
              type: 'function',
              function: { name: toolCall.name, arguments: '{}' },
            },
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
    await runAgentStream([{ role: 'user', content: 'hi' }], makeContext(), () => {}, {
      maxIterations: 3,
      onThoughtToken: (t) => thoughtTokens.push(t),
    });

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

  it('T6: finishReason === "length" 时工具调用不执行，返回错误结果让 LLM 重试', async () => {
    // B4 安全保护：max_tokens 截断时，tool_call arguments 可能不完整（即使 JSON 解析成功），
    // 不应执行工具，而是为每个 tool_call 生成错误结果，让 LLM 重新发起完整调用。
    let callCount = 0;
    mockChatStream.mockImplementation(async (msgs, onToken, opts) => {
      callCount++;
      if (callCount === 1) {
        // 第一轮：max_tokens 截断 + 有 tool_calls（模拟 edit_document 带 doc_id，验证 S1 修复）
        onToken('我修改文档');
        opts.onToolCallStart?.({ index: 0, id: 'call_trunc', name: 'edit_document' });
        opts.onToolCallReady?.({
          index: 0,
          id: 'call_trunc',
          name: 'edit_document',
          arguments: { doc_id: 'doc_abc', old_text: '可能被截断' },
        });
        return {
          content: '我修改文档',
          tool_calls: [
            {
              id: 'call_trunc',
              type: 'function' as const,
              function: {
                name: 'edit_document',
                arguments: '{"doc_id":"doc_abc","old_text":"可能被截断"}',
              },
            },
          ],
          finishReason: 'length' as const,
        };
      }
      // 第二轮：LLM 看到错误结果后重新发起，正常返回
      return simulateStream(onToken, opts, '重试后的最终回答', []);
    });

    mockExecuteToolCall.mockResolvedValue({
      content: '不应被调用',
      toolName: 'edit_document',
    });

    const phases: Array<{ phase: string; toolName?: string; toolData?: Record<string, unknown> }> =
      [];
    const persistedMessages: LLMMessage[] = [];
    const result = await runAgentStream(
      [{ role: 'user', content: 'hi' }],
      makeContext(),
      () => {},
      {
        maxIterations: 5,
        onPersistMessage: (msg) => persistedMessages.push(msg),
      },
      (status) => phases.push(status),
    );

    // 关键断言：executeToolCall 绝不应被调用（工具未执行）
    expect(mockExecuteToolCall).not.toHaveBeenCalled();

    // 应触发 tool_call 事件，但带 success=false + error 标记
    const toolCallEvents = phases.filter((p) => p.phase === 'tool_call');
    expect(toolCallEvents.length).toBe(1);
    expect(toolCallEvents[0].toolData?.success).toBe(false);
    expect(toolCallEvents[0].toolData?.error).toBe('truncated_by_max_tokens');

    // S1 修复验证：toolData 应包含 documentId，让前端能清理 ai-updating 状态
    expect(toolCallEvents[0].toolData?.documentId).toBe('doc_abc');

    // 应持久化 assistant + tool 错误结果（保持跨轮次上下文完整）
    const persistedTool = persistedMessages.find((m) => m.role === 'tool');
    expect(persistedTool).toBeDefined();
    expect(persistedTool?.tool_call_id).toBe('call_trunc');
    expect(persistedTool?.content).toContain('未执行');
    expect(persistedTool?.content).toContain('max_tokens');

    // LLM 应看到错误结果后重试，最终正常回答
    expect(result.content).toBe('重试后的最终回答');
  });

  it('T7: 纯文本截断保留结束原因并显示不完整提示', async () => {
    // B4 边界用例：max_tokens 截断但 LLM 没有发起任何工具调用（纯文本截断）
    // 此时应走「无工具调用」分支，不应触发截断保护逻辑
    mockChatStream.mockImplementation(async (msgs, onToken) => {
      onToken('这是被 max_tokens 截断的回答');
      return {
        content: '这是被 max_tokens 截断的回答',
        tool_calls: [],
        finishReason: 'length' as const,
      };
    });

    const phases: string[] = [];
    const result = await runAgentStream(
      [{ role: 'user', content: 'hi' }],
      makeContext(),
      () => {},
      { maxIterations: 3 },
      (status) => phases.push(status.phase),
    );

    // 无 tool_calls 时不应进入截断保护分支
    // 应直接走 responding 路径
    expect(phases).toContain('responding');
    expect(phases).not.toContain('tool_call');
    expect(mockExecuteToolCall).not.toHaveBeenCalled();
    expect(result.content).toContain('这是被 max_tokens 截断的回答');
    expect(result.content).toContain('内容不完整');
    expect(result.finishReason).toBe('length');
  });
  it('最终兜底明确禁止工具并按已有证据交付', async () => {
    mockChatStream.mockImplementation(async (_msgs, onToken) => {
      onToken('最终回答');
      return { content: '最终回答', tool_calls: [], finishReason: 'stop' as const };
    });
    const result = await runAgentStream(
      [{ role: 'user', content: 'hi' }],
      makeContext(),
      () => {},
      { maxIterations: 0 },
    );
    const [messages, , options] = mockChatStream.mock.calls[0];
    expect(messages.at(-1).content).toContain('不再调用任何工具');
    expect(options.tools).toEqual([]);
    expect(result.content).toBe('最终回答');
    expect(mockExecuteToolCall).not.toHaveBeenCalled();
  });

  it.each([
    { content: '   ', tool_calls: [], finishReason: 'stop' as const },
    { content: '', tool_calls: [], finishReason: 'tool_calls' as const },
    {
      content: '需要工具',
      tool_calls: [
        { id: 'bad', type: 'function', function: { name: 'search_docs', arguments: '{}' } },
      ],
      finishReason: 'stop' as const,
    },
  ])('最终兜底无正文或违规工具调用时不报告完成：$finishReason', async (response) => {
    mockChatStream.mockResolvedValue(response);
    const phases: string[] = [];
    await expect(
      runAgentStream(
        [{ role: 'user', content: 'hi' }],
        makeContext(),
        () => {},
        { maxIterations: 0 },
        (status) => phases.push(status.phase),
      ),
    ).rejects.toThrow('最终回答交付失败');
    expect(phases).not.toContain('done');
    expect(mockExecuteToolCall).not.toHaveBeenCalled();
  });

  it('禁工具文本路径的截断正文与流式提示一致', async () => {
    const tokens: string[] = [];
    let calls = 0;
    mockChatStream.mockImplementation(async (_msgs, onToken, options) => {
      calls += 1;
      expect(options.tools).toEqual([]);
      if (calls === 1) {
        onToken('部分回答');
        return { content: '部分回答', tool_calls: [], finishReason: 'length' as const };
      }
      onToken('续写完成');
      return { content: '续写完成', tool_calls: [], finishReason: 'stop' as const };
    });
    const result = await runAgentStream(
      [{ role: 'user', content: 'hi' }],
      makeContext(),
      (token) => tokens.push(token),
      { allowedTools: [], maxLLMRequests: 2 },
    );
    expect(calls).toBe(2);
    expect(result.finishReason).toBe('stop');
    expect(result.content).toContain('部分回答');
    expect(result.content).toContain('续写完成');
    expect(result.content).not.toContain('内容不完整');
    expect(result.iterations).toBe(0);
    expect(mockExecuteToolCall).not.toHaveBeenCalled();
    expect(tokens.join('')).toBe(result.content);
  });

  it('在单次续写内完成被长度上限截断的回答', async () => {
    let calls = 0;
    mockChatStream.mockImplementation(async (messages, onToken, options) => {
      calls += 1;
      if (calls === 1) {
        onToken('第一部分');
        return { content: '第一部分', tool_calls: [], finishReason: 'length' as const };
      }
      expect(options.tools).toEqual([]);
      expect(
        messages.some((message) => message.role === 'assistant' && message.content === '第一部分'),
      ).toBe(true);
      expect(messages.at(-1)?.content).toContain('从中断处继续');
      onToken('第二部分');
      return { content: '第二部分', tool_calls: [], finishReason: 'stop' as const };
    });
    const tokens: string[] = [];
    const result = await runAgentStream(
      [{ role: 'user', content: 'hi' }],
      makeContext(),
      (token) => tokens.push(token),
      { maxIterations: 2, maxLLMRequests: 2 },
    );
    expect(calls).toBe(2);
    expect(result.finishReason).toBe('stop');
    expect(result.content).toContain('第一部分');
    expect(result.content).toContain('第二部分');
    expect(result.content).not.toContain('内容不完整');
    expect(tokens.join('')).toBe(result.content);
  });

  it('请求上限阻止续写时保留length并显示不完整提示', async () => {
    mockChatStream.mockImplementation(async (_messages, onToken) => {
      onToken('第一部分');
      return { content: '第一部分', tool_calls: [], finishReason: 'length' as const };
    });
    const result = await runAgentStream(
      [{ role: 'user', content: 'hi' }],
      makeContext(),
      () => {},
      { maxIterations: 2, maxLLMRequests: 1 },
    );
    expect(mockChatStream).toHaveBeenCalledTimes(1);
    expect(result.finishReason).toBe('length');
    expect(result.content).toContain('第一部分');
    expect(result.content).toContain('内容不完整');
  });

  it.each([null, 'length', 'content_filter'] as const)(
    '续写没有正常 stop 结束时仍保留截断状态：%s',
    async (continuationFinishReason) => {
      let calls = 0;
      mockChatStream.mockImplementation(async (_messages, onToken) => {
        calls += 1;
        if (calls === 1) {
          onToken('第一部分');
          return { content: '第一部分', tool_calls: [], finishReason: 'length' as const };
        }
        onToken('续写片段');
        return {
          content: '续写片段',
          tool_calls: [],
          finishReason: continuationFinishReason,
        };
      });
      const result = await runAgentStream(
        [{ role: 'user', content: 'hi' }],
        makeContext(),
        () => {},
        { maxIterations: 2, maxLLMRequests: 2 },
      );
      expect(result.finishReason).toBe('length');
      expect(result.content).toContain('第一部分');
      expect(result.content).toContain('续写片段');
      expect(result.content).toContain('内容不完整');
    },
  );

  it('续写响应在取消边界返回时不会报告完成', async () => {
    const controller = new AbortController();
    let calls = 0;
    mockChatStream.mockImplementation(async (_messages, onToken) => {
      calls += 1;
      if (calls === 1) {
        onToken('第一部分');
        return { content: '第一部分', tool_calls: [], finishReason: 'length' as const };
      }
      controller.abort();
      return { content: '续写完成', tool_calls: [], finishReason: 'stop' as const };
    });
    const phases: string[] = [];
    await expect(
      runAgentStream(
        [{ role: 'user', content: 'hi' }],
        makeContext(),
        () => {},
        { maxIterations: 2, maxLLMRequests: 2, signal: controller.signal },
        (status) => phases.push(status.phase),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(phases).not.toContain('done');
  });

  it('续写上下文使用清理后的原答，避免重复带入DSML尾段', async () => {
    let calls = 0;
    mockChatStream.mockImplementation(async (messages, onToken, options) => {
      calls += 1;
      if (calls === 1) {
        onToken('第一部分<|DSML|>内部协议残留');
        return {
          content: '第一部分<|DSML|>内部协议残留',
          tool_calls: [],
          finishReason: 'length' as const,
        };
      }

      expect(options.tools).toEqual([]);
      const assistantAnswers = messages.filter((message) => message.role === 'assistant');
      expect(assistantAnswers).toHaveLength(1);
      expect(assistantAnswers[0].content).toBe('第一部分');
      expect(assistantAnswers[0].content).not.toContain('DSML');
      return { content: '续写完成', tool_calls: [], finishReason: 'stop' as const };
    });

    const result = await runAgentStream(
      [{ role: 'user', content: 'hi' }],
      makeContext(),
      () => {},
      { maxIterations: 2, maxLLMRequests: 2 },
    );

    expect(calls).toBe(2);
    expect(result.content).toBe('第一部分\n\n续写完成');
  });

  it.each([
    { name: '无正文后的安全回答', maxIterations: 2, abortOnCall: 2 },
    { name: '达到迭代上限后的最终回答', maxIterations: 0, abortOnCall: 1 },
  ])('$name 在响应返回时遇到取消不会报告完成', async ({ maxIterations, abortOnCall }) => {
    const controller = new AbortController();
    let calls = 0;
    mockChatStream.mockImplementation(async (_messages, onToken) => {
      calls += 1;
      if (calls === abortOnCall) {
        controller.abort();
        onToken('已生成回答');
        return { content: '已生成回答', tool_calls: [], finishReason: 'stop' as const };
      }
      return { content: '', tool_calls: [], finishReason: 'stop' as const };
    });

    const phases: string[] = [];
    await expect(
      runAgentStream(
        [{ role: 'user', content: 'hi' }],
        makeContext(),
        () => {},
        { maxIterations, signal: controller.signal },
        (status) => phases.push(status.phase),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(phases).not.toContain('done');
  });
});
