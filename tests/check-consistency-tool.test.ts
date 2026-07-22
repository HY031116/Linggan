/**
 * check_consistency 工具单元测试
 *
 * 覆盖点：
 * - 无 projectId：返回错误
 * - 文档不存在：返回错误
 * - 跨项目文档：返回错误
 * - 无硬约束冲突但有软约束：fallback 到软约束摘要
 * - 无硬约束冲突且无软约束：返回"检查通过"
 * - 检出硬约束冲突：报告格式正确
 * - section 过滤后扫描
 * - executionMode 声明为 sequential（保证与同轮写工具串行执行）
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

const { mockGetDocumentById, mockReadDocumentContent } = vi.hoisted(() => ({
  mockGetDocumentById: vi.fn(),
  mockReadDocumentContent: vi.fn(),
}));

vi.mock('../src/main/services/document.js', () => ({
  getDocumentById: mockGetDocumentById,
  readDocumentContent: mockReadDocumentContent,
  // 以下为 builtin-tools.ts 顶部 import 所需，本测试不调用
  getProjectDocuments: vi.fn(() => []),
  createDocument: vi.fn(),
  updateDocument: vi.fn(),
}));

const { mockScanExactConflicts, mockBuildConstraintsContext } = vi.hoisted(() => ({
  mockScanExactConflicts: vi.fn(),
  mockBuildConstraintsContext: vi.fn(),
}));

vi.mock('../src/services/key-settings.js', () => ({
  scanExactConflicts: mockScanExactConflicts,
  // builtin-tools.ts 不直接 import 其他，但 key-settings.ts 内部链可能需要
}));

vi.mock('../src/services/doc-summary.js', () => ({
  buildConstraintsContext: mockBuildConstraintsContext,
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
  updated_at: '2026-07-22',
  ...overrides,
});

const makeToolCall = (args: Record<string, unknown>): AgentToolCall => ({
  id: 'call_check',
  name: 'check_consistency',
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
  mockScanExactConflicts.mockReset();
  mockBuildConstraintsContext.mockReset();
});

// ============ 测试 ============

describe('check_consistency — executionMode 声明', () => {
  it('声明 executionMode: sequential（保证与同轮写工具串行执行，避免读到旧内容）', () => {
    const tool = getTool('check_consistency');
    expect(tool).toBeDefined();
    expect(tool?.executionMode).toBe('sequential');
  });
});

describe('check_consistency — 错误路径', () => {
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
});

describe('check_consistency — 检出硬约束冲突', () => {
  it('冲突报告格式正确（concept/key/expected/found/context/source_doc_id）', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue('战斗类型：回合制\n等级上限：50');
    mockScanExactConflicts.mockReturnValue([
      {
        concept: 'combat_type',
        key: '战斗类型',
        expected_value: '实时动作',
        found_in_new_content: '回合制',
        context_snippet: '战斗类型：回合制',
        source_doc_id: 'doc_source',
      },
    ]);

    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), makeContext());

    expect(result.success).toBe(true);
    expect(result.content).toContain('发现 1 处硬约束冲突');
    expect(result.content).toContain('combat_type');
    expect(result.content).toContain('战斗类型');
    expect(result.content).toContain('应为：实时动作');
    expect(result.content).toContain('实际发现：回合制');
    expect(result.content).toContain('doc_source');
    // 有冲突时不应调用软约束
    expect(mockBuildConstraintsContext).not.toHaveBeenCalled();
  });

  it('scanExactConflicts 传入 excludeDocIds=[docId]（排除文档自身来源的约束，避免自引用）', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue('内容');
    mockScanExactConflicts.mockReturnValue([]);

    await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), makeContext());

    expect(mockScanExactConflicts).toHaveBeenCalledWith('proj_test', '内容', ['doc_1']);
  });
});

describe('check_consistency — 无硬冲突 fallback 到软约束', () => {
  it('无硬冲突但有软约束摘要时返回软约束清单', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue('内容合规');
    mockScanExactConflicts.mockReturnValue([]);
    mockBuildConstraintsContext.mockReturnValue('## 项目已有设计约束\n- 文档A：核心玩法...');

    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), makeContext());

    expect(result.success).toBe(true);
    expect(result.content).toContain('未发现硬约束冲突');
    expect(result.content).toContain('软约束摘要');
    expect(result.content).toContain('核心玩法');
    // buildConstraintsContext 传入 excludeDocIds=[docId]
    expect(mockBuildConstraintsContext).toHaveBeenCalledWith('proj_test', ['doc_1']);
  });

  it('无硬冲突且无软约束时返回"检查通过"', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue('内容合规');
    mockScanExactConflicts.mockReturnValue([]);
    mockBuildConstraintsContext.mockReturnValue('');

    const result = await executeToolCall(makeToolCall({ doc_id: 'doc_1' }), makeContext());

    expect(result.success).toBe(true);
    expect(result.content).toContain('一致性检查通过');
    expect(result.content).toContain('暂无已审核的硬约束');
  });
});

describe('check_consistency — section 过滤', () => {
  it('section 过滤后只扫描匹配章节内容', async () => {
    const fullContent = '# 战斗系统\n战斗类型：实时动作\n\n## 数值设定\n等级上限：99';
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue(fullContent);
    mockScanExactConflicts.mockReturnValue([]);

    await executeToolCall(
      makeToolCall({ doc_id: 'doc_1', section: '数值设定' }),
      makeContext(),
    );

    // scanExactConflicts 应收到只含"数值设定"章节的内容，不含"战斗系统"章节
    expect(mockScanExactConflicts).toHaveBeenCalled();
    const scannedContent = mockScanExactConflicts.mock.calls[0][1] as string;
    expect(scannedContent).toContain('等级上限');
    expect(scannedContent).not.toContain('战斗类型');
  });
});
