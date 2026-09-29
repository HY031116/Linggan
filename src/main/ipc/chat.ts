import type { IpcMain, WebContents } from 'electron';
import { z } from 'zod';
import {
  createLLMProviderFor,
  getLLMProvider,
  isAbortError,
  type LLMMessage,
} from '../../services/llm.js';
import { openContextNotebook } from '../services/context-notebook.js';
import { runAgentStream } from '../../agents/agent.js';
import { READ_ONLY_TOOLS, WRITE_TOOLS } from '../../agents/tools.js';
import { getCurrentProjectId } from './project.js';
import { getConfig } from '../../config/index.js';
import { logger } from '../../utils/logger.js';
import {
  clearConversation as clearConv,
  getConversationById,
  addMessageImageAttachments,
} from '../services/conversation.js';
import {
  createImageRefs,
  saveProjectImageDataUrl,
  readProjectImageDataUrl,
  type ProjectImageRef,
} from '../../services/project-image.js';
import { getDocumentById, readDocumentContent, updateDocument } from '../services/document.js';
import {
  markdownToNormalizedText,
  normalizeForSearch,
  findSourceEnd,
  findInNormalized,
} from '../services/selection-edit-matcher.js';
import {
  ConversationProjectMismatchError,
  getOrCreateConvState,
  createNewConvState,
  setConversationPermissionMode,
} from './conversation-state.js';
import { SYSTEM_PROMPT, buildContextMessages } from './chat-context.js';
import {
  finalizeTeamSessions,
  cancelTeamSessions,
  getActiveRoundtableSession,
  addModeratorInterjection,
  addModeratorGuidance,
} from '../../agents/team/session.js';
import { query } from '../db.js';
import {
  type DoneType,
  type DispatchCtx,
  type DispatchResult,
  type CommandHandler,
  createGenerationEventSender,
  respond,
  respondError,
  addMessage,
  removeLastUserMessage,
  trimOrphanToolMessages,
} from './chat-shared.js';
import { handleGddCommandStream, handleGuideModeStream } from './chat-gdd.js';
import { validateIpcInput } from './validate.js';
import { chatStreamRequestSchema } from '../../contracts/chat.js';
import {
  normalizeProjectRelativePath,
  ProjectFileError,
  readProjectFileBuffer,
  resolveProjectFilePath,
} from '../services/project-file.js';

// ============================================================================
// Helpers
// ============================================================================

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

const resolveConversationState = (
  conversationId: string | null | undefined,
  projectId: string | null,
) => {
  try {
    return {
      success: true as const,
      state: getOrCreateConvState(conversationId, projectId, SYSTEM_PROMPT),
    };
  } catch (error) {
    if (error instanceof ConversationProjectMismatchError) {
      return {
        success: false as const,
        response: { success: false as const, error: error.message, code: error.code },
      };
    }
    logger.error({ error, conversationId, projectId }, '读取对话状态失败');
    return {
      success: false as const,
      response: {
        success: false as const,
        error: '无法读取对话状态，请重新选择对话后重试。',
        code: 'CONVERSATION_STATE_ERROR',
      },
    };
  }
};

/**
 * 构造本次视觉运行的多模态上下文（不改动持久化消息）：
 * - 最新一条用户消息：把附件实际编码为 data URL（真实发送像素），整轮 ReAct 都走视觉模型；
 * - 历史带图消息：不重发像素，仅在文本末尾临时追加路径提示，Agent 需要时用 view_image 回看。
 */
const prepareVisionContext = (messages: LLMMessage[], projectId: string): LLMMessage[] => {
  let activeIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && !messages[i].contextType) {
      activeIdx = i;
      break;
    }
  }
  return messages.map((msg, idx) => {
    if (idx === activeIdx) {
      const dataUrls = (msg.attachments ?? [])
        .map((att) => {
          try {
            return readProjectImageDataUrl(projectId, att.path);
          } catch {
            return null;
          }
        })
        .filter((url): url is string => !!url);
      return { ...msg, activeImageDataUrls: dataUrls.length ? dataUrls : undefined };
    }
    if (msg.role === 'user' && !msg.contextType && msg.attachments?.length) {
      const list = msg.attachments.map((a) => a.path).join('、');
      const note = `[本消息附带图片：${list}；如需查看请调用 view_image]`;
      return { ...msg, content: msg.content ? `${msg.content}\n\n${note}` : note };
    }
    return msg;
  });
};

const handleAgentStream: CommandHandler = async (ctx) => {
  const { message, projectId, documentId, conv, sender, signal, requestId } = ctx;

  // ---- 本条消息图片附件（仅普通对话，单条消息级，最多 4 张；先校验再落用户消息）----
  let imageRefs: ProjectImageRef[] = [];
  const hasImages = !!ctx.imagePaths?.length;
  if (hasImages) {
    if (!projectId) {
      return respondError(sender, '请先选择一个项目，再发送图片', 'PROJECT_REQUIRED');
    }
    try {
      imageRefs = createImageRefs(projectId, ctx.imagePaths ?? []);
    } catch (error) {
      const msg = error instanceof Error ? error.message : '图片校验失败';
      return respondError(sender, msg, 'INVALID_IMAGE');
    }
    // fail-closed：视觉模型未配置时绝不静默回退文本模型，且不写入用户消息（前端保留草稿）。
    const vision = getConfig().vision;
    if (!vision?.provider || !vision.model?.trim()) {
      return respondError(
        sender,
        '尚未配置识图模型：请在「设置 → 识图模型」中选择一个同时支持视觉输入和 Function Calling 的模型后再发送图片（本次消息未发出，图片仍保留在输入区，配置后可直接重试）。',
        'VISION_NOT_CONFIGURED',
      );
    }
    // 在写入用户消息前检查绑定，避免凭据缺失时留下失败消息并在重试时重复入库。
    const binding = createLLMProviderFor(vision.provider, vision.model, { required: true });
    if (!binding.ok) {
      return respondError(
        sender,
        binding.error || '识图模型不可用，请检查设置中的供应商凭据与模型名称',
        binding.code || 'VISION_BINDING_FAILED',
      );
    }
  }

  const userMessageId = addMessage(conv, 'user', message);
  if (hasImages && projectId) {
    const lastUserMessage = conv.messages[conv.messages.length - 1];
    addMessageImageAttachments(userMessageId, conv.conversationId, projectId, imageRefs);
    lastUserMessage.attachments = imageRefs.map((img) => ({
      kind: 'image',
      path: img.path,
      mediaType: img.mediaType,
      sizeBytes: img.sizeBytes,
    }));
  }

  let contextMessages = buildContextMessages(conv, projectId, documentId, {
    manageHistory: true,
  });

  // 含图片的本次运行整轮路由到专用视觉模型（凭据/模型已在上面 fail-closed 校验）。
  let visionBinding: { provider: string; model: string } | null = null;
  if (hasImages && projectId) {
    const vision = getConfig().vision;
    visionBinding = { provider: vision.provider, model: vision.model.trim() };
    contextMessages = prepareVisionContext(contextMessages, projectId);
  }
  const allowedTools = conv.permissionMode === 'edit' ? WRITE_TOOLS : READ_ONLY_TOOLS;
  const currentConvTitle = getConversationById(conv.conversationId)?.title || '新对话';
  let fullContent = '';
  conv.lastCreatedDocId = null;
  conv.lastUpdatedDocIds = [];
  const createdDocIds: string[] = [];
  const updatedDocIds: string[] = [];
  let projectUpdated = false;

  try {
    const result = await runAgentStream(
      contextMessages,
      {
        contextNotebook: openContextNotebook(conv.conversationId, projectId),
        projectId,
        documentId: documentId || undefined,
        conversationId: conv.conversationId,
        requestId,
        permissionMode: conv.permissionMode,
        getPermissionMode: () => conv.permissionMode,
        attachedDocIds: conv.attachedDocIds,
        // 删除文档成功后的清理：从对话挂接集移除（具体 document:deleted 广播在 onStatus 中处理）
        onDocumentDeleted: (docId) => {
          conv.attachedDocIds = conv.attachedDocIds.filter((id) => id !== docId);
        },
        // 传递给多智能体工具：spawn_agent/run_roundtable 据此派生子 Agent（AbortSignal.any 级联取消）
        signal,
      },
      (token) => {
        fullContent += token;
        sender.send('chat:stream-token', { content: token });
      },
      {
        temperature: 0.7,
        signal,
        allowedTools,
        // 本次含图片：整轮 ReAct 路由到专用视觉模型（fail-closed，凭据/模型缺失直接中止）。
        ...(visionBinding
          ? {
              providerId: visionBinding.provider,
              model: visionBinding.model,
              requireProviderBinding: true,
            }
          : {}),
        onPersistMessage: (msg) => {
          // 持久化 Agent 产生的工具中间消息（assistant tool_calls / tool 结果），
          // 使跨轮与跨重启能保留完整工具调用上下文。
          msg.sourceId = addMessage(conv, msg.role, msg.content ?? '', {
            toolCalls: msg.tool_calls,
            toolCallId: msg.tool_call_id,
          });
        },
        onThoughtToken: (token) => {
          sender.send('chat:thinking-token', { token });
        },
        onReasoningToken: (token) => {
          sender.send('chat:reasoning-token', { token });
        },
      },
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
          if (
            status.phase === 'tool_call' &&
            status.toolName === 'create_document' &&
            status.toolData?.success === false
          ) {
            sender.send('document:ai-done', { documentId: null });
          }
          if (status.phase === 'tool_call' && status.toolData?.documentId) {
            const docId = status.toolData.documentId as string;
            if (status.toolName === 'create_document' && status.toolData.success !== false) {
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
              sender.send('document:ai-done', { documentId: docId });
              if (status.toolData.success !== false) {
                if (!updatedDocIds.includes(docId)) updatedDocIds.push(docId);
                sender.send('document:updated', {
                  documentId: docId,
                  title: status.toolData.documentTitle,
                });
              }
            } else if (
              status.toolName === 'delete_document' &&
              status.toolData?.documentDeleted === true
            ) {
              // 危险删除已在工具内通过确认卡片；此处广播前端树/预览/附件状态刷新。
              sender.send('document:deleted', {
                documentId: docId,
                title: status.toolData.documentTitle,
              });
            }
          }
          if (status.phase === 'tool_call' && status.toolName === 'update_project') {
            if (status.toolData?.success !== false) {
              projectUpdated = true;
            }
          }
          if (
            status.phase === 'tool_call' &&
            status.toolData?.success !== false &&
            status.toolData?.fileChanged === true &&
            typeof status.toolData.filePath === 'string'
          ) {
            sender.send('project-file:changed', {
              projectId,
              path: status.toolData.filePath,
              fileType: status.toolData.fileType,
              sha256: status.toolData.sha256,
            });
          }
        }
        // 无条件转发所有 phase（包括 thinking_start/thinking_end/responding）
        // 注意：thinking_start/thinking_end/responding 没有 toolName，必须在此 if 块外转发
        sender.send('chat:thinking-update', {
          phase: status.phase,
          tool: status.toolName,
          toolId: status.toolId,
          result: status.toolResult,
          data: status.toolData,
        });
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

    // 多智能体协作收口：补发 session_end 事件，取得讨论板快照（空数组 = 本轮无协作）
    const teamSnapshots = finalizeTeamSessions(conv.conversationId);
    if (teamSnapshots.length > 0) {
      addMessage(conv, 'assistant', finalContent, {
        agentMeta: JSON.stringify(teamSnapshots),
      });
    } else {
      addMessage(conv, 'assistant', finalContent);
    }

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
      projectUpdated: projectUpdated || undefined,
      tokenUsage: result.tokenUsage,
    });
  } catch (error) {
    // 多智能体协作收口（取消/失败路径）：标记 cancelled 并补发 session_end，不持久化讨论板
    cancelTeamSessions(conv.conversationId);
    // 防御层：清理可能残留的未配对 tool 消息（Agent 中断/失败时的双保险）
    trimOrphanToolMessages(conv);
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
    // 识图 API 在产生任何工具结果/回答前拒绝请求时，撤回本条消息及其附件关联。
    // 输入区仍保留草稿，修正模型或凭据后可原样重试，不会留下重复的用户消息。
    if (hasImages && !fullContent && conv.messages[conv.messages.length - 1]?.role === 'user') {
      removeLastUserMessage(conv);
      return respondError(sender, errMsg, 'VISION_REQUEST_FAILED');
    }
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

  // v1：图片只支持普通 Agent 对话；任何斜杠命令或引导模式都不接收图片（本次消息不发出）。
  if (ctx.imagePaths?.length && (msg.startsWith('/') || ctx.conv.guideMode === 'guide')) {
    return respondError(
      ctx.sender,
      '图片请通过普通对话发送；斜杠命令与引导模式不支持图片附件（本次消息未发出，图片仍保留在输入区）。',
      'IMAGES_UNSUPPORTED_PATH',
    );
  }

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
    ctx.conv.attachedFilePaths = [];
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
    const helpContent = `**灵感 GDD 帮助**\n\n**命令：**\n- \`/gdd [描述]\` — 快速生成GDD（/gdd mini 迷你版，/gdd standard 标准版）\n- \`/new\` — 开始新对话\n- \`/clear\` — 清空当前对话\n- \`/help\` — 显示此帮助\n\n**模式切换：**\n- Edit模式（默认）：可以创建和修改 Markdown 文档及项目文件\n- Ask模式：只读，可以搜索、阅读、讨论项目内容\n- 点击输入框上方右侧的锁图标或按 Ctrl+E 切换\n\n**多对话：**\n- 左侧边栏显示当前项目的所有对话，点击切换\n- 点击「+」按钮创建新对话\n- 右键对话可重命名或删除\n\n**快捷键：**\n- Ctrl+K：搜索文档\n- Ctrl+B：切换侧边栏\n- Ctrl+N：新对话\n- Ctrl+E：切换Ask/Edit模式\n- Esc：关闭弹窗`;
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
  // chat:upload-image — 上传单张图片（data URL）到项目 assets/，返回可关联消息的安全引用。
  // 图片是本条消息附件；服务层负责 MIME/magic bytes/大小/路径穿越校验与安全文件名。
  ipcMain.handle('chat:upload-image', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().min(1),
        dataUrl: z
          .string()
          .min(30)
          .max(20 * 1024 * 1024),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const ref = saveProjectImageDataUrl(result.data.projectId, result.data.dataUrl);
      return { success: true, data: ref };
    } catch (error) {
      logger.error({ error }, '上传项目图片失败');
      return {
        success: false,
        error: error instanceof Error ? error.message : '图片上传失败',
      };
    }
  });

  const runDispatch = async (
    pid: string | null,
    cid: string | null | undefined,
    message: string,
    documentId: string | null | undefined,
    requestId: string,
    rawSender: WebContents,
    imagePaths?: string[],
  ) => {
    const provisionalSender = createGenerationEventSender(rawSender, {
      projectId: pid,
      conversationId: cid ?? null,
      requestId,
    });
    const stateResult = resolveConversationState(cid, pid);
    if (!stateResult.success) {
      return respondError(provisionalSender, stateResult.response.error, stateResult.response.code);
    }
    const conv = stateResult.state;
    const sender = createGenerationEventSender(rawSender, {
      projectId: pid,
      conversationId: conv.conversationId,
      requestId,
    });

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
        imagePaths,
        conv,
        sender,
        signal,
        requestId,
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

  ipcMain.handle('chat:stream', async (event, raw) => {
    const result = validateIpcInput(chatStreamRequestSchema, raw);
    if (!result.success) return result;
    const { message, projectId, conversationId, documentId, requestId, imagePaths } = result.data;
    const pid = projectId || getCurrentProjectId();
    return runDispatch(
      pid,
      conversationId || null,
      message,
      documentId,
      requestId,
      event.sender,
      imagePaths,
    );
  });

  // chat:interject — 会中插话（用户主持人化）：写入进行中圆桌的讨论板，
  // 下一轮专家简报自动携带；插话落在计划最后一轮时编排器追加一轮回应（加时轮）。
  ipcMain.handle('chat:interject', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({ conversationId: z.string().min(1), content: z.string().min(1).max(2000) }),
      raw,
    );
    if (!result.success) return result;
    const { conversationId, content } = result.data;
    try {
      const session = getActiveRoundtableSession(conversationId);
      if (!session) {
        return { success: false, error: '当前没有进行中的专家圆桌，无法插话' };
      }
      addModeratorInterjection(session, content);
      logger.info(
        { conversationId, sessionId: session.id, round: session.currentRound },
        '主持人插话已写入讨论板',
      );
      return {
        success: true,
        data: {
          projectId: session.projectId,
          conversationId: session.conversationId,
          requestId: session.requestId,
        },
      };
    } catch (error) {
      logger.error({ error }, 'chat:interject 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // chat:guide — 主持人引导轮（阶段⑥）：注入新的讨论方向/议题，
  // 编排器追加一轮围绕该议题的讨论（区别于插话：插话在下一轮被回应，引导开新讨论线）
  ipcMain.handle('chat:guide', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({ conversationId: z.string().min(1), content: z.string().min(1).max(2000) }),
      raw,
    );
    if (!result.success) return result;
    const { conversationId, content } = result.data;
    try {
      const session = getActiveRoundtableSession(conversationId);
      if (!session) {
        return { success: false, error: '当前没有进行中的圆桌/试玩，无法引导' };
      }
      const accepted = addModeratorGuidance(session, content);
      if (!accepted) {
        return { success: false, error: '会议已结束或发言已达上限，无法注入新议题' };
      }
      logger.info(
        { conversationId, sessionId: session.id, round: session.currentRound },
        '主持人引导议题已注入',
      );
      return {
        success: true,
        data: {
          projectId: session.projectId,
          conversationId: session.conversationId,
          requestId: session.requestId,
        },
      };
    } catch (error) {
      logger.error({ error }, 'chat:guide 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('chat:cancel', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().nullable().optional(),
        conversationId: z.string().nullable().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    const { projectId, conversationId } = result.data;
    const pid = projectId || getCurrentProjectId();
    const stateResult = resolveConversationState(conversationId || null, pid);
    if (!stateResult.success) return stateResult.response;
    const conv = stateResult.state;
    if (conv.abortController) {
      conv.abortController.abort();
      conv.abortController = null;
      logger.info({ projectId: pid, conversationId: conv.conversationId }, '用户取消了生成');
    }
    return { success: true };
  });

  ipcMain.handle('chat:history', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().nullable().optional(),
        conversationId: z.string().nullable().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    const { projectId, conversationId } = result.data;
    try {
      const pid = projectId || getCurrentProjectId();
      const stateResult = resolveConversationState(conversationId || null, pid);
      if (!stateResult.success) return stateResult.response;
      const conv = stateResult.state;
      const nonSystemMessages = conv.messages.filter((m) => m.role !== 'system');
      // 多智能体讨论板回放：conv.messages（内存）与 DB 行按插入顺序一一对齐
      // （system 仅在内存首部，不入库），按 index + role 双重校验挂载 agent_meta。
      // agent_meta 仅给前端重建讨论时间线，不进 LLM 上下文。
      let metaRows: Array<{ role: string; agent_meta: string | null }> = [];
      try {
        metaRows = query<{ role: string; agent_meta: string | null }>(
          'SELECT role, agent_meta FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC',
          [conv.conversationId],
        );
      } catch (metaError) {
        logger.warn({ error: metaError }, '读取 agent_meta 失败，历史回放将不含讨论板');
      }
      const messages = nonSystemMessages.map((m, i) => {
        const row = metaRows[i];
        if (row && row.role === m.role && row.agent_meta) {
          return { ...m, agentMeta: row.agent_meta };
        }
        return m;
      });
      return {
        success: true,
        data: {
          messages,
          conversationId: conv.conversationId,
          currentProjectId: pid,
        },
      };
    } catch (error) {
      logger.error({ error }, '获取历史对话失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('chat:clear', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().nullable().optional(),
        conversationId: z.string().nullable().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    const { projectId, conversationId } = result.data;
    const pid = projectId || getCurrentProjectId();
    const stateResult = resolveConversationState(conversationId || null, pid);
    if (!stateResult.success) return stateResult.response;
    const conv = stateResult.state;
    try {
      if (conv.abortController) {
        conv.abortController.abort();
      }
      clearConv(conv.conversationId);
      conv.messages = [SYSTEM_PROMPT];
      conv.guideState = null;
      conv.guideMode = 'none';
      conv.attachedDocIds = [];
      conv.attachedFilePaths = [];
      conv.lastCreatedDocId = null;
      conv.lastUpdatedDocIds = [];
      return { success: true, data: { cleared: true, conversationId: conv.conversationId } };
    } catch (error) {
      logger.error({ error, projectId: pid }, '清空对话失败');
      return { success: false, error: error instanceof Error ? error.message : '清空对话失败' };
    }
  });

  ipcMain.handle('chat:set-mode', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().nullable().optional(),
        conversationId: z.string().nullable().optional(),
        mode: z.enum(['ask', 'edit']),
      }),
      raw,
    );
    if (!result.success) return result;
    const { projectId, conversationId, mode } = result.data;
    const pid = projectId || getCurrentProjectId();
    const stateResult = resolveConversationState(conversationId || null, pid);
    if (!stateResult.success) return stateResult.response;
    const conv = stateResult.state;
    setConversationPermissionMode(conv, mode);
    const modeData = {
      mode,
      attachedDocIds: conv.attachedDocIds,
      attachedFilePaths: conv.attachedFilePaths,
      conversationId: conv.conversationId,
    };
    _event.sender.send('chat:mode-changed', modeData);
    logger.info({ projectId: pid, conversationId: conv.conversationId, mode }, '切换权限模式');
    return { success: true, data: modeData };
  });

  ipcMain.handle('chat:get-mode', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().nullable().optional(),
        conversationId: z.string().nullable().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    const { projectId, conversationId } = result.data;
    const pid = projectId || getCurrentProjectId();
    const stateResult = resolveConversationState(conversationId || null, pid);
    if (!stateResult.success) return stateResult.response;
    const conv = stateResult.state;
    return {
      success: true,
      data: {
        mode: conv.permissionMode,
        attachedDocIds: conv.attachedDocIds,
        attachedFilePaths: conv.attachedFilePaths,
        conversationId: conv.conversationId,
      },
    };
  });

  ipcMain.handle('chat:attach-doc', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().nullable().optional(),
        conversationId: z.string().nullable().optional(),
        docId: z.string().min(1),
      }),
      raw,
    );
    if (!result.success) return result;
    const { projectId, conversationId, docId } = result.data;
    const pid = projectId || getCurrentProjectId();
    const stateResult = resolveConversationState(conversationId || null, pid);
    if (!stateResult.success) return stateResult.response;
    const conv = stateResult.state;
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
  });

  ipcMain.handle('chat:detach-doc', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().nullable().optional(),
        conversationId: z.string().nullable().optional(),
        docId: z.string().min(1),
      }),
      raw,
    );
    if (!result.success) return result;
    const { projectId, conversationId, docId } = result.data;
    const pid = projectId || getCurrentProjectId();
    const stateResult = resolveConversationState(conversationId || null, pid);
    if (!stateResult.success) return stateResult.response;
    const conv = stateResult.state;
    conv.attachedDocIds = conv.attachedDocIds.filter((id) => id !== docId);
    return {
      success: true,
      data: { attachedDocIds: conv.attachedDocIds, conversationId: conv.conversationId },
    };
  });

  ipcMain.handle('chat:attach-file', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().nullable().optional(),
        conversationId: z.string().nullable().optional(),
        path: z.string().min(1).max(1024),
      }),
      raw,
    );
    if (!result.success) return result;
    const { projectId, conversationId, path: relativePath } = result.data;
    const pid = projectId || getCurrentProjectId();
    if (!pid) return { success: false, error: '请先选择项目', code: 'PROJECT_REQUIRED' };

    try {
      const stateResult = resolveConversationState(conversationId || null, pid);
      if (!stateResult.success) return stateResult.response;
      const conv = stateResult.state;
      const resolved = resolveProjectFilePath(pid, relativePath, { mustExist: true });
      readProjectFileBuffer(pid, resolved.relativePath);
      if (!conv.attachedFilePaths.includes(resolved.relativePath)) {
        if (conv.attachedFilePaths.length >= 20) {
          return { success: false, error: '单个对话最多添加 20 个项目文件', code: 'LIMIT' };
        }
        conv.attachedFilePaths.push(resolved.relativePath);
      }
      logger.info(
        { projectId: pid, conversationId: conv.conversationId, path: resolved.relativePath },
        '附件项目文件',
      );
      return {
        success: true,
        data: {
          attachedFilePaths: conv.attachedFilePaths,
          conversationId: conv.conversationId,
        },
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : '添加项目文件失败',
        ...(error instanceof ProjectFileError ? { code: error.code } : {}),
      };
    }
  });

  ipcMain.handle('chat:detach-file', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().nullable().optional(),
        conversationId: z.string().nullable().optional(),
        path: z.string().min(1).max(1024),
      }),
      raw,
    );
    if (!result.success) return result;
    const { projectId, conversationId, path: relativePath } = result.data;
    const pid = projectId || getCurrentProjectId();
    if (!pid) return { success: false, error: '请先选择项目', code: 'PROJECT_REQUIRED' };
    const stateResult = resolveConversationState(conversationId || null, pid);
    if (!stateResult.success) return stateResult.response;
    const conv = stateResult.state;
    let normalizedPath: string;
    try {
      normalizedPath = normalizeProjectRelativePath(relativePath);
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : '文件路径无效',
        ...(error instanceof ProjectFileError ? { code: error.code } : {}),
      };
    }
    conv.attachedFilePaths = conv.attachedFilePaths.filter((path) => path !== normalizedPath);
    return {
      success: true,
      data: {
        attachedFilePaths: conv.attachedFilePaths,
        conversationId: conv.conversationId,
      },
    };
  });

  ipcMain.handle('chat:clear-attachments', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().nullable().optional(),
        conversationId: z.string().nullable().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    const { projectId, conversationId } = result.data;
    const pid = projectId || getCurrentProjectId();
    const stateResult = resolveConversationState(conversationId || null, pid);
    if (!stateResult.success) return stateResult.response;
    const conv = stateResult.state;
    conv.attachedDocIds = [];
    conv.attachedFilePaths = [];
    return { success: true, data: { conversationId: conv.conversationId } };
  });

  // ==========================================================================
  // 选区级 AI 编辑（单轮 LLM 调用，不走 ReAct）
  // ==========================================================================

  let selectionEditAbortController: AbortController | null = null;

  const SELECTION_EDIT_PROMPT = `你是游戏设计文档的编辑助手。用户选中了文档中的一段文本，并给出了修改意图。请根据意图改写选中的文本，只返回改写后的结果。

规则：
1. 只返回改写后的文本，不要包含任何解释、前后缀、markdown 代码块标记
2. 保持原文的 markdown 格式（标题层级、列表、粗体等）
3. 严格遵循用户的修改意图，不要自行扩展范围
4. 如果用户的意图不清晰，按最合理的理解执行
5. 输出语言与原文一致`;

  // 选区编辑 IPC 入参 schema（AGENTS.md 强制规范：所有 IPC 入参必须 Zod 验证）
  const editSelectionSchema = z.object({
    docId: z.string().min(1),
    selectedText: z.string().min(1),
    prefix: z.string(),
    suffix: z.string(),
    instruction: z.string().min(1),
  });

  const applySelectionEditSchema = z.object({
    docId: z.string().min(1),
    oldText: z.string().min(1),
    prefix: z.string(),
    suffix: z.string(),
    newText: z.string().min(1),
  });

  ipcMain.handle('chat:edit-selection', async (event, raw) => {
    const parsed = editSelectionSchema.safeParse(raw);
    if (!parsed.success) {
      return { success: false, error: '参数校验失败', code: 'INVALID_PARAMS' };
    }
    const { docId, selectedText, prefix, suffix, instruction } = parsed.data;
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
  });

  ipcMain.handle('chat:edit-selection:cancel', async () => {
    if (selectionEditAbortController) {
      selectionEditAbortController.abort();
      selectionEditAbortController = null;
      logger.info('用户取消了选区编辑');
    }
    return { success: true };
  });

  ipcMain.handle('chat:apply-selection-edit', async (_event, raw) => {
    const parsed = applySelectionEditSchema.safeParse(raw);
    if (!parsed.success) {
      return { success: false, error: '参数校验失败', code: 'INVALID_PARAMS' };
    }
    const { docId, oldText, prefix, suffix, newText } = parsed.data;
    try {
      const doc = getDocumentById(docId);
      if (!doc) {
        return { success: false, error: '文档不存在' };
      }

      // 审计：选区编辑是用户主动行为，不违反 ask 模式对 Agent 的限制，
      // 但记录日志以便追踪 ask 模式下的文档写入
      const pid = getCurrentProjectId();
      if (pid) {
        const conv = getOrCreateConvState(null, pid, SYSTEM_PROMPT);
        if (conv.permissionMode === 'ask') {
          logger.warn(
            { docId, projectId: pid },
            'ask 模式下用户主动应用选区编辑（用户触发，非 Agent）',
          );
        }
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
  });
};

export default registerChatIpc;
