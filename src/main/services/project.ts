import fs from 'fs';
import path from 'path';
import { query, queryOne, run } from '../db.js';
import { logger } from '../../utils/logger.js';
import { getStoragePaths } from '../../config/index.js';
import { generateId } from './id.js';
import { toErrorMessage } from '../../utils/error.js';

export interface Project {
  id: string;
  name: string;
  description: string;
  docs_dir: string;
  created_at: string;
  updated_at: string;
  last_opened_at: string;
}

export type CreateProjectResult =
  { ok: true; project: Project } | { ok: false; error: string; code: string };

export type ImportProjectResult =
  | { ok: true; project: Project; documentCount: number }
  | { ok: false; error: string; code: string };

export const getAllProjects = (): Project[] => {
  return query<Project>('SELECT * FROM projects ORDER BY last_opened_at DESC');
};

export const getProjectByName = (name: string): Project | null => {
  return queryOne<Project>('SELECT * FROM projects WHERE name = ?', [name]);
};

export const getProjectById = (id: string): Project | null => {
  return queryOne<Project>('SELECT * FROM projects WHERE id = ?', [id]);
};

const normalizeDocsDir = (docsDir: string): string => {
  return path.resolve(docsDir.trim());
};

const validateDocsDir = (
  docsDir: string,
): { ok: true; dir: string } | { ok: false; error: string; code: string } => {
  const trimmed = docsDir.trim();
  if (!trimmed) return { ok: true, dir: '' };

  if (!path.isAbsolute(trimmed)) {
    return {
      ok: false,
      error: '文档存放位置必须是绝对路径，请通过"选择文件夹"按钮选择。',
      code: 'DOCS_DIR_NOT_ABSOLUTE',
    };
  }

  const normalized = normalizeDocsDir(trimmed);

  const conflict = queryOne<{ id: string }>(
    'SELECT id FROM projects WHERE LOWER(docs_dir) = LOWER(?)',
    [normalized],
  );
  if (conflict) {
    return {
      ok: false,
      error: '该目录已被其他项目占用，请选择其他位置。',
      code: 'DOCS_DIR_IN_USE',
    };
  }

  try {
    fs.mkdirSync(normalized, { recursive: true });
  } catch (e) {
    return {
      ok: false,
      error: `无法创建目录 "${normalized}"：${toErrorMessage(e)}`,
      code: 'DOCS_DIR_CREATE_FAILED',
    };
  }

  const probe = path.join(normalized, `.linggan-probe-${Date.now()}.tmp`);
  try {
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
  } catch (e) {
    return {
      ok: false,
      error: `目录 "${normalized}" 不可写：${toErrorMessage(e)}`,
      code: 'DOCS_DIR_NOT_WRITABLE',
    };
  }

  return { ok: true, dir: normalized };
};

export const createProject = (
  name: string,
  description: string = '',
  docsDir: string = '',
): CreateProjectResult => {
  const dirCheck = validateDocsDir(docsDir);
  if (!dirCheck.ok) {
    return { ok: false, error: dirCheck.error, code: dirCheck.code };
  }
  const normalizedDocsDir = dirCheck.dir;

  const id = generateId('proj');

  try {
    run('INSERT INTO projects (id, name, description, docs_dir) VALUES (?, ?, ?, ?)', [
      id,
      name,
      description,
      normalizedDocsDir,
    ]);
    logger.info({ id, name, docsDir: normalizedDocsDir }, '项目已创建');
    const project = getProjectById(id);
    if (!project) {
      return { ok: false, error: '创建项目失败', code: 'UNKNOWN' };
    }
    return { ok: true, project };
  } catch (error) {
    logger.error({ error, name }, '创建项目失败');
    return { ok: false, error: toErrorMessage(error), code: 'DB_ERROR' };
  }
};

const countWords = (text: string): number => {
  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const englishWords = (text.match(/[a-zA-Z]+/g) || []).length;
  return chineseChars + englishWords;
};

/** 将已有目录注册为项目，并登记目录第一层的 Markdown 文档。 */
export const importProject = async (
  docsDir: string,
  name?: string,
  description: string = '',
): Promise<ImportProjectResult> => {
  const trimmedDir = docsDir.trim();
  if (!trimmedDir || !path.isAbsolute(trimmedDir)) {
    return { ok: false, error: '请选择一个有效的绝对路径项目目录。', code: 'INVALID_DIR' };
  }

  const normalizedDir = path.resolve(trimmedDir);
  let entries: fs.Dirent[];
  try {
    if (!fs.statSync(normalizedDir).isDirectory()) {
      return {
        ok: false,
        error: '所选路径不是目录，请选择包含 Markdown 文档的项目文件夹。',
        code: 'NOT_DIRECTORY',
      };
    }
    entries = fs.readdirSync(normalizedDir, { withFileTypes: true });
  } catch (error) {
    return {
      ok: false,
      error: `无法读取项目目录：${toErrorMessage(error)}，请检查目录权限。`,
      code: 'DIR_NOT_READABLE',
    };
  }

  const markdownFiles = entries
    .filter((entry) => entry.isFile() && path.extname(entry.name).toLowerCase() === '.md')
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  if (markdownFiles.length === 0) {
    return {
      ok: false,
      error: '所选目录中没有 Markdown 文档，无法添加空项目。',
      code: 'NO_DOCUMENTS',
    };
  }

  const projectName = (name?.trim() || path.basename(normalizedDir)).trim();
  if (!projectName) {
    return {
      ok: false,
      error: '无法从目录名称得到项目名称，请手动填写项目名称。',
      code: 'INVALID_NAME',
    };
  }
  if (getProjectByName(projectName)) {
    return { ok: false, error: '项目名称已存在，请更换项目名称。', code: 'ALREADY_EXISTS' };
  }
  const conflict = queryOne<{ id: string }>(
    'SELECT id FROM projects WHERE LOWER(docs_dir) = LOWER(?)',
    [normalizedDir],
  );
  if (conflict) {
    return { ok: false, error: '该目录已经添加过项目，请选择其他目录。', code: 'DOCS_DIR_IN_USE' };
  }

  const files: { title: string; filePath: string; content: string; wordCount: number }[] = [];
  try {
    for (const entry of markdownFiles) {
      const filePath = path.join(normalizedDir, entry.name);
      const content = fs.readFileSync(filePath, 'utf-8');
      files.push({
        title: path.basename(entry.name, path.extname(entry.name)),
        filePath,
        content,
        wordCount: countWords(content),
      });
    }
  } catch (error) {
    return {
      ok: false,
      error: `无法读取文档：${toErrorMessage(error)}，请检查文件权限后重试。`,
      code: 'DOCUMENT_READ_FAILED',
    };
  }

  const projectId = generateId('proj');
  const documentIds: string[] = [];
  try {
    run('INSERT INTO projects (id, name, description, docs_dir) VALUES (?, ?, ?, ?)', [
      projectId,
      projectName,
      description,
      normalizedDir,
    ]);
    for (const file of files) {
      const documentId = generateId('doc');
      documentIds.push(documentId);
      run(
        'INSERT INTO documents (id, project_id, title, template_id, file_path, word_count) VALUES (?, ?, ?, ?, ?, ?)',
        [documentId, projectId, file.title, '', file.filePath, file.wordCount],
      );
      const versionId = generateId('ver');
      run(
        'INSERT INTO doc_versions (id, doc_id, content, word_count, reason) VALUES (?, ?, ?, ?, ?)',
        [versionId, documentId, file.content, file.wordCount, 'create'],
      );
    }
    const project = getProjectById(projectId);
    if (!project) throw new Error('导入后无法读取项目记录');
    const [{ indexDocument }, { triggerSummaryExtraction }, { invalidateProjectSummary }] =
      await Promise.all([
        import('../../services/doc-chunks.js'),
        import('../../services/doc-summary.js'),
        import('../../services/project-summary.js'),
      ]);
    invalidateProjectSummary(projectId);
    for (const [index, file] of files.entries()) {
      const documentId = documentIds[index];
      indexDocument(documentId, projectId, file.content).catch((error) =>
        logger.warn({ error, documentId }, '导入文档索引失败'),
      );
      triggerSummaryExtraction(documentId);
    }
    logger.info({ projectId, projectName, documentCount: files.length }, '已有项目已导入');
    return { ok: true, project, documentCount: files.length };
  } catch (error) {
    try {
      run('DELETE FROM projects WHERE id = ?', [projectId]);
    } catch (rollbackError) {
      logger.error({ error: rollbackError, projectId }, '导入项目失败后的回滚失败');
    }
    logger.error({ error, projectId, documentIds }, '导入已有项目失败');
    return {
      ok: false,
      error: `导入项目失败：${toErrorMessage(error)}，未创建项目记录。`,
      code: 'IMPORT_FAILED',
    };
  }
};

export const deleteProject = (id: string): boolean => {
  try {
    const project = getProjectById(id);

    run('DELETE FROM projects WHERE id = ?', [id]);

    // 仅在项目使用默认存储目录（docs_dir 为空）时，清理默认目录下的项目文件夹。
    // 自定义目录属于用户的文件系统，应用不越权删除。
    if (project && (!project.docs_dir || !project.docs_dir.trim())) {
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
    const values: unknown[] = [];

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
  importProject,
  deleteProject,
  updateProject,
  updateLastOpened,
};
