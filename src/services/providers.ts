/**
 * LLM Provider 预设注册表。
 *
 * 所有 Provider 均通过 OpenAI 兼容协议（/chat/completions）通信，
 * 差异点集中在：是否需要鉴权、默认 base_url、默认模型、获取 API Key 的入口。
 *
 * 新增 Provider 时只需在此处追加预设，无需改动 LLMProvider 适配层。
 */

export type ProviderType = 'deepseek' | 'openai' | 'ollama' | 'custom';

export interface ProviderPreset {
  /** 是否需要 API Key 鉴权（Ollama 本地部署为 false） */
  requiresAuth: boolean;
  /** 默认 Base URL（OpenAI 兼容端点的根路径，不含 /chat/completions） */
  defaultBaseUrl: string;
  /** 默认模型名称 */
  defaultModel: string;
  /** 获取 API Key 的外部链接（用于 UI 跳转，可选） */
  apiKeyUrl?: string;
  /** UI 显示名称 */
  label: string;
  /** 简短描述（用于 UI 提示） */
  description: string;
}

export const PROVIDER_PRESETS: Record<ProviderType, ProviderPreset> = {
  deepseek: {
    requiresAuth: true,
    defaultBaseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    apiKeyUrl: 'https://platform.deepseek.com/api_keys',
    label: 'DeepSeek',
    description: '推荐，首充 10 元可用数月，性价比高',
  },
  openai: {
    requiresAuth: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    apiKeyUrl: 'https://platform.openai.com/api-keys',
    label: 'OpenAI',
    description: '官方协议，兼容所有 OpenAI 兼容服务',
  },
  ollama: {
    requiresAuth: false,
    defaultBaseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen2.5:7b',
    label: 'Ollama（本地）',
    description: '本地部署，无需联网，需先安装 Ollama 并拉取模型',
  },
  custom: {
    requiresAuth: true,
    defaultBaseUrl: '',
    defaultModel: '',
    label: '自定义',
    description: '手动填写所有参数，适用于其他 OpenAI 兼容服务',
  },
};

/**
 * 判断指定 Provider 是否需要鉴权。
 * 未知 Provider 一律按需要鉴权处理（安全默认）。
 */
export const isAuthProvider = (provider: string): boolean => {
  return PROVIDER_PRESETS[provider as ProviderType]?.requiresAuth ?? true;
};

/**
 * 获取 Provider 预设。未知 Provider 返回 custom 预设。
 */
export const getProviderPreset = (provider: string): ProviderPreset => {
  return PROVIDER_PRESETS[provider as ProviderType] ?? PROVIDER_PRESETS.custom;
};

/**
 * 判断是否为合法的 Provider 类型。
 */
export const isValidProvider = (provider: string): provider is ProviderType => {
  return provider in PROVIDER_PRESETS;
};
