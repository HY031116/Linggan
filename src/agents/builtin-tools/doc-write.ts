/*
 * document write tools: create_document / edit_document / update_document / update_project (WRITE_TOOLS)
 */
import { registerTool } from '../tools.js';
import {
  getDocumentById,
  readDocumentContent,
  createDocument,
  updateDocument,
} from '../../main/services/document.js';
import {
  getProjectById,
  updateProject as updateProjectService,
  getProjectByName,
} from '../../main/services/project.js';
import { z } from 'zod';
import { handleToolError } from './shared.js';
import { runPostWriteValidation } from './write-validation.js';

export const registerCreateDocumentTool = (): void => {
  registerTool({
    definition: {
      name: 'create_document',
      description:
        '创建一篇新的游戏设计文档。文档将保存为Markdown文件。在Ask模式下不可用（仅Edit模式可创建文档）。',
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
    paramSchema: z.object({
      title: z.string().min(1, '文档标题不能为空').max(200, '标题过长'),
      content: z.string().min(1, '文档内容不能为空'),
    }),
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

        // 写后验证（M1）：零成本本地校验回喂（KeySettings 硬冲突 + 覆盖度缺口），永不阻塞写结果
        const validation = runPostWriteValidation(context.projectId, doc.id, content);

        return {
          success: true,
          content:
            `文档已创建：${doc.title}\n文档ID：${doc.id}\n字数：${doc.word_count}` +
            (validation.warnings ? `\n\n${validation.warnings}` : ''),
          warnings: validation.warnings || undefined,
          documentId: doc.id,
          documentTitle: doc.title,
        };
      } catch (error) {
        return handleToolError(error, 'create_document');
      }
    },
  });
};

const findAllOccurrences = (text: string, search: string): number[] => {
  const positions: number[] = [];
  if (!search) return positions;
  let idx = 0;
  while ((idx = text.indexOf(search, idx)) !== -1) {
    positions.push(idx);
    idx += search.length;
  }
  return positions;
};

const getContextAround = (
  text: string,
  pos: number,
  length: number,
  contextLen: number = 30,
): string => {
  const start = Math.max(0, pos - contextLen);
  const end = Math.min(text.length, pos + length + contextLen);
  let snippet = text.substring(start, end);
  if (start > 0) snippet = '...' + snippet;
  if (end < text.length) snippet = snippet + '...';
  return snippet;
};

export const registerEditDocumentTool = (): void => {
  registerTool({
    definition: {
      name: 'edit_document',
      description:
        '精准修改文档：查找并替换文档中的文本片段。这是修改文档内容的首选工具，比update_document更高效更安全，不需要输出完整文档。使用前必须先用get_document读取包含待修改区域的内容，确保old_text精确匹配原文。',
      parameters: [
        {
          name: 'doc_id',
          type: 'string',
          description: '要修改的文档ID',
          required: true,
        },
        {
          name: 'old_text',
          type: 'string',
          description:
            '文档中要被替换的原始文本片段，必须与文档中的内容完全一致（包括空格、换行、标点符号）。用于精确定位要修改的位置。在Ask模式下不可用（仅Edit模式可修改文档）。',
          required: true,
        },
        {
          name: 'new_text',
          type: 'string',
          description: '替换后的新文本内容。如果传入空字符串则表示删除old_text对应的内容。',
          required: true,
        },
        {
          name: 'edit_summary',
          type: 'string',
          description: '简短描述本次修改（用于版本历史）',
          required: false,
        },
        {
          name: 'replace_all',
          type: 'boolean',
          description:
            '是否替换所有匹配项。默认false，表示old_text必须在文档中唯一匹配（只出现一次），否则会报错并列出所有匹配位置让你确认。如果确实需要替换所有相同文本，设为true。',
          required: false,
        },
      ],
    },
    paramSchema: z.object({
      doc_id: z.string().min(1, '文档ID不能为空'),
      old_text: z.string().min(1, 'old_text不能为空'),
      new_text: z.string(),
      edit_summary: z.string().max(200).optional().default('ai_edit'),
      replace_all: z.boolean().optional(),
    }),
    handler: async (args, context) => {
      const docId = args.doc_id as string;
      const oldText = args.old_text as string;
      const newText = args.new_text as string;
      const editSummary = (args.edit_summary as string) || 'ai_edit';
      const replaceAll = args.replace_all as boolean | undefined;

      if (!context.projectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      if (!oldText) {
        return {
          success: false,
          content: '',
          error: 'old_text不能为空。要重命名文档请使用update_document只传title不传content。',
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

        const currentContent = readDocumentContent(docId) || '';
        const oldWordCount = existingDoc.word_count;
        const positions = findAllOccurrences(currentContent, oldText);

        if (positions.length === 0) {
          const oldTextStart = oldText.substring(0, Math.min(30, oldText.length)).trim();
          const lines = currentContent.split('\n');
          let suggestions = '';
          if (oldTextStart.length >= 2) {
            const searchKey = oldTextStart.replace(/^[#>*\s\d.-]+/, '').substring(0, 8);
            if (searchKey.length >= 2) {
              for (let i = 0; i < lines.length; i++) {
                if (lines[i].includes(searchKey)) {
                  const startLine = Math.max(0, i - 1);
                  const endLine = Math.min(lines.length, i + 3);
                  suggestions += `可能在第${i + 1}行附近：\n\`\`\`\n${lines.slice(startLine, endLine).join('\n')}\n\`\`\`\n\n`;
                  break;
                }
              }
            }
          }
          return {
            success: false,
            content: `错误：在文档中找不到old_text指定的文本片段。可能是因为：\n1. 文本不完全匹配（注意换行、空格、标点符号必须完全一致）\n2. 文本已被之前的修改改变\n\n请重新读取文档的相关部分，复制精确的文本作为old_text。\n${suggestions ? '根据关键词推测的位置：\n' + suggestions : ''}`,
            error: 'old_text在文档中未找到',
          };
        }

        if (oldText === newText) {
          return {
            success: true,
            content: `文档未修改：new_text与old_text完全相同，无需替换。`,
            documentId: docId,
            documentTitle: existingDoc.title,
            versionId: null,
            oldWordCount,
            newWordCount: oldWordCount,
            wordDelta: 0,
            newContent: currentContent,
          };
        }

        if (positions.length > 1 && !replaceAll) {
          let matchDetails = `找到 ${positions.length} 处匹配（需要唯一匹配才能替换），位置如下：\n\n`;
          positions.forEach((pos, i) => {
            const lineNum = currentContent.substring(0, pos).split('\n').length;
            matchDetails += `【匹配 ${i + 1}】（第${lineNum}行）：\n\`\`\`\n${getContextAround(currentContent, pos, oldText.length)}\n\`\`\`\n\n`;
          });
          matchDetails += `请选择以下方案之一：\n1. 提供更精确的old_text（增加前后文使其唯一匹配）\n2. 如果确实要替换所有${positions.length}处，传入replace_all=true`;
          return {
            success: false,
            content: matchDetails,
            error: `old_text匹配到${positions.length}处，需要唯一匹配`,
          };
        }

        let newContent: string;

        if (replaceAll) {
          newContent = currentContent.split(oldText).join(newText);
        } else {
          const pos = positions[0];
          newContent =
            currentContent.substring(0, pos) +
            newText +
            currentContent.substring(pos + oldText.length);
        }

        const title = existingDoc.title;
        const versionId = updateDocument(docId, title, newContent, false, 'ai_edit');
        if (!versionId) {
          return {
            success: false,
            content: '',
            error: '更新文档失败',
          };
        }

        const updatedDoc = getDocumentById(docId);
        const newWordCount = updatedDoc?.word_count || 0;
        const wordDelta = newWordCount - oldWordCount;
        const oldLen = oldText.length;
        const newLen = newText.length;
        const charDelta = newLen - oldLen;

        // 写后验证（M1）：对修改后的全文做零成本本地校验回喂
        const validation = runPostWriteValidation(context.projectId, docId, newContent);

        return {
          success: true,
          content:
            `文档已精准修改：${title}\n修改摘要：${editSummary}\n替换次数：${replaceAll ? positions.length : 1} 处\n字数：${oldWordCount} → ${newWordCount}（${wordDelta >= 0 ? '+' : ''}${wordDelta}）\n字符变化：${charDelta >= 0 ? '+' : ''}${charDelta}` +
            (validation.warnings ? `\n\n${validation.warnings}` : ''),
          warnings: validation.warnings || undefined,
          documentId: docId,
          documentTitle: title,
          versionId: versionId === 'no_change' ? null : versionId,
          oldWordCount,
          newWordCount,
          wordDelta,
          newContent,
        };
      } catch (error) {
        return handleToolError(error, 'edit_document');
      }
    },
  });
};

export const registerUpdateDocumentTool = (): void => {
  registerTool({
    definition: {
      name: 'update_document',
      description:
        '修改一篇已有的文档。【已不推荐用于内容修改】：请优先使用edit_document进行文本替换，更高效更安全。此工具仅适合以下场景：1) 只重命名标题（只传title不传content）；2) 整篇文档重写（极少数情况）。会自动创建版本快照。在Ask模式下不可用（仅Edit模式可修改文档）。注意：修改内容时必须传入完整的新Markdown内容（而非增量diff）。',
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
    paramSchema: z.object({
      doc_id: z.string().min(1, '文档ID不能为空'),
      title: z.string().min(1, '文档标题不能为空').max(200, '标题过长'),
      content: z.string().optional(),
      edit_summary: z.string().max(200).optional().default('ai_edit'),
    }),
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

        // 写后验证（M1）：仅内容变更时校验（纯重命名无内容变化，跳过避免噪音）
        const validation = isOnlyRename
          ? null
          : runPostWriteValidation(context.projectId, docId, content as string);

        return {
          success: true,
          content:
            `${action}：${title}\n修改摘要：${editSummary}\n字数：${oldWordCount} → ${newWordCount}（${wordDelta >= 0 ? '+' : ''}${wordDelta}）` +
            (validation?.warnings ? `\n\n${validation.warnings}` : ''),
          warnings: validation?.warnings || undefined,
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
        return handleToolError(error, 'update_document');
      }
    },
  });
};

// 修改项目信息工具
export const registerUpdateProjectTool = (): void => {
  registerTool({
    definition: {
      name: 'update_project',
      description:
        '修改当前项目的信息（项目名称或项目描述）。这是修改项目元数据的唯一途径，文档内容修改请使用 edit_document 或 update_document。在Ask模式下不可用（仅Edit模式可修改项目信息）。',
      parameters: [
        {
          name: 'name',
          type: 'string',
          description:
            '新的项目名称。如果不想修改名称，不要传此参数。注意：项目名称不能与其它项目重复。',
          required: false,
        },
        {
          name: 'description',
          type: 'string',
          description: '新的项目描述。如果不想修改描述，不要传此参数。传入空字符串表示清空描述。',
          required: false,
        },
      ],
    },
    paramSchema: z.object({
      name: z.string().min(1, '项目名称不能为空').max(200, '项目名称过长').optional(),
      description: z.string().max(2000, '项目描述过长').optional(),
    }),
    handler: async (args, context) => {
      const newName = args.name as string | undefined;
      const newDescription = args.description as string | undefined;

      if (!context.projectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      // 至少要有一个字段需要更新
      if (newName === undefined && newDescription === undefined) {
        return {
          success: false,
          content: '',
          error: '请至少提供 name 或 description 中的一个参数',
        };
      }

      try {
        const existingProject = getProjectById(context.projectId);
        if (!existingProject) {
          return {
            success: false,
            content: '',
            error: '找不到当前项目',
          };
        }

        // 名称重复校验（与 IPC 层 project:create / project:update 行为一致）
        if (newName !== undefined) {
          const trimmedName = newName.trim();
          if (!trimmedName) {
            return {
              success: false,
              content: '',
              error: '项目名称不能为空',
            };
          }
          if (trimmedName !== existingProject.name) {
            const conflict = getProjectByName(trimmedName);
            if (conflict && conflict.id !== context.projectId) {
              return {
                success: false,
                content: '',
                error: '项目名称已存在',
              };
            }
          }
        }

        const updates: { name?: string; description?: string } = {};
        if (newName !== undefined) updates.name = newName.trim();
        if (newDescription !== undefined) updates.description = newDescription;

        const success = updateProjectService(context.projectId, updates);
        if (!success) {
          return {
            success: false,
            content: '',
            error: '更新项目失败',
          };
        }

        const updated = getProjectById(context.projectId);
        const changedFields: string[] = [];
        if (newName !== undefined)
          changedFields.push(`名称：${existingProject.name} → ${updated?.name}`);
        if (newDescription !== undefined) {
          changedFields.push('描述已更新');
        }

        return {
          success: true,
          content: `项目信息已修改：\n${changedFields.join('\n')}\n\n当前项目名称：${updated?.name}\n当前项目描述：${updated?.description || '暂无描述'}`,
          projectId: context.projectId,
        };
      } catch (error) {
        return handleToolError(error, 'update_project');
      }
    },
  });
};
