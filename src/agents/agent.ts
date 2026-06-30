import { getLLMProvider, LLMMessage } from '../services/llm.js';
import {
  callTool,
  parseFunctionCall,
  AgentContext,
} from './tools.js';
import { logger } from '../utils/logger.js';

export interface AgentOptions {
  systemPrompt?: string;
  maxIterations?: number;
  model?: string;
  temperature?: number;
}

export interface AgentResponse {
  content: string;
  toolCalls: number;
  iterations: number;
  conversation: LLMMessage[];
}

// 执行 Agent 循环
export const runAgent = async (
  userMessage: string,
  context: AgentContext,
  options: AgentOptions = {}
): Promise<AgentResponse> => {
  const {
    systemPrompt = '你是一个专业的游戏设计文档助手，可以帮助用户生成和管理游戏设计文档。',
    maxIterations = 5,
  } = options;

  const llm = getLLMProvider();

  // 构建消息列表
  const messages: LLMMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userMessage },
  ];

  let iterations = 0;
  let totalToolCalls = 0;

  while (iterations < maxIterations) {
    iterations++;

    logger.debug({ iteration: iterations }, 'Agent 迭代中...');

    // 调用大模型
    const response = await llm.chat(messages, {
      model: options.model,
      temperature: options.temperature,
    });

    const assistantContent = response.content;
    const toolCalls = parseFunctionCall(response as any);

    // 添加助手回复到消息历史
    messages.push({
      role: 'assistant',
      content: assistantContent || '',
    });

    // 如果没有工具调用，说明 Agent 认为已经完成了
    if (toolCalls.length === 0) {
      logger.debug({ iterations }, 'Agent 完成（无工具调用）');
      break;
    }

    totalToolCalls += toolCalls.length;
    logger.debug({ toolCalls: toolCalls.map((t) => t.name) }, '执行工具调用');

    // 执行所有工具调用
    for (const toolCall of toolCalls) {
      const result = await callTool(toolCall.name, toolCall.arguments, context);

      // 添加工具结果到消息历史
      messages.push({
        role: 'function',
        content: result.success ? result.content : `错误: ${result.error}`,
      } as any);
    }

    // 检查是否达到最大迭代次数
    if (iterations >= maxIterations) {
      logger.debug('达到最大迭代次数，停止');
      break;
    }
  }

  // 获取最终回答（最后一个 assistant 消息）
  let finalContent = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant' && messages[i].content) {
      finalContent = messages[i].content;
      break;
    }
  }

  logger.info({ iterations, toolCalls: totalToolCalls }, 'Agent 执行完成');

  return {
    content: finalContent,
    toolCalls: totalToolCalls,
    iterations,
    conversation: messages,
  };
};

// 简单的单轮问答（不使用工具）
export const simpleChat = async (
  messages: LLMMessage[],
  options: AgentOptions = {}
): Promise<string> => {
  const llm = getLLMProvider();
  const response = await llm.chat(messages, {
    model: options.model,
    temperature: options.temperature,
  });
  return response.content;
};

export default {
  runAgent,
  simpleChat,
};
