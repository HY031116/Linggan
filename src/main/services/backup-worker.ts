/**
 * One-shot filesystem worker for backups and full-project exports.
 *
 * The main process serializes SQL.js and snapshots the project rows first. This worker never opens
 * the live database; it only performs the bounded, synchronous filesystem traversal in isolation.
 */
import { parentPort, workerData } from 'node:worker_threads';
import type { BackupWorkerJob, BackupWorkerResponse } from './backup.js';

const send = (response: BackupWorkerResponse): void => {
  parentPort?.postMessage(response);
};

/**
 * tsx 源码运行时（测试环境）显式注册 ESM hooks。
 * Worker 线程内 `--import tsx` 只生效代码转译，resolve hook 的 .js→.ts 映射不生效
 * （Windows 实测），入口对 .js 后缀模块的 import 全部解析失败；register() 补齐映射。
 * 生产 Electron 运行编译后的 .js 产物，不进入此分支，不会引入 tsx（devDependency）。
 */
const ensureTsxAwareResolution = async (): Promise<void> => {
  if (!import.meta.url.endsWith('.ts')) return;
  const { register } = await import('tsx/esm/api');
  await register();
};

const run = async (): Promise<void> => {
  const job = workerData as BackupWorkerJob;
  if (!job?.dataRoot || !pathIsAbsolute(job.dataRoot)) {
    send({ ok: false, error: '备份 Worker 收到的 dataRoot 无效', code: 'INVALID_WORKER_JOB' });
    return;
  }

  // 顺序：先注册 hooks，再以 .js 后缀动态导入（此时才能映射回 .ts 源码）
  await ensureTsxAwareResolution();
  const { setDataPath } = await import('../../config/index.js');
  setDataPath(job.dataRoot);
  const { createBackupFromSnapshot, exportProjectToDirectoryFromSnapshot, listBackups } =
    await import('./backup.js');

  if (job.kind === 'create-backup') {
    send({
      ok: true,
      result: createBackupFromSnapshot(
        job.dataRoot,
        job.projects,
        job.databaseSnapshot,
        job.reason,
        job.options,
      ),
    });
    return;
  }

  if (job.kind === 'list-backups') {
    send({ ok: true, result: listBackups() });
    return;
  }

  const result = exportProjectToDirectoryFromSnapshot(
    job.dataRoot,
    job.projects,
    job.projectId,
    job.projectName,
    job.baseDirectory,
    job.options,
  );
  send({ ok: true, result });
};

const pathIsAbsolute = (value: string): boolean => {
  // Avoid importing the backup module before setDataPath; its logger reads configuration on import.
  return /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(value);
};

run()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code ?? '') || undefined
        : undefined;
    send({ ok: false, error: message, ...(code ? { code } : {}) });
  })
  .finally(() => {
    parentPort?.close();
  });
