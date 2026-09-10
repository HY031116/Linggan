import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import unzipper from 'unzipper';
import { getStoragePaths } from '../../config/index.js';
import { getProjectById, validateProjectRootIsolation } from './project.js';
import {
  isIgnoredProjectFileDirectory,
  isSupportedProjectFileExtension,
  MAX_PROJECT_FILE_BYTES,
  normalizeProjectRelativePath,
  ProjectFileError,
  type ProjectFileExtension,
} from './project-file-path.js';

export {
  MAX_PROJECT_FILE_BYTES,
  normalizeProjectRelativePath,
  ProjectFileError,
  SUPPORTED_PROJECT_FILE_EXTENSIONS,
  type ProjectFileExtension,
} from './project-file-path.js';

export type ProjectFileKind = 'json' | 'spreadsheet' | 'document';

export interface ProjectFileEntry {
  path: string;
  name: string;
  extension: ProjectFileExtension;
  kind: ProjectFileKind;
  size: number;
  modifiedAt: string;
  readable: boolean;
  reason?: string;
}

export interface ProjectFileScanResult {
  files: ProjectFileEntry[];
  truncated: boolean;
}

export interface OfficeArchiveInfo {
  entries: Set<string>;
  entryCount: number;
  uncompressedBytes: number;
}

export interface AtomicWriteOptions {
  expectedSha256?: string;
  allowCreate?: boolean;
  validate?: (buffer: Buffer) => Promise<void> | void;
  signal?: AbortSignal;
}

export const MAX_OFFICE_ENTRY_COUNT = 2048;
export const MAX_OFFICE_ENTRY_BYTES = 32 * 1024 * 1024;
export const MAX_OFFICE_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_SCAN_DEPTH = 5;
const MAX_SCAN_FILES = 500;
const MAX_SCAN_ENTRIES = 2000;

const isContainedPath = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
};

const normalizeArchiveEntry = (entryPath: string): string => entryPath.replace(/\\/g, '/');

export const getProjectFileKind = (extension: string): ProjectFileKind => {
  const normalized = extension.toLowerCase();
  if (['.json', '.ndjson', '.jsonl'].includes(normalized)) return 'json';
  if (normalized === '.docx') return 'document';
  return 'spreadsheet';
};

export const getProjectFilesRoot = (projectId: string, createDefault = false): string => {
  const project = getProjectById(projectId);
  if (!project) {
    throw new ProjectFileError('项目不存在', 'PROJECT_NOT_FOUND');
  }

  if (project.docs_dir?.trim()) {
    const customRoot = path.resolve(project.docs_dir.trim());
    if (!fs.existsSync(customRoot) || !fs.statSync(customRoot).isDirectory()) {
      throw new ProjectFileError(
        '项目目录不可用。请恢复该目录或在项目设置中重新选择。',
        'PROJECT_ROOT_UNAVAILABLE',
      );
    }
    if (fs.lstatSync(customRoot).isSymbolicLink()) {
      throw new ProjectFileError('项目根目录不能是符号链接或目录联接', 'SYMLINK_REJECTED');
    }
    const isolation = validateProjectRootIsolation(customRoot, projectId, true);
    if (!isolation.ok) {
      throw new ProjectFileError(isolation.error, isolation.code);
    }
    return customRoot;
  }

  const defaultRoot = path.resolve(getStoragePaths().docs_dir, projectId);
  const isolation = validateProjectRootIsolation(defaultRoot, projectId, false);
  if (!isolation.ok) {
    throw new ProjectFileError(isolation.error, isolation.code);
  }
  if (createDefault) fs.mkdirSync(defaultRoot, { recursive: true });
  if (fs.existsSync(defaultRoot) && fs.lstatSync(defaultRoot).isSymbolicLink()) {
    throw new ProjectFileError('项目根目录不能是符号链接或目录联接', 'SYMLINK_REJECTED');
  }
  return defaultRoot;
};

const assertSupportedExtension = (relativePath: string): ProjectFileExtension => {
  const extension = path.extname(relativePath).toLowerCase();
  if (!isSupportedProjectFileExtension(extension)) {
    throw new ProjectFileError(
      `不支持的文件类型：${extension || '无扩展名'}。支持 JSON、NDJSON、JSONL、XLSX、XLS、CSV、TSV 和 DOCX。`,
      'UNSUPPORTED_EXTENSION',
    );
  }
  return extension as ProjectFileExtension;
};

const assertNoSymlinkSegments = (root: string, relativePath: string): void => {
  const segments = relativePath.split('/');
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new ProjectFileError('项目文件路径不能经过符号链接或目录联接', 'SYMLINK_REJECTED');
    }
  }
};

export const resolveProjectFilePath = (
  projectId: string,
  relativePath: string,
  options: { mustExist?: boolean; createRoot?: boolean } = {},
): {
  root: string;
  absolutePath: string;
  relativePath: string;
  extension: ProjectFileExtension;
} => {
  const normalized = normalizeProjectRelativePath(relativePath);
  const extension = assertSupportedExtension(normalized);
  const root = getProjectFilesRoot(projectId, options.createRoot);
  const absolutePath = path.resolve(root, ...normalized.split('/'));

  if (!isContainedPath(root, absolutePath)) {
    throw new ProjectFileError('文件路径越过了当前项目目录', 'PATH_TRAVERSAL_REJECTED');
  }
  assertNoSymlinkSegments(root, normalized);

  if (fs.existsSync(absolutePath)) {
    const realRoot = fs.realpathSync.native(root);
    const realTarget = fs.realpathSync.native(absolutePath);
    if (!isContainedPath(realRoot, realTarget)) {
      throw new ProjectFileError('文件真实路径越过了当前项目目录', 'PATH_TRAVERSAL_REJECTED');
    }
    if (!fs.statSync(absolutePath).isFile()) {
      throw new ProjectFileError('目标路径不是文件', 'NOT_A_FILE');
    }
  } else if (options.mustExist) {
    throw new ProjectFileError(`项目文件不存在：${normalized}`, 'FILE_NOT_FOUND');
  }

  return { root, absolutePath, relativePath: normalized, extension };
};

export const sha256Buffer = (buffer: Buffer): string =>
  crypto.createHash('sha256').update(buffer).digest('hex');

const statsReferToSameFile = (left: fs.Stats, right: fs.Stats): boolean =>
  left.dev === right.dev && left.ino === right.ino;

const readFileBounded = (root: string, absolutePath: string, relativePath: string): Buffer => {
  let pathStat: fs.Stats;
  try {
    pathStat = fs.lstatSync(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ProjectFileError('文件在读取前已被移除，请重新扫描后再试。', 'FILE_CHANGED');
    }
    throw error;
  }
  if (pathStat.isSymbolicLink()) {
    throw new ProjectFileError('项目文件不能是符号链接或目录联接', 'SYMLINK_REJECTED');
  }

  const noFollowFlag =
    process.platform === 'win32'
      ? 0
      : ((fs.constants as typeof fs.constants & { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);
  let handle: number;
  try {
    handle = fs.openSync(absolutePath, fs.constants.O_RDONLY | noFollowFlag);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new ProjectFileError('项目文件不能是符号链接或目录联接', 'SYMLINK_REJECTED');
    }
    throw error;
  }
  try {
    const stat = fs.fstatSync(handle);
    if (!stat.isFile()) {
      throw new ProjectFileError('目标路径不是普通文件', 'NOT_A_FILE');
    }
    if (!statsReferToSameFile(pathStat, stat)) {
      throw new ProjectFileError('文件在打开前发生变化，请重新读取后再试。', 'FILE_CHANGED');
    }
    if (stat.nlink > 1) {
      throw new ProjectFileError(
        '项目文件存在硬链接，无法确认其唯一归属，已拒绝访问。',
        'HARD_LINK_REJECTED',
      );
    }
    assertNoSymlinkSegments(root, relativePath);
    const realRoot = fs.realpathSync.native(root);
    const realTarget = fs.realpathSync.native(absolutePath);
    if (!isContainedPath(realRoot, realTarget)) {
      throw new ProjectFileError('文件真实路径越过了当前项目目录', 'PATH_TRAVERSAL_REJECTED');
    }
    if (stat.size > MAX_PROJECT_FILE_BYTES) {
      throw new ProjectFileError(
        `文件过大（${Math.ceil(stat.size / 1024 / 1024)} MB），当前上限为 ${MAX_PROJECT_FILE_BYTES / 1024 / 1024} MB。`,
        'FILE_TOO_LARGE',
      );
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
      throw new ProjectFileError('文件在读取过程中发生变化，请重新读取后再试。', 'FILE_CHANGED');
    }
    const finalDescriptorStat = fs.fstatSync(handle);
    const finalPathStat = fs.lstatSync(absolutePath);
    if (
      !statsReferToSameFile(stat, finalDescriptorStat) ||
      !statsReferToSameFile(finalDescriptorStat, finalPathStat) ||
      finalDescriptorStat.size !== stat.size ||
      finalDescriptorStat.mtimeMs !== stat.mtimeMs ||
      finalDescriptorStat.ctimeMs !== stat.ctimeMs
    ) {
      throw new ProjectFileError('文件在读取过程中发生变化，请重新读取后再试。', 'FILE_CHANGED');
    }
    return buffer;
  } finally {
    fs.closeSync(handle);
  }
};

export const readProjectFileBuffer = (
  projectId: string,
  relativePath: string,
): { buffer: Buffer; sha256: string; extension: ProjectFileExtension; absolutePath: string } => {
  const resolved = resolveProjectFilePath(projectId, relativePath, { mustExist: true });
  const buffer = readFileBounded(resolved.root, resolved.absolutePath, resolved.relativePath);
  return {
    buffer,
    sha256: sha256Buffer(buffer),
    extension: resolved.extension,
    absolutePath: resolved.absolutePath,
  };
};

export const scanProjectFiles = (projectId: string): ProjectFileScanResult => {
  const root = getProjectFilesRoot(projectId, false);
  if (!fs.existsSync(root)) return { files: [], truncated: false };

  const files: ProjectFileEntry[] = [];
  let visitedEntries = 0;
  let truncated = false;
  const visit = (directory: string, depth: number): void => {
    if (
      depth > MAX_SCAN_DEPTH ||
      files.length >= MAX_SCAN_FILES ||
      visitedEntries >= MAX_SCAN_ENTRIES
    ) {
      truncated = true;
      return;
    }
    const entries: fs.Dirent[] = [];
    let dir: fs.Dir;
    try {
      dir = fs.opendirSync(directory);
    } catch (error) {
      if (depth === 0) throw error;
      truncated = true;
      return;
    }
    try {
      let entry: fs.Dirent | null;
      while ((entry = dir.readSync())) {
        if (visitedEntries >= MAX_SCAN_ENTRIES) {
          truncated = true;
          break;
        }
        visitedEntries += 1;
        entries.push(entry);
      }
    } finally {
      dir.closeSync();
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));

    for (const entry of entries) {
      if (files.length >= MAX_SCAN_FILES) {
        truncated = true;
        break;
      }
      if (entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;
      const absolutePath = path.join(directory, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absolutePath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (!isIgnoredProjectFileDirectory(entry.name)) visit(absolutePath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;

      const extension = path.extname(entry.name).toLowerCase();
      if (!isSupportedProjectFileExtension(extension)) continue;
      let relativePath: string;
      try {
        relativePath = normalizeProjectRelativePath(
          path.relative(root, absolutePath).split(path.sep).join('/'),
        );
        if (path.resolve(root, ...relativePath.split('/')) !== path.resolve(absolutePath)) continue;
      } catch {
        continue;
      }
      const tooLarge = stat.size > MAX_PROJECT_FILE_BYTES;
      const hardLinked = stat.nlink > 1;
      const readable = !tooLarge && !hardLinked;
      files.push({
        path: relativePath,
        name: entry.name,
        extension,
        kind: getProjectFileKind(extension),
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        readable,
        ...(readable
          ? {}
          : {
              reason: tooLarge ? '文件超过 20 MB 读取上限' : '文件存在硬链接，无法确认唯一归属',
            }),
      });
    }
  };

  visit(root, 0);
  return { files, truncated };
};

export const listProjectFiles = (projectId: string): ProjectFileEntry[] =>
  scanProjectFiles(projectId).files;

export const inspectOfficeArchive = async (buffer: Buffer): Promise<OfficeArchiveInfo> => {
  let directory: unzipper.CentralDirectory;
  try {
    directory = await unzipper.Open.buffer(buffer);
  } catch {
    throw new ProjectFileError('Office 文件不是有效的 ZIP/OOXML 容器', 'CORRUPT_OFFICE_FILE');
  }

  if (directory.files.length > MAX_OFFICE_ENTRY_COUNT) {
    throw new ProjectFileError('Office 文件内部条目过多，已拒绝处理', 'OFFICE_ARCHIVE_LIMIT');
  }
  const fileEntries = directory.files.filter((entry) => entry.type === 'File');

  let declaredUncompressedBytes = 0;
  const entries = new Set<string>();
  for (const entry of fileEntries) {
    const entryPath = normalizeArchiveEntry(entry.path);
    const segments = entryPath.split('/');
    if (
      entryPath.startsWith('/') ||
      /^[a-zA-Z]:/.test(entryPath) ||
      segments.some((segment) => !segment || segment === '.' || segment === '..')
    ) {
      throw new ProjectFileError('Office 文件包含不安全的内部路径', 'UNSAFE_ARCHIVE_PATH');
    }
    if ((entry.flags & 0x1) !== 0) {
      throw new ProjectFileError('暂不支持加密或受密码保护的 Office 文件', 'ENCRYPTED_OFFICE_FILE');
    }
    if (entry.uncompressedSize > MAX_OFFICE_ENTRY_BYTES) {
      throw new ProjectFileError('Office 文件内部单个条目过大，已拒绝处理', 'OFFICE_ARCHIVE_LIMIT');
    }
    declaredUncompressedBytes += entry.uncompressedSize;
    if (declaredUncompressedBytes > MAX_OFFICE_UNCOMPRESSED_BYTES) {
      throw new ProjectFileError('Office 文件解压后体积过大，已拒绝处理', 'OFFICE_ARCHIVE_LIMIT');
    }
    if (entries.has(entryPath)) {
      throw new ProjectFileError(`Office 文件包含重复部件：${entryPath}`, 'DUPLICATE_OFFICE_ENTRY');
    }
    entries.add(entryPath);
  }

  // ZIP central-directory sizes are attacker-controlled. Count the actual streamed output
  // before handing the archive to parsers that may otherwise allocate the whole payload.
  let uncompressedBytes = 0;
  for (const entry of fileEntries) {
    let entryBytes = 0;
    try {
      for await (const chunk of entry.stream()) {
        const chunkBytes = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        entryBytes += chunkBytes;
        uncompressedBytes += chunkBytes;
        if (
          entryBytes > MAX_OFFICE_ENTRY_BYTES ||
          uncompressedBytes > MAX_OFFICE_UNCOMPRESSED_BYTES
        ) {
          throw new ProjectFileError(
            'Office 文件实际解压体积超过安全上限，已拒绝处理',
            'OFFICE_ARCHIVE_LIMIT',
          );
        }
      }
    } catch (error) {
      if (error instanceof ProjectFileError) throw error;
      throw new ProjectFileError('Office 文件内部数据无法安全解压', 'CORRUPT_OFFICE_FILE');
    }
    if (entryBytes !== entry.uncompressedSize) {
      throw new ProjectFileError(
        'Office 文件内部条目的实际大小与目录声明不一致',
        'CORRUPT_OFFICE_FILE',
      );
    }
  }

  return { entries, entryCount: fileEntries.length, uncompressedBytes };
};

interface ProjectFileWriteLock {
  handle: number;
  path: string;
  stat: fs.Stats;
  token: string;
  heartbeat: ReturnType<typeof setInterval>;
}

const WRITE_LOCK_STALE_MS = 30 * 60 * 1000;
const WRITE_LOCK_HEARTBEAT_MS = 60 * 1000;

interface ProjectFileLockMetadata {
  pid: number;
  token: string;
  createdAt: number;
}

const projectFileArtifactKey = (absolutePath: string): string =>
  crypto
    .createHash('sha256')
    .update(process.platform === 'win32' ? absolutePath.toLowerCase() : absolutePath)
    .digest('hex')
    .slice(0, 24);

const readProjectFileLockSnapshot = (
  lockPath: string,
): { stat: fs.Stats; metadata: ProjectFileLockMetadata | null } | null => {
  const noFollowFlag =
    process.platform === 'win32'
      ? 0
      : ((fs.constants as typeof fs.constants & { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);
  let handle: number;
  try {
    handle = fs.openSync(lockPath, fs.constants.O_RDONLY | noFollowFlag);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { stat: fs.lstatSync(lockPath), metadata: null };
  }
  try {
    const stat = fs.fstatSync(handle);
    if (!stat.isFile() || stat.nlink > 1 || stat.size > 4096) {
      return { stat, metadata: null };
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = fs.readSync(handle, buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    let metadata: ProjectFileLockMetadata | null = null;
    try {
      const value = JSON.parse(
        buffer.subarray(0, offset).toString('utf8'),
      ) as Partial<ProjectFileLockMetadata>;
      if (
        Number.isInteger(value.pid) &&
        (value.pid ?? 0) > 0 &&
        typeof value.token === 'string' &&
        /^[0-9a-f-]{36}$/i.test(value.token) &&
        Number.isFinite(value.createdAt)
      ) {
        metadata = value as ProjectFileLockMetadata;
      }
    } catch {
      // Invalid metadata is only reclaimable after the full stale interval.
    }
    return { stat, metadata };
  } finally {
    fs.closeSync(handle);
  }
};

const isProcessAlive = (pid: number): boolean => {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

const assertProjectFileWriteLockOwned = (lock: ProjectFileWriteLock): void => {
  const snapshot = readProjectFileLockSnapshot(lock.path);
  if (
    !snapshot ||
    !statsReferToSameFile(snapshot.stat, lock.stat) ||
    snapshot.metadata?.token !== lock.token
  ) {
    throw new ProjectFileError(
      '项目文件写入锁已失效，已在提交前停止写入；请重新读取后重试。',
      'FILE_BUSY',
    );
  }
};

const cleanupAbandonedWriteTemps = (absolutePath: string, artifactKey: string): void => {
  const parent = path.dirname(absolutePath);
  const pattern = new RegExp(
    `^\\.linggan-${artifactKey}-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.tmp$`,
    'i',
  );
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !pattern.test(entry.name)) continue;
    const candidate = path.join(parent, entry.name);
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1) fs.unlinkSync(candidate);
    } catch {
      // Best-effort cleanup; the new write still uses a distinct exclusive temp name.
    }
  }
};

const acquireProjectFileWriteLock = (absolutePath: string): ProjectFileWriteLock => {
  const artifactKey = projectFileArtifactKey(absolutePath);
  const lockPath = path.join(path.dirname(absolutePath), `.linggan-${artifactKey}.lock`);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = fs.openSync(lockPath, 'wx', 0o600);
      const token = crypto.randomUUID();
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      try {
        fs.writeFileSync(
          handle,
          JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }),
        );
        fs.fsyncSync(handle);
        heartbeat = setInterval(() => {
          try {
            const now = new Date();
            fs.futimesSync(handle, now, now);
          } catch {
            // Ownership is checked again before commit; a failed heartbeat is fail-safe.
          }
        }, WRITE_LOCK_HEARTBEAT_MS);
        heartbeat.unref();
        const lock = { handle, path: lockPath, stat: fs.fstatSync(handle), token, heartbeat };
        cleanupAbandonedWriteTemps(absolutePath, artifactKey);
        return lock;
      } catch (error) {
        if (heartbeat) clearInterval(heartbeat);
        fs.closeSync(handle);
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Preserve the lock initialization error.
        }
        throw error;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
      const snapshot = readProjectFileLockSnapshot(lockPath);
      if (!snapshot) continue;
      const stale =
        snapshot.stat.isFile() &&
        snapshot.stat.nlink === 1 &&
        Date.now() - snapshot.stat.mtimeMs > WRITE_LOCK_STALE_MS &&
        (!snapshot.metadata || !isProcessAlive(snapshot.metadata.pid));
      if (stale && attempt === 0) {
        try {
          const current = readProjectFileLockSnapshot(lockPath);
          if (
            !current ||
            !statsReferToSameFile(current.stat, snapshot.stat) ||
            current.metadata?.token !== snapshot.metadata?.token
          ) {
            continue;
          }
          fs.unlinkSync(lockPath);
          continue;
        } catch {
          // Another process may have acquired or removed it; report busy below.
        }
      }
      throw new ProjectFileError(
        '该文件正在被另一个 Linggan 实例修改，请稍后重新读取后再试。',
        'FILE_BUSY',
      );
    }
  }
  throw new ProjectFileError('无法获取项目文件写入锁', 'FILE_BUSY');
};

const releaseProjectFileWriteLock = (lock: ProjectFileWriteLock): void => {
  clearInterval(lock.heartbeat);
  let shouldUnlink = false;
  try {
    const current = readProjectFileLockSnapshot(lock.path);
    shouldUnlink = Boolean(
      current &&
      statsReferToSameFile(current.stat, lock.stat) &&
      current.metadata?.token === lock.token,
    );
  } catch {
    // The lock may already have been removed.
  } finally {
    fs.closeSync(lock.handle);
  }
  if (!shouldUnlink) return;
  try {
    fs.unlinkSync(lock.path);
  } catch {
    // Best-effort cleanup; a stale lock is recoverable after the bounded timeout.
  }
};

export const writeProjectFileAtomic = async (
  projectId: string,
  relativePath: string,
  buffer: Buffer,
  options: AtomicWriteOptions = {},
): Promise<{ sha256: string; path: string }> => {
  const throwIfAborted = (): void => {
    if (!options.signal?.aborted) return;
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new DOMException('操作已取消', 'AbortError');
  };
  throwIfAborted();
  if (buffer.length > MAX_PROJECT_FILE_BYTES) {
    throw new ProjectFileError('写入内容超过 20 MB 上限', 'FILE_TOO_LARGE');
  }

  const resolved = resolveProjectFilePath(projectId, relativePath, { createRoot: true });
  const existed = fs.existsSync(resolved.absolutePath);
  if (existed && !options.expectedSha256) {
    throw new ProjectFileError(
      '覆盖现有文件前必须先读取文件，并传回读取结果中的 SHA-256。',
      'EXPECTED_HASH_REQUIRED',
    );
  }
  if (!existed && options.allowCreate !== true) {
    throw new ProjectFileError('目标文件不存在；如需新建请显式启用创建。', 'FILE_NOT_FOUND');
  }

  const parent = path.dirname(resolved.absolutePath);
  fs.mkdirSync(parent, { recursive: true });
  assertNoSymlinkSegments(resolved.root, resolved.relativePath);
  const writeLock = acquireProjectFileWriteLock(resolved.absolutePath);
  const artifactKey = projectFileArtifactKey(resolved.absolutePath);
  let tempPath: string | null = null;

  const verifyDestinationState = (): void => {
    if (!existed) {
      if (fs.existsSync(resolved.absolutePath)) {
        throw new ProjectFileError(
          '文件在创建过程中已由其他程序或会话创建，请重新选择文件名或读取后修改。',
          'FILE_CHANGED',
        );
      }
      return;
    }
    if (!options.expectedSha256) return;
    if (!fs.existsSync(resolved.absolutePath)) {
      throw new ProjectFileError('文件在修改前已被移除，请重新读取后再试', 'FILE_CHANGED');
    }
    const currentStat = fs.lstatSync(resolved.absolutePath);
    if (currentStat.isSymbolicLink()) {
      throw new ProjectFileError('项目文件不能是符号链接或目录联接', 'SYMLINK_REJECTED');
    }
    if ((currentStat.mode & 0o222) === 0) {
      throw new ProjectFileError(
        '目标文件已标记为只读，Agent 不会绕过文件权限设置。',
        'READ_ONLY_FILE',
      );
    }
    try {
      fs.accessSync(resolved.absolutePath, fs.constants.W_OK);
    } catch {
      throw new ProjectFileError('目标文件当前不可写，已拒绝覆盖。', 'READ_ONLY_FILE');
    }
    const actualHash = sha256Buffer(
      readFileBounded(resolved.root, resolved.absolutePath, resolved.relativePath),
    );
    if (actualHash !== options.expectedSha256.toLowerCase()) {
      throw new ProjectFileError(
        '文件已被其他程序或会话修改。为避免覆盖新内容，请重新读取后再编辑。',
        'FILE_CHANGED',
      );
    }
  };

  try {
    assertProjectFileWriteLockOwned(writeLock);
    verifyDestinationState();
    const existingMode = existed ? fs.lstatSync(resolved.absolutePath).mode : undefined;
    throwIfAborted();
    if (options.validate) await options.validate(buffer);
    throwIfAborted();

    tempPath = path.join(parent, `.linggan-${artifactKey}-${crypto.randomUUID()}.tmp`);
    const handle = fs.openSync(tempPath, 'wx', existingMode ?? 0o666);
    try {
      fs.writeFileSync(handle, buffer);
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    if (existingMode !== undefined) fs.chmodSync(tempPath, existingMode);

    assertProjectFileWriteLockOwned(writeLock);
    verifyDestinationState();
    throwIfAborted();
    assertProjectFileWriteLockOwned(writeLock);
    fs.renameSync(tempPath, resolved.absolutePath);
    tempPath = null;
  } catch (error) {
    if (tempPath && fs.existsSync(tempPath)) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // Preserve the original error; stale temp cleanup is best-effort.
      }
    }
    throw error;
  } finally {
    releaseProjectFileWriteLock(writeLock);
  }

  return { sha256: sha256Buffer(buffer), path: resolved.relativePath };
};
