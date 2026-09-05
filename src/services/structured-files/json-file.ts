import fs from 'node:fs';
import {
  applyEdits,
  modify,
  parse,
  printParseErrorCode,
  visit,
  type FormattingOptions,
  type ParseError,
} from 'jsonc-parser';
import {
  ProjectFileError,
  readProjectFileBuffer,
  resolveProjectFilePath,
  writeProjectFileAtomic,
} from '../../main/services/project-file.js';

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface JsonReadResult {
  path: string;
  sha256: string;
  pointer: string;
  valueType: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';
  content: string;
  totalLength: number;
  offset: number;
  nextOffset: number | null;
}

export interface JsonEditInput {
  action: 'create' | 'set' | 'delete';
  pointer?: string;
  valueJson?: string;
  expectedSha256?: string;
}

const MAX_JSON_DEPTH = 100;
const MAX_JSON_NODES = 100_000;
const MAX_JSON_VALUE_INPUT = 2 * 1024 * 1024;

const decodeJsonBuffer = (buffer: Buffer): string => {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw new ProjectFileError('JSON 文件不是有效的 UTF-8 文本', 'INVALID_TEXT_ENCODING');
  }
};

const formatParseErrors = (errors: ParseError[]): string =>
  errors
    .slice(0, 5)
    .map((error) => `${printParseErrorCode(error.error)}（位置 ${error.offset}）`)
    .join('、');

const canonicalizeJsonNumber = (lexeme: string): string | null => {
  const match = lexeme.match(/^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!match) return null;
  const sign = match[1];
  const fraction = match[3] || '';
  let digits = `${match[2]}${fraction}`.replace(/^0+/, '');
  let exponent = BigInt(match[4] || '0') - BigInt(fraction.length);
  if (!digits) return sign ? '-0' : '0';
  while (digits.length > 1 && digits.endsWith('0')) {
    digits = digits.slice(0, -1);
    exponent += 1n;
  }
  return `${sign}${digits}e${exponent}`;
};

const assertLosslessJsonNumber = (sourceLexeme: string, value: number): void => {
  if (sourceLexeme.length > 1_000) {
    throw new ProjectFileError('JSON 数字文本过长，已拒绝处理', 'JSON_LIMIT');
  }
  const serialized = JSON.stringify(value);
  if (!serialized || canonicalizeJsonNumber(sourceLexeme) !== canonicalizeJsonNumber(serialized)) {
    throw new ProjectFileError(
      'JSON 数字无法无损表示；为避免精度损失，请改用字符串保存该值',
      'UNSAFE_JSON_NUMBER',
    );
  }
};

function assertSafeJsonValue(value: unknown): asserts value is JsonValue {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let nodeCount = 0;

  while (pending.length > 0) {
    const current = pending.pop()!;
    nodeCount += 1;
    if (nodeCount > MAX_JSON_NODES) {
      throw new ProjectFileError('JSON 节点数量过多，已拒绝处理', 'JSON_LIMIT');
    }
    if (current.depth > MAX_JSON_DEPTH) {
      throw new ProjectFileError('JSON 嵌套层级过深，已拒绝处理', 'JSON_LIMIT');
    }

    const currentValue = current.value;
    if (
      currentValue === null ||
      typeof currentValue === 'string' ||
      typeof currentValue === 'boolean'
    ) {
      continue;
    }
    if (typeof currentValue === 'number') {
      if (!Number.isFinite(currentValue)) {
        throw new ProjectFileError('JSON 数字必须是有限值', 'INVALID_JSON_VALUE');
      }
      if (Number.isInteger(currentValue) && !Number.isSafeInteger(currentValue)) {
        throw new ProjectFileError(
          'JSON 整数超出安全范围；为避免精度损失，请改用字符串保存该值',
          'UNSAFE_JSON_NUMBER',
        );
      }
      continue;
    }
    if (Array.isArray(currentValue)) {
      for (const item of currentValue) pending.push({ value: item, depth: current.depth + 1 });
      continue;
    }
    if (typeof currentValue === 'object') {
      for (const [key, item] of Object.entries(currentValue)) {
        if (key === '__proto__') {
          throw new ProjectFileError('JSON 不允许 __proto__ 键', 'UNSAFE_JSON_KEY');
        }
        pending.push({ value: item, depth: current.depth + 1 });
      }
      continue;
    }
    throw new ProjectFileError('JSON 中包含不支持的值类型', 'INVALID_JSON_VALUE');
  }
}

export const parseLosslessJson = (text: string): JsonValue => {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const errors: ParseError[] = [];
  const objectKeys: Array<Set<string>> = [];
  let duplicateKey: string | undefined;
  let unsafeKey: string | undefined;
  let nodeCount = 0;
  let depth = 0;
  const countNode = (): void => {
    nodeCount += 1;
    if (nodeCount > MAX_JSON_NODES) {
      throw new ProjectFileError('JSON 节点数量过多，已拒绝处理', 'JSON_LIMIT');
    }
    if (depth > MAX_JSON_DEPTH) {
      throw new ProjectFileError('JSON 嵌套层级过深，已拒绝处理', 'JSON_LIMIT');
    }
  };
  visit(
    source,
    {
      onObjectBegin: () => {
        countNode();
        objectKeys.push(new Set());
        depth += 1;
      },
      onObjectProperty: (property) => {
        const keys = objectKeys[objectKeys.length - 1];
        if (keys.has(property)) duplicateKey ??= property;
        if (property === '__proto__') unsafeKey ??= property;
        keys.add(property);
      },
      onObjectEnd: () => {
        depth -= 1;
        objectKeys.pop();
      },
      onArrayBegin: () => {
        countNode();
        depth += 1;
      },
      onArrayEnd: () => {
        depth -= 1;
      },
      onLiteralValue: (value, offset, length) => {
        countNode();
        if (typeof value === 'number')
          assertLosslessJsonNumber(source.slice(offset, offset + length), value);
      },
      onError: (error, offset, length) => {
        errors.push({ error, offset, length });
      },
    },
    {
      allowTrailingComma: false,
      disallowComments: true,
      allowEmptyContent: false,
    },
  );
  if (errors.length > 0) {
    throw new ProjectFileError(`JSON 格式错误：${formatParseErrors(errors)}`, 'INVALID_JSON');
  }
  if (duplicateKey !== undefined) {
    throw new ProjectFileError(
      `JSON 包含重复键 ${JSON.stringify(duplicateKey)}，无法安全定点修改`,
      'DUPLICATE_JSON_KEY',
    );
  }
  if (unsafeKey !== undefined) {
    throw new ProjectFileError('JSON 不允许 __proto__ 键', 'UNSAFE_JSON_KEY');
  }
  const parseErrors: ParseError[] = [];
  const value = parse(source, parseErrors, {
    allowTrailingComma: false,
    disallowComments: true,
    allowEmptyContent: false,
  }) as unknown;
  if (parseErrors.length > 0) {
    throw new ProjectFileError(`JSON 格式错误：${formatParseErrors(parseErrors)}`, 'INVALID_JSON');
  }
  assertSafeJsonValue(value);
  return value;
};

export const validateJsonBuffer = (buffer: Buffer): void => {
  parseLosslessJson(decodeJsonBuffer(buffer));
};

const parseJsonPointer = (pointer: string): string[] => {
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) {
    throw new ProjectFileError('JSON Pointer 必须为空或以 / 开头', 'INVALID_JSON_POINTER');
  }

  return pointer
    .slice(1)
    .split('/')
    .map((segment) => {
      if (/~(?:[^01]|$)/.test(segment)) {
        throw new ProjectFileError('JSON Pointer 包含无效的 ~ 转义', 'INVALID_JSON_POINTER');
      }
      const decoded = segment.replace(/~1/g, '/').replace(/~0/g, '~');
      if (decoded === '__proto__') {
        throw new ProjectFileError('JSON Pointer 不允许访问 __proto__', 'UNSAFE_JSON_KEY');
      }
      return decoded;
    });
};

const resolveJsonPath = (
  root: JsonValue,
  segments: string[],
  allowMissingLeaf = false,
): Array<string | number> => {
  let current: JsonValue = root;
  const pathSegments: Array<string | number> = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const isLeaf = index === segments.length - 1;
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(segment)) {
        throw new ProjectFileError('数组路径必须使用非负整数索引', 'INVALID_JSON_POINTER');
      }
      const arrayIndex = Number(segment);
      if (arrayIndex < current.length) {
        pathSegments.push(arrayIndex);
        current = current[arrayIndex];
        continue;
      }
      if (allowMissingLeaf && isLeaf && arrayIndex === current.length) {
        pathSegments.push(arrayIndex);
        return pathSegments;
      }
      throw new ProjectFileError('JSON Pointer 指向的数组元素不存在', 'JSON_POINTER_NOT_FOUND');
    }
    if (current !== null && typeof current === 'object') {
      pathSegments.push(segment);
      if (Object.prototype.hasOwnProperty.call(current, segment)) {
        current = current[segment];
        continue;
      }
      if (allowMissingLeaf && isLeaf) return pathSegments;
      throw new ProjectFileError('JSON Pointer 指向的对象属性不存在', 'JSON_POINTER_NOT_FOUND');
    }
    throw new ProjectFileError('JSON Pointer 不能继续穿过基础值', 'JSON_POINTER_NOT_FOUND');
  }
  return pathSegments;
};

const getJsonPointerValue = (root: JsonValue, segments: string[]): JsonValue => {
  let current: JsonValue = root;
  for (const segment of resolveJsonPath(root, segments)) {
    if (Array.isArray(current) && typeof segment === 'number') {
      current = current[segment];
      continue;
    }
    if (
      current !== null &&
      !Array.isArray(current) &&
      typeof current === 'object' &&
      typeof segment === 'string' &&
      Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      current = current[segment];
      continue;
    }
    throw new ProjectFileError('JSON Pointer 指向的值不存在', 'JSON_POINTER_NOT_FOUND');
  }
  return current;
};

const getValueType = (value: JsonValue): JsonReadResult['valueType'] => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value as JsonReadResult['valueType'];
};

const detectFormatting = (source: string): FormattingOptions => {
  const indentation = source.match(/\n([ \t]+)\S/);
  const whitespace = indentation?.[1] || '  ';
  return {
    insertSpaces: !whitespace.includes('\t'),
    tabSize: whitespace.includes('\t') ? 1 : Math.max(1, Math.min(8, whitespace.length)),
    eol: source.includes('\r\n') ? '\r\n' : '\n',
  };
};

export const readJsonFile = (
  projectId: string,
  relativePath: string,
  pointer = '',
  offset = 0,
  maxLength = 8000,
): JsonReadResult => {
  const { buffer, sha256 } = readProjectFileBuffer(projectId, relativePath);
  const root = parseLosslessJson(decodeJsonBuffer(buffer));
  const normalizedPointer = pointer;
  const value = getJsonPointerValue(root, parseJsonPointer(normalizedPointer));
  const serialized = JSON.stringify(value, null, 2);
  const safeOffset = Math.min(Math.max(0, offset), serialized.length);
  const safeMaxLength = Math.max(100, Math.min(20_000, maxLength));
  const content = serialized.slice(safeOffset, safeOffset + safeMaxLength);
  const nextOffset =
    safeOffset + content.length < serialized.length ? safeOffset + content.length : null;

  return {
    path: relativePath,
    sha256,
    pointer: normalizedPointer,
    valueType: getValueType(value),
    content,
    totalLength: serialized.length,
    offset: safeOffset,
    nextOffset,
  };
};

export const editJsonFile = async (
  projectId: string,
  relativePath: string,
  input: JsonEditInput,
  signal?: AbortSignal,
): Promise<{ path: string; sha256: string }> => {
  const resolved = resolveProjectFilePath(projectId, relativePath, { createRoot: true });
  if (resolved.extension !== '.json') {
    throw new ProjectFileError('edit_json_file 只能修改 .json 文件', 'INVALID_FILE_TYPE');
  }

  const exists = fs.existsSync(resolved.absolutePath);
  if (input.action === 'create' && exists) {
    throw new ProjectFileError(
      '目标 JSON 文件已存在，请先读取后使用 set/delete 修改',
      'FILE_EXISTS',
    );
  }
  if (input.action !== 'create' && !exists) {
    throw new ProjectFileError(
      '目标 JSON 文件不存在；如需新建请使用 create 操作',
      'FILE_NOT_FOUND',
    );
  }
  if (input.valueJson && input.valueJson.length > MAX_JSON_VALUE_INPUT) {
    throw new ProjectFileError('value_json 过大，已拒绝处理', 'JSON_LIMIT');
  }

  const pointer = input.pointer ?? '';
  const segments = parseJsonPointer(pointer);
  if (input.action === 'delete' && segments.length === 0) {
    throw new ProjectFileError(
      '不能删除 JSON 根节点；如需重建请使用 set 根节点',
      'INVALID_OPERATION',
    );
  }

  let nextText: string;
  if (input.action === 'create') {
    if (segments.length !== 0) {
      throw new ProjectFileError('创建 JSON 时 pointer 必须为空', 'INVALID_OPERATION');
    }
    if (input.valueJson === undefined) {
      throw new ProjectFileError('create 操作需要 value_json', 'MISSING_VALUE');
    }
    const value = parseLosslessJson(input.valueJson);
    nextText = `${JSON.stringify(value, null, 2)}\n`;
  } else {
    const source = decodeJsonBuffer(readProjectFileBuffer(projectId, relativePath).buffer);
    const root = parseLosslessJson(source);
    let value: JsonValue | undefined;
    if (input.action === 'set') {
      if (input.valueJson === undefined) {
        throw new ProjectFileError('set 操作需要 value_json', 'MISSING_VALUE');
      }
      value = parseLosslessJson(input.valueJson);
    }
    const jsonPath = resolveJsonPath(root, segments, input.action === 'set');
    const edits = modify(source, jsonPath, value, {
      formattingOptions: detectFormatting(source),
      isArrayInsertion: false,
    });
    nextText = applyEdits(source, edits);
    parseLosslessJson(nextText);
  }

  return writeProjectFileAtomic(projectId, relativePath, Buffer.from(nextText, 'utf8'), {
    expectedSha256: input.expectedSha256,
    allowCreate: input.action === 'create',
    signal,
    validate: (buffer) => {
      validateJsonBuffer(buffer);
    },
  });
};
