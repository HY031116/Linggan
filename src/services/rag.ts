import { query, queryOne, run } from '../db/index.js';
import { generateEmbedding, cosineSimilarity } from './embedding.js';
import { logger } from '../utils/logger.js';

export interface DocChunk {
  id: string;
  doc_id: string;
  project_id: string;
  content: string;
  embedding: string | null;
  position: number;
  created_at: string;
}

export interface SearchResult {
  chunk: DocChunk;
  score: number;
  doc_title?: string;
  doc_url?: string;
}

// 生成 UUID
const generateId = (): string => {
  return 'chunk_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
};

// 文档切片
export interface ChunkOptions {
  maxChars?: number;      // 每个切片的最大字符数
  overlapChars?: number;  // 相邻切片的重叠字符数
}

// 将文本按章节和段落切分
const splitText = (text: string, options: ChunkOptions = {}): string[] => {
  const { maxChars = 500, overlapChars = 50 } = options;

  const chunks: string[] = [];

  // 先按章节分割（## 标题）
  const sections = text.split(/(?=^#{1,3}\s)/gm);

  for (const section of sections) {
    const trimmed = section.trim();
    if (!trimmed) continue;

    // 如果单个章节就超过 maxChars，再按段落分割
    if (trimmed.length <= maxChars) {
      chunks.push(trimmed);
    } else {
      // 按段落分割（两个换行）
      const paragraphs = trimmed.split(/\n\s*\n/);

      let currentChunk = '';

      for (const paragraph of paragraphs) {
        const p = paragraph.trim();
        if (!p) continue;

        if (currentChunk.length + p.length + 2 <= maxChars) {
          currentChunk += (currentChunk ? '\n\n' : '') + p;
        } else {
          // 保存当前 chunk
          if (currentChunk) {
            chunks.push(currentChunk);
          }

          // 新 chunk 包含重叠部分
          const overlap = currentChunk.slice(-overlapChars);
          currentChunk = overlap + (overlap ? '\n\n' : '') + p;
        }
      }

      // 保存最后一个 chunk
      if (currentChunk) {
        chunks.push(currentChunk);
      }
    }
  }

  return chunks.filter((c) => c.trim().length > 0);
};

// 索引文档
export const indexDocument = async (
  docId: string,
  projectId: string,
  _title: string,
  content: string
): Promise<number> => {
  logger.info({ docId, projectId, contentLength: content.length }, '开始索引文档');

  // 先删除旧切片
  run('DELETE FROM doc_chunks WHERE doc_id = ?', [docId]);

  // 切片
  const chunks = splitText(content);

  // 生成 embedding 并存储
  let indexedCount = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunkContent = chunks[i];

    try {
      // 生成 embedding
      const embedding = await generateEmbedding(chunkContent);

      // 存储
      const chunkId = generateId();
      run(
        'INSERT INTO doc_chunks (id, doc_id, project_id, content, embedding, position) VALUES (?, ?, ?, ?, ?, ?)',
        [chunkId, docId, projectId, chunkContent, JSON.stringify(embedding), i]
      );

      indexedCount++;
    } catch (error) {
      logger.error({ error, chunkIndex: i }, '索引切片失败');
    }
  }

  logger.info({ docId, indexedCount }, '文档索引完成');
  return indexedCount;
};

// 搜索相关切片
export const searchChunks = async (
  projectId: string,
  queryText: string,
  topK: number = 5
): Promise<SearchResult[]> => {
  // 生成查询的 embedding
  const queryEmbedding = await generateEmbedding(queryText);

  // 从数据库获取项目的所有切片
  const chunks = query<DocChunk>(
    'SELECT * FROM doc_chunks WHERE project_id = ? ORDER BY position',
    [projectId]
  );

  if (chunks.length === 0) {
    return [];
  }

  // 计算相似度
  const results: SearchResult[] = [];

  for (const chunk of chunks) {
    if (!chunk.embedding) continue;

    try {
      const chunkEmbedding = JSON.parse(chunk.embedding) as number[];
      const score = cosineSimilarity(queryEmbedding, chunkEmbedding);

      if (score > 0.3) { // 相似度阈值
        results.push({
          chunk,
          score,
        });
      }
    } catch (error) {
      logger.error({ error, chunkId: chunk.id }, '计算相似度失败');
    }
  }

  // 按相似度排序
  results.sort((a, b) => b.score - a.score);

  // 获取文档信息
  for (const result of results) {
    const doc = queryOne<{ title: string }>('SELECT title FROM documents WHERE id = ?', [result.chunk.doc_id]);
    if (doc) {
      result.doc_title = doc.title;
    }
  }

  // 返回 Top K
  return results.slice(0, topK);
};

// 获取项目的切片总数
export const getChunkCount = (projectId: string): number => {
  const result = queryOne<{ count: number }>(
    'SELECT COUNT(*) as count FROM doc_chunks WHERE project_id = ?',
    [projectId]
  );
  return result?.count || 0;
};

// 删除文档的所有切片
export const deleteDocumentChunks = (docId: string): void => {
  run('DELETE FROM doc_chunks WHERE doc_id = ?', [docId]);
};

// 增量更新（只更新有变化的切片）
export const reindexDocument = async (
  docId: string,
  projectId: string,
  title: string,
  content: string
): Promise<number> => {
  // 简单的全量更新策略
  return indexDocument(docId, projectId, title, content);
};

export default {
  indexDocument,
  searchChunks,
  getChunkCount,
  deleteDocumentChunks,
  reindexDocument,
  splitText,
};
