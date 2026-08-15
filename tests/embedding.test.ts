import { describe, it, expect } from 'vitest';
import { cosineSimilarity } from '../src/services/embedding.js';

/**
 * embedding.ts 现为 Worker 隔离版（模型加载/推理都在独立 Worker 内，避免拉高主进程内存）。
 * Worker 推理路径依赖真实模型文件（需联网/磁盘），不适合在单测里启动，故此处仅覆盖
 * 不依赖 Worker 的纯计算部分 cosineSimilarity。
 */
describe('cosineSimilarity', () => {
  it('向量维度不同返回 0', () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2])).toBe(0);
  });

  it('相同向量相似度为 1', () => {
    const v = [1, 0, 0, 0];
    expect(cosineSimilarity(v, v)).toBeCloseTo(1);
  });

  it('正交向量相似度为 0', () => {
    // 注意：cosineSimilarity 只算点积，未归一化；两个互不重叠的非零向量的点积为 0
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBe(0);
  });

  it('点积语义：方向一致且幅度正相关时取正值', () => {
    const a = [2, 0, 0];
    const b = [3, 0, 0];
    expect(cosineSimilarity(a, b)).toBeGreaterThan(0);
  });

  it('空数组返回 0（length 相等但无元素）', () => {
    expect(cosineSimilarity([], [])).toBe(0);
  });
});
