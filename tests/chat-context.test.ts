import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LLMMessage } from '../src/services/llm.js';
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

// Mock config（控制 token 预算用于截断测试）
const mockGetConfig = vi.fn();
vi.mock('../src/config/index.js', () => ({
  getConfig: () => mockGetConfig(),
}));

// Mock skill-registry（避免 resolveForConversation 访问未初始化的 DB）
vi.mock('../src/agents/skills/skill-registry.js', () => ({
  resolveForConversation: vi.fn(() => []),
  registerConvStateUpdater: vi.fn(),
  getDefaultAttachedSkillIds: vi.fn(() => []),
}));

import { buildContextMessages } from '../src/main/ipc/chat-context.js';
import { getDocumentById, readDocumentContent } from '../src/main/services/document.js';

const mockedGetDocumentById = vi.mocked(getDocumentById);
const mockedReadDocumentContent = vi.mocked(readDocumentContent);

// --- Helpers ---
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
  activeSkillIds: [],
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

// 每条约 30 token（100 个 'x' + 序号 + 元数据开销），用于快速构造超预算场景
const fillLong = (n: number): LLMMessage[] =>
  Array.from({ length: n }, (_, i) => ({ role: 'user', content: 'x'.repeat(100) + i }));

beforeEach(() => {
  vi.clearAllMocks();
  mockedGetDocumentById.mockReturnValue(null);
  mockedReadDocumentContent.mockReturnValue('');
  // 默认预算：window=200, ratio=0.3 → budget=140，system≈8 → 历史预算≈132
  mockGetConfig.mockReturnValue({
    llm: { context_window: 200, context_reserve_ratio: 0.3 },
  });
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

describe('buildContextMessages — token 预算截断', () => {
  // 默认 config: window=200, ratio=0.3 → budget=140, system≈8 → 历史预算≈132
  // fillLong 每条约 30 token，4 条≈120 < 132 全保留，5 条≈150 > 132 截断

  it('F1: 未超预算时全量保留', () => {
    const messages: LLMMessage[] = [{ role: 'system', content: 'sys' }, ...fillLong(4)];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    expect(result).toHaveLength(5); // system + 4
  });

  it('F2: 超预算时从最远端截断，保留最近的消息', () => {
    const messages: LLMMessage[] = [{ role: 'system', content: 'sys' }, ...fillLong(10)];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    expect(result[0].role).toBe('system');
    // 保留最近 4 条（132/30≈4.4）
    expect(result).toHaveLength(5);
    // 验证保留的是最后 4 条
    const lastOriginal = messages[messages.length - 1].content;
    expect(result[result.length - 1].content).toBe(lastOriginal);
  });

  it('F3: 单条历史消息超预算时仍至少保留最近一条', () => {
    // budget=45, system≈8, remaining≈37；200 字符消息≈54 token > 37
    mockGetConfig.mockReturnValue({
      llm: { context_window: 50, context_reserve_ratio: 0.1 },
    });
    const huge = 'x'.repeat(200);
    const messages: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: huge },
      { role: 'assistant', content: 'reply' },
    ];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    expect(result[0].role).toBe('system');
    expect(result.length).toBeGreaterThanOrEqual(2);
    // 最近一条（assistant）必须保留
    expect(result[result.length - 1].content).toBe('reply');
  });

  it('F4: system 消息始终保留在首位', () => {
    const messages: LLMMessage[] = [{ role: 'system', content: 'sys' }, ...fillLong(20)];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    expect(result[0].role).toBe('system');
  });
});
