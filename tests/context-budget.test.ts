import { describe, it, expect } from 'vitest';
import {
  countRequestTokens,
  makeContextLimits,
  inputBudget,
  selectContext,
  wireMessages,
  ContextCapacityError,
} from '../src/services/context-budget.js';
import type { LLMMessage, ToolDefinition } from '../src/services/llm.js';

const pair = (id: string, size: number): LLMMessage[] => [
  {
    role: 'assistant',
    content: '',
    tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{}' } }],
  },
  { role: 'tool', tool_call_id: id, content: '中'.repeat(size) },
];
const tools: ToolDefinition[] = [
  {
    type: 'function',
    function: { name: 'read', description: '读取'.repeat(80), parameters: { type: 'object' } },
  },
];

describe('单次请求预算', () => {
  it('同时计入工具定义、输出预留和安全余量', () => {
    const limits = makeContextLimits(4096, 1000);
    const messages: LLMMessage[] = [
      { role: 'system', content: '规则' },
      { role: 'user', content: '问题' },
    ];
    for (let i = 0; i < 10; i++) messages.push(...pair(String(i), 500));
    const selected = selectContext(messages, tools, limits);
    expect(selected.archived.length).toBeGreaterThan(0);
    expect(selected.inputTokens).toBe(countRequestTokens(selected.messages, tools));
    expect(selected.inputTokens + limits.outputTokens + limits.safetyTokens).toBeLessThanOrEqual(
      limits.contextWindow,
    );
    expect(countRequestTokens(selected.messages, tools)).toBeGreaterThan(
      countRequestTokens(selected.messages),
    );
  });
  it('完整保留当前用户请求和最新工具交换，不拆分 tool_calls 配对', () => {
    const user: LLMMessage = { role: 'user', content: '当前目标' };
    const messages: LLMMessage[] = [
      { role: 'system', content: '规则' },
      user,
      ...pair('old', 2300),
      ...pair('new', 300),
    ];
    const selected = selectContext(messages, tools, makeContextLimits(2048, 400));
    expect(selected.messages).toContain(user);
    expect(selected.messages.some((m) => m.tool_call_id === 'old')).toBe(false);
    expect(selected.messages.some((m) => m.tool_calls?.some((c) => c.id === 'old'))).toBe(false);
    expect(selected.messages.some((m) => m.tool_call_id === 'new')).toBe(true);
    expect(messages[3].content).toHaveLength(2300);
  });
  it('系统、附件和当前请求合计放不下时明确失败，不静默丢弃请求', () => {
    const messages: LLMMessage[] = [
      { role: 'system', content: '中'.repeat(900) },
      { role: 'user', content: '最新要求' },
      { role: 'user', contextType: 'reference', content: '附'.repeat(900) },
    ];
    expect(() => selectContext(messages, [], makeContextLimits(2048, 500))).toThrow(
      ContextCapacityError,
    );
  });
  it('大窗口历史切换到小窗口仍符合新预算', () => {
    const messages: LLMMessage[] = [{ role: 'system', content: '规则' }];
    for (let i = 0; i < 20; i++)
      messages.push(
        { role: 'user', content: `旧要求${i}` },
        { role: 'assistant', content: '文'.repeat(900) },
      );
    messages.push({ role: 'user', content: '继续' });
    const big = selectContext(messages, tools, makeContextLimits(32768, 4000));
    const smallLimits = makeContextLimits(4096, 1000);
    const small = selectContext(messages, tools, smallLimits);
    expect(big.messages.length).toBeGreaterThan(small.messages.length);
    expect(small.inputTokens).toBeLessThanOrEqual(inputBudget(smallLimits));
  });
  it('本地历史 ID 和注入类型不会进入供应商消息协议', () => {
    expect(
      wireMessages([
        { role: 'user', content: '内容', sourceId: 'msg_1', contextType: 'reference' },
      ]),
    ).toEqual([{ role: 'user', content: '内容' }]);
  });
});
