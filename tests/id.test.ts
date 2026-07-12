import { describe, it, expect } from 'vitest';
import { generateId } from '../src/main/services/id.js';

describe('generateId', () => {
  it('应包含指定前缀', () => {
    const id = generateId('doc');
    expect(id.startsWith('doc_')).toBe(true);
  });

  it('应生成长度为 prefix + 1 + 16 = 21 的 ID', () => {
    const id = generateId('proj');
    // 格式：proj_ + 16位hex = 5 + 1 + 16 = 22
    expect(id.length).toBe('proj_'.length + 16);
  });

  it('每次应生成不同的ID', () => {
    const id1 = generateId('ver');
    const id2 = generateId('ver');
    expect(id1).not.toBe(id2);
  });

  it('应只包含hex字符和下划线', () => {
    const id = generateId('conv');
    const hexPart = id.split('_')[1];
    expect(hexPart).toMatch(/^[0-9a-f]{16}$/);
  });
});
