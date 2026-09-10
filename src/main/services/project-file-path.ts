import path from 'node:path';

export const SUPPORTED_PROJECT_FILE_EXTENSIONS = [
  '.json',
  '.ndjson',
  '.jsonl',
  '.xlsx',
  '.xls',
  '.csv',
  '.tsv',
  '.docx',
] as const;

export type ProjectFileExtension = (typeof SUPPORTED_PROJECT_FILE_EXTENSIONS)[number];

export const MAX_PROJECT_FILE_BYTES = 20 * 1024 * 1024;

const MAX_RELATIVE_PATH_LENGTH = 500;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const SUPPORTED_EXTENSION_SET = new Set<string>(SUPPORTED_PROJECT_FILE_EXTENSIONS);
const IGNORED_DIRECTORIES = new Set([
  '.git',
  '.idea',
  '.vscode',
  'assets',
  'backups',
  'dist',
  'dist-release',
  'indexes',
  'logs',
  'models',
  'node_modules',
]);

const hasUnsupportedPathCharacter = (segment: string): boolean =>
  [...segment].some((character) => character.charCodeAt(0) < 32 || '<>:"|?*'.includes(character));

export class ProjectFileError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'ProjectFileError';
  }
}

export const isSupportedProjectFileExtension = (
  extension: string,
): extension is ProjectFileExtension => SUPPORTED_EXTENSION_SET.has(extension.toLowerCase());

export const isIgnoredProjectFileDirectory = (name: string): boolean =>
  IGNORED_DIRECTORIES.has(name.toLowerCase());

export const normalizeProjectRelativePath = (relativePath: string): string => {
  const trimmed = relativePath.trim();
  if (!trimmed) {
    throw new ProjectFileError('文件路径不能为空', 'INVALID_PATH');
  }
  if (trimmed !== relativePath) {
    throw new ProjectFileError('文件路径首尾不能包含空白字符', 'INVALID_PATH');
  }
  if (trimmed.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new ProjectFileError('文件路径过长', 'INVALID_PATH');
  }
  if (trimmed.includes('\0') || path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
    throw new ProjectFileError('只允许使用当前项目内的相对路径', 'ABSOLUTE_PATH_REJECTED');
  }

  const segments = trimmed.split(/[\\/]/);
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new ProjectFileError('文件路径不能包含空段、. 或 ..', 'PATH_TRAVERSAL_REJECTED');
  }
  if (
    segments.some(
      (segment) =>
        hasUnsupportedPathCharacter(segment) ||
        /[. ]$/.test(segment) ||
        WINDOWS_RESERVED_NAME.test(segment),
    )
  ) {
    throw new ProjectFileError('文件路径包含跨平台不支持的名称或字符', 'INVALID_PATH');
  }
  if (
    segments.some((segment) => segment.startsWith('.') || segment.startsWith('~$')) ||
    segments.slice(0, -1).some((segment) => isIgnoredProjectFileDirectory(segment))
  ) {
    throw new ProjectFileError(
      '该路径属于项目内部或忽略目录，不允许通过 Agent 访问',
      'IGNORED_PATH',
    );
  }
  return segments.join('/');
};
