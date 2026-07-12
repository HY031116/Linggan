import { describe, it, expect } from 'vitest';
import {
  markdownToNormalizedText,
  normalizeForSearch,
  findSourceEnd,
  findInNormalized,
} from '../src/main/services/selection-edit-matcher.js';

describe('markdownToNormalizedText', () => {
  it('应剥离标题井号', () => {
    const { text } = markdownToNormalizedText('## 标题\n内容');
    expect(text).toBe('标题 内容');
  });

  it('应剥离列表标记', () => {
    const { text } = markdownToNormalizedText('- 项目一\n- 项目二\n1. 有序列表');
    expect(text).toBe('项目一 项目二 有序列表');
  });

  it('应剥离引用标记', () => {
    const { text } = markdownToNormalizedText('> 引用内容');
    expect(text).toBe('引用内容');
  });

  it('应剥离强调符号', () => {
    const { text } = markdownToNormalizedText('**粗体**和*斜体*');
    expect(text).toBe('粗体和斜体');
  });

  it('应剥离链接URL保留文本', () => {
    const { text } = markdownToNormalizedText('[链接文字](https://example.com)');
    expect(text).toBe('链接文字');
  });

  it('应处理代码块', () => {
    const md = '```js\nconst x = 1;\n```\n正文';
    const { text } = markdownToNormalizedText(md);
    expect(text).toContain('const x = 1');
    expect(text).toContain('正文');
  });

  it('应压缩连续空白', () => {
    const { text } = markdownToNormalizedText('第一行\n\n\n  第二行');
    expect(text).toBe('第一行 第二行');
  });

  it('map数组长度应与text长度一致', () => {
    const md = '# 标题\n- 列表\n**粗体**';
    const { text, map } = markdownToNormalizedText(md);
    expect(text.length).toBe(map.length);
  });
});

describe('normalizeForSearch', () => {
  it('应压缩连续空白为单个空格', () => {
    expect(normalizeForSearch('a   b\n\n\nc')).toBe('a b c');
  });

  it('应trim首尾空白', () => {
    expect(normalizeForSearch('  hello  ')).toBe('hello');
  });
});

describe('findSourceEnd', () => {
  it('应在归一化后找到匹配位置', () => {
    const content = '## 标题\n\n要查找的文本在这里';
    const end = findSourceEnd(content, 0, '要查找的文本', 100);
    expect(end).toBeGreaterThan(0);
  });

  it('应通过直接匹配找到位置', () => {
    const content = '这是纯文本没有任何格式';
    const end = findSourceEnd(content, 0, '纯文本', 100);
    expect(end).toBe(content.indexOf('纯文本') + '纯文本'.length);
  });

  it('找不到时应在合理范围内fallback', () => {
    const content = '短文本';
    const end = findSourceEnd(content, 0, '不存在的长文本内容', 100);
    expect(end).toBeLessThanOrEqual(content.length + 10);
  });
});

describe('findInNormalized', () => {
  it('三锚点应精确匹配', () => {
    const normalized = '前文内容 选中文本 后文内容';
    const result = findInNormalized(normalized, '前文内容', '选中文本', '后文内容');
    expect(result).not.toBeNull();
    expect(result!.start).toBe('前文内容 '.length);
    expect(result!.end).toBe(result!.start + '选中文本'.length);
  });

  it('双锚点（前缀）应匹配', () => {
    const normalized = '前文锚点 选中文本 后文';
    const result = findInNormalized(normalized, '前文锚点', '选中文本', '');
    expect(result).not.toBeNull();
  });

  it('唯一精确匹配应成功', () => {
    const normalized = '这是一段唯一的文本';
    const result = findInNormalized(normalized, '', '一段唯一', '');
    expect(result).not.toBeNull();
    expect(result!.start).toBe(2);
  });

  it('无匹配时返回null', () => {
    const result = findInNormalized('完全不同的文本', '前缀', '不存在的文本', '后缀');
    expect(result).toBeNull();
  });
});
