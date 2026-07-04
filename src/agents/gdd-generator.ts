import { getLLMProvider } from '../services/llm.js';
import { renderTemplate, getTemplateById } from '../services/template.js';
import { createDocument } from '../services/document.js';
import { logger } from '../utils/logger.js';
import fs from 'fs';
import path from 'path';

// 加载提示词
const loadPrompt = (fileName: string): string => {
  const filePath = path.resolve(process.cwd(), 'src', 'prompts', fileName);
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    logger.error({ error, fileName }, '加载提示词失败');
    return '';
  }
};

// 从文本中提取 JSON
const extractJson = (text: string): Record<string, any> | null => {
  // 尝试匹配 ```json ... ```
  const jsonMatch = text.match(/```json\n([\s\S]*?)\n```/);
  if (jsonMatch) {
    try {
      return JSON.parse(jsonMatch[1]);
    } catch {
      // 继续尝试
    }
  }

  // 尝试匹配第一个 { 到最后一个 }
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(text.substring(firstBrace, lastBrace + 1));
    } catch {
      // 继续尝试
    }
  }

  return null;
};

// 快速生成 GDD
export const generateGDDQuick = async (
  projectId: string,
  userDescription: string,
  templateId: string = 'standard'
): Promise<{
  success: boolean;
  document?: any;
  extractedData?: Record<string, any>;
  error?: string;
}> => {
  logger.info({ projectId, templateId }, '开始快速生成 GDD');

  try {
    const llm = getLLMProvider();
    const template = getTemplateById(templateId);

    if (!template) {
      return { success: false, error: `找不到模板: ${templateId}` };
    }

    // 加载提取提示词
    const extractPrompt = loadPrompt('gdd-extract-prompt.md');

    // 构建消息
    const messages = [
      { role: 'system' as const, content: extractPrompt },
      { role: 'user' as const, content: userDescription },
    ];

    // 调用大模型提取信息
    const response = await llm.chat(messages, {
      temperature: 0.3,
    });

    // 提取 JSON
    const extractedData = extractJson(response.content);

    if (!extractedData) {
      logger.warn({ response: response.content }, '无法从响应中提取 JSON');
      return {
        success: false,
        error: '无法解析游戏信息，请尝试提供更详细的描述',
      };
    }

    // 补充游戏名（如果没有）
    if (!extractedData.game_name || extractedData.game_name === '待补充') {
      extractedData.game_name = '未命名游戏';
    }

    // 渲染模板
    const content = renderTemplate(templateId, extractedData as Record<string, string>);

    if (!content) {
      return { success: false, error: '模板渲染失败' };
    }

    // 创建文档
    const title = `${extractedData.game_name} 游戏设计文档`;
    const doc = createDocument(projectId, title, content);

    if (!doc) {
      return { success: false, error: '创建文档失败' };
    }

    logger.info({ projectId, docId: doc.id, title }, 'GDD 生成完成');

    return {
      success: true,
      document: doc,
      extractedData,
    };
  } catch (error) {
    logger.error({ error, projectId }, 'GDD 生成失败');
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

// 引导模式状态
export interface GuideState {
  step: number;
  collectedData: Record<string, string>;
  questions: string[];
  fieldNames: string[];
}

// 初始化引导模式
export const initGuideState = (templateId: string = 'mini'): GuideState => {
  const template = getTemplateById(templateId);

  return {
    step: 0,
    collectedData: {},
    questions: template?.guideQuestions || [
      '游戏叫什么名字？',
      '用一句话怎么描述这款游戏？',
      '是什么类型的游戏？',
      '核心卖点是什么？',
      '核心玩法循环是怎样的？',
      '目标发布平台是什么？',
      '目标用户是谁？',
      '打算怎么赚钱？',
    ],
    fieldNames: [
      'game_name',
      'one_liner',
      'game_type',
      'selling_points',
      'core_loop',
      'target_platform',
      'target_users',
      'business_model',
    ],
  };
};

// 处理引导模式的用户回答
export const processGuideAnswer = (
  state: GuideState,
  answer: string
): {
  state: GuideState;
  question?: string;
  isComplete: boolean;
} => {
  // 保存当前回答
  const fieldName = state.fieldNames[state.step];
  if (fieldName) {
    state.collectedData[fieldName] = answer;
  }

  // 进入下一步
  state.step++;

  // 检查是否完成
  if (state.step >= state.questions.length) {
    return {
      state,
      isComplete: true,
    };
  }

  // 返回下一个问题
  return {
    state,
    question: state.questions[state.step],
    isComplete: false,
  };
};

// 生成引导模式的 GDD
export const generateGDDFromGuide = async (
  projectId: string,
  state: GuideState,
  templateId: string = 'mini'
): Promise<{
  success: boolean;
  document?: any;
  error?: string;
}> => {
  try {
    // 补充默认值
    const data: Record<string, string> = { ...state.collectedData };

    if (!data.game_name) {
      data.game_name = '未命名游戏';
    }

    // 渲染模板
    const content = renderTemplate(templateId, data);

    if (!content) {
      return { success: false, error: '模板渲染失败' };
    }

    // 创建文档
    const title = `${data.game_name} 游戏设计文档`;
    const doc = createDocument(projectId, title, content);

    if (!doc) {
      return { success: false, error: '创建文档失败' };
    }

    return {
      success: true,
      document: doc,
    };
  } catch (error) {
    logger.error({ error, projectId }, '引导模式 GDD 生成失败');
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

export default {
  generateGDDQuick,
  initGuideState,
  processGuideAnswer,
  generateGDDFromGuide,
};
