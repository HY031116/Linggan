/**
 * breakdown_game 工具单元测试
 *
 * 覆盖点：
 * - 无 projectId：返回错误
 * - 有 user_notes：输出含用户笔记
 * - 无 user_notes：输出含"未提供用户笔记"提示
 * - 输出含双层维度骨架（描述层 + 推断层）
 * - 输出含信息源标注（[事实]/[推断]/[未知]）—— 强制格式契约
 * - 输出含填充指引（下一步行动）
 * - executionMode 声明为 sequential
 * - 工具注册成功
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

// ============ Mock（builtin-tools.ts 顶部 import 所需） ============

vi.mock('../src/main/services/document.js', () => ({
  getDocumentById: vi.fn(),
  readDocumentContent: vi.fn(),
  getProjectDocuments: vi.fn(() => []),
  createDocument: vi.fn(),
  updateDocument: vi.fn(),
}));

vi.mock('../src/services/key-settings.js', () => ({
  scanExactConflicts: vi.fn(),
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

const makeToolCall = (args: Record<string, unknown>): AgentToolCall => ({
  id: 'call_breakdown',
  name: 'breakdown_game',
  arguments: args,
});

const makeContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  permissionMode: 'edit',
  ...overrides,
});

// ============ 测试 ============

describe('breakdown_game 工具', () => {
  beforeEach(() => {
    resetTools();
    registerBuiltinTools();
  });

  describe('工具注册', () => {
    it('T1: 工具注册成功', () => {
      const tool = getTool('breakdown_game');
      expect(tool).toBeDefined();
      expect(tool?.definition.name).toBe('breakdown_game');
    });

    it('T2: executionMode 声明为 sequential', () => {
      const tool = getTool('breakdown_game');
      expect(tool?.executionMode).toBe('sequential');
    });

    it('T3: 参数含 game_name（必填）和 user_notes（可选）', () => {
      const tool = getTool('breakdown_game');
      const params = tool?.definition.parameters;
      expect(params).toBeDefined();
      expect(params?.find((p) => p.name === 'game_name')?.required).toBe(true);
      expect(params?.find((p) => p.name === 'user_notes')?.required).toBe(false);
    });
  });

  describe('handler 行为', () => {
    it('H1: 无 projectId 返回错误', async () => {
      const ctx = makeContext({ projectId: undefined });
      const result = await executeToolCall(
        makeToolCall({ game_name: '测试游戏' }),
        ctx,
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('项目');
    });

    it('H2: 有 user_notes 时输出含用户笔记', async () => {
      const ctx = makeContext();
      const result = await executeToolCall(
        makeToolCall({
          game_name: '旷野之息',
          user_notes: '开放世界探索体验，化学引擎驱动玩法',
        }),
        ctx,
      );
      expect(result.success).toBe(true);
      expect(result.content).toContain('旷野之息');
      expect(result.content).toContain('开放世界探索体验');
      expect(result.content).toContain('[事实]');
    });

    it('H3: 无 user_notes 时输出含"未提供用户笔记"提示', async () => {
      const ctx = makeContext();
      const result = await executeToolCall(
        makeToolCall({ game_name: '测试游戏' }),
        ctx,
      );
      expect(result.success).toBe(true);
      expect(result.content).toContain('未提供用户笔记');
      expect(result.content).toContain('[推断]');
    });

    it('H4: 输出含双层维度骨架（描述层 + 推断层）', async () => {
      const ctx = makeContext();
      const result = await executeToolCall(
        makeToolCall({ game_name: '测试游戏' }),
        ctx,
      );
      expect(result.success).toBe(true);
      // 描述层
      expect(result.content).toContain('第一层：描述');
      // 推断层
      expect(result.content).toContain('第二层：推断');
    });

    it('H5: 输出含信息源标注（强制格式契约）', async () => {
      const ctx = makeContext();
      const result = await executeToolCall(
        makeToolCall({ game_name: '测试游戏' }),
        ctx,
      );
      expect(result.success).toBe(true);
      // 三态标注必须出现在骨架中
      expect(result.content).toContain('[事实]');
      expect(result.content).toContain('[推断]');
      expect(result.content).toContain('[未知]');
      // 状态标记
      expect(result.content).toContain('✗ 待补全');
    });

    it('H6: 输出含填充指引（下一步行动）', async () => {
      const ctx = makeContext();
      const result = await executeToolCall(
        makeToolCall({ game_name: '测试游戏' }),
        ctx,
      );
      expect(result.success).toBe(true);
      expect(result.content).toContain('下一步行动');
      expect(result.content).toContain('create_document');
      expect(result.content).toContain('强制格式契约');
    });

    it('H7: 输出含框架结构统计', async () => {
      const ctx = makeContext();
      const result = await executeToolCall(
        makeToolCall({ game_name: '测试游戏' }),
        ctx,
      );
      expect(result.success).toBe(true);
      // 6 描述维度 + 4 推断维度
      expect(result.content).toContain('6 描述维度');
      expect(result.content).toContain('4 推断维度');
    });

    it('H8: 输出含待补全占位符（骨架格式）', async () => {
      const ctx = makeContext();
      const result = await executeToolCall(
        makeToolCall({ game_name: '测试游戏' }),
        ctx,
      );
      expect(result.success).toBe(true);
      // 骨架中每个未答问题应有 _待补全_ 占位
      expect(result.content).toContain('_待补全_');
    });

    it('H9: game_name 为空时返回错误', async () => {
      const ctx = makeContext();
      const result = await executeToolCall(
        makeToolCall({ game_name: '' }),
        ctx,
      );
      expect(result.success).toBe(false);
    });
  });
});
