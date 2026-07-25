/**
 * recall_memory 工具单元测试
 *
 * 覆盖点：
 * - 工具注册成功 + 归入 READ_ONLY_TOOLS
 * - 无记忆时返回"没有找到"
 * - 有记忆时格式化输出（含类型标签、重要度、tags）
 * - type 过滤、keyword 过滤
 * - permissionMode='ask' 也可调用（READ_ONLY）
 * - executionMode 默认 parallel
 * - paramSchema 校验（type enum、limit 范围）
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  registerTool,
  resetTools,
  executeToolCall,
  getTool,
  READ_ONLY_TOOLS,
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

// Mock design-coverage 与 game-breakdown（builtin-tools 顶部 import）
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
const { mockRecallMemories } = vi.hoisted(() => ({
  mockRecallMemories: vi.fn(),
}));
vi.mock('../src/services/memory.js', () => ({
  recallMemories: mockRecallMemories,
  createMemory: vi.fn(),
  countMemoriesByConversation: vi.fn(() => 0),
  MAX_SAVE_PER_CONVERSATION: 5,
}));

// ============ Helpers ============

const makeToolCall = (args: Record<string, unknown>): AgentToolCall => ({
  id: 'call_recall',
  name: 'recall_memory',
  arguments: args,
});

const makeContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  permissionMode: 'edit',
  ...overrides,
});

const makeMemory = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'mem_1',
  project_id: 'proj_test',
  type: 'design_decision',
  content: '战斗采用回合制',
  source_conversation_id: 'conv_1',
  importance: 4,
  verified_by_user: 1,
  last_used_at: '2026-07-25 10:00:00',
  use_count: 2,
  tags: ['战斗'],
  created_at: '2026-07-25 10:00:00',
  updated_at: '2026-07-25 10:00:00',
  ...overrides,
});

beforeEach(() => {
  resetTools();
  registerBuiltinTools();
  mockRecallMemories.mockReset();
});

// ============ 测试 ============

describe('recall_memory 工具', () => {
  describe('工具注册', () => {
    it('工具注册成功', () => {
      const tool = getTool('recall_memory');
      expect(tool).toBeDefined();
      expect(tool?.definition.name).toBe('recall_memory');
    });

    it('归入 READ_ONLY_TOOLS（Ask 模式可用）', () => {
      expect(READ_ONLY_TOOLS).toContain('recall_memory');
    });

    it('executionMode 默认 parallel（纯读操作）', () => {
      const tool = getTool('recall_memory');
      expect(tool?.executionMode ?? 'parallel').toBe('parallel');
    });
  });

  describe('工具执行', () => {
    it('无记忆时返回"没有找到"', async () => {
      mockRecallMemories.mockReturnValue({
        memories: [],
        truncated: false,
        totalMatched: 0,
      });

      const result = await executeToolCall(makeToolCall({}), makeContext());
      expect(result.success).toBe(true);
      expect(result.content).toContain('没有找到');
    });

    it('有记忆时格式化输出含类型标签和内容', async () => {
      mockRecallMemories.mockReturnValue({
        memories: [
          makeMemory({ type: 'design_decision', content: '战斗采用回合制', importance: 4 }),
          makeMemory({ type: 'preference', content: '偏好简洁文档', importance: 3 }),
        ],
        truncated: false,
        totalMatched: 2,
      });

      const result = await executeToolCall(makeToolCall({}), makeContext());
      expect(result.success).toBe(true);
      expect(result.content).toContain('2 条相关记忆');
      expect(result.content).toContain('[设计决策]');
      expect(result.content).toContain('战斗采用回合制');
      expect(result.content).toContain('[用户偏好]');
      expect(result.content).toContain('偏好简洁文档');
      expect(result.content).toContain('重要度: 4');
    });

    it('已确认记忆显示 ✓ 标记', async () => {
      mockRecallMemories.mockReturnValue({
        memories: [makeMemory({ verified_by_user: 1 })],
        truncated: false,
        totalMatched: 1,
      });

      const result = await executeToolCall(makeToolCall({}), makeContext());
      expect(result.content).toContain('✓');
    });

    it('tags 在输出中显示', async () => {
      mockRecallMemories.mockReturnValue({
        memories: [makeMemory({ tags: ['战斗', '系统'] })],
        truncated: false,
        totalMatched: 1,
      });

      const result = await executeToolCall(makeToolCall({}), makeContext());
      expect(result.content).toContain('[战斗,系统]');
    });

    it('Ask 模式可调用（READ_ONLY 权限）', async () => {
      mockRecallMemories.mockReturnValue({
        memories: [],
        truncated: false,
        totalMatched: 0,
      });

      const result = await executeToolCall(
        makeToolCall({}),
        makeContext({ permissionMode: 'ask' }),
      );
      expect(result.success).toBe(true);
    });

    it('传递 type 过滤参数', async () => {
      mockRecallMemories.mockReturnValue({
        memories: [],
        truncated: false,
        totalMatched: 0,
      });

      await executeToolCall(makeToolCall({ type: 'preference' }), makeContext());
      expect(mockRecallMemories).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'preference' }),
      );
    });

    it('传递 keyword 和 limit 参数', async () => {
      mockRecallMemories.mockReturnValue({
        memories: [],
        truncated: false,
        totalMatched: 0,
      });

      await executeToolCall(
        makeToolCall({ keyword: '战斗', limit: 5 }),
        makeContext(),
      );
      expect(mockRecallMemories).toHaveBeenCalledWith(
        expect.objectContaining({ keyword: '战斗', limit: 5 }),
      );
    });

    it('includeUnverified 默认 false（只召回已确认）', async () => {
      mockRecallMemories.mockReturnValue({
        memories: [],
        truncated: false,
        totalMatched: 0,
      });

      await executeToolCall(makeToolCall({}), makeContext());
      expect(mockRecallMemories).toHaveBeenCalledWith(
        expect.objectContaining({ includeUnverified: false }),
      );
    });
  });

  describe('paramSchema 校验', () => {
    it('type 只接受 4 种合法值', async () => {
      // 非法 type 应被 schema 拦截
      const result = await executeToolCall(
        makeToolCall({ type: 'invalid' }),
        makeContext(),
      );
      expect(result.success).toBe(false);
    });

    it('limit 超过 30 被拒绝', async () => {
      const result = await executeToolCall(
        makeToolCall({ limit: 100 }),
        makeContext(),
      );
      expect(result.success).toBe(false);
    });

    it('limit 小于 1 被拒绝', async () => {
      const result = await executeToolCall(
        makeToolCall({ limit: 0 }),
        makeContext(),
      );
      expect(result.success).toBe(false);
    });
  });
});
