/**
 * 模型快速切换器测试
 *
 * 覆盖：
 *   - resolveProviderCredentials：vault 槽位优先 / 当前服务商回退顶层镜像 / 预设字段级兜底 /
 *     ollama 免 Key 判定 / custom 双凭据要求 / 未配置判定
 *   - applyModelSwitch：顶层镜像四字段更新 + vault 槽位同步 + 持久化 + LLM 单例重置（下一条消息生效）+
 *     未配置/未知供应商拒绝 + 其余 llm 字段不被破坏
 *   - parseModelsResponse：OpenAI 兼容格式解析 / 去重排序 / 非法格式抛错
 *   - fetchProviderModels：URL 规范化 / 鉴权头规则（auth 供应商带 Bearer、ollama 空 Key 不带）/
 *     HTTP 错误与超时的中文映射
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import {
  loadConfig,
  saveConfig,
  setDataPath,
  getConfig,
  type Config,
} from '../src/config/index.js';
import {
  applyModelSwitch,
  fetchProviderModels,
  getLLMProvider,
  parseModelsResponse,
  resolveProviderCredentials,
} from '../src/services/llm.js';

const makeTempDataDir = (): string => {
  const tmpDir = path.join(
    os.tmpdir(),
    `linggan-model-switch-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  fs.mkdirSync(tmpDir, { recursive: true });
  return tmpDir;
};

let tmpDir: string;

beforeEach(() => {
  delete process.env.LLM_API_KEY;
  delete process.env.LLM_BASE_URL;
  delete process.env.LLM_MODEL;
  tmpDir = makeTempDataDir();
  setDataPath(tmpDir);
});

afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('resolveProviderCredentials', () => {
  it('vault 槽位优先，且空字段按「当前生效服务商顶层 → 预设默认值」字段级兜底', () => {
    loadConfig();
    const config = getConfig();
    const configWithSlot = {
      ...config,
      llm: {
        ...config.llm,
        provider: 'deepseek',
        api_key: 'sk-top',
        base_url: 'https://custom.example.com/v1',
        model: 'top-model',
        providers: {
          deepseek: {
            api_key: 'sk-slot',
            base_url: 'https://slot.example.com/v1',
            model: 'slot-model',
          },
          zhipu: { api_key: 'sk-z', base_url: '', model: '' },
        },
      },
    };
    const deepseek = resolveProviderCredentials(configWithSlot as Config, 'deepseek');
    expect(deepseek).toEqual({
      configured: true,
      api_key: 'sk-slot',
      base_url: 'https://slot.example.com/v1',
      model: 'slot-model',
    });
    // zhipu 槽位 base_url/model 为空 → 非当前服务商 → 回退预设默认值
    const zhipu = resolveProviderCredentials(configWithSlot as Config, 'zhipu');
    expect(zhipu.api_key).toBe('sk-z');
    expect(zhipu.base_url).toBe('https://open.bigmodel.cn/api/paas/v4');
    expect(zhipu.model).toBe('glm-4.6');
    expect(zhipu.configured).toBe(true);
  });

  it('当前生效服务商无 vault 槽位时回退顶层镜像字段（兼容未迁移 vault 的存量配置）', () => {
    loadConfig();
    const config = getConfig();
    const legacy = {
      ...config,
      llm: {
        ...config.llm,
        provider: 'deepseek',
        api_key: 'sk-legacy',
        base_url: 'https://api.deepseek.com',
        model: 'legacy-model',
        providers: {},
      },
    };
    const resolved = resolveProviderCredentials(legacy as Config, 'deepseek');
    expect(resolved.configured).toBe(true);
    expect(resolved.api_key).toBe('sk-legacy');
    expect(resolved.model).toBe('legacy-model');
  });

  it('非当前生效且无 vault 槽位的服务商视为未配置', () => {
    loadConfig();
    const config = getConfig();
    const resolved = resolveProviderCredentials(config, 'qwen');
    expect(resolved.configured).toBe(false);
    expect(resolved.api_key).toBe('');
  });

  it('ollama 免鉴权：有槽位配置即视为已配置，无槽位且非当前视为未配置', () => {
    loadConfig();
    const config = getConfig();
    const withSlot = {
      ...config,
      llm: {
        ...config.llm,
        provider: 'deepseek',
        providers: {
          ollama: { api_key: '', base_url: 'http://localhost:11434/v1', model: 'qwen2.5:7b' },
        },
      },
    };
    expect(resolveProviderCredentials(withSlot as Config, 'ollama').configured).toBe(true);
    expect(resolveProviderCredentials(config, 'ollama').configured).toBe(false);
  });

  it('custom 服务商必须同时具备 API Key 与 Base URL', () => {
    loadConfig();
    const config = getConfig();
    const onlyKey = {
      ...config,
      llm: {
        ...config.llm,
        provider: 'deepseek',
        providers: { custom: { api_key: 'sk-c', base_url: '', model: '' } },
      },
    };
    expect(resolveProviderCredentials(onlyKey as Config, 'custom').configured).toBe(false);
    const complete = {
      ...onlyKey,
      llm: {
        ...onlyKey.llm,
        providers: {
          custom: { api_key: 'sk-c', base_url: 'https://my-proxy.example.com/v1', model: 'm' },
        },
      },
    };
    expect(resolveProviderCredentials(complete as Config, 'custom').configured).toBe(true);
  });
});

describe('applyModelSwitch', () => {
  beforeEach(() => {
    // 深度准备：deepseek（当前生效，temperature=0.5 用于验证不被切换破坏）+ zhipu（已配置）+ qwen（未配置）
    loadConfig();
    const base = getConfig().llm;
    saveConfig({
      llm: {
        ...base,
        provider: 'deepseek',
        api_key: 'sk-ds',
        base_url: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        temperature: 0.5,
        providers: {
          deepseek: {
            api_key: 'sk-ds',
            base_url: 'https://api.deepseek.com',
            model: 'deepseek-chat',
          },
          zhipu: {
            api_key: 'sk-z',
            base_url: 'https://open.bigmodel.cn/api/paas/v4',
            model: 'glm-4.6',
          },
        },
      },
    });
  });

  it('切换成功：顶层镜像四字段更新 + vault 槽位记住新模型 + 其余字段不受影响', () => {
    const result = applyModelSwitch('zhipu', 'glm-4-flash');
    expect(result.success).toBe(true);
    expect(result.provider).toBe('zhipu');
    expect(result.model).toBe('glm-4-flash');

    const cfg = getConfig();
    expect(cfg.llm.provider).toBe('zhipu');
    expect(cfg.llm.api_key).toBe('sk-z');
    expect(cfg.llm.base_url).toBe('https://open.bigmodel.cn/api/paas/v4');
    expect(cfg.llm.model).toBe('glm-4-flash');
    // 槽位同步记住最后使用的模型
    expect(cfg.llm.providers.zhipu.model).toBe('glm-4-flash');
    // 其他服务商槽位与无关字段不受影响
    expect(cfg.llm.providers.deepseek.model).toBe('deepseek-chat');
    expect(cfg.llm.temperature).toBe(0.5);
  });

  it('切换持久化到 config.yaml（重新 loadConfig 后仍生效）', () => {
    applyModelSwitch('zhipu', 'glm-4-flash');
    const fromDisk = loadConfig();
    expect(fromDisk.llm.provider).toBe('zhipu');
    expect(fromDisk.llm.model).toBe('glm-4-flash');
    expect(fromDisk.llm.api_key).toBe('sk-z');
  });

  it('切换后 LLM 单例被重置，下一次 getLLMProvider 使用新模型（下一条消息即刻生效）', () => {
    // 先制造一个旧实例
    void getLLMProvider();
    applyModelSwitch('zhipu', 'glm-4-flash');
    const provider = getLLMProvider();
    const providerConfig = (provider as unknown as { config: { model: string; api_key: string } })
      .config;
    expect(providerConfig.model).toBe('glm-4-flash');
    expect(providerConfig.api_key).toBe('sk-z');
  });

  it('未配置的服务商被拒绝（NOT_CONFIGURED）', () => {
    const result = applyModelSwitch('qwen');
    expect(result.success).toBe(false);
    expect(result.code).toBe('NOT_CONFIGURED');
    // 拒绝后当前生效配置不变
    expect(getConfig().llm.provider).toBe('deepseek');
  });

  it('未知供应商被拒绝', () => {
    const result = applyModelSwitch('nonexistent-provider');
    expect(result.success).toBe(false);
  });

  it('省略 model 参数时使用该供应商已记录的模型', () => {
    const result = applyModelSwitch('zhipu');
    expect(result.success).toBe(true);
    expect(result.model).toBe('glm-4.6');
  });

  it('规格联动：切换到可识别模型时同步写入 context_window / max_tokens（glm-5.3-flash → 1M/131072）', () => {
    const result = applyModelSwitch('zhipu', 'glm-5.3-flash');
    expect(result.success).toBe(true);
    expect(result.contextWindow).toBe(1_000_000);
    expect(result.maxOutputTokens).toBe(131_072);

    const cfg = getConfig();
    expect(cfg.llm.context_window).toBe(1_000_000);
    expect(cfg.llm.max_tokens).toBe(131_072);
  });

  it('规格联动：切换到 DeepSeek V4（1M 窗口 / 384K 输出）', () => {
    const result = applyModelSwitch('deepseek', 'deepseek-v4-flash');
    expect(result.success).toBe(true);
    expect(result.contextWindow).toBe(1_000_000);
    expect(result.maxOutputTokens).toBe(393_216);

    const cfg = getConfig();
    expect(cfg.llm.context_window).toBe(1_000_000);
    expect(cfg.llm.max_tokens).toBe(393_216);
  });

  it('规格联动：切换回小窗口模型（glm-4.6 → 128K）时窗口同步收缩，防止旧大窗口配置撑爆 API', () => {
    applyModelSwitch('zhipu', 'glm-5.3-flash');
    expect(getConfig().llm.context_window).toBe(1_000_000);

    const result = applyModelSwitch('zhipu', 'glm-4.6');
    expect(result.contextWindow).toBe(131_072);
    expect(getConfig().llm.context_window).toBe(131_072);
  });

  it('规格联动：无法识别的模型保持现有 context_window / max_tokens 不动（不盲改）', () => {
    applyModelSwitch('zhipu', 'glm-5.3-flash');
    const before = { window: getConfig().llm.context_window, tokens: getConfig().llm.max_tokens };

    // 未配置规格的模型名（如火山方舟 ep- 接入点形式经 custom 供应商）
    const result = applyModelSwitch('deepseek', 'ep-20260908-test-12345');
    expect(result.success).toBe(true);
    expect(result.contextWindow).toBeUndefined();
    expect(result.maxOutputTokens).toBeUndefined();
    expect(getConfig().llm.context_window).toBe(before.window);
    expect(getConfig().llm.max_tokens).toBe(before.tokens);
  });
});

describe('parseModelsResponse', () => {
  it('解析 OpenAI 兼容格式并去重排序，忽略空值与非法条目', () => {
    const models = parseModelsResponse({
      data: [{ id: 'b-model' }, { id: 'a-model' }, { id: 'a-model' }, { id: '' }, {}, null],
    });
    expect(models).toEqual(['a-model', 'b-model']);
  });

  it('兼容 data 数组直接为字符串列表的响应', () => {
    expect(parseModelsResponse({ data: ['y', 'x'] })).toEqual(['x', 'y']);
  });

  it('空列表返回空数组', () => {
    expect(parseModelsResponse({ data: [] })).toEqual([]);
  });

  it('缺少 data 数组时抛错', () => {
    expect(() => parseModelsResponse({ models: [] })).toThrow();
    expect(() => parseModelsResponse(null)).toThrow();
  });
});

describe('fetchProviderModels', () => {
  it('URL 规范化（去尾斜杠）+ 鉴权供应商携带 Bearer 头', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'm2' }, { id: 'm1' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const models = await fetchProviderModels({
      provider: 'xai',
      base_url: 'https://api.x.ai/v1/',
      api_key: 'sk-x',
    });

    expect(models).toEqual(['m1', 'm2']);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.x.ai/v1/models');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer sk-x');
  });

  it('ollama 无 Key 时不携带 Authorization 头', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'qwen2.5:7b' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await fetchProviderModels({
      provider: 'ollama',
      base_url: 'http://localhost:11434/v1',
      api_key: '',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)['Authorization']).toBeUndefined();
  });

  it('401 映射为 Key 无效的中文提示', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        text: async () => 'bad key',
      }),
    );
    await expect(
      fetchProviderModels({
        provider: 'deepseek',
        base_url: 'https://api.deepseek.com',
        api_key: 'bad',
      }),
    ).rejects.toThrow('API Key 无效或未授权');
  });

  it('404 映射为不支持模型列表接口的中文提示', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: async () => '',
      }),
    );
    await expect(
      fetchProviderModels({
        provider: 'doubao',
        base_url: 'https://ark.example.com/api/v3',
        api_key: 'k',
      }),
    ).rejects.toThrow('不支持模型列表接口');
  });

  it('超时（TimeoutError）映射为网络超时提示', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValue(
          new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
        ),
    );
    await expect(
      fetchProviderModels({
        provider: 'deepseek',
        base_url: 'https://api.deepseek.com',
        api_key: 'k',
      }),
    ).rejects.toThrow('获取模型列表超时');
  });
});
