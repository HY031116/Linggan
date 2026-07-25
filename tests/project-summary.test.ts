/**
 * ProjectSummary 服务层单元测试
 *
 * 覆盖点：
 * - extractProjectSummary：项目不存在/无文档/正常提取/LLM 返回空/UPSERT
 * - getProjectSummary：无缓存/有缓存/缓存过期（文档清单变化）
 * - invalidateProjectSummary：删除缓存/无缓存时安全调用
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ============ Mock ============

const { mockQuery, mockQueryOne, mockRun } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockQueryOne: vi.fn(),
  mockRun: vi.fn(),
}));
vi.mock('../src/main/db.js', () => ({
  query: mockQuery,
  queryOne: mockQueryOne,
  run: mockRun,
}));

const { mockGetProjectById, mockGetProjectDocuments } = vi.hoisted(() => ({
  mockGetProjectById: vi.fn(),
  mockGetProjectDocuments: vi.fn(),
}));
vi.mock('../src/main/services/project.js', () => ({
  getProjectById: mockGetProjectById,
}));
vi.mock('../src/main/services/document.js', () => ({
  getProjectDocuments: mockGetProjectDocuments,
}));

const { mockGetProjectSummaries } = vi.hoisted(() => ({
  mockGetProjectSummaries: vi.fn(),
}));
vi.mock('../src/services/doc-summary.js', () => ({
  getProjectSummaries: mockGetProjectSummaries,
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const { mockLlmChat } = vi.hoisted(() => ({ mockLlmChat: vi.fn() }));
vi.mock('../src/services/llm.js', () => ({
  getLLMProvider: () => ({ chat: mockLlmChat }),
  isAbortError: (e: unknown) => (e as { name?: string })?.name === 'AbortError',
}));

import {
  extractProjectSummary,
  getProjectSummary,
  invalidateProjectSummary,
} from '../src/services/project-summary.js';

// ============ Helpers ============

const makeProject = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'proj_1',
  name: '测试项目',
  description: '测试项目描述',
  docs_dir: '',
  created_at: '2026-07-25',
  updated_at: '2026-07-25',
  ...overrides,
});

const makeDoc = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'doc_1',
  project_id: 'proj_1',
  title: '战斗系统文档',
  ...overrides,
});

beforeEach(() => {
  mockQuery.mockReset();
  mockQueryOne.mockReset();
  mockRun.mockReset();
  mockGetProjectById.mockReset();
  mockGetProjectDocuments.mockReset();
  mockGetProjectSummaries.mockReset();
  mockLlmChat.mockReset();
});

// ============ extractProjectSummary 测试 ============

describe('extractProjectSummary', () => {
  it('项目不存在时返回 null', async () => {
    mockGetProjectById.mockReturnValue(null);
    const result = await extractProjectSummary('proj_x');
    expect(result).toBeNull();
  });

  it('项目无文档时返回 null', async () => {
    mockGetProjectById.mockReturnValue(makeProject());
    mockGetProjectDocuments.mockReturnValue([]);
    const result = await extractProjectSummary('proj_1');
    expect(result).toBeNull();
  });

  it('正常提取并写入缓存（INSERT 路径）', async () => {
    mockGetProjectById.mockReturnValue(makeProject());
    mockGetProjectDocuments.mockReturnValue([makeDoc({ id: 'doc_1' }), makeDoc({ id: 'doc_2', title: '经济系统' })]);
    mockGetProjectSummaries.mockReturnValue([
      { doc_id: 'doc_1', summary: '战斗系统采用回合制', key_settings: [] },
      { doc_id: 'doc_2', summary: '经济系统使用金币', key_settings: [] },
    ]);
    mockQueryOne.mockReturnValue(null); // 无现有缓存
    mockLlmChat.mockResolvedValue({ content: '### 项目定位\n测试游戏' });

    const result = await extractProjectSummary('proj_1');

    expect(result).not.toBeNull();
    expect(result?.summary).toContain('测试游戏');
    expect(result?.doc_count).toBe(2);
    expect(result?.source_doc_ids).toEqual(['doc_1', 'doc_2']);
    // 应执行 INSERT
    expect(mockRun).toHaveBeenCalled();
    const insertCall = mockRun.mock.calls.find(
      (call: unknown[]) => typeof call[0] === 'string' && (call[0] as string).includes('INSERT INTO project_summaries'),
    );
    expect(insertCall).toBeDefined();
  });

  it('缓存已存在时走 UPDATE 路径（UPSERT）', async () => {
    mockGetProjectById.mockReturnValue(makeProject());
    mockGetProjectDocuments.mockReturnValue([makeDoc()]);
    mockGetProjectSummaries.mockReturnValue([
      { doc_id: 'doc_1', summary: '战斗系统', key_settings: [] },
    ]);
    mockQueryOne.mockReturnValue({ project_id: 'proj_1' }); // 已有缓存
    mockLlmChat.mockResolvedValue({ content: '更新后的总览' });

    await extractProjectSummary('proj_1');

    const updateCall = mockRun.mock.calls.find(
      (call: unknown[]) => typeof call[0] === 'string' && (call[0] as string).includes('UPDATE project_summaries'),
    );
    expect(updateCall).toBeDefined();
  });

  it('LLM 返回空内容时返回 null', async () => {
    mockGetProjectById.mockReturnValue(makeProject());
    mockGetProjectDocuments.mockReturnValue([makeDoc()]);
    mockGetProjectSummaries.mockReturnValue([
      { doc_id: 'doc_1', summary: '战斗系统', key_settings: [] },
    ]);
    mockLlmChat.mockResolvedValue({ content: '' });

    const result = await extractProjectSummary('proj_1');
    expect(result).toBeNull();
  });

  it('LLM 调用失败时返回 null（不抛错）', async () => {
    mockGetProjectById.mockReturnValue(makeProject());
    mockGetProjectDocuments.mockReturnValue([makeDoc()]);
    mockGetProjectSummaries.mockReturnValue([
      { doc_id: 'doc_1', summary: '战斗系统', key_settings: [] },
    ]);
    mockLlmChat.mockRejectedValue(new Error('LLM 调用失败'));

    const result = await extractProjectSummary('proj_1');
    expect(result).toBeNull();
  });

  it('文档摘要缺失时仍能提取（显示"暂无摘要"）', async () => {
    mockGetProjectById.mockReturnValue(makeProject());
    mockGetProjectDocuments.mockReturnValue([makeDoc()]);
    mockGetProjectSummaries.mockReturnValue([]); // 无摘要
    mockQueryOne.mockReturnValue(null);
    mockLlmChat.mockResolvedValue({ content: '总览' });

    const result = await extractProjectSummary('proj_1');
    expect(result).not.toBeNull();
    // LLM 调用时的 prompt 应包含"暂无摘要"
    const callArgs = mockLlmChat.mock.calls[0][0] as Array<{ content: string }>;
    const systemPrompt = callArgs[0].content;
    expect(systemPrompt).toContain('暂无摘要');
  });
});

// ============ getProjectSummary 测试 ============

describe('getProjectSummary', () => {
  it('无缓存时返回 null', () => {
    mockQueryOne.mockReturnValue(null);
    const result = getProjectSummary('proj_1');
    expect(result).toBeNull();
  });

  it('有缓存且文档清单一致时返回摘要', () => {
    mockQueryOne.mockReturnValue({
      project_id: 'proj_1',
      summary: '项目总览内容',
      doc_count: 2,
      source_doc_ids: JSON.stringify(['doc_1', 'doc_2']),
      updated_at: '2026-07-25 10:00:00',
    });
    mockGetProjectDocuments.mockReturnValue([
      makeDoc({ id: 'doc_1' }),
      makeDoc({ id: 'doc_2' }),
    ]);

    const result = getProjectSummary('proj_1');
    expect(result).not.toBeNull();
    expect(result?.summary).toBe('项目总览内容');
    expect(result?.doc_count).toBe(2);
    expect(result?.source_doc_ids).toEqual(['doc_1', 'doc_2']);
  });

  it('缓存过期（文档数量变化）时返回 null', () => {
    mockQueryOne.mockReturnValue({
      project_id: 'proj_1',
      summary: '旧总览',
      doc_count: 2,
      source_doc_ids: JSON.stringify(['doc_1', 'doc_2']),
      updated_at: '2026-07-25 10:00:00',
    });
    // 当前只有 1 个文档（缓存时是 2 个）
    mockGetProjectDocuments.mockReturnValue([makeDoc({ id: 'doc_1' })]);

    const result = getProjectSummary('proj_1');
    expect(result).toBeNull();
  });

  it('缓存过期（文档 ID 变化）时返回 null', () => {
    mockQueryOne.mockReturnValue({
      project_id: 'proj_1',
      summary: '旧总览',
      doc_count: 2,
      source_doc_ids: JSON.stringify(['doc_1', 'doc_2']),
      updated_at: '2026-07-25 10:00:00',
    });
    // 数量一致但 ID 不同
    mockGetProjectDocuments.mockReturnValue([
      makeDoc({ id: 'doc_1' }),
      makeDoc({ id: 'doc_3' }),
    ]);

    const result = getProjectSummary('proj_1');
    expect(result).toBeNull();
  });

  it('source_doc_ids JSON 解析失败时安全处理', () => {
    mockQueryOne.mockReturnValue({
      project_id: 'proj_1',
      summary: '总览',
      doc_count: 1,
      source_doc_ids: 'invalid json',
      updated_at: '2026-07-25',
    });
    mockGetProjectDocuments.mockReturnValue([makeDoc()]);

    // 解析失败导致 source_doc_ids 为空数组，与当前文档清单不一致，返回 null
    const result = getProjectSummary('proj_1');
    expect(result).toBeNull();
  });
});

// ============ invalidateProjectSummary 测试 ============

describe('invalidateProjectSummary', () => {
  it('删除缓存（执行 DELETE 语句）', () => {
    invalidateProjectSummary('proj_1');
    expect(mockRun).toHaveBeenCalledWith(
      'DELETE FROM project_summaries WHERE project_id = ?',
      ['proj_1'],
    );
  });

  it('无缓存时安全调用（不抛错）', () => {
    expect(() => invalidateProjectSummary('proj_no_cache')).not.toThrow();
  });
});
