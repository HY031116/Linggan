import { describe, it, expect } from 'vitest';
import {
  PROVIDER_PRESETS,
  isAuthProvider,
  getProviderPreset,
  isValidProvider,
  resolveModelSpec,
} from '../src/services/providers.js';
import type { ProviderType } from '../src/services/providers.js';

// ============================================================================
// isAuthProvider — 鉴权判断
// ============================================================================

describe('isAuthProvider', () => {
  it('deepseek 需要鉴权', () => {
    expect(isAuthProvider('deepseek')).toBe(true);
  });

  it('openai 需要鉴权', () => {
    expect(isAuthProvider('openai')).toBe(true);
  });

  it('ollama 不需要鉴权', () => {
    expect(isAuthProvider('ollama')).toBe(false);
  });

  it('custom 需要鉴权（安全默认）', () => {
    expect(isAuthProvider('custom')).toBe(true);
  });

  it('未知 provider 按需要鉴权处理（安全默认）', () => {
    expect(isAuthProvider('unknown_provider')).toBe(true);
  });

  it('空字符串按需要鉴权处理', () => {
    expect(isAuthProvider('')).toBe(true);
  });
});

// ============================================================================
// getProviderPreset — 预设获取
// ============================================================================

describe('getProviderPreset', () => {
  it('返回 deepseek 预设', () => {
    const preset = getProviderPreset('deepseek');
    expect(preset.label).toBe('DeepSeek');
    expect(preset.requiresAuth).toBe(true);
    expect(preset.defaultBaseUrl).toBe('https://api.deepseek.com');
    expect(preset.defaultModel).toBe('deepseek-chat');
    expect(preset.apiKeyUrl).toBeDefined();
  });

  it('返回 openai 预设', () => {
    const preset = getProviderPreset('openai');
    expect(preset.label).toBe('OpenAI');
    expect(preset.requiresAuth).toBe(true);
    expect(preset.defaultBaseUrl).toBe('https://api.openai.com/v1');
    expect(preset.defaultModel).toBe('gpt-4o-mini');
  });

  it('返回 ollama 预设', () => {
    const preset = getProviderPreset('ollama');
    expect(preset.label).toBe('Ollama（本地）');
    expect(preset.requiresAuth).toBe(false);
    expect(preset.defaultBaseUrl).toBe('http://localhost:11434/v1');
    expect(preset.defaultModel).toBe('qwen2.5:7b');
    expect(preset.apiKeyUrl).toBeUndefined();
  });

  it('返回 custom 预设', () => {
    const preset = getProviderPreset('custom');
    expect(preset.label).toBe('自定义');
    expect(preset.requiresAuth).toBe(true);
    expect(preset.defaultBaseUrl).toBe('');
    expect(preset.defaultModel).toBe('');
  });

  it('返回 zhipu 预设（新增国内服务商代表）', () => {
    const preset = getProviderPreset('zhipu');
    expect(preset.label).toBe('智谱 GLM');
    expect(preset.requiresAuth).toBe(true);
    expect(preset.defaultBaseUrl).toBe('https://open.bigmodel.cn/api/paas/v4');
    expect(preset.defaultModel).toBe('glm-4.6');
    expect(preset.apiKeyUrl).toBeDefined();
  });

  it('未知 provider 返回 custom 预设作为 fallback', () => {
    const preset = getProviderPreset('nonexistent');
    expect(preset.label).toBe('自定义');
  });
});

// ============================================================================
// isValidProvider — 合法性检查
// ============================================================================

describe('isValidProvider', () => {
  const validProviders: ProviderType[] = [
    'deepseek',
    'zhipu',
    'moonshot',
    'qwen',
    'doubao',
    'siliconflow',
    'openai',
    'gemini',
    'xai',
    'openrouter',
    'ollama',
    'custom',
  ];

  it.each(validProviders)('"%s" 是合法 provider', (provider) => {
    expect(isValidProvider(provider)).toBe(true);
  });

  it('未知字符串不是合法 provider', () => {
    expect(isValidProvider('unknown')).toBe(false);
  });

  it('空字符串不是合法 provider', () => {
    expect(isValidProvider('')).toBe(false);
  });
});

// ============================================================================
// PROVIDER_PRESETS — 预设注册表不变式
// ============================================================================

describe('PROVIDER_PRESETS 注册表不变式', () => {
  it('包含 12 种 provider', () => {
    expect(Object.keys(PROVIDER_PRESETS)).toHaveLength(12);
  });

  it('所有预设都有 label 字段', () => {
    for (const preset of Object.values(PROVIDER_PRESETS)) {
      expect(preset.label).toBeTruthy();
      expect(typeof preset.label).toBe('string');
    }
  });

  it('所有预设都有 description 字段', () => {
    for (const preset of Object.values(PROVIDER_PRESETS)) {
      expect(preset.description).toBeTruthy();
      expect(typeof preset.description).toBe('string');
    }
  });

  it('所有预设都有 defaultBaseUrl 字段', () => {
    for (const preset of Object.values(PROVIDER_PRESETS)) {
      expect(typeof preset.defaultBaseUrl).toBe('string');
    }
  });

  it('所有预设都有 defaultModel 字段', () => {
    for (const preset of Object.values(PROVIDER_PRESETS)) {
      expect(typeof preset.defaultModel).toBe('string');
    }
  });

  it('只有 ollama 的 requiresAuth 为 false', () => {
    for (const [key, preset] of Object.entries(PROVIDER_PRESETS)) {
      if (key === 'ollama') {
        expect(preset.requiresAuth).toBe(false);
      } else {
        expect(preset.requiresAuth).toBe(true);
      }
    }
  });

  it('除 ollama/custom 外都有 apiKeyUrl', () => {
    for (const [key, preset] of Object.entries(PROVIDER_PRESETS)) {
      if (key === 'ollama' || key === 'custom') {
        expect(preset.apiKeyUrl).toBeUndefined();
      } else {
        expect(preset.apiKeyUrl).toBeDefined();
      }
    }
  });

  it('所有 defaultBaseUrl 为合法 http(s) URL 或空字符串（custom）', () => {
    for (const preset of Object.values(PROVIDER_PRESETS)) {
      if (preset.defaultBaseUrl === '') continue;
      expect(preset.defaultBaseUrl.startsWith('http')).toBe(true);
      expect(() => new URL(preset.defaultBaseUrl)).not.toThrow();
    }
  });
});

// ============================================================================
// resolveModelSpec — 模型规格解析（context_window / max_tokens 联动的数据源）
// ============================================================================

describe('resolveModelSpec', () => {
  it('智谱 GLM-5 系列：1M 窗口 / 131072 输出（含 glm-5.3-flash）', () => {
    const spec = resolveModelSpec('zhipu', 'glm-5.3-flash');
    expect(spec).toEqual({ contextWindow: 1_000_000, maxOutputTokens: 131_072 });
    expect(resolveModelSpec('zhipu', 'glm-5.3')?.contextWindow).toBe(1_000_000);
    expect(resolveModelSpec('zhipu', 'glm-5.2')?.contextWindow).toBe(1_000_000);
  });

  it('长前缀优先：glm-4.6 命中专属条目而非 glm-4 泛化条目', () => {
    // 两者窗口相同但 maxOutputTokens 不同（131072），用 glm-4.5（96K 输出）验证优先级
    expect(resolveModelSpec('zhipu', 'glm-4.5')?.maxOutputTokens).toBe(98_304);
    expect(resolveModelSpec('zhipu', 'glm-4-flash')?.contextWindow).toBe(131_072);
  });

  it('DeepSeek V4 系列：1M 窗口 / 393216 输出', () => {
    expect(resolveModelSpec('deepseek', 'deepseek-v4-flash')).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 393_216,
    });
    expect(resolveModelSpec('deepseek', 'deepseek-v4-pro')?.contextWindow).toBe(1_000_000);
  });

  it('DeepSeek 旧模型名：deepseek-chat 为 128K 窗口', () => {
    expect(resolveModelSpec('deepseek', 'deepseek-chat')).toEqual({
      contextWindow: 131_072,
      maxOutputTokens: 8_192,
    });
  });

  it('后缀规则兜底：-32k / -128k / -1m 解析为对应窗口', () => {
    expect(resolveModelSpec('doubao', 'doubao-pro-32k')?.contextWindow).toBe(32_768);
    expect(resolveModelSpec('custom', 'my-model-128k')?.contextWindow).toBe(128_000);
    expect(resolveModelSpec('custom', 'my-model-1m')?.contextWindow).toBe(1_000_000);
  });

  it('后缀规则的输出上限取窗口 1/4（无官方数据时的保守值）', () => {
    const spec = resolveModelSpec('custom', 'my-model-128k');
    expect(spec?.maxOutputTokens).toBe(32_000);
  });

  it('未识别的模型名返回 undefined（调用方保持配置不动）', () => {
    expect(resolveModelSpec('custom', 'ep-20240903144450-abcde')).toBeUndefined();
    expect(resolveModelSpec('ollama', 'qwen2.5:7b')).toBeUndefined();
  });

  it('空模型名返回 undefined', () => {
    expect(resolveModelSpec('zhipu', '')).toBeUndefined();
    expect(resolveModelSpec('zhipu', '  ')).toBeUndefined();
  });

  it('模型名大小写不敏感（后缀规则与前缀匹配均统一小写）', () => {
    expect(resolveModelSpec('zhipu', 'GLM-5.3-Flash')?.contextWindow).toBe(1_000_000);
    expect(resolveModelSpec('custom', 'Model-32K')?.contextWindow).toBe(32_000);
  });

  it('规格表所有条目的窗口与输出上限为正整数', () => {
    for (const provider of [
      'zhipu',
      'deepseek',
      'moonshot',
      'qwen',
      'doubao',
      'openai',
      'gemini',
      'xai',
      'siliconflow',
    ] as ProviderType[]) {
      for (const model of [
        'glm-5.3',
        'deepseek-v4-flash',
        'kimi-k2',
        'qwen-plus',
        'doubao-pro-32k',
        'gpt-4o',
        'gemini-2.5-flash',
        'grok-4',
        'deepseek-ai/deepseek-v4',
      ]) {
        const spec = resolveModelSpec(provider, model);
        if (spec) {
          expect(Number.isInteger(spec.contextWindow)).toBe(true);
          expect(spec.contextWindow).toBeGreaterThan(0);
          expect(Number.isInteger(spec.maxOutputTokens)).toBe(true);
          expect(spec.maxOutputTokens).toBeGreaterThan(0);
          // 输出上限不超过窗口（物理约束）
          expect(spec.maxOutputTokens).toBeLessThanOrEqual(spec.contextWindow);
        }
      }
    }
  });
});
