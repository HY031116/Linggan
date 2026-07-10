import { getLLMProvider, LLMMessage, FinishReason } from '../services/llm.js';
import { toolsToFunctionSchema, executeToolCall, AgentContext, READ_ONLY_TOOLS, WRITE_TOOLS } from './tools.js';
import { logger } from '../utils/logger.js';

// DSML 工具调用标记前缀正则，覆盖：
// - 半角单竖线 <|DSML|>（原始假设）
// - 全角双竖线 <｜｜DSML｜｜>（DeepSeek 实际输出，U+FF5C）
// - 其他可能的字符宽度/数量变体
// 竖线字符类：| (U+007C 半角) 和 ｜ (U+FF5C 全角)
const DSML_PATTERN = /<[|｜]+DSML[|｜]+/;
// 流式缓冲保留长度：足够容纳可能的最长 DSML 前缀，防止跨 token 截断
// 已知最长前缀 <｜｜DSML｜｜ = 9 字符，保守保留 10
const DSML_PREFIX_MAX_LEN = 10;

const stripDSML = (text: string): string => {
  const match = DSML_PATTERN.exec(text);
  if (!match) return text;
  return text.substring(0, match.index);
};

const createSanitizedStream = (
  llm: ReturnType<typeof getLLMProvider>,
  messages: LLMMessage[],
  onToken: (token: string) => void,
  options: { model?: string; temperature?: number; max_tokens?: number; signal?: AbortSignal },
) => {
  let dsmlDetected = false;
  let pendingBuffer = '';
  let cleanContent = '';

  const safeOnToken = (token: string) => {
    if (dsmlDetected) return;
    pendingBuffer += token;

    const match = DSML_PATTERN.exec(pendingBuffer);
    if (match) {
      dsmlDetected = true;
      const cleanPart = pendingBuffer.substring(0, match.index);
      if (cleanPart) {
        cleanContent += cleanPart;
        onToken(cleanPart);
      }
      pendingBuffer = '';
      logger.warn('检测到DSML工具调用标记泄露到流式输出，已截断');
      return;
    }

    const safeFlushLen = Math.max(0, pendingBuffer.length - DSML_PREFIX_MAX_LEN);
    if (safeFlushLen > 0) {
      const safe = pendingBuffer.substring(0, safeFlushLen);
      cleanContent += safe;
      onToken(safe);
      pendingBuffer = pendingBuffer.substring(safeFlushLen);
    }
  };

  const finish = () => {
    if (dsmlDetected || !pendingBuffer) return;
    const originalLen = pendingBuffer.length;
    const clean = stripDSML(pendingBuffer);
    pendingBuffer = '';
    if (clean) {
      cleanContent += clean;
      onToken(clean);
    }
    if (clean.length < originalLen) {
      dsmlDetected = true;
      logger.warn('finish中检测到DSML标记，已截断');
    }
  };

  const streamPromise = llm.chatStream(messages, safeOnToken, options).then((result) => {
    finish();
    if (dsmlDetected) {
      return { content: cleanContent, finishReason: result.finishReason };
    }
    const stripped = stripDSML(result.content);
    if (stripped.length < result.content.length) {
      logger.warn('流式返回内容包含DSML标记，已截断');
    }
    return {
      content: stripped.length < result.content.length ? stripped : cleanContent || stripped,
      finishReason: result.finishReason,
    };
  });

  return streamPromise;
};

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
  finishReason: FinishReason;
  toolResults: Array<{ toolName: string; docId?: string; content: string }>;
}

export type AgentStatusCallback = (status: {
  phase:
    'thinking' | 'thinking_text' | 'tool_start' | 'tool_call' | 'responding' | 'done' | 'error';
  thinkingText?: string;
  toolName?: string;
  toolId?: string;
  toolResult?: string;
  toolData?: Record<string, unknown>;
  error?: string;
}) => void;

const emitContentAsStream = (content: string, onToken: (token: string) => void): string => {
  if (!content) return '';
  const clean = stripDSML(content);
  if (clean) {
    onToken(clean);
  }
  return clean;
};

export const runAgentStream = async (
  messages: LLMMessage[],
  context: AgentContext,
  onToken: (token: string) => void,
  options: AgentStreamOptions = {},
  onStatus?: AgentStatusCallback,
): Promise<AgentStreamResult> => {
  const { maxIterations = 5, model, temperature, signal } = options;

  const llm = getLLMProvider();

  const agentMessages: LLMMessage[] = [...messages];

  let iterations = 0;
  let totalToolCalls = 0;
  const usedTools: string[] = [];
  const toolResults: Array<{ toolName: string; docId?: string; content: string }> = [];
  let finalContent = '';
  let finalFinishReason: FinishReason = null;

  const throwIfAborted = () => {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
  };

  onStatus?.({ phase: 'thinking' });

  while (iterations < maxIterations) {
    throwIfAborted();
    iterations++;
    logger.debug({ iteration: iterations }, 'Agent 迭代中...');

    const currentAllowedTools = context.projectId
      ? (context.permissionMode === 'edit' ? WRITE_TOOLS : READ_ONLY_TOOLS)
      : [];
    const tools = context.projectId ? toolsToFunctionSchema(currentAllowedTools) : [];
    const hasTools = tools.length > 0;

    if (!hasTools && iterations === 1) {
      onStatus?.({ phase: 'responding' });
      const res = await createSanitizedStream(llm, agentMessages, onToken, {
        model,
        temperature,
        signal,
      });
      finalContent = res.content;
      finalFinishReason = res.finishReason;
      onStatus?.({ phase: 'done' });
      return {
        content: finalContent,
        toolCalls: 0,
        iterations: 0,
        usedTools: [],
        toolResults: [],
        finishReason: finalFinishReason,
      };
    }

    let contentBuffer = '';
    let seenToolCall = false;
    const toolDefs = new Map<
      number,
      { id: string; name: string; arguments?: Record<string, unknown> }
    >();
    const toolExecutions = new Map<
      number,
      Promise<{
        tcId: string;
        name: string;
        content: string;
        cachedEntry: { toolName: string; docId?: string; content: string };
        toolData: Record<string, unknown>;
      }>
    >();
    let lastSentThinking = '';

    const flushThinking = () => {
      const clean = stripDSML(contentBuffer).trim();
      if (clean !== lastSentThinking) {
        lastSentThinking = clean;
        if (clean) {
          onStatus?.({ phase: 'thinking_text', thinkingText: clean });
        }
      }
    };

    const executeSingleTool = async (
      tcId: string,
      tcName: string,
      tcArgs: Record<string, unknown>,
    ) => {
      throwIfAborted();
      logger.debug({ tool: tcName }, '执行工具调用');
      const agentTc = { id: tcId, name: tcName, arguments: tcArgs };
      const result = await executeToolCall(agentTc, context);

      const toolData: Record<string, unknown> = { name: tcName, arguments: tcArgs };
      if (result.documentId) toolData.documentId = result.documentId;
      if (result.documentTitle) toolData.documentTitle = result.documentTitle;
      if (result.versionId) toolData.versionId = result.versionId;
      if (result.oldWordCount !== undefined) toolData.oldWordCount = result.oldWordCount;
      if (result.newWordCount !== undefined) toolData.newWordCount = result.newWordCount;
      if (result.wordDelta !== undefined) toolData.wordDelta = result.wordDelta;
      if (result.isOnlyRename !== undefined) toolData.isOnlyRename = result.isOnlyRename;
      if (result.newContent !== undefined) toolData.newContent = result.newContent;
      toolData.success = result.success;
      if (result.error) toolData.error = result.error;
      if (!result.documentId && (tcName === 'create_document' || tcName === 'update_document' || tcName === 'edit_document')) {
        const idMatch = result.content.match(/文档ID[：:]\s*(\S+)/);
        if (idMatch) toolData.documentId = idMatch[1];
        const titleMatch = result.content.match(/文档[已]?[创建更新]+[：:]\s*\*{0,2}([^**\n]+)/);
        if (titleMatch) toolData.documentTitle = titleMatch[1].trim();
      }

      onStatus?.({
        phase: 'tool_call',
        toolName: tcName,
        toolId: tcId,
        toolResult: result.content,
        toolData,
      });

      let resultDocId: string | undefined =
        result.documentId || (toolData.documentId as string | undefined);
      if (!resultDocId && (tcName === 'create_document' || tcName === 'update_document' || tcName === 'edit_document')) {
        const idMatch = result.content.match(/文档ID[：:]\s*(\S+)/);
        if (idMatch) resultDocId = idMatch[1];
      }

      const MAX_TOOL_RESULT_CACHE = 4000;
      let cachedContent = result.content;
      if (cachedContent.length > MAX_TOOL_RESULT_CACHE) {
        cachedContent =
          cachedContent.substring(0, MAX_TOOL_RESULT_CACHE) +
          `\n\n...（工具返回内容过长，已截断至${MAX_TOOL_RESULT_CACHE}字，如需更多请再次调用工具）`;
      }

      return {
        tcId,
        name: tcName,
        content: result.content,
        cachedEntry: { toolName: tcName, docId: resultDocId, content: cachedContent },
        toolData,
      };
    };

    const streamResult = await llm.chatStream(
      agentMessages,
      (token) => {
        contentBuffer += token;
        if (seenToolCall) {
          flushThinking();
        }
      },
      {
        model,
        temperature,
        tools,
        signal,
        onToolCallStart: ({ index, id, name }) => {
          if (!seenToolCall) {
            seenToolCall = true;
            flushThinking();
          }
          toolDefs.set(index, { id, name });
          const startData: Record<string, unknown> = { name, arguments: {} };
          onStatus?.({ phase: 'tool_start', toolName: name, toolId: id, toolData: startData });
          totalToolCalls++;
          usedTools.push(name);
        },
        onToolCallReady: ({ index, id, name, arguments: tcArgs }) => {
          const def = toolDefs.get(index);
          if (def) def.arguments = tcArgs;
          if (toolExecutions.has(index)) return;
          const startData: Record<string, unknown> = { name, arguments: tcArgs };
          onStatus?.({ phase: 'tool_start', toolName: name, toolId: id, toolData: startData });
          const execPromise = executeSingleTool(id, name, tcArgs);
          toolExecutions.set(index, execPromise);
        },
      },
    );

    const streamContent = stripDSML(streamResult.content || '');
    const streamFinishReason = streamResult.finishReason;

    if (seenToolCall) {
      flushThinking();
    }

    const orderedIndices = Array.from(toolDefs.keys()).sort((a, b) => a - b);
    const hasAnyTool = orderedIndices.length > 0;

    const assistantMsg: LLMMessage = {
      role: 'assistant',
      content: streamContent,
    };

    if (hasAnyTool) {
      assistantMsg.tool_calls = orderedIndices.map((idx) => {
        const def = toolDefs.get(idx)!;
        const args = def.arguments || {};
        return {
          id: def.id,
          type: 'function' as const,
          function: {
            name: def.name,
            arguments: JSON.stringify(args),
          },
        };
      });
    }

    agentMessages.push(assistantMsg);

    if (!hasAnyTool) {
      logger.debug(
        { iterations, finishReason: streamFinishReason, contentLen: streamContent.length },
        'Agent 完成（无工具调用）',
      );
      onStatus?.({ phase: 'responding' });

      if (streamContent) {
        finalContent = emitContentAsStream(streamContent, onToken);
        finalFinishReason = streamFinishReason;
      } else {
        agentMessages.pop();
        const res = await createSanitizedStream(llm, agentMessages, onToken, {
          model,
          temperature,
          signal,
        });
        finalContent = res.content;
        finalFinishReason = res.finishReason;
      }
      break;
    }

    const allResults = await Promise.all(orderedIndices.map((idx) => toolExecutions.get(idx)!));

    for (const r of allResults) {
      agentMessages.push({
        role: 'tool',
        tool_call_id: r.tcId,
        content: r.content,
      });
      toolResults.push(r.cachedEntry);
    }
  }

  if (!finalContent) {
    throwIfAborted();
    logger.debug('达到最大迭代次数或无最终内容，流式生成回答');
    onStatus?.({ phase: 'responding' });
    const res = await createSanitizedStream(llm, agentMessages, onToken, {
      model,
      temperature,
      signal,
    });
    finalContent = res.content;
    finalFinishReason = res.finishReason;
  }

  onStatus?.({ phase: 'done' });

  logger.info(
    {
      iterations,
      toolCalls: totalToolCalls,
      usedTools,
      finishReason: finalFinishReason,
      contentLen: finalContent.length,
    },
    'Agent 执行完成',
  );

  return {
    content: finalContent,
    toolCalls: totalToolCalls,
    iterations,
    usedTools,
    finishReason: finalFinishReason,
    toolResults,
  };
};

export const simpleChatStream = async (
  messages: LLMMessage[],
  onToken: (token: string) => void,
  options: { model?: string; temperature?: number; max_tokens?: number; signal?: AbortSignal } = {},
): Promise<{ content: string; finishReason: FinishReason }> => {
  const llm = getLLMProvider();
  return createSanitizedStream(llm, messages, onToken, options);
};

export default {
  runAgentStream,
  simpleChatStream,
};
