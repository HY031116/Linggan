import crypto from 'crypto';
import { query, run } from '../main/db.js';
import { embed, embedBatch, cosineSimilarity } from './embedding.js';
import { logger } from '../utils/logger.js';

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
 * 为文档生成 chunks 并写入数据库（先删旧后插新）
 */
export const indexDocument = async (
  docId: string,
  projectId: string,
  content: string
): Promise<void> => {
  // 删除旧 chunks
  run('DELETE FROM doc_chunks WHERE doc_id = ?', [docId]);

  const chunks = splitIntoChunks(content);
  if (chunks.length === 0) return;

  logger.debug({ docId, chunkCount: chunks.length }, '开始生成 embedding');

  try {
    const embeddings = await embedBatch(chunks);

    for (let i = 0; i < chunks.length; i++) {
      const id = 'chunk_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      const embeddingJson = JSON.stringify(embeddings[i]);
      run(
        `INSERT INTO doc_chunks (id, doc_id, project_id, content, embedding, position)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [id, docId, projectId, chunks[i], embeddingJson, i]
      );
    }

    logger.info({ docId, chunkCount: chunks.length }, '文档已索引');
  } catch (error) {
    logger.error({ error, docId }, '文档索引失败，跳过 embedding');
    // embedding 失败时仍写入无 embedding 的 chunks，关键词检索可用
    for (let i = 0; i < chunks.length; i++) {
      const id = 'chunk_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      run(
        `INSERT INTO doc_chunks (id, doc_id, project_id, content, embedding, position)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [id, docId, projectId, chunks[i], null, i]
      );
    }
  }
};

/**
 * 删除文档的所有 chunks
 */
export const removeDocumentChunks = (docId: string): void => {
  run('DELETE FROM doc_chunks WHERE doc_id = ?', [docId]);
  logger.debug({ docId }, '文档 chunks 已删除');
};

/**
 * 语义检索：向量相似度 + 关键词混合
 */
export const semanticSearch = async (
  projectId: string,
  queryText: string,
  topK: number = 5
): Promise<SearchResult[]> => {
  // 加载项目所有 chunks
  const chunks = query<DocChunk>(
    'SELECT * FROM doc_chunks WHERE project_id = ? ORDER BY doc_id, position',
    [projectId]
  );

  if (chunks.length === 0) return [];

  // 获取文档标题用于结果展示
  const { getDocumentById } = await import('../main/services/document.js');

  let queryEmbedding: number[] | null = null;
  try {
    queryEmbedding = await embed(queryText);
  } catch (error) {
    logger.warn({ error }, '查询 embedding 失败，退化为关键词检索');
  }

  const keywords = queryText.toLowerCase().split(/\s+/).filter(k => k.length > 0);

  const scored: SearchResult[] = chunks.map(chunk => {
    const embedding = chunk.embedding ? (JSON.parse(chunk.embedding) as number[]) : null;
    let score = 0;

    // 向量相似度（权重 0.8）
    if (queryEmbedding && embedding) {
      score += cosineSimilarity(queryEmbedding, embedding) * 0.8;
    }

    // 关键词匹配加分（权重 0.2）
    const contentLower = chunk.content.toLowerCase();
    for (const kw of keywords) {
      const matches = contentLower.split(kw).length - 1;
      score += matches * 0.02;
    }

    const doc = getDocumentById(chunk.doc_id);

    return {
      doc_id: chunk.doc_id,
      doc_title: doc?.title || '未知文档',
      content: chunk.content,
      score: Math.min(score, 1),
      position: chunk.position,
    };
  });

  scored.sort((a, b) => b.score - a.score);

  // 过滤掉 score 为 0 的结果
  return scored.filter(r => r.score > 0).slice(0, topK);
};

/**
 * 获取项目的已索引文档数（用于状态展示）
 */
export const getIndexedDocCount = (projectId: string): number => {
  const result = query<{ count: number }>(
    'SELECT COUNT(DISTINCT doc_id) as count FROM doc_chunks WHERE project_id = ?',
    [projectId]
  );
  return result[0]?.count || 0;
};

export default {
  splitIntoChunks,
  indexDocument,
  removeDocumentChunks,
  semanticSearch,
  getIndexedDocCount,
};
