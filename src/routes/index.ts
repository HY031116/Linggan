import { FastifyInstance } from 'fastify';
import { getConfig } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { query, queryOne, run } from '../db/index.js';
import { deleteDocument, getDocumentById, getProjectDocuments, readDocumentContent } from '../services/document.js';
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';

interface WhitelistUser {
  user_id: string;
  name: string;
  added_at: string;
}

interface Feedback {
  id: string;
  user_id: string;
  content: string;
  created_at: string;
}

interface AuditLog {
  id: string;
  user_id: string;
  action: string;
  detail: string;
  created_at: string;
}

interface Statistics {
  id: string;
  date: string;
  llm_calls: number;
  active_users: number;
  tokens_used: number;
}

// 注册路由
export const registerRoutes = async (app: FastifyInstance) => {
  const config = getConfig();

  // 管理后台 API
  app.register(async (instance) => {
    instance.post('/login', async (request, reply) => {
      const { username, password } = request.body as any;

      if (username === config.admin.username && password === config.admin.password) {
        reply.setCookie('admin_token', 'authenticated', {
          path: '/',
          httpOnly: true,
          maxAge: 60 * 60 * 24,
        });
        return { success: true };
      }

      reply.status(401).send({ success: false, error: 'Invalid credentials' });
      return;
    });

    // 登出
    instance.post('/logout', async (_request, reply) => {
      reply.clearCookie('admin_token', { path: '/' });
      return { success: true };
    });

    // 检查认证状态
    instance.get('/check', async (_request, _reply) => {
      const token = _request.cookies.admin_token;
      if (token === 'authenticated') {
        return { authenticated: true };
      }
      return { authenticated: false };
    });

    // 获取配置
    instance.get('/config', async (_request, _reply) => {
      return {
        llm: {
          provider: config.llm.provider,
          base_url: config.llm.base_url,
          model: config.llm.model,
          temperature: config.llm.temperature,
          max_tokens: config.llm.max_tokens,
        },
        server: {
          port: config.server.port,
          host: config.server.host,
        },
        admin: {
          username: config.admin.username,
        },
        data: {
          dir: config.data.dir,
        },
      };
    });

    // 保存配置
    instance.put('/config', async (request, reply) => {
      const body = request.body as any;
      const configPath = path.resolve(process.cwd(), 'config.yaml');

      try {
        // 读取当前配置
        let currentConfig: Record<string, any> = {};
        if (fs.existsSync(configPath)) {
          currentConfig = yaml.load(fs.readFileSync(configPath, 'utf-8')) as Record<string, any> || {};
        }

        // 更新 LLM 配置
        if (body.llm) {
          currentConfig.llm = {
            ...(currentConfig.llm || {}),
            ...body.llm,
          };
        }

        // 更新管理员密码
        if (body.admin?.password) {
          currentConfig.admin = {
            ...(currentConfig.admin || {}),
            password: body.admin.password,
          };
        }

        // 写入配置文件
        fs.writeFileSync(configPath, yaml.dump(currentConfig), 'utf-8');

        logger.info('配置已更新');

        return { success: true, message: '配置已保存，重启服务后生效' };
      } catch (error) {
        logger.error({ error }, '保存配置失败');
        reply.status(500).send({ success: false, error: '保存配置失败' });
        return;
      }
    });

    // 获取白名单
    instance.get('/whitelist', async (_request, _reply) => {
      const users = query<WhitelistUser>('SELECT * FROM whitelist ORDER BY added_at DESC');
      return { users };
    });

    // 添加白名单用户
    instance.post('/whitelist', async (request, reply) => {
      const { user_id, name } = request.body as any;

      try {
        run('INSERT OR REPLACE INTO whitelist (user_id, name) VALUES (?, ?)', [user_id, name || '']);
        logger.info({ user_id, name }, '白名单用户已添加');
        return { success: true };
      } catch (error) {
        reply.status(500).send({ success: false, error: 'Failed to add user' });
        return;
      }
    });

    // 删除白名单用户
    instance.delete('/whitelist/:user_id', async (request, reply) => {
      const { user_id } = request.params as any;

      try {
        run('DELETE FROM whitelist WHERE user_id = ?', [user_id]);
        logger.info({ user_id }, '白名单用户已删除');
        return { success: true };
      } catch (error) {
        reply.status(500).send({ success: false, error: 'Failed to delete user' });
        return;
      }
    });

    // 获取项目列表
    instance.get('/projects', async (_request, _reply) => {
      const projects = query<any>(`
        SELECT p.*, COUNT(d.id) as doc_count
        FROM projects p
        LEFT JOIN documents d ON d.project_id = p.id
        GROUP BY p.id
        ORDER BY p.created_at DESC
      `);
      return { projects };
    });

    // 获取项目下的文档
    instance.get('/projects/:projectId/documents', async (request, _reply) => {
      const { projectId } = request.params as any;
      const docs = getProjectDocuments(projectId);
      return { documents: docs };
    });

    // 获取文档详情
    instance.get('/documents/:docId', async (request, reply) => {
      const { docId } = request.params as any;
      const doc = getDocumentById(docId);
      if (!doc) {
        reply.status(404).send({ success: false, error: '文档不存在' });
        return;
      }
      const content = readDocumentContent(docId);
      return { document: doc, content };
    });

    // 删除文档
    instance.delete('/documents/:docId', async (request, reply) => {
      const { docId } = request.params as any;
      try {
        deleteDocument(docId);
        logger.info({ docId }, '文档已删除');
        return { success: true };
      } catch (error) {
        logger.error({ error, docId }, '删除文档失败');
        reply.status(500).send({ success: false, error: '删除文档失败' });
        return;
      }
    });

    // 获取统计
    instance.get('/statistics', async (_request, _reply) => {
      const stats = query<Statistics>(`
        SELECT * FROM statistics
        ORDER BY date DESC
        LIMIT 30
      `);

      const totals = queryOne<{ total_calls: number; total_tokens: number }>(`
        SELECT
          COALESCE(SUM(llm_calls), 0) as total_calls,
          COALESCE(SUM(tokens_used), 0) as total_tokens
        FROM statistics
      `);

      return {
        stats,
        totals: {
          total_calls: totals?.total_calls || 0,
          total_tokens: totals?.total_tokens || 0,
        },
      };
    });

    // 获取反馈
    instance.get('/feedback', async (_request, _reply) => {
      const feedback = query<Feedback>('SELECT * FROM feedback ORDER BY created_at DESC LIMIT 100');
      return { feedback };
    });

    // 获取审计日志
    instance.get('/audit-logs', async (request, _reply) => {
      const { page = 1, limit = 50 } = request.query as any;
      const offset = (page - 1) * limit;

      const logs = query<AuditLog>(`
        SELECT * FROM audit_logs
        ORDER BY created_at DESC
        LIMIT ? OFFSET ?
      `, [limit, offset]);

      const totalResult = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM audit_logs');

      return { logs, total: totalResult?.count || 0, page, limit };
    });
  }, { prefix: '/api/admin' });

  logger.info('API 路由已注册');
};

export default registerRoutes;
