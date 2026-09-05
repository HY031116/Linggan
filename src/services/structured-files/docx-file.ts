import fs from 'node:fs';
import path from 'node:path';
import {
  AlignmentType,
  BorderStyle,
  Document as WordDocument,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import JSZip from 'jszip';
import {
  DOMParser,
  XMLSerializer,
  type Document as XmlDocument,
  type Element as XmlElement,
  type Node as XmlNode,
} from '@xmldom/xmldom';
import {
  inspectOfficeArchive,
  ProjectFileError,
  readProjectFileBuffer,
  resolveProjectFilePath,
  writeProjectFileAtomic,
  type OfficeArchiveInfo,
} from '../../main/services/project-file.js';
import { assertXml10Text, assertXmlComplexity, type XmlComplexityLimits } from './xml-text.js';

export type DocxParagraphStyle = 'title' | 'heading1' | 'heading2' | 'heading3' | 'body';
export type DocxCreateBlock =
  | { type: 'paragraph'; text: string; style?: DocxParagraphStyle }
  | { type: 'table'; rows: string[][] };

export type DocxReadBlock =
  | { blockIndex: number; type: 'paragraph'; text: string; style?: string }
  | {
      blockIndex: number;
      type: 'table_row';
      tableIndex: number;
      rowIndex: number;
      cells: string[];
      truncated?: boolean;
      omittedCells?: number;
    };

export interface DocxReadResult {
  path: string;
  sha256: string;
  totalBlocks: number;
  startBlock: number;
  nextBlock: number | null;
  blocks: DocxReadBlock[];
}

export type DocxEditInput =
  | { operation: 'create'; blocks: DocxCreateBlock[] }
  | {
      operation: 'replace_text';
      expectedSha256?: string;
      oldText: string;
      newText: string;
      replaceAll?: boolean;
    }
  | {
      operation: 'set_paragraph';
      expectedSha256?: string;
      blockIndex: number;
      newText: string;
    }
  | {
      operation: 'set_table_cell';
      expectedSha256?: string;
      tableIndex: number;
      rowIndex: number;
      columnIndex: number;
      newText: string;
    };

interface ParsedDocx {
  zip: JSZip;
  document: XmlDocument;
  documentPath: string;
  settingsPath?: string;
  archive: OfficeArchiveInfo;
}

interface ParagraphReference {
  blockIndex: number;
  type: 'paragraph';
  element: XmlElement;
}

interface TableRowReference {
  blockIndex: number;
  type: 'table_row';
  tableIndex: number;
  rowIndex: number;
  cells: XmlElement[];
}

type BlockReference = ParagraphReference | TableRowReference;

const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const STRICT_WORD_NS = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const CONTENT_TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_DOCUMENT_RELATIONSHIP_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument',
]);
const SETTINGS_RELATIONSHIP_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/settings',
]);
const MAIN_DOCUMENT_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const SETTINGS_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml';
const DOCX_XML_LIMITS: XmlComplexityLimits = {
  maxSourceChars: 16 * 1024 * 1024,
  maxElements: 150_000,
  maxDepth: 128,
  maxTextChars: 8 * 1024 * 1024,
  maxAttributes: 750_000,
  maxAttributeChars: 8 * 1024 * 1024,
};
const OPC_XML_LIMITS: XmlComplexityLimits = {
  maxSourceChars: 2 * 1024 * 1024,
  maxElements: 10_000,
  maxDepth: 32,
  maxTextChars: 512 * 1024,
  maxAttributes: 50_000,
  maxAttributeChars: 1024 * 1024,
};
const MAX_DOCX_BLOCKS = 10_000;
const MAX_DOCX_READ_BLOCKS = 100;
const MAX_DOCX_OUTPUT_CHARS = 18_000;
const MAX_CREATE_BLOCKS = 500;
const MAX_CREATE_TABLE_CELLS = 5_000;
const MAX_DOCX_SINGLE_TEXT_CHARS = 100_000;
const MAX_DOCX_MUTATED_TEXT_CHARS = 2_000_000;
const MAX_DOCX_REPLACEMENTS = 10_000;
const MAX_SDT_STRUCTURE_DEPTH = 128;
const UNSUPPORTED_TARGET_ELEMENTS = [
  'altChunk',
  'br',
  'cr',
  'continuationSeparator',
  'dayLong',
  'dayShort',
  'del',
  'drawing',
  'endnoteRef',
  'fldChar',
  'fldSimple',
  'footnoteRef',
  'gridSpan',
  'hMerge',
  'ins',
  'instrText',
  'lastRenderedPageBreak',
  'monthLong',
  'monthShort',
  'moveFrom',
  'moveFromRangeEnd',
  'moveFromRangeStart',
  'moveTo',
  'moveToRangeEnd',
  'moveToRangeStart',
  'noBreakHyphen',
  'object',
  'pgNum',
  'pict',
  'ptab',
  'ruby',
  'sdt',
  'separator',
  'softHyphen',
  'sym',
  'tab',
  'txbxContent',
  'vMerge',
  'yearLong',
  'yearShort',
];

const isWordElement = (node: XmlNode, localName: string): node is XmlElement =>
  node.nodeType === 1 && node.namespaceURI === WORD_NS && node.localName === localName;

const getElementChildren = (node: XmlNode): XmlElement[] => {
  const children: XmlElement[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1) children.push(child as XmlElement);
  }
  return children;
};

const getStructuralChildrenThroughContentControls = (
  container: XmlElement,
  acceptedLocalNames: ReadonlySet<string>,
): XmlElement[] => {
  const result: XmlElement[] = [];
  const appendChildren = (current: XmlElement, depth: number): void => {
    for (const child of getElementChildren(current)) {
      if (child.namespaceURI === WORD_NS && acceptedLocalNames.has(child.localName || '')) {
        result.push(child);
        continue;
      }
      if (!isWordElement(child, 'sdt')) continue;
      if (depth >= MAX_SDT_STRUCTURE_DEPTH) {
        throw new ProjectFileError('DOCX 内容控件嵌套过深，已拒绝处理', 'DOCX_LIMIT');
      }
      for (const content of getElementChildren(child)) {
        if (isWordElement(content, 'sdtContent')) appendChildren(content, depth + 1);
      }
    }
  };

  appendChildren(container, 0);
  return result;
};

const getWordDescendants = (element: XmlElement, localName: string): XmlElement[] => {
  const nodes = element.getElementsByTagNameNS(WORD_NS, localName);
  const result: XmlElement[] = [];
  for (let index = 0; index < nodes.length; index += 1) result.push(nodes.item(index)!);
  return result;
};

const getScopeText = (element: XmlElement): string => {
  const pieces: string[] = [];
  const walk = (node: XmlNode): void => {
    if (isWordElement(node, 't')) {
      pieces.push(node.textContent || '');
      return;
    }
    if (isWordElement(node, 'tab')) {
      pieces.push('\t');
      return;
    }
    if (isWordElement(node, 'br') || isWordElement(node, 'cr')) {
      pieces.push('\n');
      return;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) walk(child);
  };
  walk(element);
  return pieces.join('');
};

const getEditableScopeText = (element: XmlElement): string =>
  getWordDescendants(element, 't')
    .map((node) => node.textContent || '')
    .join('');

const getParagraphStyle = (paragraph: XmlElement): string | undefined => {
  const styles = getWordDescendants(paragraph, 'pStyle');
  if (styles.length === 0) return undefined;
  return styles[0].getAttributeNS(WORD_NS, 'val') || styles[0].getAttribute('w:val') || undefined;
};

const buildBlockReferences = (document: XmlDocument): BlockReference[] => {
  const bodies = document.getElementsByTagNameNS(WORD_NS, 'body');
  const body = bodies.item(0);
  if (!body) throw new ProjectFileError('DOCX 缺少正文结构', 'CORRUPT_DOCX');

  const blocks: BlockReference[] = [];
  let tableIndex = 0;
  let tableCellCount = 0;
  const appendContainerBlocks = (container: XmlElement): void => {
    for (const child of getStructuralChildrenThroughContentControls(
      container,
      new Set(['p', 'tbl']),
    )) {
      if (isWordElement(child, 'p')) {
        blocks.push({ blockIndex: blocks.length, type: 'paragraph', element: child });
        continue;
      }

      const currentTableIndex = tableIndex;
      tableIndex += 1;
      const rows = getStructuralChildrenThroughContentControls(child, new Set(['tr']));
      rows.forEach((row, rowIndex) => {
        const cells = getStructuralChildrenThroughContentControls(row, new Set(['tc']));
        tableCellCount += cells.length;
        if (tableCellCount > MAX_CREATE_TABLE_CELLS) {
          throw new ProjectFileError('DOCX 表格单元格数量过多，已拒绝处理', 'DOCX_LIMIT');
        }
        blocks.push({
          blockIndex: blocks.length,
          type: 'table_row',
          tableIndex: currentTableIndex,
          rowIndex,
          cells,
        });
      });
    }
  };
  appendContainerBlocks(body);
  if (blocks.length > MAX_DOCX_BLOCKS) {
    throw new ProjectFileError('DOCX 正文块数量过多，已拒绝处理', 'DOCX_LIMIT');
  }
  return blocks;
};

const parseXmlPart = (
  xml: string,
  label: string,
  limits: XmlComplexityLimits = DOCX_XML_LIMITS,
): XmlDocument => {
  assertXmlComplexity(xml, label, 'CORRUPT_DOCX', limits, 'DOCX_XML_LIMIT');
  const errors: string[] = [];
  const parser = new DOMParser({
    onError: (_level, message) => errors.push(message),
  });
  let document: XmlDocument;
  try {
    document = parser.parseFromString(xml, 'application/xml');
  } catch {
    throw new ProjectFileError(label + '无法解析', 'CORRUPT_DOCX');
  }
  if (errors.length > 0 || !document.documentElement) {
    throw new ProjectFileError(label + '无效：' + (errors[0] || '缺少根节点'), 'CORRUPT_DOCX');
  }
  return document;
};

const parseDocumentXml = (xml: string): XmlDocument => parseXmlPart(xml, 'DOCX 正文 XML');

interface OpcRelationship {
  id: string;
  type: string;
  target: string;
  targetMode: string;
}

const assertXmlRoot = (document: XmlDocument, namespace: string, localName: string): void => {
  const root = document.documentElement;
  if (!root || root.namespaceURI !== namespace || root.localName !== localName) {
    throw new ProjectFileError(`DOCX 包部件缺少有效的 ${localName} 根节点`, 'CORRUPT_DOCX');
  }
};

const parseOpcRelationships = (xml: string, label: string): OpcRelationship[] => {
  const document = parseXmlPart(xml, label, OPC_XML_LIMITS);
  assertXmlRoot(document, RELATIONSHIPS_NS, 'Relationships');
  const nodes = document.getElementsByTagNameNS(RELATIONSHIPS_NS, 'Relationship');
  const relationships: OpcRelationship[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes.item(index)!;
    const relationship = {
      id: node.getAttribute('Id') || '',
      type: node.getAttribute('Type') || '',
      target: node.getAttribute('Target') || '',
      targetMode: node.getAttribute('TargetMode') || '',
    };
    if (
      !relationship.id ||
      !relationship.type ||
      !relationship.target ||
      ids.has(relationship.id)
    ) {
      throw new ProjectFileError(`${label}包含缺失字段或重复 ID`, 'CORRUPT_DOCX');
    }
    ids.add(relationship.id);
    relationships.push(relationship);
  }
  return relationships;
};

const resolveOpcTarget = (sourcePart: string | null, rawTarget: string): string => {
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawTarget) || /[\\?#\0]/.test(rawTarget)) {
    throw new ProjectFileError('DOCX 关系包含不安全的目标路径', 'UNSAFE_DOCX_RELATIONSHIP');
  }
  let target: string;
  try {
    target = decodeURIComponent(rawTarget);
  } catch {
    throw new ProjectFileError('DOCX 关系目标包含无效转义', 'UNSAFE_DOCX_RELATIONSHIP');
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || /[\\?#\0]/.test(target)) {
    throw new ProjectFileError('DOCX 关系包含不安全的目标路径', 'UNSAFE_DOCX_RELATIONSHIP');
  }

  const baseSegments = sourcePart ? path.posix.dirname(sourcePart).split('/').filter(Boolean) : [];
  const segments = target.replace(/^\/+/, '').split('/');
  const resolved = target.startsWith('/') ? [] : [...baseSegments];
  for (const segment of segments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (resolved.length === 0) {
        throw new ProjectFileError('DOCX 关系目标越过了包根目录', 'UNSAFE_DOCX_RELATIONSHIP');
      }
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  if (resolved.length === 0) {
    throw new ProjectFileError('DOCX 关系目标不能为空', 'UNSAFE_DOCX_RELATIONSHIP');
  }
  return resolved.join('/');
};

const getRelationshipPartPath = (sourcePart: string): string =>
  path.posix.join(
    path.posix.dirname(sourcePart),
    '_rels',
    `${path.posix.basename(sourcePart)}.rels`,
  );

const getContentType = (document: XmlDocument, partPath: string): string | null => {
  assertXmlRoot(document, CONTENT_TYPES_NS, 'Types');
  const overrides = document.getElementsByTagNameNS(CONTENT_TYPES_NS, 'Override');
  let match: string | null = null;
  for (let index = 0; index < overrides.length; index += 1) {
    const override = overrides.item(index)!;
    const rawPartName = override.getAttribute('PartName') || '';
    let normalizedPartName: string;
    try {
      normalizedPartName = decodeURIComponent(rawPartName).replace(/^\/+/, '');
    } catch {
      throw new ProjectFileError('DOCX 内容类型包含无效部件路径', 'CORRUPT_DOCX');
    }
    if (normalizedPartName !== partPath) continue;
    if (match !== null) {
      throw new ProjectFileError('DOCX 内容类型重复声明正文部件', 'CORRUPT_DOCX');
    }
    match = override.getAttribute('ContentType') || null;
  }
  return match;
};

const getSingleInternalRelationship = (
  relationships: OpcRelationship[],
  acceptedTypes: Set<string>,
  label: string,
  required: boolean,
): OpcRelationship | undefined => {
  const matches = relationships.filter((relationship) => acceptedTypes.has(relationship.type));
  if (matches.length > 1 || (required && matches.length !== 1)) {
    throw new ProjectFileError(`DOCX 必须包含唯一的${label}关系`, 'CORRUPT_DOCX');
  }
  const relationship = matches[0];
  if (relationship && relationship.targetMode.toLowerCase() === 'external') {
    throw new ProjectFileError(`DOCX ${label}关系不能指向外部资源`, 'UNSAFE_DOCX_RELATIONSHIP');
  }
  return relationship;
};

const resolveDocxPackageParts = async (
  zip: JSZip,
  archive: OfficeArchiveInfo,
): Promise<{ documentPath: string; settingsPath?: string }> => {
  const contentTypesPart = zip.file('[Content_Types].xml');
  const rootRelationshipsPart = zip.file('_rels/.rels');
  if (!contentTypesPart || !rootRelationshipsPart) {
    throw new ProjectFileError('DOCX 缺少内容类型或根关系部件', 'CORRUPT_DOCX');
  }
  const contentTypes = parseXmlPart(
    await contentTypesPart.async('string'),
    'DOCX 内容类型 XML',
    OPC_XML_LIMITS,
  );
  const rootRelationships = parseOpcRelationships(
    await rootRelationshipsPart.async('string'),
    'DOCX 根关系 XML',
  );
  const documentRelationship = getSingleInternalRelationship(
    rootRelationships,
    OFFICE_DOCUMENT_RELATIONSHIP_TYPES,
    '主文档',
    true,
  )!;
  const documentPath = resolveOpcTarget(null, documentRelationship.target);
  if (!archive.entries.has(documentPath) || !zip.file(documentPath)) {
    throw new ProjectFileError('DOCX 主文档关系指向不存在的部件', 'CORRUPT_DOCX');
  }
  if (getContentType(contentTypes, documentPath) !== MAIN_DOCUMENT_CONTENT_TYPE) {
    throw new ProjectFileError('DOCX 主文档缺少正确的 Word 内容类型声明', 'CORRUPT_DOCX');
  }

  const documentRelationshipsPath = getRelationshipPartPath(documentPath);
  const documentRelationshipsPart = zip.file(documentRelationshipsPath);
  if (!documentRelationshipsPart) return { documentPath };
  const documentRelationships = parseOpcRelationships(
    await documentRelationshipsPart.async('string'),
    'DOCX 主文档关系 XML',
  );
  const settingsRelationship = getSingleInternalRelationship(
    documentRelationships,
    SETTINGS_RELATIONSHIP_TYPES,
    '设置',
    false,
  );
  if (!settingsRelationship) return { documentPath };
  const settingsPath = resolveOpcTarget(documentPath, settingsRelationship.target);
  if (!archive.entries.has(settingsPath) || !zip.file(settingsPath)) {
    throw new ProjectFileError('DOCX 设置关系指向不存在的部件', 'CORRUPT_DOCX');
  }
  if (getContentType(contentTypes, settingsPath) !== SETTINGS_CONTENT_TYPE) {
    throw new ProjectFileError('DOCX 设置部件缺少正确的内容类型声明', 'CORRUPT_DOCX');
  }
  return { documentPath, settingsPath };
};

const loadDocx = async (buffer: Buffer): Promise<ParsedDocx> => {
  const archive = await inspectOfficeArchive(buffer);
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer, { checkCRC32: true, createFolders: false });
  } catch {
    throw new ProjectFileError('无法打开 DOCX，文件可能已损坏', 'CORRUPT_DOCX');
  }
  const { documentPath, settingsPath } = await resolveDocxPackageParts(zip, archive);
  const documentPart = zip.file(documentPath);
  if (!documentPart) throw new ProjectFileError('DOCX 缺少正文 XML', 'CORRUPT_DOCX');
  const xml = await documentPart.async('string');
  const document = parseDocumentXml(xml);
  if (document.documentElement?.namespaceURI === STRICT_WORD_NS) {
    throw new ProjectFileError(
      '暂不支持 Strict Open XML DOCX；请在 Word 中另存为普通 DOCX 后重试。',
      'UNSUPPORTED_STRICT_DOCX',
    );
  }
  assertXmlRoot(document, WORD_NS, 'document');
  return { zip, document, documentPath, settingsPath, archive };
};

const isWordOnOffEnabled = (element: XmlElement): boolean => {
  const value =
    element.getAttributeNS(WORD_NS, 'val') ||
    element.getAttribute('w:val') ||
    element.getAttribute('val');
  return !['0', 'false', 'off'].includes((value || '').trim().toLowerCase());
};

const assertDocxPackageEditable = async (parsed: ParsedDocx): Promise<void> => {
  if (
    [...parsed.archive.entries].some((entry) => entry.toLowerCase().startsWith('_xmlsignatures/'))
  ) {
    throw new ProjectFileError(
      '该 DOCX 带有数字签名；修改会使签名失效，因此仅允许读取。',
      'SIGNED_DOCX_READ_ONLY',
    );
  }

  const settingsPart = parsed.settingsPath ? parsed.zip.file(parsed.settingsPath) : null;
  if (!settingsPart) return;
  const settings = parseXmlPart(await settingsPart.async('string'), 'DOCX 设置 XML');
  assertXmlRoot(settings, WORD_NS, 'settings');
  if (settings.getElementsByTagNameNS(WORD_NS, 'writeProtection').length > 0) {
    throw new ProjectFileError(
      '该 DOCX 已启用 Word 写保护，Agent 不会绕过用户的防改设置。',
      'PROTECTED_DOCX_READ_ONLY',
    );
  }
  const trackRevisions = settings.getElementsByTagNameNS(WORD_NS, 'trackRevisions');
  for (let index = 0; index < trackRevisions.length; index += 1) {
    if (!isWordOnOffEnabled(trackRevisions.item(index)!)) continue;
    throw new ProjectFileError(
      '该 DOCX 已启用 Word 修订模式；当前编辑器无法生成可追踪的修订记录，因此仅允许读取。',
      'TRACKED_CHANGES_DOCX_READ_ONLY',
    );
  }
  const protections = settings.getElementsByTagNameNS(WORD_NS, 'documentProtection');
  for (let index = 0; index < protections.length; index += 1) {
    const protection = protections.item(index)!;
    const enforcement =
      protection.getAttributeNS(WORD_NS, 'enforcement') ||
      protection.getAttribute('w:enforcement') ||
      protection.getAttribute('enforcement');
    if (['1', 'true', 'on'].includes((enforcement || '').toLowerCase())) {
      throw new ProjectFileError(
        '该 DOCX 已启用 Word 编辑限制，Agent 不会绕过用户的防改设置。',
        'PROTECTED_DOCX_READ_ONLY',
      );
    }
  }
};

export const validateDocxBuffer = async (buffer: Buffer): Promise<void> => {
  const parsed = await loadDocx(buffer);
  buildBlockReferences(parsed.document);
};

const truncateForJsonStringBudget = (value: string, budget: number, marker: string): string => {
  const boundedValue = value.length > budget ? value.slice(0, budget) : value;
  if (boundedValue.length === value.length && JSON.stringify(boundedValue).length <= budget) {
    return boundedValue;
  }
  let low = 0;
  let high = boundedValue.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = `${boundedValue.slice(0, middle)}${marker}`;
    if (JSON.stringify(candidate).length <= budget) low = middle;
    else high = middle - 1;
  }
  return `${boundedValue.slice(0, low)}${marker}`;
};

const blockToOutput = (block: BlockReference): DocxReadBlock => {
  if (block.type === 'paragraph') {
    const style = getParagraphStyle(block.element);
    const result: DocxReadBlock = {
      blockIndex: block.blockIndex,
      type: 'paragraph',
      text: getScopeText(block.element),
      ...(style ? { style } : {}),
    };
    if (JSON.stringify(result).length > MAX_DOCX_OUTPUT_CHARS) {
      result.text = truncateForJsonStringBudget(
        result.text,
        MAX_DOCX_OUTPUT_CHARS - 256,
        '...（本段已截断）',
      );
    }
    return result;
  }
  const result: Extract<DocxReadBlock, { type: 'table_row' }> = {
    blockIndex: block.blockIndex,
    type: 'table_row',
    tableIndex: block.tableIndex,
    rowIndex: block.rowIndex,
    cells: [],
  };
  const baseSerializedLength = JSON.stringify(result).length - 2;
  let serializedCellsLength = 2;
  for (const cell of block.cells) {
    const paragraphs = getWordDescendants(cell, 'p');
    const cellText =
      paragraphs.length > 0
        ? paragraphs.map((paragraph) => getScopeText(paragraph)).join('\n')
        : getScopeText(cell);
    const value = truncateForJsonStringBudget(cellText, 4_000, '...（单元格已截断）');
    const itemLength = JSON.stringify(value).length;
    const nextCellsLength = serializedCellsLength + (result.cells.length > 0 ? 1 : 0) + itemLength;
    if (baseSerializedLength + nextCellsLength > MAX_DOCX_OUTPUT_CHARS - 256) break;
    result.cells.push(value);
    serializedCellsLength = nextCellsLength;
  }
  if (result.cells.length < block.cells.length) {
    result.truncated = true;
    result.omittedCells = block.cells.length - result.cells.length;
  }
  return result;
};

export const readDocxFile = async (
  projectId: string,
  relativePath: string,
  startBlock = 0,
  blockLimit = 40,
): Promise<DocxReadResult> => {
  const { buffer, sha256, extension } = readProjectFileBuffer(projectId, relativePath);
  if (extension !== '.docx') {
    throw new ProjectFileError('该文件不是 DOCX', 'INVALID_FILE_TYPE');
  }
  const parsed = await loadDocx(buffer);
  const allBlocks = buildBlockReferences(parsed.document);
  const safeStart = Math.min(startBlock, allBlocks.length);
  const maxBlocks = Math.min(blockLimit, MAX_DOCX_READ_BLOCKS);
  const blocks: DocxReadBlock[] = [];
  let outputChars = 0;

  for (let index = safeStart; index < allBlocks.length && blocks.length < maxBlocks; index += 1) {
    const block = blockToOutput(allBlocks[index]);
    const serialized = JSON.stringify(block);
    if (blocks.length > 0 && outputChars + serialized.length > MAX_DOCX_OUTPUT_CHARS) break;
    blocks.push(block);
    outputChars += serialized.length;
  }

  const nextBlock = safeStart + blocks.length < allBlocks.length ? safeStart + blocks.length : null;
  return {
    path: relativePath,
    sha256,
    totalBlocks: allBlocks.length,
    startBlock: safeStart,
    nextBlock,
    blocks,
  };
};

const assertEditableScope = (element: XmlElement): void => {
  const unsupported = UNSUPPORTED_TARGET_ELEMENTS.find(
    (localName) => getWordDescendants(element, localName).length > 0,
  );
  if (unsupported) {
    throw new ProjectFileError(
      `目标内容包含当前无法可靠改写的 Word 结构（w:${unsupported}），已拒绝修改。`,
      'UNSUPPORTED_DOCX_TARGET',
    );
  }
  for (let ancestor = element.parentNode; ancestor; ancestor = ancestor.parentNode) {
    if (
      ancestor.nodeType === 1 &&
      isWordElement(ancestor, 'tc') &&
      getWordDescendants(ancestor, 'hMerge').length > 0
    ) {
      throw new ProjectFileError(
        '目标内容位于当前无法可靠改写的 Word 结构（w:hMerge）中，已拒绝修改。',
        'UNSUPPORTED_DOCX_TARGET',
      );
    }
    if (
      ancestor.nodeType === 1 &&
      ancestor.namespaceURI === WORD_NS &&
      UNSUPPORTED_TARGET_ELEMENTS.includes(ancestor.localName || '')
    ) {
      throw new ProjectFileError(
        `目标内容位于当前无法可靠改写的 Word 结构（w:${ancestor.localName}）中，已拒绝修改。`,
        'UNSUPPORTED_DOCX_TARGET',
      );
    }
    if (isWordElement(ancestor, 'body')) break;
  }
};

const updateXmlSpace = (textElement: XmlElement): void => {
  const text = textElement.textContent || '';
  if (/^\s|\s$/.test(text)) textElement.setAttributeNS(XML_NS, 'xml:space', 'preserve');
  else textElement.removeAttributeNS(XML_NS, 'space');
};

interface TextNodeEdit {
  start: number;
  end: number;
  replacement: string;
}

const replaceOccurrencesInNodes = (
  textNodes: XmlElement[],
  starts: number[],
  length: number,
  replacement: string,
): void => {
  if (starts.length === 0) return;
  const spans: Array<{ nodeIndex: number; start: number; end: number }> = [];
  let absoluteOffset = 0;
  for (let nodeIndex = 0; nodeIndex < textNodes.length; nodeIndex += 1) {
    const textLength = (textNodes[nodeIndex].textContent || '').length;
    if (textLength > 0) {
      spans.push({ nodeIndex, start: absoluteOffset, end: absoluteOffset + textLength });
    }
    absoluteOffset += textLength;
  }

  const findSpanIndex = (position: number): number => {
    let low = 0;
    let high = spans.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const span = spans[middle];
      if (position < span.start) high = middle - 1;
      else if (position >= span.end) low = middle + 1;
      else return middle;
    }
    return -1;
  };

  const editsByNode = new Map<number, TextNodeEdit[]>();
  const addEdit = (nodeIndex: number, edit: TextNodeEdit): void => {
    const edits = editsByNode.get(nodeIndex) || [];
    edits.push(edit);
    editsByNode.set(nodeIndex, edits);
  };

  for (const start of starts) {
    const end = start + length;
    const startSpanIndex = findSpanIndex(start);
    const endSpanIndex = findSpanIndex(end - 1);
    if (startSpanIndex < 0 || endSpanIndex < 0) {
      throw new ProjectFileError('无法把匹配文本映射回 Word 文本节点', 'DOCX_EDIT_FAILED');
    }

    const startSpan = spans[startSpanIndex];
    const endSpan = spans[endSpanIndex];
    const startOffset = start - startSpan.start;
    const endOffset = end - endSpan.start;
    if (startSpan.nodeIndex === endSpan.nodeIndex) {
      addEdit(startSpan.nodeIndex, { start: startOffset, end: endOffset, replacement });
      continue;
    }

    const startTextLength = (textNodes[startSpan.nodeIndex].textContent || '').length;
    addEdit(startSpan.nodeIndex, {
      start: startOffset,
      end: startTextLength,
      replacement,
    });
    for (let spanIndex = startSpanIndex + 1; spanIndex < endSpanIndex; spanIndex += 1) {
      const span = spans[spanIndex];
      addEdit(span.nodeIndex, {
        start: 0,
        end: (textNodes[span.nodeIndex].textContent || '').length,
        replacement: '',
      });
    }
    addEdit(endSpan.nodeIndex, { start: 0, end: endOffset, replacement: '' });
  }

  for (const [nodeIndex, edits] of editsByNode) {
    const node = textNodes[nodeIndex];
    const original = node.textContent || '';
    edits.sort((left, right) => left.start - right.start);
    const pieces: string[] = [];
    let cursor = 0;
    for (const edit of edits) {
      if (edit.start < cursor || edit.end < edit.start || edit.end > original.length) {
        throw new ProjectFileError('Word 文本替换区间发生重叠', 'DOCX_EDIT_FAILED');
      }
      pieces.push(original.slice(cursor, edit.start), edit.replacement);
      cursor = edit.end;
    }
    pieces.push(original.slice(cursor));
    node.textContent = pieces.join('');
    updateXmlSpace(node);
  }
};

const replaceOccurrenceInNodes = (
  textNodes: XmlElement[],
  start: number,
  length: number,
  replacement: string,
): void => replaceOccurrencesInNodes(textNodes, [start], length, replacement);

const replaceTextInScope = (
  element: XmlElement,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): number => {
  const textNodes = getWordDescendants(element, 't');
  const combined = textNodes.map((node) => node.textContent || '').join('');
  const positions: number[] = [];
  let cursor = 0;
  while ((cursor = combined.indexOf(oldText, cursor)) >= 0) {
    positions.push(cursor);
    if (positions.length > MAX_DOCX_REPLACEMENTS) {
      throw new ProjectFileError(`DOCX 单次最多替换 ${MAX_DOCX_REPLACEMENTS} 处文本`, 'DOCX_LIMIT');
    }
    cursor += oldText.length;
  }
  const targets = replaceAll ? positions : positions.slice(0, 1);
  replaceOccurrencesInNodes(textNodes, targets, oldText.length, newText);
  return targets.length;
};

const addTextRunToEmptyScope = (element: XmlElement, text: string): void => {
  const document = element.ownerDocument;
  if (!document) throw new ProjectFileError('Word 节点缺少所属文档', 'DOCX_EDIT_FAILED');
  const paragraph = isWordElement(element, 'p') ? element : getWordDescendants(element, 'p')[0];
  if (!paragraph) throw new ProjectFileError('目标中没有可写段落', 'DOCX_EDIT_FAILED');
  const run = document.createElementNS(WORD_NS, 'w:r');
  const textElement = document.createElementNS(WORD_NS, 'w:t');
  textElement.textContent = text;
  updateXmlSpace(textElement);
  run.appendChild(textElement);
  paragraph.appendChild(run);
};

const setScopeText = (element: XmlElement, newText: string): void => {
  assertXml10Text(newText, 'Word 文本包含 DOCX 无法无损保存的 XML 字符', 'UNSUPPORTED_DOCX_TEXT');
  assertEditableScope(element);
  if (/[\r\n\t]/.test(newText)) {
    throw new ProjectFileError(
      '当前 Word 定点编辑不支持在单个段落或单元格中写入换行或制表符',
      'UNSUPPORTED_DOCX_TEXT',
    );
  }
  if (['tab', 'br', 'cr'].some((localName) => getWordDescendants(element, localName).length > 0)) {
    throw new ProjectFileError(
      '目标段落或单元格包含换行或制表符，当前无法可靠整体覆盖，已拒绝修改。',
      'UNSUPPORTED_DOCX_TARGET',
    );
  }
  if (isWordElement(element, 'tc') && getWordDescendants(element, 'p').length !== 1) {
    throw new ProjectFileError(
      '目标表格单元格包含多个段落，当前无法可靠整体覆盖；请改用唯一文本替换。',
      'UNSUPPORTED_DOCX_TARGET',
    );
  }
  const textNodes = getWordDescendants(element, 't');
  if (textNodes.length === 0) {
    addTextRunToEmptyScope(element, newText);
    return;
  }
  const oldText = textNodes.map((node) => node.textContent || '').join('');
  if (oldText.length === 0) {
    textNodes[0].textContent = newText;
    updateXmlSpace(textNodes[0]);
    return;
  }
  replaceOccurrenceInNodes(textNodes, 0, oldText.length, newText);
};

const getEditableScopes = (blocks: BlockReference[]): XmlElement[] => {
  const scopes: XmlElement[] = [];
  for (const block of blocks) {
    if (block.type === 'paragraph') scopes.push(block.element);
    else {
      for (const cell of block.cells) {
        const paragraphs = getWordDescendants(cell, 'p');
        scopes.push(...(paragraphs.length > 0 ? paragraphs : [cell]));
      }
    }
  }
  return scopes;
};

const assertSingleTextLimit = (text: string): void => {
  if (text.length > MAX_DOCX_SINGLE_TEXT_CHARS) {
    throw new ProjectFileError(
      `DOCX 单次写入文本不能超过 ${MAX_DOCX_SINGLE_TEXT_CHARS} 个字符`,
      'DOCX_LIMIT',
    );
  }
};

const assertProjectedTextLimit = (projectedChars: number): void => {
  if (projectedChars > MAX_DOCX_MUTATED_TEXT_CHARS) {
    throw new ProjectFileError(
      `修改后的 DOCX 正文不能超过 ${MAX_DOCX_MUTATED_TEXT_CHARS} 个字符`,
      'DOCX_LIMIT',
    );
  }
};

const serializeEditedDocx = async (parsed: ParsedDocx): Promise<Buffer> => {
  const serializer = new XMLSerializer();
  let xml: string;
  try {
    xml = serializer.serializeToString(parsed.document);
  } catch {
    throw new ProjectFileError('修改后的 DOCX 正文无法序列化', 'DOCX_EDIT_FAILED');
  }
  parseDocumentXml(xml);
  parsed.zip.file(parsed.documentPath, xml);
  const output = await parsed.zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  await loadDocx(output);
  return output;
};

const validateCreateBlocks = (blocks: DocxCreateBlock[]): void => {
  if (blocks.length === 0 || blocks.length > MAX_CREATE_BLOCKS) {
    throw new ProjectFileError(`DOCX 需要 1-${MAX_CREATE_BLOCKS} 个内容块`, 'DOCX_LIMIT');
  }
  let tableCells = 0;
  let totalTextChars = 0;
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      assertXml10Text(block.text, 'DOCX 段落包含无法无损保存的 XML 字符', 'INVALID_DOCX_CONTENT');
      if (/[\r\n\t]/.test(block.text)) {
        throw new ProjectFileError(
          'DOCX 段落文本不能包含换行或制表符；请拆成多个段落内容块',
          'INVALID_DOCX_CONTENT',
        );
      }
      if (block.text.length > MAX_DOCX_SINGLE_TEXT_CHARS) {
        throw new ProjectFileError('DOCX 单个段落文本过长，已拒绝创建', 'DOCX_LIMIT');
      }
      totalTextChars += block.text.length;
      continue;
    }
    if (block.rows.length === 0 || block.rows.some((row) => row.length === 0)) {
      throw new ProjectFileError('DOCX 表格必须至少包含一个非空行列结构', 'INVALID_DOCX_CONTENT');
    }
    const width = block.rows[0].length;
    if (block.rows.some((row) => row.length !== width)) {
      throw new ProjectFileError('DOCX 表格每行列数必须一致', 'INVALID_DOCX_CONTENT');
    }
    tableCells += block.rows.length * width;
    for (const row of block.rows) {
      for (const cell of row) {
        assertXml10Text(cell, 'DOCX 表格单元格包含无法无损保存的 XML 字符', 'INVALID_DOCX_CONTENT');
        if (/[\r\n\t]/.test(cell)) {
          throw new ProjectFileError(
            'DOCX 表格单元格文本暂不支持换行或制表符',
            'INVALID_DOCX_CONTENT',
          );
        }
        if (cell.length > MAX_DOCX_SINGLE_TEXT_CHARS) {
          throw new ProjectFileError('DOCX 单个表格单元格文本过长，已拒绝创建', 'DOCX_LIMIT');
        }
        totalTextChars += cell.length;
      }
    }
  }
  if (tableCells > MAX_CREATE_TABLE_CELLS) {
    throw new ProjectFileError('DOCX 表格单元格数量过多，已拒绝创建', 'DOCX_LIMIT');
  }
  if (totalTextChars > MAX_DOCX_MUTATED_TEXT_CHARS) {
    throw new ProjectFileError('DOCX 正文文本总量过大，已拒绝创建', 'DOCX_LIMIT');
  }
};

const createWordParagraph = (block: Extract<DocxCreateBlock, { type: 'paragraph' }>): Paragraph => {
  const heading =
    block.style === 'title'
      ? HeadingLevel.TITLE
      : block.style === 'heading1'
        ? HeadingLevel.HEADING_1
        : block.style === 'heading2'
          ? HeadingLevel.HEADING_2
          : block.style === 'heading3'
            ? HeadingLevel.HEADING_3
            : undefined;
  return new Paragraph({
    ...(heading ? { heading } : {}),
    spacing: { after: heading ? 160 : 120, line: 276 },
    children: [
      new TextRun({
        text: block.text,
        color: '000000',
        bold: block.style === 'title',
        size: block.style === 'title' ? 32 : block.style?.startsWith('heading') ? 26 : 22,
      }),
    ],
  });
};

const createWordTable = (block: Extract<DocxCreateBlock, { type: 'table' }>): Table =>
  new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 1, color: 'D9D9D9' },
      bottom: { style: BorderStyle.SINGLE, size: 1, color: 'D9D9D9' },
      left: { style: BorderStyle.SINGLE, size: 1, color: 'D9D9D9' },
      right: { style: BorderStyle.SINGLE, size: 1, color: 'D9D9D9' },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 1, color: 'D9D9D9' },
      insideVertical: { style: BorderStyle.SINGLE, size: 1, color: 'D9D9D9' },
    },
    rows: block.rows.map(
      (row, rowIndex) =>
        new TableRow({
          children: row.map(
            (text) =>
              new TableCell({
                children: [
                  new Paragraph({
                    alignment: rowIndex === 0 ? AlignmentType.CENTER : AlignmentType.LEFT,
                    children: [
                      new TextRun({
                        text,
                        bold: rowIndex === 0,
                        color: '000000',
                        size: 20,
                      }),
                    ],
                  }),
                ],
              }),
          ),
        }),
    ),
  });

const createDocxBuffer = async (blocks: DocxCreateBlock[]): Promise<Buffer> => {
  validateCreateBlocks(blocks);
  const children = blocks.map((block) =>
    block.type === 'paragraph' ? createWordParagraph(block) : createWordTable(block),
  );
  const document = new WordDocument({
    creator: 'Linggan',
    styles: {
      default: {
        document: {
          run: {
            font: { ascii: 'Arial', eastAsia: 'Microsoft YaHei', hAnsi: 'Arial', cs: 'Arial' },
            size: 22,
            color: '000000',
          },
          paragraph: { spacing: { after: 120, line: 276 } },
        },
      },
    },
    sections: [
      {
        properties: {
          page: {
            size: { width: 11_906, height: 16_838 },
            margin: { top: 1_080, right: 1_080, bottom: 1_080, left: 1_080 },
          },
        },
        children,
      },
    ],
  });
  const buffer = await Packer.toBuffer(document);
  await loadDocx(buffer);
  return buffer;
};

export const editDocxFile = async (
  projectId: string,
  relativePath: string,
  input: DocxEditInput,
  signal?: AbortSignal,
): Promise<{ path: string; sha256: string; replacements?: number }> => {
  const resolved = resolveProjectFilePath(projectId, relativePath, { createRoot: true });
  if (resolved.extension !== '.docx') {
    throw new ProjectFileError('edit_docx_file 只能创建或修改 .docx 文件', 'INVALID_FILE_TYPE');
  }

  if (input.operation === 'create') {
    if (fs.existsSync(resolved.absolutePath)) {
      throw new ProjectFileError('目标 DOCX 已存在，请先读取后再修改', 'FILE_EXISTS');
    }
    const output = await createDocxBuffer(input.blocks);
    return writeProjectFileAtomic(projectId, relativePath, output, {
      allowCreate: true,
      signal,
      validate: async (buffer) => {
        await loadDocx(buffer);
      },
    });
  }

  const { buffer } = readProjectFileBuffer(projectId, relativePath);
  const parsed = await loadDocx(buffer);
  await assertDocxPackageEditable(parsed);
  const blocks = buildBlockReferences(parsed.document);
  const scopes = getEditableScopes(blocks);
  const currentTextChars = scopes.reduce(
    (total, scope) => total + getEditableScopeText(scope).length,
    0,
  );
  let replacements: number | undefined;

  if (input.operation === 'replace_text') {
    if (!input.oldText) throw new ProjectFileError('old_text 不能为空', 'INVALID_OPERATION');
    assertXml10Text(
      input.oldText,
      'old_text 包含 DOCX 无法表示的 XML 字符',
      'UNSUPPORTED_DOCX_TEXT',
    );
    assertXml10Text(
      input.newText,
      'new_text 包含 DOCX 无法无损保存的 XML 字符',
      'UNSUPPORTED_DOCX_TEXT',
    );
    if (/[\r\n\t]/.test(input.oldText) || /[\r\n\t]/.test(input.newText)) {
      throw new ProjectFileError(
        '当前 Word 精确替换不支持换行或制表符，请改为段落级定点编辑',
        'UNSUPPORTED_DOCX_TEXT',
      );
    }
    assertSingleTextLimit(input.oldText);
    assertSingleTextLimit(input.newText);
    const matchingScopes = scopes.filter((scope) =>
      getEditableScopeText(scope).includes(input.oldText),
    );
    const totalMatches = matchingScopes.reduce((total, scope) => {
      const text = getEditableScopeText(scope);
      let count = 0;
      let cursor = 0;
      while ((cursor = text.indexOf(input.oldText, cursor)) >= 0) {
        count += 1;
        cursor += input.oldText.length;
      }
      return total + count;
    }, 0);
    if (totalMatches > MAX_DOCX_REPLACEMENTS) {
      throw new ProjectFileError(`DOCX 单次最多替换 ${MAX_DOCX_REPLACEMENTS} 处文本`, 'DOCX_LIMIT');
    }
    if (totalMatches === 0) {
      throw new ProjectFileError('在 DOCX 正文中找不到 old_text', 'TEXT_NOT_FOUND');
    }
    if (totalMatches > 1 && !input.replaceAll) {
      throw new ProjectFileError(
        `old_text 在 DOCX 中匹配到 ${totalMatches} 处，请提供更长的唯一文本，或设置 replace_all=true。`,
        'AMBIGUOUS_TEXT',
      );
    }
    const effectiveMatches = input.replaceAll ? totalMatches : 1;
    assertProjectedTextLimit(
      currentTextChars + effectiveMatches * (input.newText.length - input.oldText.length),
    );
    matchingScopes.forEach(assertEditableScope);
    replacements = 0;
    for (const scope of matchingScopes) {
      replacements += replaceTextInScope(
        scope,
        input.oldText,
        input.newText,
        input.replaceAll === true,
      );
      if (!input.replaceAll && replacements > 0) break;
    }
  } else if (input.operation === 'set_paragraph') {
    const block = blocks[input.blockIndex];
    if (!block || block.type !== 'paragraph') {
      throw new ProjectFileError('block_index 不是有效的正文段落', 'BLOCK_NOT_FOUND');
    }
    assertSingleTextLimit(input.newText);
    assertProjectedTextLimit(
      currentTextChars - getEditableScopeText(block.element).length + input.newText.length,
    );
    setScopeText(block.element, input.newText);
  } else {
    const row = blocks.find(
      (block): block is TableRowReference =>
        block.type === 'table_row' &&
        block.tableIndex === input.tableIndex &&
        block.rowIndex === input.rowIndex,
    );
    const cell = row?.cells[input.columnIndex];
    if (!cell) throw new ProjectFileError('指定的表格单元格不存在', 'BLOCK_NOT_FOUND');
    assertSingleTextLimit(input.newText);
    assertProjectedTextLimit(
      currentTextChars - getEditableScopeText(cell).length + input.newText.length,
    );
    setScopeText(cell, input.newText);
  }

  const output = await serializeEditedDocx(parsed);
  const result = await writeProjectFileAtomic(projectId, relativePath, output, {
    expectedSha256: input.expectedSha256,
    signal,
    validate: async (nextBuffer) => {
      await loadDocx(nextBuffer);
    },
  });
  return { ...result, ...(replacements === undefined ? {} : { replacements }) };
};
