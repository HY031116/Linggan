import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { LLMProvider, createLLMProviderFor } from '../src/services/llm.js';
import { countRequestTokens } from '../src/services/context-budget.js';
const { config } = vi.hoisted(() => ({
  config: {
    llm: {
      provider: 'custom',
      model: 'main',
      api_key: 'test-only',
      base_url: 'https://example.invalid',
      temperature: 0.7,
      context_window: 8192,
      max_tokens: 800,
      model_contexts: { 'ollama:expert': { context_window: 2048, max_tokens: 300 } },
      providers: { ollama: { model: 'expert', base_url: 'https://example.invalid', api_key: '' } },
    },
  },
}));
vi.mock('../src/config/index.js', () => ({ getConfig: () => config, saveConfig: vi.fn() }));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
beforeEach(() =>
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    }),
  ),
);
afterEach(() => vi.unstubAllGlobals());

it.each(['chat', 'chatStream'] as const)('%s 超限时不发送网络请求', async (method) => {
  const llm = new LLMProvider();
  const input = [{ role: 'user' as const, content: '中'.repeat(9000) }];
  const promise = method === 'chat' ? llm.chat(input) : llm.chatStream(input, () => {});
  await expect(promise).rejects.toThrow('模型容量');
  expect(fetch).not.toHaveBeenCalled();
});
it('专家实例使用独立容量，主模型的额度不泄漏到专家', async () => {
  const main = new LLMProvider();
  const expert = createLLMProviderFor('ollama').provider!;
  expect(main.getContextLimits().contextWindow).toBe(8192);
  expect(expert.getContextLimits().contextWindow).toBe(2048);
  expect(expert.getContextLimits().outputTokens).toBe(300);
  await expect(expert.chat([{ role: 'user', content: '中'.repeat(1800) }])).rejects.toThrow(
    '模型容量',
  );
  expect(fetch).not.toHaveBeenCalled();
});
it('真实请求剥离本地字段，并将输出额度纳入同一预算', async () => {
  const llm = new LLMProvider();
  await llm.chat(
    [{ role: 'user', content: '请求', sourceId: 'private', contextType: 'reference' }],
    { max_tokens: 100000 },
  );
  const call = vi.mocked(fetch).mock.calls[0];
  const payload = JSON.parse(call[1]!.body as string);
  expect(payload.messages[0]).toEqual({ role: 'user', content: '请求' });
  expect(payload.max_tokens).toBe(800);
  const limits = llm.getContextLimits();
  expect(
    countRequestTokens(payload.messages) + payload.max_tokens + limits.safetyTokens,
  ).toBeLessThanOrEqual(limits.contextWindow);
});

it('供应商实际用量高于估算时收紧后续请求，模型之间不共享校准', async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 2000, completion_tokens: 1 },
    }),
  } as Response);
  const llm = new LLMProvider();
  const messages = [{ role: 'user' as const, content: 'a'.repeat(3000) }];
  await llm.chat(messages);
  expect(llm.getContextLimits().estimateScale).toBeGreaterThan(2);
  await expect(llm.chat([{ role: 'user', content: '中'.repeat(4000) }])).rejects.toThrow(
    '模型容量',
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(llm.getContextLimits('another').estimateScale).toBe(1);
});
