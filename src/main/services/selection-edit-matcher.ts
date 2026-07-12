/**
 * 选区编辑文本匹配器
 *
 * 从 chat.ts 抽取的纯函数，负责在 Markdown 源文件中定位用户选中的文本。
 * 这些函数不依赖任何闭包变量，可独立单元测试。
 *
 * 匹配策略（四级 fallback）：
 * 1. 三锚点（prefix + selected + suffix）精确匹配
 * 2. 双锚点（prefix + selected 或 selected + suffix）
 * 3. 唯一精确匹配
 * 4. 评分模糊匹配（多候选时按上下文相似度打分）
 */

/**
 * 将 Markdown 源文件归一化为纯文本，同时构建归一化位置→源文件位置的映射表。
 * 剥离标题井号、列表标记、引用标记、代码块围栏、链接 URL、强调符号等格式字符。
 */
export function markdownToNormalizedText(markdown: string): { text: string; map: number[] } {
  const result: string[] = [];
  const map: number[] = [];
  const len = markdown.length;
  let i = 0;
  let atLineStart = true;

  const isSpace = (ch: string) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

  const pushSpace = () => {
    if (result.length > 0 && result[result.length - 1] !== ' ') {
      result.push(' ');
      map.push(i);
    }
  };

  const skipWhitespace = () => {
    while (i < len && isSpace(markdown[i])) {
      if (markdown[i] === '\n' || markdown[i] === '\r') atLineStart = true;
      i++;
    }
  };

  while (i < len) {
    const ch = markdown[i];

    if (ch === '\n' || ch === '\r') {
      atLineStart = true;
      pushSpace();
      i++;
      while (i < len && isSpace(markdown[i])) {
        if (markdown[i] === '\n' || markdown[i] === '\r') atLineStart = true;
        i++;
      }
      continue;
    }

    if (atLineStart) {
      if (ch === '#') {
        while (i < len && markdown[i] === '#') i++;
        if (i < len && markdown[i] === ' ') i++;
        atLineStart = false;
        continue;
      }
      if (
        ch === '>' &&
        (i + 1 >= len ||
          markdown[i + 1] === ' ' ||
          markdown[i + 1] === '\n' ||
          markdown[i + 1] === '\r')
      ) {
        i++;
        if (i < len && markdown[i] === ' ') i++;
        continue;
      }
      if ((ch === '-' || ch === '*' || ch === '+') && i + 1 < len && markdown[i + 1] === ' ') {
        i += 2;
        atLineStart = false;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = i;
        while (j < len && /[0-9]/.test(markdown[j])) j++;
        if (j + 1 < len && markdown[j] === '.' && markdown[j + 1] === ' ') {
          i = j + 2;
          atLineStart = false;
          continue;
        }
      }
      if (ch === '-' && i + 2 < len) {
        let j = i;
        let dashCount = 0;
        while (j < len && markdown[j] === '-') {
          dashCount++;
          j++;
        }
        while (j < len && markdown[j] === ' ') j++;
        if (dashCount >= 3 && (j >= len || markdown[j] === '\n' || markdown[j] === '\r')) {
          while (i < len && markdown[i] !== '\n' && markdown[i] !== '\r') i++;
          if (i < len) i++;
          atLineStart = true;
          continue;
        }
      }
    }

    if (ch === ' ' || ch === '\t') {
      pushSpace();
      i++;
      skipWhitespace();
      continue;
    }

    if (ch === '`' && i + 2 < len && markdown.substring(i, i + 3) === '```') {
      i += 3;
      while (i < len && markdown[i] !== '\n' && markdown[i] !== '\r') i++;
      if (i < len) i++;
      atLineStart = true;
      while (i < len) {
        if (markdown[i] === '`' && i + 2 < len && markdown.substring(i, i + 3) === '```') {
          i += 3;
          while (i < len && markdown[i] !== '\n' && markdown[i] !== '\r') {
            i++;
          }
          if (i < len) i++;
          atLineStart = true;
          break;
        }
        if (markdown[i] === '\n' || markdown[i] === '\r') {
          pushSpace();
          atLineStart = true;
          i++;
          continue;
        }
        if (markdown[i] === ' ' || markdown[i] === '\t') {
          pushSpace();
          i++;
          while (i < len && (markdown[i] === ' ' || markdown[i] === '\t')) i++;
          continue;
        }
        result.push(markdown[i]);
        map.push(i);
        atLineStart = false;
        i++;
      }
      continue;
    }

    if (ch === '`') {
      i++;
      while (i < len && markdown[i] !== '`') {
        if (markdown[i] === '\n' || markdown[i] === '\r') {
          pushSpace();
          atLineStart = true;
          i++;
          continue;
        }
        if (markdown[i] === ' ' || markdown[i] === '\t') {
          pushSpace();
          i++;
          while (i < len && (markdown[i] === ' ' || markdown[i] === '\t')) i++;
          continue;
        }
        result.push(markdown[i]);
        map.push(i);
        atLineStart = false;
        i++;
      }
      if (i < len) i++;
      continue;
    }

    if (ch === '!' && i + 1 < len && markdown[i + 1] === '[') {
      i += 2;
      while (i < len && markdown[i] !== ']') {
        result.push(markdown[i]);
        map.push(i);
        atLineStart = false;
        i++;
      }
      if (i < len) i++;
      if (i < len && markdown[i] === '(') {
        i++;
        let depth = 1;
        while (i < len && depth > 0) {
          if (markdown[i] === '(') depth++;
          else if (markdown[i] === ')') depth--;
          i++;
        }
      }
      continue;
    }

    if (ch === '[') {
      i++;
      while (i < len && markdown[i] !== ']') {
        if (markdown[i] === '\n' || markdown[i] === '\r') {
          pushSpace();
          atLineStart = true;
          i++;
          continue;
        }
        if (markdown[i] === ' ' || markdown[i] === '\t') {
          pushSpace();
          i++;
          while (i < len && (markdown[i] === ' ' || markdown[i] === '\t')) i++;
          continue;
        }
        result.push(markdown[i]);
        map.push(i);
        atLineStart = false;
        i++;
      }
      if (i < len) i++;
      if (i < len && markdown[i] === '(') {
        i++;
        let depth = 1;
        while (i < len && depth > 0) {
          if (markdown[i] === '(') depth++;
          else if (markdown[i] === ')') depth--;
          i++;
        }
      }
      continue;
    }

    if ((ch === '*' || ch === '_') && i + 1 < len && markdown[i + 1] === ch) {
      i += 2;
      continue;
    }

    if (ch === '*' || ch === '_') {
      i++;
      continue;
    }

    if (ch === '~' && i + 1 < len && markdown[i + 1] === '~') {
      i += 2;
      continue;
    }

    result.push(ch);
    map.push(i);
    atLineStart = false;
    i++;
  }

  while (result.length > 0 && result[result.length - 1] === ' ') {
    result.pop();
    map.pop();
  }

  return { text: result.join(''), map };
}

/**
 * 将文本中的连续空白压缩为单个空格并 trim，用于选区上下文匹配。
 */
export function normalizeForSearch(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 在源文件中定位选中文本的结束位置。
 * 先在归一化窗口中查找，再尝试直接匹配，最后回退到长度估算。
 */
export function findSourceEnd(
  content: string,
  start: number,
  oldText: string,
  maxSearch: number,
): number {
  const oldNorm = normalizeForSearch(oldText);
  const windowEnd = Math.min(content.length, start + maxSearch);
  const segment = content.substring(start, windowEnd);
  const segNorm = normalizeForSearch(segment);
  const idx = segNorm.indexOf(oldNorm);
  if (idx !== -1) {
    let charCount = 0;
    let srcIdx = start;
    let normIdx = 0;
    let inSpace = false;
    while (srcIdx < windowEnd && normIdx < idx + oldNorm.length) {
      const ch = content[srcIdx];
      const isSp = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
      if (isSp) {
        if (!inSpace) {
          normIdx++;
          inSpace = true;
        }
      } else {
        normIdx++;
        inSpace = false;
      }
      charCount++;
      srcIdx++;
    }
    return start + charCount;
  }
  const directIdx = content.indexOf(oldText, start);
  if (directIdx !== -1 && directIdx < start + maxSearch) {
    return directIdx + oldText.length;
  }
  return Math.min(content.length, start + oldText.length + 5);
}

/**
 * 在归一化文本中定位选中文本的位置。
 * 四级 fallback：三锚点 → 双锚点 → 唯一精确 → 评分模糊。
 */
export function findInNormalized(
  normalized: string,
  prefixNorm: string,
  selectedNorm: string,
  suffixNorm: string,
): { start: number; end: number } | null {
  const triAnchor = prefixNorm + selectedNorm + suffixNorm;
  if (prefixNorm.length >= 3 && suffixNorm.length >= 3) {
    const idx = normalized.indexOf(triAnchor);
    if (idx !== -1) {
      const start = idx + prefixNorm.length;
      const end = start + selectedNorm.length;
      return { start, end };
    }
  }

  if (prefixNorm.length >= 5) {
    const anchor = prefixNorm + selectedNorm;
    const idx = normalized.indexOf(anchor);
    if (idx !== -1) {
      const start = idx + prefixNorm.length;
      const end = start + selectedNorm.length;
      return { start, end };
    }
  }

  if (suffixNorm.length >= 5) {
    const anchor = selectedNorm + suffixNorm;
    const idx = normalized.indexOf(anchor);
    if (idx !== -1) {
      return { start: idx, end: idx + selectedNorm.length };
    }
  }

  if (selectedNorm.length >= 2) {
    const occurrences: number[] = [];
    let searchIdx = 0;
    while (occurrences.length < 3) {
      const found = normalized.indexOf(selectedNorm, searchIdx);
      if (found === -1) break;
      occurrences.push(found);
      searchIdx = found + selectedNorm.length;
    }
    if (occurrences.length === 1) {
      return { start: occurrences[0], end: occurrences[0] + selectedNorm.length };
    }
    if (occurrences.length > 1 && (prefixNorm.length > 0 || suffixNorm.length > 0)) {
      let best = -1;
      let bestScore = -1;
      for (const occ of occurrences) {
        let score = 0;
        if (prefixNorm.length > 0) {
          const ctxStart = Math.max(0, occ - prefixNorm.length);
          const before = normalized.substring(ctxStart, occ);
          const prefixTail = prefixNorm.slice(-Math.min(prefixNorm.length, 15));
          if (before.endsWith(prefixTail)) score += prefixTail.length;
        }
        if (suffixNorm.length > 0) {
          const ctxEnd = Math.min(normalized.length, occ + selectedNorm.length + suffixNorm.length);
          const after = normalized.substring(occ + selectedNorm.length, ctxEnd);
          const suffixHead = suffixNorm.slice(0, Math.min(suffixNorm.length, 15));
          if (after.startsWith(suffixHead)) score += suffixHead.length;
        }
        if (score > bestScore) {
          bestScore = score;
          best = occ;
        }
      }
      if (best >= 0) {
        return { start: best, end: best + selectedNorm.length };
      }
    }
  }

  return null;
}

export default {
  markdownToNormalizedText,
  normalizeForSearch,
  findSourceEnd,
  findInNormalized,
};
