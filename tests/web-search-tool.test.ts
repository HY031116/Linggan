/**
 * web_search / fetch_url 工具单元测试
 *
 * 覆盖点：
 * - 工具注册成功 + 归入 READ_ONLY_TOOLS
 * - API Key 未配置时返回友好错误
 * - web_search 搜索成功返回格式化 Markdown
 * - fetch_url 提取成功返回正文内容
 * - fetch_url 超长内容截断
 * - paramSchema 校验（query 非空、url 格式）
 * - permissionMode='ask' 也可调用（READ_ONLY）
 * - executionMode 为 parallel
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

// Mock tavily 服务层
const { mockTavilySearch, mockTavilyExtract, mockIsTavilyConfigured } = vi.hoisted(() => ({
  mockTavilySearch: vi.fn(),
  mockTavilyExtract: vi.fn(),
  mockIsTavilyConfigured: vi.fn(),
}));

vi.mock('../src/services/tavily.js', () => ({
  tavilySearch: mockTavilySearch,
  tavilyExtract: mockTavilyExtract,
  isTavilyConfigured: mockIsTavilyConfigured,
}));

// ============ Helpers ============

const makeWebSearchCall = (args: Record<string, unknown>): AgentToolCall => ({
  id: 'call_web_search',
  name: 'web_search',
  arguments: args,
});

const makeFetchUrlCall = (args: Record<string, unknown>): AgentToolCall => ({
  id: 'call_fetch_url',
  name: 'fetch_url',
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

describe('web_search / fetch_url 工具', () => {
  beforeEach(() => {
    resetTools();
    registerBuiltinTools();
    vi.clearAllMocks();
    mockIsTavilyConfigured.mockReturnValue(true);
  });

  describe('工具注册', () => {
    it('web_search 应注册成功', () => {
      const tool = getTool('web_search');
      expect(tool).toBeDefined();
      expect(tool!.definition.name).toBe('web_search');
    });

    it('fetch_url 应注册成功', () => {
      const tool = getTool('fetch_url');
      expect(tool);
      expect(tool!.definition.name).toBe('fetch_url');
    });

    it('web_search 和 fetch_url 应归入 READ_ONLY_TOOLS', () => {
      expect(READ_ONLY_TOOLS).toContain('web_search');
      expect(READ_ONLY_TOOLS).toContain('fetch_url');
    });

    it('executionMode 应为 parallel', () => {
      expect(getTool('web_search')?.executionMode).toBe('parallel');
      expect(getTool('fetch_url')?.executionMode).toBe('parallel');
    });
  });

  describe('web_search 工具', () => {
    it('API Key 未配置时返回友好错误', async () => {
      mockIsTavilyConfigured.mockReturnValue(false);
      const result = await executeToolCall(makeWebSearchCall({ query: 'test' }), askContext);
      expect(result.success).toBe(false);
      expect(result.error).toContain('Tavily API Key 未配置');
    });

    it('搜索成功返回格式化 Markdown', async () => {
      mockTavilySearch.mockResolvedValue({
        query: '原神 元素反应',
        answer: '元素反应是原神的核心战斗机制...',
        results: [
          {
            title: '原神 Wiki - 元素反应',
            url: 'https://wiki.example.com/genshin',
            content: '元素反应是原神的核心战斗机制...',
            score: 0.95,
          },
          {
            title: '原神攻略 - 元素系统详解',
            url: 'https://guide.example.com',
            content: '详细解析元素系统...',
            score: 0.82,
          },
        ],
        responseTime: 1.5,
      });

      const result = await executeToolCall(
        makeWebSearchCall({ query: '原神 元素反应' }),
        askContext,
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain('## 搜索结果：原神 元素反应');
      expect(result.content).toContain('**AI 摘要**');
      expect(result.content).toContain('原神 Wiki - 元素反应');
      expect(result.content).toContain('https://wiki.example.com/genshin');
      expect(result.content).toContain('95%');
      expect(result.content).toContain('共 2 条结果');
    });

    it('Ask 模式可调用（READ_ONLY）', async () => {
      mockTavilySearch.mockResolvedValue({
        query: 'test',
        answer: null,
        results: [],
        responseTime: 0.5,
      });

      const result = await executeToolCall(makeWebSearchCall({ query: 'test' }), askContext);
      expect(result.success).toBe(true);
    });

    it('query 为空时 paramSchema 校验失败', async () => {
      const result = await executeToolCall(makeWebSearchCall({ query: '' }), editContext);
      expect(result.success).toBe(false);
      expect(result.content).toContain('参数错误');
    });

    it('搜索结果为空时显示"未找到"', async () => {
      mockTavilySearch.mockResolvedValue({
        query: '不存在的游戏',
        answer: null,
        results: [],
        responseTime: 0.3,
      });

      const result = await executeToolCall(
        makeWebSearchCall({ query: '不存在的游戏' }),
        editContext,
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain('未找到相关结果');
    });

    it('搜索异常时返回错误', async () => {
      mockTavilySearch.mockRejectedValue(new Error('Network error'));
      const result = await executeToolCall(makeWebSearchCall({ query: 'test' }), editContext);
      expect(result.success).toBe(false);
      expect(result.error).toContain('Network error');
    });
  });

  describe('fetch_url 工具', () => {
    it('API Key 未配置时返回友好错误', async () => {
      mockIsTavilyConfigured.mockReturnValue(false);
      const result = await executeToolCall(
        makeFetchUrlCall({ url: 'https://example.com' }),
        askContext,
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('Tavily API Key 未配置');
    });

    it('提取成功返回正文内容', async () => {
      mockTavilyExtract.mockResolvedValue([
        {
          url: 'https://example.com/page',
          rawContent: '这是网页正文内容，包含游戏设计分析。',
        },
      ]);

      const result = await executeToolCall(
        makeFetchUrlCall({ url: 'https://example.com/page' }),
        askContext,
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain('## 网页内容：https://example.com/page');
      expect(result.content).toContain('这是网页正文内容');
      expect(result.content).toContain('内容长度：18 字');
    });

    it('超长内容截断至 8000 字', async () => {
      const longContent = 'a'.repeat(10000);
      mockTavilyExtract.mockResolvedValue([
        {
          url: 'https://example.com/long',
          rawContent: longContent,
        },
      ]);

      const result = await executeToolCall(
        makeFetchUrlCall({ url: 'https://example.com/long' }),
        editContext,
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain('[内容已截断');
      expect(result.content).toContain('已截断至 8000 字');
      // 确保截断后的内容不含完整的 10000 字
      expect(result.content.length).toBeLessThan(10000 + 200);
    });

    it('URL 格式无效时 paramSchema 校验失败', async () => {
      const result = await executeToolCall(
        makeFetchUrlCall({ url: 'not-a-url' }),
        editContext,
      );
      expect(result.success).toBe(false);
      expect(result.content).toContain('参数错误');
    });

    it('非 http/https 协议（如 file://）被拒绝', async () => {
      const result = await executeToolCall(
        makeFetchUrlCall({ url: 'file:///etc/passwd' }),
        editContext,
      );
      expect(result.success).toBe(false);
      expect(result.content).toContain('参数错误');
    });

    it('提取结果为空时返回错误', async () => {
      mockTavilyExtract.mockResolvedValue([]);

      const result = await executeToolCall(
        makeFetchUrlCall({ url: 'https://example.com/empty' }),
        editContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('无法提取该 URL 的内容');
    });

    it('Ask 模式可调用（READ_ONLY）', async () => {
      mockTavilyExtract.mockResolvedValue([
        { url: 'https://example.com', rawContent: 'content' },
      ]);

      const result = await executeToolCall(
        makeFetchUrlCall({ url: 'https://example.com' }),
        askContext,
      );
      expect(result.success).toBe(true);
    });
  });
});
