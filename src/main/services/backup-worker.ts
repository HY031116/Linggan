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

const run = async (): Promise<void> => {
  const job = workerData as BackupWorkerJob;
  if (!job?.dataRoot || !pathIsAbsolute(job.dataRoot)) {
    send({ ok: false, error: '备份 Worker 收到的 dataRoot 无效', code: 'INVALID_WORKER_JOB' });
    return;
  }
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
