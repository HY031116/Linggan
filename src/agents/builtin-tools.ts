import { registerTool } from './tools.js';
import { getDocumentById, readDocumentContent, getProjectDocuments, createDocument, updateDocument } from '../main/services/document.js';
import { getProjectById } from '../main/services/project.js';
import { semanticSearch } from '../services/doc-chunks.js';
import { logger } from '../utils/logger.js';

export const READ_ONLY_TOOLS = ['search_docs', 'get_document', 'list_documents', 'get_current_project'];
export const WRITE_TOOLS = [...READ_ONLY_TOOLS, 'create_document', 'update_document'];

export const registerBuiltinTools = (): void => {
  registerSearchDocsTool();
  registerGetDocumentTool();
  registerListDocumentsTool();
  registerGetCurrentProjectTool();
  registerCreateDocumentTool();
  registerUpdateDocumentTool();

  logger.info('内置工具已注册');
};

const registerSearchDocsTool = (): void => {
  registerTool({
    definition: {
      name: 'search_docs',
      description: '在项目的 GDD 文档中语义搜索相关内容，能理解自然语言含义而非仅匹配关键词。用于跨文档检索信息。',
      parameters: [
        {
          name: 'query',
          type: 'string',
          description: '搜索查询，用自然语言描述你想找的内容',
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
      const searchQuery = args.query as string;
      const topK = (args.top_k as number) || 5;

      if (!context.projectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      try {
        const results = await semanticSearch(context.projectId, searchQuery, topK);

        if (results.length === 0) {
          return {
            success: true,
            content: '没有找到相关的文档内容。请尝试使用其他关键词或描述。',
          };
        }

        let content = `找到 ${results.length} 个相关结果：\n\n`;

        results.forEach((result, index) => {
          const score = (result.score * 100).toFixed(0);
          content += `【结果 ${index + 1}】（相关度: ${score}%，文档: ${result.doc_title}，文档ID: ${result.doc_id}）\n`;
          content += `${result.content}\n\n`;
        });

        return {
          success: true,
          content,
        };
      } catch (error) {
        logger.error({ error }, 'search_docs 工具执行失败');
        return {
          success: false,
          content: '',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });
};

const registerGetDocumentTool = (): void => {
  registerTool({
    definition: {
      name: 'get_document',
      description: '获取某篇文档的内容。可以通过doc_id获取完整文档，或通过section参数只读取特定章节。',
      parameters: [
        {
          name: 'doc_id',
          type: 'string',
          description: '文档 ID',
          required: true,
        },
        {
          name: 'section',
          type: 'string',
          description: '只读取包含此关键词的章节（匹配## 标题），不填则读取全文',
          required: false,
        },
        {
          name: 'max_length',
          type: 'number',
          description: '最大读取字符数，默认3000，超出会截断',
          required: false,
        },
      ],
    },
    handler: async (args, context) => {
      const docId = args.doc_id as string;
      const section = args.section as string | undefined;
      const maxLen = (args.max_length as number) || 3000;

      try {
        const doc = getDocumentById(docId);

        if (!doc) {
          return {
            success: false,
            content: '',
            error: `找不到文档: ${docId}`,
          };
        }

        if (context.projectId && doc.project_id !== context.projectId) {
          return {
            success: false,
            content: '',
            error: '无权访问其他项目的文档',
          };
        }

        let content = readDocumentContent(docId) || '文档内容为空';

        if (section && section.trim()) {
          const lines = content.split('\n');
          const matchingLines: string[] = [];
          let inSection = false;
          let sectionLevel = 0;
          for (const line of lines) {
            const headerMatch = line.match(/^(#{1,4})\s+(.+)/);
            if (headerMatch) {
              const level = headerMatch[1].length;
              const title = headerMatch[2];
              if (title.includes(section)) {
                inSection = true;
                sectionLevel = level;
                matchingLines.push(line);
                continue;
              }
              if (inSection && level <= sectionLevel) {
                break;
              }
            }
            if (inSection) {
              matchingLines.push(line);
            }
          }
          if (matchingLines.length > 0) {
            content = matchingLines.join('\n');
          }
        }

        if (content.length > maxLen) {
          content = content.substring(0, maxLen) + `\n\n...（内容过长，已截断。完整文档共${content.length}字）`;
        }

        return {
          success: true,
          content: `文档标题：${doc.title}\n字数：${doc.word_count}\n更新时间：${doc.updated_at}\n\n---\n\n${content}`,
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
          content += `   字数: ${doc.word_count}\n`;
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
          content: '当前没有选择项目。请在左侧边栏选择或创建一个项目。',
        };
      }

      try {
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

const registerCreateDocumentTool = (): void => {
  registerTool({
    definition: {
      name: 'create_document',
      description: '创建一篇新的游戏设计文档。文档将保存为Markdown文件。在Ask模式下不可用（仅Edit模式可创建文档）。',
      parameters: [
        {
          name: 'title',
          type: 'string',
          description: '文档标题，例如"核心玩法设计"、"角色系统"',
          required: true,
        },
        {
          name: 'content',
          type: 'string',
          description: '文档的完整Markdown内容',
          required: true,
        },
      ],
    },
    handler: async (args, context) => {
      const title = args.title as string;
      const content = args.content as string;

      if (!context.projectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      try {
        const doc = createDocument(context.projectId, title, content, '', false, false);
        if (!doc) {
          return {
            success: false,
            content: '',
            error: '创建文档失败',
          };
        }

        return {
          success: true,
          content: `文档已创建：${doc.title}\n文档ID：${doc.id}\n字数：${doc.word_count}`,
          documentId: doc.id,
          documentTitle: doc.title,
        };
      } catch (error) {
        logger.error({ error, title }, 'create_document 工具执行失败');
        return {
          success: false,
          content: '',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });
};

const registerUpdateDocumentTool = (): void => {
  registerTool({
    definition: {
      name: 'update_document',
      description: '修改一篇已有的文档。可以只修改标题、只修改内容、或同时修改两者。会自动创建版本快照。在Ask模式下不可用（仅Edit模式可修改文档）。注意：修改内容时必须传入完整的新Markdown内容（而非增量diff）。',
      parameters: [
        {
          name: 'doc_id',
          type: 'string',
          description: '要修改的文档ID',
          required: true,
        },
        {
          name: 'title',
          type: 'string',
          description: '文档标题；如果不想修改标题，传入原标题即可',
          required: true,
        },
        {
          name: 'content',
          type: 'string',
          description: '修改后的完整Markdown内容。如果只想修改标题不改内容，可以不传此参数。',
          required: false,
        },
        {
          name: 'edit_summary',
          type: 'string',
          description: '简短描述本次修改的内容（用于版本历史，如"重命名文档"、"补充战斗系统章节"）',
          required: false,
        },
      ],
    },
    handler: async (args, context) => {
      const docId = args.doc_id as string;
      const title = args.title as string;
      const content = args.content as string | undefined;
      const editSummary = (args.edit_summary as string) || 'ai_edit';

      if (!context.projectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      try {
        const existingDoc = getDocumentById(docId);
        if (!existingDoc) {
          return {
            success: false,
            content: '',
            error: `找不到文档: ${docId}`,
          };
        }

        if (existingDoc.project_id !== context.projectId) {
          return {
            success: false,
            content: '',
            error: '无权修改其他项目的文档',
          };
        }

        const oldWordCount = existingDoc.word_count;
        const oldTitle = existingDoc.title;

        const versionId = updateDocument(docId, title, content, false, 'ai_edit');
        if (!versionId) {
          return {
            success: false,
            content: '',
            error: '更新文档失败',
          };
        }

        const updatedDoc = getDocumentById(docId);
        const newWordCount = updatedDoc?.word_count || 0;
        const isOnlyRename = content === undefined || content === null;
        const wordDelta = newWordCount - oldWordCount;
        const action = isOnlyRename ? '文档已重命名' : '文档已更新';
        return {
          success: true,
          content: `${action}：${title}\n修改摘要：${editSummary}\n字数：${oldWordCount} → ${newWordCount}（${wordDelta >= 0 ? '+' : ''}${wordDelta}）`,
          documentId: docId,
          documentTitle: title,
          versionId: versionId === 'no_change' ? null : versionId,
          oldTitle,
          oldWordCount,
          newWordCount,
          wordDelta,
          isOnlyRename,
        };
      } catch (error) {
        logger.error({ error, docId }, 'update_document 工具执行失败');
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
