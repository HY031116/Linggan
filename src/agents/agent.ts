import { getLLMProvider, createLLMProviderFor, LLMMessage, FinishReason } from '../services/llm.js';
import {
  toolsToFunctionSchema,
  executeToolCall,
  getTool,
  AgentContext,
  READ_ONLY_TOOLS,
  WRITE_TOOLS,
  SUB_AGENT_TOOLS,
  CONTEXT_TOOLS,
} from './tools.js';
import {
  countRequestTokens,
  countContextTokens,
  selectContext,
} from '../services/context-budget.js';
import { ContextNotebook } from '../services/context-notebook.js';
import { resolveContextLimits } from '../services/model-context.js';
import type { LLMOptions } from '../services/llm.js';
import { logger } from '../utils/logger.js';
import { getConfig } from '../config/index.js';

// DSML 兜底清理正则：工具调用轮次已在 llm.ts 协议层完全静默隔离，此正则仅作为最终文本流的安全网
// 匹配任何变体（半角|全角｜任意空格）的 DSML 开标签到字符串结尾
const DSML_BLOCK_PATTERN = /<\s*[|｜][\s|｜]*DSML[\s\S]*$/i;

const stripDSML = (text: string): string => {
  return text.replace(DSML_BLOCK_PATTERN, '').trimEnd();
};

const createSanitizedStream = (
  llm: Pick<ReturnType<typeof getLLMProvider>, 'chatStream'>,
  messages: LLMMessage[],
  onToken: (token: string) => void,
  options: {
    model?: string;
    temperature?: number;
    max_tokens?: number;
    signal?: AbortSignal;
    onReasoningToken?: (token: string) => void;
  },
  directive = '请现在直接提交最终回答，不再调用任何工具。仅根据已有资料和工具结果回答；缺少证据的内容标为未知，未完成的部分明确说明。优先交付关键结论与依据，控制篇幅，避免重复铺陈。',
) => {
  const finalMessages: LLMMessage[] = [...messages, { role: 'user', content: directive }];
  return llm.chatStream(finalMessages, onToken, { ...options, tools: [] }).then((result) => {
    const stripped = stripDSML(result.content || '');
    if (stripped.length < (result.content || '').length) {
      logger.warn('最终文本流中检测到DSML标记，已兜底清理');
    }
    if (result.tool_calls?.length || result.finishReason === 'tool_calls') {
      throw new Error('最终回答交付失败：模型在禁止工具的回答阶段仍返回工具调用，未继续执行。');
    }
    if (!stripped.trim()) {
      throw new Error('最终回答交付失败：模型未返回有效正文。请缩小任务范围或检查模型输出配置。');
    }
    return { content: stripped, finishReason: result.finishReason };
  });
};

export interface AgentStreamOptions {
  maxIterations?: number;
  /** Hard cap for provider requests in this run, including context-note extraction. */
  maxLLMRequests?: number;
  /** Optional output-token cap applied to each provider request. */
  maxOutputTokensPerRequest?: number;
  /** Metadata-only request telemetry; message bodies are never exposed. */
  onLLMRequest?: (event: {
    phase: 'start' | 'finish';
    index: number;
    kind: 'agent' | 'context_note';
    promptTokens?: number;
    completionTokens?: number;
    maxOutputTokens: number;
    estimated?: boolean;
  }) => void;
  model?: string;
  /**
   * 指定本 Agent 运行使用的 LLM 供应商（多智能体专家级模型绑定）。
   * 传入时用 createLLMProviderFor 构建独立实例（凭据取该供应商 vault 槽位），
   * 凭据不完整/未知供应商时自动回退全局主模型（modelBinding.fallback=true 标记）。
   * 与 model 字段配合：model 同时作为该供应商的模型指定（为空用槽位记忆模型）。
   */
  providerId?: string;
  /**
   * 指定 providerId 时是否要求绑定必须成功（视觉路由 fail-closed）。
   * 默认 false：专家模型凭据不完整时回退主模型；true 时凭据/模型缺失直接抛错，
   * 绝不把含图片的请求静默发给可能不支持视觉的文本模型。
   */
  requireProviderBinding?: boolean;
  temperature?: number;
  signal?: AbortSignal;
  allowedTools?: string[];
  /**
   * 当 Agent 产生需要持久化的中间消息（assistant tool_calls / tool 结果）时回调。
   * 调用方负责将其追加到对话状态与 DB。最终 assistant 文本消息由调用方自行持久化。
   */
  onPersistMessage?: (msg: LLMMessage) => void;
  /**
   * ReAct 循环中 LLM 调用产生的"思考文本"流式 token 回调。
   * 触发时机：模型在 tool_calls 前输出的 content（即 thought）。
   * 注意：最终回答轮次（无 tool_calls）的 content 不走此回调，仍走 onToken。
   */
  onThoughtToken?: (token: string) => void;
  /**
   * 推理模型（如 DeepSeek-R1、Claude thinking）原生思考链流式回调。
   * 触发时机：delta.reasoning_content 字段到达时。
   * 与 onThoughtToken（content 字段）独立，渲染为 reasoning-card 而非 thought-card。
   */
  onReasoningToken?: (token: string) => void;
  /** 工具参数流式增量，仅用于实时预览；工具仍须等待完整参数与 finishReason 后执行。 */
  onToolCallArgumentsDelta?: (event: {
    index: number;
    id?: string;
    name?: string;
    delta: string;
    argumentsText: string;
  }) => void;
}

export interface AgentStreamResult {
  content: string;
  toolCalls: number;
  iterations: number;
  usedTools: string[];
  finishReason: FinishReason;
  /** 累计 token 统计（跨所有 LLM 调用），流式场景为估算值 */
  tokenUsage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    contextWindow: number;
    estimated: boolean;
  };
  /**
   * 实际生效的模型绑定信息（仅 options.providerId 传入时填充）。
   * fallback=true 表示指定供应商凭据不完整，已回退主模型运行（上层据此上板提示）。
   */
  modelBinding?: {
    provider: string;
    model: string;
    fallback: boolean;
  };
}

export type AgentStatusCallback = (status: {
  phase:
    | 'thinking'
    | 'thinking_start'
    | 'thinking_end'
    | 'tool_start'
    | 'tool_call'
    | 'responding'
    | 'done'
    | 'error'
    | 'token_warning'
    | 'context_update';
  toolName?: string;
  toolId?: string;
  toolResult?: string;
  toolData?: Record<string, unknown>;
  error?: string;
}) => void;

const emitContentAsStream = (content: string, onToken: (token: string) => void): string => {
  if (!content) return '';
  const clean = stripDSML(content);
  if (!clean) return '';
  const chunkSize = 20;
  for (let i = 0; i < clean.length; i += chunkSize) {
    onToken(clean.substring(i, i + chunkSize));
  }
  return clean;
};

const WRITE_TOOL_NAMES = new Set(['create_document', 'update_document', 'edit_document']);
const READ_TOOL_NAMES = new Set(READ_ONLY_TOOLS);
const MUTATING_TOOLS = new Set(
  Array.from(WRITE_TOOLS).filter((name) => !READ_TOOL_NAMES.has(name)),
);

const extractDocRefFromResult = (content: string): { docId?: string; docTitle?: string } => {
  const result: { docId?: string; docTitle?: string } = {};
  const idMatch = content.match(/文档ID[：:]\s*(\S+)/);
  if (idMatch) result.docId = idMatch[1];
  const titleMatch = content.match(/文档[已]?[创建更新]+[：:]\s*\*{0,2}([^*\n]+)/);
  if (titleMatch) result.docTitle = titleMatch[1].trim();
  return result;
};

export const runAgentStream = async (
  messages: LLMMessage[],
  context: AgentContext,
  onToken: (token: string) => void,
  options: AgentStreamOptions = {},
  onStatus?: AgentStatusCallback,
): Promise<AgentStreamResult> => {
  const {
    // 20（docs/DESIGN-TASK.md M1）：配合任务级工作流需要"读全项目 → 写 → 自检 → 复检"的轮次深度；
    // 原值 10 只够"读 2 篇 + 改 1 篇 + 自检一次"。写后验证钩子回喂的缺口需要额外轮次消化。
    maxIterations = 20,
    maxLLMRequests,
    maxOutputTokensPerRequest,
    onLLMRequest,
    model,
    providerId,
    requireProviderBinding,
    temperature,
    signal,
    allowedTools: optionsAllowedTools,
    onPersistMessage,
    onThoughtToken,
    onReasoningToken,
    onToolCallArgumentsDelta,
  } = options;

  if (maxLLMRequests !== undefined && (!Number.isInteger(maxLLMRequests) || maxLLMRequests < 1)) {
    throw new Error('maxLLMRequests must be a positive integer');
  }
  if (
    maxOutputTokensPerRequest !== undefined &&
    (!Number.isInteger(maxOutputTokensPerRequest) || maxOutputTokensPerRequest < 1)
  ) {
    throw new Error('maxOutputTokensPerRequest must be a positive integer');
  }

  // LLM 实例解析：providerId 指定时构建专家级独立实例（多智能体模型绑定），
  // 凭据不完整/未知供应商回退全局主模型并标记 fallback，供上层上板提示
  let llm = getLLMProvider();
  let effectiveModel = model;
  let modelBinding: AgentStreamResult['modelBinding'];
  if (providerId) {
    const created = createLLMProviderFor(providerId, model, {
      required: requireProviderBinding === true,
    });
    if (created.provider && created.model) {
      llm = created.provider;
      effectiveModel = created.model;
      modelBinding = { provider: providerId, model: created.model, fallback: false };
      logger.info({ provider: providerId, model: created.model }, '指定模型绑定生效');
    } else if (requireProviderBinding) {
      // fail-closed：视觉路由绑定失败时直接中止，不回退文本模型。
      throw new Error(
        created.error ||
          '识图模型不可用，请在设置 → 识图模型中选择同时支持视觉输入和 Function Calling 的模型',
      );
    } else {
      const fallbackConfig = getConfig().llm;
      effectiveModel = fallbackConfig.model;
      modelBinding = {
        provider: fallbackConfig.provider,
        model: fallbackConfig.model,
        fallback: true,
      };
      logger.warn(
        { provider: providerId, fallbackProvider: fallbackConfig.provider },
        '专家模型绑定不可用，已回退主模型',
      );
    }
  }

  // 单次请求容量告警与累计调用消耗分别统计。
  // 第一性原则：流式 API 通常不返回 usage（需 stream_options 支持且 provider 兼容），
  // 这里用本地估算（estimateMessagesTokens/estimateTokens）做近似统计，足以支撑阈值告警
  const llmConfig = getConfig().llm;
  let limits =
    llm.getContextLimits?.(effectiveModel) ??
    resolveContextLimits(
      getConfig(),
      modelBinding?.provider ?? llmConfig.provider,
      effectiveModel ?? llmConfig.model,
    );
  const contextWindow = limits.contextWindow;
  const warningThreshold = Math.floor(contextWindow * 0.8); // 80% 告警
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let tokenWarningEmitted = false;

  const accumulateTokens = (promptTokens: number, completionTokens: number) => {
    totalPromptTokens += promptTokens;
    totalCompletionTokens += completionTokens;
  };

  const agentMessages: LLMMessage[] = [...messages];
  let llmRequestCount = 0;
  const beginLLMRequest = (
    kind: 'agent' | 'context_note',
    requestMessages: LLMMessage[],
    maxOutputTokens: number,
    tools: LLMOptions['tools'] = [],
  ): number => {
    if (maxLLMRequests !== undefined && llmRequestCount >= maxLLMRequests) {
      throw new Error(`Agent LLM request limit reached (${maxLLMRequests})`);
    }
    const index = ++llmRequestCount;
    onLLMRequest?.({
      phase: 'start',
      index,
      kind,
      promptTokens: countRequestTokens(requestMessages, tools),
      maxOutputTokens,
      estimated: true,
    });
    return index;
  };
  const finishLLMRequest = (
    index: number,
    kind: 'agent' | 'context_note',
    maxOutputTokens: number,
    promptTokens: number,
    completionTokens: number,
    estimated: boolean,
  ): void => {
    onLLMRequest?.({
      phase: 'finish',
      index,
      kind,
      promptTokens,
      completionTokens,
      maxOutputTokens,
      estimated,
    });
  };
  let iterations = 0;
  let totalToolCalls = 0;
  const usedTools: string[] = [];
  let finalContent = '';
  let finalFinishReason: FinishReason = null;
  let finalAssistantMessage: LLMMessage | undefined;

  const throwIfAborted = () => {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
  };

  // 工具内部可能 await 一个永不结算的 Promise（如 Worker 挂起、无超时的 IO），
  // abort 打不断不结算的 await —— 用竞速保证取消始终能让 Agent 循环退出。
  // 竞速失败后底层工具调用仍会继续运行，其结果被丢弃（无法取消已开始的同步执行，可接受）。
  const abortableToolRun = <T>(promise: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
      signal?.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (v) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(v);
        },
        (e: unknown) => {
          signal?.removeEventListener('abort', onAbort);
          reject(e);
        },
      );
    });

  const effectiveAllowedTools = (() => {
    if (context.isSubAgent) {
      // 专家子 Agent：使用显式白名单（SUB_AGENT_TOOLS 含 post_message，不在 READ_ONLY_TOOLS 中），
      // 不与 READ_ONLY/WRITE 模式交集，也不受 projectId 快速路径影响（子 Agent 工具由派发方保证）
      return optionsAllowedTools ?? SUB_AGENT_TOOLS;
    }
    if (!context.projectId)
      return optionsAllowedTools
        ? optionsAllowedTools.filter((t) => CONTEXT_TOOLS.includes(t))
        : CONTEXT_TOOLS;
    const modeTools = context.permissionMode === 'edit' ? WRITE_TOOLS : READ_ONLY_TOOLS;
    if (!optionsAllowedTools) return modeTools;
    return modeTools.filter((t) => optionsAllowedTools.includes(t));
  })();

  const notebook = context.contextNotebook ?? new ContextNotebook();
  context = { ...context, contextNotebook: notebook };
  let lastInputTokens = 0;
  let notifiedArchive = false;
  const contextLlm = {
    chatStream: async (
      input: LLMMessage[],
      onToken: (token: string) => void,
      request: LLMOptions = {},
    ) => {
      throwIfAborted();
      limits = llm.getContextLimits?.(effectiveModel) ?? limits;
      let prepared = await notebook.prepare(
        input,
        request.tools || [],
        limits,
        async (messages, options) => {
          const maxOutputTokens = Math.min(
            maxOutputTokensPerRequest ?? Number.POSITIVE_INFINITY,
            options.max_tokens ?? limits.outputTokens,
          );
          const requestIndex = beginLLMRequest('context_note', messages, maxOutputTokens);
          const result = await llm.chat(messages, {
            ...options,
            model: effectiveModel,
            max_tokens: maxOutputTokens,
          });
          const promptTokens = result.usage?.prompt_tokens ?? countRequestTokens(messages);
          const completionTokens =
            result.usage?.completion_tokens ?? countContextTokens(result.content || '');
          accumulateTokens(promptTokens, completionTokens);
          finishLLMRequest(
            requestIndex,
            'context_note',
            maxOutputTokens,
            promptTokens,
            completionTokens,
            !result.usage,
          );
          return result;
        },
        signal,
      );
      throwIfAborted();
      // Extraction usage may calibrate the estimator before the main request is sent.
      const calibrated = llm.getContextLimits?.(effectiveModel) ?? limits;
      if ((calibrated.estimateScale ?? 1) > (limits.estimateScale ?? 1)) {
        const selected = selectContext(
          prepared.messages.filter((m) => m.contextType !== 'notes'),
          request.tools || [],
          calibrated,
        );
        prepared = {
          ...prepared,
          ...selected,
          archived: [...prepared.archived, ...selected.archived],
        };
      }
      limits = calibrated;
      lastInputTokens = prepared.inputTokens;
      const occupied = lastInputTokens + limits.outputTokens + limits.safetyTokens;
      if (!tokenWarningEmitted && occupied > warningThreshold) {
        tokenWarningEmitted = true;
        onStatus?.({
          phase: 'token_warning',
          toolData: {
            inputTokens: lastInputTokens,
            outputTokens: limits.outputTokens,
            safetyTokens: limits.safetyTokens,
            contextWindow,
            ratio: occupied / contextWindow,
            estimated: true,
          },
        });
      }
      onStatus?.({
        phase: 'context_update',
        toolData: {
          inputTokens: lastInputTokens,
          outputTokens: limits.outputTokens,
          safetyTokens: limits.safetyTokens,
          contextWindow,
          estimated: true,
          archivedCount: prepared.archived.length,
          notesSaved: prepared.notesSaved,
          noteError: prepared.noteError,
        },
      });
      if (prepared.archived.length && !notifiedArchive) {
        notifiedArchive = true;
        logger.info(
          { archivedCount: prepared.archived.length, contextWindow },
          '历史已移出活动上下文，原文仍可搜索',
        );
      }
      if (prepared.noteError)
        logger.warn({ error: prepared.noteError }, '工作笔记提取失败，原始历史仍可检索');
      const maxOutputTokens = Math.min(
        maxOutputTokensPerRequest ?? Number.POSITIVE_INFINITY,
        request.max_tokens ?? limits.outputTokens,
        limits.outputTokens,
      );
      const requestIndex = beginLLMRequest(
        'agent',
        prepared.messages,
        maxOutputTokens,
        request.tools,
      );
      const result = await llm.chatStream(prepared.messages, onToken, {
        ...request,
        max_tokens: maxOutputTokens,
      });
      const promptTokens = result.usage?.prompt_tokens ?? lastInputTokens;
      const completionTokens =
        result.usage?.completion_tokens ??
        countContextTokens(
          (result.content || '') + (result.tool_calls ? JSON.stringify(result.tool_calls) : ''),
        );
      accumulateTokens(promptTokens, completionTokens);
      finishLLMRequest(
        requestIndex,
        'agent',
        maxOutputTokens,
        promptTokens,
        completionTokens,
        !result.usage,
      );
      return result;
    },
  };

  onStatus?.({ phase: 'thinking' });

  while (iterations < maxIterations) {
    throwIfAborted();
    iterations++;
    logger.debug({ iteration: iterations }, 'Agent 迭代中...');

    const tools = toolsToFunctionSchema(effectiveAllowedTools);
    const hasTools = tools.length > 0;

    if (!hasTools && iterations === 1) {
      onStatus?.({ phase: 'responding' });
      const res = await createSanitizedStream(contextLlm, agentMessages, onToken, {
        model: effectiveModel,
        temperature,
        signal,
        onReasoningToken,
      });
      throwIfAborted();

      finalContent = res.content;
      finalFinishReason = res.finishReason;
      iterations = 0;
      break;
    }

    const toolDefs = new Map<
      number,
      { id: string; name: string; arguments?: Record<string, unknown> }
    >();

    const executeSingleTool = async (
      tcId: string,
      tcName: string,
      tcArgs: Record<string, unknown>,
    ) => {
      throwIfAborted();
      logger.debug({ tool: tcName }, '执行工具调用');
      const agentTc = { id: tcId, name: tcName, arguments: tcArgs };
      const result = await abortableToolRun(
        executeToolCall(agentTc, context, effectiveAllowedTools),
      );

      const toolData: Record<string, unknown> = { name: tcName, arguments: tcArgs };
      if (result.documentId) toolData.documentId = result.documentId;
      else if (WRITE_TOOL_NAMES.has(tcName) && typeof tcArgs.doc_id === 'string') {
        toolData.documentId = tcArgs.doc_id;
      }
      if (result.documentTitle) toolData.documentTitle = result.documentTitle;
      if (result.projectId) toolData.projectId = result.projectId;
      if (result.versionId) toolData.versionId = result.versionId;
      if (result.oldWordCount !== undefined) toolData.oldWordCount = result.oldWordCount;
      if (result.newWordCount !== undefined) toolData.newWordCount = result.newWordCount;
      if (result.wordDelta !== undefined) toolData.wordDelta = result.wordDelta;
      if (result.isOnlyRename !== undefined) toolData.isOnlyRename = result.isOnlyRename;
      if (result.newContent !== undefined) toolData.newContent = result.newContent;
      if (result.activatedSkillId) toolData.activatedSkillId = result.activatedSkillId;
      if (result.activatedSkillName) toolData.activatedSkillName = result.activatedSkillName;
      if (result.filePath) toolData.filePath = result.filePath;
      if (result.fileType) toolData.fileType = result.fileType;
      if (result.fileChanged !== undefined) toolData.fileChanged = result.fileChanged;
      if (result.sha256) toolData.sha256 = result.sha256;
      toolData.success = result.success;
      if (result.error) toolData.error = result.error;
      if (result.warnings) toolData.warnings = result.warnings;
      if (result.documentDeleted !== undefined) toolData.documentDeleted = result.documentDeleted;
      if (!result.documentId && WRITE_TOOL_NAMES.has(tcName)) {
        const extracted = extractDocRefFromResult(result.content);
        if (extracted.docId) toolData.documentId = extracted.docId;
        if (extracted.docTitle) toolData.documentTitle = extracted.docTitle;
      }

      onStatus?.({
        phase: 'tool_call',
        toolName: tcName,
        toolId: tcId,
        toolResult: result.content,
        toolData,
      });

      return {
        tcId,
        name: tcName,
        content: result.content,
        toolData,
      };
    };

    // 标记一个 ReAct Round 开始：前端据此创建新的 thought-card
    onStatus?.({ phase: 'thinking_start' });
    let roundThinkingEnded = false;
    let thoughtEmitted = false; // 本轮是否已通过 onThoughtToken 推送过思考文本
    const ensureThinkingEnd = () => {
      if (!roundThinkingEnded) {
        roundThinkingEnded = true;
        onStatus?.({ phase: 'thinking_end' });
      }
    };

    const thoughtTokenHandler = onThoughtToken
      ? (token: string) => {
          // thinking_end 后不再追加 thought token，避免 content 与 tool_calls 交错到达污染已完成的 thought
          if (roundThinkingEnded) return;
          thoughtEmitted = true;
          onThoughtToken(token);
        }
      : undefined;

    const streamResult = await contextLlm.chatStream(
      agentMessages,
      thoughtTokenHandler || (() => {}),
      {
        model: effectiveModel,
        temperature,
        tools,
        signal,
        onReasoningToken,
        onToolCallArgumentsDelta,
        onToolCallStart: ({ index, id, name }) => {
          // 工具调用开始 = 思考结束（仅触发一次）
          ensureThinkingEnd();
          toolDefs.set(index, { id, name });
          const startData: Record<string, unknown> = { name, arguments: {} };
          onStatus?.({ phase: 'tool_start', toolName: name, toolId: id, toolData: startData });
          totalToolCalls++;
          usedTools.push(name);
        },
        onToolCallReady: ({ index, id, name, arguments: tcArgs }) => {
          // 安全保护：不在此处立即启动工具执行。
          // 原因：max_tokens 截断时 tool_call arguments 可能不完整，立即执行会用截断参数触发危险操作（如 edit_document 匹配错位置）。
          // 改为只收集 toolDefs，等流式完全结束后根据 finishReason 统一决定执行还是失败。
          const def = toolDefs.get(index);
          if (def) def.arguments = tcArgs;
          const startData: Record<string, unknown> = { name, arguments: tcArgs };
          onStatus?.({ phase: 'tool_start', toolName: name, toolId: id, toolData: startData });
        },
      },
    );

    // 流式完全结束：若未触发过 thinking_end（无工具调用情况），补发
    ensureThinkingEnd();

    const streamContent = streamResult.content || '';
    const streamFinishReason = streamResult.finishReason;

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

      if (streamContent && thoughtEmitted) {
        finalAssistantMessage = assistantMsg;
        // thought 已通过 onThoughtToken 流式推送，前端收到 responding 后将其提升为最终回答
        // 此处不再重复推 onToken，但仍需清理 DSML（与 emitContentAsStream 路径保持一致）
        finalContent = stripDSML(streamContent);
        finalFinishReason = streamFinishReason;
      } else if (streamContent) {
        finalAssistantMessage = assistantMsg;
        // 无 thought 流式（onThoughtToken 未配置或本轮无 content token），正常推最终回答
        finalContent = emitContentAsStream(streamContent, onToken);
        finalFinishReason = streamFinishReason;
      } else {
        agentMessages.pop();
        const res = await createSanitizedStream(contextLlm, agentMessages, onToken, {
          model: effectiveModel,
          temperature,
          signal,
          onReasoningToken,
        });
        throwIfAborted();

        finalContent = res.content;
        finalFinishReason = res.finishReason;
      }
      break;
    }

    // 流式已结束，finishReason 已知。根据 finishReason 决定是否执行工具。
    // 安全保护：finishReason === 'length' 表示 LLM 输出被 max_tokens 截断，
    // 此时所有 tool_call 的 arguments 可能不完整（即使 JSON 解析成功也可能是截断的完整片段），
    // 不应执行任何工具，而是为每个 tool_call 生成错误结果，让 LLM 重新发起完整调用。
    if (streamFinishReason === 'length' && orderedIndices.length > 0) {
      logger.warn(
        { toolCallCount: orderedIndices.length, finishReason: streamFinishReason },
        'LLM 输出因 max_tokens 截断，所有工具调用参数可能不完整，跳过执行并返回错误结果',
      );
      const truncatedResults = orderedIndices.map((idx) => {
        const def = toolDefs.get(idx)!;
        const errorContent = `工具调用 "${def.name}" 未执行：LLM 输出达到 max_tokens 限制，参数可能被截断。请重新发起工具调用并提供完整参数。`;
        const toolData: Record<string, unknown> = {
          name: def.name,
          arguments: def.arguments || {},
          success: false,
          error: 'truncated_by_max_tokens',
        };
        // S1 修复：从截断的参数中提取 doc_id，让前端能清理 ai-updating 状态
        // 没有则前端不做额外清理（如 search_docs 这类只读工具本就不触发 ai-updating）
        const argsDocId = def.arguments?.doc_id as string | undefined;
        if (argsDocId) {
          toolData.documentId = argsDocId;
        }
        // 通知前端工具执行失败（替代正常的 tool_call 事件）
        onStatus?.({
          phase: 'tool_call',
          toolName: def.name,
          toolId: def.id,
          toolResult: errorContent,
          toolData,
        });
        return {
          tcId: def.id,
          name: def.name,
          content: errorContent,
          toolData,
        };
      });
      // 持久化 assistant + tool 消息（保持跨轮次上下文完整）
      onPersistMessage?.(assistantMsg);
      for (const r of truncatedResults) {
        const toolMsg: LLMMessage = {
          role: 'tool',
          tool_call_id: r.tcId,
          content: r.content,
        };
        agentMessages.push(toolMsg);
        onPersistMessage?.(toolMsg);
      }
      // 继续 ReAct 循环，让 LLM 看到错误结果后重新发起完整工具调用
      continue;
    }

    // 正常路径：启动并执行所有工具
    // B5: 根据工具的 executionMode 决定并行/串行
    // - 写工具可能共享项目/对话状态；同轮有写工具时整轮串行，保持模型给出的顺序
    // - 若任一工具声明 sequential，则整轮串行执行（简化实现，避免混合调度复杂度）
    // - 否则全部并行执行（保持当前行为）
    // 设计参考：Pi（pi-mono）的 toolExecution: 'sequential' | 'parallel' + 工具级覆盖
    const hasSequential = orderedIndices.some((idx) => {
      const def = toolDefs.get(idx)!;
      return MUTATING_TOOLS.has(def.name) || getTool(def.name)?.executionMode === 'sequential';
    });

    let allResults: Awaited<ReturnType<typeof executeSingleTool>>[];
    if (hasSequential) {
      logger.debug(
        { toolCount: orderedIndices.length },
        '检测到 sequential 工具，整轮按顺序串行执行',
      );
      allResults = [];
      for (const idx of orderedIndices) {
        const def = toolDefs.get(idx)!;
        const result = await executeSingleTool(def.id, def.name, def.arguments || {});
        allResults.push(result);
      }
    } else {
      // 并行执行（保持当前行为）
      const execPromises = orderedIndices.map((idx) => {
        const def = toolDefs.get(idx)!;
        return executeSingleTool(def.id, def.name, def.arguments || {});
      });
      allResults = await Promise.all(execPromises);
    }

    // 所有工具结果就绪，原子化持久化整组消息
    onPersistMessage?.(assistantMsg);
    for (const r of allResults) {
      const toolMsg: LLMMessage = {
        role: 'tool',
        tool_call_id: r.tcId,
        content: r.content,
      };
      agentMessages.push(toolMsg);
      onPersistMessage?.(toolMsg);
    }
  }

  if (!finalContent.trim()) {
    throwIfAborted();
    logger.debug('达到最大迭代次数或无最终内容，流式生成回答');
    onStatus?.({ phase: 'responding' });
    const res = await createSanitizedStream(contextLlm, agentMessages, onToken, {
      model: effectiveModel,
      temperature,
      signal,
      onReasoningToken,
    });
    throwIfAborted();

    finalContent = res.content;
    finalFinishReason = res.finishReason;
  }

  if (finalFinishReason === 'length' && finalContent.trim()) {
    throwIfAborted();
    const continuationMessages = agentMessages.map((message) => ({ ...message }));
    const lastMessage = continuationMessages.at(-1);
    if (
      finalAssistantMessage &&
      agentMessages.at(-1) === finalAssistantMessage &&
      lastMessage?.role === 'assistant' &&
      !lastMessage.tool_calls
    ) {
      // 用清理过的交付正文替换原始流内容，避免 DSML 被重复带入续写上下文。
      lastMessage.content = finalContent;
    } else {
      continuationMessages.push({ role: 'assistant', content: finalContent });
    }
    let continuation: Awaited<ReturnType<typeof createSanitizedStream>> | undefined;
    try {
      continuation = await createSanitizedStream(
        contextLlm,
        continuationMessages,
        () => {},
        { model: effectiveModel, temperature, signal, onReasoningToken },
        '上一条assistant回答因输出长度限制而中断。请从中断处继续，避免复述已完成内容，不要调用工具；简洁补齐用户请求中尚未回答的部分，并标清未完成或未知内容。',
      );
      throwIfAborted();
    } catch (error) {
      if (signal?.aborted) throw error;
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        '回答续写未能完成；保留原文并标记不完整',
      );
    }
    if (continuation?.content.trim()) {
      const separator = '\n\n';
      finalContent += separator + continuation.content;
      onToken(separator + continuation.content);
      if (continuation.finishReason === 'stop') {
        finalFinishReason = 'stop';
      }
    }
  }

  if (finalFinishReason === 'length') {
    const notice = '\n\n> 回答达到输出长度上限，内容不完整，请勿视为完整交付。';
    finalContent += notice;
    onToken(notice);
  }
  onStatus?.({ phase: 'done' });

  logger.info(
    {
      iterations,
      toolCalls: totalToolCalls,
      usedTools,
      finishReason: finalFinishReason,
      contentLen: finalContent.length,
      tokenUsage: {
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        totalTokens: totalPromptTokens + totalCompletionTokens,
        contextWindow,
      },
    },
    'Agent 执行完成',
  );

  return {
    content: finalContent,
    toolCalls: totalToolCalls,
    iterations,
    usedTools,
    finishReason: finalFinishReason,
    ...(modelBinding ? { modelBinding } : {}),
    tokenUsage: {
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      totalTokens: totalPromptTokens + totalCompletionTokens,
      contextWindow,
      estimated: true,
    },
  };
};

export default {
  runAgentStream,
};
