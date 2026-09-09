import { beforeEach, it, expect, vi } from 'vitest';
import { registerContextTools } from '../src/agents/builtin-tools/context-tools.js';
import { executeToolCall, resetTools, registerTool } from '../src/agents/tools.js';
import { ContextNotebook } from '../src/services/context-notebook.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
beforeEach(() => {
  resetTools();
  registerContextTools();
});

it.each([false, true])(
  'Ask 与专家内部笔记可用，但不放开业务写入（专家=%s）',
  async (isSubAgent) => {
    const contextNotebook = new ContextNotebook();
    contextNotebook.capture([{ role: 'user', sourceId: 'source', content: '保留手动拾取' }]);
    const context = {
      projectId: null,
      permissionMode: 'ask' as const,
      isSubAgent,
      contextNotebook,
    };
    const saved = await executeToolCall(
      {
        id: '1',
        name: 'record_context_note',
        arguments: { content: '用户要求手动拾取', sourceIds: ['source'] },
      },
      context,
    );
    expect(saved.success).toBe(true);
    const search = await executeToolCall(
      { id: '2', name: 'search_context_history', arguments: { keyword: '手动拾取' } },
      context,
    );
    expect(JSON.parse(search.content)).toHaveLength(2);
    const other = { ...context, contextNotebook: new ContextNotebook() };
    expect(
      (
        await executeToolCall(
          { id: '3', name: 'read_context_history', arguments: { id: 'source' } },
          other,
        )
      ).success,
    ).toBe(false);
    const write = vi.fn();
    registerTool({
      definition: { name: 'update_document', description: '测试写入', parameters: [] },
      handler: write,
    });
    expect(
      (await executeToolCall({ id: '4', name: 'update_document', arguments: {} }, context)).success,
    ).toBe(false);
    expect(write).not.toHaveBeenCalled();
  },
);
