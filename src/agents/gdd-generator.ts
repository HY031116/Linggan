import { getLLMProvider, LLMMessage } from '../services/llm.js';
import { getTemplateById, getTemplateContent } from '../services/template.js';
import { createDocument } from '../services/document.js';
import { logger } from '../utils/logger.js';
import fs from 'fs';
import path from 'path';

const loadPrompt = (fileName: string): string => {
  const filePath = path.resolve(process.cwd(), 'src', 'prompts', fileName);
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

const buildGeneratePrompt = (templateId: string, userDescription: string): string => {
  const template = getTemplateById(templateId);
  const systemPromptTemplate = loadPrompt('gdd-generate-prompt.md');
  const outline = buildTemplateOutline(templateId);

  let systemPrompt = systemPromptTemplate
    .replace('{{template_outline}}', outline)
    .replace('{{user_description}}', userDescription);

  if (template) {
    systemPrompt += `\n\n文档类型说明：${template.description}`;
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

export interface GuideState {
  step: number;
  collectedData: Record<string, string>;
  questions: string[];
  answers: string[];
  templateId: string;
}

export const initGuideState = (templateId: string = 'mini'): GuideState => {
  const template = getTemplateById(templateId);

  return {
    step: 0,
    collectedData: {
      initial_description: '',
    },
    questions: template?.guideQuestions || [
      '游戏叫什么名字？',
      '用一句话怎么描述这款游戏？',
      '是什么类型的游戏？',
      '核心卖点是什么？',
      '核心玩法循环是怎样的？',
      '目标发布平台是什么？',
    ],
    answers: [],
    templateId,
  };
};

export const processGuideAnswer = (
  state: GuideState,
  answer: string
): {
  state: GuideState;
  question?: string;
  isComplete: boolean;
} => {
  if (state.step === 0) {
    state.collectedData.initial_description = answer;
  } else {
    state.answers.push(answer);
    const key = `answer_${state.step}`;
    state.collectedData[key] = answer;
  }

  state.step++;

  const totalQuestions = state.questions.length;
  if (state.step > totalQuestions) {
    return {
      state,
      isComplete: true,
    };
  }

  return {
    state,
    question: state.questions[state.step - 1],
    isComplete: false,
  };
};

export const generateGDDQuick = async (
  projectId: string,
  userDescription: string,
  templateId: string = 'mini'
): Promise<{
  success: boolean;
  document?: any;
  content?: string;
  error?: string;
}> => {
  logger.info({ projectId, templateId }, '开始生成 GDD');

  try {
    const llm = getLLMProvider();
    const template = getTemplateById(templateId);

    if (!template) {
      return { success: false, error: `找不到模板: ${templateId}` };
    }

    const systemPrompt = buildGeneratePrompt(templateId, userDescription);

    const messages: LLMMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userDescription },
    ];

    const response = await llm.chat(messages, { temperature: 0.7, max_tokens: 8000 });
    const content = response.content;

    if (!content) {
      return { success: false, error: '生成内容为空' };
    }

    const gameName = extractGameName(content);
    const docTitle = `${gameName} 游戏设计文档`;
    const doc = createDocument(projectId, docTitle, content);

    if (!doc) {
      return { success: false, error: '创建文档失败' };
    }

    logger.info({ projectId, docId: doc.id, title: docTitle }, 'GDD 生成完成');

    return {
      success: true,
      document: doc,
      content,
    };
  } catch (error) {
    logger.error({ error, projectId }, 'GDD 生成失败');
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

export const generateGDDFromGuide = async (
  projectId: string,
  state: GuideState,
  templateId: string = 'mini'
): Promise<{
  success: boolean;
  document?: any;
  content?: string;
  error?: string;
}> => {
  const descriptionParts = [
    state.collectedData.initial_description || '',
  ];

  for (let i = 0; i < state.answers.length; i++) {
    if (state.questions[i] && state.answers[i]) {
      descriptionParts.push(`${state.questions[i]} ${state.answers[i]}`);
    }
  }

  const fullDescription = descriptionParts.join('\n');

  return generateGDDQuick(projectId, fullDescription, templateId);
};

export default {
  generateGDDQuick,
  initGuideState,
  processGuideAnswer,
  generateGDDFromGuide,
};
