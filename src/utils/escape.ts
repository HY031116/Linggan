/**
 * HTML 转义工具
 *
 * 设计说明：
 * - `escapeHtml` 只转义 `& < >`，适用于 HTML 文本上下文（如 `<span>${text}</span>`）
 * - `escapeHtmlAttr` 额外转义 `"` 和 `'`，适用于 HTML 属性上下文（如 `title="${text}"`、`value="${text}"`）
 *
 * 前端 `src/renderer/utils.js` 同名函数与本文件保持逻辑一致，
 * 此处独立实现是为了让后端/测试可引用纯 TS 版本（前端 JS 不参与 TS 编译）。
 */

/**
 * 转义 HTML 文本上下文中的特殊字符（& < >）
 */
export const escapeHtml = (text: unknown): string => {
  const str = text == null ? '' : String(text);
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
};

/**
 * 转义 HTML 属性上下文中的特殊字符（& < > " '）
 *
 * 用于 `title="..."`、`value="..."`、`onclick="..."` 等属性值。
 * 不转义 `"` 会导致属性边界被破坏，引发 XSS。
 */
export const escapeHtmlAttr = (text: unknown): string => {
  const str = text == null ? '' : String(text);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};
