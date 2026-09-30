/**
 * list_project_images / view_image 识图工具单元测试
 *
 * 覆盖：
 * - 权限分组：均归 READ_ONLY_TOOLS（Ask/Edit 可用）、不在 SUB_AGENT_TOOLS（专家不并发触发视觉 API）
 * - view_image executionMode 为 sequential
 * - list_project_images：无项目报错 / 空目录提示 / 列表与后续指引
 * - view_image：未配置识图模型返回中文指引（fail-closed）/ 凭据绑定失败不回退文本模型 /
 *   成功时以 activeImageDataUrls 调视觉模型并回传识别文本 / question 透传 /
 *   图片读取失败透传中文错误 / AbortError 取消
 *
 * 测试隔离：mock config（vision 槽位）、llm（createLLMProviderFor 绑定结果）、
 * project-image（fs 相关函数），logger。ask-user 模块不在这条链路，无需 mock main.js。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  config: { vision: { provider: '', model: '' } } as Record<string, unknown>,
  listProjectImages: vi.fn(),
  readProjectImageDataUrl: vi.fn(),
  createLLMProviderFor: vi.fn(),
  chat: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/config/index.js', () => ({
  getConfig: () => mocks.config,
}));

vi.mock('../src/services/llm.js', () => ({
  createLLMProviderFor: (...args: unknown[]) => mocks.createLLMProviderFor(...args),
}));

vi.mock('../src/services/project-image.js', () => {
  class MockProjectImageError extends Error {
    constructor(
      message: string,
      public readonly code: string,
    ) {
      super(message);
      this.name = 'ProjectImageError';
    }
  }
  return {
    ProjectImageError: MockProjectImageError,
    listProjectImages: (...args: unknown[]) => mocks.listProjectImages(...args),
    readProjectImageDataUrl: (...args: unknown[]) => mocks.readProjectImageDataUrl(...args),
    // 路径校验在 project-image.test.ts 中覆盖，这里透传
    normalizeProjectImagePath: (p: string) => p,
  };
});

import {
  resetTools,
  executeToolCall,
  getTool,
  READ_ONLY_TOOLS,
  SUB_AGENT_TOOLS,
  type AgentContext,
  type AgentToolCall,
} from '../src/agents/tools.js';
import {
  registerVisionTools,
  VISION_NOT_CONFIGURED_HINT,
} from '../src/agents/builtin-tools/vision-tools.js';

const makeCall = (name: string, args: Record<string, unknown>): AgentToolCall => ({
  id: `call_${name}`,
  name,
  arguments: args,
});

const makeContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  conversationId: 'conv_test',
  requestId: 'req_test',
  permissionMode: 'edit',
  ...overrides,
});

beforeEach(() => {
  resetTools();
  registerVisionTools();
  vi.clearAllMocks();
  mocks.config = { vision: { provider: 'openai', model: 'gpt-4o' } };
  mocks.createLLMProviderFor.mockReturnValue({
    provider: { chat: mocks.chat },
    model: 'gpt-4o',
    ok: true,
  });
  mocks.chat.mockResolvedValue({ content: '图中是一个酒馆的界面草图。' });
  mocks.readProjectImageDataUrl.mockReturnValue('data:image/png;base64,AAAA');
});

describe('识图工具 — 注册与权限分组', () => {
  it('两个工具均注册且归入 READ_ONLY_TOOLS（Ask/Edit 均可用）', () => {
    expect(getTool('list_project_images')).toBeDefined();
    expect(getTool('view_image')).toBeDefined();
    expect(READ_ONLY_TOOLS).toContain('list_project_images');
    expect(READ_ONLY_TOOLS).toContain('view_image');
  });

  it('两个工具均不进 SUB_AGENT_TOOLS（避免专家并发触发视觉 API）', () => {
    expect(SUB_AGENT_TOOLS).not.toContain('list_project_images');
    expect(SUB_AGENT_TOOLS).not.toContain('view_image');
  });

  it('专家子 Agent 调用被权限闸拦截', async () => {
    const result = await executeToolCall(
      makeCall('view_image', { path: 'assets/a.png' }),
      makeContext({ isSubAgent: true }),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it('view_image executionMode 为 sequential', () => {
    expect(getTool('view_image')?.executionMode).toBe('sequential');
  });
});

describe('list_project_images', () => {
  it('Ask 模式可用（只读）', async () => {
    mocks.listProjectImages.mockReturnValue([]);
    const result = await executeToolCall(
      makeCall('list_project_images', {}),
      makeContext({ permissionMode: 'ask' }),
    );
    expect(result.success).toBe(true);
  });

  it('未选择项目时返回友好错误', async () => {
    const result = await executeToolCall(
      makeCall('list_project_images', {}),
      makeContext({ projectId: null }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('没有选择项目');
    expect(mocks.listProjectImages).not.toHaveBeenCalled();
  });

  it('assets 无图片时返回提示', async () => {
    mocks.listProjectImages.mockReturnValue([]);
    const result = await executeToolCall(makeCall('list_project_images', {}), makeContext());
    expect(result.success).toBe(true);
    expect(result.content).toContain('没有图片');
  });

  it('列出图片并给出 view_image 后续指引', async () => {
    mocks.listProjectImages.mockReturnValue([
      {
        path: 'assets/chat_ab.png',
        name: 'chat_ab.png',
        mediaType: 'image/png',
        sizeBytes: 2048,
        modifiedAt: '2026-09-18T00:00:00.000Z',
      },
    ]);
    const result = await executeToolCall(makeCall('list_project_images', {}), makeContext());
    expect(result.success).toBe(true);
    expect(result.content).toContain('assets/chat_ab.png');
    expect(result.content).toContain('1 张图片');
    expect(result.content).toContain('view_image');
  });
});

describe('view_image — 配置与绑定（fail-closed）', () => {
  it('当前模型支持图片时优先使用当前模型，凭据失败也不尝试备用', async () => {
    mocks.config.llm = {
      provider: 'qwen',
      model: 'qwen-vl',
      model_capabilities: { 'qwen:qwen-vl': { supports_images: true } },
    };
    mocks.createLLMProviderFor.mockReturnValue({ provider: null, error: '凭据缺失' });
    const result = await executeToolCall(
      makeCall('view_image', { path: 'assets/a.png' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(mocks.createLLMProviderFor).toHaveBeenCalledExactlyOnceWith('qwen', 'qwen-vl', {
      required: true,
    });
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it('识图模型未配置时返回中文配置指引，不触碰视觉 API', async () => {
    mocks.config = { vision: { provider: '', model: '' } };
    const result = await executeToolCall(
      makeCall('view_image', { path: 'assets/a.png' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toBe(VISION_NOT_CONFIGURED_HINT);
    expect(mocks.readProjectImageDataUrl).not.toHaveBeenCalled();
    expect(mocks.createLLMProviderFor).not.toHaveBeenCalled();
  });

  it('凭据绑定失败（ok=false）直接报错，绝不回退文本模型', async () => {
    mocks.createLLMProviderFor.mockReturnValue({
      provider: null,
      model: undefined,
      ok: false,
      error: '识图模型的供应商凭据不完整，请先配置',
    });
    const result = await executeToolCall(
      makeCall('view_image', { path: 'assets/a.png' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('凭据不完整');
    expect(mocks.chat).not.toHaveBeenCalled();
  });
});

describe('view_image — 识别流程', () => {
  it('未选择项目时返回友好错误', async () => {
    const result = await executeToolCall(
      makeCall('view_image', { path: 'assets/a.png' }),
      makeContext({ projectId: null }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('没有选择项目');
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it('成功：以 activeImageDataUrls 调用视觉模型并回传识别文本', async () => {
    const result = await executeToolCall(
      makeCall('view_image', { path: 'assets/chat_ab.png' }),
      makeContext(),
    );
    expect(result.success).toBe(true);
    expect(result.content).toContain('图片识别结果');
    expect(result.content).toContain('assets/chat_ab.png');
    expect(result.content).toContain('gpt-4o');
    expect(result.content).toContain('酒馆的界面草图');

    expect(mocks.readProjectImageDataUrl).toHaveBeenCalledWith('proj_test', 'assets/chat_ab.png');
    expect(mocks.createLLMProviderFor).toHaveBeenCalledWith('openai', 'gpt-4o', { required: true });
    const [messages, options] = mocks.chat.mock.calls[0] as [
      Array<{ role: string; content: string; activeImageDataUrls?: string[] }>,
      Record<string, unknown>,
    ];
    expect(messages[0].role).toBe('user');
    expect(messages[0].activeImageDataUrls).toEqual(['data:image/png;base64,AAAA']);
    expect(messages[0].content).toContain('仔细识别这张图片');
    expect(options.model).toBe('gpt-4o');
    expect(options.signal).toBeUndefined();
  });

  it('question 参数透传到视觉提示词', async () => {
    const result = await executeToolCall(
      makeCall('view_image', { path: 'assets/a.png', question: '描述界面布局' }),
      makeContext(),
    );
    expect(result.success).toBe(true);
    const [messages] = mocks.chat.mock.calls[0] as Array<{
      content: string;
    }>[];
    expect(messages[0].content.startsWith('描述界面布局')).toBe(true);
  });

  it('复用当前 Agent 的 AbortSignal（可取消识别请求）', async () => {
    const controller = new AbortController();
    const [messagesArg, optionsArg] = [] as unknown[];
    void messagesArg;
    void optionsArg;
    mocks.chat.mockImplementation((_msgs: unknown, opts: { signal?: AbortSignal }) => {
      expect(opts.signal).toBe(controller.signal);
      return Promise.resolve({ content: 'ok' });
    });
    const result = await executeToolCall(
      makeCall('view_image', { path: 'assets/a.png' }),
      makeContext({ signal: controller.signal }),
    );
    expect(result.success).toBe(true);
  });

  it('图片读取失败透传中文错误（不触碰视觉 API）', async () => {
    const { ProjectImageError } = await import('../src/services/project-image.js');
    mocks.readProjectImageDataUrl.mockImplementation(() => {
      throw new ProjectImageError('图片不存在', 'IMAGE_NOT_FOUND');
    });
    const result = await executeToolCall(
      makeCall('view_image', { path: 'assets/ghost.png' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('图片不存在');
    expect(mocks.createLLMProviderFor).not.toHaveBeenCalled();
  });

  it('AbortError 取消时返回「已取消」', async () => {
    mocks.chat.mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const result = await executeToolCall(
      makeCall('view_image', { path: 'assets/a.png' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('已取消');
  });

  it('视觉模型返回空内容时返回明确错误', async () => {
    mocks.chat.mockResolvedValue({ content: '   ' });
    const result = await executeToolCall(
      makeCall('view_image', { path: 'assets/a.png' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('没有返回可识别的内容');
  });
});

describe('view_image — 参数校验', () => {
  it('path 为空被拒绝', async () => {
    const result = await executeToolCall(makeCall('view_image', { path: '' }), makeContext());
    expect(result.success).toBe(false);
    expect(result.content).toContain('参数错误');
    expect(mocks.chat).not.toHaveBeenCalled();
  });
});
