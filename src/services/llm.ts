import { getConfig } from '../config/index.js';
import { logger } from '../utils/logger.js';

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMResponse {
  content: string;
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
}

interface LLMProviderConfig {
  api_key: string;
  base_url: string;
  model: string;
  temperature: number;
  max_tokens: number;
}

// 统一的大模型接口
export class LLMProvider {
  private config: LLMProviderConfig;

  constructor() {
    const appConfig = getConfig();
    this.config = {
      api_key: appConfig.llm.api_key,
      base_url: appConfig.llm.base_url,
      model: appConfig.llm.model,
      temperature: appConfig.llm.temperature,
      max_tokens: appConfig.llm.max_tokens,
    };
  }

  // 更新配置
  updateConfig(config: Partial<LLMProviderConfig>) {
    this.config = { ...this.config, ...config };
  }

  // 调用大模型
  async chat(
    messages: LLMMessage[],
    options: LLMOptions = {}
  ): Promise<LLMResponse> {
    const {
      temperature = this.config.temperature,
      max_tokens = this.config.max_tokens,
      model = this.config.model,
    } = options;

    const url = `${this.config.base_url}/chat/completions`;

    const payload = {
      model,
      messages,
      temperature,
      max_tokens,
    };

    logger.debug({ url, model, messageCount: messages.length }, '调用大模型 API');

    // 重试机制（指数退避）
    const maxRetries = 3;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.config.api_key}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(30000), // 30 秒超时
        });

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(`API 请求失败: ${response.status} ${response.statusText} - ${errorText}`);
        }

        const data = await response.json() as any;

        const content = data.choices?.[0]?.message?.content || '';
        const usage = data.usage;

        logger.debug({ contentLength: content.length, usage }, '大模型 API 调用成功');

        return {
          content,
          usage: usage ? {
            prompt_tokens: usage.prompt_tokens || 0,
            completion_tokens: usage.completion_tokens || 0,
            total_tokens: usage.total_tokens || 0,
          } : undefined,
        };
      } catch (error) {
        lastError = error as Error;
        logger.warn({ error: lastError.message, attempt: attempt + 1 }, '大模型 API 调用失败');

        // 指数退避
        if (attempt < maxRetries - 1) {
          const delay = Math.pow(2, attempt) * 1000;
          logger.info({ delay }, '等待后重试...');
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }

    // 所有重试都失败
    logger.error({ error: lastError?.message }, '大模型 API 调用最终失败');
    throw lastError || new Error('大模型 API 调用失败');
  }

  // 流式调用大模型
  async chatStream(
    messages: LLMMessage[],
    onToken: (token: string) => void,
    options: LLMOptions = {}
  ): Promise<string> {
    const {
      temperature = this.config.temperature,
      max_tokens = this.config.max_tokens,
      model = this.config.model,
    } = options;

    const url = `${this.config.base_url}/chat/completions`;

    const payload = {
      model,
      messages,
      temperature,
      max_tokens,
      stream: true,
    };

    logger.debug({ url, model, messageCount: messages.length }, '调用大模型流式 API');

    const maxRetries = 2;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.config.api_key}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(120000),
        });

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(`API 请求失败: ${response.status} ${response.statusText} - ${errorText}`);
        }

        const reader = response.body?.getReader();
        const decoder = new TextDecoder();
        let fullContent = '';

        if (!reader) {
          throw new Error('响应体不可读，无法进行流式解析');
        }

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const chunk = decoder.decode(value, { stream: true });
          const lines = chunk.split('\n').filter((line) => line.trim() !== '');

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const data = line.slice(6);
              if (data === '[DONE]') continue;

              try {
                const parsed = JSON.parse(data);
                const content = parsed.choices?.[0]?.delta?.content || '';
                if (content) {
                  fullContent += content;
                  onToken(content);
                }
              } catch {
                // 忽略解析错误
              }
            }
          }
        }

        if (!fullContent) {
          throw new Error('流式响应为空，未能获取有效内容');
        }

        logger.debug({ contentLength: fullContent.length }, '大模型流式 API 调用成功');
        return fullContent;
      } catch (error) {
        lastError = error as Error;
        logger.warn({ error: lastError.message, attempt: attempt + 1 }, '大模型流式 API 调用失败');

        if (attempt < maxRetries - 1) {
          const delay = Math.pow(2, attempt) * 1000;
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }

    logger.error({ error: lastError?.message }, '大模型流式 API 调用最终失败');
    throw lastError || new Error('大模型流式 API 调用失败');
  }

  // 简单的补全接口
  async complete(prompt: string, options: LLMOptions = {}): Promise<LLMResponse> {
    return this.chat([
      { role: 'user', content: prompt }
    ], options);
  }

  // 估算 token 数量（简单版，不依赖 tiktoken）
  estimateTokens(text: string): number {
    // 粗略估算：中文约 2 字符/token，英文约 4 字符/token
    const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
    const otherChars = text.length - chineseChars;
    return Math.ceil(chineseChars / 2) + Math.ceil(otherChars / 4);
  }
}

// 全局单例
let llmProviderInstance: LLMProvider | null = null;

export const getLLMProvider = (): LLMProvider => {
  if (!llmProviderInstance) {
    llmProviderInstance = new LLMProvider();
  }
  return llmProviderInstance;
};

export default LLMProvider;
