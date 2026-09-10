import fs from 'fs';
import os from 'os';
import path from 'path';
import { query, queryOne, run } from '../db.js';
import { logger } from '../../utils/logger.js';
import { getStoragePaths } from '../../config/index.js';
import { generateId } from './id.js';
import { toErrorMessage } from '../../utils/error.js';
import {
  isIgnoredProjectFileDirectory,
  isSupportedProjectFileExtension,
  MAX_PROJECT_FILE_BYTES,
  normalizeProjectRelativePath,
} from './project-file-path.js';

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
  | { ok: true; project: Project; documentCount: number; projectFileCount: number }
  | { ok: false; error: string; code: string };

const IMPORT_SCAN_MAX_DEPTH = 5;
const IMPORT_SCAN_MAX_ENTRIES = 2_000;
const MAX_IMPORT_MARKDOWN_FILE_BYTES = 5 * 1024 * 1024;
const MAX_IMPORT_MARKDOWN_TOTAL_BYTES = 20 * 1024 * 1024;

export const getAllProjects = (): Project[] => {
  return query<Project>('SELECT * FROM projects ORDER BY last_opened_at DESC');
};

export const getProjectByName = (name: string): Project | null => {
  return queryOne<Project>('SELECT * FROM projects WHERE name = ?', [name]);
};

export const getProjectById = (id: string): Project | null => {
  return queryOne<Project>('SELECT * FROM projects WHERE id = ?', [id]);
};

const canonicalizeProjectRoot = (root: string): string => {
  let resolved = path.resolve(root);
  const missingSegments: string[] = [];
  let existingAncestor = resolved;
  while (!fs.existsSync(existingAncestor)) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) break;
    missingSegments.unshift(path.basename(existingAncestor));
    existingAncestor = parent;
  }
  try {
    resolved = path.resolve(fs.realpathSync.native(existingAncestor), ...missingSegments);
  } catch {
    // Keep the resolved lexical path when a missing or inaccessible ancestor cannot be canonicalized.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

const isSameOrNestedRoot = (parentRoot: string, candidateRoot: string): boolean => {
  const relative = path.relative(parentRoot, candidateRoot);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
};

const rootsOverlap = (left: string, right: string): boolean => {
  const canonicalLeft = canonicalizeProjectRoot(left);
  const canonicalRight = canonicalizeProjectRoot(right);
  return (
    isSameOrNestedRoot(canonicalLeft, canonicalRight) ||
    isSameOrNestedRoot(canonicalRight, canonicalLeft)
  );
};

const isOverlyBroadProjectRoot = (candidateRoot: string): boolean => {
  const canonicalCandidate = canonicalizeProjectRoot(candidateRoot);
  const filesystemRoot = canonicalizeProjectRoot(path.parse(path.resolve(candidateRoot)).root);
  if (canonicalCandidate === filesystemRoot) return true;

  const broadDescendants = [os.homedir(), os.tmpdir()]
    .filter(Boolean)
    .map((root) => canonicalizeProjectRoot(root));
  if (broadDescendants.some((root) => isSameOrNestedRoot(canonicalCandidate, root))) {
    return true;
  }

  const homeRoot = os.homedir();
  if (!homeRoot) return false;
  const commonUserRoots = ['Desktop', 'Documents', 'Downloads'].map((directory) =>
    canonicalizeProjectRoot(path.join(homeRoot, directory)),
  );
  return commonUserRoots.includes(canonicalCandidate);
};

export const getEffectiveProjectRoot = (project: Pick<Project, 'id' | 'docs_dir'>): string =>
  project.docs_dir?.trim()
    ? path.resolve(project.docs_dir.trim())
    : path.resolve(getStoragePaths().docs_dir, project.id);

export const validateProjectRootIsolationSnapshot = (
  candidateRoot: string,
  projects: ReadonlyArray<Pick<Project, 'id' | 'docs_dir'>>,
  dataRoot: string,
  excludedProjectId?: string,
  customRoot = true,
): { ok: true } | { ok: false; error: string; code: string } => {
  const resolvedCandidate = path.resolve(candidateRoot);
  if (customRoot) {
    if (isOverlyBroadProjectRoot(resolvedCandidate)) {
      return {
        ok: false,
        error: '项目目录范围过大，请选择专门用于该项目的子文件夹。',
        code: 'PROJECT_ROOT_TOO_BROAD',
      };
    }

    const resolvedDataRoot = path.resolve(dataRoot);
    const defaultProjectsRoot = path.join(resolvedDataRoot, 'projects');
    const protectedRoots = [
      defaultProjectsRoot,
      path.join(resolvedDataRoot, 'indexes'),
      path.join(resolvedDataRoot, 'logs'),
      path.join(resolvedDataRoot, 'models'),
      path.join(resolvedDataRoot, 'backups'),
      path.join(resolvedDataRoot, 'exports'),
    ];
    const candidateContainsDataRoot = isSameOrNestedRoot(
      canonicalizeProjectRoot(resolvedCandidate),
      canonicalizeProjectRoot(resolvedDataRoot),
    );
    if (
      candidateContainsDataRoot ||
      protectedRoots.some((root) => rootsOverlap(resolvedCandidate, root))
    ) {
      return {
        ok: false,
        error: '项目目录不能包含或占用灵感的数据、备份、索引、日志或默认项目目录。',
        code: 'PROJECT_ROOT_RESERVED',
      };
    }
  }

  const conflictingProject = projects.find(
    (project) =>
      project.id !== excludedProjectId &&
      rootsOverlap(
        resolvedCandidate,
        project.docs_dir?.trim()
          ? path.resolve(project.docs_dir.trim())
          : path.resolve(dataRoot, 'projects', project.id),
      ),
  );
  if (conflictingProject) {
    return {
      ok: false,
      error: '项目目录不能与另一个项目的目录相同、互为父目录或通过目录联接指向重叠位置。',
      code: 'PROJECT_ROOT_OVERLAP',
    };
  }
  return { ok: true };
};

export const validateProjectRootIsolation = (
  candidateRoot: string,
  excludedProjectId?: string,
  customRoot = true,
): { ok: true } | { ok: false; error: string; code: string } =>
  validateProjectRootIsolationSnapshot(
    candidateRoot,
    getAllProjects(),
    path.dirname(getStoragePaths().db_path),
    excludedProjectId,
    customRoot,
  );

const readBoundedMarkdownFile = (
  filePath: string,
  remainingTotalBytes: number,
): { content: string; bytes: number } => {
  const pathStat = fs.lstatSync(filePath);
  if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
    throw new Error('Markdown 路径不是普通文件');
  }
  if (pathStat.nlink > 1) {
    throw new Error('Markdown 文件存在硬链接，无法确认其唯一归属');
  }
  const noFollowFlag =
    process.platform === 'win32'
      ? 0
      : ((fs.constants as typeof fs.constants & { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);
  const handle = fs.openSync(filePath, fs.constants.O_RDONLY | noFollowFlag);
  try {
    const stat = fs.fstatSync(handle);
    if (
      !stat.isFile() ||
      stat.nlink > 1 ||
      stat.dev !== pathStat.dev ||
      stat.ino !== pathStat.ino
    ) {
      throw new Error('Markdown 文件在导入前发生变化，或不是独占的普通文件');
    }
    const allowedBytes = Math.min(MAX_IMPORT_MARKDOWN_FILE_BYTES, remainingTotalBytes);
    if (stat.size > allowedBytes) {
      throw new Error(
        stat.size > MAX_IMPORT_MARKDOWN_FILE_BYTES
          ? `单个 Markdown 文件超过 ${MAX_IMPORT_MARKDOWN_FILE_BYTES / 1024 / 1024} MB 上限`
          : `Markdown 文件总量超过 ${MAX_IMPORT_MARKDOWN_TOTAL_BYTES / 1024 / 1024} MB 上限`,
      );
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = fs.readSync(handle, buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const probe = Buffer.alloc(1);
    if (offset !== stat.size || fs.readSync(handle, probe, 0, 1, offset) > 0) {
      throw new Error('Markdown 文件在导入时发生变化，请重试');
    }
    const finalDescriptorStat = fs.fstatSync(handle);
    const finalPathStat = fs.lstatSync(filePath);
    if (
      finalPathStat.isSymbolicLink() ||
      finalDescriptorStat.dev !== stat.dev ||
      finalDescriptorStat.ino !== stat.ino ||
      finalPathStat.dev !== stat.dev ||
      finalPathStat.ino !== stat.ino ||
      finalDescriptorStat.size !== stat.size ||
      finalDescriptorStat.mtimeMs !== stat.mtimeMs ||
      finalDescriptorStat.ctimeMs !== stat.ctimeMs
    ) {
      throw new Error('Markdown 文件在导入过程中发生变化，请重试');
    }
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      throw new Error('Markdown 文件不是有效的 UTF-8 文本');
    }
    return { content, bytes: buffer.length };
  } finally {
    fs.closeSync(handle);
  }
};

const normalizeDocsDir = (docsDir: string): string => {
  return path.resolve(docsDir.trim());
};

const validateDocsDir = (
  docsDir: string,
  projectId: string,
): { ok: true; dir: string } | { ok: false; error: string; code: string } => {
  const trimmed = docsDir.trim();
  if (!trimmed) {
    const isolation = validateProjectRootIsolation(
      path.join(getStoragePaths().docs_dir, projectId),
      projectId,
      false,
    );
    return isolation.ok ? { ok: true, dir: '' } : isolation;
  }

  if (!path.isAbsolute(trimmed)) {
    return {
      ok: false,
      error: '文档存放位置必须是绝对路径，请通过"选择文件夹"按钮选择。',
      code: 'DOCS_DIR_NOT_ABSOLUTE',
    };
  }

  const normalized = normalizeDocsDir(trimmed);

  const isolation = validateProjectRootIsolation(normalized, projectId, true);
  if (!isolation.ok) return isolation;

  try {
    fs.mkdirSync(normalized, { recursive: true });
    if (fs.lstatSync(normalized).isSymbolicLink()) {
      return {
        ok: false,
        error: '项目根目录不能是符号链接或目录联接，请选择真实目录。',
        code: 'SYMLINK_REJECTED',
      };
    }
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
  const id = generateId('proj');
  const dirCheck = validateDocsDir(docsDir, id);
  if (!dirCheck.ok) {
    return { ok: false, error: dirCheck.error, code: dirCheck.code };
  }
  const normalizedDocsDir = dirCheck.dir;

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

const isContainedPath = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
};

const isAccessibleStructuredImportFile = (
  rootDir: string,
  absolutePath: string,
  pathStat: fs.Stats,
): boolean => {
  if (!pathStat.isFile() || pathStat.size > MAX_PROJECT_FILE_BYTES || pathStat.nlink > 1) {
    return false;
  }

  let relativePath: string;
  try {
    relativePath = normalizeProjectRelativePath(
      path.relative(rootDir, absolutePath).split(path.sep).join('/'),
    );
  } catch {
    return false;
  }
  if (!isSupportedProjectFileExtension(path.extname(relativePath))) return false;

  const normalizedTarget = path.resolve(rootDir, ...relativePath.split('/'));
  if (normalizedTarget !== path.resolve(absolutePath)) return false;

  const noFollowFlag =
    process.platform === 'win32'
      ? 0
      : ((fs.constants as typeof fs.constants & { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);
  let handle: number;
  try {
    handle = fs.openSync(absolutePath, fs.constants.O_RDONLY | noFollowFlag);
  } catch {
    return false;
  }
  try {
    const openedStat = fs.fstatSync(handle);
    if (
      !openedStat.isFile() ||
      openedStat.size > MAX_PROJECT_FILE_BYTES ||
      openedStat.nlink > 1 ||
      openedStat.dev !== pathStat.dev ||
      openedStat.ino !== pathStat.ino
    ) {
      return false;
    }
    const realRoot = fs.realpathSync.native(rootDir);
    const realTarget = fs.realpathSync.native(absolutePath);
    return isContainedPath(realRoot, realTarget);
  } catch {
    return false;
  } finally {
    fs.closeSync(handle);
  }
};

const scanProjectImportCandidates = (
  rootDir: string,
): { structuredFileCount: number; markdownFileNames: string[]; truncated: boolean } => {
  let count = 0;
  let visitedEntries = 0;
  let truncated = false;
  const markdownFileNames: string[] = [];
  const pendingDirectories: Array<{ directory: string; depth: number }> = [
    { directory: rootDir, depth: 0 },
  ];

  while (pendingDirectories.length > 0) {
    if (visitedEntries >= IMPORT_SCAN_MAX_ENTRIES) {
      truncated = true;
      break;
    }
    const { directory, depth } = pendingDirectories.shift()!;
    let directoryHandle: fs.Dir;
    try {
      directoryHandle = fs.opendirSync(directory);
    } catch (error) {
      if (depth === 0) throw error;
      truncated = true;
      continue;
    }
    try {
      let entry: fs.Dirent | null;
      while ((entry = directoryHandle.readSync())) {
        if (visitedEntries >= IMPORT_SCAN_MAX_ENTRIES) {
          truncated = true;
          break;
        }
        visitedEntries += 1;
        if (entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;

        const absolutePath = path.join(directory, entry.name);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(absolutePath);
        } catch {
          truncated = true;
          continue;
        }
        if (stat.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (!isIgnoredProjectFileDirectory(entry.name)) {
            if (depth >= IMPORT_SCAN_MAX_DEPTH) truncated = true;
            else pendingDirectories.push({ directory: absolutePath, depth: depth + 1 });
          }
          continue;
        }
        if (depth === 0 && entry.isFile() && path.extname(entry.name).toLowerCase() === '.md') {
          markdownFileNames.push(entry.name);
        }
        if (isAccessibleStructuredImportFile(rootDir, absolutePath, stat)) {
          count += 1;
        }
      }
    } finally {
      directoryHandle.closeSync();
    }
  }

  markdownFileNames.sort((left, right) => left.localeCompare(right, 'zh-CN'));
  return { structuredFileCount: count, markdownFileNames, truncated };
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
  try {
    const rootStat = fs.lstatSync(normalizedDir);
    if (rootStat.isSymbolicLink()) {
      return {
        ok: false,
        error: '项目根目录不能是符号链接或目录联接，请选择真实目录。',
        code: 'SYMLINK_REJECTED',
      };
    }
    if (!rootStat.isDirectory()) {
      return {
        ok: false,
        error: '所选路径不是目录，请选择包含项目文档或结构化文件的文件夹。',
        code: 'NOT_DIRECTORY',
      };
    }
  } catch (error) {
    return {
      ok: false,
      error: `无法读取项目目录：${toErrorMessage(error)}，请检查目录权限。`,
      code: 'DIR_NOT_READABLE',
    };
  }
  const isolation = validateProjectRootIsolation(normalizedDir, undefined, true);
  if (!isolation.ok) return isolation;

  let markdownFiles: string[];
  let projectFileCount: number;
  let projectFileScanTruncated = false;
  try {
    const scan = scanProjectImportCandidates(normalizedDir);
    markdownFiles = scan.markdownFileNames;
    projectFileCount = scan.structuredFileCount;
    projectFileScanTruncated = scan.truncated;
  } catch (error) {
    return {
      ok: false,
      error: `无法扫描项目文件：${toErrorMessage(error)}，请检查目录权限。`,
      code: 'DIR_NOT_READABLE',
    };
  }
  if (markdownFiles.length === 0 && projectFileCount === 0 && projectFileScanTruncated) {
    return {
      ok: false,
      error: '项目目录内容过多，安全扫描未能完成。请选择更聚焦的项目目录后重试。',
      code: 'SCAN_LIMIT',
    };
  }
  if (markdownFiles.length === 0 && projectFileCount === 0) {
    return {
      ok: false,
      error:
        '所选目录中没有 Markdown、JSON、NDJSON、JSONL、Excel、CSV、TSV 或 DOCX 文件，无法添加空项目。',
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
  const files: { title: string; filePath: string; content: string; wordCount: number }[] = [];
  let markdownBytes = 0;
  try {
    for (const fileName of markdownFiles) {
      const filePath = path.join(normalizedDir, fileName);
      const { content, bytes } = readBoundedMarkdownFile(
        filePath,
        MAX_IMPORT_MARKDOWN_TOTAL_BYTES - markdownBytes,
      );
      markdownBytes += bytes;
      files.push({
        title: path.basename(fileName, path.extname(fileName)),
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
    if (files.length > 0) {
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
    }
    logger.info(
      { projectId, projectName, documentCount: files.length, projectFileCount },
      '已有项目已导入',
    );
    return { ok: true, project, documentCount: files.length, projectFileCount };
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
