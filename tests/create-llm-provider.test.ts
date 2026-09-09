/**
 * createLLMProviderFor 单元测试（专家级模型绑定工厂）
 *
 * 覆盖面：
 * - 三大失败分支：未知供应商 / 凭据不完整 / 缺少模型名
 * - 凭据解析优先级：vault 槽位 > isActive 顶层镜像 > 预设默认
 * - ollama 免鉴权与 custom 强制 Key+BaseURL 的差异化校验
 * - 工厂语义：每次返回独立实例（非单例）
 *
 * mock 面：仅 config（受控配置对象）与 logger；providers.js 预设表走真实值，
 * 保证断言依赖的是生产环境的供应商注册表而非测试镜像。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createLLMProviderFor, type LLMProvider } from '../src/services/llm.js';

// ============================================================================
// 共享 mock 状态：受控 config 对象（vi.hoisted 保证 vi.mock 工厂能引用）
// ============================================================================
const mocks = vi.hoisted(() => {
  /** 受控的应用配置对象，beforeEach 中重置，用例内按需修改 */
  const config = {
    llm: {
      provider: 'deepseek' as string,
      api_key: '',
      base_url: '',
      model: '',
      temperature: 0.7,
      max_tokens: 8000,
      context_window: 256000,
      context_reserve_ratio: 0.25,
      providers: {} as Record<string, { api_key?: string; base_url?: string; model?: string }>,
    },
  };
  return { config };
});

// config：工厂凭据解析与 LLMProvider 构造的唯一外部依赖
vi.mock('../src/config/index.js', () => ({
  getConfig: () => mocks.config,
  saveConfig: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** 读取 LLMProvider 实例内部的连接配置（config 为 private，测试用括号记法穿透） */
const providerConfigOf = (
  provider: LLMProvider,
): {
  provider: string;
  api_key: string;
  base_url: string;
  model: string;
} =>
  (
    provider as unknown as {
      config: { provider: string; api_key: string; base_url: string; model: string };
    }
  ).config;

describe('createLLMProviderFor', () => {
  beforeEach(() => {
    // 重置受控配置：默认主模型 deepseek 但顶层凭据为空，槽位池清空
    mocks.config.llm.provider = 'deepseek';
    mocks.config.llm.api_key = '';
    mocks.config.llm.base_url = '';
    mocks.config.llm.model = '';
    mocks.config.llm.providers = {};
  });

  it('未知供应商返回 ok=false', () => {
    const result = createLLMProviderFor('not-a-provider');
    expect(result.ok).toBe(false);
    expect(result.provider).toBeNull();
    expect(result.model).toBeUndefined();
  });

  it('空字符串供应商返回 ok=false', () => {
    const result = createLLMProviderFor('');
    expect(result.ok).toBe(false);
    expect(result.provider).toBeNull();
  });

  it('凭据缺失回退（主模型 deepseek 但顶层未填 Key）', () => {
    // isActive=true 但顶层 api_key 为空 → 鉴权供应商 configured=false
    const result = createLLMProviderFor('deepseek');
    expect(result.ok).toBe(false);
    expect(result.provider).toBeNull();
  });

  it('当前生效供应商走顶层镜像兜底（无槽位时）', () => {
    mocks.config.llm.provider = 'deepseek';
    mocks.config.llm.api_key = 'sk-main';
    mocks.config.llm.base_url = 'https://api.deepseek.com';
    mocks.config.llm.model = 'deepseek-chat';

    const result = createLLMProviderFor('deepseek');
    expect(result.ok).toBe(true);
    expect(result.model).toBe('deepseek-chat');
    expect(result.provider).not.toBeNull();
    expect(providerConfigOf(result.provider!)).toMatchObject({
      provider: 'deepseek',
      api_key: 'sk-main',
      base_url: 'https://api.deepseek.com',
      model: 'deepseek-chat',
    });
  });

  it('槽位凭据优先于顶层镜像（非当前生效供应商）', () => {
    mocks.config.llm.provider = 'zhipu'; // deepseek 非 active，顶层镜像不参与
    mocks.config.llm.providers.deepseek = {
      api_key: 'sk-slot',
      base_url: 'https://slot.example.com',
      model: 'slot-model',
    };

    const result = createLLMProviderFor('deepseek');
    expect(result.ok).toBe(true);
    expect(providerConfigOf(result.provider!)).toMatchObject({
      provider: 'deepseek',
      api_key: 'sk-slot',
      base_url: 'https://slot.example.com',
      model: 'slot-model',
    });
    // temperature/max_tokens 沿用全局配置（构造函数填充，工厂仅覆盖四项连接字段）
    const cfg = providerConfigOf(result.provider!) as Record<string, unknown>;
    expect(cfg.temperature).toBe(0.7);
    expect(cfg.max_tokens).toBe(8000);
  });

  it('显式 model 覆盖槽位记忆的模型', () => {
    mocks.config.llm.providers.openrouter = {
      api_key: 'sk-or',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'slot-model',
    };

    const result = createLLMProviderFor('openrouter', 'override-model');
    expect(result.ok).toBe(true);
    expect(result.model).toBe('override-model');
    expect(providerConfigOf(result.provider!).model).toBe('override-model');
  });

  it('不传 model 时使用槽位记忆的模型（模型切换器写入）', () => {
    mocks.config.llm.providers.openrouter = {
      api_key: 'sk-or',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'slot-model',
    };

    const result = createLLMProviderFor('openrouter');
    expect(result.ok).toBe(true);
    expect(result.model).toBe('slot-model');
  });

  it('空白字符串 model 视同未传（trim 后回退槽位/预设）', () => {
    mocks.config.llm.providers.openrouter = {
      api_key: 'sk-or',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'slot-model',
    };

    const result = createLLMProviderFor('openrouter', '   ');
    expect(result.ok).toBe(true);
    expect(result.model).toBe('slot-model');
  });

  it('ollama 免鉴权：槽位 base_url 非空即视为已配置，api_key 为空', () => {
    mocks.config.llm.providers.ollama = {
      base_url: 'http://192.168.1.5:11434/v1',
    };

    const result = createLLMProviderFor('ollama');
    expect(result.ok).toBe(true);
    // 模型名缺省时兜底到预设默认
    expect(result.model).toBe('qwen2.5:7b');
    expect(providerConfigOf(result.provider!)).toMatchObject({
      provider: 'ollama',
      api_key: '',
      base_url: 'http://192.168.1.5:11434/v1',
    });
  });

  it('custom 缺 Base URL 返回 ok=false（预设双空无法兜底）', () => {
    mocks.config.llm.providers.custom = { api_key: 'sk-x' };

    const result = createLLMProviderFor('custom');
    expect(result.ok).toBe(false);
    expect(result.provider).toBeNull();
  });

  it('custom 有 Key+BaseURL 但无模型名返回 ok=false（缺模型名分支）', () => {
    // custom 预设 defaultModel 为空，槽位也未记模型 → configured=true 但 nextModel 为空
    mocks.config.llm.providers.custom = {
      api_key: 'sk-x',
      base_url: 'https://my.api.com/v1',
    };

    const result = createLLMProviderFor('custom');
    expect(result.ok).toBe(false);
    expect(result.provider).toBeNull();
  });

  it('custom 凭据齐全 + 显式 model 成功构建', () => {
    mocks.config.llm.providers.custom = {
      api_key: 'sk-x',
      base_url: 'https://my.api.com/v1',
    };

    const result = createLLMProviderFor('custom', 'my-model');
    expect(result.ok).toBe(true);
    expect(result.model).toBe('my-model');
    expect(providerConfigOf(result.provider!)).toMatchObject({
      provider: 'custom',
      api_key: 'sk-x',
      base_url: 'https://my.api.com/v1',
      model: 'my-model',
    });
  });

  it('每次调用返回独立新实例（工厂语义，非单例）', () => {
    mocks.config.llm.providers.openrouter = {
      api_key: 'sk-or',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'slot-model',
    };

    const first = createLLMProviderFor('openrouter');
    const second = createLLMProviderFor('openrouter');
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.provider).not.toBe(second.provider);
    // 实例独立但解析出的配置一致
    expect(providerConfigOf(first.provider!)).toEqual(providerConfigOf(second.provider!));
  });
});
