/**
 * generate_image 工具单元测试
 *
 * 覆盖点：
 * - 工具注册成功 + 归入 WRITE_TOOLS（不在 READ_ONLY_TOOLS）
 * - executionMode 为 parallel
 * - permissionMode='ask' 时权限不足（写工具隔离），服务层不被调用
 * - 未选择项目 / 项目不存在 / API Key 未配置时返回友好错误
 * - 生成成功返回相对引用与后续操作提示
 * - paramSchema 校验（prompt 非空与长度上限、orientation 枚举）
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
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

vi.mock('../src/services/memory.js', () => ({
  recallMemories: vi.fn(),
  createMemory: vi.fn(),
  countMemoriesByConversation: vi.fn(() => 0),
  MAX_SAVE_PER_CONVERSATION: 5,
}));

vi.mock('../src/services/tavily.js', () => ({
  tavilySearch: vi.fn(),
  tavilyExtract: vi.fn(),
  isTavilyConfigured: vi.fn(() => false),
}));

// Mock 生图服务层
const { mockGenerateImage, mockIsImageGenConfigured } = vi.hoisted(() => ({
  mockGenerateImage: vi.fn(),
  mockIsImageGenConfigured: vi.fn(),
}));

vi.mock('../src/services/image-gen.js', () => ({
  generateImage: mockGenerateImage,
  isImageGenConfigured: mockIsImageGenConfigured,
  IMAGE_GEN_PROVIDER_DEFAULTS: { zhipu: 'cogview-3-flash', dashscope: 'wanx2.1-t2i-turbo' },
}));

import { getProjectById } from '../src/main/services/project.js';

// ============ Helpers ============

const makeGenerateImageCall = (args: Record<string, unknown>): AgentToolCall => ({
  id: 'call_generate_image',
  name: 'generate_image',
  arguments: args,
});

const askContext: AgentContext = {
  projectId: 'proj_test',
  permissionMode: 'ask',
};

const editContext: AgentContext = {
  projectId: 'proj_test',
  permissionMode: 'edit',
};

// ============ Tests ============

describe('generate_image 工具', () => {
  beforeEach(() => {
    resetTools();
    registerBuiltinTools();
    vi.clearAllMocks();
    mockIsImageGenConfigured.mockReturnValue(true);
    vi.mocked(getProjectById).mockReturnValue({ id: 'proj_test', name: '测试项目' } as never);
  });

  describe('工具注册与权限分组', () => {
    it('generate_image 应注册成功', () => {
      const tool = getTool('generate_image');
      expect(tool).toBeDefined();
      expect(tool!.definition.name).toBe('generate_image');
    });

    it('应归入 WRITE_TOOLS 且不在 READ_ONLY_TOOLS', () => {
      expect(WRITE_TOOLS).toContain('generate_image');
      expect(READ_ONLY_TOOLS).not.toContain('generate_image');
    });

    it('executionMode 应为 parallel', () => {
      expect(getTool('generate_image')?.executionMode).toBe('parallel');
    });

    it('Ask 模式下权限不足，服务层不被调用', async () => {
      const result = await executeToolCall(
        makeGenerateImageCall({ prompt: '一张概念图' }),
        askContext,
      );
      expect(result.success).toBe(false);
      expect(result.content).toContain('权限不足');
      expect(mockGenerateImage).not.toHaveBeenCalled();
    });
  });

  describe('前置校验', () => {
    it('未选择项目时返回友好错误', async () => {
      const result = await executeToolCall(makeGenerateImageCall({ prompt: '一张概念图' }), {
        projectId: null,
        permissionMode: 'edit',
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('没有选择项目');
      expect(mockGenerateImage).not.toHaveBeenCalled();
    });

    it('API Key 未配置时返回友好错误', async () => {
      mockIsImageGenConfigured.mockReturnValue(false);
      const result = await executeToolCall(
        makeGenerateImageCall({ prompt: '一张概念图' }),
        editContext,
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('图像生成 API Key 未配置');
      expect(mockGenerateImage).not.toHaveBeenCalled();
    });

    it('项目不存在时返回错误', async () => {
      vi.mocked(getProjectById).mockReturnValue(null as never);
      const result = await executeToolCall(
        makeGenerateImageCall({ prompt: '一张概念图' }),
        editContext,
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('找不到当前项目');
      expect(mockGenerateImage).not.toHaveBeenCalled();
    });
  });

  describe('生成成功', () => {
    it('返回相对引用与后续操作提示', async () => {
      mockGenerateImage.mockResolvedValue({
        fileName: 'img_20260830_120000_ab12cd.png',
        filePath: '/data/projects/proj_test/assets/img_20260830_120000_ab12cd.png',
        relativeRef: 'assets/img_20260830_120000_ab12cd.png',
        provider: 'zhipu',
        model: 'cogview-3-flash',
      });

      const result = await executeToolCall(
        makeGenerateImageCall({ prompt: '赛博朋克风格酒馆' }),
        editContext,
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain('![测试项目 概念图](assets/img_20260830_120000_ab12cd.png)');
      expect(result.content).toContain('edit_document');
      expect(result.content).toContain('zhipu / cogview-3-flash');
      expect(mockGenerateImage).toHaveBeenCalledWith({
        prompt: '赛博朋克风格酒馆',
        projectId: 'proj_test',
        orientation: 'square',
      });
    });

    it('orientation 参数透传服务层', async () => {
      mockGenerateImage.mockResolvedValue({
        fileName: 'img_x.png',
        filePath: '/data/projects/proj_test/assets/img_x.png',
        relativeRef: 'assets/img_x.png',
        provider: 'dashscope',
        model: 'wanx2.1-t2i-turbo',
      });

      await executeToolCall(
        makeGenerateImageCall({ prompt: '横版场景', orientation: 'landscape' }),
        editContext,
      );

      expect(mockGenerateImage).toHaveBeenCalledWith({
        prompt: '横版场景',
        projectId: 'proj_test',
        orientation: 'landscape',
      });
    });

    it('服务层异常时返回错误', async () => {
      mockGenerateImage.mockRejectedValue(new Error('智谱生图失败: 429'));
      const result = await executeToolCall(makeGenerateImageCall({ prompt: 'x' }), editContext);
      expect(result.success).toBe(false);
      expect(result.error).toContain('429');
    });
  });

  describe('paramSchema 校验', () => {
    it('prompt 为空时校验失败', async () => {
      const result = await executeToolCall(makeGenerateImageCall({ prompt: '' }), editContext);
      expect(result.success).toBe(false);
      expect(result.content).toContain('参数错误');
    });

    it('prompt 超过 800 字符时校验失败', async () => {
      const result = await executeToolCall(
        makeGenerateImageCall({ prompt: 'a'.repeat(801) }),
        editContext,
      );
      expect(result.success).toBe(false);
      expect(result.content).toContain('参数错误');
    });

    it('orientation 非法取值时校验失败', async () => {
      const result = await executeToolCall(
        makeGenerateImageCall({ prompt: 'x', orientation: 'wide' }),
        editContext,
      );
      expect(result.success).toBe(false);
      expect(result.content).toContain('参数错误');
    });
  });
});
