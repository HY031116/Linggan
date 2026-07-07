import { getLLMProvider, LLMMessage } from '../services/llm.js';
import {
  toolsToFunctionSchema,
  parseToolCalls,
  executeToolCall,
  AgentContext,
} from './tools.js';
import { logger } from '../utils/logger.js';

export interface AgentStreamOptions {
  maxIterations?: number;
  model?: string;
  temperature?: number;
  signal?: AbortSignal;
  allowedTools?: string[];
}

export interface AgentStreamResult {
  content: string;
  toolCalls: number;
  iterations: number;
  usedTools: string[];
}

export type AgentStatusCallback = (status: {
  phase: 'thinking' | 'thinking_text' | 'tool_start' | 'tool_call' | 'responding' | 'done' | 'error';
  thinkingText?: string;
  toolName?: string;
  toolId?: string;
  toolResult?: string;
  toolData?: Record<string, unknown>;
  error?: string;
}) => void;

export const runAgentStream = async (
  messages: LLMMessage[],
  context: AgentContext,
  onToken: (token: string) => void,
  options: AgentStreamOptions = {},
  onStatus?: AgentStatusCallback
): Promise<AgentStreamResult> => {
  const {
    maxIterations = 5,
    model,
    temperature,
    signal,
    allowedTools,
  } = options;

  const llm = getLLMProvider();

  const tools = context.projectId ? toolsToFunctionSchema(allowedTools) : [];
  const hasTools = tools.length > 0;

  const agentMessages: LLMMessage[] = [...messages];

  let iterations = 0;
  let totalToolCalls = 0;
  const usedTools: string[] = [];
  let finalContent = '';

  const throwIfAborted = () => {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
  };

  onStatus?.({ phase: 'thinking' });

  // 无工具可用，直接流式回答（与普通聊天行为一致，无额外开销）
  if (!hasTools) {
    onStatus?.({ phase: 'responding' });
    finalContent = await llm.chatStream(agentMessages, onToken, { model, temperature, signal });
    onStatus?.({ phase: 'done' });
    return { content: finalContent, toolCalls: 0, iterations: 0, usedTools: [] };
  }

  while (iterations < maxIterations) {
    throwIfAborted();
    iterations++;
    logger.debug({ iteration: iterations }, 'Agent 迭代中...');

    // 决策轮：非流式 + tools，判断是否需要调用工具
    const response = await llm.chat(agentMessages, {
      model,
      temperature,
      tools,
      signal,
    });

    const toolCalls = parseToolCalls(response);

    const assistantMsg: LLMMessage = {
      role: 'assistant',
      content: response.content,
    };

    if (toolCalls.length > 0) {
      assistantMsg.tool_calls = toolCalls.map(tc => ({
        id: tc.id,
        type: 'function' as const,
        function: {
          name: tc.name,
          arguments: JSON.stringify(tc.arguments),
        },
      }));
    }

    agentMessages.push(assistantMsg);

    if (toolCalls.length === 0) {
      // LLM 决定不调用工具，流式输出最终回答
      logger.debug({ iterations }, 'Agent 完成（无工具调用），流式输出最终回答');
      onStatus?.({ phase: 'responding' });

      // 移除草稿回答，用流式重新生成（不传 tools，确保纯文本回答）
      agentMessages.pop();
      finalContent = await llm.chatStream(agentMessages, onToken, { model, temperature, signal });
      break;
    }

    // 有工具调用，如果LLM输出了思考文本，先展示给用户
    if (response.content && response.content.trim()) {
      onStatus?.({ phase: 'thinking_text', thinkingText: response.content.trim() });
    }

    // 执行工具调用
    for (const tc of toolCalls) {
      throwIfAborted();
      totalToolCalls++;
      usedTools.push(tc.name);
      logger.debug({ tool: tc.name }, '执行工具调用');

      const toolArgs = tc.arguments as Record<string, unknown>;
      const startData: Record<string, unknown> = { name: tc.name, arguments: toolArgs };
      onStatus?.({ phase: 'tool_start', toolName: tc.name, toolId: tc.id, toolData: startData });

      const result = await executeToolCall(tc, context);

      const toolData: Record<string, unknown> = { name: tc.name, arguments: toolArgs };
      if (result.documentId) toolData.documentId = result.documentId;
      if (result.documentTitle) toolData.documentTitle = result.documentTitle;
      if (result.versionId) toolData.versionId = result.versionId;
      if (result.oldWordCount !== undefined) toolData.oldWordCount = result.oldWordCount;
      if (result.newWordCount !== undefined) toolData.newWordCount = result.newWordCount;
      if (result.wordDelta !== undefined) toolData.wordDelta = result.wordDelta;
      if (result.isOnlyRename !== undefined) toolData.isOnlyRename = result.isOnlyRename;
      if (!result.documentId && (tc.name === 'create_document' || tc.name === 'update_document')) {
        const idMatch = result.content.match(/文档ID[：:]\s*(\S+)/);
        if (idMatch) toolData.documentId = idMatch[1];
        const titleMatch = result.content.match(/文档[已]?[创建更新]+[：:]\s*\*{0,2}([^**\n]+)/);
        if (titleMatch) toolData.documentTitle = titleMatch[1].trim();
      }

      onStatus?.({ phase: 'tool_call', toolName: tc.name, toolId: tc.id, toolResult: result.content, toolData });

      agentMessages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: result.content,
      });
    }
  }

  // 达到 maxIterations，LLM 仍在调用工具，强制流式总结（不带 tools）
  if (!finalContent) {
    throwIfAborted();
    logger.debug('达到最大迭代次数，强制流式总结');
    onStatus?.({ phase: 'responding' });
    finalContent = await llm.chatStream(agentMessages, onToken, { model, temperature, signal });
  }

  onStatus?.({ phase: 'done' });

  logger.info({ iterations, toolCalls: totalToolCalls, usedTools }, 'Agent 执行完成');

  return {
    content: finalContent,
    toolCalls: totalToolCalls,
    iterations,
    usedTools,
  };
};

export const simpleChatStream = async (
  messages: LLMMessage[],
  onToken: (token: string) => void,
  options: { model?: string; temperature?: number; max_tokens?: number } = {}
): Promise<string> => {
  const llm = getLLMProvider();
  return llm.chatStream(messages, onToken, options);
};

export default {
  runAgentStream,
  simpleChatStream,
};
