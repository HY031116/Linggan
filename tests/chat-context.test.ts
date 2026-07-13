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

// Mock config（控制 token 预算用于截断测试）
const mockGetConfig = vi.fn();
vi.mock('../src/config/index.js', () => ({
  getConfig: () => mockGetConfig(),
}));

// Mock skill-registry（避免 resolveForConversation 访问未初始化的 DB）
const mockResolveForConversation = vi.fn(() => []);
vi.mock('../src/agents/skills/skill-registry.js', () => ({
  resolveForConversation: (...args: unknown[]) => mockResolveForConversation(...args),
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

const makeToolCall = (id: string): ToolCall => ({
  id,
  type: 'function',
  function: { name: 'get_document', arguments: '{"doc_id":"d1"}' },
});

beforeEach(() => {
  vi.clearAllMocks();
  mockedGetDocumentById.mockReturnValue(null);
  mockedReadDocumentContent.mockReturnValue('');
  // 默认预算：window=200, ratio=0.3 → budget=140，system≈8 → 历史预算≈132
  mockGetConfig.mockReturnValue({
    llm: { context_window: 200, context_reserve_ratio: 0.3 },
  });
  // 默认 resolveForConversation 返回空数组（无 skill 注入）
  mockResolveForConversation.mockReturnValue([]);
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

describe('buildContextMessages — 截断后 tool 消息对完整性保护', () => {
  // 默认 config: window=200, ratio=0.3 → budget=140, system≈8 → 历史预算≈132
  // fillLong 每条约 30 token

  it('G1: 截断切断 assistant(tool_calls) 时，移除开头的孤立 tool 消息', () => {
    // 构造：assistant(tool_calls) + 大量填充 + tool(result)
    // 截断会把 assistant 切到窗口外，tool 留在窗口内开头 → 孤儿
    const messages: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'assistant', content: null, tool_calls: [makeToolCall('tc1')] },
      ...fillLong(6), // 6×30=180 token，远超预算
      { role: 'tool', content: 'tool result', tool_call_id: 'tc1' },
    ];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    // 结果中不应有孤立的 tool 消息
    const toolMsgs = result.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(0);
  });

  it('G2: 截断切断 tool(result) 时，移除开头的孤立 assistant(tool_calls)', () => {
    // 构造：大量填充 + assistant(tool_calls) + tool(result)
    // 截断恰好把 assistant 留在窗口开头，tool 被切掉 → 孤立
    const messages: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      ...fillLong(3), // 3×30=90 token
      { role: 'assistant', content: null, tool_calls: [makeToolCall('tc1')] },
      { role: 'tool', content: 'tool result', tool_call_id: 'tc1' },
      ...fillLong(3), // 再 90 token，总 180+ > 132
    ];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    // 开头不应是孤立的 assistant(tool_calls)
    const assistantWithToolCalls = result.filter(
      (m) => m.role === 'assistant' && m.tool_calls?.length,
    );
    // 如果有 assistant(tool_calls)，必须有配对的 tool 消息
    for (const a of assistantWithToolCalls) {
      for (const tc of a.tool_calls!) {
        const hasPair = result.some(
          (m) => m.role === 'tool' && m.tool_call_id === tc.id,
        );
        expect(hasPair).toBe(true);
      }
    }
  });

  it('G3: 配对完整的 tool 消息在截断后不被移除', () => {
    // 构造：填充 + assistant(tool_calls) + tool(result) + 填充
    // 截断保留最近的消息，assistant+tool 对在保留范围内
    const messages: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      ...fillLong(2),
      { role: 'assistant', content: null, tool_calls: [makeToolCall('tc1')] },
      { role: 'tool', content: 'result', tool_call_id: 'tc1' },
      { role: 'user', content: 'question' },
    ];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    // assistant+tool 对应完整保留
    expect(result.some((m) => m.role === 'assistant' && m.tool_calls?.length)).toBe(true);
    expect(result.some((m) => m.role === 'tool' && m.tool_call_id === 'tc1')).toBe(true);
  });

  it('G4: 多 tool_call 部分配对时移除整组', () => {
    // 构造：assistant(tc1, tc2) + tool(tc1) + 大量填充
    // 截断后只剩 tool(tc1)，其配对 assistant 被切掉 → 孤儿
    const messages: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'assistant', content: null, tool_calls: [makeToolCall('tc1'), makeToolCall('tc2')] },
      { role: 'tool', content: 'result1', tool_call_id: 'tc1' },
      { role: 'tool', content: 'result2', tool_call_id: 'tc2' },
      ...fillLong(6),
    ];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    // 不应有孤立的 tool 消息
    const toolMsgs = result.filter((m) => m.role === 'tool');
    for (const t of toolMsgs) {
      const hasPair = result.some(
        (m) => m.role === 'assistant' && m.tool_calls?.some((tc) => tc.id === t.tool_call_id),
      );
      expect(hasPair).toBe(true);
    }
  });
});

describe('buildContextMessages — system 溢出分支', () => {
  it('H1: system 占满预算时仅保留最近一条非 tool 消息', () => {
    // 超长 system 占满预算，历史中末尾是 tool 消息
    mockGetConfig.mockReturnValue({
      llm: { context_window: 50, context_reserve_ratio: 0.1 },
    });
    const huge = 'x'.repeat(200);
    const messages: LLMMessage[] = [
      { role: 'system', content: huge },
      { role: 'user', content: 'question' },
      { role: 'assistant', content: null, tool_calls: [makeToolCall('tc1')] },
      { role: 'tool', content: 'result', tool_call_id: 'tc1' },
    ];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    // system 保留
    expect(result[0].role).toBe('system');
    // 不应包含孤立的 tool 消息（takeSafeHead 跳过 tool）
    expect(result.some((m) => m.role === 'tool')).toBe(false);
    // 应保留最近一条非 tool 消息
    if (result.length > 1) {
      expect(result[1].role).not.toBe('tool');
    }
  });

  it('H2: system 占满预算且历史全为 tool 消息时仅返回 system', () => {
    mockGetConfig.mockReturnValue({
      llm: { context_window: 50, context_reserve_ratio: 0.1 },
    });
    const huge = 'x'.repeat(200);
    const messages: LLMMessage[] = [
      { role: 'system', content: huge },
      { role: 'tool', content: 'result1', tool_call_id: 'tc1' },
      { role: 'tool', content: 'result2', tool_call_id: 'tc2' },
    ];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe('system');
  });
});

describe('buildContextMessages — 无 system 退化分支', () => {
  it('I1: 无 system 时按 token 预算从最近向最远保留', () => {
    // 不注入任何上下文（projectId=null, 无附件, 无当前文档）
    // conv.messages 中无 system → buildContextMessages 不会自动创建 system
    const messages: LLMMessage[] = [...fillLong(6)];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    // 全部 6 条约 180 token > budget 140 → 截断
    expect(result.length).toBeLessThan(6);
    // 保留最近的消息
    expect(result[result.length - 1].content).toBe(messages[messages.length - 1].content);
  });

  it('I2: 无 system 时截断后不产生孤儿 tool 消息', () => {
    // 无 system，构造 tool 消息在截断边界
    const messages: LLMMessage[] = [
      { role: 'assistant', content: null, tool_calls: [makeToolCall('tc1')] },
      ...fillLong(6),
      { role: 'tool', content: 'result', tool_call_id: 'tc1' },
    ];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    // 不应有孤立的 tool 消息
    const toolMsgs = result.filter((m) => m.role === 'tool');
    for (const t of toolMsgs) {
      const hasPair = result.some(
        (m) => m.role === 'assistant' && m.tool_calls?.some((tc) => tc.id === t.tool_call_id),
      );
      expect(hasPair).toBe(true);
    }
  });
});

// ============================================================================
// use_skill 去重：recentToolResults 含 use_skill 时跳过 system prompt 注入
// ============================================================================

describe('buildContextMessages — use_skill 去重', () => {
  const makeSkill = (id: string, name: string, content: string) => ({
    id,
    name,
    description: `${name} 描述`,
    content,
    source: 'user-created' as const,
    containsScripts: false,
    defaultAttached: false,
    fileMtime: 0,
    updatedAt: 0,
  });

  it('J1: recentToolResults 含 use_skill 结果时，system prompt 不重复注入该 skill', () => {
    // resolveForConversation 返回两个 skill（模拟挂接集中有两个）
    mockResolveForConversation.mockReturnValue([
      makeSkill('roguelike', 'Roguelike', 'Roguelike 正文'),
      makeSkill('narrative', 'Narrative', 'Narrative 正文'),
    ]);

    const conv = makeConv({
      activeSkillIds: ['roguelike', 'narrative'],
      // roguelike 已通过 use_skill 工具注入当前轮次
      recentToolResults: [
        { toolName: 'use_skill', skillId: 'roguelike', content: '已激活技能' },
      ],
    });

    const result = buildContextMessages(conv, 'proj_test', undefined);

    // roguelike 应被跳过（已在 tool result 中）
    expect(result[0].content).not.toContain('Roguelike 正文');
    // narrative 应正常注入
    expect(result[0].content).toContain('Narrative 正文');
  });

  it('J2: 无 use_skill 工具结果时，所有挂接 skill 正常注入', () => {
    mockResolveForConversation.mockReturnValue([
      makeSkill('roguelike', 'Roguelike', 'Roguelike 正文'),
    ]);

    const conv = makeConv({
      activeSkillIds: ['roguelike'],
      recentToolResults: [],
    });

    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[0].content).toContain('Roguelike 正文');
  });

  it('J3: use_skill 结果中的 skillId 为空时不影响注入', () => {
    mockResolveForConversation.mockReturnValue([
      makeSkill('roguelike', 'Roguelike', 'Roguelike 正文'),
    ]);

    const conv = makeConv({
      activeSkillIds: ['roguelike'],
      // skillId 缺失（异常情况），不应误判跳过
      recentToolResults: [{ toolName: 'use_skill', content: '已激活技能' }],
    });

    const result = buildContextMessages(conv, 'proj_test', undefined);
    // skillId 缺失，不应被跳过
    expect(result[0].content).toContain('Roguelike 正文');
  });

  it('J4: 可推荐目录排除已通过 use_skill 激活的 skill', () => {
    // 第一次调用返回 active skills，第二次调用（无参）返回全部 skill 用于推荐目录
    const activeSkills = [makeSkill('roguelike', 'Roguelike', 'Roguelike 正文')];
    const allSkills = [
      ...activeSkills,
      makeSkill('narrative', 'Narrative', 'Narrative 正文'),
      makeSkill('economy', 'Economy', 'Economy 正文'),
    ];
    mockResolveForConversation.mockImplementation((_convId?: string, _activeIds?: string[]) => {
      // 无参调用（用于可推荐目录）返回全部
      if (!_convId && !_activeIds) return allSkills;
      // 有参调用返回 active
      return activeSkills;
    });

    const conv = makeConv({
      activeSkillIds: ['roguelike'],
      // narrative 刚通过 use_skill 激活
      recentToolResults: [
        { toolName: 'use_skill', skillId: 'narrative', content: '已激活' },
      ],
    });

    const result = buildContextMessages(conv, 'proj_test', undefined);

    // 可推荐目录中应排除 roguelike（已挂接）和 narrative（刚激活）
    // 仅剩 economy
    expect(result[0].content).toContain('[可推荐] economy');
    expect(result[0].content).not.toContain('[可推荐] roguelike');
    expect(result[0].content).not.toContain('[可推荐] narrative');
  });

  it('J5: use_skill 激活后可推荐目录文案引导 Agent 使用 use_skill 工具', () => {
    mockResolveForConversation.mockImplementation((_convId?: string, _activeIds?: string[]) => {
      if (!_convId && !_activeIds) {
        return [makeSkill('economy', 'Economy', 'Economy 正文')];
      }
      return [];
    });

    const conv = makeConv({ activeSkillIds: [] });
    const result = buildContextMessages(conv, 'proj_test', undefined);

    expect(result[0].content).toContain('use_skill 工具');
  });
});
