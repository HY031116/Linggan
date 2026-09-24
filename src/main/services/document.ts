import fs from 'fs';
import path from 'path';
import { query, queryOne, run, withTransaction } from '../db.js';
import { publishDocumentFileTransaction } from '../document-file-transaction.js';
import { logger } from '../../utils/logger.js';
import { getStoragePaths } from '../../config/index.js';
import { scheduleDocumentIndexing, removeDocumentChunks } from '../../services/doc-chunks.js';
import { triggerSummaryExtraction, removeSummary } from '../../services/doc-summary.js';
import { invalidateProjectSummary } from '../../services/project-summary.js';
import { diffKeySettingsOnDocumentUpdate } from '../../services/key-settings.js';
import { generateId } from './id.js';
import { getProjectById } from './project.js';
export interface Document {
  id: string;
  project_id: string;
  title: string;
  template_id: string;
  file_path: string;
  created_at: string;
  updated_at: string;
  word_count: number;
}

export interface DocVersion {
  id: string;
  doc_id: string;
  content: string;
  word_count: number;
  reason: string;
  created_at: string;
}

export class DocumentPathConflictError extends Error {
  readonly code = 'DOCUMENT_PATH_CONFLICT';

  constructor(filePath: string) {
    super(`目标文档路径已存在，为保护原文件未执行写入：${path.basename(filePath)}`);
    this.name = 'DocumentPathConflictError';
  }
}

const MAX_VERSIONS_PER_DOC = 30;

const getProjectsDir = (): string => {
  return getStoragePaths().docs_dir;
};

const getProjectDocsDir = (projectId: string): string => {
  const project = getProjectById(projectId);
  const customDir = project?.docs_dir?.trim();
  if (customDir) {
    // 自定义目录可能因磁盘/迁移消失：失效时回退默认目录并清除配置。
    // 否则 createDocument 会在旧位置"复活"目录树（2026-08-29 D: 盘遗留同类问题）。
    if (fs.existsSync(customDir)) {
      return path.resolve(customDir);
    }
    logger.warn(
      { projectId, docsDir: customDir },
      '项目自定义文档目录不存在，已回退默认目录并清除配置',
    );
    run("UPDATE projects SET docs_dir = '' WHERE id = ?", [projectId]);
  }
  return path.join(getProjectsDir(), projectId);
};

/**
 * 解析文档文件的磁盘路径。
 *
 * DB 中的 file_path 是创建时的绝对路径。项目目录整体搬迁（如 D: 盘迁移到 E: 盘）后，
 * 存量绝对路径全部失效——读取/删除/改名时必须实时推导，不能信任存量路径
 * （2026-08-29 迁移后全库文档读不到、预览全部为空的根因）。
 *
 * 解析顺序：存量路径存在 > 当前目录推导存在（并回写 DB 自愈）> 返回存量路径（由调用方按缺失处理）。
 */
const resolveDocFilePath = (doc: Document): string => {
  if (doc.file_path && fs.existsSync(doc.file_path)) {
    return doc.file_path;
  }
  const safeTitle = doc.title.replace(/[<>:"/\\|?*]/g, '_');
  const derived = path.join(getProjectDocsDir(doc.project_id), `${safeTitle}.md`);
  if (fs.existsSync(derived)) {
    // 自愈：把搬迁后失效的存量路径改写为当前可用路径，后续读/删/改名保持一致
    run('UPDATE documents SET file_path = ? WHERE id = ?', [derived, doc.id]);
    logger.info({ id: doc.id, from: doc.file_path, to: derived }, '文档路径已自愈（目录迁移）');
    return derived;
  }
  return doc.file_path || derived;
};

const canonicalFilePath = (filePath: string): string => {
  const resolved = path.resolve(filePath);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    // 新目标尚不存在时按绝对规范化路径比较。
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
};

const isSameFilePath = (left: string, right: string): boolean =>
  canonicalFilePath(left) === canonicalFilePath(right);

const countWords = (text: string): number => {
  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const englishWords = (text.match(/[a-zA-Z]+/g) || []).length;
  return chineseChars + englishWords;
};

export const createDocument = (
  projectId: string,
  title: string,
  content: string,
  templateId: string = '',
  skipIndex: boolean = false,
  skipSnapshot: boolean = false,
): Document | null => {
  const id = generateId('doc');
  const docsDir = getProjectDocsDir(projectId);
  fs.mkdirSync(docsDir, { recursive: true });

  const safeTitle = title.replace(/[<>:"/\\|?*]/g, '_');
  const filePath = path.join(docsDir, `${safeTitle}.md`);
  const wordCount = countWords(content);
  let versionId: string | null = null;

  try {
    publishDocumentFileTransaction({
      docId: id,
      projectId,
      operation: 'create',
      newPath: filePath,
      content,
      commitDb: () => {
        run(
          'INSERT INTO documents (id, project_id, title, template_id, file_path, word_count) VALUES (?, ?, ?, ?, ?, ?)',
          [id, projectId, title, templateId, filePath, wordCount],
        );
        if (!skipSnapshot) versionId = insertVersionSnapshot(id, content, 'create');
      },
      rollbackDb: () => run('DELETE FROM documents WHERE id = ?', [id]),
    });
    if (versionId) pruneDocumentVersions(id);
  } catch (error) {
    if ((error as { code?: string }).code === 'DOCUMENT_PATH_CONFLICT') {
      throw new DocumentPathConflictError(filePath);
    }
    logger.error({ error, projectId, title }, '创建文档失败');
    return null;
  }

  logger.info({ id, projectId, title }, '文档已创建');
  if (!skipIndex) scheduleDocumentIndexing(id, projectId, content);
  if (!skipSnapshot) {
    triggerSummaryExtraction(id);
    invalidateProjectSummary(projectId);
  }
  return getDocumentById(id);
};

export const getDocumentById = (id: string): Document | null => {
  return queryOne<Document>('SELECT * FROM documents WHERE id = ?', [id]);
};

export const getProjectDocuments = (projectId: string): Document[] => {
  return query<Document>('SELECT * FROM documents WHERE project_id = ? ORDER BY updated_at DESC', [
    projectId,
  ]);
};

export const updateDocument = (
  id: string,
  title: string,
  content?: string | null,
  skipIndex: boolean = false,
  reason: string = 'manual_edit',
  skipSnapshot: boolean = false,
): string | null => {
  const doc = getDocumentById(id);
  if (!doc) return null;

  const oldContent = readDocumentContent(id) || '';
  const finalContent = content !== null && content !== undefined ? content : oldContent;
  const titleChanged = title !== doc.title;
  const contentChanged = finalContent !== oldContent;

  const docsDir = getProjectDocsDir(doc.project_id);
  if (!fs.existsSync(docsDir)) {
    fs.mkdirSync(docsDir, { recursive: true });
  }

  const safeTitle = title.replace(/[<>:"/\\|?*]/g, '_');
  const newPath = path.join(docsDir, `${safeTitle}.md`);
  const oldPath = resolveDocFilePath(doc);
  const sameDocumentPath = isSameFilePath(oldPath, newPath);
  if (
    fs.existsSync(oldPath) &&
    canonicalFilePath(path.dirname(oldPath)) !== canonicalFilePath(docsDir)
  ) {
    const error = new Error(
      '文档当前文件已不在项目文档目录内，为避免误删外部文件，请先修复项目文档路径。',
    );
    Object.assign(error, { code: 'DOCUMENT_PATH_OUTSIDE_PROJECT' });
    throw error;
  }

  if (fs.existsSync(newPath) && !sameDocumentPath) {
    throw new DocumentPathConflictError(newPath);
  }

  let versionId: string | null = null;
  const wordCount = countWords(finalContent);
  const shouldSnapshot = !skipSnapshot && (contentChanged || titleChanged);
  publishDocumentFileTransaction({
    docId: id,
    projectId: doc.project_id,
    operation: 'update',
    oldPath,
    newPath,
    content: finalContent,
    commitDb: () => {
      if (shouldSnapshot) versionId = insertVersionSnapshot(id, oldContent, reason);
      run(
        'UPDATE documents SET title = ?, file_path = ?, word_count = ?, updated_at = datetime("now") WHERE id = ?',
        [title, newPath, wordCount, id],
      );
    },
    rollbackDb: () => {
      run(
        'UPDATE documents SET title = ?, file_path = ?, word_count = ?, updated_at = ? WHERE id = ?',
        [doc.title, doc.file_path, doc.word_count, doc.updated_at, id],
      );
      if (versionId) run('DELETE FROM doc_versions WHERE id = ?', [versionId]);
    },
  });
  if (versionId) pruneDocumentVersions(id);

  logger.info({ id, title, reason, titleChanged, contentChanged }, '文档已更新');

  if (!skipIndex) {
    scheduleDocumentIndexing(id, doc.project_id, finalContent);
  }

  // 内容有变更时，异步重新提取摘要（用于跨文档一致性约束）
  // 注意：不能用 versionId 作为判断条件，因为流式生成的最终 update 会 skipSnapshot=true
  // 此时 versionId=null 但内容确实变了，仍需提取摘要
  if (contentChanged) {
    triggerSummaryExtraction(id, versionId);
    // 内容变更导致项目总览过期，失效缓存（下次 getProjectSummary 返回 null）
    invalidateProjectSummary(doc.project_id);
  }

  // 内容变更时，diff KeySettings 标记子文档待同步
  // 触发条件：contentChanged，与摘要提取同条件
  // 影响：将旧值在新内容中消失的设定，写入 document_sync_status 表
  // 前端通过 onSyncStatusChanged 事件感知并显示待同步徽标
  if (contentChanged) {
    try {
      diffKeySettingsOnDocumentUpdate(id, oldContent, finalContent);
    } catch (error) {
      // diff 失败不影响文档更新主流程
      logger.warn({ error, id }, 'KeySettings diff 标记待同步失败');
    }
  }

  return versionId || 'no_change';
};

const insertVersionSnapshot = (docId: string, content: string, reason: string): string => {
  const versionId = generateId('ver');
  const wordCount = countWords(content);
  run('INSERT INTO doc_versions (id, doc_id, content, word_count, reason) VALUES (?, ?, ?, ?, ?)', [
    versionId,
    docId,
    content,
    wordCount,
    reason,
  ]);
  return versionId;
};

const pruneDocumentVersions = (docId: string): void => {
  try {
    const existingVersions = query<{ id: string; created_at: string }>(
      'SELECT id, created_at FROM doc_versions WHERE doc_id = ? ORDER BY created_at DESC, rowid DESC',
      [docId],
    );
    if (existingVersions.length > MAX_VERSIONS_PER_DOC) {
      withTransaction(() => {
        for (const version of existingVersions.slice(MAX_VERSIONS_PER_DOC)) {
          run('DELETE FROM doc_versions WHERE id = ?', [version.id]);
        }
      });
    }
  } catch (error) {
    // Version retention must not turn a successfully committed document write into a false failure.
    logger.warn({ error, docId }, '清理旧文档版本失败');
  }
};

export const createVersionSnapshot = (
  docId: string,
  content: string,
  reason: string = 'manual_edit',
): string | null => {
  try {
    const versionId = insertVersionSnapshot(docId, content, reason);
    pruneDocumentVersions(docId);
    logger.debug({ docId, versionId, reason }, '版本快照已创建');
    return versionId;
  } catch (error) {
    logger.error({ error, docId }, '创建版本快照失败');
    return null;
  }
};

export const getDocumentVersions = (docId: string): DocVersion[] => {
  return query<DocVersion>(
    'SELECT id, doc_id, content, word_count, reason, created_at FROM doc_versions WHERE doc_id = ? ORDER BY created_at DESC, rowid DESC',
    [docId],
  );
};

export const getVersionById = (versionId: string): DocVersion | null => {
  return queryOne<DocVersion>('SELECT * FROM doc_versions WHERE id = ?', [versionId]);
};

export const rollbackToVersion = (versionId: string): boolean => {
  const version = getVersionById(versionId);
  if (!version) return false;

  const doc = getDocumentById(version.doc_id);
  if (!doc) return false;

  const result = updateDocument(doc.id, doc.title, version.content, false, 'rollback');
  return result !== null;
};

export const deleteDocument = (id: string): boolean => {
  const doc = getDocumentById(id);
  if (!doc) return false;

  const filePath = resolveDocFilePath(doc);
  if (fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch (e) {
      logger.warn({ path: filePath }, '删除文档文件失败');
    }
  }

  run('DELETE FROM documents WHERE id = ?', [id]);
  removeDocumentChunks(id);
  removeSummary(id);
  // 文档删除导致项目总览过期，失效缓存
  invalidateProjectSummary(doc.project_id);
  logger.info({ id }, '文档已删除');
  return true;
};

export const readDocumentContent = (id: string): string | null => {
  const doc = getDocumentById(id);
  if (!doc) return null;

  const filePath = resolveDocFilePath(doc);
  if (!filePath || !fs.existsSync(filePath)) {
    logger.warn({ path: filePath, id }, '文档文件不存在');
    return null;
  }

  return fs.readFileSync(filePath, 'utf-8');
};

export default {
  createDocument,
  getDocumentById,
  getProjectDocuments,
  updateDocument,
  deleteDocument,
  readDocumentContent,
  createVersionSnapshot,
  getDocumentVersions,
  getVersionById,
  rollbackToVersion,
};
