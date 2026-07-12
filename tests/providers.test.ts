import { describe, it, expect } from 'vitest';
import {
  PROVIDER_PRESETS,
  isAuthProvider,
  getProviderPreset,
  isValidProvider,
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

  it('未知 provider 返回 custom 预设作为 fallback', () => {
    const preset = getProviderPreset('nonexistent');
    expect(preset.label).toBe('自定义');
  });
});

// ============================================================================
// isValidProvider — 合法性检查
// ============================================================================

describe('isValidProvider', () => {
  const validProviders: ProviderType[] = ['deepseek', 'openai', 'ollama', 'custom'];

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
  it('包含 4 种 provider', () => {
    expect(Object.keys(PROVIDER_PRESETS)).toHaveLength(4);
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

  it('deepseek 和 openai 有 apiKeyUrl，ollama 和 custom 没有', () => {
    expect(PROVIDER_PRESETS.deepseek.apiKeyUrl).toBeDefined();
    expect(PROVIDER_PRESETS.openai.apiKeyUrl).toBeDefined();
    expect(PROVIDER_PRESETS.ollama.apiKeyUrl).toBeUndefined();
    expect(PROVIDER_PRESETS.custom.apiKeyUrl).toBeUndefined();
  });
});
