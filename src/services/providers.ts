/**
 * LLM Provider 预设注册表。
 *
 * 所有 Provider 均通过 OpenAI 兼容协议（/chat/completions）通信，
 * 差异点集中在：是否需要鉴权、默认 base_url、默认模型、获取 API Key 的入口。
 *
 * 新增 Provider 时只需在此处追加预设，无需改动 LLMProvider 适配层。
 */

export type ProviderType =
  | 'deepseek'
  | 'zhipu'
  | 'moonshot'
  | 'qwen'
  | 'doubao'
  | 'siliconflow'
  | 'openai'
  | 'gemini'
  | 'xai'
  | 'openrouter'
  | 'ollama'
  | 'custom';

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

/** 模型规格：上下文窗口与单次输出上限（token），用于切换模型时自动联动配置 */
export interface ModelSpec {
  /** 上下文窗口（输入 + 输出总容量） */
  contextWindow: number;
  /** 单次输出上限（API 的 max_tokens 参数合法最大值） */
  maxOutputTokens: number;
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
  zhipu: {
    requiresAuth: true,
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.6',
    apiKeyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    label: '智谱 GLM',
    description: '国内直连，GLM 系列模型，新用户有免费额度',
  },
  moonshot: {
    requiresAuth: true,
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0905-preview',
    apiKeyUrl: 'https://platform.moonshot.cn/console/api-keys',
    label: 'Kimi（月之暗面）',
    description: 'Kimi 系列模型，长上下文能力强',
  },
  qwen: {
    requiresAuth: true,
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    apiKeyUrl: 'https://bailian.console.aliyun.com/',
    label: '通义千问 Qwen',
    description: '阿里云百炼，qwen 系列模型，需先开通百炼服务',
  },
  doubao: {
    requiresAuth: true,
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-pro-32k',
    apiKeyUrl: 'https://console.volcengine.com/ark',
    label: '豆包（火山方舟）',
    description: '火山方舟，模型名可换成推理接入点 ID（ep- 开头）',
  },
  siliconflow: {
    requiresAuth: true,
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    apiKeyUrl: 'https://cloud.siliconflow.cn/account/ak',
    label: '硅基流动 SiliconFlow',
    description: '国内聚合平台，托管 DeepSeek/Qwen 等开源模型，注册送额度',
  },
  openai: {
    requiresAuth: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    apiKeyUrl: 'https://platform.openai.com/api-keys',
    label: 'OpenAI',
    description: '官方协议，兼容所有 OpenAI 兼容服务',
  },
  gemini: {
    requiresAuth: true,
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    defaultModel: 'gemini-2.5-flash',
    apiKeyUrl: 'https://aistudio.google.com/apikey',
    label: 'Google Gemini',
    description: 'Gemini 官方 OpenAI 兼容端点，国内使用需代理',
  },
  xai: {
    requiresAuth: true,
    defaultBaseUrl: 'https://api.x.ai/v1',
    defaultModel: 'grok-4',
    apiKeyUrl: 'https://console.x.ai',
    label: 'xAI Grok',
    description: 'Grok 系列模型，国内使用需代理',
  },
  openrouter: {
    requiresAuth: true,
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    apiKeyUrl: 'https://openrouter.ai/settings/keys',
    label: 'OpenRouter',
    description: '国际聚合平台，一个 Key 调用多家模型，国内使用需代理',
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

/**
 * 内置常见模型规格表（context_window / max_output_tokens）。
 *
 * 数据来源（2026-09 核对各厂商官方文档）：
 * - 智谱 GLM-5.x 系列：1M 窗口 / 131072 输出；GLM-4.6：128K / 131072；GLM-4.5：128K / 96K
 * - DeepSeek V4 系列：1M / 393216（384K）；V3 系列（deepseek-chat/reasoner 旧名）：128K / 8K
 * - Kimi k2：256K / 8K；qwen-plus：128K / 8K；doubao-pro-32k：32K / 32K
 * - OpenAI gpt-4o / gpt-4o-mini：128K / 16384；gemini-2.5-flash：1M / 65536
 *
 * 表按「前缀 → 规格」组织（前缀匹配，长前缀优先），覆盖厂商主力模型；
 * 未命中的模型走名称后缀规则（32k/128k/1m 等）兜底，仍无法识别返回 undefined（不盲改配置）。
 */
const MODEL_SPECS: Array<{ provider: ProviderType | '*'; prefix: string; spec: ModelSpec }> = [
  // ---- 智谱 GLM ----
  {
    provider: 'zhipu',
    prefix: 'glm-5',
    spec: { contextWindow: 1_000_000, maxOutputTokens: 131_072 },
  },
  {
    provider: 'zhipu',
    prefix: 'glm-4.6',
    spec: { contextWindow: 131_072, maxOutputTokens: 131_072 },
  },
  {
    provider: 'zhipu',
    prefix: 'glm-4.5',
    spec: { contextWindow: 131_072, maxOutputTokens: 98_304 },
  },
  {
    provider: 'zhipu',
    prefix: 'glm-4',
    spec: { contextWindow: 131_072, maxOutputTokens: 131_072 },
  },
  // ---- DeepSeek ----
  {
    provider: 'deepseek',
    prefix: 'deepseek-v4',
    spec: { contextWindow: 1_000_000, maxOutputTokens: 393_216 },
  },
  {
    provider: 'deepseek',
    prefix: 'deepseek-chat',
    spec: { contextWindow: 131_072, maxOutputTokens: 8_192 },
  },
  {
    provider: 'deepseek',
    prefix: 'deepseek-reasoner',
    spec: { contextWindow: 131_072, maxOutputTokens: 65_536 },
  },
  // ---- Kimi / 月之暗面 ----
  {
    provider: 'moonshot',
    prefix: 'kimi',
    spec: { contextWindow: 262_144, maxOutputTokens: 8_192 },
  },
  // ---- 通义千问（百炼） ----
  {
    provider: 'qwen',
    prefix: 'qwen-long',
    spec: { contextWindow: 10_000_000, maxOutputTokens: 8_192 },
  },
  {
    provider: 'qwen',
    prefix: 'qwen-plus',
    spec: { contextWindow: 131_072, maxOutputTokens: 8_192 },
  },
  { provider: 'qwen', prefix: 'qwen', spec: { contextWindow: 131_072, maxOutputTokens: 8_192 } },
  // ---- 豆包（火山方舟，模型名或为 ep- 接入点，无法前缀识别） ----
  {
    provider: 'doubao',
    prefix: 'doubao-pro-32k',
    spec: { contextWindow: 32_768, maxOutputTokens: 32_768 },
  },
  {
    provider: 'doubao',
    prefix: 'doubao-pro-256k',
    spec: { contextWindow: 262_144, maxOutputTokens: 32_768 },
  },
  {
    provider: 'doubao',
    prefix: 'doubao',
    spec: { contextWindow: 131_072, maxOutputTokens: 32_768 },
  },
  // ---- OpenAI ----
  {
    provider: 'openai',
    prefix: 'gpt-4o',
    spec: { contextWindow: 131_072, maxOutputTokens: 16_384 },
  },
  {
    provider: 'openai',
    prefix: 'gpt-4.1',
    spec: { contextWindow: 1_047_576, maxOutputTokens: 32_768 },
  },
  {
    provider: 'openai',
    prefix: 'gpt-4',
    spec: { contextWindow: 131_072, maxOutputTokens: 16_384 },
  },
  { provider: 'openai', prefix: 'o1', spec: { contextWindow: 200_000, maxOutputTokens: 100_000 } },
  {
    provider: 'openai',
    prefix: 'gpt-3.5',
    spec: { contextWindow: 16_385, maxOutputTokens: 4_096 },
  },
  // ---- Gemini（OpenAI 兼容端点） ----
  {
    provider: 'gemini',
    prefix: 'gemini-2.5',
    spec: { contextWindow: 1_048_576, maxOutputTokens: 65_536 },
  },
  {
    provider: 'gemini',
    prefix: 'gemini-2',
    spec: { contextWindow: 1_048_576, maxOutputTokens: 8_192 },
  },
  // ---- xAI Grok ----
  { provider: 'xai', prefix: 'grok-4', spec: { contextWindow: 262_144, maxOutputTokens: 131_072 } },
  { provider: 'xai', prefix: 'grok', spec: { contextWindow: 131_072, maxOutputTokens: 32_768 } },
  // ---- SiliconFlow 聚合（DeepSeek/Qwen 开源版） ----
  {
    provider: 'siliconflow',
    prefix: 'deepseek-ai/deepseek-v4',
    spec: { contextWindow: 1_000_000, maxOutputTokens: 393_216 },
  },
  {
    provider: 'siliconflow',
    prefix: 'deepseek-ai/',
    spec: { contextWindow: 131_072, maxOutputTokens: 8_192 },
  },
  {
    provider: 'siliconflow',
    prefix: 'qwen/',
    spec: { contextWindow: 131_072, maxOutputTokens: 8_192 },
  },
];

/**
 * 从模型名解析规格：内置表前缀匹配（长前缀优先）→ 名称后缀规则（32k/128k/1m 等）兜底。
 *
 * 后缀规则：模型名尾部形如 "-32k" / "-128k" / "-1m"（大小写不敏感）时，
 * 窗口取后缀值、输出上限取窗口的 1/4（无官方数据时的保守值）。
 *
 * @returns 无法识别时返回 undefined，调用方保持现有配置不动（不盲改）
 */
export const resolveModelSpec = (provider: string, model: string): ModelSpec | undefined => {
  const name = model.trim().toLowerCase();
  if (!name) return undefined;

  // 1) 内置表前缀匹配：同供应商长前缀优先（如 glm-4.6 先于 glm-4；prefix 统一小写比较）
  const matches = MODEL_SPECS.filter((entry) => {
    if (entry.provider !== provider && entry.provider !== '*') return false;
    return name.startsWith(entry.prefix.toLowerCase());
  });
  if (matches.length > 0) {
    const best = matches.reduce((a, b) => (a.prefix.length >= b.prefix.length ? a : b));
    return best.spec;
  }

  // 2) 后缀规则兜底：-32k / -128k / -1m / -0.5m 等
  const suffixMatch = name.match(/-(\d+(?:\.\d+)?)(k|m)$/);
  if (suffixMatch) {
    const unit = suffixMatch[2] === 'm' ? 1_000_000 : 1_000;
    const window = Math.round(parseFloat(suffixMatch[1]) * unit);
    if (window > 0) {
      return { contextWindow: window, maxOutputTokens: Math.min(Math.floor(window / 4), 131_072) };
    }
  }
  return undefined;
};
