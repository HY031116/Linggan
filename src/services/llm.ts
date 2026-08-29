import { getConfig } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { isAuthProvider } from './providers.js';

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

export interface LLMMessage {
  role: LLMMessageRole;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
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
  /**
   * 推理模型（如 DeepSeek-R1、Claude thinking）原生思考链流式回调。
   * 触发时机：delta.reasoning_content 字段到达时。
   * 与 onToken（content）独立，不会进入 fullContent。
   */
  onReasoningToken?: (token: string) => void;
}

export type FinishReason = 'stop' | 'length' | 'content_filter' | 'tool_calls' | null;

export interface StreamResult {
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

  constructor() {
    const appConfig = getConfig();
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

    const url = `${this.config.base_url}/chat/completions`;

    const payload: Record<string, unknown> = {
      model,
      messages,
      temperature,
      max_tokens,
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
      onReasoningToken,
    } = options;

    const url = `${this.config.base_url}/chat/completions`;

    const payload: Record<string, unknown> = {
      model,
      messages,
      temperature,
      max_tokens,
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
                if (tcDelta.function?.arguments) existing.arguments += tcDelta.function.arguments;
                tryFireToolEvents(idx);
              }
            }
            if (choice.finish_reason) {
              finishReason = choice.finish_reason as FinishReason;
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
 * 中文按 2 字符/token，其他按 4 字符/token。仅用于本地预算截断，非精确 tokenizer。
 */
export const estimateTokens = (text: string): number => {
  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const otherChars = text.length - chineseChars;
  return Math.ceil(chineseChars / 2) + Math.ceil(otherChars / 4);
};

/**
 * 估算一组消息的 token 总量，包含 content、tool_calls 与每条消息的元数据开销。
 */
export const estimateMessagesTokens = (messages: LLMMessage[]): number => {
  let total = 0;
  for (const msg of messages) {
    if (msg.content) total += estimateTokens(msg.content);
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

export default LLMProvider;
