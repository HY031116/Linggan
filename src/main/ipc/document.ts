import { IpcMain } from 'electron';
import {
  getProjectDocuments,
  getDocumentById,
  createDocument as createDocumentService,
  updateDocument as updateDocumentService,
  deleteDocument as deleteDocumentService,
  readDocumentContent,
} from '../services/document.js';
import { logger } from '../../utils/logger.js';

export const registerDocumentIpc = (ipcMain: IpcMain) => {
  ipcMain.handle('document:list', async (_event, { projectId }: { projectId: string }) => {
    try {
      const documents = getProjectDocuments(projectId);
      return { success: true, data: documents };
    } catch (error) {
      logger.error({ error, projectId }, '获取文档列表失败');
      return { success: false, error: (error as Error).message };
    }
  });

  ipcMain.handle('document:get', async (_event, { id }: { id: string }) => {
    try {
      const doc = getDocumentById(id);
      if (!doc) {
        return { success: false, error: '文档不存在', code: 'NOT_FOUND' };
      }
      const content = readDocumentContent(id);
      return { success: true, data: { ...doc, content: content || '' } };
    } catch (error) {
      logger.error({ error, id }, '获取文档失败');
      return { success: false, error: (error as Error).message };
    }
  });

  ipcMain.handle('document:create', async (_event, { projectId, title, content, templateId }: { projectId: string; title: string; content?: string; templateId?: string }) => {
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
      return { success: false, error: (error as Error).message };
    }
  });

  ipcMain.handle('document:update', async (_event, { id, title, content }: { id: string; title?: string; content?: string }) => {
    try {
      const doc = getDocumentById(id);
      if (!doc) {
        return { success: false, error: '文档不存在', code: 'NOT_FOUND' };
      }
      const newTitle = title !== undefined ? title : doc.title;
      const newContent = content !== undefined ? content : readDocumentContent(id) || '';
      const success = updateDocumentService(id, newTitle, newContent);
      if (!success) {
        return { success: false, error: '更新文档失败' };
      }
      const updatedDoc = getDocumentById(id);
      return { success: true, data: { ...updatedDoc, content: newContent } };
    } catch (error) {
      logger.error({ error, id }, '更新文档失败');
      return { success: false, error: (error as Error).message };
    }
  });

  ipcMain.handle('document:delete', async (_event, { id }: { id: string }) => {
    try {
      const success = deleteDocumentService(id);
      if (!success) {
        return { success: false, error: '删除文档失败' };
      }
      return { success: true, data: { deleted: true } };
    } catch (error) {
      logger.error({ error, id }, '删除文档失败');
      return { success: false, error: (error as Error).message };
    }
  });

  ipcMain.handle('document:export', async (_event, { id }: { id: string; format?: string }) => {
    try {
      const doc = getDocumentById(id);
      if (!doc || !doc.file_path) {
        return { success: false, error: '文档不存在', code: 'NOT_FOUND' };
      }
      return { success: true, data: { filePath: doc.file_path } };
    } catch (error) {
      logger.error({ error, id }, '导出文档失败');
      return { success: false, error: (error as Error).message };
    }
  });
};

export default registerDocumentIpc;
