import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LLMMessage, ToolCall } from '../src/services/llm.js';
import type { ConversationState } from '../src/main/ipc/conversation-state.js';

// Mock document service（避免真实 DB/文件 IO）
vi.mock('../src/main/services/document.js', () => ({
  getDocumentById: vi.fn(),
  readDocumentContent: vi.fn(),
}));

// Mock logger（避免 pino 副作用）
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { buildContextMessages } from '../src/main/ipc/chat-context.js';
import { getDocumentById, readDocumentContent } from '../src/main/services/document.js';

const mockedGetDocumentById = vi.mocked(getDocumentById);
const mockedReadDocumentContent = vi.mocked(readDocumentContent);

// --- Helpers ---
const makeToolCall = (id: string): ToolCall => ({
  id,
  type: 'function',
  function: { name: 'test_tool', arguments: '{}' },
});

const makeConv = (overrides: Partial<ConversationState> = {}): ConversationState => ({
  messages: [{ role: 'system', content: 'sys {{CURRENT_DATE}}' }],
  guideState: null,
  guideMode: 'none',
  templateId: 'mini',
  conversationId: 'conv_test',
  projectId: 'proj_test',
  permissionMode: 'edit',
  attachedDocIds: [],
  abortController: null,
  lastCreatedDocId: null,
  lastUpdatedDocIds: [],
  recentToolResults: [],
  ...overrides,
});

const makeDoc = (id: string, projectId = 'proj_test') => ({
  id,
  project_id: projectId,
  title: `Doc ${id}`,
  template_id: 'mini',
  file_path: `/path/${id}.md`,
  created_at: '2026-01-01',
  updated_at: '2026-01-01',
  word_count: 100,
});

const fillMsgs = (n: number, prefix = 'fill'): LLMMessage[] =>
  Array.from({ length: n }, (_, i) => ({ role: 'user', content: `${prefix}${i}` }));

beforeEach(() => {
  vi.clearAllMocks();
  mockedGetDocumentById.mockReturnValue(null);
  mockedReadDocumentContent.mockReturnValue('');
});

describe('buildContextMessages — 基础', () => {
  it('A1: 无附件无当前文档时原样返回（仅替换日期）', () => {
    const conv = makeConv();
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe('system');
    expect(result[0].content).not.toContain('{{CURRENT_DATE}}');
  });

  it('A2: {{CURRENT_DATE}} 被替换为今天日期', () => {
    const today = new Date().toISOString().split('T')[0];
    const conv = makeConv({ messages: [{ role: 'system', content: 'today: {{CURRENT_DATE}}' }] });
    const result = buildContextMessages(conv, null, undefined);
    expect(result[0].content).toBe(`today: ${today}`);
  });

  it('A3: 不修改原 conv.messages（不可变性）', () => {
    const conv = makeConv();
    const original = conv.messages[0].content;
    buildContextMessages(conv, 'proj_test', undefined);
    expect(conv.messages[0].content).toBe(original);
  });
});

describe('buildContextMessages — 权限模式提示', () => {
  it('B1: edit 模式注入编辑模式提示', () => {
    const conv = makeConv({ permissionMode: 'edit' });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[0].content).toContain('编辑模式');
  });

  it('B2: ask 模式注入只读模式提示', () => {
    const conv = makeConv({ permissionMode: 'ask' });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[0].content).toContain('只读模式');
  });

  it('B3: projectId 为 null 时不注入权限模式提示', () => {
    const conv = makeConv({ permissionMode: 'edit' });
    const result = buildContextMessages(conv, null, undefined);
    expect(result[0].content).not.toContain('编辑模式');
  });
});

describe('buildContextMessages — 附件文档注入', () => {
  it('C1: 注入附件文档内容', () => {
    mockedGetDocumentById.mockReturnValueOnce(makeDoc('doc1'));
    mockedReadDocumentContent.mockReturnValueOnce('doc content');
    const conv = makeConv({ attachedDocIds: ['doc1'] });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[0].content).toContain('doc content');
    expect(result[0].content).toContain('Doc doc1');
  });

  it('C2: 附件文档内容超过 3000 字时截断', () => {
    mockedGetDocumentById.mockReturnValueOnce(makeDoc('doc1'));
    mockedReadDocumentContent.mockReturnValueOnce('a'.repeat(3001));
    const conv = makeConv({ attachedDocIds: ['doc1'] });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[0].content).toContain('已截断');
    expect(result[0].content).toContain('3001');
  });

  it('C3: 附件文档不存在时跳过', () => {
    mockedGetDocumentById.mockReturnValueOnce(null);
    const conv = makeConv({ attachedDocIds: ['nonexistent'] });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[0].content).not.toContain('文档：');
  });

  it('C4: 附件文档 project_id 不匹配时跳过', () => {
    mockedGetDocumentById.mockReturnValueOnce(makeDoc('doc1', 'other_proj'));
    const conv = makeConv({ attachedDocIds: ['doc1'] });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[0].content).not.toContain('Doc doc1');
  });
});

describe('buildContextMessages — 当前文档注入', () => {
  it('D1: 注入当前打开文档内容', () => {
    mockedGetDocumentById.mockReturnValueOnce(makeDoc('current'));
    mockedReadDocumentContent.mockReturnValueOnce('current content');
    const conv = makeConv();
    const result = buildContextMessages(conv, 'proj_test', 'current');
    expect(result[0].content).toContain('current content');
    expect(result[0].content).toContain('Doc current');
  });

  it('D2: 当前文档已在 attachedDocIds 中时不重复注入', () => {
    mockedGetDocumentById.mockReturnValue(makeDoc('doc1'));
    mockedReadDocumentContent.mockReturnValue('shared content');
    const conv = makeConv({ attachedDocIds: ['doc1'] });
    const result = buildContextMessages(conv, 'proj_test', 'doc1');
    const matches = (result[0].content!.match(/shared content/g) || []).length;
    expect(matches).toBe(1);
  });
});

describe('buildContextMessages — 工具结果缓存', () => {
  it('E1: 注入上一轮工具结果', () => {
    const conv = makeConv({
      recentToolResults: [{ toolName: 'get_document', content: 'tool result here' }],
    });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[0].content).toContain('tool result here');
  });

  it('E2: lastUpdatedDocIds 中的工具结果被过滤', () => {
    const conv = makeConv({
      recentToolResults: [
        { toolName: 'get_document', docId: 'updated_doc', content: 'stale result' },
        { toolName: 'get_document', docId: 'fresh_doc', content: 'fresh result' },
      ],
      lastUpdatedDocIds: ['updated_doc'],
    });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[0].content).not.toContain('stale result');
    expect(result[0].content).toContain('fresh result');
  });
});

describe('buildContextMessages — 历史窗口截断', () => {
  it('F1: 消息数 = MAX_HISTORY+1 时不截断', () => {
    const messages: LLMMessage[] = [{ role: 'system', content: 'sys' }, ...fillMsgs(20)];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    expect(result).toHaveLength(21);
  });

  it('F2: 消息数 > MAX_HISTORY+1 时截断为最近 20 条 + system', () => {
    const messages: LLMMessage[] = [{ role: 'system', content: 'sys' }, ...fillMsgs(25)];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    expect(result).toHaveLength(21);
    expect(result[1].content).toBe('fill5'); // 最后 20 条从 fill5 开始
  });
});

describe('buildContextMessages — tool 孤立保护', () => {
  it('G1: 截断导致孤立 tool 时，回溯补全对应 assistant', () => {
    // 构造：assistant(tool_calls) + 20填充 + tool → 截断把 assistant 切到窗口外
    const messages: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'assistant', content: null, tool_calls: [makeToolCall('tc1')] },
      ...fillMsgs(20),
      { role: 'tool', content: 'tool result', tool_call_id: 'tc1' },
    ];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    // 回溯从截断边界往回找 assistant，会把边界到 assistant 之间的消息全部补回
    // 这里 = system + (assistant + 原被切掉的填充 + 窗口内20条) = 1 + 22 = 23
    expect(result).toHaveLength(23);
    expect(result.find((m) => m.role === 'assistant' && m.tool_calls?.length)).toBeDefined();
    expect(result.find((m) => m.role === 'tool' && m.tool_call_id === 'tc1')).toBeDefined();
  });

  it('G2: tool 无对应 assistant 时被过滤', () => {
    const messages: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      ...fillMsgs(21),
      { role: 'tool', content: 'orphan', tool_call_id: 'nonexistent' },
    ];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    expect(result.find((m) => m.role === 'tool')).toBeUndefined();
  });

  it('G3: 成对 tool 调用在窗口内时不触发保护', () => {
    const messages: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      ...fillMsgs(20),
      { role: 'assistant', content: null, tool_calls: [makeToolCall('tc1')] },
      { role: 'tool', content: 'result', tool_call_id: 'tc1' },
    ];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    expect(result).toHaveLength(21);
    expect(result.find((m) => m.role === 'tool')).toBeDefined();
    expect(result.find((m) => m.role === 'assistant' && m.tool_calls?.length)).toBeDefined();
  });
});
