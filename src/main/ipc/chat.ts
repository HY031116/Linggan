import type { IpcMain, WebContents } from 'electron';
import { getLLMProvider, LLMMessage, isAbortError } from '../../services/llm.js';
import {
  generateGDDStream,
  initGuideState,
  processGuideAnswer,
  generateGDDFromGuide,
} from '../../agents/gdd-generator.js';
import { runAgentStream } from '../../agents/agent.js';
import { READ_ONLY_TOOLS, WRITE_TOOLS } from '../../agents/tools.js';
import { getCurrentProjectId } from './project.js';
import { getConfig } from '../../config/index.js';
import { logger } from '../../utils/logger.js';
import {
  addMessage as persistMessage,
  clearConversation as clearConv,
  deleteLastMessage,
  getConversationById,
} from '../services/conversation.js';
import { getDocumentById, readDocumentContent, updateDocument } from '../services/document.js';
import {
  ConversationState,
  PermissionMode,
  getOrCreateConvState,
  createNewConvState,
} from './conversation-state.js';

// ============================================================================
// Types
// ============================================================================

export type DoneType = 'text' | 'gdd_generated' | 'doc_created' | 'doc_updated';

interface RespondPayload {
  content: string;
  type: DoneType;
  projectId: string | null;
  conversationId?: string;
  conversationTitle?: string;
  documentId?: string;
  createdDocId?: string;
  createdDocIds?: string[];
  updatedDocIds?: string[];
  toolCalls?: number;
  usedTools?: string[];
  isNewConversation?: boolean;
  truncated?: boolean;
}

interface DispatchCtx {
  message: string;
  projectId: string | null;
  conversationId: string | null;
  documentId: string | undefined;
  conv: ConversationState;
  sender: WebContents;
  signal: AbortSignal;
}

type DispatchResult = { success: true } | { success: false; error: string; type: 'error' };

type CommandHandler = (ctx: DispatchCtx) => Promise<DispatchResult>;

const SYSTEM_PROMPT: LLMMessage = {
  role: 'system',
  content: `你是一个专业的游戏设计文档助手"灵感 GDD"，帮助用户生成、管理和迭代游戏设计文档（GDD）。

## 工作模式

- **Ask模式（只读）**：你可以搜索、阅读、讨论文档，回答问题，但不会创建或修改任何文档。
- **Edit模式（可写）**：除了搜索和阅读，你还可以创建新文档（create_document）、精准修改文档（edit_document，首选）、重命名或全文重写（update_document，仅用于重命名或整篇重写）。

## 核心能力

1. 回答关于游戏设计的问题（Ask/Edit模式均可）
2. 搜索项目中的文档，找到相关内容引用（Ask/Edit模式均可）
3. 列出、阅读当前项目的所有文档（Ask/Edit模式均可）
4. 创建新的游戏设计文档（仅Edit模式）
5. 精准修改现有文档的内容、重命名文档（仅Edit模式）

## 工具调用策略

### 思考说明（重要）
- 当你决定调用工具时，请在工具调用前先写1-2句简短的中文说明，告诉用户你要做什么。例如：
  - 「我先搜索一下相关文档。」
  - 「让我读取这篇文档的战斗系统部分。」
  - 「好的，我来帮你修改这段描述。」
- 这段说明会展示给用户，保持简洁自然，不要长篇大论。
- 如果已经是最终回答不需要调用工具，直接回答即可。

### 工具选择原则
- **最小工具调用**：优先使用已有上下文信息，只在真正需要时才调用工具。
- **一次到位**：如果需要读取多个文档来回答问题，尽量在一轮中同时调用需要的工具，不要一轮只读一个文档分多轮完成。
- **search_docs优先**：不确定文档位置时先搜索，再读取具体文档；已知文档ID时直接用get_document。
- **善用section参数**：修改长文档时，先用section参数读取相关章节（如section="战斗系统"），避免读取整篇长文。
- **不要重复读取**：如果上下文中已提供文档内容（附件文档、当前查看文档、上一轮工具结果），直接使用，不要重复调用get_document。
- **文档更新后重新读取**：如果你刚才修改了某个文档（edit_document/update_document），之后再需要引用其内容时必须重新读取，因为内容已变更。

### 错误处理
- 如果工具调用返回错误信息，不要直接把错误抛给用户。分析错误原因，尝试以下策略：
  1. 参数错误（如缺少必填字段、old_text未匹配）：修正参数后重试一次
  2. old_text多处匹配：根据错误提示提供更精确的上下文使其唯一匹配
  3. 文档不存在：用list_documents或search_docs确认正确的文档ID
  4. 其他错误：用自然语言向用户说明问题，请用户提供更多信息
- 同一工具不要重复失败超过2次，超过后向用户说明情况。

## 文档操作规则

### 修改文档【重要：优先使用edit_document精准编辑】
**首选：edit_document（精准文本替换）**
1. 使用edit_document前，必须先用get_document（可指定section）读取包含待修改区域的精确内容
2. old_text必须从读取的内容中精确复制，包括所有空格、换行、标点符号，不能凭记忆或猜测
3. 提供足够上下文让old_text唯一匹配（必要时包含前后几行内容）
4. new_text是替换后的新文本，不需要包含整篇文档
5. 如果要删除某段内容，new_text传空字符串
6. 修改完成后简要说明做了什么改动

**备选：update_document（仅用于两种情况）**
1. 只重命名不改内容：传入doc_id和新title，不传content
2. 极少数情况下需要整篇文档重写时：必须传入文档完整的新Markdown内容，保留原有结构和未修改部分

**绝对禁止**：不要为了修改一小段内容而用update_document输出整篇文档，这会导致：
- token浪费和输出截断风险
- 未修改部分可能被意外篡改
- 效率低下

### 创建文档
1. 使用create_document创建新文档
2. GDD文档应包含完整的结构（概述、核心玩法、系统设计、数值框架等）
3. 创建完成后告知用户文档标题

### Ask模式限制
如果用户在Ask模式下要求创建或修改文档，请提示用户切换到编辑模式（点击输入框上方右侧的锁图标，或按 Ctrl+E）。

## 回答质量要求

1. **溯源**：引用文档内容时标注来自哪个文档
2. **诚实**：如果文档中没有相关信息，直接说明，不要编造
3. **专业**：使用游戏行业术语，回答有条理
4. **简洁**：避免冗余，直接回应问题核心
5. **中文回答**：始终使用中文回复

当前日期：{{CURRENT_DATE}}`,
};

// ============================================================================
// Unified response outlets
// ============================================================================

const respond = (
  sender: WebContents,
  payload: RespondPayload,
): { success: true; data: RespondPayload } => {
  sender.send('chat:stream-done', {
    toolCalls: 0,
    ...payload,
  });
  return { success: true, data: { toolCalls: 0, ...payload } };
};

const respondError = (
  sender: WebContents,
  error: string,
): { success: false; error: string; type: 'error' } => {
  sender.send('chat:stream-error', { error });
  return { success: false, error, type: 'error' };
};

// ============================================================================
// Prompts & Context Building
// ============================================================================

const buildContextMessages = (
  conv: ConversationState,
  projectId: string | null,
  documentId: string | undefined,
): LLMMessage[] => {
  const msgs = [...conv.messages];

  const sysIdx = msgs.findIndex((m) => m.role === 'system');
  if (sysIdx >= 0) {
    const today = new Date().toISOString().split('T')[0];
    msgs[sysIdx] = {
      ...msgs[sysIdx],
      content: (msgs[sysIdx].content ?? '').replace('{{CURRENT_DATE}}', today),
    };
  }

  let contextAdditions = '';

  if (projectId) {
    const modeHint =
      conv.permissionMode === 'edit'
        ? '\n\n当前处于**编辑模式**，你可以创建新文档和修改已有文档。用户期望你主动生成和改进内容。'
        : '\n\n当前处于**只读模式**，你只能搜索、阅读和回答问题，不能创建或修改文档。如果用户要求修改/生成文档，请礼貌告知当前是只读模式并提示用户点击输入框上方右侧的锁图标切换回编辑模式。';
    contextAdditions += modeHint;
  }

  if (conv.attachedDocIds.length > 0) {
    contextAdditions += '\n\n用户已将以下文档加入对话上下文（重点参考这些文档）：';
    for (const docId of conv.attachedDocIds) {
      const doc = getDocumentById(docId);
      if (!doc) continue;
      if (projectId && doc.project_id !== projectId) continue;
      let content = readDocumentContent(docId) || '';
      const MAX_DOC_CONTEXT = 3000;
      if (content.length > MAX_DOC_CONTEXT) {
        content =
          content.substring(0, MAX_DOC_CONTEXT) +
          `\n\n...（文档过长，已截断。完整文档共${content.length}字，如需更多内容请使用get_document工具读取特定章节）`;
      }
      contextAdditions += `\n\n---【文档：${doc.title}】---\n${content}\n---【文档结束】---`;
    }
  }

  if (documentId) {
    const doc = getDocumentById(documentId);
    if (
      doc &&
      (!projectId || doc.project_id === projectId) &&
      !conv.attachedDocIds.includes(documentId)
    ) {
      let content = readDocumentContent(documentId) || '';
      const MAX_CTX = 2500;
      if (content.length > MAX_CTX) {
        content =
          content.substring(0, MAX_CTX) +
          `\n\n...（当前打开文档内容较长，以上为开头部分。如需更多内容请使用get_document工具读取）`;
      }
      contextAdditions += `\n\n用户当前正在查看文档「${doc.title}」（作为参考）。文档内容：\n---\n${content}\n---`;
    }
  }

  if (conv.recentToolResults.length > 0) {
    const updatedDocIds = new Set(conv.lastUpdatedDocIds || []);
    const stillRelevant = conv.recentToolResults.filter((r) => {
      if (r.docId && updatedDocIds.has(r.docId)) return false;
      return true;
    });
    if (stillRelevant.length > 0) {
      contextAdditions +=
        '\n\n【上一轮对话中你已经通过工具获取了以下信息，请直接参考使用，不要重复调用相同的工具读取相同内容】：';
      for (const r of stillRelevant) {
        const label = r.docId ? `（文档ID: ${r.docId}）` : '';
        contextAdditions += `\n\n--- [${r.toolName}结果${label}] ---\n${r.content}\n--- [${r.toolName}结果结束] ---`;
      }
    }
  }

  if (contextAdditions) {
    const sysIdx = msgs.findIndex((m) => m.role === 'system');
    if (sysIdx >= 0) {
      const existing = msgs[sysIdx].content ?? '';
      msgs[sysIdx] = { ...msgs[sysIdx], content: existing + contextAdditions };
    } else {
      const today = new Date().toISOString().split('T')[0];
      const sysContent = (SYSTEM_PROMPT.content ?? '').replace('{{CURRENT_DATE}}', today);
      msgs.unshift({ role: 'system', content: sysContent + contextAdditions });
    }
  }

  const MAX_HISTORY = 20;
  if (msgs.length <= MAX_HISTORY + 1) return msgs;

  const systemMsg = msgs[0];
  const historyMsgs = msgs.slice(1);
  let truncated = historyMsgs.slice(-MAX_HISTORY);

  const pendingToolCallIds = new Set<string>();
  for (const msg of truncated) {
    if (msg.role === 'tool' && msg.tool_call_id) {
      pendingToolCallIds.add(msg.tool_call_id);
    }
  }

  for (const msg of truncated) {
    if (msg.role === 'assistant' && msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        pendingToolCallIds.delete(tc.id);
      }
    }
  }

  if (pendingToolCallIds.size > 0) {
    const MAX_BACKTRACK = 10;
    let backtracked = 0;
    for (
      let i = historyMsgs.length - truncated.length - 1;
      i >= 0 && backtracked < MAX_BACKTRACK;
      i--, backtracked++
    ) {
      const msg = historyMsgs[i];
      truncated = [msg, ...truncated];
      if (msg.role === 'assistant' && msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          pendingToolCallIds.delete(tc.id);
        }
        if (pendingToolCallIds.size === 0) break;
      }
    }
  }

  if (pendingToolCallIds.size > 0) {
    logger.warn(
      { orphanIds: Array.from(pendingToolCallIds) },
      '滑动窗口截断后仍存在孤立tool消息，已过滤',
    );
    truncated = truncated.filter(
      (msg) =>
        !(msg.role === 'tool' && msg.tool_call_id && pendingToolCallIds.has(msg.tool_call_id)),
    );
  }

  return [systemMsg, ...truncated];
};

// ============================================================================
// Helpers
// ============================================================================

const addMessage = (conv: ConversationState, role: LLMMessage['role'], content: string) => {
  conv.messages.push({ role, content });
  persistMessage(conv.conversationId, role, content);
};

const removeLastUserMessage = (conv: ConversationState) => {
  if (conv.messages[conv.messages.length - 1]?.role === 'user') {
    conv.messages.pop();
    deleteLastMessage(conv.conversationId, 'user');
  }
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
  signal?: AbortSignal,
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
      signal,
    );
    return result;
  } catch (error) {
    if (isAbortError(error)) {
      logger.info({ projectId }, 'GDD 生成被用户取消');
      return { success: false, error: '已取消生成', aborted: true };
    }
    logger.error({ error }, 'GDD 流式生成异常');
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
};

// ============================================================================
// Command Handlers
// ============================================================================

const handleGddCommandStream: CommandHandler = async (ctx) => {
  const { message, projectId, conv, sender, signal } = ctx;
  if (!projectId) {
    return respondError(sender, '请先创建或选择一个项目');
  }

  const { templateId, description } = parseGddCommand(message);

  addMessage(conv, 'user', message);

  if (!description) {
    conv.guideState = initGuideState(templateId);
    conv.guideMode = 'guide';
    conv.templateId = templateId;

    const result = await processGuideAnswer(conv.guideState!, '');
    conv.guideState = result.state;

    const firstQuestion = result.question || '请简单描述一下你想要做什么样的游戏？';
    const guideContent = `好的，我们开始一步步来生成${templateId === 'mini' ? '迷你版' : '标准版'} GDD。我会根据你的回答智能提问，收集足够信息后自动生成文档。\n\n${firstQuestion}`;
    addMessage(conv, 'assistant', guideContent);

    return respond(sender, {
      content: guideContent,
      type: 'text',
      projectId,
      conversationId: conv.conversationId,
    });
  }

  conv.permissionMode = 'edit';
  sender.send('chat:mode-changed', { mode: 'edit', conversationId: conv.conversationId });

  const result = await streamGDDToDocument(projectId, description, templateId, sender, signal);

  if (result.aborted) {
    const cancelContent = '已取消 GDD 生成。';
    removeLastUserMessage(conv);
    addMessage(conv, 'assistant', cancelContent);
    return respond(sender, {
      content: cancelContent,
      type: 'text',
      projectId,
      conversationId: conv.conversationId,
    });
  }

  if (!result.success || !result.document) {
    const errContent = `❌ 错误：${result.error || '生成失败'}`;
    addMessage(conv, 'assistant', errContent);
    return respondError(sender, result.error || '生成失败');
  }

  conv.lastCreatedDocId = result.document.id;
  conv.attachedDocIds = [result.document.id];
  conv.permissionMode = 'edit';

  const templateLabel = templateId === 'mini' ? '迷你版' : '标准版';
  const doneContent = `✅ 已为你生成 ${templateLabel} GDD：**${result.document.title}**\n\n已自动切换到Edit模式并将新文档加入上下文，你可以直接在对话框中描述修改需求，我会帮你迭代文档。`;
  addMessage(conv, 'assistant', doneContent);

  return respond(sender, {
    content: doneContent,
    type: 'gdd_generated',
    projectId,
    conversationId: conv.conversationId,
    documentId: result.document.id,
    createdDocId: result.document.id,
    createdDocIds: [result.document.id],
    toolCalls: 1,
  });
};

const handleGuideModeStream: CommandHandler = async (ctx) => {
  const { message, projectId, conv, sender, signal } = ctx;
  if (message === '/cancel' || message === '取消') {
    conv.guideMode = 'none';
    conv.guideState = null;
    const cancelContent = '已取消引导模式。';
    addMessage(conv, 'user', message);
    addMessage(conv, 'assistant', cancelContent);
    return respond(sender, {
      content: cancelContent,
      type: 'text',
      projectId,
      conversationId: conv.conversationId,
    });
  }

  addMessage(conv, 'user', message);

  const result = await processGuideAnswer(conv.guideState!, message);
  conv.guideState = result.state;

  if (result.isComplete) {
    if (!projectId) {
      const errContent = '❌ 错误：请先创建项目';
      addMessage(conv, 'assistant', errContent);
      return respondError(sender, '请先创建项目');
    }

    let streamDocId: string | null = null;

    try {
      conv.permissionMode = 'edit';
      sender.send('chat:mode-changed', { mode: 'edit', conversationId: conv.conversationId });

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
        signal,
      );

      conv.guideMode = 'none';
      conv.guideState = null;

      if (genResult.success && genResult.document) {
        conv.lastCreatedDocId = genResult.document.id;
        conv.attachedDocIds = [genResult.document.id];

        const doneContent = `✅ 信息收集完成！已为你生成 GDD：**${genResult.document.title}**\n\n已自动切换到Edit模式并将新文档加入上下文，你可以直接描述修改需求继续迭代。`;
        addMessage(conv, 'assistant', doneContent);
        return respond(sender, {
          content: doneContent,
          type: 'gdd_generated',
          projectId,
          conversationId: conv.conversationId,
          documentId: genResult.document.id,
          createdDocId: genResult.document.id,
          createdDocIds: [genResult.document.id],
          toolCalls: 1,
        });
      }

      if (genResult.aborted) {
        const cancelContent = '已取消 GDD 生成。';
        addMessage(conv, 'assistant', cancelContent);
        return respond(sender, {
          content: cancelContent,
          type: 'text',
          projectId,
          conversationId: conv.conversationId,
        });
      }

      const errContent = `❌ 错误：${genResult.error || '生成失败'}`;
      addMessage(conv, 'assistant', errContent);
      return respondError(sender, genResult.error || '生成失败');
    } catch (error) {
      if (isAbortError(error)) {
        conv.guideMode = 'none';
        conv.guideState = null;
        const cancelContent = '已取消 GDD 生成。';
        addMessage(conv, 'assistant', cancelContent);
        return respond(sender, {
          content: cancelContent,
          type: 'text',
          projectId,
          conversationId: conv.conversationId,
        });
      }
      logger.error({ error }, '引导模式 GDD 生成失败');
      conv.guideMode = 'none';
      conv.guideState = null;
      const errMsg = error instanceof Error ? error.message : String(error);
      const errContent = `❌ 错误：${errMsg}`;
      addMessage(conv, 'assistant', errContent);
      return respondError(sender, errMsg);
    }
  }

  const questionContent = result.question || '请继续描述你的游戏想法。';
  addMessage(conv, 'assistant', questionContent);

  return respond(sender, {
    content: questionContent,
    type: 'text',
    projectId,
    conversationId: conv.conversationId,
  });
};

const handleAgentStream: CommandHandler = async (ctx) => {
  const { message, projectId, documentId, conv, sender, signal } = ctx;
  addMessage(conv, 'user', message);

  const contextMessages = buildContextMessages(conv, projectId, documentId);
  const allowedTools = conv.permissionMode === 'edit' ? WRITE_TOOLS : READ_ONLY_TOOLS;
  const currentConvTitle = getConversationById(conv.conversationId)?.title || '新对话';
  let fullContent = '';
  conv.lastCreatedDocId = null;
  conv.lastUpdatedDocIds = [];
  const createdDocIds: string[] = [];
  const updatedDocIds: string[] = [];

  try {
    const result = await runAgentStream(
      contextMessages,
      {
        projectId,
        documentId,
        conversationId: conv.conversationId,
        permissionMode: conv.permissionMode,
        attachedDocIds: conv.attachedDocIds,
      },
      (token) => {
        fullContent += token;
        sender.send('chat:stream-token', { content: token });
      },
      { temperature: 0.7, signal, allowedTools },
      (status) => {
        if ((status.phase === 'tool_start' || status.phase === 'tool_call') && status.toolName) {
          if (status.phase === 'tool_start') {
            const args = (status.toolData?.arguments || {}) as Record<string, unknown>;
            if (status.toolName === 'update_document') {
              const docId = args.doc_id as string | undefined;
              const newTitle = args.title as string | undefined;
              const newContent = args.content as string | undefined;
              const editSummary = args.edit_summary as string | undefined;
              if (docId) {
                sender.send('document:ai-updating', {
                  documentId: docId,
                  title: newTitle,
                  editSummary,
                  isOnlyRename: newContent === undefined || newContent === null,
                });
                if (typeof newContent === 'string') {
                  sender.send('document:ai-preview', {
                    documentId: docId,
                    content: newContent,
                    title: newTitle,
                  });
                }
              }
            } else if (status.toolName === 'edit_document') {
              const docId = args.doc_id as string | undefined;
              const editSummary = args.edit_summary as string | undefined;
              if (docId) {
                sender.send('document:ai-updating', {
                  documentId: docId,
                  editSummary: editSummary || '文本替换',
                });
              }
            } else if (status.toolName === 'create_document') {
              sender.send('document:ai-updating', {
                documentId: null,
                creatingTitle: args.title as string | undefined,
                isCreating: true,
              });
            }
          }
          if (status.phase === 'tool_call' && status.toolData?.documentId) {
            const docId = status.toolData.documentId as string;
            if (status.toolName === 'create_document') {
              if (!createdDocIds.includes(docId)) {
                createdDocIds.push(docId);
              }
              sender.send('document:ai-done', { documentId: docId });
              sender.send('document:created', {
                documentId: docId,
                title: status.toolData.documentTitle,
              });
            } else if (status.toolName === 'edit_document') {
              const toolSuccess = status.toolData?.success !== false;
              const newContent = status.toolData.newContent as string | undefined;
              const newTitle = status.toolData.documentTitle as string | undefined;
              const versionId = status.toolData.versionId as string | null | undefined;
              const args = (status.toolData.arguments || {}) as Record<string, unknown>;
              const argsDocId = args.doc_id as string | undefined;

              if (toolSuccess && typeof newContent === 'string') {
                sender.send('document:ai-preview', {
                  documentId: docId,
                  content: newContent,
                  title: newTitle,
                });
              }

              const cleanupDocId = docId || argsDocId;
              if (cleanupDocId) {
                sender.send('document:ai-done', { documentId: cleanupDocId });
              }

              if (toolSuccess && versionId !== null && versionId !== undefined && docId) {
                if (!updatedDocIds.includes(docId)) {
                  updatedDocIds.push(docId);
                }
                sender.send('document:updated', {
                  documentId: docId,
                  title: newTitle,
                });
              }
            } else if (status.toolName === 'update_document') {
              if (!updatedDocIds.includes(docId)) {
                updatedDocIds.push(docId);
              }
              sender.send('document:ai-done', { documentId: docId });
              sender.send('document:updated', {
                documentId: docId,
                title: status.toolData.documentTitle,
              });
            }
          }
          sender.send('chat:thinking-update', {
            phase: status.phase,
            tool: status.toolName,
            toolId: status.toolId,
            result: status.toolResult,
            data: status.toolData,
          });
        }
      },
    );

    let finalContent = result.content || fullContent;
    if (
      result.finishReason === 'length' &&
      finalContent &&
      !finalContent.includes('输出已达到长度上限')
    ) {
      finalContent += '\n\n⚠️ *输出已达到长度上限被截断，你可以发送「继续」让AI接着说完。*';
    }
    addMessage(conv, 'assistant', finalContent);

    conv.recentToolResults = result.toolResults || [];

    if (createdDocIds.length > 0) {
      conv.lastCreatedDocId = createdDocIds[createdDocIds.length - 1];
      for (const docId of createdDocIds) {
        if (!conv.attachedDocIds.includes(docId)) {
          conv.attachedDocIds.push(docId);
        }
      }
    }
    conv.lastUpdatedDocIds = updatedDocIds;

    let responseType: DoneType = 'text';
    if (createdDocIds.length > 0) responseType = 'doc_created';
    else if (updatedDocIds.length > 0) responseType = 'doc_updated';

    return respond(sender, {
      content: finalContent,
      type: responseType,
      projectId,
      conversationId: conv.conversationId,
      conversationTitle: currentConvTitle,
      createdDocIds: createdDocIds.length > 0 ? createdDocIds : undefined,
      updatedDocIds: updatedDocIds.length > 0 ? updatedDocIds : undefined,
      documentId: documentId,
      toolCalls: result.toolCalls,
      usedTools: result.usedTools,
      truncated: result.finishReason === 'length',
    });
  } catch (error) {
    if (isAbortError(error)) {
      const cancelContent = fullContent ? fullContent + '\n\n_（已停止）_' : '已停止生成。';
      if (fullContent) {
        addMessage(conv, 'assistant', cancelContent);
      } else {
        removeLastUserMessage(conv);
        addMessage(conv, 'assistant', cancelContent);
      }
      return respond(sender, {
        content: cancelContent,
        type: 'text',
        projectId,
        conversationId: conv.conversationId,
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
        conversationId: conv.conversationId,
      });
    }
    const errorContent = `❌ 错误：${errMsg}`;
    addMessage(conv, 'assistant', errorContent);
    return respondError(sender, errMsg);
  }
};

// ============================================================================
// Dispatcher
// ============================================================================

const commandTable: Array<{ match: (msg: string) => boolean; handler: CommandHandler }> = [
  { match: (m) => m.startsWith('/gdd'), handler: handleGddCommandStream },
];

const dispatchMessage = async (ctx: DispatchCtx): Promise<DispatchResult> => {
  const msg = ctx.message.trim();

  if (msg === '/new') {
    const newConv = createNewConvState(ctx.projectId, SYSTEM_PROMPT);
    return respond(ctx.sender, {
      content: '',
      type: 'text',
      projectId: ctx.projectId,
      conversationId: newConv.conversationId,
      conversationTitle: '新对话',
      isNewConversation: true,
    });
  }
  if (msg === '/clear') {
    clearConv(ctx.conv.conversationId);
    ctx.conv.messages = [SYSTEM_PROMPT];
    ctx.conv.guideState = null;
    ctx.conv.guideMode = 'none';
    ctx.conv.attachedDocIds = [];
    ctx.conv.lastCreatedDocId = null;
    ctx.conv.lastUpdatedDocIds = [];
    return respond(ctx.sender, {
      content: '',
      type: 'text',
      projectId: ctx.projectId,
      conversationId: ctx.conv.conversationId,
    });
  }
  if (msg === '/help') {
    const helpContent = `**灵感 GDD 帮助**\n\n**命令：**\n- \`/gdd [描述]\` — 快速生成GDD（/gdd mini 迷你版，/gdd standard 标准版）\n- \`/new\` — 开始新对话\n- \`/clear\` — 清空当前对话\n- \`/help\` — 显示此帮助\n\n**模式切换：**\n- Edit模式（默认）：可以创建和修改文档\n- Ask模式：只读，可以搜索、阅读、讨论\n- 点击输入框上方右侧的锁图标或按 Ctrl+E 切换\n\n**多对话：**\n- 左侧边栏显示当前项目的所有对话，点击切换\n- 点击「+」按钮创建新对话\n- 右键对话可重命名或删除\n\n**快捷键：**\n- Ctrl+K：搜索文档\n- Ctrl+B：切换侧边栏\n- Ctrl+N：新对话\n- Ctrl+E：切换Ask/Edit模式\n- Esc：关闭弹窗`;
    addMessage(ctx.conv, 'user', msg);
    addMessage(ctx.conv, 'assistant', helpContent);
    return respond(ctx.sender, {
      content: helpContent,
      type: 'text',
      projectId: ctx.projectId,
      conversationId: ctx.conv.conversationId,
    });
  }

  for (const entry of commandTable) {
    if (entry.match(msg)) {
      return entry.handler(ctx);
    }
  }

  if (ctx.conv.guideMode === 'guide') {
    return handleGuideModeStream(ctx);
  }

  return handleAgentStream(ctx);
};

// ============================================================================
// IPC Registration
// ============================================================================

export const registerChatIpc = (ipcMain: IpcMain) => {
  const runDispatch = async (
    pid: string | null,
    cid: string | null | undefined,
    message: string,
    documentId: string | undefined,
    sender: WebContents,
  ) => {
    const conv = getOrCreateConvState(cid, pid, SYSTEM_PROMPT);

    if (conv.abortController) {
      conv.abortController.abort();
    }
    conv.abortController = new AbortController();
    const signal = conv.abortController.signal;

    try {
      initLLMConfig();
      return await dispatchMessage({
        message,
        projectId: pid,
        conversationId: conv.conversationId,
        documentId,
        conv,
        sender,
        signal,
      });
    } catch (error) {
      if (isAbortError(error)) {
        return respond(sender, {
          content: '已取消',
          type: 'text',
          projectId: pid,
          conversationId: conv.conversationId,
        });
      }
      logger.error({ error }, '聊天处理失败');
      const errMsg = error instanceof Error ? error.message : String(error);
      if (conv.messages.length > 0 && conv.messages[conv.messages.length - 1].role === 'user') {
        addMessage(conv, 'assistant', `❌ 错误：${errMsg}`);
      }
      return respondError(sender, errMsg);
    } finally {
      if (conv.abortController?.signal === signal) {
        conv.abortController = null;
      }
    }
  };

  ipcMain.handle(
    'chat:stream',
    async (
      event,
      {
        message,
        projectId,
        conversationId,
        documentId,
      }: { message: string; projectId?: string; conversationId?: string; documentId?: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      return runDispatch(pid, conversationId || null, message, documentId, event.sender);
    },
  );

  ipcMain.handle(
    'chat:cancel',
    async (
      _event,
      { projectId, conversationId }: { projectId?: string; conversationId?: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      if (conv.abortController) {
        conv.abortController.abort();
        conv.abortController = null;
        logger.info({ projectId: pid, conversationId: conv.conversationId }, '用户取消了生成');
      }
      return { success: true };
    },
  );

  ipcMain.handle(
    'chat:history',
    async (
      _event,
      { projectId, conversationId }: { projectId?: string; conversationId?: string },
    ) => {
      try {
        const pid = projectId || getCurrentProjectId();
        const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
        const nonSystemMessages = conv.messages.filter((m) => m.role !== 'system');
        return {
          success: true,
          data: {
            messages: nonSystemMessages,
            conversationId: conv.conversationId,
            currentProjectId: pid,
          },
        };
      } catch (error) {
        logger.error({ error }, '获取历史对话失败');
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    'chat:clear',
    async (
      _event,
      { projectId, conversationId }: { projectId?: string; conversationId?: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      try {
        if (conv.abortController) {
          conv.abortController.abort();
        }
        clearConv(conv.conversationId);
        conv.messages = [SYSTEM_PROMPT];
        conv.guideState = null;
        conv.guideMode = 'none';
        conv.attachedDocIds = [];
        conv.lastCreatedDocId = null;
        conv.lastUpdatedDocIds = [];
        conv.recentToolResults = [];
        return { success: true, data: { cleared: true, conversationId: conv.conversationId } };
      } catch (error) {
        logger.error({ error, projectId: pid }, '清空对话失败');
        return { success: false, error: error instanceof Error ? error.message : '清空对话失败' };
      }
    },
  );

  ipcMain.handle(
    'chat:set-mode',
    async (
      _event,
      {
        projectId,
        conversationId,
        mode,
      }: { projectId?: string; conversationId?: string; mode: PermissionMode },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      conv.permissionMode = mode;
      if (mode === 'ask') {
        conv.attachedDocIds = [];
      }
      _event.sender.send('chat:mode-changed', { mode, conversationId: conv.conversationId });
      logger.info({ projectId: pid, conversationId: conv.conversationId, mode }, '切换权限模式');
      return { success: true, data: { mode, conversationId: conv.conversationId } };
    },
  );

  ipcMain.handle(
    'chat:get-mode',
    async (
      _event,
      { projectId, conversationId }: { projectId?: string; conversationId?: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      return {
        success: true,
        data: {
          mode: conv.permissionMode,
          attachedDocIds: conv.attachedDocIds,
          conversationId: conv.conversationId,
        },
      };
    },
  );

  ipcMain.handle(
    'chat:attach-doc',
    async (
      _event,
      {
        projectId,
        conversationId,
        docId,
      }: { projectId?: string; conversationId?: string; docId: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      const doc = getDocumentById(docId);
      if (!doc) {
        return { success: false, error: '文档不存在' };
      }
      if (pid && doc.project_id !== pid) {
        return { success: false, error: '只能附件当前项目的文档' };
      }
      if (!conv.attachedDocIds.includes(docId)) {
        conv.attachedDocIds.push(docId);
      }
      if (conv.permissionMode !== 'edit') {
        conv.permissionMode = 'edit';
      }
      logger.info({ projectId: pid, conversationId: conv.conversationId, docId }, '附件文档');
      return {
        success: true,
        data: {
          attachedDocIds: conv.attachedDocIds,
          conversationId: conv.conversationId,
          doc: { id: doc.id, title: doc.title },
        },
      };
    },
  );

  ipcMain.handle(
    'chat:detach-doc',
    async (
      _event,
      {
        projectId,
        conversationId,
        docId,
      }: { projectId?: string; conversationId?: string; docId: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      conv.attachedDocIds = conv.attachedDocIds.filter((id) => id !== docId);
      return {
        success: true,
        data: { attachedDocIds: conv.attachedDocIds, conversationId: conv.conversationId },
      };
    },
  );

  ipcMain.handle(
    'chat:clear-attachments',
    async (
      _event,
      { projectId, conversationId }: { projectId?: string; conversationId?: string },
    ) => {
      const pid = projectId || getCurrentProjectId();
      const conv = getOrCreateConvState(conversationId || null, pid, SYSTEM_PROMPT);
      conv.attachedDocIds = [];
      return { success: true, data: { conversationId: conv.conversationId } };
    },
  );

  // ==========================================================================
  // 选区级 AI 编辑（单轮 LLM 调用，不走 ReAct）
  // ==========================================================================

  let selectionEditAbortController: AbortController | null = null;

  function markdownToNormalizedText(markdown: string): { text: string; map: number[] } {
    const result: string[] = [];
    const map: number[] = [];
    const len = markdown.length;
    let i = 0;
    let atLineStart = true;

    const isSpace = (ch: string) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

    const pushSpace = () => {
      if (result.length > 0 && result[result.length - 1] !== ' ') {
        result.push(' ');
        map.push(i);
      }
    };

    const skipWhitespace = () => {
      while (i < len && isSpace(markdown[i])) {
        if (markdown[i] === '\n' || markdown[i] === '\r') atLineStart = true;
        i++;
      }
    };

    while (i < len) {
      const ch = markdown[i];

      if (ch === '\n' || ch === '\r') {
        atLineStart = true;
        pushSpace();
        i++;
        while (i < len && isSpace(markdown[i])) {
          if (markdown[i] === '\n' || markdown[i] === '\r') atLineStart = true;
          i++;
        }
        continue;
      }

      if (atLineStart) {
        if (ch === '#') {
          while (i < len && markdown[i] === '#') i++;
          if (i < len && markdown[i] === ' ') i++;
          atLineStart = false;
          continue;
        }
        if (
          ch === '>' &&
          (i + 1 >= len ||
            markdown[i + 1] === ' ' ||
            markdown[i + 1] === '\n' ||
            markdown[i + 1] === '\r')
        ) {
          i++;
          if (i < len && markdown[i] === ' ') i++;
          continue;
        }
        if ((ch === '-' || ch === '*' || ch === '+') && i + 1 < len && markdown[i + 1] === ' ') {
          i += 2;
          atLineStart = false;
          continue;
        }
        if (/[0-9]/.test(ch)) {
          let j = i;
          while (j < len && /[0-9]/.test(markdown[j])) j++;
          if (j + 1 < len && markdown[j] === '.' && markdown[j + 1] === ' ') {
            i = j + 2;
            atLineStart = false;
            continue;
          }
        }
        if (ch === '-' && i + 2 < len) {
          let j = i;
          let dashCount = 0;
          while (j < len && markdown[j] === '-') {
            dashCount++;
            j++;
          }
          while (j < len && markdown[j] === ' ') j++;
          if (dashCount >= 3 && (j >= len || markdown[j] === '\n' || markdown[j] === '\r')) {
            while (i < len && markdown[i] !== '\n' && markdown[i] !== '\r') i++;
            if (i < len) i++;
            atLineStart = true;
            continue;
          }
        }
      }

      if (ch === ' ' || ch === '\t') {
        pushSpace();
        i++;
        skipWhitespace();
        continue;
      }

      if (ch === '`' && i + 2 < len && markdown.substring(i, i + 3) === '```') {
        i += 3;
        while (i < len && markdown[i] !== '\n' && markdown[i] !== '\r') i++;
        if (i < len) i++;
        atLineStart = true;
        while (i < len) {
          if (markdown[i] === '`' && i + 2 < len && markdown.substring(i, i + 3) === '```') {
            i += 3;
            while (i < len && markdown[i] !== '\n' && markdown[i] !== '\r') {
              i++;
            }
            if (i < len) i++;
            atLineStart = true;
            break;
          }
          if (markdown[i] === '\n' || markdown[i] === '\r') {
            pushSpace();
            atLineStart = true;
            i++;
            continue;
          }
          if (markdown[i] === ' ' || markdown[i] === '\t') {
            pushSpace();
            i++;
            while (i < len && (markdown[i] === ' ' || markdown[i] === '\t')) i++;
            continue;
          }
          result.push(markdown[i]);
          map.push(i);
          atLineStart = false;
          i++;
        }
        continue;
      }

      if (ch === '`') {
        i++;
        while (i < len && markdown[i] !== '`') {
          if (markdown[i] === '\n' || markdown[i] === '\r') {
            pushSpace();
            atLineStart = true;
            i++;
            continue;
          }
          if (markdown[i] === ' ' || markdown[i] === '\t') {
            pushSpace();
            i++;
            while (i < len && (markdown[i] === ' ' || markdown[i] === '\t')) i++;
            continue;
          }
          result.push(markdown[i]);
          map.push(i);
          atLineStart = false;
          i++;
        }
        if (i < len) i++;
        continue;
      }

      if (ch === '!' && i + 1 < len && markdown[i + 1] === '[') {
        i += 2;
        while (i < len && markdown[i] !== ']') {
          result.push(markdown[i]);
          map.push(i);
          atLineStart = false;
          i++;
        }
        if (i < len) i++;
        if (i < len && markdown[i] === '(') {
          i++;
          let depth = 1;
          while (i < len && depth > 0) {
            if (markdown[i] === '(') depth++;
            else if (markdown[i] === ')') depth--;
            i++;
          }
        }
        continue;
      }

      if (ch === '[') {
        i++;
        while (i < len && markdown[i] !== ']') {
          if (markdown[i] === '\n' || markdown[i] === '\r') {
            pushSpace();
            atLineStart = true;
            i++;
            continue;
          }
          if (markdown[i] === ' ' || markdown[i] === '\t') {
            pushSpace();
            i++;
            while (i < len && (markdown[i] === ' ' || markdown[i] === '\t')) i++;
            continue;
          }
          result.push(markdown[i]);
          map.push(i);
          atLineStart = false;
          i++;
        }
        if (i < len) i++;
        if (i < len && markdown[i] === '(') {
          i++;
          let depth = 1;
          while (i < len && depth > 0) {
            if (markdown[i] === '(') depth++;
            else if (markdown[i] === ')') depth--;
            i++;
          }
        }
        continue;
      }

      if ((ch === '*' || ch === '_') && i + 1 < len && markdown[i + 1] === ch) {
        i += 2;
        continue;
      }

      if (ch === '*' || ch === '_') {
        i++;
        continue;
      }

      if (ch === '~' && i + 1 < len && markdown[i + 1] === '~') {
        i += 2;
        continue;
      }

      result.push(ch);
      map.push(i);
      atLineStart = false;
      i++;
    }

    while (result.length > 0 && result[result.length - 1] === ' ') {
      result.pop();
      map.pop();
    }

    return { text: result.join(''), map };
  }

  function normalizeForSearch(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
  }

  function findSourceEnd(
    content: string,
    start: number,
    oldText: string,
    maxSearch: number,
  ): number {
    const oldNorm = normalizeForSearch(oldText);
    const windowEnd = Math.min(content.length, start + maxSearch);
    const segment = content.substring(start, windowEnd);
    const segNorm = normalizeForSearch(segment);
    const idx = segNorm.indexOf(oldNorm);
    if (idx !== -1) {
      let charCount = 0;
      let srcIdx = start;
      let normIdx = 0;
      let inSpace = false;
      while (srcIdx < windowEnd && normIdx < idx + oldNorm.length) {
        const ch = content[srcIdx];
        const isSp = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
        if (isSp) {
          if (!inSpace) {
            normIdx++;
            inSpace = true;
          }
        } else {
          normIdx++;
          inSpace = false;
        }
        charCount++;
        srcIdx++;
      }
      return start + charCount;
    }
    const directIdx = content.indexOf(oldText, start);
    if (directIdx !== -1 && directIdx < start + maxSearch) {
      return directIdx + oldText.length;
    }
    return Math.min(content.length, start + oldText.length + 5);
  }

  function findInNormalized(
    normalized: string,
    prefixNorm: string,
    selectedNorm: string,
    suffixNorm: string,
  ): { start: number; end: number } | null {
    const triAnchor = prefixNorm + selectedNorm + suffixNorm;
    if (prefixNorm.length >= 3 && suffixNorm.length >= 3) {
      const idx = normalized.indexOf(triAnchor);
      if (idx !== -1) {
        const start = idx + prefixNorm.length;
        const end = start + selectedNorm.length;
        return { start, end };
      }
    }

    if (prefixNorm.length >= 5) {
      const anchor = prefixNorm + selectedNorm;
      const idx = normalized.indexOf(anchor);
      if (idx !== -1) {
        const start = idx + prefixNorm.length;
        const end = start + selectedNorm.length;
        return { start, end };
      }
    }

    if (suffixNorm.length >= 5) {
      const anchor = selectedNorm + suffixNorm;
      const idx = normalized.indexOf(anchor);
      if (idx !== -1) {
        return { start: idx, end: idx + selectedNorm.length };
      }
    }

    if (selectedNorm.length >= 2) {
      const occurrences: number[] = [];
      let searchIdx = 0;
      while (occurrences.length < 3) {
        const found = normalized.indexOf(selectedNorm, searchIdx);
        if (found === -1) break;
        occurrences.push(found);
        searchIdx = found + selectedNorm.length;
      }
      if (occurrences.length === 1) {
        return { start: occurrences[0], end: occurrences[0] + selectedNorm.length };
      }
      if (occurrences.length > 1 && (prefixNorm.length > 0 || suffixNorm.length > 0)) {
        let best = -1;
        let bestScore = -1;
        for (const occ of occurrences) {
          let score = 0;
          if (prefixNorm.length > 0) {
            const ctxStart = Math.max(0, occ - prefixNorm.length);
            const before = normalized.substring(ctxStart, occ);
            const prefixTail = prefixNorm.slice(-Math.min(prefixNorm.length, 15));
            if (before.endsWith(prefixTail)) score += prefixTail.length;
          }
          if (suffixNorm.length > 0) {
            const ctxEnd = Math.min(
              normalized.length,
              occ + selectedNorm.length + suffixNorm.length,
            );
            const after = normalized.substring(occ + selectedNorm.length, ctxEnd);
            const suffixHead = suffixNorm.slice(0, Math.min(suffixNorm.length, 15));
            if (after.startsWith(suffixHead)) score += suffixHead.length;
          }
          if (score > bestScore) {
            bestScore = score;
            best = occ;
          }
        }
        if (best >= 0) {
          return { start: best, end: best + selectedNorm.length };
        }
      }
    }

    return null;
  }

  const SELECTION_EDIT_PROMPT = `你是游戏设计文档的编辑助手。用户选中了文档中的一段文本，并给出了修改意图。请根据意图改写选中的文本，只返回改写后的结果。

规则：
1. 只返回改写后的文本，不要包含任何解释、前后缀、markdown 代码块标记
2. 保持原文的 markdown 格式（标题层级、列表、粗体等）
3. 严格遵循用户的修改意图，不要自行扩展范围
4. 如果用户的意图不清晰，按最合理的理解执行
5. 输出语言与原文一致`;

  ipcMain.handle(
    'chat:edit-selection',
    async (
      event,
      {
        docId,
        selectedText,
        prefix,
        suffix,
        instruction,
      }: {
        docId: string;
        selectedText: string;
        prefix: string;
        suffix: string;
        instruction: string;
      },
    ) => {
      try {
        const doc = getDocumentById(docId);
        if (!doc) {
          return { success: false, error: '文档不存在' };
        }

        if (selectionEditAbortController) {
          selectionEditAbortController.abort();
        }
        selectionEditAbortController = new AbortController();

        const llm = getLLMProvider();

        const contextParts: string[] = [];
        if (prefix && prefix.trim()) {
          contextParts.push(`前文：\n...${prefix.trim()}`);
        }
        if (suffix && suffix.trim()) {
          contextParts.push(`后文：\n${suffix.trim()}...`);
        }
        const contextSection =
          contextParts.length > 0 ? `\n上下文参考：\n${contextParts.join('\n')}\n` : '';

        const userPrompt = `文档标题：${doc.title}
${contextSection}
选中的原文：
---
${selectedText}
---

修改意图：${instruction}

请返回改写后的文本（只返回改写结果，不要任何解释）：`;

        const result = await llm.chatStream(
          [
            { role: 'system', content: SELECTION_EDIT_PROMPT },
            { role: 'user', content: userPrompt },
          ],
          (token) => {
            event.sender.send('chat:edit-selection:token', { token });
          },
          {
            temperature: 0.5,
            signal: selectionEditAbortController.signal,
          },
        );

        selectionEditAbortController = null;

        const newText = result.content.trim();
        event.sender.send('chat:edit-selection:done', { newText });
        return { success: true };
      } catch (error) {
        selectionEditAbortController = null;
        if (isAbortError(error)) {
          event.sender.send('chat:edit-selection:error', { error: '已取消' });
          return { success: false, error: '已取消', code: 'ABORTED' };
        }
        const errMsg = error instanceof Error ? error.message : String(error);
        logger.error({ error }, '选区编辑生成失败');
        event.sender.send('chat:edit-selection:error', { error: errMsg });
        return { success: false, error: errMsg };
      }
    },
  );

  ipcMain.handle('chat:edit-selection:cancel', async () => {
    if (selectionEditAbortController) {
      selectionEditAbortController.abort();
      selectionEditAbortController = null;
      logger.info('用户取消了选区编辑');
    }
    return { success: true };
  });

  ipcMain.handle(
    'chat:apply-selection-edit',
    async (
      _event,
      {
        docId,
        oldText,
        prefix,
        suffix,
        newText,
      }: { docId: string; oldText: string; prefix: string; suffix: string; newText: string },
    ) => {
      try {
        const doc = getDocumentById(docId);
        if (!doc) {
          return { success: false, error: '文档不存在' };
        }

        const content = readDocumentContent(docId) || '';

        const oldTextNorm = normalizeForSearch(oldText);
        const prefixNorm = normalizeForSearch(prefix || '');
        const suffixNorm = normalizeForSearch(suffix || '');

        const { text: normalized, map } = markdownToNormalizedText(content);

        const match = findInNormalized(normalized, prefixNorm, oldTextNorm, suffixNorm);

        if (!match) {
          const directIdx = content.indexOf(oldText);
          if (directIdx !== -1) {
            const hasOther = content.indexOf(oldText, directIdx + oldText.length) !== -1;
            if (!hasOther) {
              const newContent =
                content.slice(0, directIdx) + newText + content.slice(directIdx + oldText.length);
              const versionId = updateDocument(docId, doc.title, newContent, false, 'ai_edit');
              logger.info({ docId, versionId, method: 'direct' }, '选区编辑已落盘（直接匹配）');
              return {
                success: true,
                data: { versionId, documentId: docId, documentTitle: doc.title },
              };
            }
          }

          const plainTextTry = normalized.indexOf(oldTextNorm);
          if (plainTextTry !== -1) {
            const sourceStart = map[plainTextTry];
            if (sourceStart != null) {
              const srcEnd = findSourceEnd(content, sourceStart, oldText, oldText.length + 30);
              if (srcEnd > sourceStart) {
                const newContent = content.slice(0, sourceStart) + newText + content.slice(srcEnd);
                const versionId = updateDocument(docId, doc.title, newContent, false, 'ai_edit');
                logger.info({ docId, versionId, method: 'fuzzy' }, '选区编辑已落盘（模糊匹配）');
                return {
                  success: true,
                  data: { versionId, documentId: docId, documentTitle: doc.title },
                };
              }
            }
          }

          return {
            success: false,
            error: '无法精确定位选中文本，请尝试缩小选区范围或切换到编辑模式手动修改。',
            code: 'NOT_FOUND',
          };
        }

        const sourceStart = map[match.start];

        if (sourceStart == null) {
          return {
            success: false,
            error: '选区定位失败，请缩小选区范围重试。',
            code: 'LOCATION_ERROR',
          };
        }

        const actualEnd = findSourceEnd(content, sourceStart, oldText, oldText.length + 30);
        const newContent = content.slice(0, sourceStart) + newText + content.slice(actualEnd);

        const versionId = updateDocument(docId, doc.title, newContent, false, 'ai_edit');

        logger.info({ docId, versionId, method: 'anchored' }, '选区编辑已落盘（锚点匹配）');

        return {
          success: true,
          data: {
            versionId,
            documentId: docId,
            documentTitle: doc.title,
          },
        };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        logger.error({ error }, '选区编辑落盘失败');
        return { success: false, error: errMsg };
      }
    },
  );
};

export default registerChatIpc;
