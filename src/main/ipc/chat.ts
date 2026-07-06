import type { IpcMain, WebContents } from 'electron';
import { getLLMProvider, LLMMessage } from '../../services/llm.js';
import {
  generateGDDStream,
  initGuideState,
  processGuideAnswer,
  generateGDDFromGuide,
  GuideState,
} from '../../agents/gdd-generator.js';
import { runAgentStream } from '../../agents/agent.js';
import { getCurrentProjectId } from './project.js';
import { getConfig } from '../../config/index.js';
import { logger } from '../../utils/logger.js';
import {
  getOrCreateConversation,
  addMessage as persistMessage,
  clearConversation as clearConv,
} from '../services/conversation.js';
import {
  getDocumentById,
  readDocumentContent,
  updateDocument,
} from '../services/document.js';

// ============================================================================
// Types
// ============================================================================

export type Mode = 'chat' | 'guide' | 'doc_edit';

export type DoneType =
  | 'text'
  | 'gdd_generated'
  | 'doc_edit_start'
  | 'doc_edited'
  | 'doc_edit_end'
  | 'doc_edit_error';

interface ConversationState {
  messages: LLMMessage[];
  guideState: GuideState | null;
  mode: Mode;
  templateId: string;
  conversationId: string;
  editingDocId: string | null;
  abortController: AbortController | null;
}

interface RespondPayload {
  content: string;
  type: DoneType;
  projectId: string | null;
  documentId?: string;
  toolCalls?: number;
  usedTools?: string[];
}

interface DispatchCtx {
  message: string;
  projectId: string | null;
  documentId: string | undefined;
  conv: ConversationState;
  sender: WebContents;
  signal: AbortSignal;
}

type DispatchResult = { success: true } | { success: false; error: string; type: 'error' };

type CommandHandler = (ctx: DispatchCtx) => Promise<DispatchResult>;

// ============================================================================
// State
// ============================================================================

const conversations: Map<string, ConversationState> = new Map();

const SYSTEM_PROMPT: LLMMessage = {
  role: 'system',
  content: '你是一个专业的游戏设计文档助手，可以帮助用户生成、管理和迭代游戏设计文档（GDD）。用户可以：\n1. 描述游戏想法，帮你生成 GDD\n2. 提问关于游戏设计的问题\n3. 要求修改或迭代已有文档\n4. 使用 /gdd 命令开始生成GDD（/gdd mini 迷你版，/gdd standard 标准版）\n5. 使用 /edit 命令修改当前打开的文档\n请用简洁专业的语气回答。',
};

// ============================================================================
// State Machine (single transition point)
// ============================================================================

/**
 * Explicit state machine transition. All mode / editingDocId / guideState changes
 * MUST go through this function so that transition invariants are enforced in
 * a single place.
 *
 * Invariants:
 *   - mode === 'chat'      => editingDocId === null && guideState === null
 *   - mode === 'guide'     => editingDocId === null
 *   - mode === 'doc_edit'  => guideState === null
 */
export const enterMode = (
  conv: ConversationState,
  next: Mode,
  patch?: Partial<Pick<ConversationState, 'editingDocId' | 'guideState' | 'templateId'>>
): void => {
  conv.mode = next;

  if (next === 'chat') {
    conv.editingDocId = null;
    conv.guideState = null;
  } else if (next === 'guide') {
    conv.editingDocId = null;
  } else if (next === 'doc_edit') {
    conv.guideState = null;
  }

  if (patch) {
    if ('editingDocId' in patch) conv.editingDocId = patch.editingDocId ?? null;
    if ('guideState' in patch) conv.guideState = patch.guideState ?? null;
    if ('templateId' in patch && patch.templateId) conv.templateId = patch.templateId;
  }
};

// ============================================================================
// Unified response outlets (single send point)
// ============================================================================

const respond = (sender: WebContents, payload: RespondPayload): { success: true } => {
  sender.send('chat:stream-done', {
    toolCalls: 0,
    ...payload,
  });
  return { success: true };
};

const respondError = (
  sender: WebContents,
  error: string
): { success: false; error: string; type: 'error' } => {
  sender.send('chat:stream-error', { error });
  return { success: false, error, type: 'error' };
};

// ============================================================================
// Prompts
// ============================================================================

const DOC_EDIT_SYSTEM_PROMPT = (docTitle: string, docContent: string): string => {
  const MAX_CONTEXT = 12000;
  const truncated = docContent.length > MAX_CONTEXT
    ? docContent.substring(0, MAX_CONTEXT) + '\n\n...（文档过长，以上为开头部分）'
    : docContent;

  return `你正在帮助用户修改一份游戏设计文档。

文档标题：${docTitle}

当前文档内容：
---
${truncated}
---

用户会提出修改要求。你必须根据用户的要求，输出**完整的修改后文档**（Markdown格式）。

规则：
1. 直接输出完整文档内容，不要添加任何解释、开场白或结束语
2. 保留文档原有的整体结构和未被修改的部分
3. 只修改用户要求的部分，其他内容保持不变
4. 不要输出 \`\`\`markdown 代码块标记，直接输出Markdown内容
5. 确保文档格式完整、可读`;
};

const DOC_CONTEXT_PROMPT = (docTitle: string, docContent: string): string => {
  const MAX_CONTEXT = 3000;
  const truncated = docContent.length > MAX_CONTEXT
    ? docContent.substring(0, MAX_CONTEXT) + '\n\n...'
    : docContent;

  return `\n\n当前用户正在查看文档「${docTitle}」，文档内容如下（参考用）：\n---\n${truncated}\n---\n\n如果用户的问题与该文档相关，请基于文档内容回答。如果用户明确要求修改文档，请提示用户使用 /edit 命令或点击"修改文档"按钮。`;
};

// ============================================================================
// Helpers
// ============================================================================

const loadConversationState = (projectId: string | null): ConversationState => {
  const key = projectId || 'default';
  if (conversations.has(key)) {
    return conversations.get(key)!;
  }

  const { conversation, messages } = getOrCreateConversation(projectId);
  const state: ConversationState = {
    messages: messages.length > 0 ? messages : [SYSTEM_PROMPT],
    guideState: null,
    mode: 'chat',
    templateId: 'mini',
    conversationId: conversation.id,
    editingDocId: null,
    abortController: null,
  };
  conversations.set(key, state);
  return state;
};

const addMessage = (conv: ConversationState, role: LLMMessage['role'], content: string) => {
  conv.messages.push({ role, content });
  persistMessage(conv.conversationId, role, content);
};

const initLLMConfig = () => {
  const config = getConfig();
  const llm = getLLMProvider();
  llm.updateConfig({
    api_key: config.llm.api_key,
    base_url: config.llm.base_url,
    model: config.llm.model,
    temperature: config.llm.temperature,
    max_tokens: config.llm.max_tokens,
  });
};

export const parseGddCommand = (message: string): { templateId: string; description: string } => {
  const parts = message.trim().split(/\s+/);
  const subCommand = parts[1];

  let templateId = 'mini';
  let description = '';

  if (subCommand === 'mini' || subCommand === 'standard') {
    templateId = subCommand;
    description = parts.slice(2).join(' ');
  } else {
    description = parts.slice(1).join(' ');
  }

  return { templateId, description };
};

const streamGDDToDocument = async (
  projectId: string,
  description: string,
  templateId: string,
  sender: WebContents,
  signal?: AbortSignal
): Promise<{ success: boolean; document?: any; error?: string; aborted?: boolean }> => {
  let streamDocId: string | null = null;
  let accumulatedContent = '';

  try {
    const result = await generateGDDStream(
      projectId,
      description,
      templateId,
      (token) => {
        accumulatedContent += token;
        if (streamDocId) {
          sender.send('document:streaming-update', {
            documentId: streamDocId,
            token,
          });
        }
      },
      (docInfo) => {
        streamDocId = docInfo.id;
        sender.send('document:streaming-start', {
          documentId: docInfo.id,
          title: docInfo.title,
        });
        sender.send('document:streaming-update', {
          documentId: streamDocId,
          token: accumulatedContent,
        });
      },
      signal
    );
    return result;
  } catch (error) {
    if ((error as any)?.name === 'AbortError') {
      logger.info({ projectId }, 'GDD 生成被用户取消');
      return { success: false, error: '已取消生成', aborted: true };
    }
    logger.error({ error }, 'GDD 流式生成异常');
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
};

const streamDocEdit = async (
  docId: string,
  userRequest: string,
  sender: WebContents,
  signal?: AbortSignal
): Promise<{ success: boolean; document?: any; error?: string; aborted?: boolean }> => {
  const doc = getDocumentById(docId);
  if (!doc) {
    return { success: false, error: '文档不存在' };
  }

  const docContent = readDocumentContent(docId) || '';
  const editSystemPrompt = DOC_EDIT_SYSTEM_PROMPT(doc.title, docContent);

  const messages: LLMMessage[] = [
    { role: 'system', content: editSystemPrompt },
    { role: 'user', content: userRequest },
  ];

  let fullContent = '';

  sender.send('document:streaming-start', {
    documentId: docId,
    title: doc.title,
  });

  try {
    const llm = getLLMProvider();
    const content = await llm.chatStream(
      messages,
      (token) => {
        fullContent += token;
        sender.send('document:streaming-update', {
          documentId: docId,
          token,
        });
      },
      { temperature: 0.7, max_tokens: 8000, signal }
    );

    const finalContent = content || fullContent;
    if (!finalContent.trim()) {
      throw new Error('AI未返回任何内容');
    }

    updateDocument(docId, doc.title, finalContent, false, 'ai_edit');

    const updatedDoc = getDocumentById(docId);
    return { success: true, document: updatedDoc };
  } catch (error) {
    if ((error as any)?.name === 'AbortError') {
      logger.info({ docId }, '文档编辑被用户取消');
      return { success: false, error: '已取消编辑', aborted: true };
    }
    logger.error({ error, docId }, '文档编辑流式生成失败');
    sender.send('document:streaming-error', {
      documentId: docId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
};

const buildContextMessages = (
  conv: ConversationState,
  documentId: string | undefined
): LLMMessage[] => {
  if (!documentId) return conv.messages;

  const doc = getDocumentById(documentId);
  if (!doc) return conv.messages;

  const docContent = readDocumentContent(documentId);
  if (!docContent) return conv.messages;

  const contextMsg = DOC_CONTEXT_PROMPT(doc.title, docContent);

  const msgs = [...conv.messages];
  const sysIdx = msgs.findIndex(m => m.role === 'system');
  if (sysIdx >= 0) {
    const existing = msgs[sysIdx].content ?? '';
    msgs[sysIdx] = { ...msgs[sysIdx], content: existing + contextMsg };
  } else {
    msgs.unshift({ role: 'system', content: (SYSTEM_PROMPT.content ?? '') + contextMsg });
  }

  return msgs;
};

// ============================================================================
// Handlers (all mode changes via enterMode; all replies via respond/respondError)
// ============================================================================

const handleGddCommandStream: CommandHandler = async (ctx) => {
  const { message, projectId, conv, sender, signal } = ctx;
  if (!projectId) {
    return respondError(sender, '请先创建或选择一个项目');
  }

  enterMode(conv, 'chat');

  const { templateId, description } = parseGddCommand(message);

  addMessage(conv, 'user', message);

  if (!description) {
    const guideState = initGuideState(templateId);
    enterMode(conv, 'guide', { guideState, templateId });

    const result = await processGuideAnswer(conv.guideState!, '');
    conv.guideState = result.state;

    const firstQuestion = result.question || '请简单描述一下你想要做什么样的游戏？';
    const guideContent = `好的，我们开始一步步来生成${templateId === 'mini' ? '迷你版' : '标准版'} GDD。我会根据你的回答智能提问，收集足够信息后自动生成文档。\n\n${firstQuestion}`;
    addMessage(conv, 'assistant', guideContent);

    return respond(sender, {
      content: guideContent,
      type: 'text',
      projectId,
    });
  }

  const result = await streamGDDToDocument(projectId, description, templateId, sender, signal);

  if (result.aborted) {
    const cancelContent = '已取消 GDD 生成。';
    if (conv.messages[conv.messages.length - 1]?.role === 'user') {
      conv.messages.pop();
    }
    addMessage(conv, 'assistant', cancelContent);
    return respond(sender, { content: cancelContent, type: 'text', projectId });
  }

  if (!result.success || !result.document) {
    return respondError(sender, result.error || '生成失败');
  }

  const templateLabel = templateId === 'mini' ? '迷你版' : '标准版';
  const doneContent = `✅ 已为你生成 ${templateLabel} GDD：**${result.document.title}**\n\n右侧文档正在实时更新，你可以直接查看完整内容，也可以继续让我帮你修改或细化某个章节。`;
  addMessage(conv, 'assistant', doneContent);

  return respond(sender, {
    content: doneContent,
    type: 'gdd_generated',
    projectId,
    documentId: result.document.id,
    toolCalls: 1,
  });
};

const handleEditCommand: CommandHandler = async (ctx) => {
  const { message, projectId, documentId, conv, sender, signal } = ctx;
  const parts = message.trim().split(/\s+/);
  const editRequest = parts.slice(1).join(' ').trim();

  const targetDocId = conv.editingDocId || documentId;

  if (!targetDocId) {
    const noDocContent = '请先打开一个文档，然后再使用 /edit 命令。你可以在左侧文档列表中点击打开一份文档。';
    addMessage(conv, 'user', message);
    addMessage(conv, 'assistant', noDocContent);
    return respond(sender, {
      content: noDocContent,
      type: 'text',
      projectId,
    });
  }

  if (!editRequest) {
    enterMode(conv, 'doc_edit', { editingDocId: targetDocId });
    const doc = getDocumentById(targetDocId);
    const enterContent = `✏️ 已进入文档编辑模式：**${doc?.title || '当前文档'}**\n\n请描述你想对文档做什么修改，例如"帮我重写核心玩法部分"或"增加关卡设计章节"。完成后输入 /cancel 退出编辑模式。`;
    addMessage(conv, 'user', message);
    addMessage(conv, 'assistant', enterContent);
    return respond(sender, {
      content: enterContent,
      type: 'doc_edit_start',
      projectId,
      documentId: targetDocId,
    });
  }

  if (!projectId) {
    return respondError(sender, '请先选择一个项目');
  }

  enterMode(conv, 'doc_edit', { editingDocId: targetDocId });

  addMessage(conv, 'user', message);

  const result = await streamDocEdit(targetDocId, editRequest, sender, signal);

  if (result.aborted) {
    enterMode(conv, 'chat');
    const cancelContent = '已取消文档编辑。';
    addMessage(conv, 'assistant', cancelContent);
    return respond(sender, {
      content: cancelContent,
      type: 'doc_edit_end',
      projectId,
    });
  }

  if (!result.success || !result.document) {
    enterMode(conv, 'chat');
    const errMsg = result.error || '修改失败';
    addMessage(conv, 'assistant', `❌ 文档修改失败：${errMsg}`);
    return respond(sender, {
      content: `❌ 文档修改失败：${errMsg}`,
      type: 'doc_edit_error',
      projectId,
    });
  }

  const doneContent = `✅ 文档已更新：**${result.document.title}**\n\n右侧文档已更新，你可以查看修改后的内容。如需继续修改，请描述你的需求；输入 /cancel 退出编辑模式。`;
  addMessage(conv, 'assistant', doneContent);

  return respond(sender, {
    content: doneContent,
    type: 'doc_edited',
    projectId,
    documentId: result.document.id,
    toolCalls: 1,
  });
};

const handleDocEditModeStream: CommandHandler = async (ctx) => {
  const { message, projectId, conv, sender, signal } = ctx;

  if (message === '/cancel' || message === '取消') {
    enterMode(conv, 'chat');
    const cancelContent = '已退出文档编辑模式。';
    addMessage(conv, 'user', message);
    addMessage(conv, 'assistant', cancelContent);
    return respond(sender, {
      content: cancelContent,
      type: 'doc_edit_end',
      projectId,
    });
  }

  if (!conv.editingDocId) {
    enterMode(conv, 'chat');
    return handleNormalChatStream(ctx);
  }

  if (!projectId) {
    enterMode(conv, 'chat');
    return respondError(sender, '请先选择一个项目');
  }

  addMessage(conv, 'user', message);

  const result = await streamDocEdit(conv.editingDocId, message, sender, signal);

  if (result.aborted) {
    enterMode(conv, 'chat');
    const cancelContent = '已取消文档编辑。';
    addMessage(conv, 'assistant', cancelContent);
    return respond(sender, {
      content: cancelContent,
      type: 'doc_edit_end',
      projectId,
    });
  }

  if (!result.success || !result.document) {
    enterMode(conv, 'chat');
    const errMsg = result.error || '修改失败';
    addMessage(conv, 'assistant', `❌ 文档修改失败：${errMsg}`);
    return respond(sender, {
      content: `❌ 文档修改失败：${errMsg}`,
      type: 'doc_edit_error',
      projectId,
    });
  }

  const doneContent = `✅ 文档已更新。如需继续修改，请描述你的需求；输入 /cancel 退出编辑模式。`;
  addMessage(conv, 'assistant', doneContent);

  return respond(sender, {
    content: doneContent,
    type: 'doc_edited',
    projectId,
    documentId: result.document.id,
    toolCalls: 1,
  });
};

const handleGuideModeStream: CommandHandler = async (ctx) => {
  const { message, projectId, conv, sender, signal } = ctx;
  if (message === '/cancel' || message === '取消') {
    enterMode(conv, 'chat');
    const cancelContent = '已取消引导模式。';
    addMessage(conv, 'user', message);
    addMessage(conv, 'assistant', cancelContent);
    return respond(sender, {
      content: cancelContent,
      type: 'text',
      projectId,
    });
  }

  addMessage(conv, 'user', message);

  const result = await processGuideAnswer(conv.guideState!, message);
  conv.guideState = result.state;

  if (result.isComplete) {
    if (!projectId) {
      return respondError(sender, '请先创建项目');
    }

    let streamDocId: string | null = null;

    try {
      const genResult = await generateGDDFromGuide(
        projectId,
        conv.guideState!,
        (token) => {
          if (streamDocId) {
            sender.send('document:streaming-update', {
              documentId: streamDocId,
              token,
            });
          }
        },
        (docInfo) => {
          streamDocId = docInfo.id;
          sender.send('document:streaming-start', {
            documentId: docInfo.id,
            title: docInfo.title,
          });
        },
        signal
      );

      enterMode(conv, 'chat');

      if (genResult.success && genResult.document) {
        const doneContent = `✅ 信息收集完成！已为你生成 GDD：**${genResult.document.title}**\n\n右侧文档正在实时更新，你可以查看完整内容。`;
        addMessage(conv, 'assistant', doneContent);
        return respond(sender, {
          content: doneContent,
          type: 'gdd_generated',
          projectId,
          documentId: genResult.document.id,
          toolCalls: 1,
        });
      }

      if ((genResult as any).aborted) {
        const cancelContent = '已取消 GDD 生成。';
        addMessage(conv, 'assistant', cancelContent);
        return respond(sender, { content: cancelContent, type: 'text', projectId });
      }

      return respondError(sender, genResult.error || '生成失败');
    } catch (error) {
      if ((error as any)?.name === 'AbortError') {
        enterMode(conv, 'chat');
        const cancelContent = '已取消 GDD 生成。';
        addMessage(conv, 'assistant', cancelContent);
        return respond(sender, { content: cancelContent, type: 'text', projectId });
      }
      logger.error({ error }, '引导模式 GDD 生成失败');
      enterMode(conv, 'chat');
      return respondError(sender, error instanceof Error ? error.message : String(error));
    }
  }

  const questionContent = result.question || '请继续描述你的游戏想法。';
  addMessage(conv, 'assistant', questionContent);

  return respond(sender, {
    content: questionContent,
    type: 'text',
    projectId,
  });
};

const handleNormalChatStream: CommandHandler = async (ctx) => {
  const { message, projectId, documentId, conv, sender, signal } = ctx;
  addMessage(conv, 'user', message);

  const contextMessages = buildContextMessages(conv, documentId);

  let fullContent = '';

  try {
    const result = await runAgentStream(
      contextMessages,
      { projectId, documentId, conversationId: conv.conversationId },
      (token) => {
        fullContent += token;
        sender.send('chat:stream-token', { content: token });
      },
      { temperature: 0.7, signal },
      (status) => {
        if (status.phase === 'tool_call' && status.toolName) {
          sender.send('chat:thinking-update', {
            tool: status.toolName,
            result: status.toolResult,
          });
        }
      }
    );

    const finalContent = result.content || fullContent;
    addMessage(conv, 'assistant', finalContent);

    return respond(sender, {
      content: finalContent,
      type: 'text',
      projectId,
      toolCalls: result.toolCalls,
      usedTools: result.usedTools,
    });
  } catch (error) {
    if ((error as any)?.name === 'AbortError') {
      const cancelContent = fullContent || '已停止生成。';
      if (fullContent) {
        addMessage(conv, 'assistant', fullContent + '\n\n_（已停止）_');
      } else {
        if (conv.messages[conv.messages.length - 1]?.role === 'user') {
          conv.messages.pop();
        }
        addMessage(conv, 'assistant', '已停止生成。');
      }
      return respond(sender, {
        content: cancelContent,
        type: 'text',
        projectId,
      });
    }
    logger.error({ error }, 'Agent 聊天失败');
    const errMsg = error instanceof Error ? error.message : String(error);
    if (fullContent) {
      addMessage(conv, 'assistant', fullContent);
      return respond(sender, {
        content: fullContent,
        type: 'text',
        projectId,
      });
    }
    return respondError(sender, errMsg);
  }
};

// ============================================================================
// Dispatcher (single dispatch point, table-driven)
// ============================================================================

const commandTable: Array<{ match: (msg: string) => boolean; handler: CommandHandler }> = [
  { match: (m) => m.startsWith('/gdd'), handler: handleGddCommandStream },
  { match: (m) => m.startsWith('/edit'), handler: handleEditCommand },
];

const modeTable: Record<Mode, CommandHandler> = {
  guide: handleGuideModeStream,
  doc_edit: handleDocEditModeStream,
  chat: handleNormalChatStream,
};

const dispatchMessage = async (ctx: DispatchCtx): Promise<DispatchResult> => {
  for (const entry of commandTable) {
    if (entry.match(ctx.message)) {
      return entry.handler(ctx);
    }
  }
  return modeTable[ctx.conv.mode](ctx);
};

// ============================================================================
// IPC Registration (channels & payload fields kept 100% backward compatible)
// ============================================================================

export const registerChatIpc = (ipcMain: IpcMain) => {
  const runDispatch = async (
    pid: string | null,
    message: string,
    documentId: string | undefined,
    sender: WebContents
  ) => {
    const conv = loadConversationState(pid);

    if (conv.abortController) {
      conv.abortController.abort();
    }
    conv.abortController = new AbortController();
    const signal = conv.abortController.signal;

    try {
      initLLMConfig();
      return await dispatchMessage({ message, projectId: pid, documentId, conv, sender, signal });
    } catch (error) {
      if ((error as any)?.name === 'AbortError') {
        return respond(sender, { content: '已取消', type: 'text', projectId: pid });
      }
      logger.error({ error }, '聊天处理失败');
      return respondError(sender, error instanceof Error ? error.message : String(error));
    } finally {
      if (conv.abortController?.signal === signal) {
        conv.abortController = null;
      }
    }
  };

  ipcMain.handle('chat:send', async (_event, { message, projectId, documentId }: { message: string; projectId?: string; documentId?: string }) => {
    const pid = projectId || getCurrentProjectId();
    return runDispatch(pid, message, documentId, _event.sender);
  });

  ipcMain.handle('chat:stream', async (event, { message, projectId, documentId }: { message: string; projectId?: string; documentId?: string }) => {
    const pid = projectId || getCurrentProjectId();
    return runDispatch(pid, message, documentId, event.sender);
  });

  ipcMain.handle('chat:cancel', async (_event, { projectId }: { projectId?: string }) => {
    const pid = projectId || getCurrentProjectId();
    const conv = loadConversationState(pid);
    if (conv.abortController) {
      conv.abortController.abort();
      conv.abortController = null;
      logger.info({ projectId: pid }, '用户取消了生成');
    }
    return { success: true };
  });

  ipcMain.handle('chat:history', async (_event, { projectId }: { projectId?: string }) => {
    try {
      const pid = projectId || getCurrentProjectId();
      const { messages } = getOrCreateConversation(pid);
      const nonSystemMessages = messages.filter((m) => m.role !== 'system');
      return {
        success: true,
        data: {
          messages: nonSystemMessages,
          currentProjectId: pid,
        },
      };
    } catch (error) {
      logger.error({ error }, '获取历史对话失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('chat:clear', async (_event, { projectId }: { projectId?: string }) => {
    const pid = projectId || getCurrentProjectId();
    const key = pid || 'default';
    try {
      const conv = conversations.get(key);
      if (conv?.abortController) {
        conv.abortController.abort();
      }
      conversations.delete(key);
      const success = clearConv(pid);
      if (!success) {
        return { success: false, error: '清空对话失败' };
      }
      return { success: true, data: { cleared: true } };
    } catch (error) {
      logger.error({ error, projectId: pid }, '清空对话失败');
      return { success: false, error: error instanceof Error ? error.message : '清空对话失败' };
    }
  });
};

export default registerChatIpc;
