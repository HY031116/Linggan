import { IpcMain, dialog, BrowserWindow, app } from 'electron';
import fs from 'fs';
import path from 'path';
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
import {
  loadFramework,
  detectGenre,
  parseDesignCoverage,
  parseMultiDocCoverage,
} from '../../services/design-coverage.js';
import { getProjectById } from '../services/project.js';
import { getConfig } from '../../config/index.js';
import { logger } from '../../utils/logger.js';
import { toErrorMessage } from '../../utils/error.js';
import { validateIpcInput } from './validate.js';

const safeFileName = (name: string): string => {
  const cleaned = (name || '未命名文档').replace(/[<>:"/\\|?*]/g, '_').trim();
  return cleaned.length > 0 ? cleaned : '未命名文档';
};

const getExportDefaultDir = (): string | undefined => {
  const configured = getConfig().app.export_dir;
  // 配置的目录可能因磁盘/迁移消失（如 D: 盘旧路径）：失效时回退下载目录，避免保存对话框定位到空路径
  if (configured && configured.trim()) {
    if (fs.existsSync(configured.trim())) {
      return configured.trim();
    }
    logger.warn({ exportDir: configured }, '配置的导出目录不存在，已回退到下载目录');
  }
  try {
    return app.getPath('downloads');
  } catch {
    return undefined;
  }
};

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
      if (!doc) {
        return { success: false, error: '文档不存在', code: 'NOT_FOUND' };
      }
      const content = readDocumentContent(id);
      if (content === null) {
        return { success: false, error: '文档内容读取失败', code: 'NOT_FOUND' };
      }
      const win = BrowserWindow.fromWebContents(_event.sender);
      const defaultDir = getExportDefaultDir();
      const defaultPath = path.join(
        defaultDir || app.getPath('downloads'),
        `${safeFileName(doc.title)}.md`,
      );
      const saveOptions = {
        title: '导出文档',
        defaultPath,
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      };
      const { canceled, filePath } = win
        ? await dialog.showSaveDialog(win, saveOptions)
        : await dialog.showSaveDialog(saveOptions);
      if (canceled || !filePath) {
        return { success: false, code: 'CANCELLED' };
      }
      fs.writeFileSync(filePath, content, 'utf-8');
      logger.info({ id, filePath }, '文档已导出');
      return { success: true, data: { path: filePath } };
    } catch (error) {
      logger.error({ error, id }, '导出文档失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('document:exportProject', async (_event, raw) => {
    const result = validateIpcInput(z.object({ projectId: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { projectId } = result.data;
    try {
      const project = getProjectById(projectId);
      if (!project) {
        return { success: false, error: '项目不存在', code: 'NOT_FOUND' };
      }
      const docs = getProjectDocuments(projectId);
      if (docs.length === 0) {
        return { success: false, error: '该项目下没有可导出的文档' };
      }

      const win = BrowserWindow.fromWebContents(_event.sender);
      const defaultDir = getExportDefaultDir();
      const openOptions: Electron.OpenDialogOptions = {
        title: '选择导出位置（将创建以项目命名的子文件夹）',
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: defaultDir,
      };
      const { canceled, filePaths } = win
        ? await dialog.showOpenDialog(win, openOptions)
        : await dialog.showOpenDialog(openOptions);
      if (canceled || filePaths.length === 0) {
        return { success: false, code: 'CANCELLED' };
      }

      const baseDir = filePaths[0];
      const projectDirName = safeFileName(project.name || 'project');
      const projectDir = path.join(baseDir, projectDirName);
      // 直接使用 recursive mkdir（对已存在目录幂等），避免 existsSync 竞态。
      // Windows 上目录被其他程序占用（资源管理器/编辑器/杀软）时会抛 EPERM，
      // 需单独处理并给出可操作的提示。
      try {
        fs.mkdirSync(projectDir, { recursive: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'EPERM' || code === 'EACCES') {
          return {
            success: false,
            error: `无法创建目录 "${projectDir}"，该位置可能被其他程序占用（如资源管理器、编辑器或杀毒软件正在扫描）。请关闭相关程序后重试，或选择其他导出位置。`,
            code: 'DIR_LOCKED',
          };
        }
        throw error;
      }

      const usedNames = new Set<string>();
      let exported = 0;
      for (const doc of docs) {
        const content = readDocumentContent(doc.id);
        if (content === null) continue;
        const baseName = safeFileName(doc.title);
        let fileName = `${baseName}.md`;
        let suffix = 2;
        while (usedNames.has(fileName) || fs.existsSync(path.join(projectDir, fileName))) {
          fileName = `${baseName} (${suffix}).md`;
          suffix += 1;
        }
        usedNames.add(fileName);
        fs.writeFileSync(path.join(projectDir, fileName), content, 'utf-8');
        exported += 1;
      }

      if (exported === 0) {
        return { success: false, error: '没有可导出的文档内容' };
      }
      logger.info({ projectId, projectDir, exported }, '项目文档已导出');
      return { success: true, data: { dir: projectDir, count: exported } };
    } catch (error) {
      logger.error({ error, projectId }, '导出项目文档失败');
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

  // 设计覆盖度分析（支持单文档 docId 和项目级 projectId）
  ipcMain.handle('document:analyze-coverage', async (_event, raw) => {
    const result = validateIpcInput(
      z
        .object({
          id: z.string().min(1).optional(),
          projectId: z.string().min(1).optional(),
          genre: z.string().optional(),
          projectDescription: z.string().optional(),
          excludeDocIds: z.array(z.string()).optional(),
        })
        .refine((data) => data.id || data.projectId, {
          message: 'id 和 projectId 至少传一个',
        }),
      raw,
    );
    if (!result.success) return result;
    const { id, projectId, genre, projectDescription, excludeDocIds } = result.data;
    try {
      const framework = loadFramework();
      const detectedGenre =
        genre || (projectDescription ? detectGenre(projectDescription, framework) : undefined);

      // 分支1：项目级跨文档分析
      if (projectId) {
        let projectDocs = getProjectDocuments(projectId);
        // 排除指定文档（前端"排除文档"按钮，临时不持久化）
        if (excludeDocIds && excludeDocIds.length > 0) {
          const excludeSet = new Set(excludeDocIds);
          projectDocs = projectDocs.filter((d) => !excludeSet.has(d.id));
        }
        if (projectDocs.length === 0) {
          return {
            success: false,
            error: '项目下没有可分析的文档',
            code: 'NO_DOCS',
          };
        }
        const docs = projectDocs.map((d) => ({
          id: d.id,
          title: d.title,
          content: readDocumentContent(d.id) || '',
        }));
        const report = parseMultiDocCoverage(docs, framework, { genre: detectedGenre });
        return { success: true, data: report };
      }

      // 分支2：单文档分析（向后兼容）
      const doc = getDocumentById(id!);
      if (!doc) {
        return { success: false, error: '文档不存在', code: 'NOT_FOUND' };
      }
      const content = readDocumentContent(id!) || '';
      const report = parseDesignCoverage(content, framework, { genre: detectedGenre });
      return { success: true, data: report };
    } catch (error) {
      logger.error({ error, id, projectId }, '设计覆盖度分析失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });
};

export default registerDocumentIpc;
