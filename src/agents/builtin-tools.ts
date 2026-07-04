import { registerTool } from './tools.js';
import { getDocumentById, readDocumentContent } from '../services/document.js';
import { logger } from '../utils/logger.js';

// 注册所有内置工具
export const registerBuiltinTools = (): void => {
  registerSearchDocsTool();
  registerGetDocumentTool();
  registerListDocumentsTool();
  registerGetCurrentProjectTool();

  logger.info('内置工具已注册');
};

// 搜索文档工具
const registerSearchDocsTool = (): void => {
  registerTool({
    definition: {
      name: 'search_docs',
      description: '在项目的 GDD 文档中搜索相关内容，根据关键词或自然语言查询找到相关的文档片段',
      parameters: [
        {
          name: 'query',
          type: 'string',
          description: '搜索查询，可以是关键词或自然语言问题',
          required: true,
        },
        {
          name: 'top_k',
          type: 'number',
          description: '返回的结果数量，默认 5',
          required: false,
        },
      ],
    },
    handler: async (args, context) => {
      const query = args.query as string;
      const topK = (args.top_k as number) || 5;

      if (!context.projectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      try {
        const { searchChunks } = await import('../services/rag.js');
        const results = await searchChunks(context.projectId, query, topK);

        if (results.length === 0) {
          return {
            success: true,
            content: '没有找到相关的文档内容。请尝试使用其他关键词，或确认文档是否已建立索引。',
          };
        }

        let content = `找到 ${results.length} 个相关结果：\n\n`;

        results.forEach((result, index) => {
          const score = (result.score * 100).toFixed(1);
          const docTitle = result.doc_title || '未知文档';
          content += `【结果 ${index + 1}】（相关度: ${score}%，文档: ${docTitle}）\n`;
          content += `${result.chunk.content}\n\n`;
        });

        return {
          success: true,
          content,
        };
      } catch (error) {
        return {
          success: false,
          content: '',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });
};

// 获取完整文档工具
const registerGetDocumentTool = (): void => {
  registerTool({
    definition: {
      name: 'get_document',
      description: '获取某篇文档的完整内容，通过文档 ID 获取',
      parameters: [
        {
          name: 'doc_id',
          type: 'string',
          description: '文档 ID',
          required: true,
        },
      ],
    },
    handler: async (args) => {
      const docId = args.doc_id as string;

      try {
        const doc = getDocumentById(docId);

        if (!doc) {
          return {
            success: false,
            content: '',
            error: `找不到文档: ${docId}`,
          };
        }

        const content = readDocumentContent(docId) || '文档内容为空';

        return {
          success: true,
          content: `文档标题：${doc.title}\n文档版本：v${doc.version}\n更新时间：${doc.updated_at}\n\n---\n\n${content}`,
        };
      } catch (error) {
        return {
          success: false,
          content: '',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });
};

// 列出文档工具
const registerListDocumentsTool = (): void => {
  registerTool({
    definition: {
      name: 'list_documents',
      description: '列出当前项目的所有文档',
      parameters: [],
    },
    handler: async (_args, context) => {
      if (!context.projectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      try {
        const { getProjectDocuments } = await import('../services/document.js');
        const docs = getProjectDocuments(context.projectId);

        if (docs.length === 0) {
          return {
            success: true,
            content: '当前项目还没有文档。',
          };
        }

        let content = `当前项目共有 ${docs.length} 篇文档：\n\n`;

        docs.forEach((doc, index) => {
          content += `${index + 1}. 【${doc.title}】\n`;
          content += `   文档 ID: ${doc.id}\n`;
          content += `   版本: v${doc.version}\n`;
          content += `   更新时间: ${doc.updated_at}\n\n`;
        });

        return {
          success: true,
          content,
        };
      } catch (error) {
        return {
          success: false,
          content: '',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });
};

// 获取当前项目工具
const registerGetCurrentProjectTool = (): void => {
  registerTool({
    definition: {
      name: 'get_current_project',
      description: '获取当前选中的项目信息',
      parameters: [],
    },
    handler: async (_args, context) => {
      if (!context.projectId) {
        return {
          success: true,
          content: '当前没有选择项目。请使用 /project switch [名称] 来选择一个项目。',
        };
      }

      try {
        const { getProjectById } = await import('../services/project.js');
        const project = getProjectById(context.projectId);

        if (!project) {
          return {
            success: false,
            content: '',
            error: '找不到当前项目',
          };
        }

        return {
          success: true,
          content: `当前项目：${project.name}\n项目描述：${project.description || '暂无描述'}\n创建时间：${project.created_at}`,
        };
      } catch (error) {
        return {
          success: false,
          content: '',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });
};

export default {
  registerBuiltinTools,
};
