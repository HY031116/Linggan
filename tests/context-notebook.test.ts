import { describe, it, expect, vi } from 'vitest';
import { ContextNotebook, type NotebookStorage } from '../src/services/context-notebook.js';
import { makeContextLimits, inputBudget } from '../src/services/context-budget.js';
import type { LLMMessage } from '../src/services/llm.js';

const history = (): LLMMessage[] => [
  { role: 'system', content: '规则' },
  { role: 'user', sourceId: 'm1', content: '不要自动拾取，因为希望保留风险选择。'.repeat(100) },
  { role: 'assistant', sourceId: 'm2', content: '记录'.repeat(800) },
  { role: 'user', sourceId: 'm3', content: '接着做战斗系统' },
];
const limits = makeContextLimits(4096, 800);

describe('可追溯工作笔记和历史', () => {
  it('只对原始记录提取增量笔记，重复准备不会反复总结同一段', async () => {
    const book = new ContextNotebook();
    const messages = history();
    const summarize = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        notes: [{ content: '用户要求保留拾取时的风险选择', sourceIds: ['m1'], supersedes: [] }],
      }),
    });
    const first = await book.prepare(messages, [], limits, summarize);
    expect(first.inputTokens).toBeLessThanOrEqual(inputBudget(limits));
    expect(first.notesSaved).toBe(true);
    expect(first.messages.some((m) => m.contextType === 'notes')).toBe(true);
    await book.prepare(messages, [], limits, summarize);
    expect(summarize).toHaveBeenCalledTimes(1);
    const input = summarize.mock.calls[0][0] as LLMMessage[];
    expect(input[1].content).toContain('不要自动拾取');
    expect(messages[1].content).toHaveLength(history()[1].content!.length);
    expect(book.search('风险选择').some((r) => r.id === 'm1')).toBe(true);
    expect(book.read('m1', 3, 10).content).toBe(messages[1].content!.slice(3, 13));
    expect(book.read('m1', 3, 10).nextOffset).toBe(13);
  });
  it('超长工具结果仅缩短活动预览，原始完整结果可分页恢复', async () => {
    const book = new ContextNotebook();
    const messages: LLMMessage[] = [
      { role: 'user', content: '分析' },
      {
        role: 'assistant',
        tool_calls: [{ id: 'call', type: 'function', function: { name: 'read', arguments: '{}' } }],
        content: '',
      },
      { role: 'tool', sourceId: 'result', tool_call_id: 'call', content: '原'.repeat(30000) },
    ];
    const selected = await book.prepare(messages, [], limits, vi.fn());
    expect(selected.inputTokens).toBeLessThanOrEqual(inputBudget(limits));
    expect(selected.messages.at(-1)?.content).toContain('read_context_history');
    expect(book.read('result', 29990).content).toBe('原'.repeat(10));
    expect(messages.at(-1)?.content).toHaveLength(30000);
  });
  it('笔记提取失败仍能查回原始历史，不记录覆盖进度', async () => {
    const commit = vi.fn();
    const book = new ContextNotebook({ notes: [], covered: [], commit });
    const result = await book.prepare(
      history(),
      [],
      limits,
      vi.fn().mockRejectedValue(new Error('offline')),
    );
    expect(result.noteError).toBe('offline');
    expect(commit).not.toHaveBeenCalled();
    expect(book.read('m1').content).toContain('不要自动拾取');
  });
  it('取消笔记提取时不提交笔记、不继续主请求', async () => {
    const controller = new AbortController();
    const commit = vi.fn();
    const book = new ContextNotebook({ notes: [], covered: [], commit });
    await expect(
      book.prepare(
        history(),
        [],
        limits,
        async () => {
          controller.abort();
          return { content: '{"notes":[]}' };
        },
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(commit).not.toHaveBeenCalled();
  });
  it('替代关系保留旧笔记可追溯，但活动上下文只注入新笔记', async () => {
    const storage: NotebookStorage = { notes: [], covered: [], commit: vi.fn() };
    const book = new ContextNotebook(storage);
    const messages: LLMMessage[] = [
      { role: 'user', sourceId: 'old', content: '自动拾取' },
      { role: 'user', sourceId: 'new', content: '改成手动拾取' },
    ];
    book.capture(messages);
    book.save({ content: '自动拾取', sourceIds: ['old'], supersedes: [] });
    const oldId = book.search('自动拾取').find((r) => r.kind === 'note')!.id;
    book.save({ content: '用户改为手动拾取', sourceIds: ['new'], supersedes: [oldId] });
    expect(book.read(oldId).active).toBe(false);
    const result = await book.prepare(messages, [], limits, vi.fn());
    const active = result.messages.find((m) => m.contextType === 'notes')!.content;
    expect(active).toContain('用户改为手动拾取');
    expect(active).not.toContain('] 自动拾取');
  });
  it('专家笔记和历史实例互相隔离，拒绝其他实例的 ID', () => {
    const a = new ContextNotebook();
    const b = new ContextNotebook();
    a.capture([{ role: 'user', sourceId: 'private-a', content: '专家 A 的内部资料' }]);
    expect(b.search('内部资料')).toEqual([]);
    expect(() => b.read('private-a')).toThrow();
    expect(() =>
      b.save({ content: '越界笔记', sourceIds: ['private-a'], supersedes: [] }),
    ).toThrow();
  });
});
