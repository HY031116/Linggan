/**
 * analyze_coverage 工具单元测试
 *
 * 覆盖点：
 * - 项目级路径（project_id）：聚合多文档 + 来源标注
 * - exclude_doc_ids 过滤：排除部分文档后只分析剩余
 * - 全部排除：返回错误
 * - 跨项目拒绝：project_id !== contextProjectId
 * - 无 contextProjectId：返回错误
 * - 单文档路径（向后兼容）：doc_id
 * - 二选一校验：doc_id/project_id 都没传，paramSchema refine 拦截
 * - executionMode 默认 parallel（READ_ONLY_TOOLS）
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  registerTool,
  resetTools,
  executeToolCall,
  getTool,
} from '../src/agents/tools.js';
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

const { mockLoadFramework, mockParseMultiDocCoverage, mockParseDesignCoverage } = vi.hoisted(
  () => ({
    mockLoadFramework: vi.fn(),
    mockParseMultiDocCoverage: vi.fn(),
    mockParseDesignCoverage: vi.fn(),
  }),
);

vi.mock('../src/services/design-coverage.js', () => ({
  loadFramework: mockLoadFramework,
  detectGenre: vi.fn(() => undefined),
  parseMultiDocCoverage: mockParseMultiDocCoverage,
  parseDesignCoverage: mockParseDesignCoverage,
}));

vi.mock('../src/services/key-settings.js', () => ({
  scanExactConflicts: vi.fn(() => []),
}));

vi.mock('../src/services/doc-summary.js', () => ({
  buildConstraintsContext: vi.fn(() => ''),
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

const fakeFramework = { dimensions: [], genre_keywords: {} };

const makeDoc = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'doc_1',
  project_id: 'proj_test',
  title: '测试文档',
  word_count: 100,
  updated_at: '2026-07-23',
  ...overrides,
});

const makeToolCall = (args: Record<string, unknown>): AgentToolCall => ({
  id: 'call_ac',
  name: 'analyze_coverage',
  arguments: args,
});

const makeContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  permissionMode: 'edit',
  ...overrides,
});

const makeReport = (overrides: Partial<Record<string, unknown>> = {}) => ({
  overall_coverage: 50,
  must_answer_completion: { answered: 1, total: 2 },
  dimensions: [
    {
      id: 'core_gameplay',
      name: '核心玩法',
      status: 'partial',
      coverage: 50,
      questions: [
        {
          id: 'core_loop',
          question: '核心循环是什么？',
          must_answer: true,
          status: 'answered',
          adequacy: 'sufficient',
          content_preview: '玩家探索地牢...',
        },
        {
          id: 'win_loss',
          question: '胜利和失败条件？',
          must_answer: true,
          status: 'unanswered',
          adequacy: 'missing',
        },
      ],
      sections_by_doc: [
        { docId: 'doc_main', docTitle: '主GDD', sections: ['核心玩法'] },
      ],
    },
  ],
  uncategorized_sections: [],
  source_docs: [{ id: 'doc_main', title: '主GDD' }],
  ...overrides,
});

/**
 * 单文档路径 mock report（T2 修复）。
 * 生产契约：parseDesignCoverage 不返回 sections_by_doc / source_docs
 * （见 design-coverage.ts:482/521 三元判断，仅 parseMultiDocCoverage 输出）。
 * 用此 helper 保持 mock 与真实契约一致，避免未来单文档路径误返回时测试不报警。
 */
const makeSingleDocReport = (overrides: Partial<Record<string, unknown>> = {}) => ({
  overall_coverage: 50,
  must_answer_completion: { answered: 1, total: 2 },
  dimensions: [
    {
      id: 'core_gameplay',
      name: '核心玩法',
      status: 'partial',
      coverage: 50,
      questions: [
        {
          id: 'core_loop',
          question: '核心循环是什么？',
          must_answer: true,
          status: 'answered',
          adequacy: 'sufficient',
          content_preview: '玩家探索地牢...',
        },
        {
          id: 'win_loss',
          question: '胜利和失败条件？',
          must_answer: true,
          status: 'unanswered',
          adequacy: 'missing',
        },
      ],
      // 无 sections_by_doc（单文档契约）
    },
  ],
  uncategorized_sections: [],
  // 无 source_docs（单文档契约）
  ...overrides,
});

beforeEach(() => {
  resetTools();
  registerBuiltinTools();
  mockGetDocumentById.mockReset();
  mockReadDocumentContent.mockReset();
  mockGetProjectDocuments.mockReset();
  mockLoadFramework.mockReset();
  mockParseMultiDocCoverage.mockReset();
  mockParseDesignCoverage.mockReset();
  mockLoadFramework.mockReturnValue(fakeFramework);
});

// ============ 测试 ============

describe('analyze_coverage — 工具注册', () => {
  it('已注册且可被获取', () => {
    const tool = getTool('analyze_coverage');
    expect(tool).toBeDefined();
  });

  it('executionMode 默认 parallel（READ_ONLY_TOOLS，可与同轮其他读工具并行）', () => {
    const tool = getTool('analyze_coverage');
    expect(tool?.executionMode ?? 'parallel').toBe('parallel');
  });

  it('参数 schema 含 exclude_doc_ids（仅 project_id 模式生效）', () => {
    const tool = getTool('analyze_coverage');
    const params = tool?.definition.parameters || [];
    const names = params.map((p) => p.name);
    expect(names).toContain('doc_id');
    expect(names).toContain('project_id');
    expect(names).toContain('exclude_doc_ids');
    expect(names).toContain('genre');
    expect(names).toContain('project_description');
  });
});

describe('analyze_coverage — 参数校验', () => {
  it('doc_id 和 project_id 都没传时 paramSchema refine 拦截', async () => {
    const result = await executeToolCall(makeToolCall({}), makeContext());
    expect(result.success).toBe(false);
    expect(result.content).toContain('doc_id 和 project_id 至少传一个');
  });
});

describe('analyze_coverage — 错误路径', () => {
  it('无 contextProjectId 返回错误', async () => {
    const ctx = makeContext({ projectId: null });
    const result = await executeToolCall(
      makeToolCall({ project_id: 'proj_test' }),
      ctx,
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('没有选择项目');
  });

  it('project_id 与 contextProjectId 不一致：拒绝跨项目分析', async () => {
    const result = await executeToolCall(
      makeToolCall({ project_id: 'proj_other' }),
      makeContext({ projectId: 'proj_test' }),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('无权分析其他项目');
  });

  it('项目级模式：项目下无文档返回错误', async () => {
    mockGetProjectDocuments.mockReturnValue([]);
    const result = await executeToolCall(
      makeToolCall({ project_id: 'proj_test' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('没有可分析的文档');
  });

  it('项目级模式：文档全部被排除返回错误', async () => {
    mockGetProjectDocuments.mockReturnValue([
      makeDoc({ id: 'doc_a', title: 'A' }),
      makeDoc({ id: 'doc_b', title: 'B' }),
    ]);
    const result = await executeToolCall(
      makeToolCall({ project_id: 'proj_test', exclude_doc_ids: ['doc_a', 'doc_b'] }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('没有可分析的文档');
    expect(result.content).toContain('全部被排除');
    // 排除全部时不应调用 parseMultiDocCoverage
    expect(mockParseMultiDocCoverage).not.toHaveBeenCalled();
  });

  it('单文档模式：文档不存在返回错误', async () => {
    mockGetDocumentById.mockReturnValue(null);
    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_x' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('找不到文档');
  });

  it('单文档模式：跨项目文档返回错误', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc({ project_id: 'proj_other' }));
    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('无权分析其他项目的文档');
  });
});

describe('analyze_coverage — 项目级路径（project_id）', () => {
  it('聚合项目所有文档并调用 parseMultiDocCoverage', async () => {
    mockGetProjectDocuments.mockReturnValue([
      makeDoc({ id: 'doc_main', title: '主GDD' }),
      makeDoc({ id: 'doc_sys', title: '系统设计' }),
    ]);
    mockReadDocumentContent.mockReturnValue('文档内容');
    mockParseMultiDocCoverage.mockReturnValue(makeReport());

    const result = await executeToolCall(
      makeToolCall({ project_id: 'proj_test' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    // 验证 getProjectDocuments 被调用
    expect(mockGetProjectDocuments).toHaveBeenCalledWith('proj_test');
    // 验证 parseMultiDocCoverage 收到 2 篇文档
    expect(mockParseMultiDocCoverage).toHaveBeenCalledTimes(1);
    const [docsArg] = mockParseMultiDocCoverage.mock.calls[0];
    expect(docsArg).toHaveLength(2);
    expect(docsArg[0]).toMatchObject({ id: 'doc_main', title: '主GDD', content: '文档内容' });
    expect(docsArg[1]).toMatchObject({ id: 'doc_sys', title: '系统设计' });
  });

  it('输出含项目级标题、来源文档标注、未答必答问题建议', async () => {
    mockGetProjectDocuments.mockReturnValue([
      makeDoc({ id: 'doc_main', title: '主GDD' }),
    ]);
    mockReadDocumentContent.mockReturnValue('内容');
    mockParseMultiDocCoverage.mockReturnValue(makeReport());

    const result = await executeToolCall(
      makeToolCall({ project_id: 'proj_test' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('项目级');
    expect(result.content).toContain('1 篇文档');
    // 来源文档标注
    expect(result.content).toContain('来源文档');
    expect(result.content).toContain('主GDD');
    // 未答必答问题建议
    expect(result.content).toContain('建议下一步');
    expect(result.content).toContain('胜利和失败条件');
  });

  it('所有维度 100% 覆盖时建议调用 check_consistency', async () => {
    mockGetProjectDocuments.mockReturnValue([makeDoc({ id: 'doc_main' })]);
    mockReadDocumentContent.mockReturnValue('内容');
    mockParseMultiDocCoverage.mockReturnValue(
      makeReport({
        overall_coverage: 100,
        must_answer_completion: { answered: 2, total: 2 },
        dimensions: [
          {
            id: 'core_gameplay',
            name: '核心玩法',
            status: 'complete',
            coverage: 100,
            questions: [
              {
                id: 'core_loop',
                question: '核心循环？',
                must_answer: true,
                status: 'answered',
                adequacy: 'sufficient',
              },
            ],
            sections_by_doc: [],
          },
        ],
        source_docs: [{ id: 'doc_main', title: '主GDD' }],
      }),
    );

    const result = await executeToolCall(
      makeToolCall({ project_id: 'proj_test' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('check_consistency');
  });
});

describe('analyze_coverage — exclude_doc_ids 过滤', () => {
  it('排除部分文档后只分析剩余文档', async () => {
    mockGetProjectDocuments.mockReturnValue([
      makeDoc({ id: 'doc_main', title: '主GDD' }),
      makeDoc({ id: 'doc_draft', title: '废弃草稿' }),
      makeDoc({ id: 'doc_sys', title: '系统设计' }),
    ]);
    mockReadDocumentContent.mockImplementation((id: string) => `内容-${id}`);
    mockParseMultiDocCoverage.mockReturnValue(makeReport());

    await executeToolCall(
      makeToolCall({
        project_id: 'proj_test',
        exclude_doc_ids: ['doc_draft'],
      }),
      makeContext(),
    );

    // 验证 parseMultiDocCoverage 只收到 2 篇（排除 doc_draft）
    expect(mockParseMultiDocCoverage).toHaveBeenCalledTimes(1);
    const [docsArg] = mockParseMultiDocCoverage.mock.calls[0];
    expect(docsArg).toHaveLength(2);
    const docIds = docsArg.map((d: { id: string }) => d.id);
    expect(docIds).toEqual(['doc_main', 'doc_sys']);
    expect(docIds).not.toContain('doc_draft');
  });

  it('exclude_doc_ids 为空数组时不过滤（分析全部文档）', async () => {
    mockGetProjectDocuments.mockReturnValue([
      makeDoc({ id: 'doc_a' }),
      makeDoc({ id: 'doc_b' }),
    ]);
    mockReadDocumentContent.mockReturnValue('内容');
    mockParseMultiDocCoverage.mockReturnValue(makeReport());

    await executeToolCall(
      makeToolCall({ project_id: 'proj_test', exclude_doc_ids: [] }),
      makeContext(),
    );

    const [docsArg] = mockParseMultiDocCoverage.mock.calls[0];
    expect(docsArg).toHaveLength(2);
  });

  it('exclude_doc_ids 仅在 project_id 模式生效（单文档模式忽略）', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc({ id: 'doc_1' }));
    mockReadDocumentContent.mockReturnValue('内容');
    // T2 修复：单文档生产契约 parseDesignCoverage 不返回 sections_by_doc/source_docs
    // mock 用 singleDocReport 保持契约一致，避免未来单文档路径误返回时测试不报警
    mockParseDesignCoverage.mockReturnValue(makeSingleDocReport());

    // 单文档模式传 exclude_doc_ids 不应报错，也不应调用 getProjectDocuments
    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1', exclude_doc_ids: ['doc_1'] }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(mockGetProjectDocuments).not.toHaveBeenCalled();
    expect(mockParseDesignCoverage).toHaveBeenCalledTimes(1);
    // 单文档报告不应含"来源文档"标注（sections_by_doc 缺失）
    expect(result.content).not.toContain('来源文档');
  });
});

describe('analyze_coverage — 单文档路径（向后兼容）', () => {
  it('analyze_coverage(doc_id) 调用 parseDesignCoverage', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc({ id: 'doc_1', title: 'GDD' }));
    mockReadDocumentContent.mockReturnValue('文档内容');
    // T2 修复：单文档生产契约 parseDesignCoverage 不返回 sections_by_doc/source_docs
    mockParseDesignCoverage.mockReturnValue(makeSingleDocReport());

    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(mockParseDesignCoverage).toHaveBeenCalledTimes(1);
    // 验证 parseDesignCoverage 收到文档内容
    const [contentArg] = mockParseDesignCoverage.mock.calls[0];
    expect(contentArg).toBe('文档内容');
    // 单文档报告标题不含"项目级"
    expect(result.content).toContain('GDD');
    expect(result.content).not.toContain('项目级');
    // 单文档报告不应含"来源文档"标注（与多文档路径区分）
    expect(result.content).not.toContain('来源文档');
  });
});
