import { getLLMProvider, LLMMessage, isAbortError } from '../services/llm.js';
import { getTemplateById, getTemplateContent } from '../services/template.js';
import {
  createDocument,
  getDocumentById,
  updateDocument,
  deleteDocument,
  type Document,
} from '../main/services/document.js';
import {
  buildConstraintsContext,
  validateConsistency,
  formatConflictsForUser,
  type ConsistencyConflict,
} from '../services/doc-summary.js';
import { triggerKeySettingsExtraction } from '../services/key-settings.js';
import { logger } from '../utils/logger.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const loadPrompt = (fileName: string): string => {
  let filePath = path.resolve(process.cwd(), 'src', 'prompts', fileName);
  if (!fs.existsSync(filePath)) {
    filePath = path.resolve(__dirname, '..', 'prompts', fileName);
  }
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    logger.error({ error, fileName }, '加载提示词失败');
    return '';
  }
};

const buildTemplateOutline = (templateId: string): string => {
  const templateContent = getTemplateContent(templateId);
  if (!templateContent) {
    return '# 游戏设计文档\n\n## 1. 游戏概述\n\n## 2. 核心玩法\n\n## 3. 系统设计\n';
  }

  const lines = templateContent.split('\n');
  const outlineLines: string[] = [];
  let inHeader = true;

  for (const line of lines) {
    if (line.startsWith('# ')) {
      outlineLines.push(line);
      inHeader = false;
      continue;
    }
    if (inHeader) {
      if (line.startsWith('>') || line.startsWith('---') || line.trim() === '') {
        continue;
      }
    }
    if (line.startsWith('## ') || line.startsWith('### ')) {
      outlineLines.push(line);
    }
  }

  const dateStr = new Date().toISOString().split('T')[0];
  let outline = outlineLines.join('\n');
  outline = outline.replace(/{{created_date}}/g, dateStr);
  outline = outline.replace(/{{game_name}}/g, '[游戏名称]');

  return outline;
};

const buildGeneratePrompt = (
  templateId: string,
  userDescription: string,
  constraintsContext: string = '',
): string => {
  const template = getTemplateById(templateId);
  const systemPromptTemplate = loadPrompt('gdd-generate-prompt.md');
  const outline = buildTemplateOutline(templateId);

  let systemPrompt = systemPromptTemplate
    .replace('{{template_outline}}', outline)
    .replace('{{user_description}}', userDescription);

  if (template) {
    systemPrompt += `\n\n文档类型说明：${template.description}`;
  }

  // 注入项目级设计约束（用于跨文档一致性）
  if (constraintsContext) {
    systemPrompt += constraintsContext;
  }

  return systemPrompt;
};

const extractGameName = (content: string): string => {
  const titleMatch = content.match(/^#\s+(.+?)(?:\s+游戏设计文档)?\s*$/m);
  if (titleMatch) {
    let name = titleMatch[1].trim();
    name = name.replace(/游戏设计文档.*$/, '').trim();
    if (name) return name;
  }
  return '未命名游戏';
};

export interface GuideQA {
  question: string;
  answer: string;
}

export interface GuideState {
  step: number;
  initialDescription: string;
  history: GuideQA[];
  templateId: string;
}

export const initGuideState = (templateId: string = 'mini'): GuideState => {
  return {
    step: 0,
    initialDescription: '',
    history: [],
    templateId,
  };
};

const buildGuidePrompt = (state: GuideState): string => {
  const promptTemplate = loadPrompt('gdd-guide-prompt.md');

  const collectedLines: string[] = [];
  if (state.initialDescription) {
    collectedLines.push(`初始描述：${state.initialDescription}`);
  }
  for (const qa of state.history) {
    collectedLines.push(`Q: ${qa.question}\nA: ${qa.answer}`);
  }
  const collectedInfo = collectedLines.length > 0 ? collectedLines.join('\n\n') : '（暂无）';

  const askedQuestions =
    state.history.map((qa, i) => `${i + 1}. ${qa.question}`).join('\n') || '（暂无）';

  return promptTemplate
    .replace('{{collected_info}}', collectedInfo)
    .replace('{{asked_questions}}', askedQuestions);
};

export const processGuideAnswer = async (
  state: GuideState,
  answer: string,
): Promise<{
  state: GuideState;
  question?: string;
  isComplete: boolean;
}> => {
  const isFirstCall = state.step === 0 && !answer;

  if (!isFirstCall) {
    if (state.step === 0) {
      state.initialDescription = answer;
    } else if (state.history.length > 0) {
      state.history[state.history.length - 1].answer = answer;
    }
    state.step++;
  }

  if (state.step >= 8) {
    return { state, isComplete: true };
  }

  try {
    const llm = getLLMProvider();
    const systemPrompt = buildGuidePrompt(state);

    let userContent: string;
    if (isFirstCall) {
      userContent =
        '用户想生成一份游戏设计文档，但还没有提供任何描述。请提出第一个问题来了解用户的游戏想法，问题要开放、有引导性，帮助用户描述他们想要做什么样的游戏。';
    } else if (state.step === 1) {
      userContent = `用户的初始游戏想法是：${answer}\n\n请基于这个描述提出一个最关键的追问问题。`;
    } else {
      userContent = `用户回答：${answer}\n\n请判断信息是否足够生成一份有质量的GDD初稿，如果足够请输出GENERATE_SIGNAL，否则提出下一个最有价值的问题。`;
    }

    const messages: LLMMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ];

    const response = await llm.chat(messages, { temperature: 0.7, max_tokens: 500 });
    const text = (response.content || '').trim();

    if (text.includes('GENERATE_SIGNAL')) {
      return { state, isComplete: true };
    }

    const nextQuestion = text.replace(/^["']|["']$/g, '').trim();
    if (!nextQuestion) {
      return { state, isComplete: true };
    }

    if (isFirstCall) {
      state.step = 1;
    }

    state.history.push({ question: nextQuestion, answer: '' });

    return {
      state,
      question: nextQuestion,
      isComplete: false,
    };
  } catch (error) {
    logger.error({ error }, '引导模式LLM调用失败，直接进入生成');
    return { state, isComplete: true };
  }
};

export const generateGDDStream = async (
  projectId: string,
  userDescription: string,
  templateId: string = 'mini',
  onToken: (token: string) => void,
  onDocumentCreated?: (doc: { id: string; title: string; filePath: string }) => void,
  signal?: AbortSignal,
): Promise<{
  success: boolean;
  document?: Document | null;
  content?: string;
  error?: string;
  aborted?: boolean;
  conflicts?: ConsistencyConflict[];
  conflictWarning?: string;
}> => {
  logger.info({ projectId, templateId }, '开始流式生成 GDD');

  let docId: string | null = null;

  try {
    const llm = getLLMProvider();
    const template = getTemplateById(templateId);

    if (!template) {
      return { success: false, error: `找不到模板: ${templateId}` };
    }

    // 构建项目级设计约束（用于跨文档一致性）
    // 排除当前正在生成的文档（docId 此时为 null，无排除）
    const constraintsContext = projectId ? buildConstraintsContext(projectId, []) : '';

    if (constraintsContext) {
      logger.info(
        { projectId, constraintsLength: constraintsContext.length },
        '已注入项目设计约束',
      );
    }

    const systemPrompt = buildGeneratePrompt(templateId, userDescription, constraintsContext);

    const messages: LLMMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userDescription },
    ];

    let fullContent = '';
    let finalTitle = '未命名游戏 游戏设计文档';
    let filePath = '';

    const wrappedOnToken = (token: string) => {
      fullContent += token;
      onToken(token);

      if (!docId && fullContent.length > 20) {
        const gameName = extractGameName(fullContent);
        finalTitle = `${gameName} 游戏设计文档`;
        const tempTitle = `正在生成：${gameName}`;
        const doc = createDocument(projectId, tempTitle, fullContent, templateId, true, true);
        if (doc) {
          docId = doc.id;
          filePath = doc.file_path || '';
          onDocumentCreated?.({ id: doc.id, title: finalTitle, filePath });
        }
      }
    };

    const streamRes = await llm.chatStream(messages, wrappedOnToken, {
      temperature: 0.7,
      max_tokens: 8000,
      signal,
    });
    const content = streamRes.content;

    const gameName = extractGameName(content);
    finalTitle = `${gameName} 游戏设计文档`;

    let savedDocId: string | null = null;

    if (!docId) {
      const doc = createDocument(projectId, finalTitle, content, templateId);
      if (!doc) {
        return { success: false, error: '创建文档失败' };
      }
      docId = doc.id;
      savedDocId = doc.id;
      filePath = doc.file_path || '';
    } else {
      updateDocument(docId, finalTitle, content, false, 'gdd_generate', true);
      savedDocId = docId;
    }

    if (!docId) return { success: false, error: '文档 ID 无效' };
    const doc = getDocumentById(docId);

    logger.info({ projectId, docId, title: finalTitle }, 'GDD 流式生成完成');

    // 生成后一致性校验（兜底）
    // 排除刚刚生成/更新的文档自身
    let conflicts: ConsistencyConflict[] = [];
    let conflictWarning = '';
    if (projectId && savedDocId && content) {
      try {
        const validateResult = await validateConsistency(projectId, content, [savedDocId]);
        if (validateResult) {
          conflicts = validateResult.conflicts;
          if (conflicts.length > 0) {
            conflictWarning = formatConflictsForUser(conflicts);
            logger.info(
              {
                projectId,
                docId: savedDocId,
                conflictCount: conflicts.length,
                criticalCount: conflicts.filter((c) => c.severity === 'critical').length,
              },
              '一致性校验发现冲突',
            );
          }
        }
      } catch (error) {
        // 校验失败不阻塞生成结果返回
        logger.warn({ error, docId: savedDocId }, '一致性校验异常，跳过');
      }
    }

    // 异步触发 KeySettings 提取（不阻塞主流程）
    // 提取完成后通过 IPC 事件 'key-settings:extracted' 推送给前端，
    // 前端收到后弹出审核抽屉。triggerKeySettingsExtraction 内部已 catch 异常。
    if (savedDocId) {
      triggerKeySettingsExtraction(savedDocId);
      logger.info({ docId: savedDocId }, '已异步触发 KeySettings 提取');
    }

    return {
      success: true,
      document: doc,
      content,
      conflicts,
      conflictWarning,
    };
  } catch (error) {
    if (docId) {
      deleteDocument(docId);
      logger.info({ projectId, docId }, 'GDD 生成失败，已清理临时文档');
    }
    if (isAbortError(error)) {
      logger.info({ projectId }, 'GDD 流式生成被用户取消');
      return {
        success: false,
        aborted: true,
        error: '用户取消生成',
      };
    }
    logger.error({ error, projectId }, 'GDD 流式生成失败');
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

export const generateGDDFromGuide = async (
  projectId: string,
  state: GuideState,
  onToken: (token: string) => void,
  onDocumentCreated?: (doc: { id: string; title: string; filePath: string }) => void,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof generateGDDStream>>> => {
  const descriptionParts: string[] = [];

  if (state.initialDescription) {
    descriptionParts.push(state.initialDescription);
  }

  for (const qa of state.history) {
    if (qa.answer) {
      descriptionParts.push(`${qa.question} ${qa.answer}`);
    }
  }

  const fullDescription = descriptionParts.join('\n');

  return generateGDDStream(
    projectId,
    fullDescription,
    state.templateId,
    onToken,
    onDocumentCreated,
    signal,
  );
};

export default {
  generateGDDStream,
  initGuideState,
  processGuideAnswer,
  generateGDDFromGuide,
};
