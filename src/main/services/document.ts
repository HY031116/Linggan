import fs from 'fs';
import path from 'path';
import { query, queryOne, run } from '../db.js';
import { logger } from '../../utils/logger.js';
import { getStoragePaths } from '../config.js';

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

const generateId = (): string => {
  return 'doc_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
};

const getProjectsDir = (): string => {
  return getStoragePaths().docs_dir;
};

const getProjectDocsDir = (projectId: string): string => {
  return path.join(getProjectsDir(), projectId);
};

const countWords = (text: string): number => {
  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const englishWords = (text.match(/[a-zA-Z]+/g) || []).length;
  return chineseChars + englishWords;
};

export const createDocument = (
  projectId: string,
  title: string,
  content: string,
  templateId: string = ''
): Document | null => {
  const id = generateId();
  const docsDir = getProjectDocsDir(projectId);

  if (!fs.existsSync(docsDir)) {
    fs.mkdirSync(docsDir, { recursive: true });
  }

  const safeTitle = title.replace(/[<>:"/\\|?*]/g, '_');
  const filePath = path.join(docsDir, `${safeTitle}.md`);
  fs.writeFileSync(filePath, content, 'utf-8');

  const wordCount = countWords(content);

  try {
    run(
      'INSERT INTO documents (id, project_id, title, template_id, file_path, word_count) VALUES (?, ?, ?, ?, ?, ?)',
      [id, projectId, title, templateId, filePath, wordCount]
    );
    logger.info({ id, projectId, title }, '文档已创建');
    return getDocumentById(id);
  } catch (error) {
    logger.error({ error, projectId, title }, '创建文档失败');
    return null;
  }
};

export const getDocumentById = (id: string): Document | null => {
  return queryOne<Document>('SELECT * FROM documents WHERE id = ?', [id]);
};

export const getProjectDocuments = (projectId: string): Document[] => {
  return query<Document>(
    'SELECT * FROM documents WHERE project_id = ? ORDER BY updated_at DESC',
    [projectId]
  );
};

export const updateDocument = (
  id: string,
  title: string,
  content: string
): boolean => {
  const doc = getDocumentById(id);
  if (!doc) return false;

  const docsDir = getProjectDocsDir(doc.project_id);
  if (!fs.existsSync(docsDir)) {
    fs.mkdirSync(docsDir, { recursive: true });
  }

  const safeTitle = title.replace(/[<>:"/\\|?*]/g, '_');
  const newPath = path.join(docsDir, `${safeTitle}.md`);

  fs.writeFileSync(newPath, content, 'utf-8');

  if (newPath !== doc.file_path && doc.file_path && fs.existsSync(doc.file_path)) {
    try {
      fs.unlinkSync(doc.file_path);
    } catch (e) {
      logger.warn({ oldPath: doc.file_path }, '删除旧文档文件失败');
    }
  }

  const wordCount = countWords(content);

  run(
    'UPDATE documents SET title = ?, file_path = ?, word_count = ?, updated_at = datetime("now") WHERE id = ?',
    [title, newPath, wordCount, id]
  );

  logger.info({ id, title }, '文档已更新');
  return true;
};

export const deleteDocument = (id: string): boolean => {
  const doc = getDocumentById(id);
  if (!doc) return false;

  if (doc.file_path && fs.existsSync(doc.file_path)) {
    try {
      fs.unlinkSync(doc.file_path);
    } catch (e) {
      logger.warn({ path: doc.file_path }, '删除文档文件失败');
    }
  }

  run('DELETE FROM documents WHERE id = ?', [id]);
  logger.info({ id }, '文档已删除');
  return true;
};

export const readDocumentContent = (id: string): string | null => {
  const doc = getDocumentById(id);
  if (!doc || !doc.file_path) return null;

  if (!fs.existsSync(doc.file_path)) {
    logger.warn({ path: doc.file_path }, '文档文件不存在');
    return null;
  }

  return fs.readFileSync(doc.file_path, 'utf-8');
};

export default {
  createDocument,
  getDocumentById,
  getProjectDocuments,
  updateDocument,
  deleteDocument,
  readDocumentContent,
};
