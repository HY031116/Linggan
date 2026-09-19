/*
 * delete_document：危险写工具（WRITE_TOOLS，sequential，仅主 Agent 可用）
 *
 * 安全设计：
 * - Ask 模式由权限闸拒绝；专家子 Agent 不在 SUB_AGENT_TOOLS 白名单，双重拒绝
 * - 硬校验：必须有当前项目、文档存在、文档归属当前项目（拒绝跨项目删除）
 * - 删除前由工具自身弹出确认卡片（复用 ask-user 交互通道），用户取消/跳过/停止一律不删除
 * - assets/ 目录不删除（图片可能被其他文档复用）
 */
import { z } from 'zod';
import { registerTool } from '../tools.js';
import { getDocumentById, deleteDocument } from '../../main/services/document.js';
import { requestAskUserReply } from './ask-user.js';

const CONFIRM_OPTION = '确认删除';

export const registerDeleteDocumentTool = (): void => {
  registerTool({
    definition: {
      name: 'delete_document',
      description:
        '永久删除当前项目中的一篇游戏设计文档（Markdown 文件、版本记录、向量索引与摘要都会被删除，不可恢复；assets 图片保留）。仅 Edit 模式可用。执行前会向用户弹出确认卡片，只有用户明确点"确认删除"才会真正删除；用户取消则不会删除任何内容。',
      parameters: [
        {
          name: 'doc_id',
          type: 'string',
          description: '要删除的文档 ID',
          required: true,
        },
      ],
    },
    paramSchema: z.object({
      doc_id: z.string().min(1, '文档 ID 不能为空'),
    }),
    executionMode: 'sequential',
    handler: async (args, context) => {
      const docId = args.doc_id as string;

      if (!context.projectId) {
        return {
          success: false,
          content: '',
          error: '没有选择项目，请先选择一个项目',
        };
      }

      const doc = getDocumentById(docId);
      if (!doc) {
        return {
          success: false,
          content: '',
          error: `文档不存在：${docId}`,
        };
      }
      if (doc.project_id !== context.projectId) {
        return {
          success: false,
          content: '',
          error: '不能删除其他项目的文档',
        };
      }

      // 二次确认：用户取消、跳过、停止生成（abort → skipped）都绝不执行删除。
      const answer = await requestAskUserReply(
        context,
        `即将删除文档「${doc.title}」（ID：${doc.id}）。\n\n` +
          '⚠️ 此操作不可恢复：文档的 Markdown 文件、版本记录、向量索引和摘要都会被永久删除（assets 中的图片会保留）。\n\n' +
          '请确认是否删除。',
        { options: [CONFIRM_OPTION, '取消'] },
      );

      const confirmed = answer.skipped !== true && answer.selectedOption === CONFIRM_OPTION;
      if (!confirmed) {
        return {
          success: true,
          content:
            '用户取消了删除操作，文档未被删除，保持原样。不要再尝试删除，并在需要时询问用户接下来想做什么。',
        };
      }

      const deleted = deleteDocument(docId);
      if (!deleted) {
        return {
          success: false,
          content: '',
          error: `删除文档失败：${doc.title}`,
        };
      }

      // 通知调用方（chat.ts）：从对话挂接集移除并广播 document:deleted 事件。
      try {
        context.onDocumentDeleted?.(docId);
      } catch {
        // 清理回调失败不影响删除主流程
      }

      return {
        success: true,
        content: `文档已永久删除：${doc.title}\n文档 ID：${docId}\n（assets 图片已保留）`,
        documentId: docId,
        documentTitle: doc.title,
        documentDeleted: true,
      };
    },
  });
};
