import { it, expect } from 'vitest';
import type { Config } from '../src/config/index.js';
import { normalizeContextSwitch, resolveContextLimits } from '../src/services/model-context.js';

const current = {
  provider: 'custom',
  model: 'big',
  context_window: 128000,
  max_tokens: 8000,
  model_contexts: { 'custom:small': { context_window: 4096, max_tokens: 500 } },
} as Config['llm'];

it('设置页携带旧数值切换模型时使用目标档案，往返恢复独立容量', () => {
  const small = normalizeContextSwitch(current, { ...current, model: 'small' });
  expect(small.context_window).toBe(4096);
  expect(small.max_tokens).toBe(500);
  const big = normalizeContextSwitch(small, { ...small, model: 'big' });
  expect(big.context_window).toBe(128000);
  expect(big.max_tokens).toBe(8000);
});
it('未知模型不继承大窗口，但允许用户明确配置容量', () => {
  const unknown = normalizeContextSwitch(current, { ...current, model: 'unknown' });
  expect(unknown.context_window).toBe(16384);
  const explicit = normalizeContextSwitch(current, {
    ...current,
    model: 'unknown',
    context_window: 32000,
    max_tokens: 2000,
  });
  expect(explicit.context_window).toBe(32000);
  expect(explicit.max_tokens).toBe(2000);
});
it('小容量不被下限默认值擅自放大', () => {
  expect(
    resolveContextLimits({ llm: { ...current, context_window: 512 } } as Config, 'custom', 'big')
      .contextWindow,
  ).toBe(512);
});
