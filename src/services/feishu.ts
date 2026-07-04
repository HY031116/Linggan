import lark from '@larksuiteoapi/node-sdk';
import { getConfig } from '../config/index.js';
import { logger } from '../utils/logger.js';

// 飞书客户端
let feishuClient: any = null;

// 初始化飞书客户端
export const initFeishuClient = () => {
  if (feishuClient) return feishuClient;

  const config = getConfig();

  feishuClient = new lark.Client({
    appId: config.feishu.app_id,
    appSecret: config.feishu.app_secret,
    disableTokenCache: false,
  });

  logger.info({ appId: config.feishu.app_id }, '飞书客户端已初始化');
  return feishuClient;
};

// 获取飞书客户端
export const getFeishuClient = () => {
  if (!feishuClient) {
    return initFeishuClient();
  }
  return feishuClient;
};

// 消息事件处理函数类型
export type MessageHandler = (event: any) => Promise<void>;

// 事件处理注册表
const messageHandlers: MessageHandler[] = [];

// 注册消息处理器
export const registerMessageHandler = (handler: MessageHandler) => {
  messageHandlers.push(handler);
};

// 处理接收到的消息
export const handleReceivedMessage = async (event: any) => {
  const message = event.message;

  logger.info({
    messageId: message?.message_id,
    chatType: message?.chat_type,
    content: message?.content,
  }, '收到飞书消息');

  // 调用所有注册的处理器
  for (const handler of messageHandlers) {
    try {
      await handler(event);
    } catch (error) {
      logger.error({ error, handler: handler.name }, '消息处理器执行失败');
    }
  }
};

// 发送文本消息
export const sendTextMessage = async (
  receiveId: string,
  receiveIdType: 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id',
  content: string
): Promise<any> => {
  const client = getFeishuClient();

  const message = await client.im.v1.message.create({
    data: {
      receive_id: receiveId,
      msg_type: 'text',
      content: JSON.stringify({ text: content }),
    },
    params: {
      receive_id_type: receiveIdType,
    },
  });

  logger.info({ receiveId, messageId: message?.data?.message_id }, '文本消息已发送');
  return message;
};

// 发送富文本消息
export const sendInteractiveMessage = async (
  receiveId: string,
  receiveIdType: 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id',
  cardContent: object
): Promise<any> => {
  const client = getFeishuClient();

  const message = await client.im.v1.message.create({
    data: {
      receive_id: receiveId,
      msg_type: 'interactive',
      content: JSON.stringify(cardContent),
    },
    params: {
      receive_id_type: receiveIdType,
    },
  });

  logger.info({ receiveId, messageId: message?.data?.message_id }, '卡片消息已发送');
  return message;
};

// 获取用户信息
export const getUserInfo = async (userId: string, userIdType: 'open_id' | 'user_id' | 'union_id' = 'open_id'): Promise<any> => {
  const client = getFeishuClient();

  try {
    const user = await client.contact.v3.user.get({
      params: { user_id_type: userIdType },
      path: { user_id: userId },
    });

    return user;
  } catch (error) {
    logger.error({ error, userId }, '获取用户信息失败');
    return null;
  }
};

// 验证 Webhook 请求
export const verifyWebhookRequest = (
  timestamp: string,
  nonce: string,
  signature: string
): boolean => {
  const config = getConfig();

  if (!config.feishu.webhook_encrypt_key) {
    return true;
  }

  const crypto = require('crypto');
  const text = timestamp + nonce;
  const expectedSignature = crypto
    .createHmac('sha256', config.feishu.webhook_encrypt_key)
    .update(text)
    .digest('hex');

  return signature === expectedSignature;
};

// 创建消息卡片（帮助格式）
export const createHelpCard = (): object => ({
  config: { wide_screen_mode: true },
  elements: [
    {
      tag: 'markdown',
      content: '**🎮 灵感 Linggan 使用指南**\n\n**常用指令：**\n- `/help` - 查看帮助\n- `/project list` - 查看项目列表\n- `/project create [名称]` - 创建新项目\n- `/project switch [名称]` - 切换项目\n- `/sync` - 同步飞书文档到本地\n- `/feedback [内容]` - 提交反馈\n- `/clear` - 清空当前会话\n\n**生成 GDD：**\n直接发送「生成 GDD」或「生成 GDD + 你的游戏想法」即可',
    },
  ],
});

// 创建欢迎消息卡片
export const createWelcomeCard = (userName: string): object => ({
  config: { wide_screen_mode: true },
  elements: [
    {
      tag: 'markdown',
      content: `👋 **你好，${userName}！**\n\n欢迎使用 灵感 Linggan - 游戏设计文档智能助手！\n\n我可以帮你：\n- 📝 **生成标准 GDD** - 快速生成游戏设计文档\n- 💬 **智能问答** - 基于文档内容回答问题\n- 📂 **文档管理** - 多项目管理与同步\n\n发送 **/help** 查看所有指令`,
    },
  ],
});

// 创建错误消息卡片
export const createErrorCard = (errorMessage: string): object => ({
  config: { wide_screen_mode: true },
  elements: [
    {
      tag: 'markdown',
      content: `❌ **出错了**\n\n${errorMessage}\n\n如果问题持续存在，请联系管理员或发送 /feedback 反馈`,
    },
  ],
});

// 创建成功消息卡片
export const createSuccessCard = (title: string, message: string): object => ({
  config: { wide_screen_mode: true },
  elements: [
    {
      tag: 'markdown',
      content: `✅ **${title}**\n\n${message}`,
    },
  ],
});

export default {
  initFeishuClient,
  getFeishuClient,
  registerMessageHandler,
  handleReceivedMessage,
  sendTextMessage,
  sendInteractiveMessage,
  getUserInfo,
  verifyWebhookRequest,
  createHelpCard,
  createWelcomeCard,
  createErrorCard,
  createSuccessCard,
};
