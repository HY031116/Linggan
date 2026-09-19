import { IpcMain, shell } from 'electron';
import fs from 'node:fs';
import { z } from 'zod';
import {
  getAllProjects,
  getProjectById,
  getEffectiveProjectRoot,
  getProjectByName,
  createProject as createProjectService,
  importProject as importProjectService,
  updateProject as updateProjectService,
  deleteProject as deleteProjectService,
  updateLastOpened,
  Project,
} from '../services/project.js';
import { logger } from '../../utils/logger.js';
import { toErrorMessage } from '../../utils/error.js';
import { validateIpcInput } from './validate.js';
import { pickDirectory } from './dialog-helper.js';
import { removeProjectConversationStates } from './conversation-state.js';
import { getProjectSummary, extractProjectSummary } from '../../services/project-summary.js';
import { listProjectImages } from '../../services/project-image.js';
import { getMainWebContents } from '../main.js';

let currentProjectId: string | null = null;

/**
 * 推送事件到渲染进程；窗口未就绪时安全跳过
 */
const emit = (channel: string, payload: unknown): void => {
  const wc = getMainWebContents();
  if (!wc || wc.isDestroyed()) return;
  wc.send(channel, payload);
};

export const registerProjectIpc = (ipcMain: IpcMain) => {
  ipcMain.handle('project:open-directory', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const project = getProjectById(result.data.id);
      if (!project) return { success: false, error: '项目不存在', code: 'NOT_FOUND' };
      const directory = getEffectiveProjectRoot(project);
      if (!fs.existsSync(directory) && !project.docs_dir?.trim())
        fs.mkdirSync(directory, { recursive: true });
      if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
        return { success: false, error: '项目目录不存在，请检查项目的存放位置', code: 'NOT_FOUND' };
      }
      const error = await shell.openPath(directory);
      if (error) return { success: false, error: '无法打开项目目录：' + error };
      return { success: true };
    } catch (error) {
      logger.error({ error }, '打开项目资源目录失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });
  ipcMain.handle('project:list', async () => {
    try {
      const projects = getAllProjects();
      const projectsWithCurrent = projects.map((p) => ({
        ...p,
        isCurrent: p.id === currentProjectId,
      }));
      return { success: true, data: projectsWithCurrent };
    } catch (error) {
      logger.error(
        {
          error,
          errorMessage: toErrorMessage(error),
          errorStack: error instanceof Error ? error.stack : undefined,
        },
        '获取项目列表失败',
      );
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('project:get', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { id } = result.data;
    try {
      const project = getProjectById(id);
      if (!project) {
        return { success: false, error: '项目不存在', code: 'NOT_FOUND' };
      }
      return { success: true, data: project };
    } catch (error) {
      logger.error({ error, id }, '获取项目失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('project:create', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        name: z.string().min(1),
        description: z.string().optional(),
        docsDir: z.string().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    const { name, description, docsDir } = result.data;
    try {
      if (!name || name.trim() === '') {
        return { success: false, error: '项目名称不能为空', code: 'VALIDATION_ERROR' };
      }
      const existing = getProjectByName(name.trim());
      if (existing) {
        return { success: false, error: '项目名称已存在', code: 'ALREADY_EXISTS' };
      }
      const createResult = createProjectService(name.trim(), description || '', docsDir || '');
      if (!createResult.ok) {
        return { success: false, error: createResult.error, code: createResult.code };
      }
      return { success: true, data: createResult.project };
    } catch (error) {
      logger.error({ error, name }, '创建项目失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('project:update', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        id: z.string().min(1),
        name: z.string().optional(),
        description: z.string().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    const { id, name, description } = result.data;
    try {
      const updates: Partial<Project> = {};
      if (name !== undefined) updates.name = name;
      if (description !== undefined) updates.description = description;
      const success = updateProjectService(id, updates);
      if (!success) {
        return { success: false, error: '更新项目失败' };
      }
      const project = getProjectById(id);
      return { success: true, data: project };
    } catch (error) {
      logger.error({ error, id }, '更新项目失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('project:import', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        docsDir: z.string().min(1),
        name: z.string().optional(),
        description: z.string().optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const imported = await importProjectService(
        result.data.docsDir,
        result.data.name,
        result.data.description || '',
      );
      if (!imported.ok) {
        return { success: false, error: imported.error, code: imported.code };
      }
      return {
        success: true,
        data: {
          project: imported.project,
          documentCount: imported.documentCount,
          projectFileCount: imported.projectFileCount,
        },
      };
    } catch (error) {
      logger.error({ error }, '导入已有项目失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('project:delete', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { id } = result.data;
    try {
      removeProjectConversationStates(id);
      const success = deleteProjectService(id);
      if (!success) {
        return { success: false, error: '删除项目失败' };
      }
      if (currentProjectId === id) {
        currentProjectId = null;
      }
      return { success: true, data: { deleted: true } };
    } catch (error) {
      logger.error({ error, id }, '删除项目失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('project:switch', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    const { id } = result.data;
    try {
      const project = getProjectById(id);
      if (!project) {
        return { success: false, error: '项目不存在', code: 'NOT_FOUND' };
      }
      currentProjectId = id;
      updateLastOpened(id);
      return { success: true, data: { projectId: id, projectName: project.name } };
    } catch (error) {
      logger.error({ error, id }, '切换项目失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('project:current', async () => {
    try {
      if (!currentProjectId) {
        return { success: true, data: null };
      }
      const project = getProjectById(currentProjectId);
      return { success: true, data: project };
    } catch (error) {
      return { success: false, error: toErrorMessage(error) };
    }
  });

  ipcMain.handle('project:pickDocsDir', async (_event, raw) => {
    const result = validateIpcInput(
      z
        .object({
          current: z.string().optional(),
        })
        .optional(),
      raw,
    );
    if (!result.success) return result;
    const current = result.data?.current;
    try {
      const picked = await pickDirectory(_event.sender, {
        title: '选择项目文档存放位置',
        current,
      });
      if (!picked.success) {
        return { success: false, code: picked.code, error: picked.error };
      }
      return { success: true, data: { path: picked.data.path } };
    } catch (error) {
      logger.error({ error }, '选择项目文档目录失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  // 列出项目 assets/ 根目录中的图片（供输入区"从项目图片选择"浮层使用）
  ipcMain.handle('project:list-images', async (_event, raw) => {
    const result = validateIpcInput(z.object({ projectId: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const images = listProjectImages(result.data.projectId);
      return { success: true, data: { images } };
    } catch (error) {
      logger.error({ error }, '列出项目图片失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  // 项目级总览摘要：读取缓存（不调 LLM），缓存过期或不存在返回 null
  ipcMain.handle('project:summary-get', async (_event, raw) => {
    const result = validateIpcInput(z.object({ project_id: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const summary = getProjectSummary(result.data.project_id);
      return { success: true, data: summary };
    } catch (error) {
      logger.error({ error }, '获取项目总览失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });

  // 项目级总览摘要：异步触发提取（调 LLM，立即返回，结果通过事件推送）
  ipcMain.handle('project:summary-extract', async (_event, raw) => {
    const result = validateIpcInput(z.object({ project_id: z.string().min(1) }), raw);
    if (!result.success) return result;
    const projectId = result.data.project_id;
    try {
      // 异步触发提取，立即返回（提取结果通过 project:summary-extracted 事件推送）
      extractProjectSummary(projectId)
        .then((summary) => {
          emit('project:summary-extracted', {
            projectId,
            success: summary !== null,
            summary,
          });
        })
        .catch((error) => {
          logger.error({ error, projectId }, '异步项目总览提取异常');
          emit('project:summary-extracted', {
            projectId,
            success: false,
            error: toErrorMessage(error),
          });
        });
      return { success: true, data: { triggered: true } };
    } catch (error) {
      logger.error({ error }, '触发项目总览提取失败');
      return { success: false, error: toErrorMessage(error) };
    }
  });
};

export const getCurrentProjectId = (): string | null => currentProjectId;

export default registerProjectIpc;
