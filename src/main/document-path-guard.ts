import fs from 'node:fs';
import path from 'node:path';

export class DocumentPathConflictError extends Error {
  readonly code = 'DOCUMENT_PATH_CONFLICT';

  constructor(filePath: string) {
    super(`目标文档路径已存在，为保护原文件未执行写入：${path.basename(filePath)}`);
    this.name = 'DocumentPathConflictError';
  }
}

const canonicalFilePath = (filePath: string): string => {
  const resolved = path.resolve(filePath);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    // 新目标尚不存在时按绝对规范化路径比较。
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
};

export const isSameDocumentFile = (left: string, right: string): boolean =>
  canonicalFilePath(left) === canonicalFilePath(right);

export const assertDocumentTargetAvailable = (targetPath: string, currentPath?: string): void => {
  if (currentPath && isSameDocumentFile(currentPath, targetPath)) return;
  if (fs.existsSync(targetPath)) throw new DocumentPathConflictError(targetPath);
};

export const writeDocumentFile = (
  targetPath: string,
  content: string,
  currentPath?: string,
): void => {
  const isCurrentFile = currentPath !== undefined && isSameDocumentFile(currentPath, targetPath);
  try {
    fs.writeFileSync(
      targetPath,
      content,
      isCurrentFile ? 'utf-8' : { encoding: 'utf-8', flag: 'wx' },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new DocumentPathConflictError(targetPath);
    }
    throw error;
  }
};
