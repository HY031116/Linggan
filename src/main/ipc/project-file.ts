import {
  readNdjsonFile,
  validateNdjsonBuffer,
} from '../../services/structured-files/ndjson-file.js';
import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, dialog, type IpcMain } from 'electron';
import { z } from 'zod';
import {
  MAX_PROJECT_FILE_BYTES,
  ProjectFileError,
  resolveProjectFilePath,
  scanProjectFiles,
  SUPPORTED_PROJECT_FILE_EXTENSIONS,
  type ProjectFileExtension,
  writeProjectFileAtomic,
} from '../services/project-file.js';
import { readJsonFile, validateJsonBuffer } from '../../services/structured-files/json-file.js';
import {
  readSpreadsheetFile,
  validateSpreadsheetBuffer,
} from '../../services/structured-files/spreadsheet-file.js';
import { readDocxFile, validateDocxBuffer } from '../../services/structured-files/docx-file.js';
import { logger } from '../../utils/logger.js';
import { validateIpcInput } from './validate.js';

const projectIdSchema = z.object({ projectId: z.string().min(1) });
const projectFilePreviewSchema = z.object({
  projectId: z.string().min(1),
  path: z.string().min(1).max(1024),
  cursor: z.number().int().min(0).max(MAX_PROJECT_FILE_BYTES).optional().default(0),
  sheet: z.string().min(1).max(31).optional(),
});
const supportedExtensions = new Set<string>(SUPPORTED_PROJECT_FILE_EXTENSIONS);
export const MAX_PROJECT_FILE_IMPORT_COUNT = 20;
export const MAX_PROJECT_FILE_IMPORT_BYTES = 100 * 1024 * 1024;

const errorResponse = (error: unknown, fallback: string) => {
  logger.error({ error }, fallback);
  return {
    success: false,
    error: error instanceof Error ? error.message : fallback,
    ...(error instanceof ProjectFileError ? { code: error.code } : {}),
  };
};

const safeImportName = (sourcePath: string): string => {
  const fileName = [...path.basename(sourcePath)]
    .map((character) => (character.charCodeAt(0) < 32 ? '_' : character))
    .join('')
    .trim();
  if (!fileName || fileName === '.' || fileName === '..') {
    throw new ProjectFileError('文件名无效', 'INVALID_PATH');
  }
  return fileName;
};

export const assertProjectFileImportBatch = (sourcePaths: readonly string[]): void => {
  if (sourcePaths.length > MAX_PROJECT_FILE_IMPORT_COUNT) {
    throw new ProjectFileError(
      `单次最多导入 ${MAX_PROJECT_FILE_IMPORT_COUNT} 个项目文件`,
      'IMPORT_BATCH_LIMIT',
    );
  }
  let totalBytes = 0;
  for (const sourcePath of sourcePaths) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(sourcePath);
    } catch {
      throw new ProjectFileError('无法检查待导入文件，请重新选择后重试', 'IMPORT_SOURCE_CHANGED');
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    totalBytes += stat.size;
    if (totalBytes > MAX_PROJECT_FILE_IMPORT_BYTES) {
      throw new ProjectFileError(
        `单次导入文件总量不能超过 ${MAX_PROJECT_FILE_IMPORT_BYTES / 1024 / 1024} MB`,
        'IMPORT_BATCH_LIMIT',
      );
    }
  }
};

const readSelectedFileBounded = (sourcePath: string): Buffer => {
  const linkStat = fs.lstatSync(sourcePath);
  if (linkStat.isSymbolicLink()) {
    throw new ProjectFileError('不能导入符号链接或目录联接', 'SYMLINK_REJECTED');
  }
  const noFollowFlag =
    process.platform === 'win32'
      ? 0
      : ((fs.constants as typeof fs.constants & { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);
  const handle = fs.openSync(sourcePath, fs.constants.O_RDONLY | noFollowFlag);
  try {
    const stat = fs.fstatSync(handle);
    if (!stat.isFile()) throw new ProjectFileError('选择的路径不是文件', 'NOT_A_FILE');
    if (stat.dev !== linkStat.dev || stat.ino !== linkStat.ino) {
      throw new ProjectFileError('文件在导入前发生变化，请重新选择后重试', 'FILE_CHANGED');
    }
    if (stat.size > MAX_PROJECT_FILE_BYTES) {
      throw new ProjectFileError('文件超过 20 MB 上限', 'FILE_TOO_LARGE');
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = fs.readSync(handle, buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const probe = Buffer.alloc(1);
    if (offset !== stat.size || fs.readSync(handle, probe, 0, 1, offset) > 0) {
      throw new ProjectFileError('文件在导入时发生变化，请重新选择后重试', 'FILE_CHANGED');
    }
    const finalDescriptorStat = fs.fstatSync(handle);
    const finalPathStat = fs.lstatSync(sourcePath);
    if (
      finalPathStat.isSymbolicLink() ||
      finalDescriptorStat.dev !== stat.dev ||
      finalDescriptorStat.ino !== stat.ino ||
      finalPathStat.dev !== stat.dev ||
      finalPathStat.ino !== stat.ino ||
      finalDescriptorStat.size !== stat.size ||
      finalDescriptorStat.mtimeMs !== stat.mtimeMs ||
      finalDescriptorStat.ctimeMs !== stat.ctimeMs
    ) {
      throw new ProjectFileError('文件在导入过程中发生变化，请重新选择后重试', 'FILE_CHANGED');
    }
    return buffer;
  } finally {
    fs.closeSync(handle);
  }
};

const findAvailableImportPath = (projectId: string, fileName: string): string => {
  const parsed = path.parse(fileName);
  for (let suffix = 0; suffix < 10_000; suffix += 1) {
    const candidateName = suffix === 0 ? fileName : `${parsed.name}-${suffix + 1}${parsed.ext}`;
    const relativePath = `resources/${candidateName}`;
    const resolved = resolveProjectFilePath(projectId, relativePath, { createRoot: true });
    if (!fs.existsSync(resolved.absolutePath)) return relativePath;
  }
  throw new ProjectFileError('同名文件过多，无法生成可用文件名', 'FILE_NAME_EXHAUSTED');
};

export const registerProjectFileIpc = (ipcMain: IpcMain): void => {
  ipcMain.handle('project-file:list', async (_event, raw) => {
    const result = validateIpcInput(projectIdSchema, raw);
    if (!result.success) return result;
    try {
      return { success: true, data: scanProjectFiles(result.data.projectId) };
    } catch (error) {
      return errorResponse(error, '读取项目文件列表失败');
    }
  });

  ipcMain.handle('project-file:import', async (event, raw) => {
    const result = validateIpcInput(projectIdSchema, raw);
    if (!result.success) return result;

    try {
      const window = BrowserWindow.fromWebContents(event.sender);
      const options: Electron.OpenDialogOptions = {
        title: '导入项目文件',
        properties: ['openFile', 'multiSelections'],
        filters: [
          {
            name: 'JSON、NDJSON、JSONL、Excel、CSV、Word',
            extensions: ['json', 'ndjson', 'jsonl', 'xlsx', 'xls', 'csv', 'tsv', 'docx'],
          },
        ],
      };
      const selection = window
        ? await dialog.showOpenDialog(window, options)
        : await dialog.showOpenDialog(options);
      if (selection.canceled || selection.filePaths.length === 0) {
        return { success: false, code: 'CANCELLED' };
      }
      assertProjectFileImportBatch(selection.filePaths);

      const imported: Array<{ sourceName: string; path: string }> = [];
      const failed: Array<{ sourceName: string; error: string }> = [];
      let consumedBytes = 0;
      for (const sourcePath of selection.filePaths) {
        const sourceName = path.basename(sourcePath);
        try {
          const extension = path.extname(sourcePath).toLowerCase();
          if (!supportedExtensions.has(extension)) {
            throw new ProjectFileError('不支持该文件类型', 'UNSUPPORTED_EXTENSION');
          }
          const buffer = readSelectedFileBounded(sourcePath);
          consumedBytes += buffer.length;
          if (consumedBytes > MAX_PROJECT_FILE_IMPORT_BYTES) {
            throw new ProjectFileError(
              `单次导入文件总量不能超过 ${MAX_PROJECT_FILE_IMPORT_BYTES / 1024 / 1024} MB`,
              'IMPORT_BATCH_LIMIT',
            );
          }
          if (extension === '.json') validateJsonBuffer(buffer);
          else if (extension === '.ndjson' || extension === '.jsonl') validateNdjsonBuffer(buffer);
          else if (extension === '.docx') await validateDocxBuffer(buffer);
          else await validateSpreadsheetBuffer(buffer, extension as ProjectFileExtension);
          const targetPath = findAvailableImportPath(
            result.data.projectId,
            safeImportName(sourcePath),
          );
          const written = await writeProjectFileAtomic(result.data.projectId, targetPath, buffer, {
            allowCreate: true,
          });
          imported.push({ sourceName, path: written.path });
        } catch (error) {
          failed.push({
            sourceName,
            error: error instanceof Error ? error.message : '导入失败',
          });
        }
      }

      let scan: ReturnType<typeof scanProjectFiles> | null = null;
      let refreshError: string | undefined;
      try {
        scan = scanProjectFiles(result.data.projectId);
      } catch (error) {
        logger.warn(
          { error, projectId: result.data.projectId },
          '文件已导入，但刷新项目文件列表失败',
        );
        refreshError = '文件已导入，但列表刷新失败；请稍后手动刷新。';
      }
      return {
        success: imported.length > 0,
        data: {
          imported,
          failed,
          ...(scan ? { files: scan.files, truncated: scan.truncated } : {}),
          ...(refreshError ? { refreshError } : {}),
        },
        ...(imported.length === 0 ? { error: '没有文件导入成功' } : {}),
      };
    } catch (error) {
      return errorResponse(error, '导入项目文件失败');
    }
  });

  ipcMain.handle('project-file:preview', async (_event, raw) => {
    const result = validateIpcInput(projectFilePreviewSchema, raw);
    if (!result.success) return result;

    try {
      const { projectId, path: relativePath, cursor, sheet } = result.data;
      const extension = path.extname(relativePath).toLowerCase();
      if (extension === '.ndjson' || extension === '.jsonl') {
        return {
          success: true,
          data: { kind: 'json', ...readNdjsonFile(projectId, relativePath, cursor, 8000) },
        };
      }
      if (extension === '.json') {
        return {
          success: true,
          data: { kind: 'json', ...readJsonFile(projectId, relativePath, '', cursor, 8000) },
        };
      }
      if (extension === '.docx') {
        return {
          success: true,
          data: {
            kind: 'document',
            ...(await readDocxFile(projectId, relativePath, cursor, 60)),
          },
        };
      }
      return {
        success: true,
        data: {
          kind: 'spreadsheet',
          ...(await readSpreadsheetFile(projectId, relativePath, {
            sheet,
            rowLimit: 80,
            columnLimit: 30,
            rowOffset: cursor,
          })),
        },
      };
    } catch (error) {
      return errorResponse(error, '预览项目文件失败');
    }
  });
};
