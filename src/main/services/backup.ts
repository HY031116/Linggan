/**
 * 备份与导出服务
 *
 * 第一性原则：
 * - 备份的本质是"数据损坏时有可恢复副本"
 * - 核心数据 = linggan.db + config.yaml + 默认及自定义项目目录
 * - indexes/ logs/ models/ 是衍生物（可重建），不备份
 *
 * 触发时机：启动时 / 定时（默认 2h）/ 手动 IPC
 * 保留策略：最近 7 份（按时间戳排序，超出删除最旧）
 * 失败处理：log error，不阻塞主流程
 *
 * 注意：备份目录（backups/）和导出目录（exports/）不在备份范围内，避免递归。
 */
import crypto from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { Worker } from 'node:worker_threads';
import { getDataPath } from '../../config/index.js';
import { exportDatabaseSnapshot } from '../db.js';
import { logger } from '../../utils/logger.js';
import { getAllProjects, validateProjectRootIsolationSnapshot, type Project } from './project.js';

const BACKUP_DIR_NAME = 'backups';
const EXPORT_DIR_NAME = 'exports';
const DEFAULT_KEEP_COUNT = 7;
const DEFAULT_INTERVAL_MS = 2 * 60 * 60 * 1000; // 2 小时
const COPY_BUFFER_BYTES = 64 * 1024;
const BACKUP_COMPLETE_MARKER = '.linggan-backup-complete';
const BACKUP_OWNER_MARKER = '.linggan-backup-owner';
const EXPORT_OWNER_MARKER = '.linggan-export-owner';
const BACKUP_STAGING_STALE_MS = 60 * 1000;
const BACKUP_WORKER_TIMEOUT_MS = 120 * 1000;
const BACKUP_OPERATION_GRACE_MS = 60 * 1000;
const MAX_QUEUED_BACKUP_WORKERS = 8;
const LINGGAN_WRITE_TEMP_FILE =
  /^\..+\.[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/i;
const LINGGAN_HASHED_WRITE_TEMP_FILE =
  /^\.linggan-[0-9a-f]{24}-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/i;
const LINGGAN_HASHED_WRITE_LOCK = /^\.linggan-[0-9a-f]{24}\.lock$/i;
const DEFAULT_PROJECT_COPY_LIMITS: ProjectCopyLimits = {
  maxDepth: 12,
  maxEntries: 5_000,
  maxFiles: 2_500,
  maxSingleFileBytes: 64 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
};

export type BackupReason = 'startup' | 'scheduled' | 'manual';

export interface BackupMeta {
  /** 目录名 YYYY-MM-DD-HHMMSS-<reason> */
  name: string;
  /** 完整路径 */
  path: string;
  /** ISO 时间 */
  createdAt: string;
  /** 备份触发原因 */
  reason: BackupReason;
  /** 备份总字节数 */
  sizeBytes: number;
  /** 是否有项目目录因失联、越界或安全预算而未进入该备份。 */
  partial: boolean;
  /** 未成功复制的已登记或遗留项目目录数量。 */
  unavailableProjectCount: number;
}

export interface ExportResult {
  exportPath: string;
  fileCount: number;
}

export interface ProjectCopyLimits {
  /** 项目根目录为 0 层；限制其下可进入的目录层级。 */
  maxDepth: number;
  /** 单次备份/导出最多检查的项目根与目录项总数，包括跳过的符号链接。 */
  maxEntries: number;
  /** 单次备份/导出最多复制的普通文件数。 */
  maxFiles: number;
  /** 单个普通文件的最大字节数。 */
  maxSingleFileBytes: number;
  /** 单次备份/导出的项目文件总字节数。 */
  maxTotalBytes: number;
}

export interface ProjectCopyOptions {
  copyLimits?: Partial<ProjectCopyLimits>;
  operationExpiresAt?: number;
}

export interface ProjectExportOptions {
  directoryName?: string;
  copyLimits?: Partial<ProjectCopyLimits>;
  allowInternalExportRoot?: boolean;
  operationExpiresAt?: number;
  metadata?: {
    projectId: string;
    projectName: string;
    exportedAt: string;
    version: string;
  };
}

export type BackupWorkerJob =
  | {
      kind: 'create-backup';
      dataRoot: string;
      projects: Project[];
      databaseSnapshot: Uint8Array;
      reason: BackupReason;
      options: ProjectCopyOptions;
    }
  | {
      kind: 'list-backups';
      dataRoot: string;
    }
  | {
      kind: 'export-project';
      dataRoot: string;
      projects: Project[];
      projectId: string;
      projectName: string;
      baseDirectory: string;
      options: ProjectExportOptions;
    };

export type BackupWorkerResult = BackupMeta | BackupMeta[] | ExportResult | null;

export type BackupWorkerResponse =
  { ok: true; result: BackupWorkerResult } | { ok: false; error: string; code?: string };

interface CopyOperationBudget {
  scannedEntries: number;
  copiedFiles: number;
  copiedBytes: number;
}

interface CopyPlan {
  directories: string[];
  files: PlannedCopyFile[];
  totalBytes: number;
}

interface PlannedCopyFile {
  relativePath: string;
  size: number;
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  mode: number;
}

interface DirectoryIdentity {
  path: string;
  realPath: string;
  dev: number;
  ino: number;
}

interface StagingReservation {
  stagingPath: string;
  token: string;
  dev: number;
  ino: number;
}

interface BackupStagingReservation extends StagingReservation {
  name: string;
  finalPath: string;
}

let scheduledTimer: ReturnType<typeof setInterval> | null = null;
let backupWorkerQueue: Promise<void> = Promise.resolve();
let queuedBackupWorkerCount = 0;

const runBackupWorker = <T extends BackupWorkerResult>(job: BackupWorkerJob): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const operationExpiresAt = Date.now() + BACKUP_WORKER_TIMEOUT_MS + BACKUP_OPERATION_GRACE_MS;
    if (job.kind === 'create-backup' || job.kind === 'export-project') {
      job.options.operationExpiresAt = operationExpiresAt;
    }
    const runningFromTypeScript = import.meta.url.endsWith('.ts');
    const transferList =
      job.kind === 'create-backup' ? [job.databaseSnapshot.buffer as ArrayBuffer] : undefined;
    const worker = new Worker(
      new URL(runningFromTypeScript ? './backup-worker.ts' : './backup-worker.js', import.meta.url),
      {
        workerData: job,
        ...(transferList ? { transferList } : {}),
        execArgv: runningFromTypeScript ? ['--import', 'tsx'] : [],
      },
    );
    let settled = false;

    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback();
      void worker.terminate().catch((error: unknown) => {
        logger.warn({ error }, '备份 Worker 结束失败');
      });
    };

    const timer = setTimeout(() => {
      const error = new Error('备份或导出超时（120 秒），已终止后台任务');
      (error as NodeJS.ErrnoException).code = 'ETIMEDOUT';
      finish(() => reject(error));
    }, BACKUP_WORKER_TIMEOUT_MS);

    worker.once('message', (message: unknown) => {
      if (!message || typeof message !== 'object' || !('ok' in message)) {
        finish(() => reject(new Error('备份 Worker 返回了无效响应')));
        return;
      }
      const response = message as BackupWorkerResponse;
      if (response.ok) {
        finish(() => resolve(response.result as T));
        return;
      }
      const error = new Error(response.error);
      if (response.code) (error as NodeJS.ErrnoException).code = response.code;
      finish(() => reject(error));
    });

    worker.once('error', (error) => {
      finish(() => reject(error));
    });

    worker.once('exit', (code) => {
      if (!settled) {
        finish(() => reject(new Error(`备份 Worker 异常退出（code=${code}）`)));
      }
    });
  });

const enqueueBackupWorker = <T extends BackupWorkerResult>(job: BackupWorkerJob): Promise<T> => {
  if (queuedBackupWorkerCount >= MAX_QUEUED_BACKUP_WORKERS) {
    const error = new Error('后台文件任务过多，请等待当前备份或导出完成后重试');
    (error as NodeJS.ErrnoException).code = 'FILE_TASK_QUEUE_FULL';
    return Promise.reject(error);
  }

  queuedBackupWorkerCount += 1;
  const current = backupWorkerQueue.then(() => runBackupWorker<T>(job));
  backupWorkerQueue = current.then(
    () => undefined,
    () => undefined,
  );
  return current.finally(() => {
    queuedBackupWorkerCount -= 1;
  });
};

const getBackupDir = (): string => path.join(getDataPath(), BACKUP_DIR_NAME);

const formatTimestamp = (date: Date): string => {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
};

const copyFile = (src: string, dest: string): void => {
  if (!fs.existsSync(src)) return;
  fs.copyFileSync(src, dest);
};

const writeSnapshotFile = (dest: string, data: Uint8Array): void => {
  if (data.byteLength === 0) throw new Error('数据库快照为空，已拒绝创建备份');
  const handle = fs.openSync(dest, 'wx', 0o600);
  let complete = false;
  try {
    fs.writeFileSync(handle, data);
    fs.fsyncSync(handle);
    complete = true;
  } finally {
    fs.closeSync(handle);
    if (!complete && fs.existsSync(dest)) fs.unlinkSync(dest);
  }
};

const canonicalizePath = (input: string): string => {
  let resolved = path.resolve(input);
  const missingSegments: string[] = [];
  let existingAncestor = resolved;
  while (!fs.existsSync(existingAncestor)) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) break;
    missingSegments.unshift(path.basename(existingAncestor));
    existingAncestor = parent;
  }
  try {
    resolved = path.resolve(fs.realpathSync.native(existingAncestor), ...missingSegments);
  } catch {
    // Fall back to the lexical absolute path when an ancestor is inaccessible.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

const isSameOrNestedPath = (parent: string, candidate: string): boolean => {
  const relative = path.relative(canonicalizePath(parent), canonicalizePath(candidate));
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

const assertCopyPathsAreDisjoint = (src: string, dest: string): void => {
  if (isSameOrNestedPath(src, dest) || isSameOrNestedPath(dest, src)) {
    throw new Error(`源目录与目标目录不能互相包含：${src} -> ${dest}`);
  }
};

const resolveBackupProjectDestination = (projectsRoot: string, directoryName: string): string => {
  if (
    !directoryName ||
    directoryName === '.' ||
    directoryName === '..' ||
    directoryName.includes('/') ||
    directoryName.includes('\\')
  ) {
    throw new Error('项目目录标识包含不安全的路径字符');
  }
  const destination = path.resolve(projectsRoot, directoryName);
  if (
    destination === path.resolve(projectsRoot) ||
    !isSameOrNestedPath(projectsRoot, destination)
  ) {
    throw new Error('项目备份目标越过了备份 projects 目录');
  }
  return destination;
};

const normalizeCopyLimit = (
  requested: number | undefined,
  fallback: number,
  minimum: number,
): number => {
  if (requested === undefined || !Number.isFinite(requested)) return fallback;
  return Math.min(fallback, Math.max(minimum, Math.floor(requested)));
};

const resolveCopyLimits = (overrides: Partial<ProjectCopyLimits> = {}): ProjectCopyLimits => ({
  maxDepth: normalizeCopyLimit(overrides.maxDepth, DEFAULT_PROJECT_COPY_LIMITS.maxDepth, 0),
  maxEntries: normalizeCopyLimit(overrides.maxEntries, DEFAULT_PROJECT_COPY_LIMITS.maxEntries, 1),
  maxFiles: normalizeCopyLimit(overrides.maxFiles, DEFAULT_PROJECT_COPY_LIMITS.maxFiles, 1),
  maxSingleFileBytes: normalizeCopyLimit(
    overrides.maxSingleFileBytes,
    DEFAULT_PROJECT_COPY_LIMITS.maxSingleFileBytes,
    1,
  ),
  maxTotalBytes: normalizeCopyLimit(
    overrides.maxTotalBytes,
    DEFAULT_PROJECT_COPY_LIMITS.maxTotalBytes,
    1,
  ),
});

const createCopyBudget = (): CopyOperationBudget => ({
  scannedEntries: 0,
  copiedFiles: 0,
  copiedBytes: 0,
});

const copyLimitError = (detail: string): Error =>
  new Error(`项目目录超过备份/导出安全上限：${detail}`);

const isLingganInternalWriteFile = (fileName: string): boolean =>
  /^\..+\.linggan-lock$/i.test(fileName) ||
  LINGGAN_WRITE_TEMP_FILE.test(fileName) ||
  LINGGAN_HASHED_WRITE_LOCK.test(fileName) ||
  LINGGAN_HASHED_WRITE_TEMP_FILE.test(fileName);

const buildCopyPlan = (
  sourceRoot: string,
  limits: ProjectCopyLimits,
  budget: CopyOperationBudget,
): CopyPlan => {
  if (budget.scannedEntries >= limits.maxEntries) {
    throw copyLimitError(`目录项超过 ${limits.maxEntries} 个`);
  }
  budget.scannedEntries += 1;

  const directories: string[] = [];
  const files: PlannedCopyFile[] = [];
  let totalBytes = 0;
  const pending: Array<{ absolutePath: string; relativePath: string; depth: number }> = [
    { absolutePath: sourceRoot, relativePath: '', depth: 0 },
  ];

  while (pending.length > 0) {
    const current = pending.pop()!;
    const directoryHandle = fs.opendirSync(current.absolutePath);
    try {
      let entry: fs.Dirent | null;
      while ((entry = directoryHandle.readSync())) {
        if (budget.scannedEntries >= limits.maxEntries) {
          throw copyLimitError(`目录项超过 ${limits.maxEntries} 个`);
        }
        budget.scannedEntries += 1;

        const absolutePath = path.join(current.absolutePath, entry.name);
        const relativePath = current.relativePath
          ? path.join(current.relativePath, entry.name)
          : entry.name;
        const stat = fs.lstatSync(absolutePath);
        if (stat.isSymbolicLink()) {
          logger.warn({ file: absolutePath }, '备份/导出已跳过符号链接或目录联接');
          continue;
        }
        if (stat.isFile() && isLingganInternalWriteFile(entry.name)) continue;
        if (stat.isDirectory()) {
          if (current.depth >= limits.maxDepth) {
            throw copyLimitError(`目录深度超过 ${limits.maxDepth} 层`);
          }
          directories.push(relativePath);
          pending.push({
            absolutePath,
            relativePath,
            depth: current.depth + 1,
          });
          continue;
        }
        if (!stat.isFile()) {
          logger.warn({ file: absolutePath }, '备份/导出已跳过非普通文件');
          continue;
        }
        if (stat.nlink > 1) {
          throw new Error(`项目文件存在硬链接，无法确认唯一归属：${relativePath}`);
        }
        if (stat.size > limits.maxSingleFileBytes) {
          throw copyLimitError(`单个文件超过 ${limits.maxSingleFileBytes} 字节`);
        }
        if (
          files.length + 1 > limits.maxFiles ||
          budget.copiedFiles + files.length + 1 > limits.maxFiles
        ) {
          throw copyLimitError(`文件数超过 ${limits.maxFiles} 个`);
        }
        if (
          totalBytes + stat.size > limits.maxTotalBytes ||
          budget.copiedBytes + totalBytes + stat.size > limits.maxTotalBytes
        ) {
          throw copyLimitError(`项目文件总量超过 ${limits.maxTotalBytes} 字节`);
        }
        files.push({
          relativePath,
          size: stat.size,
          dev: stat.dev,
          ino: stat.ino,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          mode: stat.mode,
        });
        totalBytes += stat.size;
      }
    } finally {
      directoryHandle.closeSync();
    }
  }

  return { directories, files, totalBytes };
};

const copyPlannedFile = (
  canonicalSourceRoot: string,
  sourcePath: string,
  destinationPath: string,
  expected: PlannedCopyFile,
): void => {
  const pathStat = fs.lstatSync(sourcePath);
  if (
    pathStat.isSymbolicLink() ||
    !pathStat.isFile() ||
    pathStat.nlink > 1 ||
    pathStat.dev !== expected.dev ||
    pathStat.ino !== expected.ino ||
    pathStat.size !== expected.size ||
    pathStat.mtimeMs !== expected.mtimeMs ||
    pathStat.ctimeMs !== expected.ctimeMs
  ) {
    throw new Error('源文件在复制前发生变化，或不是独占的普通文件');
  }
  const noFollowFlag =
    process.platform === 'win32'
      ? 0
      : ((fs.constants as typeof fs.constants & { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);
  const sourceHandle = fs.openSync(sourcePath, fs.constants.O_RDONLY | noFollowFlag);
  let destinationHandle: number | null = null;
  let completed = false;
  try {
    const sourceStat = fs.fstatSync(sourceHandle);
    if (
      !sourceStat.isFile() ||
      sourceStat.nlink > 1 ||
      sourceStat.dev !== expected.dev ||
      sourceStat.ino !== expected.ino ||
      sourceStat.size !== expected.size ||
      sourceStat.mtimeMs !== expected.mtimeMs ||
      sourceStat.ctimeMs !== expected.ctimeMs
    ) {
      throw new Error('源文件在复制前发生变化');
    }
    const realTarget = fs.realpathSync.native(sourcePath);
    const comparableRoot =
      process.platform === 'win32' ? canonicalSourceRoot.toLowerCase() : canonicalSourceRoot;
    const comparableTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
    const relativeToRoot = path.relative(comparableRoot, comparableTarget);
    if (
      relativeToRoot === '..' ||
      relativeToRoot.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativeToRoot)
    ) {
      throw new Error('源文件真实路径越过项目目录');
    }

    destinationHandle = fs.openSync(destinationPath, 'wx', expected.mode & 0o777);
    const buffer = Buffer.allocUnsafe(Math.min(COPY_BUFFER_BYTES, Math.max(expected.size, 1)));
    let offset = 0;
    while (offset < expected.size) {
      const bytesRead = fs.readSync(
        sourceHandle,
        buffer,
        0,
        Math.min(buffer.length, expected.size - offset),
        offset,
      );
      if (bytesRead === 0) throw new Error('源文件在复制期间被截断');

      let written = 0;
      while (written < bytesRead) {
        const bytesWritten = fs.writeSync(
          destinationHandle,
          buffer,
          written,
          bytesRead - written,
          offset + written,
        );
        if (bytesWritten === 0) throw new Error('目标文件写入停滞');
        written += bytesWritten;
      }
      offset += bytesRead;
    }

    const probe = Buffer.allocUnsafe(1);
    if (fs.readSync(sourceHandle, probe, 0, 1, expected.size) > 0) {
      throw new Error('源文件在复制期间增大');
    }
    const finalDescriptorStat = fs.fstatSync(sourceHandle);
    const finalPathStat = fs.lstatSync(sourcePath);
    if (
      finalPathStat.isSymbolicLink() ||
      finalDescriptorStat.dev !== expected.dev ||
      finalDescriptorStat.ino !== expected.ino ||
      finalPathStat.dev !== expected.dev ||
      finalPathStat.ino !== expected.ino ||
      finalDescriptorStat.size !== expected.size ||
      finalDescriptorStat.mtimeMs !== expected.mtimeMs ||
      finalDescriptorStat.ctimeMs !== expected.ctimeMs
    ) {
      throw new Error('源文件在复制期间发生变化');
    }
    fs.fsyncSync(destinationHandle);
    completed = true;
  } finally {
    if (destinationHandle !== null) fs.closeSync(destinationHandle);
    fs.closeSync(sourceHandle);
    if (!completed && fs.existsSync(destinationPath)) fs.unlinkSync(destinationPath);
  }
};

const assertCopyPlanStillMatches = (
  sourceRoot: string,
  original: CopyPlan,
  limits: ProjectCopyLimits,
): void => {
  const current = buildCopyPlan(sourceRoot, limits, createCopyBudget());
  const originalDirectories = [...original.directories].sort();
  const currentDirectories = [...current.directories].sort();
  if (
    originalDirectories.length !== currentDirectories.length ||
    originalDirectories.some((entry, index) => entry !== currentDirectories[index])
  ) {
    throw new Error('项目目录在复制期间发生增删或重命名');
  }

  const byPath = (left: PlannedCopyFile, right: PlannedCopyFile): number =>
    left.relativePath.localeCompare(right.relativePath);
  const originalFiles = [...original.files].sort(byPath);
  const currentFiles = [...current.files].sort(byPath);
  if (originalFiles.length !== currentFiles.length) {
    throw new Error('项目文件清单在复制期间发生变化');
  }
  for (let index = 0; index < originalFiles.length; index += 1) {
    const before = originalFiles[index];
    const after = currentFiles[index];
    if (
      before.relativePath !== after.relativePath ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      before.mode !== after.mode
    ) {
      throw new Error(`项目文件在复制期间发生变化：${before.relativePath}`);
    }
  }
};

const copyDirectoryWithLimits = (
  src: string,
  dest: string,
  limits: ProjectCopyLimits,
  budget: CopyOperationBudget,
): { fileCount: number; totalBytes: number } => {
  const sourceRootStat = fs.lstatSync(src);
  if (sourceRootStat.isSymbolicLink() || !sourceRootStat.isDirectory()) {
    throw new Error('项目根目录不是可安全读取的真实目录');
  }
  const canonicalSourceRoot = fs.realpathSync.native(src);
  const plan = buildCopyPlan(src, limits, budget);
  fs.mkdirSync(dest, { recursive: true });
  for (const relativePath of plan.directories) {
    fs.mkdirSync(path.join(dest, relativePath), { recursive: true });
  }
  for (const file of plan.files) {
    const sourcePath = path.join(src, file.relativePath);
    const destinationPath = path.join(dest, file.relativePath);
    try {
      copyPlannedFile(canonicalSourceRoot, sourcePath, destinationPath, file);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`项目文件复制失败：${file.relativePath}（${detail}）`);
    }
    if (fs.statSync(destinationPath).size !== file.size) {
      throw new Error(`项目文件复制不完整：${file.relativePath}`);
    }
    budget.copiedFiles += 1;
    budget.copiedBytes += file.size;
  }
  const finalRootStat = fs.lstatSync(src);
  if (
    finalRootStat.isSymbolicLink() ||
    !finalRootStat.isDirectory() ||
    finalRootStat.dev !== sourceRootStat.dev ||
    finalRootStat.ino !== sourceRootStat.ino ||
    fs.realpathSync.native(src) !== canonicalSourceRoot
  ) {
    throw new Error('项目根目录在复制期间发生变化');
  }
  assertCopyPlanStillMatches(src, plan, limits);
  return { fileCount: plan.files.length, totalBytes: plan.totalBytes };
};

const resolveProjectSourceDir = (
  project: Project,
  projects: ReadonlyArray<Project>,
  dataRoot: string,
): string => {
  const customRoot = project.docs_dir?.trim();
  const defaultProjectsRoot = path.resolve(dataRoot, 'projects');
  const sourceDir = customRoot
    ? path.resolve(customRoot)
    : path.resolve(defaultProjectsRoot, project.id);
  if (
    !customRoot &&
    (sourceDir === defaultProjectsRoot || !isSameOrNestedPath(defaultProjectsRoot, sourceDir))
  ) {
    throw new Error('默认项目目录越过了应用的 projects 目录');
  }
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`项目目录不可用：${sourceDir}`);
  }
  const sourceStat = fs.lstatSync(sourceDir);
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new Error(`项目目录不是可安全读取的真实目录：${sourceDir}`);
  }
  if (customRoot) {
    const isolation = validateProjectRootIsolationSnapshot(
      sourceDir,
      projects,
      dataRoot,
      project.id,
      true,
    );
    if (!isolation.ok) throw new Error(isolation.error);
  }
  return sourceDir;
};

const safeDirectoryName = (name: string): string => {
  const safeName = name.replace(/[<>:"/\\|?*]/g, '_').trim();
  return safeName || 'project';
};

const reserveBackupStagingPath = (
  baseDir: string,
  preferredName: string,
  operationExpiresAt?: number,
): BackupStagingReservation => {
  fs.mkdirSync(baseDir, { recursive: true });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const operationId = crypto.randomUUID().slice(0, 8);
    const name = `${safeDirectoryName(preferredName)}-${operationId}`;
    const finalPath = path.join(baseDir, name);
    const stagingPath = path.join(baseDir, `.${name}.incomplete`);
    const token = crypto.randomUUID();
    if (fs.existsSync(finalPath)) continue;
    let stagingCreated = false;
    try {
      fs.mkdirSync(stagingPath);
      stagingCreated = true;
      const stagingStat = fs.lstatSync(stagingPath);
      const ownerPath = path.join(stagingPath, BACKUP_OWNER_MARKER);
      const ownerHandle = fs.openSync(ownerPath, 'wx', 0o600);
      try {
        fs.writeFileSync(
          ownerHandle,
          JSON.stringify({
            version: 1,
            application: 'linggan',
            pid: process.pid,
            token,
            createdAt: Date.now(),
            expiresAt: operationExpiresAt ?? Date.now() + 24 * 60 * 60 * 1000,
          }),
        );
        fs.fsyncSync(ownerHandle);
      } finally {
        fs.closeSync(ownerHandle);
      }
      return {
        name,
        stagingPath,
        finalPath,
        token,
        dev: stagingStat.dev,
        ino: stagingStat.ino,
      };
    } catch (error) {
      if (stagingCreated && fs.existsSync(stagingPath)) removeDirRecursive(stagingPath);
      if (!stagingCreated && (error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new Error('无法保留新的备份暂存目录');
};

const getDirSize = (dir: string): number => {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += getDirSize(fullPath);
    } else {
      try {
        total += fs.statSync(fullPath).size;
      } catch {
        // 忽略已被删除的文件
      }
    }
  }
  return total;
};

/**
 * 递归删除目录（Windows 兼容实现）。
 *
 * 背景：Node.js 的 fs.rmSync({ recursive: true }) 在 Windows 上删除非空目录时
 * 可能静默失败（不抛异常但目录仍在），原因疑似文件句柄/防病毒扫描延迟释放。
 * 这里手动先删文件再删目录，确保 truly 删除。
 *
 * @param dir 目标目录
 */
const removeDirRecursive = (dir: string): void => {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      removeDirRecursive(fullPath);
    } else {
      try {
        fs.unlinkSync(fullPath);
      } catch (error) {
        logger.warn({ error, file: fullPath }, '删除文件失败');
      }
    }
  }
  try {
    fs.rmdirSync(dir);
  } catch (error) {
    logger.warn({ error, dir }, '删除目录失败');
  }
};

interface StagingOwner {
  version: 1;
  application: 'linggan';
  pid: number;
  token: string;
  createdAt: number;
  expiresAt: number;
}

const readStagingOwner = (stagingPath: string, markerName: string): StagingOwner | null => {
  const ownerPath = path.join(stagingPath, markerName);
  try {
    const stat = fs.lstatSync(ownerPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return null;
    const value = JSON.parse(fs.readFileSync(ownerPath, 'utf-8')) as Partial<StagingOwner>;
    if (
      value.version !== 1 ||
      value.application !== 'linggan' ||
      !Number.isInteger(value.pid) ||
      Number(value.pid) <= 0 ||
      typeof value.token !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(value.token) ||
      !Number.isFinite(value.createdAt) ||
      !Number.isFinite(value.expiresAt) ||
      Number(value.expiresAt) <= Number(value.createdAt)
    ) {
      return null;
    }
    return value as StagingOwner;
  } catch {
    return null;
  }
};

const assertOwnedStagingDirectory = (
  reservation: StagingReservation,
  markerName: string,
  allowMissingOwner = false,
): void => {
  const stat = fs.lstatSync(reservation.stagingPath);
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    stat.dev !== reservation.dev ||
    stat.ino !== reservation.ino
  ) {
    throw new Error('暂存目录在操作期间发生变化');
  }
  const ownerPath = path.join(reservation.stagingPath, markerName);
  const owner = readStagingOwner(reservation.stagingPath, markerName);
  if (owner?.token === reservation.token) return;
  if (allowMissingOwner && !fs.existsSync(ownerPath)) return;
  throw new Error('暂存目录所有权标记不匹配');
};

const removeOwnedStagingDirectory = (
  reservation: StagingReservation,
  markerName: string,
  allowMissingOwner = false,
): void => {
  if (!fs.existsSync(reservation.stagingPath)) return;
  try {
    assertOwnedStagingDirectory(reservation, markerName, allowMissingOwner);
    removeDirRecursive(reservation.stagingPath);
  } catch (error) {
    logger.warn({ error, stagingPath: reservation.stagingPath }, '拒绝清理所有权不明的暂存目录');
  }
};

const captureDirectoryIdentity = (directoryPath: string): DirectoryIdentity => {
  fs.mkdirSync(directoryPath, { recursive: true });
  const stat = fs.lstatSync(directoryPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('导出父目录必须是可安全写入的真实目录');
  }
  return {
    path: path.resolve(directoryPath),
    realPath: fs.realpathSync.native(directoryPath),
    dev: stat.dev,
    ino: stat.ino,
  };
};

const assertDirectoryIdentity = (identity: DirectoryIdentity): void => {
  const stat = fs.lstatSync(identity.path);
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    stat.dev !== identity.dev ||
    stat.ino !== identity.ino ||
    fs.realpathSync.native(identity.path) !== identity.realPath
  ) {
    throw new Error('导出父目录在操作期间发生变化');
  }
};

interface BackupCompletion {
  version: 1;
  partial: boolean;
  unavailableProjectCount: number;
}

const writeBackupCompletion = (backupPath: string, completion: BackupCompletion): void => {
  const markerPath = path.join(backupPath, BACKUP_COMPLETE_MARKER);
  const markerTempPath = `${markerPath}.${crypto.randomUUID()}.tmp`;
  const handle = fs.openSync(markerTempPath, 'wx', 0o600);
  try {
    fs.writeFileSync(handle, `${JSON.stringify(completion)}\n`, 'utf-8');
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  fs.renameSync(markerTempPath, markerPath);
};

const readBackupCompletion = (backupPath: string): BackupCompletion | null => {
  const markerPath = path.join(backupPath, BACKUP_COMPLETE_MARKER);
  if (!fs.existsSync(markerPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf-8')) as Partial<BackupCompletion>;
    if (
      parsed.version !== 1 ||
      typeof parsed.partial !== 'boolean' ||
      !Number.isInteger(parsed.unavailableProjectCount) ||
      (parsed.unavailableProjectCount ?? -1) < 0
    ) {
      return null;
    }
    return parsed as BackupCompletion;
  } catch {
    return null;
  }
};

const isBackupStagingDirectory = (name: string): boolean =>
  /^\.\d{4}-\d{2}-\d{2}-\d{6}-(?:startup|scheduled|manual)-[0-9a-f]{8}\.incomplete$/i.test(name);

const isBackupOwnerAlive = (stagingPath: string): boolean => {
  const ownerPath = path.join(stagingPath, BACKUP_OWNER_MARKER);
  if (!fs.existsSync(ownerPath)) return true;
  try {
    const owner = readStagingOwner(stagingPath, BACKUP_OWNER_MARKER);
    if (!owner) return true;
    if (owner.expiresAt <= Date.now()) return false;
    try {
      process.kill(owner.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  } catch {
    return false;
  }
};

const cleanupAbandonedBackupStaging = (backupDir: string): number => {
  if (!fs.existsSync(backupDir)) return 0;
  let removed = 0;
  for (const entry of fs.readdirSync(backupDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isBackupStagingDirectory(entry.name)) continue;
    const stagingPath = path.join(backupDir, entry.name);
    try {
      const stat = fs.lstatSync(stagingPath);
      const owner = readStagingOwner(stagingPath, BACKUP_OWNER_MARKER);
      if (
        stat.isSymbolicLink() ||
        Date.now() - stat.mtimeMs < BACKUP_STAGING_STALE_MS ||
        !owner ||
        isBackupOwnerAlive(stagingPath)
      ) {
        continue;
      }
      removeOwnedStagingDirectory(
        { stagingPath, token: owner.token, dev: stat.dev, ino: stat.ino },
        BACKUP_OWNER_MARKER,
      );
      if (!fs.existsSync(stagingPath)) removed += 1;
    } catch (error) {
      logger.warn({ error, stagingPath }, '清理未完成备份暂存目录失败');
    }
  }
  return removed;
};

const isExportStagingDirectory = (name: string): boolean =>
  /^\.linggan-export-[0-9a-f-]{36}\.incomplete$/i.test(name);

const stagingOwnerIsActive = (owner: StagingOwner): boolean => {
  if (owner.expiresAt <= Date.now()) return false;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

const cleanupAbandonedExportStaging = (baseDirectory: string): number => {
  let removed = 0;
  for (const entry of fs.readdirSync(baseDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isExportStagingDirectory(entry.name)) continue;
    const stagingPath = path.join(baseDirectory, entry.name);
    try {
      const stat = fs.lstatSync(stagingPath);
      const owner = readStagingOwner(stagingPath, EXPORT_OWNER_MARKER);
      if (
        stat.isSymbolicLink() ||
        Date.now() - stat.mtimeMs < BACKUP_STAGING_STALE_MS ||
        !owner ||
        stagingOwnerIsActive(owner)
      ) {
        continue;
      }
      removeOwnedStagingDirectory(
        { stagingPath, token: owner.token, dev: stat.dev, ino: stat.ino },
        EXPORT_OWNER_MARKER,
      );
      if (!fs.existsSync(stagingPath)) removed += 1;
    } catch (error) {
      logger.warn({ error, stagingPath }, '清理未完成导出暂存目录失败');
    }
  }
  return removed;
};

const reserveExportStagingPath = (
  baseDirectory: DirectoryIdentity,
  operationExpiresAt?: number,
): StagingReservation => {
  assertDirectoryIdentity(baseDirectory);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const token = crypto.randomUUID();
    const stagingPath = path.join(baseDirectory.path, `.linggan-export-${token}.incomplete`);
    let stagingCreated = false;
    try {
      fs.mkdirSync(stagingPath);
      stagingCreated = true;
      const stagingStat = fs.lstatSync(stagingPath);
      const ownerHandle = fs.openSync(path.join(stagingPath, EXPORT_OWNER_MARKER), 'wx', 0o600);
      try {
        fs.writeFileSync(
          ownerHandle,
          JSON.stringify({
            version: 1,
            application: 'linggan',
            pid: process.pid,
            token,
            createdAt: Date.now(),
            expiresAt: operationExpiresAt ?? Date.now() + 24 * 60 * 60 * 1000,
          }),
        );
        fs.fsyncSync(ownerHandle);
      } finally {
        fs.closeSync(ownerHandle);
      }
      return { stagingPath, token, dev: stagingStat.dev, ino: stagingStat.ino };
    } catch (error) {
      if (stagingCreated && fs.existsSync(stagingPath)) removeDirRecursive(stagingPath);
      if (!stagingCreated && (error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new Error('无法保留新的导出暂存目录');
};

const unsafeExportTarget = (message: string): Error => {
  const error = new Error(message);
  (error as NodeJS.ErrnoException).code = 'UNSAFE_EXPORT_TARGET';
  return error;
};

const assertExportCandidateIsSafe = (
  candidate: string,
  baseDirectory: DirectoryIdentity,
  sourceDir: string,
  dataRoot: string,
  projects: ReadonlyArray<Project>,
  allowInternalExportRoot: boolean,
): void => {
  if (canonicalizePath(path.dirname(candidate)) !== canonicalizePath(baseDirectory.path)) {
    throw unsafeExportTarget('导出目录必须直接位于所选父目录下');
  }
  assertCopyPathsAreDisjoint(sourceDir, candidate);

  const internalExportRoot = path.resolve(dataRoot, EXPORT_DIR_NAME);
  if (allowInternalExportRoot) {
    if (canonicalizePath(baseDirectory.path) !== canonicalizePath(internalExportRoot)) {
      throw unsafeExportTarget('仅应用默认导出目录可使用内部导出权限');
    }
  } else if (isSameOrNestedPath(dataRoot, candidate) || isSameOrNestedPath(candidate, dataRoot)) {
    throw unsafeExportTarget('导出目录不能位于灵感数据目录内，也不能包含灵感数据目录');
  }

  for (const project of projects) {
    const projectRoot = project.docs_dir?.trim()
      ? path.resolve(project.docs_dir.trim())
      : path.resolve(dataRoot, 'projects', project.id);
    if (isSameOrNestedPath(projectRoot, candidate) || isSameOrNestedPath(candidate, projectRoot)) {
      throw unsafeExportTarget('导出目录不能与任何项目目录相同或互相包含');
    }
  }
};

const publishExportStaging = (
  reservation: StagingReservation,
  baseDirectory: DirectoryIdentity,
  preferredName: string,
  validateCandidate: (candidate: string) => void,
): string => {
  const safeName = safeDirectoryName(preferredName);
  for (let suffix = 1; suffix <= 10_000; suffix += 1) {
    const candidate = path.join(
      baseDirectory.path,
      suffix === 1 ? safeName : `${safeName} (${suffix})`,
    );
    validateCandidate(candidate);
    if (fs.existsSync(candidate)) continue;
    assertDirectoryIdentity(baseDirectory);
    assertOwnedStagingDirectory(reservation, EXPORT_OWNER_MARKER);
    try {
      fs.renameSync(reservation.stagingPath, candidate);
      try {
        fs.unlinkSync(path.join(candidate, EXPORT_OWNER_MARKER));
      } catch (error) {
        logger.warn({ error, exportPath: candidate }, '导出已发布，但暂存所有权标记清理失败');
      }
      return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        fs.existsSync(candidate) &&
        (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM')
      ) {
        continue;
      }
      throw error;
    }
  }
  throw new Error('同名目录过多，无法发布新的项目导出');
};

const writeUniqueExportMetadata = (exportPath: string, metadata: object): string => {
  const content = `${JSON.stringify(metadata, null, 2)}\n`;
  for (let suffix = 0; suffix < 10_000; suffix += 1) {
    const fileName =
      suffix === 0
        ? 'metadata.json'
        : suffix === 1
          ? '_linggan-export-metadata.json'
          : `_linggan-export-metadata (${suffix}).json`;
    const metadataPath = path.join(exportPath, fileName);
    let handle: number;
    try {
      handle = fs.openSync(metadataPath, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    let complete = false;
    try {
      fs.writeFileSync(handle, content, 'utf-8');
      fs.fsyncSync(handle);
      complete = true;
      return fileName;
    } finally {
      fs.closeSync(handle);
      if (!complete) {
        try {
          fs.unlinkSync(metadataPath);
        } catch {
          // Preserve the metadata write error.
        }
      }
    }
  }
  throw new Error('导出目录中的元数据文件名已耗尽');
};

/**
 * 创建一次备份。
 *
 * 实现步骤：
 * 1. 接收主进程冻结的 SQL.js 数据库字节
 * 2. 在隐藏暂存目录中复制 projects/ + config.yaml
 * 3. 写入完成标记后原子发布
 * 4. 自动触发 cleanupOldBackups 清理旧备份
 *
 * @param reason 备份触发原因（startup/scheduled/manual）
 * @returns 备份元信息；失败返回 null
 */
export const createBackupFromSnapshot = (
  dataRoot: string,
  projects: Project[],
  databaseSnapshot: Uint8Array,
  reason: BackupReason = 'manual',
  options: ProjectCopyOptions = {},
): BackupMeta | null => {
  let incompleteBackup: BackupStagingReservation | null = null;
  try {
    const timestamp = formatTimestamp(new Date());
    const backupDir = path.join(dataRoot, BACKUP_DIR_NAME);
    cleanupAbandonedBackupStaging(backupDir);
    const reservation = reserveBackupStagingPath(
      backupDir,
      `${timestamp}-${reason}`,
      options.operationExpiresAt,
    );
    const backupPath = reservation.stagingPath;
    const backupName = reservation.name;
    incompleteBackup = reservation;

    const limits = resolveCopyLimits(options.copyLimits);
    const copyBudget = createCopyBudget();

    writeSnapshotFile(path.join(backupPath, 'linggan.db'), databaseSnapshot);
    copyFile(path.join(dataRoot, 'config.yaml'), path.join(backupPath, 'config.yaml'));
    const backupProjectsRoot = path.join(backupPath, 'projects');
    const defaultProjectsRoot = path.resolve(dataRoot, 'projects');
    fs.mkdirSync(backupProjectsRoot, { recursive: true });

    const customProjectRoots: Array<{
      projectId: string;
      projectName: string;
      originalPath: string;
      backupRelativePath: string;
    }> = [];
    const unavailableProjectRoots: Array<{
      projectId: string;
      projectName: string;
      originalPath: string;
      error: string;
      sourceType: 'default' | 'custom' | 'unregistered-default';
    }> = [];
    const unregisteredProjectRoots: Array<{
      syntheticId: string;
      originalPath: string;
      backupRelativePath: string;
    }> = [];
    for (const project of projects) {
      const isCustomRoot = Boolean(project.docs_dir?.trim());
      const originalPath = isCustomRoot
        ? path.resolve(project.docs_dir.trim())
        : path.resolve(defaultProjectsRoot, project.id);
      let destination: string | null = null;
      try {
        destination = resolveBackupProjectDestination(backupProjectsRoot, project.id);
        if (!isCustomRoot && !fs.existsSync(originalPath)) continue;
        const sourceDir = resolveProjectSourceDir(project, projects, dataRoot);
        assertCopyPathsAreDisjoint(sourceDir, destination);
        if (fs.existsSync(destination)) removeDirRecursive(destination);
        copyDirectoryWithLimits(sourceDir, destination, limits, copyBudget);
        if (isCustomRoot) {
          customProjectRoots.push({
            projectId: project.id,
            projectName: project.name,
            originalPath: sourceDir,
            backupRelativePath: `projects/${project.id}`,
          });
        }
      } catch (error) {
        if (destination && fs.existsSync(destination)) removeDirRecursive(destination);
        const errorMessage = error instanceof Error ? error.message : String(error);
        unavailableProjectRoots.push({
          projectId: project.id,
          projectName: project.name,
          originalPath,
          error: errorMessage,
          sourceType: isCustomRoot ? 'custom' : 'default',
        });
        logger.warn(
          { error, projectId: project.id, projectPath: originalPath },
          '项目目录不可用或超过安全上限，本次备份已跳过该项目文件',
        );
      }
    }

    const registeredDirectoryKeys = new Set(
      projects.map((project) =>
        process.platform === 'win32' ? project.id.toLowerCase() : project.id,
      ),
    );
    if (fs.existsSync(defaultProjectsRoot)) {
      try {
        const rootStat = fs.lstatSync(defaultProjectsRoot);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
          throw new Error('默认 projects 路径不是可安全读取的真实目录');
        }
        const directoryHandle = fs.opendirSync(defaultProjectsRoot);
        try {
          let entry: fs.Dirent | null;
          while ((entry = directoryHandle.readSync())) {
            if (copyBudget.scannedEntries >= limits.maxEntries) {
              throw copyLimitError(`目录项超过 ${limits.maxEntries} 个`);
            }
            copyBudget.scannedEntries += 1;

            const directoryKey =
              process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
            if (registeredDirectoryKeys.has(directoryKey)) continue;

            const originalPath = path.join(defaultProjectsRoot, entry.name);
            const syntheticId = `unregistered:${entry.name}`;
            let destination: string | null = null;
            try {
              const stat = fs.lstatSync(originalPath);
              if (stat.isSymbolicLink()) {
                throw new Error('未登记项目目录是符号链接或目录联接');
              }
              if (!stat.isDirectory()) continue;
              destination = resolveBackupProjectDestination(backupProjectsRoot, entry.name);
              assertCopyPathsAreDisjoint(originalPath, destination);
              copyDirectoryWithLimits(originalPath, destination, limits, copyBudget);
              unregisteredProjectRoots.push({
                syntheticId,
                originalPath,
                backupRelativePath: `projects/${entry.name}`,
              });
            } catch (error) {
              if (destination && fs.existsSync(destination)) removeDirRecursive(destination);
              const errorMessage = error instanceof Error ? error.message : String(error);
              unavailableProjectRoots.push({
                projectId: syntheticId,
                projectName: entry.name,
                originalPath,
                error: errorMessage,
                sourceType: 'unregistered-default',
              });
              logger.warn(
                { error, projectPath: originalPath },
                '未登记项目目录不可用或超过安全上限，本次备份已跳过该目录',
              );
            }
          }
        } finally {
          directoryHandle.closeSync();
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        unavailableProjectRoots.push({
          projectId: 'unregistered:*',
          projectName: '未登记项目目录',
          originalPath: defaultProjectsRoot,
          error: errorMessage,
          sourceType: 'unregistered-default',
        });
        logger.warn({ error, projectPath: defaultProjectsRoot }, '未登记项目目录扫描未完成');
      }
    }
    if (
      projects.some((project) => project.docs_dir?.trim()) ||
      unregisteredProjectRoots.length > 0 ||
      unavailableProjectRoots.length > 0
    ) {
      fs.writeFileSync(
        path.join(backupPath, 'project-roots.json'),
        `${JSON.stringify(
          {
            projects: customProjectRoots,
            unregisteredProjects: unregisteredProjectRoots,
            unavailableProjects: unavailableProjectRoots,
          },
          null,
          2,
        )}\n`,
        'utf-8',
      );
    }

    const completion: BackupCompletion = {
      version: 1,
      partial: unavailableProjectRoots.length > 0,
      unavailableProjectCount: unavailableProjectRoots.length,
    };
    writeBackupCompletion(backupPath, completion);
    if (fs.existsSync(reservation.finalPath)) {
      throw new Error('备份完成时目标目录已被占用，已拒绝覆盖');
    }
    assertOwnedStagingDirectory(reservation, BACKUP_OWNER_MARKER);
    fs.renameSync(backupPath, reservation.finalPath);
    incompleteBackup = null;
    try {
      fs.unlinkSync(path.join(reservation.finalPath, BACKUP_OWNER_MARKER));
    } catch (error) {
      logger.warn(
        { error, backupPath: reservation.finalPath },
        '备份已发布，但暂存所有权标记清理失败',
      );
    }

    const meta: BackupMeta = {
      name: backupName,
      path: reservation.finalPath,
      createdAt: new Date().toISOString(),
      reason,
      sizeBytes: getDirSize(reservation.finalPath),
      partial: completion.partial,
      unavailableProjectCount: completion.unavailableProjectCount,
    };

    logger.info(
      {
        backupName,
        reason,
        sizeBytes: meta.sizeBytes,
        partial: meta.partial,
        unavailableProjectCount: meta.unavailableProjectCount,
      },
      meta.partial ? '备份已创建，但部分项目目录未纳入' : '备份已创建',
    );

    // 自动清理旧备份
    cleanupOldBackups(DEFAULT_KEEP_COUNT);

    return meta;
  } catch (error) {
    if (incompleteBackup) {
      removeOwnedStagingDirectory(incompleteBackup, BACKUP_OWNER_MARKER, true);
    }
    logger.error({ error, reason }, '创建备份失败');
    return null;
  }
};

export const createBackup = (
  reason: BackupReason = 'manual',
  options: ProjectCopyOptions = {},
): BackupMeta | null => {
  try {
    const databaseSnapshot = exportDatabaseSnapshot();
    return createBackupFromSnapshot(
      getDataPath(),
      getAllProjects(),
      databaseSnapshot,
      reason,
      options,
    );
  } catch (error) {
    logger.error({ error, reason }, '创建备份失败');
    return null;
  }
};

/** 主进程冻结数据库字节后，把目录扫描与复制放到串行的一次性 Worker。 */
export const createBackupAsync = (
  reason: BackupReason = 'manual',
  options: ProjectCopyOptions = {},
): Promise<BackupMeta | null> =>
  enqueueBackupWorker<BackupMeta | null>({
    kind: 'create-backup',
    dataRoot: getDataPath(),
    projects: getAllProjects(),
    databaseSnapshot: exportDatabaseSnapshot(),
    reason,
    options,
  });

/**
 * 清理旧备份，保留最近 keepCount 份。
 *
 * 备份目录名含时间戳（YYYY-MM-DD-HHMMSS-<reason>），字典序 = 时间顺序。
 *
 * @param keepCount 保留份数，默认 7
 * @returns 实际删除的备份数
 */
export const cleanupOldBackups = (keepCount: number = DEFAULT_KEEP_COUNT): number => {
  const backupDir = getBackupDir();
  if (!fs.existsSync(backupDir)) return 0;
  cleanupAbandonedBackupStaging(backupDir);

  const entries = fs
    .readdirSync(backupDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !isBackupStagingDirectory(e.name))
    .map((e) => e.name)
    .sort(); // 时间戳字典序 = 时间顺序

  if (entries.length <= keepCount) return 0;

  const toDelete = entries.slice(0, entries.length - keepCount);
  for (const name of toDelete) {
    const fullPath = path.join(backupDir, name);
    try {
      removeDirRecursive(fullPath);
      logger.info({ backupName: name }, '旧备份已清理');
    } catch (error) {
      logger.warn({ error, backupName: name }, '清理旧备份失败');
    }
  }
  return toDelete.length;
};

/**
 * 列出所有备份（按时间倒序，最新在前）。
 */
export const listBackups = (): BackupMeta[] => {
  const backupDir = getBackupDir();
  if (!fs.existsSync(backupDir)) return [];

  return fs
    .readdirSync(backupDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !isBackupStagingDirectory(e.name))
    .map((e) => {
      const name = e.name;
      const fullPath = path.join(backupDir, name);
      const reasonMatch = name.match(/-(startup|scheduled|manual)(?:-[0-9a-f]{8})?(?: \(\d+\))?$/i);
      const reason = (reasonMatch?.[1] || 'manual') as BackupReason;
      const stat = fs.statSync(fullPath);
      const completion = readBackupCompletion(fullPath);
      return {
        name,
        path: fullPath,
        createdAt: stat.mtime.toISOString(),
        reason,
        sizeBytes: getDirSize(fullPath),
        partial: completion?.partial ?? false,
        unavailableProjectCount: completion?.unavailableProjectCount ?? 0,
      };
    })
    .sort((a, b) => b.name.localeCompare(a.name)); // 最新的在前
};

/** 后台读取备份列表及体积，避免历史备份遍历阻塞 Electron 主线程。 */
export const listBackupsAsync = (): Promise<BackupMeta[]> =>
  enqueueBackupWorker<BackupMeta[]>({ kind: 'list-backups', dataRoot: getDataPath() });

/**
 * 启动定时备份。
 *
 * @param intervalMs 间隔毫秒，默认 2 小时
 */
export const startScheduledBackup = (intervalMs: number = DEFAULT_INTERVAL_MS): void => {
  if (scheduledTimer) {
    clearInterval(scheduledTimer);
  }
  scheduledTimer = setInterval(() => {
    void createBackupAsync('scheduled').catch((error: unknown) => {
      logger.error({ error }, '定时备份后台任务失败');
    });
  }, intervalMs);
  logger.info({ intervalMs }, '定时备份已启动');
};

/**
 * 停止定时备份（应用退出前调用）。
 */
export const stopScheduledBackup = (): void => {
  if (scheduledTimer) {
    clearInterval(scheduledTimer);
    scheduledTimer = null;
    logger.info('定时备份已停止');
  }
};

/**
 * 导出单个项目为目录（不压缩，用户可手动 zip）。
 *
 * 导出位置：dataRoot/exports/<safeName>-YYYYMMDD-HHMMSS/
 * 内容：项目目录下的所有普通文件 + metadata.json
 *
 * @param projectId 项目 ID
 * @param projectName 项目名称（用于导出目录名，会做安全转义）
 * @returns 导出路径和文件数；失败返回 null
 */
export const exportProjectFromSnapshot = (
  dataRoot: string,
  projects: Project[],
  projectId: string,
  projectName: string,
): ExportResult | null => {
  try {
    const timestamp = formatTimestamp(new Date());
    const exportedAt = new Date().toISOString();
    const result = exportProjectToDirectoryFromSnapshot(
      dataRoot,
      projects,
      projectId,
      projectName,
      path.join(dataRoot, EXPORT_DIR_NAME),
      {
        directoryName: `${projectName || projectId}-${timestamp}`,
        allowInternalExportRoot: true,
        metadata: {
          projectId,
          projectName,
          exportedAt,
          version: '1.0',
        },
      },
    );

    logger.info(
      { projectId, exportPath: result.exportPath, fileCount: result.fileCount },
      '项目已导出',
    );
    return result;
  } catch (error) {
    logger.error({ error, projectId }, '项目导出失败');
    return null;
  }
};

/** 将项目目录完整复制到指定父目录，并创建一个不覆盖现有内容的新子目录。 */
export const exportProjectToDirectoryFromSnapshot = (
  dataRoot: string,
  projects: Project[],
  projectId: string,
  projectName: string,
  baseDirectory: string,
  options: ProjectExportOptions = {},
): ExportResult => {
  const project = projects.find((candidate) => candidate.id === projectId);
  if (!project) throw new Error('项目不存在');
  const sourceDir = resolveProjectSourceDir(project, projects, dataRoot);
  const baseIdentity = captureDirectoryIdentity(path.resolve(baseDirectory));
  cleanupAbandonedExportStaging(baseIdentity.path);
  const reservation = reserveExportStagingPath(baseIdentity, options.operationExpiresAt);
  const validateCandidate = (candidate: string): void =>
    assertExportCandidateIsSafe(
      candidate,
      baseIdentity,
      sourceDir,
      dataRoot,
      projects,
      options.allowInternalExportRoot === true,
    );

  try {
    validateCandidate(reservation.stagingPath);
    const copied = copyDirectoryWithLimits(
      sourceDir,
      reservation.stagingPath,
      resolveCopyLimits(options.copyLimits),
      createCopyBudget(),
    );
    if (options.metadata) {
      writeUniqueExportMetadata(reservation.stagingPath, {
        ...options.metadata,
        fileCount: copied.fileCount,
      });
    }
    const exportPath = publishExportStaging(
      reservation,
      baseIdentity,
      options.directoryName || projectName || project.name || projectId,
      validateCandidate,
    );
    return { exportPath, fileCount: copied.fileCount };
  } catch (error) {
    removeOwnedStagingDirectory(reservation, EXPORT_OWNER_MARKER, true);
    throw error;
  }
};

type PublicProjectExportOptions = Pick<ProjectExportOptions, 'directoryName' | 'copyLimits'>;

export const exportProject = (projectId: string, projectName: string): ExportResult | null =>
  exportProjectFromSnapshot(getDataPath(), getAllProjects(), projectId, projectName);

export const exportProjectToDirectory = (
  projectId: string,
  projectName: string,
  baseDirectory: string,
  options: PublicProjectExportOptions = {},
): ExportResult =>
  exportProjectToDirectoryFromSnapshot(
    getDataPath(),
    getAllProjects(),
    projectId,
    projectName,
    baseDirectory,
    { ...options, allowInternalExportRoot: false },
  );

/** 在后台 Worker 中导出到应用默认 exports 目录，并写入唯一元数据文件。 */
export const exportProjectAsync = (
  projectId: string,
  projectName: string,
): Promise<ExportResult | null> => {
  const dataRoot = getDataPath();
  const exportedAt = new Date().toISOString();
  return enqueueBackupWorker<ExportResult | null>({
    kind: 'export-project',
    dataRoot,
    projects: getAllProjects(),
    projectId,
    projectName,
    baseDirectory: path.join(dataRoot, EXPORT_DIR_NAME),
    options: {
      directoryName: `${projectName || projectId}-${formatTimestamp(new Date())}`,
      allowInternalExportRoot: true,
      metadata: { projectId, projectName, exportedAt, version: '1.0' },
    },
  });
};

/** 在后台 Worker 中把完整项目复制到用户选择的父目录。 */
export const exportProjectToDirectoryAsync = (
  projectId: string,
  projectName: string,
  baseDirectory: string,
  options: PublicProjectExportOptions = {},
): Promise<ExportResult> =>
  enqueueBackupWorker<ExportResult>({
    kind: 'export-project',
    dataRoot: getDataPath(),
    projects: getAllProjects(),
    projectId,
    projectName,
    baseDirectory,
    options: { ...options, allowInternalExportRoot: false },
  });
