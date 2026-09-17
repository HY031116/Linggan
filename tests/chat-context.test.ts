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

// Mock skill-registry（chat-context 通过 resolveConversationSkillContext 获取挂接/可推荐两组技能）
const mockResolveSkillContext = vi.fn(() => ({ active: [], recommendable: [] }));
vi.mock('../src/agents/skills/skill-registry.js', () => ({
  resolveConversationSkillContext: (...args: unknown[]) => mockResolveSkillContext(...args),
  registerConvStateUpdater: vi.fn(),
  getDefaultAttachedSkillIds: vi.fn(() => []),
}));

// Mock design-task（chat-context 注入活跃任务骨架 / 暂停任务清单，docs/DESIGN-TASK.md §8 + M4）
const mockGetActiveTask = vi.fn(() => null);
const mockListDesignTasks = vi.fn(() => []);
vi.mock('../src/services/design-task.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/design-task.js')>();
  return {
    ...actual,
    getActiveTaskForConversation: (...args: unknown[]) => mockGetActiveTask(...args),
    listDesignTasks: (...args: unknown[]) => mockListDesignTasks(...args),
    buildTaskContext: actual.buildTaskContext,
  };
});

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
  attachedFilePaths: [],
  abortController: null,
  lastCreatedDocId: null,
  lastUpdatedDocIds: [],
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
  // 默认无 skill 注入：挂接组与可推荐组均为空
  mockResolveSkillContext.mockReturnValue({ active: [], recommendable: [] });
  // 默认无设计任务：无锚定 running 任务 + 无 paused 任务清单
  mockGetActiveTask.mockReturnValue(null);
  mockListDesignTasks.mockReturnValue([]);
});

describe('buildContextMessages — 基础', () => {
  it('A1: 无附件无当前文档时返回稳定 system + 易变尾块', () => {
    const conv = makeConv();
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result).toHaveLength(2);
    expect(result[0].role).toBe('system');
    expect(result[0].content).not.toContain('{{CURRENT_DATE}}');
    // 易变尾块：追加在消息序列末尾，承载每轮变化的内容
    expect(result[1].role).toBe('user');
    expect(result[1].content).toContain('【本轮参考上下文】');
    expect(result[1].content).toContain('当前日期：');
  });

  it('A2: 日期不再进 system，移入易变尾块（存量占位符被清除）', () => {
    const conv = makeConv({ messages: [{ role: 'system', content: 'today: {{CURRENT_DATE}}' }] });
    const result = buildContextMessages(conv, null, undefined);
    // 存量占位符被清除且不再替换回 system（保证前缀稳定）
    expect(result[0].content).toBe('today:');
    // 日期在尾块中
    const today = new Date().toISOString().split('T')[0];
    expect(result[result.length - 1].content).toContain(`当前日期：${today}`);
  });

  it('A3: 不修改原 conv.messages（不可变性，尾块不回写）', () => {
    const conv = makeConv();
    const original = conv.messages[0].content;
    buildContextMessages(conv, 'proj_test', undefined);
    expect(conv.messages[0].content).toBe(original);
    expect(conv.messages).toHaveLength(1);
  });
});

describe('buildContextMessages — 权限模式提示（易变尾块承载）', () => {
  it('B1: edit 模式提示注入尾块而非 system', () => {
    const conv = makeConv({ permissionMode: 'edit' });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    const tail = result[result.length - 1];
    expect(tail.role).toBe('user');
    expect(tail.content).toContain('编辑模式');
    // system 不再承载模式提示（保证前缀稳定）
    expect(result[0].content).not.toContain('当前处于');
  });

  it('B2: ask 模式提示注入尾块而非 system', () => {
    const conv = makeConv({ permissionMode: 'ask' });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[result.length - 1].content).toContain('只读模式');
    expect(result[0].content).not.toContain('当前处于');
  });

  it('B3: projectId 为 null 时不注入权限模式提示', () => {
    const conv = makeConv({ permissionMode: 'edit' });
    const result = buildContextMessages(conv, null, undefined);
    expect(result[result.length - 1].content).not.toContain('编辑模式');
  });
});

describe('buildContextMessages — 附件文档注入（易变尾块承载）', () => {
  it('C1: 注入附件文档内容到尾块', () => {
    mockedGetDocumentById.mockReturnValueOnce(makeDoc('doc1'));
    mockedReadDocumentContent.mockReturnValueOnce('doc content');
    const conv = makeConv({ attachedDocIds: ['doc1'] });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    const tail = result[result.length - 1].content!;
    expect(tail).toContain('doc content');
    expect(tail).toContain('Doc doc1');
    // system 不再承载附件文档内容
    expect(result[0].content).not.toContain('doc content');
  });

  it('C2: 附件文档内容超过 3000 字时截断', () => {
    mockedGetDocumentById.mockReturnValueOnce(makeDoc('doc1'));
    mockedReadDocumentContent.mockReturnValueOnce('a'.repeat(3001));
    const conv = makeConv({ attachedDocIds: ['doc1'] });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    const tail = result[result.length - 1].content!;
    expect(tail).toContain('已截断');
    expect(tail).toContain('3001');
  });

  it('C3: 附件文档不存在时跳过', () => {
    mockedGetDocumentById.mockReturnValueOnce(null);
    const conv = makeConv({ attachedDocIds: ['nonexistent'] });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[result.length - 1].content).not.toContain('【文档：');
  });

  it('C4: 附件文档 project_id 不匹配时跳过', () => {
    mockedGetDocumentById.mockReturnValueOnce(makeDoc('doc1', 'other_proj'));
    const conv = makeConv({ attachedDocIds: ['doc1'] });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[result.length - 1].content).not.toContain('Doc doc1');
  });
});

describe('buildContextMessages — 当前文档注入（易变尾块承载）', () => {
  it('D1: 注入当前打开文档内容到尾块', () => {
    mockedGetDocumentById.mockReturnValueOnce(makeDoc('current'));
    mockedReadDocumentContent.mockReturnValueOnce('current content');
    const conv = makeConv();
    const result = buildContextMessages(conv, 'proj_test', 'current');
    const tail = result[result.length - 1].content!;
    expect(tail).toContain('current content');
    expect(tail).toContain('Doc current');
  });

  it('D2: 当前文档已在 attachedDocIds 中时不重复注入', () => {
    mockedGetDocumentById.mockReturnValue(makeDoc('doc1'));
    mockedReadDocumentContent.mockReturnValue('shared content');
    const conv = makeConv({ attachedDocIds: ['doc1'] });
    const result = buildContextMessages(conv, 'proj_test', 'doc1');
    const tail = result[result.length - 1].content!;
    const matches = (tail.match(/shared content/g) || []).length;
    expect(matches).toBe(1);
  });
});

describe('buildContextMessages — 工具结果不再注入（前缀缓存改造）', () => {
  // 工具结果已通过 tool 消息持久化在对话历史中；旧实现把上一轮工具结果全文
  // 重复注入 system，每轮内容变化导致前缀缓存零命中，且浪费一倍 token。
  // 类型层面即不允许携带该字段，且构建产物不包含工具结果文本。
  it('E1: 构建产物不包含工具结果注入标记', () => {
    const conv = makeConv({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'tool result here' },
      ],
    });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    for (const msg of result) {
      expect(msg.content).not.toContain('你已经通过工具获取了以下信息');
      expect(msg.content).not.toContain('--- [get_document结果');
    }
  });

  it('E2: 历史中的工具结果文本原样保留（由 tool 消息承载，无需二次注入）', () => {
    const conv = makeConv({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'question' },
        { role: 'assistant', content: null, tool_calls: [makeToolCall('tc1')] },
        { role: 'tool', content: 'stale result', tool_call_id: 'tc1' },
      ],
    });
    const result = buildContextMessages(conv, null, undefined);
    // tool 消息本身在历史中，LLM 可直接引用
    expect(result.some((m) => m.role === 'tool' && m.content === 'stale result')).toBe(true);
    // 但不再有注入标记包装
    for (const msg of result) {
      if (msg.content) {
        expect(msg.content).not.toContain('--- [get_document结果');
      }
    }
  });
});

describe('buildContextMessages — token 预算截断', () => {
  // 默认 config: window=200, ratio=0.3 → budget=140
  // system 'sys'≈5 token，易变尾块（projectId=null，仅日期+标签）≈27 token
  // → 历史预算 ≈ 108；fillLong 每条约 30 token，3 条 90 ≤ 108 全保留，4 条 120 > 108 截断

  it('F1: 未超预算时全量保留', () => {
    const messages: LLMMessage[] = [{ role: 'system', content: 'sys' }, ...fillLong(3)];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    // system + 3 条历史 + 易变尾块
    expect(result).toHaveLength(5);
    expect(result[0].role).toBe('system');
    expect(result[result.length - 1].role).toBe('user');
    expect(result.slice(1, -1)).toHaveLength(3);
  });

  it('F2: 超预算时从最远端截断，保留最近的消息', () => {
    const messages: LLMMessage[] = [{ role: 'system', content: 'sys' }, ...fillLong(10)];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    expect(result[0].role).toBe('system');
    // 保留最近 3 条（108/30≈3.6）+ system + 尾块
    expect(result).toHaveLength(5);
    // 验证保留的是最后 3 条（尾块前的最后一条 = 历史末条）
    const lastOriginal = messages[messages.length - 1].content;
    expect(result[result.length - 2].content).toBe(lastOriginal);
  });

  it('F3: 单条历史消息超预算时仍至少保留最近一条', () => {
    // budget=45, system≈5, 尾块≈27, 历史预算≈13；200 字符消息≈54 token > 13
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
    // 最近一条（assistant）必须保留
    expect(result.some((m) => m.content === 'reply')).toBe(true);
    // 尾块始终在末尾
    expect(result[result.length - 1].content).toContain('【本轮参考上下文】');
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
    // 构造：大量填充 + assistant(tool_calls) + tool(result) + 填充
    // 截断恰好把 assistant 留在窗口开头，tool 被切掉 → 孤立
    const messages: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      ...fillLong(2), // 2×30=60 token
      { role: 'assistant', content: null, tool_calls: [makeToolCall('tc1')] },
      { role: 'tool', content: 'tool result', tool_call_id: 'tc1' },
      ...fillLong(2), // 再 60 token，总 147+ > 历史预算 108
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
        const hasPair = result.some((m) => m.role === 'tool' && m.tool_call_id === tc.id);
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
    expect(result).toHaveLength(2); // system + 易变尾块（历史全为 tool 消息被兜底跳过）
    expect(result[0].role).toBe('system');
    expect(result[1].content).toContain('【本轮参考上下文】');
  });
});

describe('buildContextMessages — 无 system 退化分支', () => {
  it('I1: 无 system 时按 token 预算从最近向最远保留', () => {
    // 不注入任何上下文（projectId=null, 无附件, 无当前文档）
    // conv.messages 中无 system → 不创建 system 消息，仅尾部追加易变尾块
    const messages: LLMMessage[] = [...fillLong(6)];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    // 全部 6 条约 180 token > 历史预算（140-27≈113）→ 截断
    expect(result.length).toBeLessThan(7);
    // 保留最近的消息（尾块前的最后一条 = 历史末条）
    expect(result[result.length - 1].content).toContain('【本轮参考上下文】');
    expect(result[result.length - 2].content).toBe(messages[messages.length - 1].content);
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
// Skills 注入（B1 自适应策略）
// - 解析层 resolveConversationSkillContext 返回挂接组（active）+ 可推荐组（recommendable）
// - 总正文 ≤ 4000 字：直接注入正文（少量 skills 更省 token）
// - 总正文 > 4000 字：懒加载（只注入目录，Agent 用 use_skill 读取）
// 测量依据：scripts/measure-b1-tokens.ts
// ============================================================================

describe('buildContextMessages — Skills 自适应注入', () => {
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

  it('J1: 少量 skills（总正文 ≤ 4000 字）直接注入正文', () => {
    // 1 个 skill，正文 1000 字 ≤ 4000 → 直接注入
    mockResolveSkillContext.mockReturnValue({
      active: [makeSkill('roguelike', 'Roguelike', 'Roguelike 详细正文内容')],
      recommendable: [],
    });

    const conv = makeConv({
      activeSkillIds: ['roguelike'],
    });

    const result = buildContextMessages(conv, 'proj_test', undefined);

    // 应直接注入正文
    expect(result[0].content).toContain('Roguelike 详细正文内容');
    expect(result[0].content).toContain('<skill name="Roguelike"');
    // 不应走懒加载目录模式
    expect(result[0].content).not.toContain('可用技能目录');
  });

  it('J2: 多量 skills（总正文 > 4000 字）走懒加载目录模式', () => {
    // 5 个 skill，每个 1000 字 = 5000 字 > 4000 → 懒加载
    mockResolveSkillContext.mockReturnValue({
      active: [
        makeSkill('s1', '技能1', 'A'.repeat(1000)),
        makeSkill('s2', '技能2', 'B'.repeat(1000)),
        makeSkill('s3', '技能3', 'C'.repeat(1000)),
        makeSkill('s4', '技能4', 'D'.repeat(1000)),
        makeSkill('s5', '技能5', 'E'.repeat(1000)),
      ],
      recommendable: [],
    });

    const conv = makeConv({
      activeSkillIds: ['s1', 's2', 's3', 's4', 's5'],
    });

    const result = buildContextMessages(conv, 'proj_test', undefined);

    // 应走懒加载目录模式
    expect(result[0].content).toContain('可用技能目录');
    expect(result[0].content).toContain('use_skill 工具');
    // 不应注入正文
    expect(result[0].content).not.toContain('A'.repeat(100));
  });

  it('J3: 懒加载模式下挂接 skill 标注 [已挂接]，未挂接标注 [可推荐]', () => {
    // 6 个 skill 每个 1000 字，前 5 个 active = 5000 字 > 4000 → 走懒加载
    // 第 6 个 skill 不挂接，用于验证 [可推荐] 标注
    mockResolveSkillContext.mockReturnValue({
      active: [
        makeSkill('s1', '技能1', 'A'.repeat(1000)),
        makeSkill('s2', '技能2', 'B'.repeat(1000)),
        makeSkill('s3', '技能3', 'C'.repeat(1000)),
        makeSkill('s4', '技能4', 'D'.repeat(1000)),
        makeSkill('s5', '技能5', 'E'.repeat(1000)),
      ],
      recommendable: [makeSkill('s6', '技能6', 'F'.repeat(1000))],
    });

    const conv = makeConv({
      activeSkillIds: ['s1', 's2', 's3', 's4', 's5'], // s1-s5 已挂接，s6 未挂接
    });

    const result = buildContextMessages(conv, 'proj_test', undefined);

    expect(result[0].content).toContain('[已挂接] s1');
    expect(result[0].content).toContain('[已挂接] s2');
    expect(result[0].content).toContain('[可推荐] s6');
  });

  it('J4: 直接注入模式下可推荐 skill 仍以目录形式附加（含 sourceLabel）', () => {
    // 1 个挂接 skill（1000 字）+ 1 个第三方可推荐 skill
    mockResolveSkillContext.mockReturnValue({
      active: [makeSkill('active1', '挂接技能', 'A'.repeat(1000))],
      recommendable: [
        { ...makeSkill('rec1', '推荐技能', 'B'.repeat(1000)), source: 'third-party' as const },
      ],
    });

    const conv = makeConv({
      activeSkillIds: ['active1'], // 只挂接 active1
    });

    const result = buildContextMessages(conv, 'proj_test', undefined);

    // 挂接 skill 直接注入正文
    expect(result[0].content).toContain('A'.repeat(100));
    // 可推荐 skill 以目录形式（S2 修复：格式与懒加载模式一致，包含 sourceLabel）
    expect(result[0].content).toContain('[可推荐] rec1');
    expect(result[0].content).toContain('third-party');
    expect(result[0].content).toContain('use_skill');
  });

  it('J5: 无挂接 skills 但有可推荐 skills 时仍以目录形式注入', () => {
    mockResolveSkillContext.mockReturnValue({
      active: [],
      recommendable: [makeSkill('rec1', '推荐技能', 'B'.repeat(1000))],
    });

    const conv = makeConv({ activeSkillIds: [] });
    const result = buildContextMessages(conv, 'proj_test', undefined);

    // 无挂接 skills 时 activeSkills.length === 0，走懒加载分支
    // 但只有可推荐 skill 时应注入目录
    expect(result[0].content).toContain('可用技能目录');
    expect(result[0].content).toContain('[可推荐] rec1');
  });

  it('J5b: 完全无 skills 时不注入任何 skills 相关内容', () => {
    // S1 修复：原 J5 测试名与断言矛盾，真实意图被丢失
    // 补充：挂接组与可推荐组均为空时不进入任何分支
    mockResolveSkillContext.mockReturnValue({ active: [], recommendable: [] });

    const conv = makeConv({ activeSkillIds: [] });
    const result = buildContextMessages(conv, 'proj_test', undefined);

    expect(result[0].content).not.toContain('可用技能目录');
    expect(result[0].content).not.toContain('参考技能');
  });

  it('J6: 阈值边界——总正文恰好 4000 字走直接注入', () => {
    // 4 个 skill × 1000 字 = 4000 字 = 阈值，应走直接注入（≤ 判断）
    mockResolveSkillContext.mockReturnValue({
      active: [
        makeSkill('s1', '技能1', 'A'.repeat(1000)),
        makeSkill('s2', '技能2', 'B'.repeat(1000)),
        makeSkill('s3', '技能3', 'C'.repeat(1000)),
        makeSkill('s4', '技能4', 'D'.repeat(1000)),
      ],
      recommendable: [],
    });

    const conv = makeConv({
      activeSkillIds: ['s1', 's2', 's3', 's4'],
    });

    const result = buildContextMessages(conv, 'proj_test', undefined);

    // 恰好 4000 字应走直接注入
    expect(result[0].content).toContain('参考技能');
    expect(result[0].content).toContain('A'.repeat(100));
  });

  it('J6b: 阈值边界——5 个 skill × 800 字 = 4000 字走直接注入', () => {
    // B1 建议：覆盖不同 skill 数量 × 不同单量的组合
    mockResolveSkillContext.mockReturnValue({
      active: [
        makeSkill('s1', '技能1', 'A'.repeat(800)),
        makeSkill('s2', '技能2', 'B'.repeat(800)),
        makeSkill('s3', '技能3', 'C'.repeat(800)),
        makeSkill('s4', '技能4', 'D'.repeat(800)),
        makeSkill('s5', '技能5', 'E'.repeat(800)),
      ],
      recommendable: [],
    });

    const conv = makeConv({
      activeSkillIds: ['s1', 's2', 's3', 's4', 's5'],
    });

    const result = buildContextMessages(conv, 'proj_test', undefined);

    // 5×800=4000 字应走直接注入
    expect(result[0].content).toContain('参考技能');
    expect(result[0].content).toContain('A'.repeat(80));
  });

  it('J6c: 单个 skill 正文 > 2000 字不截断（S3 修复）', () => {
    // S3 修复：直接注入模式下不再截断单个 skill
    // 用户挂接 1 个 3000 字 skill，总量 3000 ≤ 4000 走直接注入
    // 原行为会截断到 2000 字静默丢失 1000 字——修复后应完整注入
    const longContent = '详细内容'.repeat(750); // 3000 字
    mockResolveSkillContext.mockReturnValue({
      active: [makeSkill('long1', '长技能', longContent)],
      recommendable: [],
    });

    const conv = makeConv({
      activeSkillIds: ['long1'],
    });

    const result = buildContextMessages(conv, 'proj_test', undefined);

    // 应走直接注入
    expect(result[0].content).toContain('参考技能');
    // 不应包含截断提示
    expect(result[0].content).not.toContain('已截断');
    // 应完整包含 skill 正文（尾部内容应在）
    expect(result[0].content).toContain('详细内容');
  });

  it('J7: 第三方 skill 在直接注入模式下标注 source', () => {
    mockResolveSkillContext.mockReturnValue({
      active: [
        { ...makeSkill('external', 'External', 'E'.repeat(1000)), source: 'third-party' as const },
      ],
      recommendable: [],
    });

    const conv = makeConv({
      activeSkillIds: ['external'],
    });

    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[0].content).toContain('source="third-party"');
  });
});

// ============================================================================
// 设计任务注入（docs/DESIGN-TASK.md §8 + M4）
// - 锚定 running 任务 → buildTaskContext 骨架注入
// - 无锚定任务 + 项目有 paused 任务 → 可续作清单注入（跨会话续作发现层）
// ============================================================================

describe('buildContextMessages — 设计任务注入', () => {
  it('K1: 无锚定任务且无 paused 任务时不注入任务区块', () => {
    const conv = makeConv();
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result[0].content).not.toContain('暂停中的设计任务');
  });

  it('K2: 无锚定任务但项目有 paused 任务 → 注入可续作清单（M4）', () => {
    mockListDesignTasks.mockReturnValue([
      { id: 'task_a', goal: '设计战斗系统' },
      { id: 'task_b', goal: '设计经济系统' },
    ]);

    const conv = makeConv();
    const result = buildContextMessages(conv, 'proj_test', undefined);

    expect(result[0].content).toContain('暂停中的设计任务');
    expect(result[0].content).toContain('task_a');
    expect(result[0].content).toContain('设计战斗系统');
    expect(result[0].content).toContain('task_b');
    expect(result[0].content).toContain('resume_task');
  });

  it('K3: 有锚定 running 任务时优先注入任务骨架，不注入 paused 清单', () => {
    const task = {
      id: 'task_run',
      projectId: 'proj_test',
      goal: '设计战斗系统',
      genre: null,
      status: 'running',
      skeleton: [
        {
          stage: 2,
          title: '搭系统',
          dimensionIds: ['systems'],
          questionIds: ['q1'],
          status: 'in_progress',
        },
        { stage: 5, title: '交叉验证', dimensionIds: [], questionIds: [], status: 'pending' },
      ],
      currentStageIndex: 0,
      targetDocIds: [],
      lastConversationId: 'conv_test',
      createdAt: '2026-09-08 10:00:00',
      updatedAt: '2026-09-08 10:00:00',
    };
    mockGetActiveTask.mockReturnValue(task);
    mockListDesignTasks.mockReturnValue([{ id: 'task_paused', goal: '设计经济系统' }]);

    const conv = makeConv();
    const result = buildContextMessages(conv, 'proj_test', undefined);

    // 骨架注入（buildTaskContext 真实函数）
    expect(result[0].content).toContain('设计战斗系统');
    expect(result[0].content).toContain('搭系统');
    // 有锚定任务时不再注入 paused 清单
    expect(result[0].content).not.toContain('暂停中的设计任务');
  });

  it('K4: conversationId 为空时跳过任务注入（不抛错）', () => {
    const conv = makeConv({ conversationId: null });
    const result = buildContextMessages(conv, 'proj_test', undefined);
    expect(result.length).toBeGreaterThan(0);
    expect(result[0].content).not.toContain('暂停中的设计任务');
  });
});

// ============================================================================
// 技能解析调用契约（回归保护）
//
// 历史 bug（a29d448 引入）：chat-context 用无参 resolveForConversation() 取技能池，
// 无参语义 = 只返回「默认挂接集」，导致对话技能对话框手动挂载的技能从未注入
// system prompt，Agent 回答「可用技能目录为空」。单元测试因 mock 掉了解析层而全绿。
// R1 锁定调用参数（防止再次退化为无参/漏参调用），R2 锁定挂接组消费。
// ============================================================================

describe('buildContextMessages — 技能解析调用契约', () => {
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

  it('R1: 必须把 conversationId + activeSkillIds 传给解析层', () => {
    mockResolveSkillContext.mockReturnValue({
      active: [makeSkill('mounted', '挂接技能', 'M 内容')],
      recommendable: [],
    });

    const conv = makeConv({ activeSkillIds: ['mounted'] });
    buildContextMessages(conv, 'proj_test', undefined);

    expect(mockResolveSkillContext).toHaveBeenCalledWith('conv_test', ['mounted']);
  });

  it('R2: 对话级挂接（非默认挂接）的技能正文必须注入 system prompt', () => {
    mockResolveSkillContext.mockReturnValue({
      active: [makeSkill('conv-only', '对话挂接技能', '对话挂接技能的独有正文')],
      recommendable: [],
    });

    const conv = makeConv({ activeSkillIds: ['conv-only'] });
    const result = buildContextMessages(conv, 'proj_test', undefined);

    expect(result[0].content).toContain('参考技能');
    expect(result[0].content).toContain('对话挂接技能的独有正文');
  });
});

// ============================================================================
// 前缀缓存改造（2026-09-01）：易变尾块 + 前缀稳定性不变量
//
// OpenAI 兼容服务商普遍内置自动前缀缓存，命中条件是请求消息序列前缀逐字节
// 相同。核心不变量：多轮之间输入不变时，system 内容逐字节一致；每轮变化的
// 内容只出现在末尾的易变尾块中。
// ============================================================================

describe('buildContextMessages — 易变尾块与前缀稳定性', () => {
  it('K1: 多轮调用输入不变时 system 内容逐字节一致（前缀缓存命中前提）', () => {
    mockedGetDocumentById.mockReturnValue(makeDoc('doc1'));
    mockedReadDocumentContent.mockReturnValue('doc content');
    const conv = makeConv({ attachedDocIds: ['doc1'] });

    const first = buildContextMessages(conv, 'proj_test', undefined);
    const second = buildContextMessages(conv, 'proj_test', undefined);

    expect(first[0].content).toBe(second[0].content);
  });

  it('K2: 尾块始终是最后一条消息且为 user 角色', () => {
    const conv = makeConv();
    const result = buildContextMessages(conv, 'proj_test', undefined);
    const tail = result[result.length - 1];
    expect(tail.role).toBe('user');
    expect(tail.content).toContain('【本轮参考上下文】');
  });

  it('K3: 无 system 消息时不创建 system，仅追加尾块', () => {
    const messages: LLMMessage[] = [{ role: 'user', content: 'question' }];
    const conv = makeConv({ messages });
    const result = buildContextMessages(conv, null, undefined);
    expect(result.some((m) => m.role === 'system')).toBe(false);
    expect(result[result.length - 1].content).toContain('【本轮参考上下文】');
  });

  it('K4: 权限模式切换只影响尾块，system 保持逐字节一致', () => {
    const convEdit = makeConv({ permissionMode: 'edit' });
    const convAsk = makeConv({ permissionMode: 'ask' });

    const editResult = buildContextMessages(convEdit, 'proj_test', undefined);
    const askResult = buildContextMessages(convAsk, 'proj_test', undefined);

    expect(editResult[0].content).toBe(askResult[0].content);
    expect(editResult[editResult.length - 1].content).toContain('编辑模式');
    expect(askResult[askResult.length - 1].content).toContain('只读模式');
  });
});

describe('设计任务草稿恢复', () => {
  it('恢复当前对话及未绑定草稿的骨架，不串入其他对话草稿', () => {
    mockListDesignTasks.mockReturnValue([
      {
        id: 'draft-current',
        status: 'draft',
        goal: '战斗设计',
        lastConversationId: 'conv_test',
        skeleton: [{ title: '搭系统' }],
      },
      {
        id: 'draft-unbound',
        status: 'draft',
        goal: '未绑定草稿',
        lastConversationId: null,
        skeleton: [],
      },
      {
        id: 'draft-other',
        status: 'draft',
        goal: '其他会话秘密',
        lastConversationId: 'other',
        skeleton: [],
      },
    ]);
    const result = buildContextMessages(makeConv(), 'proj_test', undefined);
    const content = String(result[0].content);
    const draftSection = content
      .split('## 待确认的设计任务草稿')[1]
      ?.split('## 暂停中的设计任务')[0];
    expect(draftSection).toContain('draft-current');
    expect(draftSection).toContain('搭系统');
    expect(draftSection).toContain('draft-unbound');
    expect(draftSection).not.toContain('draft-other');
    expect(draftSection).toContain('Ask 模式不可确认');
  });
});
