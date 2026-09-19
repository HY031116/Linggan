import { getConfig, saveConfig, type Config } from '../config/index.js';
import {
  assertContextFits,
  countRequestTokens,
  makeContextLimits,
  wireMessages,
  countMessageImages,
  IMAGE_TOKEN_ESTIMATE,
  type ContextLimits,
} from './context-budget.js';
import { resolveContextLimits, modelContextKey } from './model-context.js';
import { logger } from '../utils/logger.js';
import {
  getProviderPreset,
  isAuthProvider,
  isValidProvider,
  resolveModelSpec,
} from './providers.js';

export type LLMMessageRole = 'system' | 'user' | 'assistant' | 'tool';

/** 判断错误是否为 AbortController 触发的取消错误 */
export function isAbortError(error: unknown): boolean {
  return (error as { name?: string })?.name === 'AbortError';
}

export interface ToolCallFunction {
  name: string;
  arguments: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: ToolCallFunction;
}

/** 消息附件的本地元数据（持久化于 message_attachments 表，绝不直接发给供应商）。 */
export interface LocalMessageAttachment {
  id?: string;
  kind: 'image';
  /** 项目内相对路径，如 assets/chat_xxx.png */
  path: string;
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
  sizeBytes: number;
  createdAt?: string;
}

export interface LLMMessage {
  /** Local archive identity; never sent to a provider. */
  sourceId?: string;
  contextType?: 'reference' | 'notes';
  role: LLMMessageRole;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  /** 本地附件引用（路径/元数据），仅用于渲染与容量估算，不直接出现在供应商报文中。 */
  attachments?: LocalMessageAttachment[];
  /**
   * 本次视觉运行才填充：附件的 data URL 序列。wireMessages 据此生成 image_url part。
   * 不持久化、不跨轮次复用；普通文本运行保持缺省，历史图片不会重发像素。
   */
  activeImageDataUrls?: string[];
}

export interface FunctionDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolDefinition {
  type: 'function';
  function: FunctionDefinition;
}

/** LLM API 原始 JSON 响应（OpenAI 兼容协议） */
interface LLMChatApiResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: ToolCall[];
    };
    finish_reason?: string;
  }>;
  usage?: unknown;
}

export interface LLMResponse {
  content: string | null;
  tool_calls?: ToolCall[];
  finishReason?: FinishReason;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /** DeepSeek 系：前缀缓存命中/未命中的输入 token 数 */
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
    /** OpenAI 系：缓存命中明细 */
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

export interface LLMOptions {
  temperature?: number;
  max_tokens?: number;
  model?: string;
  tools?: ToolDefinition[];
  signal?: AbortSignal;
  onToolCallStart?: (tc: { index: number; id: string; name: string }) => void;
  onToolCallReady?: (tc: {
    index: number;
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }) => void;
  /** 工具参数的原始流式增量；用于只读展示，不可据此提前执行工具。 */
  onToolCallArgumentsDelta?: (tc: {
    index: number;
    id?: string;
    name?: string;
    delta: string;
    argumentsText: string;
  }) => void;
  /**
   * 推理模型（如 DeepSeek-R1、Claude thinking）原生思考链流式回调。
   * 触发时机：delta.reasoning_content 字段到达时。
   * 与 onToken（content）独立，不会进入 fullContent。
   */
  onReasoningToken?: (token: string) => void;
}

export type FinishReason = 'stop' | 'length' | 'content_filter' | 'tool_calls' | null;

/**
 * 记录服务商自动前缀缓存的命中情况（供应商中立，仅读取可选字段）：
 * - DeepSeek 系返回 usage.prompt_cache_hit_tokens / prompt_cache_miss_tokens
 * - OpenAI 系返回 usage.prompt_tokens_details.cached_tokens
 * 未返回相关字段的供应商静默跳过。用于量化上下文前缀缓存改造的收益。
 */
const logPromptCacheHit = (model: string, usage: LLMResponse['usage'] | null): void => {
  if (!usage) return;
  const hit = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens;
  if (hit === undefined) return;
  const prompt = usage.prompt_tokens ?? 0;
  const hitRatio = prompt > 0 ? `${Math.round((hit / prompt) * 100)}%` : 'n/a';
  logger.info({ model, promptTokens: prompt, cacheHitTokens: hit, hitRatio }, 'LLM 前缀缓存命中');
};

export interface StreamResult {
  usage?: LLMResponse['usage'];
  content: string;
  finishReason: FinishReason;
  tool_calls?: ToolCall[];
}

interface LLMProviderConfig {
  provider: string;
  api_key: string;
  base_url: string;
  model: string;
  temperature: number;
  max_tokens: number;
}

export class LLMProvider {
  private config: LLMProviderConfig;
  private limits: ContextLimits;
  private estimateScales = new Map<string, number>();

  constructor() {
    const appConfig = getConfig();
    this.limits = resolveContextLimits(appConfig, appConfig.llm.provider, appConfig.llm.model);
    this.config = {
      provider: appConfig.llm.provider,
      api_key: appConfig.llm.api_key,
      base_url: appConfig.llm.base_url,
      model: appConfig.llm.model,
      temperature: appConfig.llm.temperature,
      max_tokens: appConfig.llm.max_tokens,
    };
  }

  updateConfig(config: Partial<LLMProviderConfig>) {
    this.config = { ...this.config, ...config };
    this.limits = resolveContextLimits(getConfig(), this.config.provider, this.config.model);
    if (config.max_tokens !== undefined)
      this.limits = makeContextLimits(
        this.limits.contextWindow,
        Math.min(config.max_tokens, this.limits.outputTokens),
      );
  }

  getContextLimits(model = this.config.model): ContextLimits {
    const limits =
      model === this.config.model
        ? this.limits
        : resolveContextLimits(getConfig(), this.config.provider, model);
    return {
      ...limits,
      estimateScale:
        this.estimateScales.get(`${this.config.provider}:${this.config.base_url}:${model}`) ?? 1,
    };
  }

  private observeUsage(
    model: string,
    messages: LLMMessage[],
    tools: ToolDefinition[] | undefined,
    usage: LLMResponse['usage'] | null,
  ): void {
    const actual = usage?.prompt_tokens;
    if (typeof actual !== 'number' || !Number.isFinite(actual) || actual <= 0) return;
    const key = `${this.config.provider}:${this.config.base_url}:${model}`;
    const ratio = actual / Math.max(1, countRequestTokens(messages, tools));
    this.estimateScales.set(key, Math.max(this.estimateScales.get(key) ?? 1, ratio * 1.1));
  }

  /**
   * 根据 provider 与 api_key 动态构建请求头。
   * - 需要鉴权的 provider：始终携带 Authorization: Bearer
   * - Ollama 等无鉴权 provider 且 api_key 为空：省略 Authorization 头，避免发送空 Bearer
   * - 无鉴权 provider 但用户显式填写了 api_key：仍携带（兼容某些 Ollama 代理场景）
   */
  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    const needsAuth = isAuthProvider(this.config.provider);
    const hasKey = !!this.config.api_key.trim();
    if (needsAuth || hasKey) {
      headers['Authorization'] = `Bearer ${this.config.api_key}`;
    }
    return headers;
  }

  async chat(messages: LLMMessage[], options: LLMOptions = {}): Promise<LLMResponse> {
    const {
      temperature = this.config.temperature,
      max_tokens = this.config.max_tokens,
      model = this.config.model,
      tools,
      signal,
    } = options;

    const limits = this.getContextLimits(model);
    assertContextFits(messages, tools || [], {
      ...limits,
      outputTokens: Math.min(max_tokens, limits.outputTokens),
    });
    const url = `${this.config.base_url}/chat/completions`;

    const payload: Record<string, unknown> = {
      model,
      messages: wireMessages(messages),
      temperature,
      max_tokens: Math.min(max_tokens, this.getContextLimits(model).outputTokens),
    };

    if (tools && tools.length > 0) {
      payload.tools = tools;
      payload.tool_choice = 'auto';
    }

    logger.debug(
      { url, model, messageCount: messages.length, hasTools: !!tools },
      '调用大模型 API',
    );

    const maxRetries = 3;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const timeoutSignal = AbortSignal.timeout(60000);
        const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

        const response = await fetch(url, {
          method: 'POST',
          headers: this.buildHeaders(),
          body: JSON.stringify(payload),
          signal: combinedSignal,
        });

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(`API 请求失败: ${response.status} ${response.statusText} - ${errorText}`);
        }

        const data = (await response.json()) as LLMChatApiResponse;
        const choice = data.choices?.[0];
        const message = choice?.message || {};

        const rawContent: string | null = message.content || null;
        const tool_calls: ToolCall[] | undefined = message.tool_calls;
        // 协议层隔离：有 tool_calls 时 content 置空（模型在工具调用轮次的文本是内部协议标记，不面向用户）
        const content = tool_calls?.length ? null : rawContent;
        const finishReason: FinishReason = (choice?.finish_reason as FinishReason) || null;

        logger.debug(
          {
            contentLength: content?.length || 0,
            hasToolCalls: !!tool_calls,
            toolCallCount: tool_calls?.length || 0,
            finishReason,
            usage: data.usage,
          },
          '大模型 API 调用成功',
        );

        this.observeUsage(model, messages, tools, data.usage as LLMResponse['usage']);
        logPromptCacheHit(model, data.usage as LLMResponse['usage']);

        return {
          content,
          tool_calls,
          finishReason,
          usage: data.usage as LLMResponse['usage'],
        };
      } catch (error) {
        lastError = error as Error;
        if (isAbortError(error)) {
          throw error;
        }
        logger.warn({ error: lastError.message, attempt: attempt + 1 }, '大模型 API 调用失败');

        if (attempt < maxRetries - 1) {
          const delay = Math.pow(2, attempt) * 1000;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }

    logger.error({ error: lastError?.message }, '大模型 API 调用最终失败');
    throw lastError || new Error('大模型 API 调用失败');
  }

  async chatStream(
    messages: LLMMessage[],
    onToken: (token: string) => void,
    options: LLMOptions = {},
  ): Promise<StreamResult> {
    const {
      temperature = this.config.temperature,
      max_tokens = this.config.max_tokens,
      model = this.config.model,
      tools,
      signal,
      onToolCallStart,
      onToolCallReady,
      onToolCallArgumentsDelta,
      onReasoningToken,
    } = options;

    const limits = this.getContextLimits(model);
    assertContextFits(messages, tools || [], {
      ...limits,
      outputTokens: Math.min(max_tokens, limits.outputTokens),
    });
    const url = `${this.config.base_url}/chat/completions`;

    const payload: Record<string, unknown> = {
      model,
      messages: wireMessages(messages),
      temperature,
      max_tokens: Math.min(max_tokens, this.getContextLimits(model).outputTokens),
      stream: true,
    };

    if (tools && tools.length > 0) {
      payload.tools = tools;
      payload.tool_choice = 'auto';
    }

    logger.debug(
      { url, model, messageCount: messages.length, hasTools: !!tools },
      '调用大模型流式 API',
    );

    const maxRetries = 2;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      let eventsFired = false;
      let contentReceived = false;
      try {
        // 空闲超时（每个 chunk 到达即重置）而非总时长超时：推理模型的长生成常超 2 分钟，
        // AbortSignal.timeout(120000) 是"创建后 120s 必然触发"的总时长超时，会误杀健康的长流式响应，
        // 且 TimeoutError 不被 isAbortError 识别、会错误进入重试逻辑导致内容重复。
        const idleController = new AbortController();
        const IDLE_TIMEOUT_MS = 120000;
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const armIdleTimer = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => idleController.abort(), IDLE_TIMEOUT_MS);
        };
        const combinedSignal = signal
          ? AbortSignal.any([signal, idleController.signal])
          : idleController.signal;
        armIdleTimer();

        const response = await fetch(url, {
          method: 'POST',
          headers: this.buildHeaders(),
          body: JSON.stringify(payload),
          signal: combinedSignal,
        });

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(`API 请求失败: ${response.status} ${response.statusText} - ${errorText}`);
        }

        const reader = response.body?.getReader();
        if (!reader) {
          throw new Error('响应体不可读');
        }

        const decoder = new TextDecoder();
        let sseBuffer = '';
        let fullContent = '';
        let finishReason: FinishReason = null;
        // 部分供应商在 SSE 末尾 chunk 携带 usage（用于前缀缓存命中率观测）
        let streamUsage: LLMResponse['usage'] | null = null;
        const toolCallDeltas: Map<
          number,
          { id?: string; name?: string; arguments: string; started: boolean; ready: boolean }
        > = new Map();

        const fireStart = (idx: number, id: string, name: string) => {
          eventsFired = true;
          onToolCallStart?.({ index: idx, id, name });
        };
        const fireReady = (
          idx: number,
          id: string,
          name: string,
          args: Record<string, unknown>,
        ) => {
          eventsFired = true;
          onToolCallReady?.({ index: idx, id, name, arguments: args });
        };

        const tryFireToolEvents = (idx: number) => {
          const tc = toolCallDeltas.get(idx);
          if (!tc) return;
          if (!tc.started && tc.id && tc.name) {
            tc.started = true;
            fireStart(idx, tc.id, tc.name);
          }
          if (!tc.ready && tc.id && tc.name && tc.arguments) {
            try {
              const parsed = JSON.parse(tc.arguments);
              if (parsed && typeof parsed === 'object') {
                tc.ready = true;
                fireReady(idx, tc.id, tc.name, parsed);
              }
            } catch {
              // arguments not yet complete JSON, wait for more chunks
            }
          }
        };

        const processSseLine = (line: string) => {
          const trimmed = line.replace(/\r$/, '');
          if (!trimmed.startsWith('data: ')) return;
          const dataStr = trimmed.slice(6);
          if (dataStr === '[DONE]') return;
          try {
            const parsed = JSON.parse(dataStr);
            const choice = parsed.choices?.[0];
            if (!choice) return;
            if (choice.delta?.content) {
              fullContent += choice.delta.content;
              contentReceived = true;
              onToken(choice.delta.content);
            }
            // 推理模型原生思考链（DeepSeek-R1 reasoning_content / Claude thinking）
            // 独立于 content，不进入 fullContent，由上层单独渲染为 reasoning-card
            if (choice.delta?.reasoning_content) {
              contentReceived = true;
              onReasoningToken?.(choice.delta.reasoning_content);
            }
            if (choice.delta?.tool_calls && Array.isArray(choice.delta.tool_calls)) {
              // 不再清空 fullContent：content（思考文本）与 tool_calls 可交错到达，
              // thought 应完整保留给上层渲染
              for (const tcDelta of choice.delta.tool_calls) {
                const idx = tcDelta.index ?? 0;
                let existing = toolCallDeltas.get(idx);
                if (!existing) {
                  existing = { arguments: '', started: false, ready: false };
                  toolCallDeltas.set(idx, existing);
                }
                if (tcDelta.id) existing.id = tcDelta.id;
                if (tcDelta.function?.name) existing.name = tcDelta.function.name;
                if (tcDelta.function?.arguments) {
                  existing.arguments += tcDelta.function.arguments;
                  onToolCallArgumentsDelta?.({
                    index: idx,
                    id: existing.id,
                    name: existing.name,
                    delta: tcDelta.function.arguments,
                    argumentsText: existing.arguments,
                  });
                }
                tryFireToolEvents(idx);
              }
            }
            if (choice.finish_reason) {
              finishReason = choice.finish_reason as FinishReason;
            }
            if (parsed.usage) {
              streamUsage = parsed.usage as LLMResponse['usage'];
            }
          } catch {
            // ignore parse errors on individual SSE lines
          }
        };

        const flushSseBuffer = () => {
          let newlineIdx: number;
          while ((newlineIdx = sseBuffer.indexOf('\n')) !== -1) {
            const rawLine = sseBuffer.substring(0, newlineIdx);
            sseBuffer = sseBuffer.substring(newlineIdx + 1);
            processSseLine(rawLine);
          }
        };

        try {
          // eslint-disable-next-line no-constant-condition
          while (true) {
            if (signal?.aborted) {
              try {
                reader.cancel();
                // eslint-disable-next-line no-empty
              } catch {}
              throw new DOMException('Aborted', 'AbortError');
            }
            const { done, value } = await reader.read();
            if (done) break;

            armIdleTimer(); // 收到数据即重置空闲计时
            sseBuffer += decoder.decode(value, { stream: true });
            flushSseBuffer();
          }

          sseBuffer += decoder.decode();
          flushSseBuffer();

          if (sseBuffer.trim()) {
            processSseLine(sseBuffer);
            sseBuffer = '';
          }
        } finally {
          clearTimeout(idleTimer);
          try {
            reader.releaseLock();
            // eslint-disable-next-line no-empty
          } catch {}
        }

        for (const [idx, tc] of toolCallDeltas) {
          if (tc.name && !tc.id) {
            tc.id = `call_${Date.now()}_${Math.random().toString(36).slice(2)}`;
          }
          if (!tc.started && tc.id && tc.name) {
            tc.started = true;
            fireStart(idx, tc.id, tc.name);
          }
          if (!tc.ready && tc.id && tc.name) {
            let parsed: Record<string, unknown> | null = null;
            try {
              parsed = JSON.parse(tc.arguments || '{}');
            } catch {
              parsed = {};
            }
            if (parsed && typeof parsed === 'object') {
              tc.ready = true;
              fireReady(idx, tc.id, tc.name, parsed);
            }
          }
        }

        const tool_calls: ToolCall[] = [];
        for (const [, tc] of toolCallDeltas) {
          if (tc.name) {
            tool_calls.push({
              id: tc.id || `call_${Date.now()}_${Math.random().toString(36).slice(2)}`,
              type: 'function',
              function: {
                name: tc.name,
                arguments: tc.arguments || '{}',
              },
            });
          }
        }

        const hasToolCalls = tool_calls.length > 0;
        // thought 与 tool_calls 可共存：有工具调用时，content 是思考文本，不再强制清空
        const finalContent = fullContent;
        if (!finalContent && finishReason !== 'length' && !hasToolCalls) {
          throw new Error('流式响应为空');
        }

        if (finishReason === 'length') {
          logger.warn(
            { contentLength: finalContent.length, max_tokens },
            '流式输出因达到 max_tokens 被截断',
          );
        } else {
          logger.debug(
            { contentLength: finalContent.length, toolCallCount: tool_calls.length, finishReason },
            '大模型流式 API 调用成功',
          );
        }

        const result: StreamResult = { content: finalContent, finishReason };
        if (tool_calls.length > 0) result.tool_calls = tool_calls;
        if (streamUsage) result.usage = streamUsage;
        this.observeUsage(model, messages, tools, streamUsage);
        logPromptCacheHit(model, streamUsage);
        return result;
      } catch (error) {
        lastError = error as Error;
        if (isAbortError(error)) {
          throw error;
        }
        if (eventsFired || contentReceived) {
          logger.warn(
            { error: lastError.message, eventsFired, contentReceived },
            '流式过程中已有内容/工具事件推送给用户，不重试以避免重复输出',
          );
          throw error;
        }
        logger.warn({ error: lastError.message, attempt: attempt + 1 }, '大模型流式 API 调用失败');

        if (attempt < maxRetries - 1) {
          const delay = Math.pow(2, attempt) * 1000;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }

    logger.error({ error: lastError?.message }, '大模型流式 API 调用最终失败');
    throw lastError || new Error('大模型流式 API 调用失败');
  }

  async complete(prompt: string, options: LLMOptions = {}): Promise<LLMResponse> {
    return this.chat([{ role: 'user', content: prompt }], options);
  }
}

/**
 * 独立的 token 估算（不依赖 LLMProvider 实例）。
 * 中文按 1 字符/token，其他按 4 字符/token。仅用于本地预算截断，非精确 tokenizer。
 *
 * 中文率校准（2026-09-08，智谱 glm-5.3-flash 实测 40000 中文字 = 40019 prompt token）：
 * 原按 2 字符/token 估算会低估中文一倍——预算截断按低估值放行历史，实际请求 token
 * 超出预算仍会撑爆模型窗口。宁可高估（少放历史）不可低估（爆窗口）。
 */
export const estimateTokens = (text: string): number => {
  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const otherChars = text.length - chineseChars;
  return chineseChars + Math.ceil(otherChars / 4);
};

/**
 * 估算一组消息的 token 总量，包含 content、tool_calls 与每条消息的元数据开销。
 */
export const estimateMessagesTokens = (messages: LLMMessage[]): number => {
  let total = 0;
  for (const msg of messages) {
    if (msg.content) total += estimateTokens(msg.content);
    // 图片按固定保守预算估算，与 countRequestTokens 共用同一口径（含去重规则）。
    total += countMessageImages(msg) * IMAGE_TOKEN_ESTIMATE;
    if (msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        total += estimateTokens(tc.function.name + tc.function.arguments);
      }
    }
    // 每条消息的 role/结构元数据开销
    total += 4;
  }
  return total;
};

let llmProviderInstance: LLMProvider | null = null;

export const getLLMProvider = (): LLMProvider => {
  if (!llmProviderInstance) {
    llmProviderInstance = new LLMProvider();
  }
  return llmProviderInstance;
};

export const resetLLMProvider = (): void => {
  llmProviderInstance = null;
};

// ===== 模型快速切换器（Model Switcher）后端逻辑 =====

export interface ResolvedProviderCredentials {
  /** 该服务商是否已具备切换条件（凭据完整） */
  configured: boolean;
  api_key: string;
  base_url: string;
  model: string;
}

/**
 * 解析指定服务商的生效凭据（模型切换器的唯一权威规则，listSwitchable/listModels/switchModel 共用）。
 * 优先级：vault 槽位 > 当前生效服务商的顶层镜像字段（兼容未迁移 vault 的存量配置）> 预设默认值（字段级兜底）。
 */
export const resolveProviderCredentials = (
  config: Config,
  providerId: string,
): ResolvedProviderCredentials => {
  const preset = getProviderPreset(providerId);
  const slot = config.llm.providers?.[providerId];
  const isActive = config.llm.provider === providerId;

  const apiKey =
    (slot?.api_key ?? '').trim() || (isActive ? (config.llm.api_key || '').trim() : '');
  const baseUrl =
    (slot?.base_url ?? '').trim() ||
    (isActive ? (config.llm.base_url || '').trim() : '') ||
    preset.defaultBaseUrl;
  const model =
    (slot?.model ?? '').trim() ||
    (isActive ? (config.llm.model || '').trim() : '') ||
    preset.defaultModel;

  let configured: boolean;
  if (!isAuthProvider(providerId)) {
    // Ollama 等免鉴权服务商：无 Key 可校验，仅当正在使用或保存过槽位配置时视为已配置
    configured =
      isActive || Object.values(slot ?? {}).some((value) => (value || '').trim().length > 0);
  } else if (providerId === 'custom') {
    // 自定义服务商必须同时具备 Key 与 Base URL（预设默认值两者皆空，无法兜底）
    configured = apiKey.length > 0 && baseUrl.trim().length > 0;
  } else {
    configured = apiKey.length > 0;
  }

  return { configured, api_key: apiKey, base_url: baseUrl, model };
};

/** createLLMProviderFor 的返回结构：provider 为 null 表示该供应商不可用（调用方回退主模型） */
export interface ExpertLLMProviderResult {
  /** 指定供应商的独立 LLMProvider 实例；未配置凭据/未知供应商时为 null */
  provider: LLMProvider | null;
  /** 实际生效的模型名（回退时为 undefined，由主模型承担） */
  model?: string;
  /** 该供应商是否被解析为可用（供日志与上板提示区分「指定成功」与「回退」） */
  ok: boolean;
  /** required 绑定失败原因（fail-closed 场景供调用方直接展示中文指引） */
  error?: string;
  code?: string;
}

export interface ProviderBindingOptions {
  /**
   * 必需绑定（视觉路由）：凭据/模型缺失时不回退主模型，返回 ok=false + 中文错误。
   * 默认 false 保持专家模型"凭据失败回退主模型"的旧行为。
   */
  required?: boolean;
}

/**
 * 为多智能体专家构建指定供应商的独立 LLMProvider 实例（专家级模型绑定）。
 *
 * 与全局 getLLMProvider() 单例不同，本工厂每次返回新实例，凭据解析复用
 * resolveProviderCredentials（vault 槽位 > 顶层镜像 > 预设兜底的唯一权威规则）：
 * - providerId 未知或凭据不完整（configured=false）→ 返回 ok=false，调用方回退主模型
 * - model 显式传入时覆盖解析值；为空时用该供应商槽位记忆的模型（模型切换器写入）
 * - temperature/max_tokens 沿用全局配置（构造函数读取），仅覆盖四项连接字段
 */
export const createLLMProviderFor = (
  providerId: string,
  model?: string,
  options: ProviderBindingOptions = {},
): ExpertLLMProviderResult => {
  const required = options.required === true;
  const fail = (code: string, error: string): ExpertLLMProviderResult => {
    if (required) {
      logger.warn({ providerId, code }, '必需模型绑定失败，已拒绝回退主模型');
      return { provider: null, ok: false, error, code };
    }
    logger.debug({ providerId, code }, '专家模型绑定不可用，回退主模型');
    return { provider: null, ok: false };
  };

  if (!providerId || !isValidProvider(providerId)) {
    return fail(
      'UNKNOWN_PROVIDER',
      '识图模型供应商无效，请在设置 → 识图模型中选择支持视觉输入和 Function Calling 的模型',
    );
  }
  const resolved = resolveProviderCredentials(getConfig(), providerId);
  if (!resolved.configured) {
    return fail(
      'NOT_CONFIGURED',
      '识图模型的供应商凭据不完整，请先在设置 → AI 服务中配置该供应商的 API Key / Base URL，再在「识图模型」中选择模型',
    );
  }
  const nextModel = (model || '').trim() || resolved.model;
  if (!nextModel) {
    return fail(
      'NO_MODEL',
      '未指定识图模型，请在设置 → 识图模型中填写同时支持视觉输入和 Function Calling 的模型名',
    );
  }
  const provider = new LLMProvider();
  provider.updateConfig({
    provider: providerId,
    api_key: resolved.api_key,
    base_url: resolved.base_url,
    model: nextModel,
  });
  return { provider, model: nextModel, ok: true };
};

export interface ModelSwitchResult {
  success: boolean;
  code?: string;
  error?: string;
  provider?: string;
  model?: string;
  base_url?: string;
  /** 切换联动生效的模型规格（未能识别规格时为 undefined，保持原配置） */
  contextWindow?: number;
  maxOutputTokens?: number;
}

/**
 * 应用模型切换：更新顶层镜像四字段（provider/api_key/base_url/model，下一条消息即刻生效），
 * 并同步写入该服务商 vault 槽位记住最后使用的模型。
 *
 * 规格联动（2026-09-08）：按模型名解析 context_window / max_tokens 并随切换写入——
 * 历史教训：全局 context_window 与实际模型窗口不符时，预算截断按错误的窗口放行历史，
 * 直接撑爆 API 上限报错（且用户易把 max_tokens 上限误当上下文窗口手填超大值）。
 * 无法识别的模型使用独立已保存配置或保守工作预算，不继承旧模型容量。
 */
export const applyModelSwitch = (providerId: string, model?: string): ModelSwitchResult => {
  if (!isValidProvider(providerId)) {
    return { success: false, error: `未知的模型供应商：${providerId}` };
  }
  const config = getConfig();
  const resolved = resolveProviderCredentials(config, providerId);
  if (!resolved.configured) {
    return {
      success: false,
      code: 'NOT_CONFIGURED',
      error: '该供应商尚未配置完整凭据（API Key / Base URL），请先在设置 → AI 服务中完善后再切换',
    };
  }
  const nextModel = (model || '').trim() || resolved.model;
  if (!nextModel) {
    return {
      success: false,
      error: '缺少模型名称：该供应商没有默认模型，请在切换面板手动输入模型名',
    };
  }

  // 精确预设或用户档案决定工作预算；不按模型家族猜测窗口。
  const spec = resolveModelSpec(providerId, nextModel);
  const modelContexts = {
    ...config.llm.model_contexts,
    [modelContextKey(config.llm.provider, config.llm.model)]: {
      context_window: config.llm.context_window,
      max_tokens: config.llm.max_tokens,
    },
  };
  const savedContext = modelContexts[modelContextKey(providerId, nextModel)];
  const nextWindow = Math.min(
    savedContext?.context_window ?? spec?.contextWindow ?? 16384,
    spec?.contextWindow ?? savedContext?.context_window ?? 16384,
  );
  const nextOutput = Math.min(
    savedContext?.max_tokens ?? config.llm.max_tokens,
    spec?.maxOutputTokens ?? savedContext?.max_tokens ?? 4096,
    Math.floor(nextWindow / 4),
  );
  const nextLLM: Config['llm'] = {
    ...config.llm,
    provider: providerId,
    api_key: resolved.api_key,
    base_url: resolved.base_url,
    model: nextModel,
    context_window: nextWindow,
    max_tokens: nextOutput,
    model_contexts: modelContexts,
    providers: {
      ...config.llm.providers,
      [providerId]: {
        api_key: resolved.api_key,
        base_url: resolved.base_url,
        model: nextModel,
      },
    },
  };

  saveConfig({ llm: nextLLM });
  resetLLMProvider();
  logger.info(
    {
      provider: providerId,
      model: nextModel,
      contextWindow: nextWindow,
      maxTokens: nextOutput,
    },
    '已切换生效模型',
  );
  return {
    success: true,
    provider: providerId,
    model: nextModel,
    base_url: resolved.base_url,
    contextWindow: nextWindow,
    maxOutputTokens: nextOutput,
  };
};

/**
 * 解析 OpenAI 兼容协议的模型列表响应（GET /models → { data: [{ id }] }）。
 * 返回去重并按字典序排序的模型名列表。
 */
export const parseModelsResponse = (json: unknown): string[] => {
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) {
    throw new Error('响应格式不符合 OpenAI 兼容协议（缺少 data 数组）');
  }
  const models = data
    .map((item) => {
      if (typeof item === 'string') return item;
      const id = (item as { id?: unknown } | null)?.id;
      return typeof id === 'string' ? id : '';
    })
    .filter((id) => id.trim().length > 0);
  return Array.from(new Set(models)).sort((a, b) => a.localeCompare(b));
};

export interface FetchModelsParams {
  provider: string;
  base_url: string;
  api_key: string;
  /** 超时毫秒数，默认 10s */
  timeoutMs?: number;
}

const humanizeModelsError = (error: unknown): string => {
  const err = error as { name?: string; message?: string };
  const message = err?.message || String(error);
  if (
    err?.name === 'TimeoutError' ||
    message.includes('timeout') ||
    message.includes('timed out')
  ) {
    return '获取模型列表超时，请检查网络后重试';
  }
  if (isAbortError(error)) {
    return '获取模型列表超时，请检查网络后重试';
  }
  if (message.includes('401')) return 'API Key 无效或未授权 (401)，请检查该服务商的 Key';
  if (message.includes('404')) return '该服务商不支持模型列表接口 (404)，可改用手动输入模型名';
  if (message.includes('429')) return '请求过于频繁或额度不足 (429)，请稍后再试';
  if (
    message.includes('ENOTFOUND') ||
    message.includes('ECONNREFUSED') ||
    message.includes('ECONNRESET')
  ) {
    return '无法连接到服务器，请检查网络和该服务商的 Base URL';
  }
  return `获取模型列表失败：${message}`;
};

/**
 * 拉取服务商的可用模型列表（OpenAI 兼容 GET {base_url}/models）。
 * 鉴权头规则与 chat 一致：requiresAuth 或显式填写了 key 才携带 Bearer。
 */
export const fetchProviderModels = async (params: FetchModelsParams): Promise<string[]> => {
  const { provider, base_url, api_key, timeoutMs = 10000 } = params;
  const url = `${base_url.trim().replace(/\/+$/, '')}/models`;
  const headers: Record<string, string> = {};
  if (isAuthProvider(provider) || api_key.trim()) {
    headers['Authorization'] = `Bearer ${api_key}`;
  }

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`API 请求失败: ${response.status} ${response.statusText} - ${errorText}`);
    }
    const json = await response.json();
    return parseModelsResponse(json);
  } catch (error) {
    const humanized = humanizeModelsError(error);
    logger.warn({ provider, url, error: humanized }, '拉取模型列表失败');
    throw new Error(humanized);
  }
};

export default LLMProvider;
