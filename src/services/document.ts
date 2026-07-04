import fs from 'fs';
import path from 'path';
import { query, queryOne, run } from '../db/index.js';
import { logger } from '../utils/logger.js';
import { indexDocument, deleteDocumentChunks } from './rag.js';
import { getConfig } from '../config/index.js';

export interface Document {
  id: string;
  project_id: string;
  title: string;
  feishu_doc_token: string | null;
  local_path: string | null;
  version: number;
  updated_at: string;
}

// 生成 UUID
const generateId = (): string => {
  return 'doc_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
};

// 获取项目的文档目录
const getProjectDocsDir = (projectId: string): string => {
  const config = getConfig();
  return path.resolve(process.cwd(), config.storage.docs_dir, projectId);
};

// 创建文档
export const createDocument = (
  projectId: string,
  title: string,
  content: string,
  feishuDocToken?: string
): Document | null => {
  const id = generateId();

  // 确保目录存在
  const docsDir = getProjectDocsDir(projectId);
  if (!fs.existsSync(docsDir)) {
    fs.mkdirSync(docsDir, { recursive: true });
  }

  // 保存本地文件
  const safeTitle = title.replace(/[<>:"/\\|?*]/g, '_');
  const localPath = path.resolve(docsDir, `${safeTitle}.md`);
  fs.writeFileSync(localPath, content, 'utf-8');

  try {
    run(
      'INSERT INTO documents (id, project_id, title, feishu_doc_token, local_path) VALUES (?, ?, ?, ?, ?)',
      [id, projectId, title, feishuDocToken || null, localPath]
    );

    // 索引文档
    indexDocument(id, projectId, title, content).catch((err) => {
      logger.error({ err, docId: id }, '文档索引失败');
    });

    logger.info({ id, projectId, title }, '文档已创建');
    return getDocumentById(id);
  } catch (error) {
    logger.error({ error, projectId, title }, '创建文档失败');
    return null;
  }
};

// 根据 ID 获取文档
export const getDocumentById = (id: string): Document | null => {
  return queryOne<Document>('SELECT * FROM documents WHERE id = ?', [id]);
};

// 根据项目获取所有文档
export const getProjectDocuments = (projectId: string): Document[] => {
  return query<Document>(
    'SELECT * FROM documents WHERE project_id = ? ORDER BY updated_at DESC',
    [projectId]
  );
};

// 更新文档
export const updateDocument = (
  id: string,
  title: string,
  content: string
): boolean => {
  const doc = getDocumentById(id);
  if (!doc) return false;

  // 更新本地文件
  if (doc.local_path && fs.existsSync(doc.local_path)) {
    const safeTitle = title.replace(/[<>:"/\\|?*]/g, '_');
    const newPath = path.resolve(path.dirname(doc.local_path), `${safeTitle}.md`);

    fs.writeFileSync(newPath, content, 'utf-8');

    // 如果路径变了，删除旧文件
    if (newPath !== doc.local_path && fs.existsSync(doc.local_path)) {
      fs.unlinkSync(doc.local_path);
    }

    // 更新数据库
    run(
      'UPDATE documents SET title = ?, local_path = ?, version = version + 1, updated_at = datetime("now") WHERE id = ?',
      [title, newPath, id]
    );
  } else {
    run(
      'UPDATE documents SET title = ?, version = version + 1, updated_at = datetime("now") WHERE id = ?',
      [title, id]
    );
  }

  // 重新索引
  indexDocument(id, doc.project_id, title, content).catch((err) => {
    logger.error({ err, docId: id }, '文档索引失败');
  });

  logger.info({ id, title }, '文档已更新');
  return true;
};

// 删除文档
export const deleteDocument = (id: string): boolean => {
  const doc = getDocumentById(id);
  if (!doc) return false;

  // 删除本地文件
  if (doc.local_path && fs.existsSync(doc.local_path)) {
    fs.unlinkSync(doc.local_path);
  }

  // 删除索引
  deleteDocumentChunks(id);

  // 删除数据库记录
  run('DELETE FROM documents WHERE id = ?', [id]);

  logger.info({ id }, '文档已删除');
  return true;
};

// 读取文档内容
export const readDocumentContent = (id: string): string | null => {
  const doc = getDocumentById(id);
  if (!doc || !doc.local_path) return null;

  if (!fs.existsSync(doc.local_path)) {
    logger.warn({ path: doc.local_path }, '本地文件不存在');
    return null;
  }

  return fs.readFileSync(doc.local_path, 'utf-8');
};

// 从飞书文档同步
export const syncFromFeishu = async (
  id: string,
  feishuContent: string
): Promise<boolean> => {
  const doc = getDocumentById(id);
  if (!doc) return false;

  // 更新本地文件
  if (doc.local_path) {
    fs.writeFileSync(doc.local_path, feishuContent, 'utf-8');
  }

  // 更新版本
  run(
    'UPDATE documents SET version = version + 1, updated_at = datetime("now") WHERE id = ?',
    [id]
  );

  // 重新索引
  indexDocument(id, doc.project_id, doc.title, feishuContent).catch((err) => {
    logger.error({ err, docId: id }, '文档索引失败');
  });

  logger.info({ id }, '文档已从飞书同步');
  return true;
};

export default {
  createDocument,
  getDocumentById,
  getProjectDocuments,
  updateDocument,
  deleteDocument,
  readDocumentContent,
  syncFromFeishu,
};
