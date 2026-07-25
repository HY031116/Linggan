/**
 * save_memory 工具单元测试
 *
 * 覆盖点：
 * - 工具注册成功 + 归入 WRITE_TOOLS（不归入 READ_ONLY_TOOLS）
 * - 正常保存项目级 design_decision
 * - preference 强制跨项目（project_id=NULL）
 * - Ask 模式不可调用（permissionMode 拦截）
 * - 防滥用：单对话上限 5 次
 * - 非偏好类型无项目时返回错误
 * - paramSchema 校验（type enum、content 长度、importance 范围）
 * - executionMode 默认 parallel
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  registerTool,
  resetTools,
  executeToolCall,
  getTool,
  READ_ONLY_TOOLS,
  WRITE_TOOLS,
} from '../src/agents/tools.js';
import { registerBuiltinTools } from '../src/agents/builtin-tools.js';
import type { AgentToolCall, AgentContext } from '../src/agents/tools.js';

// ============ Mock ============

vi.mock('../src/main/services/document.js', () => ({
  getDocumentById: vi.fn(),
  readDocumentContent: vi.fn(),
  getProjectDocuments: vi.fn(() => []),
  createDocument: vi.fn(),
  updateDocument: vi.fn(),
}));

vi.mock('../src/services/key-settings.js', () => ({
  scanExactConflicts: vi.fn(),
  buildHardKeySettingsContext: vi.fn(),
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

vi.mock('../src/services/design-coverage.js', () => ({
  loadFramework: vi.fn(),
  detectGenre: vi.fn(),
  parseDesignCoverage: vi.fn(),
  parseMultiDocCoverage: vi.fn(),
}));

vi.mock('../src/services/game-breakdown.js', () => ({
  loadBreakdownFramework: vi.fn(),
  createEmptyBreakdownReport: vi.fn(),
  renderBreakdownMarkdown: vi.fn(),
}));

// Mock memory 服务层
const { mockCreateMemory, mockCountByConv } = vi.hoisted(() => ({
  mockCreateMemory: vi.fn(),
  mockCountByConv: vi.fn(() => 0),
}));
vi.mock('../src/services/memory.js', () => ({
  recallMemories: vi.fn(),
  createMemory: mockCreateMemory,
  countMemoriesByConversation: mockCountByConv,
  MAX_SAVE_PER_CONVERSATION: 5,
}));

// ============ Helpers ============

const makeToolCall = (args: Record<string, unknown>): AgentToolCall => ({
  id: 'call_save',
  name: 'save_memory',
  arguments: args,
});

const makeContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  permissionMode: 'edit',
  conversationId: 'conv_test',
  ...overrides,
});

const makeMemory = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'mem_new',
  project_id: 'proj_test',
  type: 'design_decision',
  content: '战斗采用回合制',
  source_conversation_id: 'conv_test',
  importance: 3,
  verified_by_user: 0,
  last_used_at: null,
  use_count: 0,
  tags: [],
  created_at: '2026-07-25 10:00:00',
  updated_at: '2026-07-25 10:00:00',
  ...overrides,
});

beforeEach(() => {
  resetTools();
  registerBuiltinTools();
  mockCreateMemory.mockReset();
  mockCountByConv.mockReset();
  mockCountByConv.mockReturnValue(0); // 默认未达上限
});

// ============ 测试 ============

describe('save_memory 工具', () => {
  describe('工具注册', () => {
    it('工具注册成功', () => {
      const tool = getTool('save_memory');
      expect(tool).toBeDefined();
      expect(tool?.definition.name).toBe('save_memory');
    });

    it('归入 WRITE_TOOLS', () => {
      expect(WRITE_TOOLS).toContain('save_memory');
    });

    it('不归入 READ_ONLY_TOOLS（Ask 模式不可用）', () => {
      expect(READ_ONLY_TOOLS).not.toContain('save_memory');
    });

    it('executionMode 默认 parallel', () => {
      const tool = getTool('save_memory');
      expect(tool?.executionMode ?? 'parallel').toBe('parallel');
    });
  });

  describe('权限隔离', () => {
    it('Ask 模式不可调用（permissionMode 拦截）', async () => {
      const result = await executeToolCall(
        makeToolCall({ type: 'design_decision', content: 'test' }),
        makeContext({ permissionMode: 'ask' }),
      );
      expect(result.success).toBe(false);
      // 对齐 tools-permission.test.ts 惯例：content 含"权限不足"，error 含工具名
      expect(result.content).toContain('权限不足');
      expect(result.error).toContain('save_memory');
    });

    it('Edit 模式可正常调用', async () => {
      mockCreateMemory.mockReturnValue(makeMemory());
      const result = await executeToolCall(
        makeToolCall({ type: 'design_decision', content: 'test' }),
        makeContext({ permissionMode: 'edit' }),
      );
      expect(result.success).toBe(true);
    });
  });

  describe('工具执行', () => {
    it('正常保存项目级 design_decision', async () => {
      mockCreateMemory.mockReturnValue(makeMemory({ type: 'design_decision' }));
      const result = await executeToolCall(
        makeToolCall({
          type: 'design_decision',
          content: '战斗采用回合制',
          importance: 5,
          tags: ['战斗'],
        }),
        makeContext(),
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain('已保存记忆候选');
      expect(mockCreateMemory).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'proj_test',
          type: 'design_decision',
          content: '战斗采用回合制',
          importance: 5,
          verifiedByUser: false, // Agent 保存为候选
          tags: ['战斗'],
        }),
      );
    });

    it('preference 类型强制 project_id=NULL', async () => {
      mockCreateMemory.mockReturnValue(
        makeMemory({ type: 'preference', project_id: null }),
      );
      await executeToolCall(
        makeToolCall({
          type: 'preference',
          content: '偏好简洁文档',
        }),
        makeContext({ projectId: 'proj_test' }),
      );

      expect(mockCreateMemory).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: null, // 强制跨项目
          type: 'preference',
        }),
      );
    });

    it('Agent 保存的候选 verified_by_user=false（需用户审核）', async () => {
      mockCreateMemory.mockReturnValue(makeMemory({ verified_by_user: 0 }));
      await executeToolCall(
        makeToolCall({
          type: 'design_decision',
          content: 'test',
        }),
        makeContext(),
      );

      expect(mockCreateMemory).toHaveBeenCalledWith(
        expect.objectContaining({ verifiedByUser: false }),
      );
    });

    it('importance 默认 3（避免 Agent 自评过高）', async () => {
      mockCreateMemory.mockReturnValue(makeMemory({ importance: 3 }));
      await executeToolCall(
        makeToolCall({
          type: 'design_decision',
          content: 'test',
          // 不传 importance
        }),
        makeContext(),
      );

      expect(mockCreateMemory).toHaveBeenCalledWith(
        expect.objectContaining({ importance: 3 }),
      );
    });

    it('非偏好类型无项目时返回错误', async () => {
      const result = await executeToolCall(
        makeToolCall({
          type: 'design_decision',
          content: 'test',
        }),
        makeContext({ projectId: null }),
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('项目');
    });

    it('createMemory 返回 null 时报错', async () => {
      mockCreateMemory.mockReturnValue(null);
      const result = await executeToolCall(
        makeToolCall({
          type: 'design_decision',
          content: 'test',
        }),
        makeContext(),
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('保存失败');
    });
  });

  describe('防滥用：单对话上限', () => {
    it('达到上限 5 次时拒绝保存', async () => {
      mockCountByConv.mockReturnValue(5);
      const result = await executeToolCall(
        makeToolCall({
          type: 'design_decision',
          content: 'test',
        }),
        makeContext({ conversationId: 'conv_full' }),
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('上限');
      expect(mockCreateMemory).not.toHaveBeenCalled();
    });

    it('未达上限时正常保存', async () => {
      mockCountByConv.mockReturnValue(4); // 已保存 4 条
      mockCreateMemory.mockReturnValue(makeMemory());
      const result = await executeToolCall(
        makeToolCall({
          type: 'design_decision',
          content: 'test',
        }),
        makeContext({ conversationId: 'conv_4' }),
      );

      expect(result.success).toBe(true);
      expect(mockCreateMemory).toHaveBeenCalled();
    });

    it('无 conversationId 时跳过上限检查（不阻塞）', async () => {
      mockCreateMemory.mockReturnValue(makeMemory());
      const result = await executeToolCall(
        makeToolCall({
          type: 'design_decision',
          content: 'test',
        }),
        makeContext({ conversationId: undefined }),
      );

      expect(result.success).toBe(true);
    });
  });

  describe('paramSchema 校验', () => {
    it('type 必填', async () => {
      const result = await executeToolCall(
        makeToolCall({ content: 'test' }),
        makeContext(),
      );
      expect(result.success).toBe(false);
    });

    it('content 必填', async () => {
      const result = await executeToolCall(
        makeToolCall({ type: 'design_decision' }),
        makeContext(),
      );
      expect(result.success).toBe(false);
    });

    it('content 超过 500 字被拒绝', async () => {
      const longContent = 'a'.repeat(501);
      const result = await executeToolCall(
        makeToolCall({
          type: 'design_decision',
          content: longContent,
        }),
        makeContext(),
      );
      expect(result.success).toBe(false);
    });

    it('type 非法值被拒绝', async () => {
      const result = await executeToolCall(
        makeToolCall({
          type: 'invalid_type',
          content: 'test',
        }),
        makeContext(),
      );
      expect(result.success).toBe(false);
    });

    it('importance 超过 5 被拒绝', async () => {
      const result = await executeToolCall(
        makeToolCall({
          type: 'design_decision',
          content: 'test',
          importance: 99,
        }),
        makeContext(),
      );
      expect(result.success).toBe(false);
    });

    it('importance 小于 1 被拒绝', async () => {
      const result = await executeToolCall(
        makeToolCall({
          type: 'design_decision',
          content: 'test',
          importance: 0,
        }),
        makeContext(),
      );
      expect(result.success).toBe(false);
    });
  });
});
