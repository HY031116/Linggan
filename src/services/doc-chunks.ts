import crypto from 'crypto';
import { query, run } from '../main/db.js';
import { embed, embedBatch, cosineSimilarity } from './embedding.js';
import { logger } from '../utils/logger.js';
import { trackBackgroundTask } from '../utils/background-tasks.js';

interface DocChunk {
  id: string;
  doc_id: string;
  project_id: string;
  content: string;
  embedding: string | null;
  position: number;
}

export interface SearchResult {
  doc_id: string;
  doc_title: string;
  content: string;
  score: number;
  position: number;
}

const MAX_CHUNK_SIZE = 500;
const MIN_CHUNK_SIZE = 50;
const EMBEDDING_CACHE_MAX = 500;

const embeddingCache = new Map<string, number[]>();

const getCachedEmbedding = (chunkId: string, json: string | null): number[] | null => {
  if (!json) return null;
  const cached = embeddingCache.get(chunkId);
  if (cached) return cached;
  try {
    const parsed = JSON.parse(json) as number[];
    if (embeddingCache.size >= EMBEDDING_CACHE_MAX) {
      const firstKey = embeddingCache.keys().next().value;
      if (firstKey !== undefined) embeddingCache.delete(firstKey);
    }
    embeddingCache.set(chunkId, parsed);
    return parsed;
  } catch {
    return null;
  }
};

const invalidateDocEmbeddingCache = (docId: string): void => {
  const chunks = query<{ id: string }>('SELECT id FROM doc_chunks WHERE doc_id = ?', [docId]);
  for (const c of chunks) {
    embeddingCache.delete(c.id);
  }
};

/**
 * 按 Markdown 标题切分文档，保留标题上下文
 */
export const splitIntoChunks = (content: string): string[] => {
  const lines = content.split('\n');
  const chunks: string[] = [];
  let currentChunk = '';
  let currentHeading = '';

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,3})\s+(.+)/);

    if (headingMatch) {
      if (currentChunk.trim().length >= MIN_CHUNK_SIZE) {
        chunks.push(currentChunk.trim());
      }
      currentHeading = headingMatch[2].trim();
      currentChunk = `${line}\n`;
    } else {
      currentChunk += line + '\n';
    }

    if (currentChunk.length >= MAX_CHUNK_SIZE) {
      chunks.push(currentChunk.trim());
      currentChunk = currentHeading ? `## ${currentHeading}\n` : '';
    }
  }

  if (currentChunk.trim().length >= MIN_CHUNK_SIZE) {
    chunks.push(currentChunk.trim());
  }

  return chunks;
};

/**
 * 为文档生成 chunks 并写入数据库（原子化：先生成所有 embeddings 再批量写入）
 */
export const indexDocument = async (
  docId: string,
  projectId: string,
  content: string,
): Promise<void> => {
  const chunks = splitIntoChunks(content);
  if (chunks.length === 0) {
    invalidateDocEmbeddingCache(docId);
    run('DELETE FROM doc_chunks WHERE doc_id = ?', [docId]);
    return;
  }

  logger.debug({ docId, chunkCount: chunks.length }, '开始生成 embedding');

  // 先生成所有 embeddings（不修改数据库）
  let embeddings: (number[] | null)[] = chunks.map(() => null);
  try {
    const vectors = await embedBatch(chunks);
    embeddings = vectors;
  } catch (error) {
    logger.error({ error, docId }, '文档 embedding 生成失败，将写入无 embedding 的 chunks');
  }

  // 原子化写入：先删旧后插新，一次性完成
  const insertId = 'chunk_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  invalidateDocEmbeddingCache(docId);
  run('DELETE FROM doc_chunks WHERE doc_id = ?', [docId]);

  for (let i = 0; i < chunks.length; i++) {
    const id = i === 0 ? insertId : 'chunk_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const embeddingJson = embeddings[i] ? JSON.stringify(embeddings[i]) : null;
    run(
      `INSERT INTO doc_chunks (id, doc_id, project_id, content, embedding, position)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, docId, projectId, chunks[i], embeddingJson, i],
    );
  }

  logger.info(
    { docId, chunkCount: chunks.length, hasEmbedding: embeddings[0] !== null },
    '文档已索引',
  );
};

/** 调度并追踪异步文档索引，便于测试在清理 DB 前 drain。 */
export const scheduleDocumentIndexing = (
  docId: string,
  projectId: string,
  content: string,
): void => {
  const task = indexDocument(docId, projectId, content).catch((error) => {
    logger.error({ error, docId }, '异步索引文档失败');
  });
  trackBackgroundTask(task);
};

/**
 * 删除文档的所有 chunks
 */
export const removeDocumentChunks = (docId: string): void => {
  invalidateDocEmbeddingCache(docId);
  run('DELETE FROM doc_chunks WHERE doc_id = ?', [docId]);
  logger.debug({ docId }, '文档 chunks 已删除');
};

/**
 * 语义检索：向量相似度 + 关键词混合
 */
export const semanticSearch = async (
  projectId: string,
  queryText: string,
  topK: number = 5,
): Promise<SearchResult[]> => {
  // 加载项目所有 chunks
  const chunks = query<DocChunk>(
    'SELECT * FROM doc_chunks WHERE project_id = ? ORDER BY doc_id, position',
    [projectId],
  );

  if (chunks.length === 0) return [];

  // 批量加载文档标题（消除 N+1 查询）
  const { getProjectDocuments } = await import('../main/services/document.js');
  const docs = getProjectDocuments(projectId);
  const docTitleMap = new Map<string, string>();
  for (const doc of docs) {
    docTitleMap.set(doc.id, doc.title);
  }

  let queryEmbedding: number[] | null = null;
  try {
    queryEmbedding = await embed(queryText);
  } catch (error) {
    logger.warn({ error }, '查询 embedding 失败，退化为关键词检索');
  }

  const keywords = queryText
    .toLowerCase()
    .split(/\s+/)
    .filter((k) => k.length > 0);

  const scored: SearchResult[] = chunks.map((chunk) => {
    const embedding = getCachedEmbedding(chunk.id, chunk.embedding);
    let score = 0;

    // 向量相似度（权重 0.8）
    if (queryEmbedding && embedding) {
      score += cosineSimilarity(queryEmbedding, embedding) * 0.8;
    }

    // 关键词匹配加分（权重 0.2，封顶防止单文档压倒）
    const contentLower = chunk.content.toLowerCase();
    let keywordScore = 0;
    for (const kw of keywords) {
      const matches = contentLower.split(kw).length - 1;
      keywordScore += matches * 0.02;
    }
    score += Math.min(keywordScore, 0.2);

    return {
      doc_id: chunk.doc_id,
      doc_title: docTitleMap.get(chunk.doc_id) || '未知文档',
      content: chunk.content,
      score: Math.min(score, 1),
      position: chunk.position,
    };
  });

  scored.sort((a, b) => b.score - a.score);

  // 过滤掉 score 为 0 的结果
  return scored.filter((r) => r.score > 0).slice(0, topK);
};

export default {
  splitIntoChunks,
  indexDocument,
  removeDocumentChunks,
  semanticSearch,
};
