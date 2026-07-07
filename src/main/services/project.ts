import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { query, queryOne, run } from '../db.js';
import { logger } from '../../utils/logger.js';
import { getStoragePaths } from '../../config/index.js';

export interface Project {
  id: string;
  name: string;
  description: string;
  created_at: string;
  updated_at: string;
  last_opened_at: string;
}

const generateId = (): string => {
  return 'proj_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
};

export const getAllProjects = (): Project[] => {
  return query<Project>('SELECT * FROM projects ORDER BY last_opened_at DESC');
};

export const getProjectByName = (name: string): Project | null => {
  return queryOne<Project>('SELECT * FROM projects WHERE name = ?', [name]);
};

export const getProjectById = (id: string): Project | null => {
  return queryOne<Project>('SELECT * FROM projects WHERE id = ?', [id]);
};

export const createProject = (name: string, description: string = ''): Project | null => {
  const id = generateId();

  try {
    run(
      'INSERT INTO projects (id, name, description) VALUES (?, ?, ?)',
      [id, name, description]
    );
    logger.info({ id, name }, '项目已创建');
    return getProjectById(id);
  } catch (error) {
    logger.error({ error, name }, '创建项目失败');
    return null;
  }
};

export const deleteProject = (id: string): boolean => {
  try {
    run('DELETE FROM projects WHERE id = ?', [id]);

    const projectsDir = getStoragePaths().docs_dir;
    const projectDir = path.resolve(projectsDir, id);
    const resolvedProjectsDir = path.resolve(projectsDir);
    if (projectDir.startsWith(resolvedProjectsDir + path.sep) && fs.existsSync(projectDir)) {
      try {
        fs.rmSync(projectDir, { recursive: true, force: true });
        logger.info({ id, projectDir }, '项目目录已删除');
      } catch (fsErr) {
        logger.warn({ error: fsErr, id, projectDir }, '删除项目目录失败，不影响DB删除结果');
      }
    }

    logger.info({ id }, '项目已删除');
    return true;
  } catch (error) {
    logger.error({ error, id }, '删除项目失败');
    return false;
  }
};

export const updateProject = (id: string, updates: Partial<Project>): boolean => {
  try {
    const fields: string[] = [];
    const values: any[] = [];

    if (updates.name !== undefined) {
      fields.push('name = ?');
      values.push(updates.name);
    }
    if (updates.description !== undefined) {
      fields.push('description = ?');
      values.push(updates.description);
    }

    fields.push('updated_at = datetime("now")');
    values.push(id);

    run(`UPDATE projects SET ${fields.join(', ')} WHERE id = ?`, values);
    logger.info({ id }, '项目已更新');
    return true;
  } catch (error) {
    logger.error({ error, id }, '更新项目失败');
    return false;
  }
};

export const updateLastOpened = (id: string): void => {
  try {
    run('UPDATE projects SET last_opened_at = datetime("now") WHERE id = ?', [id]);
  } catch (error) {
    logger.error({ error, id }, '更新最后打开时间失败');
  }
};

export default {
  getAllProjects,
  getProjectByName,
  getProjectById,
  createProject,
  deleteProject,
  updateProject,
  updateLastOpened,
};
