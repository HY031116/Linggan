/**
 * 文档导航目录测试（docs/DESIGN-TASK.md M2 拉取式上下文发现层）
 *
 * 覆盖点：
 * - 单元：buildDocNavigationContext 的行格式/摘要处理/排序/条数与长度截断/空项目
 * - 集成：buildContextMessages 把导航目录注入稳定 system；注入异常降级不阻塞
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { ConversationState } from '../src/main/ipc/conversation-state.js';

const { mockGetProjectDocuments, mockQuery } = vi.hoisted(() => ({
  mockGetProjectDocuments: vi.fn(),
  mockQuery: vi.fn(),
}));

vi.mock('../src/main/services/document.js', () => ({
  getDocumentById: vi.fn(),
  readDocumentContent: vi.fn(),
  getProjectDocuments: mockGetProjectDocuments,
}));

// db.query 供 doc-summary/key-settings/memory 共用：仅 doc_summaries 查询返回摘要行，其余返回空
vi.mock('../src/main/db.js', () => ({
  query: mockQuery,
  queryOne: vi.fn(),
  run: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const mockGetConfig = vi.fn();
vi.mock('../src/config/index.js', () => ({
  getConfig: () => mockGetConfig(),
}));

vi.mock('../src/agents/skills/skill-registry.js', () => ({
  resolveConversationSkillContext: vi.fn(() => ({ active: [], recommendable: [] })),
  registerConvStateUpdater: vi.fn(),
  getDefaultAttachedSkillIds: vi.fn(() => []),
}));

vi.mock('../src/agents/team/experts.js', () => ({
  formatExpertRoster: vi.fn(() => ''),
}));

import { buildDocNavigationContext } from '../src/services/doc-summary.js';
import { buildContextMessages } from '../src/main/ipc/chat-context.js';

// ============ Helpers ============

const makeDoc = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  project_id: 'proj_test',
  title: `文档${id}`,
  template_id: '',
  file_path: `/p/${id}.md`,
  created_at: '2026-01-01',
  updated_at: '2026-01-01',
  word_count: 100,
  ...overrides,
});

/** doc_summaries 表行（key_settings 为 JSON 字符串） */
const makeSummaryRow = (docId: string, summary: string) => ({
  doc_id: docId,
  project_id: 'proj_test',
  summary,
  key_settings: '[]',
  extracted_from_version: 'ver_1',
  updated_at: '2026-01-01',
});

const setupSummaries = (rows: ReturnType<typeof makeSummaryRow>[]): void => {
  mockQuery.mockImplementation((sql: string) =>
    typeof sql === 'string' && sql.includes('doc_summaries') ? rows : [],
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetProjectDocuments.mockReturnValue([]);
  setupSummaries([]);
  mockGetConfig.mockReturnValue({
    llm: { context_window: 100000, context_reserve_ratio: 0.25 },
  });
});

// ============ 单元测试 ============

describe('buildDocNavigationContext — 基础', () => {
  it('项目无文档时返回空串', () => {
    expect(buildDocNavigationContext('proj_test')).toBe('');
  });

  it('每行含 doc_id/标题/字数/日期/摘要，且带使用指引', () => {
    mockGetProjectDocuments.mockReturnValue([makeDoc('doc_a', { word_count: 3200 })]);
    setupSummaries([makeSummaryRow('doc_a', '回合制战斗，三职业体系')]);

    const r = buildDocNavigationContext('proj_test');
    expect(r).toContain('## 项目文档目录（发现层）');
    expect(r).toContain('get_document');
    expect(r).toContain('- doc_a | 文档doc_a | 3200字 | 2026-01-01 | 回合制战斗，三职业体系');
  });

  it('无摘要文档显示（无摘要）占位', () => {
    mockGetProjectDocuments.mockReturnValue([makeDoc('doc_a')]);
    const r = buildDocNavigationContext('proj_test');
    expect(r).toContain('| （无摘要）');
  });
});

describe('buildDocNavigationContext — 摘要处理', () => {
  it('摘要取首个非空行并剥离 markdown 标题符号', () => {
    mockGetProjectDocuments.mockReturnValue([makeDoc('doc_a')]);
    setupSummaries([makeSummaryRow('doc_a', '## 战斗系统概要\n三职业：战法牧\n更多细节')]);

    const r = buildDocNavigationContext('proj_test');
    expect(r).toContain('| 战斗系统概要');
  });

  it('摘要超长截断到 60 字符', () => {
    mockGetProjectDocuments.mockReturnValue([makeDoc('doc_a')]);
    setupSummaries([makeSummaryRow('doc_a', '长'.repeat(80))]);

    const r = buildDocNavigationContext('proj_test');
    expect(r).toContain('长'.repeat(60) + '…');
    expect(r).not.toContain('长'.repeat(61));
  });
});

describe('buildDocNavigationContext — 排序与截断', () => {
  it('按更新时间倒序（最近迭代排前）', () => {
    mockGetProjectDocuments.mockReturnValue([
      makeDoc('doc_old', { updated_at: '2026-01-01' }),
      makeDoc('doc_new', { updated_at: '2026-09-01' }),
    ]);
    const r = buildDocNavigationContext('proj_test');
    const idxNew = r.indexOf('doc_new');
    const idxOld = r.indexOf('doc_old');
    expect(idxNew).toBeGreaterThan(-1);
    expect(idxNew).toBeLessThan(idxOld);
  });

  it('超过 30 篇只列 30 篇并提示总数', () => {
    mockGetProjectDocuments.mockReturnValue(
      Array.from({ length: 35 }, (_, i) => makeDoc(`doc_${String(i).padStart(2, '0')}`)),
    );
    const r = buildDocNavigationContext('proj_test');
    expect(r).toContain('共 35 篇');
    expect(r).toContain('list_documents');
  });

  it('总长超 1500 字符时从末尾裁行并保留计数提示', () => {
    mockGetProjectDocuments.mockReturnValue(
      Array.from({ length: 25 }, (_, i) =>
        makeDoc(`doc_${i}`, { title: '很长的文档标题'.repeat(8) }),
      ),
    );
    const r = buildDocNavigationContext('proj_test');
    expect(r.length).toBeLessThan(1600);
    expect(r).toContain('共 25 篇');
    expect(r).toContain('list_documents');
  });
});

// ============ 集成测试 ============

const makeConv = (overrides: Partial<ConversationState> = {}): ConversationState => ({
  messages: [{ role: 'system', content: 'sys' }],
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

describe('buildContextMessages — 导航目录注入稳定 system', () => {
  it('system 中包含文档导航目录', () => {
    mockGetProjectDocuments.mockReturnValue([makeDoc('doc_a')]);
    setupSummaries([makeSummaryRow('doc_a', '回合制战斗')]);

    const result = buildContextMessages(makeConv(), 'proj_test', undefined);
    const system = result.find((m) => m.role === 'system');
    expect(system?.content).toContain('项目文档目录（发现层）');
    expect(system?.content).toContain('- doc_a |');
  });

  it('导航构建异常时降级不阻塞（system 仍构建，无目录）', () => {
    mockGetProjectDocuments.mockImplementation(() => {
      throw new Error('db down');
    });

    const result = buildContextMessages(makeConv(), 'proj_test', undefined);
    const system = result.find((m) => m.role === 'system');
    expect(system).toBeDefined();
    expect(system?.content).toContain('sys');
    expect(system?.content).not.toContain('项目文档目录');
  });

  it('无 projectId 时不注入目录', () => {
    const result = buildContextMessages(makeConv(), null, undefined);
    const system = result.find((m) => m.role === 'system');
    expect(system?.content).not.toContain('项目文档目录');
  });
});
