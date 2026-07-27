import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface TemplateField {
  name: string;
  label: string;
  description: string;
  type: 'text' | 'textarea' | 'select' | 'multiselect';
  options?: string[];
  required: boolean;
  placeholder?: string;
}

export interface GDDTemplate {
  id: string;
  name: string;
  description: string;
  icon: string;
  fileName: string;
  fields: TemplateField[];
  guideQuestions: string[];
  sections: string[];
}

// 模板定义
export const templates: GDDTemplate[] = [
  {
    id: 'mini',
    name: '迷你 GDD',
    description: '适合立项初期、小游戏、快速验证想法的轻量模板',
    icon: '📝',
    fileName: 'mini-gdd.md',
    sections: ['游戏概述', '核心玩法', '目标用户', '商业化设计', '里程碑计划'],
    fields: [
      {
        name: 'game_name',
        label: '游戏名称',
        description: '游戏的正式名称或代号',
        type: 'text',
        required: true,
        placeholder: '例如：星陨战记',
      },
      {
        name: 'one_liner',
        label: '一句话描述',
        description: '用一句话概括游戏的核心体验',
        type: 'text',
        required: true,
        placeholder: '例如：一款太空主题的卡牌 Roguelike 手游',
      },
      {
        name: 'game_type',
        label: '游戏类型',
        description: '主要游戏类型',
        type: 'select',
        options: [
          'RPG',
          '卡牌',
          'SLG',
          '休闲',
          'Roguelike',
          '射击',
          '动作',
          '解谜',
          '模拟经营',
          '其他',
        ],
        required: true,
      },
      {
        name: 'selling_points',
        label: '核心卖点',
        description: '3-5 个核心卖点，用换行分隔',
        type: 'textarea',
        required: true,
        placeholder: '卖点1\n卖点2\n卖点3',
      },
      {
        name: 'core_loop',
        label: '核心循环',
        description: '游戏的核心玩法循环',
        type: 'textarea',
        required: true,
        placeholder: '玩家进入关卡 → 战斗 → 获得奖励 → 成长 → 进入下一关',
      },
      {
        name: 'target_platform',
        label: '目标平台',
        description: '主要发布平台',
        type: 'multiselect',
        options: ['iOS', 'Android', 'Steam', '小程序', '网页', '主机', '其他'],
        required: true,
      },
      {
        name: 'target_users',
        label: '目标用户',
        description: '目标用户画像和规模预估',
        type: 'textarea',
        required: false,
        placeholder: '18-35岁男性，喜欢卡牌和策略游戏',
      },
      {
        name: 'business_model',
        label: '商业模式',
        description: '主要的盈利方式',
        type: 'select',
        options: ['内购', '买断制', '广告变现', '订阅制', '混合模式', '未定'],
        required: true,
      },
      {
        name: 'milestones',
        label: '里程碑计划',
        description: '主要开发阶段和时间节点',
        type: 'textarea',
        required: false,
        placeholder: '原型：1个月\nDemo：3个月\n上线：6个月',
      },
    ],
    guideQuestions: [
      '游戏叫什么名字？',
      '用一句话怎么描述这款游戏？',
      '是什么类型的游戏？',
      '核心卖点是什么？（3-5个）',
      '核心玩法循环是怎样的？',
      '目标发布平台是什么？',
      '目标用户是谁？',
      '打算怎么赚钱？',
    ],
  },
  {
    id: 'standard',
    name: '标准 GDD',
    description: '完整的游戏设计文档模板，适合正式项目',
    icon: '📖',
    fileName: 'standard-gdd.md',
    sections: [
      '项目概述',
      '核心玩法',
      '系统设计',
      '关卡与内容设计',
      '美术风格',
      '音频设计',
      '商业化设计',
      '运营规划',
      '技术方案',
    ],
    fields: [
      {
        name: 'game_name',
        label: '游戏名称',
        description: '游戏的正式名称',
        type: 'text',
        required: true,
        placeholder: '例如：星陨战记',
      },
      {
        name: 'code_name',
        label: '项目代号',
        description: '内部开发用的代号',
        type: 'text',
        required: false,
        placeholder: '例如：Project Starfall',
      },
      {
        name: 'one_liner',
        label: '一句话描述',
        description: '用一句话概括游戏的核心体验',
        type: 'text',
        required: true,
        placeholder: '例如：一款太空主题的卡牌 Roguelike 手游',
      },
      {
        name: 'selling_point_1',
        label: '核心卖点 1',
        description: '第一个核心卖点',
        type: 'text',
        required: true,
      },
      {
        name: 'selling_point_2',
        label: '核心卖点 2',
        description: '第二个核心卖点',
        type: 'text',
        required: true,
      },
      {
        name: 'selling_point_3',
        label: '核心卖点 3',
        description: '第三个核心卖点',
        type: 'text',
        required: false,
      },
      {
        name: 'game_type',
        label: '游戏类型',
        description: '主要游戏类型',
        type: 'select',
        options: [
          'RPG',
          '卡牌',
          'SLG',
          '休闲',
          'Roguelike',
          '射击',
          '动作',
          '解谜',
          '模拟经营',
          '其他',
        ],
        required: true,
      },
      {
        name: 'target_platform',
        label: '目标平台',
        description: '主要发布平台',
        type: 'multiselect',
        options: ['iOS', 'Android', 'Steam', '小程序', '网页', '主机', '其他'],
        required: true,
      },
      {
        name: 'target_users',
        label: '目标用户',
        description: '详细的用户画像',
        type: 'textarea',
        required: true,
        placeholder: '年龄、性别、兴趣爱好、消费习惯等',
      },
      {
        name: 'competitors',
        label: '参考竞品',
        description: '主要的参考和竞品游戏',
        type: 'textarea',
        required: false,
        placeholder: '游戏1 - 参考点\n游戏2 - 参考点',
      },
      {
        name: 'core_loop',
        label: '核心循环',
        description: '游戏的核心玩法循环',
        type: 'textarea',
        required: true,
      },
      {
        name: 'game_flow',
        label: '游戏流程',
        description: '玩家从进入游戏到核心玩法的完整流程',
        type: 'textarea',
        required: true,
      },
      {
        name: 'key_mechanics',
        label: '关键机制',
        description: '游戏的核心机制详解',
        type: 'textarea',
        required: true,
      },
      {
        name: 'character_system',
        label: '角色系统',
        description: '角色相关的系统设计',
        type: 'textarea',
        required: false,
      },
      {
        name: 'progression_system',
        label: '成长系统',
        description: '玩家成长相关的设计',
        type: 'textarea',
        required: false,
      },
      {
        name: 'combat_system',
        label: '战斗系统',
        description: '战斗相关的设计',
        type: 'textarea',
        required: false,
      },
      {
        name: 'economy_system',
        label: '经济系统',
        description: '游戏内经济循环设计',
        type: 'textarea',
        required: false,
      },
      {
        name: 'social_system',
        label: '社交系统',
        description: '社交相关功能设计',
        type: 'textarea',
        required: false,
      },
      {
        name: 'art_style',
        label: '美术风格',
        description: '整体美术风格描述',
        type: 'textarea',
        required: false,
      },
      {
        name: 'business_model',
        label: '商业模式',
        description: '主要的盈利方式',
        type: 'select',
        options: ['内购', '买断制', '广告变现', '订阅制', '混合模式', '未定'],
        required: true,
      },
      {
        name: 'payment_points',
        label: '付费点设计',
        description: '主要付费点设计',
        type: 'textarea',
        required: false,
      },
      {
        name: 'engine_choice',
        label: '引擎选择',
        description: '使用的游戏引擎',
        type: 'select',
        options: ['Unity', 'Unreal', 'Cocos', 'Godot', '自研', '其他'],
        required: false,
      },
    ],
    guideQuestions: [
      '游戏叫什么名字？',
      '项目代号是什么？',
      '用一句话怎么描述这款游戏？',
      '第一个核心卖点是什么？',
      '第二个核心卖点是什么？',
      '第三个核心卖点是什么？',
      '是什么类型的游戏？',
      '目标发布平台是什么？',
      '目标用户是谁？',
      '有哪些参考竞品？',
      '核心玩法循环是怎样的？',
      '游戏流程是怎样的？',
      '有关键的游戏机制吗？',
      '角色系统怎么设计？',
      '成长系统怎么设计？',
      '战斗系统怎么设计？',
      '经济系统怎么设计？',
      '美术风格是什么样的？',
      '打算怎么赚钱？',
    ],
  },
];

// 获取所有模板
export const getAllTemplates = (): GDDTemplate[] => {
  return templates;
};

// 根据 ID 获取模板
export const getTemplateById = (id: string): GDDTemplate | undefined => {
  return templates.find((t) => t.id === id);
};

// 读取模板文件内容
export const getTemplateContent = (templateId: string): string | null => {
  const template = getTemplateById(templateId);
  if (!template) return null;

  let filePath = path.resolve(process.cwd(), 'src', 'templates', template.fileName);
  if (!fs.existsSync(filePath)) {
    filePath = path.resolve(__dirname, '..', 'templates', template.fileName);
  }

  try {
    if (!fs.existsSync(filePath)) {
      logger.error({ filePath, templateId }, '模板文件不存在');
      return null;
    }

    const content = fs.readFileSync(filePath, 'utf-8');
    return content;
  } catch (error) {
    logger.error({ error, templateId, filePath }, '读取模板文件失败');
    return null;
  }
};

// 渲染模板
export const renderTemplate = (templateId: string, data: Record<string, string>): string | null => {
  let content = getTemplateContent(templateId);
  if (!content) return null;

  // 添加创建日期
  const renderData = {
    ...data,
    created_date: new Date().toISOString().split('T')[0],
  };

  // 替换所有 {{变量名}} 占位符
  for (const [key, value] of Object.entries(renderData)) {
    const placeholder = `{{${key}}}`;
    const safeValue = value || '（待补充）';
    content = content.replace(
      new RegExp(placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'),
      safeValue,
    );
  }

  return content;
};

// 提取模板中所有变量名
export const extractTemplateVariables = (templateId: string): string[] => {
  const content = getTemplateContent(templateId);
  if (!content) return [];

  const variableRegex = /{{(\w+)}}/g;
  const variables: string[] = [];
  let match;

  while ((match = variableRegex.exec(content)) !== null) {
    if (!variables.includes(match[1])) {
      variables.push(match[1]);
    }
  }

  return variables;
};

// 检查必填字段是否都有值
export const validateRequiredFields = (
  templateId: string,
  data: Record<string, string>,
): { valid: boolean; missingFields: string[] } => {
  const template = getTemplateById(templateId);
  if (!template) return { valid: false, missingFields: ['template not found'] };

  const missingFields: string[] = [];

  for (const field of template.fields) {
    if (field.required && (!data[field.name] || data[field.name].trim() === '')) {
      missingFields.push(field.label);
    }
  }

  return {
    valid: missingFields.length === 0,
    missingFields,
  };
};

export default {
  getAllTemplates,
  getTemplateById,
  getTemplateContent,
  renderTemplate,
  extractTemplateVariables,
  validateRequiredFields,
};
