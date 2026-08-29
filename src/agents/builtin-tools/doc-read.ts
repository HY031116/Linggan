/*
 * read-only document tools: search_docs / get_document / list_documents / get_current_project
 */
import { registerTool } from '../tools.js';
import {
  getDocumentById,
  readDocumentContent,
  getProjectDocuments,
} from '../../main/services/document.js';
import { getProjectById } from '../../main/services/project.js';
import { semanticSearch } from '../../services/doc-chunks.js';
import { z } from 'zod';
import { handleToolError } from './shared.js';

export const registerSearchDocsTool = (): void => {
  registerTool({
    definition: {
      name: 'search_docs',
      description:
        '在项目的 GDD 文档中语义搜索相关内容，能理解自然语言含义而非仅匹配关键词。用于跨文档检索信息。',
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
    paramSchema: z.object({
      query: z.string().min(1, '搜索内容不能为空'),
      top_k: z.number().int().min(1).max(20).optional().default(5),
    }),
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
        return handleToolError(error, 'search_docs');
      }
    },
  });
};

export const registerGetDocumentTool = (): void => {
  registerTool({
    definition: {
      name: 'get_document',
      description:
        '获取某篇文档的内容。可以通过doc_id获取完整文档，或通过section参数只读取特定章节。',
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
          description: '最大读取字符数，默认8000，超出会截断。超长文档请配合offset分页读取',
          required: false,
        },
        {
          name: 'offset',
          type: 'number',
          description: '从文档内容的第几个字符开始读取（0-based），用于分页读取超长文档。默认0',
          required: false,
        },
      ],
    },
    paramSchema: z.object({
      doc_id: z.string().min(1, '文档ID不能为空'),
      section: z.string().optional(),
      max_length: z.number().int().min(100).max(20000).optional().default(8000),
      offset: z.number().int().min(0).optional().default(0),
    }),
    handler: async (args, context) => {
      const docId = args.doc_id as string;
      const section = args.section as string | undefined;
      const maxLen = (args.max_length as number) ?? 8000;
      const offset = (args.offset as number) ?? 0;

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

        // 分页截断：offset 作用于 section 过滤后的内容
        const totalLen = content.length;
        if (totalLen === 0) {
          // 空内容（section 未匹配或文档为空），保持原样输出
        } else if (offset >= totalLen) {
          // offset 超出范围：给 LLM 明确提示，避免空内容导致困惑或反复重试
          content = `offset=${offset} 已超出文档/章节长度（共 ${totalLen} 字）。请使用 offset=0 重新读取，或检查文档是否已被修改。`;
        } else {
          const start = offset;
          content = content.substring(start);
          if (content.length > maxLen) {
            const end = start + maxLen;
            content =
              content.substring(0, maxLen) +
              `\n\n...（已分页截断：当前显示第 ${start}-${end} 字，本章节/文档共 ${totalLen} 字。如需继续读取后续内容，请用 offset=${end} 再次调用本工具）`;
          } else if (start > 0) {
            content = `[分页读取：从第 ${start} 字开始，本章节/文档共 ${totalLen} 字]\n\n${content}`;
          }
        }

        return {
          success: true,
          content: `文档标题：${doc.title}\n字数：${doc.word_count}\n更新时间：${doc.updated_at}\n\n---\n\n${content}`,
        };
      } catch (error) {
        return handleToolError(error, 'get_document');
      }
    },
  });
};

// 列出文档工具
export const registerListDocumentsTool = (): void => {
  registerTool({
    definition: {
      name: 'list_documents',
      description: '列出当前项目的所有文档',
      parameters: [],
    },
    paramSchema: z.object({}),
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
        return handleToolError(error, 'list_documents');
      }
    },
  });
};

// 获取当前项目工具
export const registerGetCurrentProjectTool = (): void => {
  registerTool({
    definition: {
      name: 'get_current_project',
      description: '获取当前选中的项目信息',
      parameters: [],
    },
    paramSchema: z.object({}),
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
        return handleToolError(error, 'get_current_project');
      }
    },
  });
};
