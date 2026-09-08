/**
 * 写后验证钩子测试（docs/DESIGN-TASK.md M1）
 *
 * 覆盖点：
 * - 单元：runPostWriteValidation 的冲突格式/截断、覆盖度缺口格式、非 GDD 文档抑制、
 *   各段异常互不阻塞、总长截断
 * - 集成：create_document / edit_document / update_document 落盘后 warnings 回喂进
 *   tool result content（Agent 必读通道）；纯重命名跳过校验
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { resetTools, executeToolCall } from '../src/agents/tools.js';
import { registerBuiltinTools } from '../src/agents/builtin-tools.js';
import { runPostWriteValidation } from '../src/agents/builtin-tools/write-validation.js';
import type { AgentToolCall, AgentContext } from '../src/agents/tools.js';
import type { CoverageReport } from '../src/services/design-coverage.js';

// ============ Mock ============

const { mockScanExactConflicts, mockLoadFramework, mockDetectGenre, mockParseDesignCoverage } =
  vi.hoisted(() => ({
    mockScanExactConflicts: vi.fn(),
    mockLoadFramework: vi.fn(),
    mockDetectGenre: vi.fn(),
    mockParseDesignCoverage: vi.fn(),
  }));

const { mockGetDocumentById, mockReadDocumentContent, mockCreateDocument, mockUpdateDocument } =
  vi.hoisted(() => ({
    mockGetDocumentById: vi.fn(),
    mockReadDocumentContent: vi.fn(),
    mockCreateDocument: vi.fn(),
    mockUpdateDocument: vi.fn(),
  }));

vi.mock('../src/services/key-settings.js', () => ({
  scanExactConflicts: mockScanExactConflicts,
}));

vi.mock('../src/services/design-coverage.js', () => ({
  loadFramework: mockLoadFramework,
  detectGenre: mockDetectGenre,
  parseDesignCoverage: mockParseDesignCoverage,
  parseMultiDocCoverage: vi.fn(),
}));

vi.mock('../src/main/services/document.js', () => ({
  getDocumentById: mockGetDocumentById,
  readDocumentContent: mockReadDocumentContent,
  createDocument: mockCreateDocument,
  updateDocument: mockUpdateDocument,
  getProjectDocuments: vi.fn(() => []),
}));

vi.mock('../src/main/services/project.js', () => ({
  getProjectById: vi.fn(),
  updateProject: vi.fn(),
  getProjectByName: vi.fn(),
}));

vi.mock('../src/services/doc-summary.js', () => ({
  buildConstraintsContext: vi.fn(() => ''),
}));

vi.mock('../src/services/doc-chunks.js', () => ({
  semanticSearch: vi.fn(),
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

/** 构造覆盖度报告（默认全维度 complete、必答全答） */
const makeReport = (
  overrides: {
    dimensions?: Array<{
      id: string;
      name: string;
      status: 'complete' | 'partial' | 'empty';
      questions?: Array<{ question: string; mustAnswer: boolean; status?: string }>;
    }>;
    answered?: number;
    total?: number;
  } = {},
): CoverageReport => {
  const rawDims = overrides.dimensions ?? [
    { id: 'core_gameplay', name: '核心玩法', status: 'complete' as const },
    { id: 'systems', name: '系统设计', status: 'complete' as const },
  ];
  const dimensions = rawDims.map((d) => ({
    ...d,
    coverage: d.status === 'complete' ? 100 : 0,
    questions: (d.questions ?? []).map((q) => ({
      id: 'q',
      question: q.question,
      must_answer: q.mustAnswer,
      status: q.status ?? 'answered',
      adequacy: 'sufficient',
    })),
    sections_by_doc: undefined,
  }));
  return {
    dimensions,
    uncategorized_sections: [],
    overall_coverage: 100,
    must_answer_completion: { answered: overrides.answered ?? 1, total: overrides.total ?? 1 },
    genre: undefined,
    source_docs: undefined,
  } as CoverageReport;
};

const makeConflict = (key: string, expected: string, found: string) => ({
  concept: `concept_${key}`,
  key,
  expected_value: expected,
  found_in_new_content: found,
  context_snippet: '',
  source_doc_id: 'doc_src',
});

beforeEach(() => {
  resetTools();
  registerBuiltinTools();
  mockScanExactConflicts.mockReset().mockReturnValue([]);
  mockLoadFramework.mockReset().mockReturnValue({ dimensions: [], genre_keywords: {} });
  mockDetectGenre.mockReset().mockReturnValue(undefined);
  mockParseDesignCoverage.mockReset().mockReturnValue(makeReport());
  mockGetDocumentById.mockReset();
  mockReadDocumentContent.mockReset();
  mockCreateDocument.mockReset();
  mockUpdateDocument.mockReset().mockReturnValue('ver_1');
});

// ============ 单元测试：runPostWriteValidation ============

describe('runPostWriteValidation — 干净路径', () => {
  it('无冲突且覆盖度完整时返回空 warnings', () => {
    const r = runPostWriteValidation('proj_1', 'doc_1', '# 内容');
    expect(r.warnings).toBe('');
    expect(r.conflictCount).toBe(0);
    expect(r.missingMustCount).toBe(0);
  });
});

describe('runPostWriteValidation — 硬冲突段', () => {
  it('冲突检出：紧凑格式含 key/应为/文中出现', () => {
    mockScanExactConflicts.mockReturnValue([makeConflict('基础血量', '100', '120')]);
    const r = runPostWriteValidation('proj_1', 'doc_1', '血量 120');
    expect(r.conflictCount).toBe(1);
    expect(r.warnings).toContain('[写后校验]');
    expect(r.warnings).toContain('1 处与项目已审核关键设定不一致');
    expect(r.warnings).toContain('「基础血量」应为 100，文中出现 120');
  });

  it('scanExactConflicts 排除当前文档（防自引用）', () => {
    runPostWriteValidation('proj_1', 'doc_1', '内容');
    expect(mockScanExactConflicts).toHaveBeenCalledWith('proj_1', '内容', ['doc_1']);
  });

  it('超过 3 条冲突只列 3 条并显示总数', () => {
    mockScanExactConflicts.mockReturnValue([
      makeConflict('k1', '1', '2'),
      makeConflict('k2', '1', '2'),
      makeConflict('k3', '1', '2'),
      makeConflict('k4', '1', '2'),
      makeConflict('k5', '1', '2'),
    ]);
    const r = runPostWriteValidation('proj_1', 'doc_1', '内容');
    expect(r.conflictCount).toBe(5);
    expect(r.warnings).toContain('…等共 5 处');
    expect(r.warnings).not.toContain('「k4」');
  });
});

describe('runPostWriteValidation — 覆盖度段', () => {
  it('有缺口时输出必答完成率 + 未覆盖维度 + 未答必答', () => {
    mockParseDesignCoverage.mockReturnValue(
      makeReport({
        dimensions: [
          {
            id: 'core_gameplay',
            name: '核心玩法',
            status: 'complete',
            questions: [{ question: '独特卖点是什么？', mustAnswer: true, status: 'unanswered' }],
          },
          { id: 'systems', name: '系统设计', status: 'complete' },
          { id: 'economy_numbers', name: '数值系统', status: 'empty' },
        ],
        answered: 2,
        total: 4,
      }),
    );
    const r = runPostWriteValidation('proj_1', 'doc_1', '# 核心玩法\n…');
    expect(r.missingMustCount).toBe(2);
    expect(r.warnings).toContain('必答问题 2/4 已答');
    expect(r.warnings).toContain('未覆盖维度：数值系统');
    expect(r.warnings).toContain('未答必答：核心玩法：独特卖点是什么？');
  });

  it('全维度 empty（非 GDD 文档）时跳过覆盖度段', () => {
    mockParseDesignCoverage.mockReturnValue(
      makeReport({
        dimensions: [
          { id: 'core_gameplay', name: '核心玩法', status: 'empty' },
          { id: 'systems', name: '系统设计', status: 'empty' },
        ],
        answered: 0,
        total: 4,
      }),
    );
    const r = runPostWriteValidation('proj_1', 'doc_1', '随手笔记');
    expect(r.warnings).toBe('');
  });

  it('品类检测命中时透传给 parseDesignCoverage', () => {
    mockDetectGenre.mockReturnValue('roguelike');
    runPostWriteValidation('proj_1', 'doc_1', '肉鸽-like 内容');
    expect(mockParseDesignCoverage).toHaveBeenCalledWith(
      '肉鸽-like 内容',
      { dimensions: [], genre_keywords: {} },
      { genre: 'roguelike' },
    );
  });
});

describe('runPostWriteValidation — 容错', () => {
  it('scanExactConflicts 抛错不阻塞覆盖度段', () => {
    mockScanExactConflicts.mockImplementation(() => {
      throw new Error('db down');
    });
    mockParseDesignCoverage.mockReturnValue(
      makeReport({
        dimensions: [{ id: 'core_gameplay', name: '核心玩法', status: 'complete' }],
        answered: 0,
        total: 2,
      }),
    );
    const r = runPostWriteValidation('proj_1', 'doc_1', '# 核心玩法\n…');
    expect(r.warnings).toContain('必答问题 0/2 已答');
  });

  it('parseDesignCoverage 抛错不阻塞冲突段', () => {
    mockScanExactConflicts.mockReturnValue([makeConflict('血量', '100', '120')]);
    mockParseDesignCoverage.mockImplementation(() => {
      throw new Error('yaml broken');
    });
    const r = runPostWriteValidation('proj_1', 'doc_1', '内容');
    expect(r.warnings).toContain('「血量」应为 100');
  });

  it('输出超长时截断到上限并附提示', () => {
    mockScanExactConflicts.mockReturnValue([
      makeConflict('k'.repeat(300), 'v'.repeat(300), 'f'.repeat(300)),
    ]);
    const r = runPostWriteValidation('proj_1', 'doc_1', 'x'.repeat(50));
    expect(r.warnings.length).toBeLessThan(800);
    expect(r.warnings).toContain('截断');
  });
});

// ============ 集成测试：写工具回喂 ============

const makeToolCall = (name: string, args: Record<string, unknown>): AgentToolCall => ({
  id: `call_${name}`,
  name,
  arguments: args,
});

const makeContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  permissionMode: 'edit',
  ...overrides,
});

describe('create_document — 写后验证回喂', () => {
  it('有警告时 warnings 追加进 content 且暴露 warnings 字段', async () => {
    mockCreateDocument.mockReturnValue({
      id: 'doc_new',
      title: '战斗系统',
      word_count: 100,
      file_path: 'x.md',
    });
    mockScanExactConflicts.mockReturnValue([makeConflict('基础血量', '100', '120')]);

    const result = await executeToolCall(
      makeToolCall('create_document', { title: '战斗系统', content: '# 战斗系统\n血量 120' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.warnings).toContain('「基础血量」应为 100');
    expect(result.content).toContain('[写后校验]');
    // 验证收到的是写入内容
    expect(mockScanExactConflicts).toHaveBeenCalledWith('proj_test', '# 战斗系统\n血量 120', [
      'doc_new',
    ]);
  });

  it('干净时 content 无写后校验段且无 warnings 字段', async () => {
    mockCreateDocument.mockReturnValue({
      id: 'doc_new',
      title: '笔记',
      word_count: 10,
      file_path: 'x.md',
    });

    const result = await executeToolCall(
      makeToolCall('create_document', { title: '笔记', content: '普通笔记' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).not.toContain('[写后校验]');
    expect(result.warnings).toBeUndefined();
  });
});

describe('edit_document — 写后验证回喂', () => {
  it('替换成功后对修改后的全文跑校验', async () => {
    mockGetDocumentById.mockReturnValue({
      id: 'doc_1',
      project_id: 'proj_test',
      title: '战斗系统',
      word_count: 10,
    });
    mockReadDocumentContent.mockReturnValue('# 战斗系统\n基础血量：100');
    mockScanExactConflicts.mockReturnValue([makeConflict('基础血量', '100', '150')]);

    const result = await executeToolCall(
      makeToolCall('edit_document', {
        doc_id: 'doc_1',
        old_text: '基础血量：100',
        new_text: '基础血量：150',
      }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.warnings).toContain('「基础血量」应为 100，文中出现 150');
    // 校验收到的是替换后的全文
    expect(mockScanExactConflicts).toHaveBeenCalledWith('proj_test', '# 战斗系统\n基础血量：150', [
      'doc_1',
    ]);
  });
});

describe('update_document — 写后验证回喂', () => {
  it('内容变更时跑校验', async () => {
    mockGetDocumentById.mockReturnValue({
      id: 'doc_1',
      project_id: 'proj_test',
      title: '战斗系统',
      word_count: 10,
    });
    mockScanExactConflicts.mockReturnValue([makeConflict('基础血量', '100', '120')]);

    const result = await executeToolCall(
      makeToolCall('update_document', {
        doc_id: 'doc_1',
        title: '战斗系统',
        content: '# 战斗系统\n血量 120',
      }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.warnings).toContain('「基础血量」应为 100');
  });

  it('纯重命名跳过校验（避免噪音）', async () => {
    mockGetDocumentById.mockReturnValue({
      id: 'doc_1',
      project_id: 'proj_test',
      title: '战斗系统',
      word_count: 10,
    });

    const result = await executeToolCall(
      makeToolCall('update_document', { doc_id: 'doc_1', title: '战斗系统 v2' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.warnings).toBeUndefined();
    expect(mockScanExactConflicts).not.toHaveBeenCalled();
    expect(mockParseDesignCoverage).not.toHaveBeenCalled();
  });
});
