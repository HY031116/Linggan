/**
 * check_terminology 工具单元测试
 *
 * 覆盖点：
 * - executionMode 声明为 sequential
 * - 无 projectId：返回错误
 * - doc_id 模式：文档不存在 / 跨项目 / 正常提取
 * - project_id 模式：项目级聚合 / 空项目
 * - 二选一校验（同时传 doc_id 和 project_id 应失败）
 * - 术语提取：加粗词 + 行内代码
 * - 噪声过滤：短词、停用词、纯数字
 * - key_settings 权威术语标记
 * - section 过滤
 * - 报告格式：高频候选、权威术语、分析建议
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { resetTools, executeToolCall, getTool } from '../src/agents/tools.js';
import { registerBuiltinTools } from '../src/agents/builtin-tools.js';
import type { AgentToolCall, AgentContext } from '../src/agents/tools.js';

// ============ Mock ============

const { mockGetDocumentById, mockReadDocumentContent, mockGetProjectDocuments } = vi.hoisted(
  () => ({
    mockGetDocumentById: vi.fn(),
    mockReadDocumentContent: vi.fn(),
    mockGetProjectDocuments: vi.fn(),
  }),
);

vi.mock('../src/main/services/document.js', () => ({
  getDocumentById: mockGetDocumentById,
  readDocumentContent: mockReadDocumentContent,
  getProjectDocuments: mockGetProjectDocuments,
  createDocument: vi.fn(),
  updateDocument: vi.fn(),
}));

const { mockGetProjectKeySettings, mockScanExactConflicts } = vi.hoisted(() => ({
  mockGetProjectKeySettings: vi.fn(),
  mockScanExactConflicts: vi.fn(),
}));

vi.mock('../src/services/key-settings.js', () => ({
  getProjectKeySettings: mockGetProjectKeySettings,
  scanExactConflicts: mockScanExactConflicts,
}));

vi.mock('../src/services/doc-summary.js', () => ({
  buildConstraintsContext: vi.fn(),
}));

vi.mock('../src/services/doc-chunks.js', () => ({
  semanticSearch: vi.fn(),
}));

vi.mock('../src/main/services/project.js', () => ({
  getProjectById: vi.fn(),
  updateProject: vi.fn(),
  getProjectByName: vi.fn(),
}));

vi.mock('../src/agents/skills/skill-registry.js', () => ({
  getSkillContent: vi.fn(),
  getConversationSkillIds: vi.fn(() => []),
  setConversationSkills: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/utils/error.js', () => ({
  toErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

// ============ Helpers ============

const makeDoc = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'doc_1',
  project_id: 'proj_test',
  title: '测试文档',
  word_count: 100,
  updated_at: '2026-07-25',
  ...overrides,
});

const makeToolCall = (args: Record<string, unknown>): AgentToolCall => ({
  id: 'call_terminology',
  name: 'check_terminology',
  arguments: args,
});

const makeContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  permissionMode: 'edit',
  ...overrides,
});

beforeEach(() => {
  resetTools();
  registerBuiltinTools();
  mockGetDocumentById.mockReset();
  mockReadDocumentContent.mockReset();
  mockGetProjectDocuments.mockReset();
  mockGetProjectKeySettings.mockReset();
  mockScanExactConflicts.mockReset();
});

// ============ 测试 ============

describe('check_terminology — executionMode 声明', () => {
  it('声明 executionMode: sequential（保证与同轮写工具串行执行，避免读到旧内容）', () => {
    const tool = getTool('check_terminology');
    expect(tool).toBeDefined();
    expect(tool?.executionMode).toBe('sequential');
  });
});

describe('check_terminology — 错误路径', () => {
  it('无 projectId 返回错误', async () => {
    const ctx = makeContext({ projectId: null });
    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), ctx);
    expect(result.success).toBe(false);
    expect(result.content).toContain('没有选择项目');
  });

  it('文档不存在返回错误', async () => {
    mockGetDocumentById.mockReturnValue(null);
    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_x' }), makeContext());
    expect(result.success).toBe(false);
    expect(result.content).toContain('找不到文档');
  });

  it('跨项目文档返回错误', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc({ project_id: 'proj_other' }));
    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), makeContext());
    expect(result.success).toBe(false);
    expect(result.content).toContain('无权检查其他项目的文档');
  });

  it('同时传 doc_id 和 project_id 应失败（二选一约束）', async () => {
    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1', project_id: 'proj_test' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    // refine 校验失败时 error 来自 Zod
    expect(result.error).toBeDefined();
  });
});

describe('check_terminology — doc_id 模式术语提取', () => {
  it('提取加粗词和行内代码作为候选术语', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue(
      '本系统使用 **血量** 作为核心数值。\n' +
        '伤害值通过 `damage_formula` 计算。\n' +
        '**攻击力** 影响战斗平衡。',
    );
    mockGetProjectKeySettings.mockReturnValue([]);

    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), makeContext());

    expect(result.success).toBe(true);
    expect(result.content).toContain('血量');
    expect(result.content).toContain('damage_formula');
    expect(result.content).toContain('攻击力');
  });

  it('噪声过滤：单字符、纯数字、停用词被过滤', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue(
      '**a** 是单字符应被过滤\n' +
        '**123** 是纯数字应被过滤\n' +
        '**说明** 是停用词应被过滤\n' +
        '**血量** 是合法术语应保留',
    );
    mockGetProjectKeySettings.mockReturnValue([]);

    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), makeContext());

    expect(result.success).toBe(true);
    expect(result.content).toContain('血量');
    expect(result.content).not.toContain('**a**');
    expect(result.content).not.toContain('123');
    // "说明" 出现在分析建议文本中，但不应作为候选术语条目出现
    // 这里检查候选术语条目格式（- **xxx**），"说明"不应作为条目
    const termEntries = result.content.match(/^- \*\*(.+?)\*\*/gm) || [];
    const termNames = termEntries.map((e) => e.match(/\*\*(.+?)\*\*/)?.[1]);
    expect(termNames).not.toContain('说明');
  });

  it('高频候选术语按出现次数降序排列', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue(
      '**血量** 出现一次\n' +
        '**攻击力** 出现一次\n' +
        '**攻击力** 再出现一次\n' +
        '**攻击力** 第三次出现\n' +
        '**防御力** 出现一次',
    );
    mockGetProjectKeySettings.mockReturnValue([]);

    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), makeContext());

    expect(result.success).toBe(true);
    // 攻击力（3 次）应排在血量（1 次）之前
    const attackIdx = result.content.indexOf('**攻击力**');
    const hpIdx = result.content.indexOf('**血量**');
    expect(attackIdx).toBeGreaterThan(-1);
    expect(hpIdx).toBeGreaterThan(-1);
    expect(attackIdx).toBeLessThan(hpIdx);
  });
});

describe('check_terminology — key_settings 权威术语标记', () => {
  it('key_settings 已审核 concept 在文档中出现时标记为权威', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue('**血量** 是核心数值，**生命值** 是同义词');
    mockGetProjectKeySettings.mockReturnValue([
      {
        id: 'ks_1',
        project_id: 'proj_test',
        concept: '血量',
        value: '100',
        value_type: 'number',
        verified_by_user: 1,
      },
    ]);

    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), makeContext());

    expect(result.success).toBe(true);
    expect(result.content).toContain('权威术语');
    // 血量应标记为权威
    const hpLine = result.content.split('\n').find((l) => l.includes('**血量**'));
    expect(hpLine).toBeDefined();
    expect(hpLine).toContain('[权威]');
  });

  it('无 key_settings 时不输出权威术语区块', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue('**血量** 是核心数值');
    mockGetProjectKeySettings.mockReturnValue([]);

    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), makeContext());

    expect(result.success).toBe(true);
    expect(result.content).not.toContain('### 权威术语');
  });
});

describe('check_terminology — project_id 模式项目级聚合', () => {
  it('聚合项目内所有文档的术语', async () => {
    mockGetProjectDocuments.mockReturnValue([
      makeDoc({ id: 'doc_1', title: '战斗文档' }),
      makeDoc({ id: 'doc_2', title: '经济文档' }),
    ]);
    mockReadDocumentContent.mockImplementation((docId: string) => {
      if (docId === 'doc_1') return '战斗文档使用 **血量** 和 **攻击力**';
      if (docId === 'doc_2') return '经济文档使用 **金币** 和 **攻击力**';
      return '';
    });
    mockGetProjectKeySettings.mockReturnValue([]);

    const result = await executeToolCall(makeToolCall({ project_id: 'proj_test' }), makeContext());

    expect(result.success).toBe(true);
    expect(result.content).toContain('战斗文档');
    expect(result.content).toContain('经济文档');
    // 攻击力在两个文档都出现，应标注多处来源
    const attackSection = result.content.split('\n').filter((l) => l.includes('**攻击力**'));
    expect(attackSection.length).toBeGreaterThan(0);
    // 攻击力出现 2 次（两个文档各一次）
    expect(result.content).toMatch(/攻击力.*2 次/);
  });

  it('项目无文档时返回提示', async () => {
    mockGetProjectDocuments.mockReturnValue([]);
    mockGetProjectKeySettings.mockReturnValue([]);

    const result = await executeToolCall(makeToolCall({ project_id: 'proj_test' }), makeContext());

    expect(result.success).toBe(true);
    expect(result.content).toContain('没有文档');
  });
});

describe('check_terminology — section 过滤', () => {
  it('section 过滤后只提取匹配章节的术语', async () => {
    const fullContent =
      '# 战斗系统\n' +
      '战斗使用 **血量** 和 **攻击力**\n\n' +
      '## 经济系统\n' +
      '经济使用 **金币** 和 **钻石**';
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue(fullContent);
    mockGetProjectKeySettings.mockReturnValue([]);

    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1', section: '经济系统' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('金币');
    expect(result.content).toContain('钻石');
    // 战斗系统的术语不应出现
    expect(result.content).not.toContain('**血量**');
  });
});

describe('check_terminology — 报告格式', () => {
  it('报告包含扫描范围、候选术语总数、分析建议', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue('**血量**\n**攻击力**');
    mockGetProjectKeySettings.mockReturnValue([]);

    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), makeContext());

    expect(result.success).toBe(true);
    expect(result.content).toContain('扫描范围');
    expect(result.content).toContain('候选术语总数');
    expect(result.content).toContain('分析建议');
    expect(result.content).toContain('同义术语对');
    expect(result.content).toContain('权威术语覆盖');
    expect(result.content).toContain('命名风格');
  });

  it('每个术语条目包含出现位置（文档标题 + 行号 + 上下文）', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc({ title: '战斗系统文档' }));
    mockReadDocumentContent.mockReturnValue('第一行\n**血量** 在第二行');
    mockGetProjectKeySettings.mockReturnValue([]);

    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), makeContext());

    expect(result.success).toBe(true);
    expect(result.content).toContain('战斗系统文档#L2');
  });
});
