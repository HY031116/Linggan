import { query, queryOne, run } from '../db/index.js';
import { logger } from '../utils/logger.js';

export interface Project {
  id: string;
  name: string;
  description: string;
  feishu_folder_token: string | null;
  created_at: string;
  updated_at: string;
}

// 生成 UUID
const generateId = (): string => {
  return 'proj_' + Math.random().toString(36).substring(2, 15);
};

// 获取所有项目
export const getAllProjects = (): Project[] => {
  return query<Project>('SELECT * FROM projects ORDER BY created_at DESC');
};

// 根据名称获取项目
export const getProjectByName = (name: string): Project | null => {
  return queryOne<Project>('SELECT * FROM projects WHERE name = ?', [name]);
};

// 根据 ID 获取项目
export const getProjectById = (id: string): Project | null => {
  return queryOne<Project>('SELECT * FROM projects WHERE id = ?', [id]);
};

// 创建项目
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

// 删除项目
export const deleteProject = (id: string): boolean => {
  try {
    run('DELETE FROM projects WHERE id = ?', [id]);
    logger.info({ id }, '项目已删除');
    return true;
  } catch (error) {
    logger.error({ error, id }, '删除项目失败');
    return false;
  }
};

// 更新项目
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
    if (updates.feishu_folder_token !== undefined) {
      fields.push('feishu_folder_token = ?');
      values.push(updates.feishu_folder_token);
    }

    fields.push('updated_at = datetime(\"now\")');
    values.push(id);

    run(`UPDATE projects SET ${fields.join(', ')} WHERE id = ?`, values);
    logger.info({ id }, '项目已更新');
    return true;
  } catch (error) {
    logger.error({ error, id }, '更新项目失败');
    return false;
  }
};

export default {
  getAllProjects,
  getProjectByName,
  getProjectById,
  createProject,
  deleteProject,
  updateProject,
};
