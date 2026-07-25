/**
 * 备份与导出服务
 *
 * 第一性原则：
 * - 备份的本质是"数据损坏时有可恢复副本"
 * - 核心数据 = linggan.db + projects/ + config.yaml
 * - indexes/ logs/ models/ 是衍生物（可重建），不备份
 *
 * 触发时机：启动时 / 定时（默认 2h）/ 手动 IPC
 * 保留策略：最近 7 份（按时间戳排序，超出删除最旧）
 * 失败处理：log error，不阻塞主流程
 *
 * 注意：备份目录（backups/）和导出目录（exports/）不在备份范围内，避免递归。
 */
import fs from 'fs';
import path from 'path';
import { getDataPath } from '../../config/index.js';
import { flushDatabaseSync } from '../db.js';
import { logger } from '../../utils/logger.js';

const BACKUP_DIR_NAME = 'backups';
const EXPORT_DIR_NAME = 'exports';
const DEFAULT_KEEP_COUNT = 7;
const DEFAULT_INTERVAL_MS = 2 * 60 * 60 * 1000; // 2 小时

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
}

export interface ExportResult {
  exportPath: string;
  fileCount: number;
}

let scheduledTimer: ReturnType<typeof setInterval> | null = null;

const getBackupDir = (): string => path.join(getDataPath(), BACKUP_DIR_NAME);
const getExportDir = (): string => path.join(getDataPath(), EXPORT_DIR_NAME);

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

const copyDirRecursive = (src: string, dest: string): void => {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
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

const countFiles = (dir: string): number => {
  if (!fs.existsSync(dir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      count += countFiles(fullPath);
    } else {
      count++;
    }
  }
  return count;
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

/**
 * 创建一次备份。
 *
 * 实现步骤：
 * 1. flushDatabaseSync() 确保 db 内存数据落盘
 * 2. 创建 backups/YYYY-MM-DD-HHMMSS-<reason>/ 目录
 * 3. 复制 linggan.db + projects/ + config.yaml
 * 4. 自动触发 cleanupOldBackups 清理旧备份
 *
 * @param reason 备份触发原因（startup/scheduled/manual）
 * @returns 备份元信息；失败返回 null
 */
export const createBackup = (reason: BackupReason = 'manual'): BackupMeta | null => {
  try {
    flushDatabaseSync();

    const timestamp = formatTimestamp(new Date());
    const backupName = `${timestamp}-${reason}`;
    const backupPath = path.join(getBackupDir(), backupName);
    fs.mkdirSync(backupPath, { recursive: true });

    const dataRoot = getDataPath();

    // 复制核心数据：linggan.db + projects/ + config.yaml
    copyFile(path.join(dataRoot, 'linggan.db'), path.join(backupPath, 'linggan.db'));
    copyDirRecursive(path.join(dataRoot, 'projects'), path.join(backupPath, 'projects'));
    copyFile(path.join(dataRoot, 'config.yaml'), path.join(backupPath, 'config.yaml'));

    const meta: BackupMeta = {
      name: backupName,
      path: backupPath,
      createdAt: new Date().toISOString(),
      reason,
      sizeBytes: getDirSize(backupPath),
    };

    logger.info({ backupName, reason, sizeBytes: meta.sizeBytes }, '备份已创建');

    // 自动清理旧备份
    cleanupOldBackups(DEFAULT_KEEP_COUNT);

    return meta;
  } catch (error) {
    logger.error({ error, reason }, '创建备份失败');
    return null;
  }
};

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

  const entries = fs
    .readdirSync(backupDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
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
    .filter((e) => e.isDirectory())
    .map((e) => {
      const name = e.name;
      const fullPath = path.join(backupDir, name);
      // 解析 reason：目录名最后一段（startup/scheduled/manual）
      const lastDash = name.lastIndexOf('-');
      const reasonStr = lastDash >= 0 ? name.slice(lastDash + 1) : 'manual';
      const reason: BackupReason =
        reasonStr === 'startup' || reasonStr === 'scheduled' || reasonStr === 'manual'
          ? reasonStr
          : 'manual';
      const stat = fs.statSync(fullPath);
      return {
        name,
        path: fullPath,
        createdAt: stat.mtime.toISOString(),
        reason,
        sizeBytes: getDirSize(fullPath),
      };
    })
    .sort((a, b) => b.name.localeCompare(a.name)); // 最新的在前
};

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
    createBackup('scheduled');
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
 * 内容：项目下所有 .md 文件 + metadata.json
 *
 * @param projectId 项目 ID
 * @param projectName 项目名称（用于导出目录名，会做安全转义）
 * @returns 导出路径和文件数；失败返回 null
 */
export const exportProject = (projectId: string, projectName: string): ExportResult | null => {
  try {
    const dataRoot = getDataPath();
    const projectsDir = path.join(dataRoot, 'projects');
    const projectDir = path.join(projectsDir, projectId);

    if (!fs.existsSync(projectDir)) {
      logger.warn({ projectId }, '导出失败：项目目录不存在');
      return null;
    }

    const timestamp = formatTimestamp(new Date());
    const safeName = (projectName || projectId).replace(/[<>:"/\\|?*]/g, '_');
    const exportName = `${safeName}-${timestamp}`;
    const exportPath = path.join(getExportDir(), exportName);
    fs.mkdirSync(exportPath, { recursive: true });

    // 复制项目下所有文件
    copyDirRecursive(projectDir, exportPath);
    const fileCount = countFiles(exportPath);

    // 写 metadata.json
    const metadata = {
      projectId,
      projectName,
      exportedAt: new Date().toISOString(),
      fileCount,
      version: '1.0',
    };
    fs.writeFileSync(
      path.join(exportPath, 'metadata.json'),
      JSON.stringify(metadata, null, 2),
      'utf-8',
    );

    logger.info({ projectId, exportPath, fileCount }, '项目已导出');
    return { exportPath, fileCount };
  } catch (error) {
    logger.error({ error, projectId }, '项目导出失败');
    return null;
  }
};
