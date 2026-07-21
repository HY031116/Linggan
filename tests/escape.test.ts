import { describe, it, expect } from 'vitest';
import { escapeHtml, escapeHtmlAttr } from '../src/utils/escape.js';

describe('escapeHtml — HTML 文本上下文转义', () => {
  it('转义 & < > 三个字符', () => {
    expect(escapeHtml('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d');
  });

  it('不转义 " 和 \'（文本上下文安全）', () => {
    expect(escapeHtml('"hello" \'world\'')).toBe('"hello" \'world\'');
  });

  it('非字符串输入安全降级为空字符串或字符串形式', () => {
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(123)).toBe('123');
    expect(escapeHtml(0)).toBe('0');
  });

  it('空字符串保持空', () => {
    expect(escapeHtml('')).toBe('');
  });

  it('连续特殊字符正确转义', () => {
    expect(escapeHtml('<<<>>>')).toBe('&lt;&lt;&lt;&gt;&gt;&gt;');
  });

  it('已转义字符串不会双重转义（& 仍会被处理）', () => {
    // 注：本函数不做幂等性保证，调用方需确保未转义输入
    expect(escapeHtml('a &amp; b')).toBe('a &amp;amp; b');
  });
});

describe('escapeHtmlAttr — HTML 属性上下文转义', () => {
  it('转义 & < > " \' 五个字符', () => {
    expect(escapeHtmlAttr('a & b < c > d "e" \'f\'')).toBe(
      'a &amp; b &lt; c &gt; d &quot;e&quot; &#39;f&#39;',
    );
  });

  it('XSS 关键场景：含 " 的字符串插入属性值不会破坏边界', () => {
    const malicious = 'x" onclick="alert(1)//';
    const escaped = escapeHtmlAttr(malicious);
    // 转义后所有 " 都变成 &quot;，无法破坏 HTML 属性边界
    expect(escaped).not.toContain('"');
    expect(escaped).toBe('x&quot; onclick=&quot;alert(1)//');
  });

  it('非字符串输入安全降级', () => {
    expect(escapeHtmlAttr(null)).toBe('');
    expect(escapeHtmlAttr(undefined)).toBe('');
    expect(escapeHtmlAttr(123)).toBe('123');
  });

  it('空字符串保持空', () => {
    expect(escapeHtmlAttr('')).toBe('');
  });

  it('反斜杠不转义（HTML 属性上下文中反斜杠非特殊字符）', () => {
    // JSON.stringify 输出含 \" 但 HTML 解析器不识别 \ 转义
    // 反斜杠留在属性值中是无害的（JS 字符串解析时才处理）
    expect(escapeHtmlAttr('a\\b')).toBe('a\\b');
  });

  it('与 escapeHtml 的差异：属性上下文必须用 escapeHtmlAttr', () => {
    const input = 'title with "quotes"';
    expect(escapeHtml(input)).toBe('title with "quotes"'); // 不安全用于属性
    expect(escapeHtmlAttr(input)).toBe('title with &quot;quotes&quot;'); // 安全用于属性
  });

  it('Unicode 字符保留（中英文混合）', () => {
    expect(escapeHtmlAttr('伤害值 "100" 点')).toBe('伤害值 &quot;100&quot; 点');
  });
});
