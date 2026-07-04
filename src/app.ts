import Fastify from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import path from 'path';
import { getConfig } from './config/index.js';
import { logger } from './utils/logger.js';
import { initDatabase } from './db/index.js';
import { registerRoutes } from './routes/index.js';
import { initFeishuClient, verifyWebhookRequest } from './services/feishu.js';
import { initMessageHandler } from './services/message-handler.js';

export const buildApp = async () => {
  const config = getConfig();

  // 创建 Fastify 实例
  const app = Fastify({
    logger: false,
    trustProxy: true,
  });

  // 注册 CORS
  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  // 注册 Cookie
  await app.register(cookie, {
    secret: config.admin.password,
    parseOptions: {},
  });

  // 注册静态文件（管理后台）
  await app.register(staticFiles, {
    root: path.resolve(process.cwd(), 'public'),
    prefix: '/admin/',
    decorateReply: false,
  });

  // 飞书消息回调端点（POST）
  app.post('/feishu/webhook', async (request, reply) => {
    const body = request.body as any;
    const timestamp = request.headers['x-lark-timestamp'] as string || '';
    const nonce = request.headers['x-lark-nonce'] as string || '';
    const signature = request.headers['x-lark-signature'] as string || '';

    logger.debug({ body, timestamp, nonce, signature }, '收到飞书 Webhook 请求');

    // 验证签名（如果配置了加密密钥）
    if (config.feishu.webhook_encrypt_key) {
      if (!verifyWebhookRequest(timestamp, nonce, signature)) {
        logger.warn('飞书 Webhook 签名验证失败');
        reply.status(401).send({ error: 'Unauthorized' });
        return;
      }
    }

    // 处理消息事件
    if (body.event && body.event.message) {
      const event = body.event;
      const { handleReceivedMessage } = await import('./services/feishu.js');
      await handleReceivedMessage(event);
    }

    // 处理 URL 验证请求
    if (body.schema && body.challenge) {
      reply.send({ challenge: body.challenge });
      return;
    }

    reply.send({ code: 0 });
  });

  // 飞书消息回调端点（GET - 用于 URL 验证）
  app.get('/feishu/webhook', async (request, reply) => {
    const query = request.query as any;

    // URL 验证
    if (query. schema && query.challenge) {
      reply.send({ challenge: query.challenge });
      return;
    }

    reply.send({ status: 'ok' });
  });

  // 健康检查
  app.get('/health', async () => {
    return { status: 'ok', timestamp: new Date().toISOString() };
  });

  // API 路由
  await registerRoutes(app);

  // 错误处理
  app.setErrorHandler((error, request, reply) => {
    logger.error({
      err: error,
      url: request.url,
      method: request.method,
    });

    reply.status(500).send({
      error: 'Internal Server Error',
      message: error.message,
    });
  });

  return app;
};

// 启动服务器
export const startServer = async () => {
  try {
    // 初始化数据库
    logger.info('正在初始化数据库...');
    await initDatabase();
    logger.info('数据库初始化完成');

    // 初始化飞书客户端
    const config = getConfig();
    if (config.feishu.app_id && config.feishu.app_secret) {
      logger.info('正在初始化飞书客户端...');
      initFeishuClient();
      logger.info('飞书客户端初始化完成');

      // 初始化消息处理器
      logger.info('正在初始化消息处理器...');
      initMessageHandler();
      logger.info('消息处理器初始化完成');
    } else {
      logger.warn('飞书配置不完整，跳过飞书客户端初始化');
    }

    // 构建应用
    const app = await buildApp();

    // 启动服务器
    await app.listen({
      port: config.server.port,
      host: config.server.host,
    });

    logger.info(`服务器已启动 http://${config.server.host}:${config.server.port}`);
    logger.info(`管理后台地址 http://${config.server.host}:${config.server.port}/admin/`);
    logger.info(`健康检查 http://${config.server.host}:${config.server.port}/health`);
    logger.info(`飞书 Webhook 地址 http://${config.server.host}:${config.server.port}/feishu/webhook`);

    return app;
  } catch (error) {
    logger.error({ err: error }, '服务器启动失败');
    process.exit(1);
  }
};

export default buildApp;
