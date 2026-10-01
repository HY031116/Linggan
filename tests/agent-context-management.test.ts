import { beforeEach, it, expect, vi } from 'vitest';
import type { LLMMessage, LLMOptions } from '../src/services/llm.js';
import { runAgentStream } from '../src/agents/agent.js';
import { resetTools, registerTool } from '../src/agents/tools.js';
import { ContextNotebook } from '../src/services/context-notebook.js';
import { countRequestTokens, makeContextLimits } from '../src/services/context-budget.js';

const { stream, chat } = vi.hoisted(() => ({ stream: vi.fn(), chat: vi.fn() }));
vi.mock('../src/services/llm.js', () => ({
  getLLMProvider: () => ({
    chatStream: stream,
    chat,
    getContextLimits: () => makeContextLimits(4096, 600),
  }),
  createLLMProviderFor: () => ({ provider: null, ok: false }),
  estimateTokens: (text: string) => text.length,
}));
vi.mock('../src/config/index.js', () => ({
  getConfig: () => ({
    llm: { provider: 'test', model: 'test', context_window: 4096, max_tokens: 600 },
  }),
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

beforeEach(() => {
  resetTools();
  stream.mockReset();
  chat.mockReset().mockResolvedValue({ content: '{"notes":[]}', finishReason: 'stop' });
  registerTool({
    definition: { name: 'get_document', description: '读文档', parameters: [] },
    handler: async () => ({ success: true, content: '完整结果'.repeat(4000) }),
  });
});

it('连续工具调用及最终兜底回答前都重新预算，原始工具结果仍能查回', async () => {
  const book = new ContextNotebook();
  let iteration = 0;
  stream.mockImplementation(
    async (messages: LLMMessage[], onToken: (text: string) => void, options: LLMOptions) => {
      const limits = makeContextLimits(4096, 600);
      expect(
        countRequestTokens(messages, options.tools) + options.max_tokens! + limits.safetyTokens,
      ).toBeLessThanOrEqual(limits.contextWindow);
      for (const message of messages.filter((m) => m.role === 'tool')) {
        expect(
          messages.some((m) => m.tool_calls?.some((call) => call.id === message.tool_call_id)),
        ).toBe(true);
      }
      if (!options.tools?.length) {
        onToken('完成');
        return { content: '完成', finishReason: 'stop' };
      }
      const id = `call_${++iteration}`;
      options.onToolCallStart?.({ index: 0, id, name: 'get_document' });
      options.onToolCallReady?.({ index: 0, id, name: 'get_document', arguments: {} });
      return { content: '', finishReason: 'tool_calls' };
    },
  );
  const input: LLMMessage[] = [
    { role: 'system', content: '规则' },
    { role: 'user', content: '连续分析文档' },
  ];
  const result = await runAgentStream(
    input,
    { projectId: 'p', permissionMode: 'edit', contextNotebook: book },
    () => {},
    { maxIterations: 8 },
  );
  expect(result.content).toBe('完成');
  expect(stream).toHaveBeenCalledTimes(9);
  expect(stream.mock.calls.at(-1)?.[2].tools).toEqual([]);
  expect(stream.mock.calls.at(-1)?.[0].at(-1)?.content).toContain('不再调用任何工具');
  expect(book.search('完整结果')).toHaveLength(8);
  expect(book.read(book.search('完整结果')[0].id).totalLength).toBe(16000);
});

it('累计消耗增长不会被误判成单次上下文占用', async () => {
  registerTool({
    definition: { name: 'get_document', description: '读', parameters: [] },
    handler: async () => ({ success: true, content: '短结果' }),
  });
  let calls = 0;
  stream.mockImplementation(
    async (_messages: LLMMessage[], token: (text: string) => void, options: LLMOptions) => {
      if (++calls > 10) {
        token('完成');
        return { content: '完成', finishReason: 'stop' };
      }
      options.onToolCallStart?.({ index: 0, id: String(calls), name: 'get_document' });
      options.onToolCallReady?.({
        index: 0,
        id: String(calls),
        name: 'get_document',
        arguments: {},
      });
      return { content: '', finishReason: 'tool_calls' };
    },
  );
  const status = vi.fn();
  const result = await runAgentStream(
    [
      { role: 'system', content: '规则'.repeat(100) },
      { role: 'user', content: '继续' },
    ],
    { projectId: 'p', permissionMode: 'edit' },
    () => {},
    { maxIterations: 12 },
    status,
  );
  expect(result.tokenUsage.totalTokens).toBeGreaterThan(4096);
  expect(status.mock.calls.some(([event]) => event.phase === 'token_warning')).toBe(false);
});
