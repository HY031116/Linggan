/**
 * get_document 工具分页读取单元测试
 *
 * 覆盖点：
 * - 默认行为（offset=0，max_length 默认 8000）
 * - offset 正常分页：读取第 2 页，返回分页头
 * - offset + max_length 超出文档：返回最后一页
 * - offset 超出文档长度：返回明确超界提示，非空内容
 * - max_length 截断：返回截断提示 + 下一页 offset
 * - section 过滤 + offset 组合：offset 作用于 section 过滤后的内容
 * - max_length 默认值 8000（非旧的 3000）
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { registerTool, resetTools, executeToolCall } from '../src/agents/tools.js';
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
  getProjectDocuments: vi.fn(() => []),
  createDocument: vi.fn(),
  updateDocument: vi.fn(),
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

// 生成长度为 n 的可预测内容（便于断言 offset 边界）
const makeLongContent = (n: number): string => {
  let s = '';
  for (let i = 0; i < n; i++) {
    s += String.fromCharCode(65 + (i % 26)); // A-Z 循环
  }
  return s;
};

const makeDoc = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'doc_1',
  project_id: 'proj_test',
  title: '长文档',
  word_count: 1000,
  updated_at: '2026-07-22',
  ...overrides,
});

const makeToolCall = (args: Record<string, unknown>): AgentToolCall => ({
  id: 'call_get_doc',
  name: 'get_document',
  arguments: args,
});

const makeContext = (): AgentContext => ({
  projectId: 'proj_test',
  permissionMode: 'edit',
});

beforeEach(() => {
  resetTools();
  registerBuiltinTools();
  mockGetDocumentById.mockReset();
  mockReadDocumentContent.mockReset();
});

// ============ 测试 ============

describe('get_document — 默认行为', () => {
  it('max_length 默认值为 8000（非旧的 3000）', async () => {
    // 内容长度 5000，旧默认 3000 会截断，新默认 8000 不会
    const content = makeLongContent(5000);
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue(content);

    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    // 不应出现截断提示
    expect(result.content).not.toContain('已分页截断');
    // 应包含完整内容的尾部
    expect(result.content).toContain(content.slice(-50));
  });
});

describe('get_document — offset 分页', () => {
  it('offset=0 等价默认行为（无分页头）', async () => {
    const content = makeLongContent(100);
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue(content);

    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1', offset: 0 }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).not.toContain('分页读取');
    expect(result.content).not.toContain('已分页截断');
  });

  it('offset>0 读取第 2 页时返回分页头', async () => {
    const content = makeLongContent(100);
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue(content);

    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1', offset: 50, max_length: 100 }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('分页读取');
    expect(result.content).toContain('从第 50 字开始');
    expect(result.content).toContain('共 100 字');
    // 应包含从 offset=50 开始的内容
    expect(result.content).toContain(content.substring(50, 100));
  });

  it('offset + max_length 超出文档长度时返回最后一页（无截断提示）', async () => {
    const content = makeLongContent(100);
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue(content);

    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1', offset: 80, max_length: 100 }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('分页读取');
    expect(result.content).toContain('从第 80 字开始');
    expect(result.content).not.toContain('已分页截断');
  });

  it('offset 超出文档长度时返回明确超界提示（非空内容）', async () => {
    const content = makeLongContent(100);
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue(content);

    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1', offset: 200 }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('offset=200 已超出');
    expect(result.content).toContain('共 100 字');
    expect(result.content).toContain('offset=0 重新读取');
  });

  it('max_length 截断时返回下一页 offset 提示', async () => {
    const content = makeLongContent(500);
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue(content);

    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1', offset: 0, max_length: 100 }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('已分页截断');
    expect(result.content).toContain('第 0-100 字');
    expect(result.content).toContain('共 500 字');
    expect(result.content).toContain('offset=100');
  });
});

describe('get_document — section 过滤 + offset 组合', () => {
  it('offset 作用于 section 过滤后的内容', async () => {
    const fullContent = '# 战斗系统\n战斗类型：实时动作\n\n## 数值设定\n等级上限：99\n经验曲线：线性';
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue(fullContent);

    // section 过滤后只剩"## 数值设定\n等级上限：99\n经验曲线：线性"
    // offset=5 应跳过前 5 字符
    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1', section: '数值设定', offset: 5 }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    // offset 5 跳过了"## 数值设定\n"的部分，应包含"等级上限"
    expect(result.content).toContain('等级上限');
  });
});

describe('get_document — 边界情况', () => {
  it('空文档内容不崩溃', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc());
    mockReadDocumentContent.mockReturnValue('');

    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_1', offset: 0 }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    // 空内容不应触发 offset 超界提示
    expect(result.content).not.toContain('已超出');
  });

  it('文档不存在返回错误', async () => {
    mockGetDocumentById.mockReturnValue(null);

    const result = await executeToolCall(
      makeToolCall({ doc_id: 'doc_x' }),
      makeContext(),
    );

    expect(result.success).toBe(false);
    expect(result.content).toContain('找不到文档');
  });
});
