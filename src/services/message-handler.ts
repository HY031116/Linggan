import {
  registerMessageHandler,
  sendInteractiveMessage,
  sendTextMessage,
  createWelcomeCard,
  createHelpCard,
  createErrorCard,
} from './feishu.js';
import {
  getOrCreateConversation,
  addMessage,
  clearConversation,
  getChatProjectBinding,
  bindChatToProject,
  unbindChatProject,
  setConversationProject,
  initChatBindingsTable,
  updateConversationState,
} from './conversation.js';
import {
  getAllProjects,
  getProjectByName,
  createProject as createProjectService,
  deleteProject as deleteProjectService,
} from './project.js';
import { query } from '../db/index.js';
import { logger } from '../utils/logger.js';
import { registerBuiltinTools } from '../agents/builtin-tools.js';
import { runAgent } from '../agents/agent.js';
import fs from 'fs';
import path from 'path';
import { generateGDDQuick, initGuideState, processGuideAnswer, generateGDDFromGuide } from '../agents/gdd-generator.js';

// 处理过的消息 ID 集合（去重）
const processedMessageIds = new Set<string>();

// 白名单检查
const checkWhitelist = (userId: string): boolean => {
  const result = query('SELECT 1 FROM whitelist WHERE user_id = ?', [userId]);
  return result.length > 0;
};

// 解析消息内容
const parseMessageContent = (content: string): string => {
  try {
    const parsed = JSON.parse(content);
    return parsed.text || content;
  } catch {
    return content;
  }
};

// 提取纯文本（去除 @提及）
const extractPlainText = (content: string): string => {
  let text = parseMessageContent(content);
  text = text.replace(/@_user_\d+/g, '').trim();
  return text;
};

// 加载系统提示词
const loadSystemPrompt = (): string => {
  const filePath = path.resolve(process.cwd(), 'src', 'prompts', 'system-prompt.md');
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return '你是一个游戏设计文档助手。';
  }
};

// 处理指令
const handleCommand = async (
  command: string,
  args: string[],
  userId: string,
  chatId: string | null,
  receiveId: string,
  receiveIdType: 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id'
): Promise<void> => {
  const conversation = getOrCreateConversation(userId, chatId);

  switch (command.toLowerCase()) {
    case 'help':
    case '帮助':
      await sendInteractiveMessage(
        receiveId,
        receiveIdType,
        createHelpCard()
      );
      break;

    case 'project':
    case '项目':
      await handleProjectCommand(args, userId, chatId, receiveId, receiveIdType);
      break;

    case 'sync':
    case '同步':
      await sendTextMessage(
        receiveId,
        receiveIdType,
        '⏳ 文档同步功能正在开发中，敬请期待！'
      );
      break;

    case 'feedback':
    case '反馈':
      await handleFeedback(args, userId, receiveId, receiveIdType);
      break;

    case 'clear':
    case '清空':
      clearConversation(conversation.id);
      await sendTextMessage(
        receiveId,
        receiveIdType,
        '✅ 会话已清空'
      );
      break;

    case 'gdd':
    case '生成':
      await handleGDDCommand(args, userId, chatId, receiveId, receiveIdType);
      break;

    default:
      await sendTextMessage(
        receiveId,
        receiveIdType,
        `未知指令：/${command}\n发送 /help 查看所有可用指令`
      );
  }
};

// 处理 /project 指令
const handleProjectCommand = async (
  args: string[],
  userId: string,
  chatId: string | null,
  receiveId: string,
  receiveIdType: 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id'
): Promise<void> => {
  const subCommand = args[0] || 'list';
  const conversation = getOrCreateConversation(userId, chatId);

  switch (subCommand.toLowerCase()) {
    case 'list':
    case '列表': {
      const projects = getAllProjects();
      if (projects.length === 0) {
        await sendTextMessage(receiveId, receiveIdType, '暂无项目，使用 /project create [名称] 创建第一个项目');
        return;
      }
      let text = '📋 **项目列表**\n\n';
      projects.forEach((p, i) => {
        const current = conversation.project_id === p.id ? ' ⭐ (当前)' : '';
        text += `${i + 1}. **${p.name}**${current}\n`;
        if (p.description) {
          text += `   ${p.description}\n`;
        }
      });
      text += '\n使用 `/project switch [名称]` 切换项目';
      await sendTextMessage(receiveId, receiveIdType, text);
      break;
    }

    case 'create':
    case '创建': {
      const projectName = args.slice(1).join(' ');
      if (!projectName) {
        await sendTextMessage(receiveId, receiveIdType, '请指定项目名称：/project create [名称]');
        return;
      }
      const existing = getProjectByName(projectName);
      if (existing) {
        await sendTextMessage(receiveId, receiveIdType, `项目「${projectName}」已存在`);
        return;
      }
      const project = createProjectService(projectName);
      if (project) {
        setConversationProject(conversation.id, project.id);
        await sendTextMessage(
          receiveId,
          receiveIdType,
          `✅ 项目「${projectName}」已创建并设为当前项目\n\n可以开始生成 GDD 了，直接告诉我你的游戏想法吧！\n发送 /gdd 生成 GDD，或直接描述你的游戏`
        );
      } else {
        await sendInteractiveMessage(
          receiveId,
          receiveIdType,
          createErrorCard('创建项目失败')
        );
      }
      break;
    }

    case 'switch':
    case '切换': {
      const projectName = args.slice(1).join(' ');
      if (!projectName) {
        await sendTextMessage(receiveId, receiveIdType, '请指定项目名称：/project switch [名称]');
        return;
      }
      const project = getProjectByName(projectName);
      if (!project) {
        await sendTextMessage(receiveId, receiveIdType, `找不到项目「${projectName}」`);
        return;
      }
      setConversationProject(conversation.id, project.id);
      await sendTextMessage(
        receiveId,
        receiveIdType,
        `✅ 已切换到项目「${projectName}」`
      );
      break;
    }

    case 'delete':
    case '删除': {
      const projectName = args.slice(1).join(' ');
      if (!projectName) {
        await sendTextMessage(receiveId, receiveIdType, '请指定项目名称：/project delete [名称]');
        return;
      }
      const project = getProjectByName(projectName);
      if (!project) {
        await sendTextMessage(receiveId, receiveIdType, `找不到项目「${projectName}」`);
        return;
      }
      deleteProjectService(project.id);
      if (conversation.project_id === project.id) {
        setConversationProject(conversation.id, null);
      }
      await sendTextMessage(
        receiveId,
        receiveIdType,
        `🗑️ 项目「${projectName}」已删除`
      );
      break;
    }

    case 'bind':
    case '绑定': {
      if (!chatId) {
        await sendTextMessage(receiveId, receiveIdType, '请在群聊中使用此命令');
        return;
      }
      const projectName = args.slice(1).join(' ');
      if (!projectName) {
        await sendTextMessage(receiveId, receiveIdType, '请指定项目名称：/project bind [名称]');
        return;
      }
      const project = getProjectByName(projectName);
      if (!project) {
        await sendTextMessage(receiveId, receiveIdType, `找不到项目「${projectName}」`);
        return;
      }
      bindChatToProject(chatId, project.id);
      await sendTextMessage(
        receiveId,
        receiveIdType,
        `✅ 本群已绑定项目「${projectName}」，群内对话将默认使用此项目`
      );
      break;
    }

    case 'unbind':
    case '解绑': {
      if (!chatId) {
        await sendTextMessage(receiveId, receiveIdType, '请在群聊中使用此命令');
        return;
      }
      unbindChatProject(chatId);
      await sendTextMessage(receiveId, receiveIdType, '✅ 本群已解绑项目');
      break;
    }

    default:
      await sendTextMessage(
        receiveId,
        receiveIdType,
        `未知的项目子命令：${subCommand}\n\n可用子命令：\n- list - 查看项目列表\n- create [名称] - 创建项目\n- switch [名称] - 切换项目\n- delete [名称] - 删除项目\n- bind [名称] - 绑定当前群（群聊中使用）\n- unbind - 解绑当前群（群聊中使用）`
      );
  }
};

// 处理反馈
const handleFeedback = async (
  args: string[],
  userId: string,
  receiveId: string,
  receiveIdType: 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id'
): Promise<void> => {
  const content = args.join(' ');
  if (!content) {
    await sendTextMessage(receiveId, receiveIdType, '请输入反馈内容：/feedback [你的反馈]');
    return;
  }

  const id = 'fb_' + Math.random().toString(36).substring(2, 15);
  try {
    const { run: dbRun } = require('../db/index.js');
    dbRun('INSERT INTO feedback (id, user_id, content) VALUES (?, ?)', [id, userId, content]);
    await sendTextMessage(
      receiveId,
      receiveIdType,
      '✅ 反馈已提交，感谢你的建议！'
    );
  } catch (error) {
    await sendInteractiveMessage(
      receiveId,
      receiveIdType,
      createErrorCard('提交反馈失败')
    );
  }
};

// 处理 /gdd 指令
const handleGDDCommand = async (
  args: string[],
  userId: string,
  chatId: string | null,
  receiveId: string,
  receiveIdType: 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id'
): Promise<void> => {
  const conversation = getOrCreateConversation(userId, chatId);

  // 检查项目
  let projectId = conversation.project_id;
  if (!projectId && chatId) {
    projectId = getChatProjectBinding(chatId);
    if (projectId) {
      setConversationProject(conversation.id, projectId);
    }
  }

  if (!projectId) {
    await sendTextMessage(receiveId, receiveIdType, '请先创建或选择一个项目：\n`/project create [名称]`');
    return;
  }

  const mode = args[0] || 'quick';
  const description = args.slice(1).join(' ');

  if (mode === 'guide' || mode === '引导') {
    const guideState = initGuideState('mini');
    const firstResult = await processGuideAnswer(guideState, '');
    updateConversationState(conversation.id, 'gdd_guide', firstResult.state);
    await sendTextMessage(
      receiveId,
      receiveIdType,
      `🎮 好的，我们一步步来设计你的游戏！\n\n${firstResult.question || '请简单描述一下你想要做什么样的游戏？'}`
    );
    return;
  }

  // 快速模式
  if (!description) {
    await sendTextMessage(
      receiveId,
      receiveIdType,
      '请描述你的游戏，例如：\n/gdd 我想做一款太空主题的卡牌 Roguelike 手游，核心玩法是收集卡牌组建卡组，探索星系'
    );
    return;
  }

  await sendTextMessage(receiveId, receiveIdType, '🤖 正在生成 GDD，请稍候...');

  const result = await generateGDDQuick(projectId, description, 'mini');

  if (result.success && result.document) {
    await sendTextMessage(
      receiveId,
      receiveIdType,
      `✅ GDD 已生成！\n\n**文档标题：** ${result.document.title}\n\n你可以继续告诉我更多细节，我来帮你补充和完善。\n\n也可以用 /project list 查看项目列表`
    );
  } else {
    await sendInteractiveMessage(
      receiveId,
      receiveIdType,
      createErrorCard(`生成失败：${result.error || '未知错误'}`)
    );
  }
};

// 处理引导模式
const handleGuideMode = async (
  text: string,
  userId: string,
  chatId: string | null,
  receiveId: string,
  receiveIdType: 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id',
  stateData: any
): Promise<void> => {
  const conversation = getOrCreateConversation(userId, chatId);
  let projectId = conversation.project_id;

  if (!projectId && chatId) {
    projectId = getChatProjectBinding(chatId);
  }

  if (!projectId) {
    await sendTextMessage(receiveId, receiveIdType, '请先创建项目');
    return;
  }

  const guideState = stateData;
  const result = await processGuideAnswer(guideState, text);

  if (result.isComplete) {
    // 完成引导，生成 GDD
    await sendTextMessage(receiveId, receiveIdType, '🤖 好的，信息收集完成，正在生成 GDD...');

    const genResult = await generateGDDFromGuide(projectId, result.state, () => {});

    if (genResult.success && genResult.document) {
      updateConversationState(conversation.id, 'idle');
      await sendTextMessage(
        receiveId,
        receiveIdType,
        `✅ GDD 已生成！\n\n**文档标题：** ${genResult.document.title}\n\n你可以继续告诉我更多细节，我来帮你补充和完善。`
      );
    } else {
      await sendInteractiveMessage(
        receiveId,
        receiveIdType,
        createErrorCard(`生成失败：${genResult.error || '未知错误'}`)
      );
    }
  } else {
    // 继续提问
    updateConversationState(conversation.id, 'gdd_guide', result.state);
    await sendTextMessage(receiveId, receiveIdType, result.question || '好的，请继续。');
  }
};

// 处理普通消息（非指令）
const handleNormalMessage = async (
  text: string,
  userId: string,
  chatId: string | null,
  receiveId: string,
  receiveIdType: 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id'
): Promise<void> => {
  const conversation = getOrCreateConversation(userId, chatId);

  // 检查是否在引导模式
  if (conversation.state === 'gdd_guide') {
    let stateData: any = null;
    try {
      stateData = conversation.state_data ? JSON.parse(conversation.state_data as any) : null;
    } catch {}

    if (stateData) {
      await handleGuideMode(text, userId, chatId, receiveId, receiveIdType, stateData);
      return;
    }
  }

  // 检查是否有当前项目
  let currentProjectId = conversation.project_id;

  if (!currentProjectId && chatId) {
    currentProjectId = getChatProjectBinding(chatId);
    if (currentProjectId) {
      setConversationProject(conversation.id, currentProjectId);
    }
  }

  // 没有项目的情况
  if (!currentProjectId) {
    const projects = getAllProjects();
    if (projects.length === 0) {
      await sendTextMessage(
        receiveId,
        receiveIdType,
        '👋 你好！欢迎使用 灵感 Linggan。\n\n在开始之前，请先创建一个项目：\n`/project create [项目名称]`\n\n例如：`/project create 我的卡牌游戏`'
      );
      return;
    } else {
      await sendTextMessage(
        receiveId,
        receiveIdType,
        `请先选择一个项目：\n\n${projects.map((p, i) => `${i + 1}. ${p.name}`).join('\n')}\n\n使用 \`/project switch [名称]\` 切换项目，或告诉我你想做什么，比如：\n- \`/gdd\` 生成 GDD\n- 直接问我关于游戏设计的问题`
      );
      return;
    }
  }

  // 保存用户消息
  addMessage(conversation.id, 'user', text);

  // 检查是否是生成 GDD 的意图
  const lowerText = text.toLowerCase();
  const isGDDRequest =
    lowerText.includes('生成') ||
    lowerText.includes('创建') ||
    lowerText.includes('做一个') ||
    lowerText.includes('做一款') ||
    lowerText.includes('设计文档') ||
    lowerText.includes('gdd');

  if (isGDDRequest) {
    await sendTextMessage(receiveId, receiveIdType, '🤖 好的，我来帮你生成 GDD！请稍候...');

    const result = await generateGDDQuick(currentProjectId, text, 'mini');

    if (result.success && result.document) {
      addMessage(conversation.id, 'assistant', `GDD 已生成：${result.document.title}`);
      await sendTextMessage(
        receiveId,
        receiveIdType,
        `✅ GDD 已生成！\n\n**文档标题：** ${result.document.title}\n\n你可以继续告诉我更多细节，我来帮你补充和完善。\n\n也可以问我关于这个游戏设计的任何问题～`
      );
    } else {
      await sendInteractiveMessage(
        receiveId,
        receiveIdType,
        createErrorCard(`生成失败：${result.error || '未知错误'}`)
      );
    }
    return;
  }

  // 普通对话：用 Agent 回答
  try {
    const systemPrompt = loadSystemPrompt();

    const result = await runAgent(text, {
      projectId: currentProjectId,
      userId,
      conversationId: conversation.id,
    }, {
      systemPrompt,
      maxIterations: 3,
    });

    addMessage(conversation.id, 'assistant', result.content);
    await sendTextMessage(receiveId, receiveIdType, result.content);
  } catch (error) {
    logger.error({ error }, 'Agent 执行失败');
    await sendInteractiveMessage(
      receiveId,
      receiveIdType,
      createErrorCard('处理消息时出错，请稍后重试')
    );
  }
};

// 检查是否为首次对话
const isFirstConversation = (userId: string): boolean => {
  const result = query('SELECT 1 FROM conversations WHERE user_id = ?', [userId]);
  return result.length === 0;
};

// 主消息处理器
export const initMessageHandler = () => {
  // 初始化 chat_bindings 表
  try {
    initChatBindingsTable();
  } catch (e) {
    logger.warn({ error: e }, '初始化 chat_bindings 表失败');
  }

  // 注册内置工具
  try {
    registerBuiltinTools();
  } catch (e) {
    logger.warn({ error: e }, '注册内置工具失败');
  }

  registerMessageHandler(async (event: any) => {
    try {
      const message = event.message;
      const sender = event.sender;

      if (!message || !sender) {
        logger.warn('消息事件缺少必要字段');
        return;
      }

      const messageId = message.message_id;
      const userId = sender.sender_id?.open_id || sender.sender_id?.user_id || '';
      const chatType = message.chat_type;
      const chatId = message.chat_id || null;
      const rawContent = message.content || '';

      // 消息去重
      if (processedMessageIds.has(messageId)) {
        logger.debug({ messageId }, '重复消息，跳过');
        return;
      }
      processedMessageIds.add(messageId);

      // 只处理 10 分钟内的消息
      if (processedMessageIds.size > 1000) {
        processedMessageIds.clear();
      }

      // 白名单检查
      if (!checkWhitelist(userId)) {
        logger.info({ userId }, '用户不在白名单内，拒绝处理');
        if (chatType === 'p2p') {
          await sendTextMessage(userId, 'open_id', '抱歉，你没有使用权限。请联系管理员添加白名单。');
        }
        return;
      }

      // 提取纯文本
      const text = extractPlainText(rawContent);

      // 空消息忽略
      if (!text.trim()) {
        return;
      }

      // 判断回复对象
      let receiveId: string;
      let receiveIdType: 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id';

      if (chatType === 'p2p') {
        receiveId = userId;
        receiveIdType = 'open_id';
      } else {
        receiveId = chatId!;
        receiveIdType = 'chat_id';
      }

      // 首次对话欢迎
      if (isFirstConversation(userId) && chatType === 'p2p') {
        const userName = sender.sender_id?.open_id || '朋友';
        await sendInteractiveMessage(
          receiveId,
          receiveIdType,
          createWelcomeCard(userName)
        );
      }

      // 判断是否为指令
      if (text.startsWith('/')) {
        const parts = text.substring(1).split(/\s+/);
        const command = parts[0];
        const args = parts.slice(1);
        await handleCommand(command, args, userId, chatId, receiveId, receiveIdType);
        return;
      }

      // 普通消息处理
      await handleNormalMessage(text, userId, chatId, receiveId, receiveIdType);

    } catch (error) {
      logger.error({ error }, '处理消息时出错');
    }
  });

  logger.info('消息处理器已初始化');
};

export default initMessageHandler;
