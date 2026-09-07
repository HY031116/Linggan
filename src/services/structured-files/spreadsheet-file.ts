import ExcelJS from 'exceljs';
import { parse as parseDelimited } from 'csv-parse/sync';
import { stringify as stringifyDelimited } from 'csv-stringify/sync';
import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import {
  inspectOfficeArchive,
  ProjectFileError,
  readProjectFileBuffer,
  resolveProjectFilePath,
  writeProjectFileAtomic,
  type OfficeArchiveInfo,
  type ProjectFileExtension,
} from '../../main/services/project-file.js';
import { assertXml10Text, assertXmlComplexity, type XmlComplexityStats } from './xml-text.js';

export type SpreadsheetScalar = string | number | boolean | null;
export interface SpreadsheetFormulaInput {
  formula: string;
  result?: SpreadsheetScalar;
}
export type SpreadsheetCellInput = SpreadsheetScalar | SpreadsheetFormulaInput;
export type SpreadsheetDisplayValue =
  | SpreadsheetScalar
  | { formula: string; result: SpreadsheetScalar; numberFormat?: string }
  | { text: string; hyperlink: string }
  | { mergedInto: string }
  | { error: string };

export interface SpreadsheetReadOptions {
  sheet?: string;
  range?: string;
  rowOffset?: number;
  rowLimit?: number;
  columnLimit?: number;
}

export interface SpreadsheetReadResult {
  path: string;
  sha256: string;
  format: string;
  sheets: Array<{ name: string; rows: number; columns: number }>;
  selectedSheet: string;
  selectedRange: string;
  rows: SpreadsheetDisplayValue[][];
  rowOffset: number;
  nextRowOffset: number | null;
  legacyReadOnly: boolean;
  compatibilityReadOnly?: boolean;
  warning?: string;
}

export interface SpreadsheetEditInput {
  sheet?: string;
  range: string;
  values: SpreadsheetCellInput[][];
  expectedSha256?: string;
  createIfMissing?: boolean;
}

interface RangeBounds {
  startRow: number;
  startColumn: number;
  endRow: number;
  endColumn: number;
}

const MAX_EDIT_ROWS = 200;
const MAX_EDIT_COLUMNS = 50;
const MAX_READ_ROWS = 200;
const MAX_READ_COLUMNS = 50;
const MAX_SPREADSHEET_CELLS = 250_000;
const MAX_CELL_OUTPUT_CHARS = 300;
const MAX_SPREADSHEET_OUTPUT_CHARS = 30_000;
const MAX_WORKSHEETS = 200;
const XLSX_XML_PART_LIMITS = {
  maxSourceChars: 20 * 1024 * 1024,
  maxElements: 1_000_000,
  maxDepth: 128,
  maxTextChars: 16 * 1024 * 1024,
  maxAttributes: 2_000_000,
  maxAttributeChars: 16 * 1024 * 1024,
};
const XLSX_XML_TOTAL_LIMITS: XmlComplexityStats = {
  sourceChars: 48 * 1024 * 1024,
  elements: 2_000_000,
  maxDepth: 128,
  textChars: 24 * 1024 * 1024,
  attributes: 4_000_000,
  attributeChars: 24 * 1024 * 1024,
};
const UNSAFE_XLSX_EDIT_PREFIXES = [
  '_xmlsignatures/',
  'customxml/',
  'xl/activex/',
  'xl/charts/',
  'xl/connections',
  'xl/ctrlprops/',
  'xl/customdata/',
  'xl/drawings/',
  'xl/embeddings/',
  'xl/externallinks/',
  'xl/macrosheets/',
  'xl/model/',
  'xl/persons/',
  'xl/pivotcache/',
  'xl/pivottables/',
  'xl/querytables/',
  'xl/richdata/',
  'xl/slicers/',
  'xl/threadedcomments/',
  'xl/vbaproject',
  'xl/webextensions/',
];
const ALLOWED_REMOVED_XLSX_ENTRIES = new Set(['xl/calcChain.xml']);
const XLSX_EXTENSION_XML_PATTERN = /<(?:[A-Za-z_][\w.-]*:)?(?:extLst|AlternateContent)\b/i;
const XLSX_CELL_XML_PATTERN = /<(?:[A-Za-z_][\w.-]*:)?c(?:\s|>)/g;
const XLSX_EXTENSION_URI_PATTERN = /<(?:[A-Za-z_][\w.-]*:)?ext\b[^>]*\buri\s*=\s*(["'])(.*?)\1/gi;
const ALLOWED_STYLES_EXTENSION_URIS = new Set([
  '{eb79def2-80b8-43e5-95bd-54cbddf9020c}',
  '{9260a510-f301-46a8-8635-f512d64be5f5}',
]);
const INVALID_WORKSHEET_NAME_CHARACTER = /[\\/?*[\]:]/;
const UNSUPPORTED_WORKBOOK_ELEMENTS = [
  'customWorkbookViews',
  'fileRecoveryPr',
  'fileSharing',
  'oleSize',
  'smartTagPr',
  'smartTagTypes',
  'webPublishing',
  'workbookProtection',
];
const UNSUPPORTED_WORKSHEET_ELEMENTS = [
  'cellWatches',
  'controls',
  'customProperties',
  'customSheetViews',
  'legacyDrawing',
  'legacyDrawingHF',
  'oleObjects',
  'phoneticPr',
  'picture',
  'protectedRanges',
  'scenarios',
  'smartTags',
  'webPublishItems',
];
const HIGH_RISK_XLSX_FORMULA_FUNCTION_PATTERN =
  /(?:^|[^A-Z0-9_.])(?:_(?:XLFN|XLWS)\.)*(?:CALL|CUBE[A-Z.]*|DDE|EXEC|GOOGLEFINANCE|HYPERLINK|IMAGE|IMPORTDATA|IMPORTFEED|IMPORTHTML|IMPORTRANGE|IMPORTXML|REGISTER(?:\.ID)?|RTD|RUN|SHELL|SQL\.REQUEST|STOCKHISTORY|URLDOWNLOADTOFILE|WEBSERVICE)\s*\(/i;
const EXTERNAL_FORMULA_PROTOCOL_PATTERN =
  /(?:^|[^A-Z0-9+.-])(?:DATA|FILE|FTPS?|HTTPS?|JAVASCRIPT|MAILTO|MS-EXCEL|MS-OFFICECMD|MS-POWERPOINT|MS-WORD|SHELL):/i;
const EXTERNAL_FORMULA_PATH_PATTERN = /(?:^|[^A-Z0-9_])(?:[A-Z]:[\\/]|\\\\)/i;
const EXTERNAL_WORKBOOK_REFERENCE_PATTERN =
  /\[[^\]\r\n]{1,255}\][^()[\]+\-*/,:=<>;&^%!?#\r\n]{0,255}!/i;
const INDIRECT_FUNCTION_PATTERN = /(?:^|[^A-Z0-9_.])(?:_(?:XLFN|XLWS)\.)*INDIRECT\s*\(/i;
const LOOSE_EXTERNAL_WORKBOOK_REFERENCE_PATTERN = /\[[^\]\r\n]{1,255}\][^!\r\n]{0,255}!/i;
const hasDangerousDelimitedFormulaPrefix = (value: string): boolean =>
  '=+-@'.includes(value.trimStart().charAt(0));

const stripFormulaStringLiterals = (formula: string): string => {
  let result = '';
  let inString = false;
  for (let index = 0; index < formula.length; index += 1) {
    const char = formula[index];
    if (char !== '"') {
      result += inString ? ' ' : char;
      continue;
    }
    if (inString && formula[index + 1] === '"') {
      result += '  ';
      index += 1;
      continue;
    }
    inString = !inString;
    result += ' ';
  }
  return result;
};

const assertSafeXlsxFormula = (formula: string, location = 'XLSX 公式'): void => {
  const structuralFormula = stripFormulaStringLiterals(formula);
  const hasHighRiskFunction = HIGH_RISK_XLSX_FORMULA_FUNCTION_PATTERN.test(structuralFormula);
  const hasExternalProtocol = EXTERNAL_FORMULA_PROTOCOL_PATTERN.test(formula);
  const hasExternalPath = EXTERNAL_FORMULA_PATH_PATTERN.test(formula);
  const hasDdeSyntax = structuralFormula.includes('|');
  const hasExternalWorkbookReference =
    EXTERNAL_WORKBOOK_REFERENCE_PATTERN.test(structuralFormula) ||
    (INDIRECT_FUNCTION_PATTERN.test(structuralFormula) &&
      LOOSE_EXTERNAL_WORKBOOK_REFERENCE_PATTERN.test(formula));

  if (
    hasHighRiskFunction ||
    hasExternalProtocol ||
    hasExternalPath ||
    hasDdeSyntax ||
    hasExternalWorkbookReference
  ) {
    throw new ProjectFileError(
      `${location}包含外联、外部交互或 DDE 语法。为避免打开工作簿时访问网络、文件或外部组件，已拒绝写入。`,
      'DANGEROUS_SPREADSHEET_FORMULA',
    );
  }
};

const columnNameToNumber = (name: string): number => {
  let result = 0;
  for (const char of name.toUpperCase()) result = result * 26 + char.charCodeAt(0) - 64;
  return result;
};

const columnNumberToName = (column: number): string => {
  let current = column;
  let result = '';
  while (current > 0) {
    current -= 1;
    result = String.fromCharCode(65 + (current % 26)) + result;
    current = Math.floor(current / 26);
  }
  return result;
};

export const parseSpreadsheetRange = (range: string): RangeBounds => {
  const match = range
    .trim()
    .toUpperCase()
    .match(/^([A-Z]{1,3})([1-9]\d*)(?::([A-Z]{1,3})([1-9]\d*))?$/);
  if (!match) {
    throw new ProjectFileError('range 必须使用 A1 或 A1:C20 格式', 'INVALID_RANGE');
  }
  const startColumn = columnNameToNumber(match[1]);
  const startRow = Number(match[2]);
  const endColumn = match[3] ? columnNameToNumber(match[3]) : startColumn;
  const endRow = match[4] ? Number(match[4]) : startRow;
  if (
    startColumn > 16_384 ||
    endColumn > 16_384 ||
    startRow > 1_048_576 ||
    endRow > 1_048_576 ||
    endColumn < startColumn ||
    endRow < startRow
  ) {
    throw new ProjectFileError('range 超出 Excel 支持范围或起止顺序错误', 'INVALID_RANGE');
  }
  return { startRow, startColumn, endRow, endColumn };
};

const formatRange = (bounds: RangeBounds): string =>
  `${columnNumberToName(bounds.startColumn)}${bounds.startRow}:${columnNumberToName(bounds.endColumn)}${bounds.endRow}`;

const formatSelectedRange = (bounds: RangeBounds, fallback: RangeBounds): string =>
  bounds.endRow >= bounds.startRow ? formatRange(bounds) : `${formatRange(fallback)}（无更多行）`;

const clampReadBounds = (
  source: RangeBounds,
  rowOffset: number,
  rowLimit: number,
  columnLimit: number,
): { bounds: RangeBounds; nextRowOffset: number | null } => {
  const availableRows = Math.max(0, source.endRow - source.startRow + 1);
  const startRow = Math.min(source.endRow + 1, source.startRow + rowOffset);
  const returnedRows = Math.min(rowLimit, Math.max(0, source.endRow - startRow + 1));
  const endRow = returnedRows > 0 ? startRow + returnedRows - 1 : startRow - 1;
  const endColumn = Math.min(source.endColumn, source.startColumn + columnLimit - 1);
  const consumed = Math.min(availableRows, rowOffset + returnedRows);
  return {
    bounds: { ...source, startRow, endRow, endColumn },
    nextRowOffset: consumed < availableRows ? consumed : null,
  };
};

const normalizeScalar = (value: unknown): SpreadsheetScalar => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    return value.length > MAX_CELL_OUTPUT_CHARS
      ? `${value.slice(0, MAX_CELL_OUTPUT_CHARS)}...（单元格已截断）`
      : value;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  return String(value);
};

const formatExcelJsCell = (cell: ExcelJS.Cell): SpreadsheetDisplayValue => {
  if (cell.isMerged && cell.master.address !== cell.address) {
    return { mergedInto: cell.master.address };
  }
  const value = cell.value;
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return normalizeScalar(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'object' && 'formula' in value && typeof value.formula === 'string') {
    return {
      formula: normalizeScalar(value.formula) as string,
      result: normalizeScalar(value.result),
      ...(cell.numFmt ? { numberFormat: cell.numFmt } : {}),
    };
  }
  if (
    typeof value === 'object' &&
    'sharedFormula' in value &&
    typeof value.sharedFormula === 'string'
  ) {
    return {
      formula: normalizeScalar(cell.formula || value.sharedFormula) as string,
      result: normalizeScalar(value.result),
      ...(cell.numFmt ? { numberFormat: cell.numFmt } : {}),
    };
  }
  if (typeof value === 'object' && 'richText' in value) {
    return normalizeScalar(value.richText.map((run) => run.text).join(''));
  }
  if (typeof value === 'object' && 'hyperlink' in value) {
    return {
      text: normalizeScalar(value.text) as string,
      hyperlink: normalizeScalar(value.hyperlink) as string,
    };
  }
  if (typeof value === 'object' && 'error' in value) return { error: value.error };
  return normalizeScalar(cell.text);
};

const toExcelJsBuffer = (buffer: Buffer): ArrayBuffer =>
  buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;

const boundRowsForOutput = (
  rows: SpreadsheetDisplayValue[][],
  rowOffset: number,
  fallbackNextOffset: number | null,
): { rows: SpreadsheetDisplayValue[][]; nextRowOffset: number | null } => {
  const bounded: SpreadsheetDisplayValue[][] = [];
  let outputChars = 0;
  for (const row of rows) {
    const rowChars = JSON.stringify(row).length;
    if (bounded.length > 0 && outputChars + rowChars > MAX_SPREADSHEET_OUTPUT_CHARS) break;
    bounded.push(row);
    outputChars += rowChars;
  }
  return {
    rows: bounded,
    nextRowOffset: bounded.length < rows.length ? rowOffset + bounded.length : fallbackNextOffset,
  };
};

const getExcelJsUsedBounds = (worksheet: ExcelJS.Worksheet): RangeBounds => {
  const dimensions = worksheet.dimensions;
  if (dimensions.top === 0 || dimensions.left === 0) {
    return { startRow: 1, startColumn: 1, endRow: 1, endColumn: 1 };
  }
  return {
    startRow: dimensions.top,
    startColumn: dimensions.left,
    endRow: dimensions.bottom,
    endColumn: dimensions.right,
  };
};

const assertSpreadsheetSize = (rows: number, columns: number): void => {
  if (rows * columns > MAX_SPREADSHEET_CELLS) {
    throw new ProjectFileError(
      `工作表使用范围过大（约 ${rows * columns} 个单元格），请缩小文件后再读取。`,
      'SPREADSHEET_LIMIT',
    );
  }
};

const assertWorkbookSheetCount = (count: number): void => {
  if (count > MAX_WORKSHEETS) {
    throw new ProjectFileError(
      `工作簿包含 ${count} 张工作表，超过当前 ${MAX_WORKSHEETS} 张上限。`,
      'SPREADSHEET_LIMIT',
    );
  }
};

const assertValidWorksheetName = (name: string): void => {
  assertXml10Text(name, '工作表名称包含 XLSX 无法无损保存的字符', 'INVALID_SHEET_NAME');
  if (
    name.trim().length === 0 ||
    name.length > 31 ||
    INVALID_WORKSHEET_NAME_CHARACTER.test(name) ||
    name.startsWith("'") ||
    name.endsWith("'")
  ) {
    throw new ProjectFileError(
      '工作表名称必须为 1-31 个字符，且不能包含 \\ / ? * [ ] : 或以单引号开头/结尾',
      'INVALID_SHEET_NAME',
    );
  }
};

const inspectXlsxXml = async (buffer: Buffer, rejectExtensions: boolean): Promise<void> => {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer, { checkCRC32: true, createFolders: false });
  } catch {
    throw new ProjectFileError('无法解析 XLSX 压缩包', 'CORRUPT_SPREADSHEET');
  }
  let cellCount = 0;
  const totals: XmlComplexityStats = {
    sourceChars: 0,
    elements: 0,
    maxDepth: 0,
    textChars: 0,
    attributes: 0,
    attributeChars: 0,
  };
  const xmlParts = Object.values(zip.files).filter(
    (entry) =>
      !entry.dir &&
      (/^(?:xl|docProps)\/.+\.(?:xml|rels)$/i.test(entry.name) ||
        /^_rels\/.+\.rels$/i.test(entry.name) ||
        /^\[Content_Types\]\.xml$/i.test(entry.name)),
  );
  for (const part of xmlParts) {
    const xml = await part.async('string');
    const stats = assertXmlComplexity(
      xml,
      `XLSX 部件 ${part.name} `,
      'CORRUPT_SPREADSHEET',
      XLSX_XML_PART_LIMITS,
      'SPREADSHEET_XML_LIMIT',
    );
    totals.sourceChars += stats.sourceChars;
    totals.elements += stats.elements;
    totals.maxDepth = Math.max(totals.maxDepth, stats.maxDepth);
    totals.textChars += stats.textChars;
    totals.attributes += stats.attributes;
    totals.attributeChars += stats.attributeChars;
    if (
      totals.sourceChars > XLSX_XML_TOTAL_LIMITS.sourceChars ||
      totals.elements > XLSX_XML_TOTAL_LIMITS.elements ||
      totals.textChars > XLSX_XML_TOTAL_LIMITS.textChars ||
      totals.attributes > XLSX_XML_TOTAL_LIMITS.attributes ||
      totals.attributeChars > XLSX_XML_TOTAL_LIMITS.attributeChars
    ) {
      throw new ProjectFileError(
        'XLSX XML 总复杂度过高，已拒绝处理。请拆分工作簿后重试。',
        'SPREADSHEET_XML_LIMIT',
      );
    }
    if (rejectExtensions) {
      const unsupportedElements = /^xl\/workbook\.xml$/i.test(part.name)
        ? UNSUPPORTED_WORKBOOK_ELEMENTS
        : /^xl\/worksheets\/[^/]+\.xml$/i.test(part.name)
          ? UNSUPPORTED_WORKSHEET_ELEMENTS
          : [];
      const unsupportedElement = unsupportedElements.find((localName) =>
        new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${localName}\\b`, 'i').test(xml),
      );
      if (unsupportedElement) {
        throw new ProjectFileError(
          `工作簿部件 ${part.name} 包含当前重写器无法可靠保留的结构（${unsupportedElement}）；已拒绝写回，仍可只读分析。`,
          'UNSUPPORTED_XLSX_FEATURE',
        );
      }
    }
    if (rejectExtensions && /^xl\/styles\.xml$/i.test(part.name)) {
      if (/<(?:[A-Za-z_][\w.-]*:)?AlternateContent\b/i.test(xml)) {
        throw new ProjectFileError(
          '工作簿样式包含无法可靠保留的兼容扩展，已拒绝写回。',
          'UNSUPPORTED_XLSX_FEATURE',
        );
      }
      XLSX_EXTENSION_URI_PATTERN.lastIndex = 0;
      const extensionUris: string[] = [];
      let extensionMatch: RegExpExecArray | null;
      while ((extensionMatch = XLSX_EXTENSION_URI_PATTERN.exec(xml))) {
        extensionUris.push(extensionMatch[2].toLowerCase());
      }
      if (
        XLSX_EXTENSION_XML_PATTERN.test(xml) &&
        (extensionUris.length === 0 ||
          extensionUris.some((uri) => !ALLOWED_STYLES_EXTENSION_URIS.has(uri)))
      ) {
        throw new ProjectFileError(
          '工作簿样式包含无法可靠保留的扩展结构，已拒绝写回。',
          'UNSUPPORTED_XLSX_FEATURE',
        );
      }
    }
    const extensionSensitivePart = /^xl\/(?:workbook|worksheets\/[^/]+|tables\/[^/]+)\.xml$/i.test(
      part.name,
    );
    if (rejectExtensions && extensionSensitivePart && XLSX_EXTENSION_XML_PATTERN.test(xml)) {
      throw new ProjectFileError(
        `工作簿部件 ${part.name} 包含扩展结构；为避免丢失高级 Excel 功能，已拒绝写回。`,
        'UNSUPPORTED_XLSX_FEATURE',
      );
    }
    if (!/^xl\/worksheets\//i.test(part.name)) continue;
    XLSX_CELL_XML_PATTERN.lastIndex = 0;
    while (XLSX_CELL_XML_PATTERN.exec(xml)) {
      cellCount += 1;
      if (cellCount > MAX_SPREADSHEET_CELLS) {
        throw new ProjectFileError(
          `工作簿单元格数量超过 ${MAX_SPREADSHEET_CELLS} 上限。`,
          'SPREADSHEET_LIMIT',
        );
      }
    }
  }
};

const readXlsx = async (
  buffer: Buffer,
  relativePath: string,
  sha256: string,
  options: Required<Omit<SpreadsheetReadOptions, 'sheet' | 'range'>> &
    Pick<SpreadsheetReadOptions, 'sheet' | 'range'>,
): Promise<SpreadsheetReadResult> => {
  const archive = await inspectOfficeArchive(buffer);
  if (!archive.entries.has('[Content_Types].xml') || !archive.entries.has('xl/workbook.xml')) {
    throw new ProjectFileError('XLSX 缺少必要的工作簿结构', 'CORRUPT_SPREADSHEET');
  }
  await inspectXlsxXml(buffer, false);

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(toExcelJsBuffer(buffer));
  } catch {
    return readWithSheetJs(buffer, relativePath, sha256, options, 'xlsx');
  }
  const worksheets = workbook.worksheets;
  assertWorkbookSheetCount(worksheets.length);
  if (worksheets.length === 0) {
    throw new ProjectFileError('工作簿中没有工作表', 'EMPTY_WORKBOOK');
  }
  const worksheet = options.sheet ? workbook.getWorksheet(options.sheet) : worksheets[0];
  if (!worksheet) {
    throw new ProjectFileError(`找不到工作表：${options.sheet}`, 'SHEET_NOT_FOUND');
  }

  const used = getExcelJsUsedBounds(worksheet);
  const sourceBounds = options.range ? parseSpreadsheetRange(options.range) : used;
  const selected = clampReadBounds(
    sourceBounds,
    options.rowOffset,
    options.rowLimit,
    options.columnLimit,
  );
  const rows: SpreadsheetDisplayValue[][] = [];
  for (let row = selected.bounds.startRow; row <= selected.bounds.endRow; row += 1) {
    const values: SpreadsheetDisplayValue[] = [];
    for (
      let column = selected.bounds.startColumn;
      column <= selected.bounds.endColumn;
      column += 1
    ) {
      values.push(formatExcelJsCell(worksheet.getCell(row, column)));
    }
    rows.push(values);
  }
  const bounded = boundRowsForOutput(rows, options.rowOffset, selected.nextRowOffset);

  return {
    path: relativePath,
    sha256,
    format: 'xlsx',
    sheets: worksheets.map((sheet) => {
      const bounds = getExcelJsUsedBounds(sheet);
      return {
        name: sheet.name,
        rows: sheet.actualRowCount === 0 ? 0 : bounds.endRow - bounds.startRow + 1,
        columns: sheet.actualColumnCount === 0 ? 0 : bounds.endColumn - bounds.startColumn + 1,
      };
    }),
    selectedSheet: worksheet.name,
    selectedRange: formatSelectedRange(selected.bounds, sourceBounds),
    rows: bounded.rows,
    rowOffset: options.rowOffset,
    nextRowOffset: bounded.nextRowOffset,
    legacyReadOnly: false,
  };
};

const formatSheetJsCell = (cell: XLSX.CellObject | undefined): SpreadsheetDisplayValue => {
  if (!cell) return null;
  if (cell.f) {
    return {
      formula: cell.f,
      result: normalizeScalar(cell.v),
      ...(cell.z ? { numberFormat: String(cell.z) } : {}),
    };
  }
  if (cell.t === 'd' && cell.v instanceof Date) return cell.v.toISOString();
  if (cell.t === 'e') return { error: String(cell.w || cell.v) };
  return normalizeScalar(cell.v);
};

const readWithSheetJs = (
  buffer: Buffer,
  relativePath: string,
  sha256: string,
  options: Required<Omit<SpreadsheetReadOptions, 'sheet' | 'range'>> &
    Pick<SpreadsheetReadOptions, 'sheet' | 'range'>,
  format: 'xls' | 'xlsx',
): SpreadsheetReadResult => {
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, {
      type: 'buffer',
      cellDates: true,
      cellFormula: true,
      cellStyles: true,
      sheetStubs: true,
    });
  } catch {
    throw new ProjectFileError(
      '当前读取器无法解析该表格，尚不能判断文件是否损坏，请检查格式兼容性或加密情况。',
      'SPREADSHEET_PARSE_FAILED',
    );
  }
  if (workbook.SheetNames.length === 0) {
    throw new ProjectFileError('工作簿中没有工作表', 'EMPTY_WORKBOOK');
  }
  assertWorkbookSheetCount(workbook.SheetNames.length);
  const actualCellCount = workbook.SheetNames.reduce(
    (total, name) =>
      total + Object.keys(workbook.Sheets[name] || {}).filter((key) => !key.startsWith('!')).length,
    0,
  );
  if (actualCellCount > MAX_SPREADSHEET_CELLS) {
    throw new ProjectFileError(
      `工作簿单元格数量超过 ${MAX_SPREADSHEET_CELLS} 上限。`,
      'SPREADSHEET_LIMIT',
    );
  }
  const sheetName = options.sheet || workbook.SheetNames[0];
  const worksheet = workbook.Sheets[sheetName];
  if (!worksheet) throw new ProjectFileError(`找不到工作表：${sheetName}`, 'SHEET_NOT_FOUND');

  const decoded = XLSX.utils.decode_range(worksheet['!ref'] || 'A1:A1');
  const used: RangeBounds = {
    startRow: decoded.s.r + 1,
    startColumn: decoded.s.c + 1,
    endRow: decoded.e.r + 1,
    endColumn: decoded.e.c + 1,
  };
  const sourceBounds = options.range ? parseSpreadsheetRange(options.range) : used;
  const selected = clampReadBounds(
    sourceBounds,
    options.rowOffset,
    options.rowLimit,
    options.columnLimit,
  );
  const rows: SpreadsheetDisplayValue[][] = [];
  for (let row = selected.bounds.startRow; row <= selected.bounds.endRow; row += 1) {
    const values: SpreadsheetDisplayValue[] = [];
    for (
      let column = selected.bounds.startColumn;
      column <= selected.bounds.endColumn;
      column += 1
    ) {
      const address = XLSX.utils.encode_cell({ r: row - 1, c: column - 1 });
      values.push(formatSheetJsCell(worksheet[address]));
    }
    rows.push(values);
  }
  const bounded = boundRowsForOutput(rows, options.rowOffset, selected.nextRowOffset);

  const sheets = workbook.SheetNames.map((name) => {
    const range = XLSX.utils.decode_range(workbook.Sheets[name]?.['!ref'] || 'A1:A1');
    return { name, rows: range.e.r + 1, columns: range.e.c + 1 };
  });
  return {
    path: relativePath,
    sha256,
    format,
    sheets,
    selectedSheet: sheetName,
    selectedRange: formatSelectedRange(selected.bounds, sourceBounds),
    rows: bounded.rows,
    rowOffset: options.rowOffset,
    nextRowOffset: bounded.nextRowOffset,
    legacyReadOnly: format === 'xls',
    ...(format === 'xlsx'
      ? {
          compatibilityReadOnly: true,
          warning: '已使用兼容读取器读取；当前编辑器无法安全写回此文件，仅支持只读分析。',
        }
      : {}),
  };
};

const decodeDelimitedBuffer = (buffer: Buffer): string => {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw new ProjectFileError(
      'CSV/TSV 必须使用 UTF-8 编码；为避免乱码，已拒绝读取或写回。',
      'INVALID_TEXT_ENCODING',
    );
  }
};

const assertDelimitedCellBudget = (source: string, delimiter: ',' | '\t'): void => {
  let inQuotes = false;
  let cellCount = source.length > 0 ? 1 : 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === '"') {
      if (inQuotes && source[index + 1] === '"') {
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    const isRecordBreak = character === '\n' || (character === '\r' && source[index + 1] !== '\n');
    if (!inQuotes && (character === delimiter || isRecordBreak)) {
      cellCount += 1;
      if (cellCount > MAX_SPREADSHEET_CELLS) {
        throw new ProjectFileError(
          `CSV/TSV 单元格数量超过 ${MAX_SPREADSHEET_CELLS} 上限。`,
          'SPREADSHEET_LIMIT',
        );
      }
    }
  }
};

const parseDelimitedRows = (buffer: Buffer, delimiter: ',' | '\t'): string[][] => {
  const source = decodeDelimitedBuffer(buffer);
  assertDelimitedCellBudget(source, delimiter);
  try {
    return parseDelimited(source, {
      delimiter,
      bom: true,
      relax_column_count: true,
      skip_empty_lines: false,
    }) as string[][];
  } catch {
    throw new ProjectFileError(
      '无法解析分隔文本，文件中的引号或换行可能不完整',
      'CORRUPT_SPREADSHEET',
    );
  }
};

const readDelimited = (
  buffer: Buffer,
  relativePath: string,
  sha256: string,
  extension: '.csv' | '.tsv',
  options: Required<Omit<SpreadsheetReadOptions, 'sheet' | 'range'>> &
    Pick<SpreadsheetReadOptions, 'sheet' | 'range'>,
): SpreadsheetReadResult => {
  if (options.sheet && options.sheet !== 'Sheet1') {
    throw new ProjectFileError('CSV/TSV 只有一个工作表 Sheet1', 'SHEET_NOT_FOUND');
  }
  const allRows = parseDelimitedRows(buffer, extension === '.csv' ? ',' : '\t');
  const maxColumns = allRows.reduce((max, row) => Math.max(max, row.length), 1);
  assertSpreadsheetSize(Math.max(1, allRows.length), maxColumns);
  const used: RangeBounds = {
    startRow: 1,
    startColumn: 1,
    endRow: Math.max(1, allRows.length),
    endColumn: maxColumns,
  };
  const sourceBounds = options.range ? parseSpreadsheetRange(options.range) : used;
  const selected = clampReadBounds(
    sourceBounds,
    options.rowOffset,
    options.rowLimit,
    options.columnLimit,
  );
  const rows: SpreadsheetDisplayValue[][] = [];
  for (let row = selected.bounds.startRow; row <= selected.bounds.endRow; row += 1) {
    const sourceRow = allRows[row - 1] || [];
    const values: SpreadsheetDisplayValue[] = [];
    for (
      let column = selected.bounds.startColumn;
      column <= selected.bounds.endColumn;
      column += 1
    ) {
      values.push(normalizeScalar(sourceRow[column - 1]));
    }
    rows.push(values);
  }
  const bounded = boundRowsForOutput(rows, options.rowOffset, selected.nextRowOffset);
  return {
    path: relativePath,
    sha256,
    format: extension.slice(1),
    sheets: [{ name: 'Sheet1', rows: allRows.length, columns: maxColumns }],
    selectedSheet: 'Sheet1',
    selectedRange: formatSelectedRange(selected.bounds, sourceBounds),
    rows: bounded.rows,
    rowOffset: options.rowOffset,
    nextRowOffset: bounded.nextRowOffset,
    legacyReadOnly: false,
  };
};

export const readSpreadsheetFile = async (
  projectId: string,
  relativePath: string,
  options: SpreadsheetReadOptions = {},
): Promise<SpreadsheetReadResult> => {
  const { buffer, sha256, extension } = readProjectFileBuffer(projectId, relativePath);
  const normalizedOptions = {
    ...options,
    rowOffset: Math.max(0, options.rowOffset ?? 0),
    rowLimit: Math.max(1, Math.min(options.rowLimit ?? 50, MAX_READ_ROWS)),
    columnLimit: Math.max(1, Math.min(options.columnLimit ?? 30, MAX_READ_COLUMNS)),
  };
  if (extension === '.xlsx') return readXlsx(buffer, relativePath, sha256, normalizedOptions);
  if (extension === '.xls') {
    return readWithSheetJs(buffer, relativePath, sha256, normalizedOptions, 'xls');
  }
  if (extension === '.csv' || extension === '.tsv') {
    return readDelimited(buffer, relativePath, sha256, extension, normalizedOptions);
  }
  throw new ProjectFileError('该文件不是支持的表格格式', 'INVALID_FILE_TYPE');
};

export const validateSpreadsheetBuffer = async (
  buffer: Buffer,
  extension: ProjectFileExtension,
): Promise<void> => {
  if (extension === '.xlsx') {
    const archive = await inspectOfficeArchive(buffer);
    if (!archive.entries.has('[Content_Types].xml') || !archive.entries.has('xl/workbook.xml')) {
      throw new ProjectFileError('XLSX 缺少必要的工作簿结构', 'CORRUPT_SPREADSHEET');
    }
    await inspectXlsxXml(buffer, false);
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(toExcelJsBuffer(buffer));
    } catch {
      readWithSheetJs(buffer, '', '', { rowOffset: 0, rowLimit: 1, columnLimit: 1 }, 'xlsx');
      return;
    }
    assertWorkbookSheetCount(workbook.worksheets.length);
    if (workbook.worksheets.length === 0) {
      throw new ProjectFileError('工作簿中没有工作表', 'EMPTY_WORKBOOK');
    }
    return;
  }
  if (extension === '.xls') {
    let workbook: XLSX.WorkBook;
    try {
      workbook = XLSX.read(buffer, { type: 'buffer', bookSheets: true });
    } catch {
      throw new ProjectFileError(
        '当前读取器无法解析 XLS，尚不能判断文件是否损坏，请检查格式兼容性或加密情况。',
        'SPREADSHEET_PARSE_FAILED',
      );
    }
    assertWorkbookSheetCount(workbook.SheetNames.length);
    if (workbook.SheetNames.length === 0) {
      throw new ProjectFileError('工作簿中没有工作表', 'EMPTY_WORKBOOK');
    }
    return;
  }
  if (extension === '.csv' || extension === '.tsv') {
    parseDelimitedRows(buffer, extension === '.csv' ? ',' : '\t');
    return;
  }
  throw new ProjectFileError('该文件不是支持的表格格式', 'INVALID_FILE_TYPE');
};

const assertEditMatrix = (values: SpreadsheetCellInput[][]): void => {
  if (values.length === 0 || values.length > MAX_EDIT_ROWS) {
    throw new ProjectFileError(`一次必须写入 1-${MAX_EDIT_ROWS} 行`, 'SPREADSHEET_LIMIT');
  }
  const width = values[0]?.length || 0;
  if (width === 0 || width > MAX_EDIT_COLUMNS || values.some((row) => row.length !== width)) {
    throw new ProjectFileError(
      `values_json 必须是每行等宽的二维数组，且每行不超过 ${MAX_EDIT_COLUMNS} 列`,
      'INVALID_SPREADSHEET_VALUES',
    );
  }
  for (const row of values) {
    for (const value of row) {
      if (typeof value === 'object' && value !== null && !('formula' in value)) {
        throw new ProjectFileError(
          '表格对象值只能使用 {"formula":"A1+B1","result":3} 形式',
          'INVALID_SPREADSHEET_VALUES',
        );
      }
      if (typeof value === 'string') {
        assertXml10Text(
          value,
          '表格文本包含 XLSX 无法无损保存的 XML 字符',
          'INVALID_SPREADSHEET_VALUES',
        );
      } else if (typeof value === 'object' && value !== null) {
        if (typeof value.formula !== 'string') {
          throw new ProjectFileError(
            '公式对象的 formula 必须是字符串',
            'INVALID_SPREADSHEET_VALUES',
          );
        }
        assertXml10Text(
          value.formula,
          '表格公式包含 XLSX 无法无损保存的 XML 字符',
          'INVALID_SPREADSHEET_VALUES',
        );
        if (typeof value.result === 'string') {
          assertXml10Text(
            value.result,
            '公式缓存结果包含 XLSX 无法无损保存的 XML 字符',
            'INVALID_SPREADSHEET_VALUES',
          );
        }
      }
      const numericValue =
        typeof value === 'object' && value !== null && 'formula' in value ? value.result : value;
      if (typeof numericValue === 'number') {
        if (!Number.isFinite(numericValue)) {
          throw new ProjectFileError('表格数值必须是有限值', 'INVALID_SPREADSHEET_VALUES');
        }
        if (Number.isInteger(numericValue) && !Number.isSafeInteger(numericValue)) {
          throw new ProjectFileError(
            '表格整数超出安全范围；为避免精度损失，请改用文本保存该值',
            'UNSAFE_SPREADSHEET_NUMBER',
          );
        }
        if (Object.is(numericValue, -0)) {
          throw new ProjectFileError(
            '表格数值 -0 无法稳定往返；请改用文本保存该值',
            'UNSAFE_SPREADSHEET_NUMBER',
          );
        }
      }
    }
  }
};

const getWriteBounds = (range: string, values: SpreadsheetCellInput[][]): RangeBounds => {
  const parsed = parseSpreadsheetRange(range);
  const rows = values.length;
  const columns = values[0].length;
  const isAnchor = parsed.startRow === parsed.endRow && parsed.startColumn === parsed.endColumn;
  if (isAnchor) {
    const expanded = {
      ...parsed,
      endRow: parsed.startRow + rows - 1,
      endColumn: parsed.startColumn + columns - 1,
    };
    if (expanded.endRow > 1_048_576 || expanded.endColumn > 16_384) {
      throw new ProjectFileError('写入区域超出 Excel 支持范围', 'INVALID_RANGE');
    }
    return expanded;
  }
  if (
    parsed.endRow - parsed.startRow + 1 !== rows ||
    parsed.endColumn - parsed.startColumn + 1 !== columns
  ) {
    throw new ProjectFileError('values_json 的行列数必须与 range 完全一致', 'RANGE_SIZE_MISMATCH');
  }
  return parsed;
};

const rangesIntersect = (left: RangeBounds, right: RangeBounds): boolean =>
  left.startRow <= right.endRow &&
  left.endRow >= right.startRow &&
  left.startColumn <= right.endColumn &&
  left.endColumn >= right.startColumn;

const getProtectedFormulaRanges = (worksheet: ExcelJS.Worksheet): RangeBounds[] => {
  const ranges: RangeBounds[] = [];
  worksheet.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      const value = cell.value;
      if (!value || typeof value !== 'object') return;
      const formula = value as { shareType?: unknown; ref?: unknown };
      if (
        (formula.shareType !== 'shared' && formula.shareType !== 'array') ||
        typeof formula.ref !== 'string'
      ) {
        return;
      }
      try {
        const localReference = formula.ref
          .slice(formula.ref.lastIndexOf('!') + 1)
          .replace(/\$/g, '');
        ranges.push(parseSpreadsheetRange(localReference));
      } catch {
        throw new ProjectFileError(
          `工作表 ${worksheet.name} 包含无法识别的共享或数组公式范围，已拒绝写回。`,
          'UNSUPPORTED_XLSX_FEATURE',
        );
      }
    });
  });
  return ranges;
};

const assertNoDangerousWorkbookFormulas = (
  workbook: ExcelJS.Workbook,
  targetWorksheet: ExcelJS.Worksheet,
  targetBounds: RangeBounds,
): void => {
  for (const worksheet of workbook.worksheets) {
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        if (
          worksheet === targetWorksheet &&
          cell.fullAddress.row >= targetBounds.startRow &&
          cell.fullAddress.row <= targetBounds.endRow &&
          cell.fullAddress.col >= targetBounds.startColumn &&
          cell.fullAddress.col <= targetBounds.endColumn
        ) {
          return;
        }
        const formula = cell.formula;
        if (formula) {
          assertSafeXlsxFormula(formula, `工作表 ${worksheet.name} 的单元格 ${cell.address} 公式`);
        }
      });
    });
  }
};

const assertEditableXlsxArchive = async (buffer: Buffer): Promise<OfficeArchiveInfo> => {
  const archive = await inspectOfficeArchive(buffer);
  const unsupported = [...archive.entries].find((entry) =>
    UNSAFE_XLSX_EDIT_PREFIXES.some((prefix) => entry.toLowerCase().startsWith(prefix)),
  );
  if (unsupported) {
    throw new ProjectFileError(
      `该工作簿包含当前编辑器无法可靠保留的高级对象（${unsupported}）。为避免损坏，已拒绝写回；仍可只读分析。`,
      'UNSUPPORTED_XLSX_FEATURE',
    );
  }
  await inspectXlsxXml(buffer, true);
  return archive;
};

const assertXlsxEntriesPreserved = (before: OfficeArchiveInfo, after: OfficeArchiveInfo): void => {
  const removed = [...before.entries].filter(
    (entry) => !after.entries.has(entry) && !ALLOWED_REMOVED_XLSX_ENTRIES.has(entry),
  );
  if (removed.length > 0) {
    throw new ProjectFileError(
      `该工作簿包含当前编辑器无法可靠保留的部件（${removed.slice(0, 3).join('、')}）。为避免损坏，已拒绝写回；仍可只读分析。`,
      'UNSUPPORTED_XLSX_FEATURE',
    );
  }
};

const toExcelJsValue = (value: SpreadsheetCellInput): ExcelJS.CellValue => {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  const formula = value.formula.trim().replace(/^=/, '');
  if (!formula) {
    throw new ProjectFileError('formula 不能为空', 'INVALID_SPREADSHEET_VALUES');
  }
  assertSafeXlsxFormula(formula);
  return value.result === null || value.result === undefined
    ? { formula }
    : { formula, result: value.result };
};

const assertWrittenXlsxValues = (
  worksheet: ExcelJS.Worksheet,
  bounds: RangeBounds,
  values: SpreadsheetCellInput[][],
): void => {
  for (let row = 0; row < values.length; row += 1) {
    for (let column = 0; column < values[row].length; column += 1) {
      const expected = toExcelJsValue(values[row][column]);
      const actual = worksheet.getCell(bounds.startRow + row, bounds.startColumn + column).value;
      const matches =
        expected !== null && typeof expected === 'object' && 'formula' in expected
          ? actual !== null &&
            typeof actual === 'object' &&
            'formula' in actual &&
            actual.formula === expected.formula &&
            Object.is(actual.result, expected.result)
          : Object.is(actual, expected);
      if (!matches) {
        throw new ProjectFileError(
          'XLSX 写入值无法无损往返，已拒绝保存。',
          'XLSX_ROUND_TRIP_FAILED',
        );
      }
    }
  }
};

const writeXlsx = async (source: Buffer | null, input: SpreadsheetEditInput): Promise<Buffer> => {
  const workbook = new ExcelJS.Workbook();
  let sourceArchive: OfficeArchiveInfo | null = null;
  if (source) {
    sourceArchive = await assertEditableXlsxArchive(source);
    try {
      await workbook.xlsx.load(toExcelJsBuffer(source));
    } catch {
      throw new ProjectFileError(
        '当前编辑器无法安全解析并写回此 XLSX，已拒绝修改；可尝试只读分析。这不代表文件损坏。',
        'UNSUPPORTED_XLSX_FEATURE',
      );
    }
  }
  let worksheet = input.sheet ? workbook.getWorksheet(input.sheet) : workbook.worksheets[0];
  if (!worksheet && source) {
    throw new ProjectFileError(`找不到工作表：${input.sheet || ''}`, 'SHEET_NOT_FOUND');
  }
  if (!worksheet) worksheet = workbook.addWorksheet(input.sheet || 'Sheet1');

  const protection = (
    worksheet as ExcelJS.Worksheet & {
      sheetProtection?: { sheet?: boolean } | null;
    }
  ).sheetProtection;
  if (source && protection?.sheet === true) {
    throw new ProjectFileError(
      `工作表 ${worksheet.name} 已启用保护，Agent 不会绕过用户的防改设置。`,
      'PROTECTED_WORKSHEET_READ_ONLY',
    );
  }

  const bounds = getWriteBounds(input.range, input.values);
  if (source) assertNoDangerousWorkbookFormulas(workbook, worksheet, bounds);
  const protectedFormulaRange = getProtectedFormulaRanges(worksheet).find((range) =>
    rangesIntersect(range, bounds),
  );
  if (protectedFormulaRange) {
    throw new ProjectFileError(
      `写入范围与共享或数组公式区域 ${formatRange(protectedFormulaRange)} 重叠。为避免破坏公式组，已拒绝修改。`,
      'PROTECTED_FORMULA_RANGE',
    );
  }
  for (let row = 0; row < input.values.length; row += 1) {
    for (let column = 0; column < input.values[row].length; column += 1) {
      const cell = worksheet.getCell(bounds.startRow + row, bounds.startColumn + column);
      if (cell.isMerged && cell.master.address !== cell.address) {
        throw new ProjectFileError(
          `单元格 ${cell.address} 属于合并区域，实际主单元格是 ${cell.master.address}。请改写主单元格，避免误修改。`,
          'MERGED_CELL_TARGET',
        );
      }
      cell.value = toExcelJsValue(input.values[row][column]);
    }
  }
  workbook.calcProperties.fullCalcOnLoad = true;
  const output = Buffer.from(await workbook.xlsx.writeBuffer());
  const outputArchive = await inspectOfficeArchive(output);
  if (sourceArchive) assertXlsxEntriesPreserved(sourceArchive, outputArchive);
  const validation = new ExcelJS.Workbook();
  await validation.xlsx.load(toExcelJsBuffer(output));
  const validationWorksheet = validation.getWorksheet(worksheet.name);
  if (!validationWorksheet) {
    throw new ProjectFileError('XLSX 写入后工作表丢失，已拒绝保存。', 'XLSX_ROUND_TRIP_FAILED');
  }
  assertWrittenXlsxValues(validationWorksheet, bounds, input.values);
  return output;
};

const writeDelimited = (
  source: Buffer | null,
  extension: '.csv' | '.tsv',
  input: SpreadsheetEditInput,
): Buffer => {
  if (input.sheet && input.sheet !== 'Sheet1') {
    throw new ProjectFileError('CSV/TSV 只有一个工作表 Sheet1', 'SHEET_NOT_FOUND');
  }
  const original = source ? decodeDelimitedBuffer(source) : '';
  const rows = source ? parseDelimitedRows(source, extension === '.csv' ? ',' : '\t') : [];
  const bounds = getWriteBounds(input.range, input.values);
  const existingColumns = rows.reduce((maximum, row) => Math.max(maximum, row.length), 0);
  assertSpreadsheetSize(
    Math.max(rows.length, bounds.endRow),
    Math.max(existingColumns, bounds.endColumn),
  );
  for (let row = 0; row < input.values.length; row += 1) {
    const targetRow = bounds.startRow + row - 1;
    while (rows.length <= targetRow) rows.push([]);
    for (let column = 0; column < input.values[row].length; column += 1) {
      const value = input.values[row][column];
      if (typeof value === 'object' && value !== null) {
        throw new ProjectFileError(
          'CSV/TSV 不支持公式对象，请写入普通文本值',
          'INVALID_SPREADSHEET_VALUES',
        );
      }
      const targetColumn = bounds.startColumn + column - 1;
      while (rows[targetRow].length <= targetColumn) rows[targetRow].push('');
      const serializedValue = value === null ? '' : String(value);
      if (typeof value === 'string' && hasDangerousDelimitedFormulaPrefix(serializedValue)) {
        throw new ProjectFileError(
          'CSV/TSV 文本不能以 =、+、- 或 @（含前导空白）开头，以免在 Excel/WPS 中被执行为公式。请改用 XLSX 的显式公式对象，或在文本前显式添加单引号。',
          'DANGEROUS_SPREADSHEET_TEXT',
        );
      }
      rows[targetRow][targetColumn] = serializedValue;
    }
  }
  const recordDelimiter = original.includes('\r\n') ? '\r\n' : '\n';
  const hadBom = original.charCodeAt(0) === 0xfeff;
  const serialized = stringifyDelimited(rows, {
    delimiter: extension === '.csv' ? ',' : '\t',
    record_delimiter: recordDelimiter,
    bom: hadBom,
  });
  parseDelimitedRows(Buffer.from(serialized, 'utf8'), extension === '.csv' ? ',' : '\t');
  return Buffer.from(serialized, 'utf8');
};

export const editSpreadsheetFile = async (
  projectId: string,
  relativePath: string,
  input: SpreadsheetEditInput,
  signal?: AbortSignal,
): Promise<{ path: string; sha256: string }> => {
  assertEditMatrix(input.values);
  const resolved = resolveProjectFilePath(projectId, relativePath, { createRoot: true });
  const extension: ProjectFileExtension = resolved.extension;
  if (extension === '.xls') {
    throw new ProjectFileError(
      '旧版 .xls 仅支持读取。请先在 Excel 中另存为 .xlsx，再让 Agent 修改，以免公式和格式丢失。',
      'LEGACY_XLS_READ_ONLY',
    );
  }
  if (extension !== '.xlsx' && extension !== '.csv' && extension !== '.tsv') {
    throw new ProjectFileError('edit_spreadsheet 不支持该文件类型', 'INVALID_FILE_TYPE');
  }
  if (extension === '.xlsx' && input.sheet !== undefined) {
    assertValidWorksheetName(input.sheet);
  }

  let source: Buffer | null = null;
  try {
    source = readProjectFileBuffer(projectId, relativePath).buffer;
  } catch (error) {
    if (!(error instanceof ProjectFileError) || error.code !== 'FILE_NOT_FOUND') throw error;
  }
  if (!source && !input.createIfMissing) {
    throw new ProjectFileError(
      '目标表格不存在；如需新建请设置 create_if_missing=true',
      'FILE_NOT_FOUND',
    );
  }
  if (source && input.createIfMissing && !input.expectedSha256) {
    throw new ProjectFileError('目标表格已存在，请先读取并传入 SHA-256 后再修改', 'FILE_EXISTS');
  }

  const output =
    extension === '.xlsx'
      ? await writeXlsx(source, input)
      : writeDelimited(source, extension, input);
  return writeProjectFileAtomic(projectId, relativePath, output, {
    expectedSha256: input.expectedSha256,
    allowCreate: input.createIfMissing === true,
    signal,
    validate:
      extension === '.xlsx'
        ? async (buffer) => {
            await inspectOfficeArchive(buffer);
            const workbook = new ExcelJS.Workbook();
            await workbook.xlsx.load(toExcelJsBuffer(buffer));
          }
        : (buffer) => {
            parseDelimitedRows(buffer, extension === '.csv' ? ',' : '\t');
          },
  });
};
