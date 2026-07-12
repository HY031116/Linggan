import { IpcMain } from 'electron';
import { z } from 'zod';
import {
  getProjectDocuments,
  getDocumentById,
  createDocument as createDocumentService,
  updateDocument as updateDocumentService,
  deleteDocument as deleteDocumentService,
  readDocumentContent,
  getDocumentVersions,
  getVersionById,
  rollbackToVersion,
} from '../services/document.js';
import { logger } from '../../utils/logger.js';
import { toErrorMessage } from '../../utils/error.js';
import { validateIpcInput } from './validate.js';

export const registerDocumentIpc = (ipcMain: IpcMain) => {
  ipcMain.handle('document:list', async (_event, raw) => {
    const result = validateIpcInput(z.object({ projectId: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { projectId } = result.data;
    try {
      const documents = getProjectDocuments(projectId);
      return { success: true, data: documents };
    } catch (error) {
      logger.error({ error, projectId }, '获取文档列表失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('document:get', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { id } = result.data;
    try {
      const doc = getDocumentById(id);
      if (!doc) {
        return { success: false, error: '文档不存在', code: 'NOT_FOUND' };
      }
      const content = readDocumentContent(id);
      return { success: true, data: { ...doc, content: content || '' } };
    } catch (error) {
      logger.error({ error, id }, '获取文档失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('document:create', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        projectId: z.string().min(1),
        title: z.string().min(1),
        content: z.string().optional(),
        templateId: z.string().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    const { projectId, title, content, templateId } = result.data;
    try {
      if (!title || title.trim() === '') {
        return { success: false, error: '文档标题不能为空', code: 'VALIDATION_ERROR' };
      }
      const doc = createDocumentService(projectId, title.trim(), content || '', templateId);
      if (!doc) {
        return { success: false, error: '创建文档失败' };
      }
      const docWithContent = { ...doc, content: content || '' };
      return { success: true, data: docWithContent };
    } catch (error) {
      logger.error({ error, projectId, title }, '创建文档失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('document:update', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        id: z.string().min(1),
        title: z.string().optional(),
        content: z.string().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    const { id, title, content } = result.data;
    try {
      const doc = getDocumentById(id);
      if (!doc) {
        return { success: false, error: '文档不存在', code: 'NOT_FOUND' };
      }
      const newTitle = title !== undefined ? title : doc.title;
      const newContent = content !== undefined ? content : readDocumentContent(id) || '';
      const success = updateDocumentService(id, newTitle, newContent, false, 'manual_edit');
      if (!success) {
        return { success: false, error: '更新文档失败' };
      }
      const updatedDoc = getDocumentById(id);
      return { success: true, data: { ...updatedDoc, content: newContent } };
    } catch (error) {
      logger.error({ error, id }, '更新文档失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('document:delete', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { id } = result.data;
    try {
      const success = deleteDocumentService(id);
      if (!success) {
        return { success: false, error: '删除文档失败' };
      }
      return { success: true, data: { deleted: true } };
    } catch (error) {
      logger.error({ error, id }, '删除文档失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('document:export', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({ id: z.string().min(1), format: z.string().optional() }),
      raw,
    );
    if (!result.success) return result;
    const { id } = result.data;
    try {
      const doc = getDocumentById(id);
      if (!doc || !doc.file_path) {
        return { success: false, error: '文档不存在', code: 'NOT_FOUND' };
      }
      return { success: true, data: { path: doc.file_path } };
    } catch (error) {
      logger.error({ error, id }, '导出文档失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('document:versions', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { id } = result.data;
    try {
      const versions = getDocumentVersions(id);
      const list = versions.map((v) => ({
        id: v.id,
        doc_id: v.doc_id,
        word_count: v.word_count,
        reason: v.reason,
        created_at: v.created_at,
      }));
      return { success: true, data: list };
    } catch (error) {
      logger.error({ error, id }, '获取版本列表失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('document:version:get', async (_event, raw) => {
    const result = validateIpcInput(z.object({ versionId: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { versionId } = result.data;
    try {
      const version = getVersionById(versionId);
      if (!version) {
        return { success: false, error: '版本不存在', code: 'NOT_FOUND' };
      }
      return { success: true, data: version };
    } catch (error) {
      logger.error({ error, versionId }, '获取版本内容失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('document:version:rollback', async (_event, raw) => {
    const result = validateIpcInput(z.object({ versionId: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { versionId } = result.data;
    try {
      const success = rollbackToVersion(versionId);
      if (!success) {
        return { success: false, error: '回滚失败' };
      }
      const version = getVersionById(versionId);
      const doc = version ? getDocumentById(version.doc_id) : null;
      return { success: true, data: { rolledBack: true, document: doc } };
    } catch (error) {
      logger.error({ error, versionId }, '回滚版本失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });
};

export default registerDocumentIpc;
