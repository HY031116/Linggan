import type { WebContents } from 'electron';
import {
  generateGDDStream,
  initGuideState,
  processGuideAnswer,
  generateGDDFromGuide,
} from '../../agents/gdd-generator.js';
import { isAbortError } from '../../services/llm.js';
import { logger } from '../../utils/logger.js';
import {
  type CommandHandler,
  respond,
  respondError,
  addMessage,
  removeLastUserMessage,
} from './chat-shared.js';

// ============================================================================
// GDD Command Parsing
// ============================================================================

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

// ============================================================================
// GDD Streaming
// ============================================================================

const streamGDDToDocument = async (
  projectId: string,
  description: string,
  templateId: string,
  sender: WebContents,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof generateGDDStream>>> => {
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
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

// ============================================================================
// Command Handlers
// ============================================================================

export const handleGddCommandStream: CommandHandler = async (ctx) => {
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
    const guideContent = `好的，我们开始一步步来生成${
      templateId === 'mini' ? '迷你版' : '标准版'
    } GDD。我会根据你的回答智能提问，收集足够信息后自动生成文档。\n\n${firstQuestion}`;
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
  let doneContent = `✅ 已为你生成 ${templateLabel} GDD：**${result.document.title}**\n\n已自动切换到Edit模式并将新文档加入上下文，你可以直接在对话框中描述修改需求，我会帮你迭代文档。`;

  // 一致性校验冲突提示
  if (result.conflictWarning) {
    doneContent += `\n\n${result.conflictWarning}`;
  }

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

export const handleGuideModeStream: CommandHandler = async (ctx) => {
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
      sender.send('chat:mode-changed', {
        mode: 'edit',
        conversationId: conv.conversationId,
      });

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

        let doneContent = `✅ 信息收集完成！已为你生成 GDD：**${genResult.document.title}**\n\n已自动切换到Edit模式并将新文档加入上下文，你可以直接描述修改需求继续迭代。`;

        // 一致性校验冲突提示
        if (genResult.conflictWarning) {
          doneContent += `\n\n${genResult.conflictWarning}`;
        }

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
