import { ProjectFileError } from '../../main/services/project-file.js';
import { SaxesParser } from 'saxes';

const isXml10CodePoint = (codePoint: number): boolean =>
  codePoint === 0x09 ||
  codePoint === 0x0a ||
  codePoint === 0x0d ||
  (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
  (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
  (codePoint >= 0x10000 && codePoint <= 0x10ffff);

export const assertXml10Text = (value: string, message: string, code: string): void => {
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.codePointAt(index);
    if (codePoint === undefined || !isXml10CodePoint(codePoint)) {
      throw new ProjectFileError(message, code);
    }
    if (codePoint > 0xffff) index += 1;
  }
};

export interface XmlComplexityLimits {
  maxSourceChars: number;
  maxElements: number;
  maxDepth: number;
  maxTextChars: number;
  maxAttributes: number;
  maxAttributeChars: number;
}

export interface XmlComplexityStats {
  sourceChars: number;
  elements: number;
  maxDepth: number;
  textChars: number;
  attributes: number;
  attributeChars: number;
}

/**
 * Parse once with a streaming parser before constructing a DOM/workbook model.
 * This bounds node-dense XML that is small on disk but expensive in memory.
 */
export const assertXmlComplexity = (
  value: string,
  label: string,
  invalidCode: string,
  limits: XmlComplexityLimits,
  limitCode = invalidCode,
): XmlComplexityStats => {
  assertXml10Text(value, `${label}包含无效的 XML 1.0 字符`, invalidCode);
  if (value.length > limits.maxSourceChars) {
    throw new ProjectFileError(`${label}内容过大，已拒绝处理`, limitCode);
  }

  const stats: XmlComplexityStats = {
    sourceChars: value.length,
    elements: 0,
    maxDepth: 0,
    textChars: 0,
    attributes: 0,
    attributeChars: 0,
  };
  let depth = 0;
  let parseErrorMessage: string | undefined;
  const parser = new SaxesParser({ xmlns: true });
  const fail = (message: string): never => {
    throw new ProjectFileError(`${label}${message}`, limitCode);
  };

  parser.on('doctype', () => {
    throw new ProjectFileError(`${label}包含不允许的 DTD 或实体声明`, invalidCode);
  });
  parser.on('opentag', (tag) => {
    depth += 1;
    stats.elements += 1;
    stats.maxDepth = Math.max(stats.maxDepth, depth);
    const attributes = Object.values(tag.attributes);
    stats.attributes += attributes.length;
    stats.attributeChars += attributes.reduce(
      (total, attribute) => total + attribute.name.length + attribute.value.length,
      0,
    );
    if (stats.elements > limits.maxElements) fail('元素数量过多，已拒绝处理');
    if (depth > limits.maxDepth) fail('嵌套层级过深，已拒绝处理');
    if (stats.attributes > limits.maxAttributes) fail('属性数量过多，已拒绝处理');
    if (stats.attributeChars > limits.maxAttributeChars) fail('属性文本过大，已拒绝处理');
  });
  parser.on('closetag', () => {
    depth -= 1;
  });
  const countText = (text: string): void => {
    stats.textChars += text.length;
    if (stats.textChars > limits.maxTextChars) fail('文本总量过大，已拒绝处理');
  };
  parser.on('text', countText);
  parser.on('cdata', countText);
  parser.on('error', (error) => {
    parseErrorMessage = error.message;
  });

  try {
    parser.write(value).close();
  } catch (error) {
    if (error instanceof ProjectFileError) throw error;
    throw new ProjectFileError(`${label}无法解析`, invalidCode);
  }
  if (parseErrorMessage) {
    throw new ProjectFileError(`${label}无法解析：${parseErrorMessage}`, invalidCode);
  }
  return stats;
};
