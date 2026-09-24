import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { flushDatabase, queryOne, run, withTransaction } from './db.js';
import { getDataPath, getStoragePaths } from '../config/index.js';
import { logger } from '../utils/logger.js';

interface OperationJournal {
  id: string;
  docId: string;
  projectId: string;
  operation: 'create' | 'update';
  phase: 'preparing' | 'prepared' | 'committed';
  oldPath: string | null;
  newPath: string;
  backupPath: string | null;
  newBackupPath: string;
  tempPath: string;
  oldHash: string | null;
  newHash: string;
}

interface PublishOptions {
  docId: string;
  projectId: string;
  operation: 'create' | 'update';
  oldPath?: string | null;
  newPath: string;
  content: string;
  commitDb: () => void;
  rollbackDb: () => void;
}

const journalDir = (): string => path.join(getDataPath(), 'document-operations');
const journalPath = (id: string): string => path.join(journalDir(), `${id}.json`);
const hashFile = (filePath: string): string =>
  crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
const hashText = (content: string): string =>
  crypto.createHash('sha256').update(content, 'utf-8').digest('hex');
const sameFilePath = (left: string, right: string): boolean => {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
};

const writeDurable = (filePath: string, content: string): void => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'w');
  try {
    fs.writeFileSync(fd, content, 'utf-8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};

const writeJournal = (journal: OperationJournal): void => {
  const target = journalPath(journal.id);
  const temp = `${target}.tmp`;
  writeDurable(temp, JSON.stringify(journal));
  fs.renameSync(temp, target);
};

const markerExists = (id: string): boolean =>
  queryOne<{ operation_id: string }>(
    'SELECT operation_id FROM document_file_operations WHERE operation_id = ?',
    [id],
  ) !== null;

const removeIfExists = (filePath: string | null): void => {
  if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
};

const removeJournalArtifacts = (journal: OperationJournal): void => {
  removeIfExists(journal.tempPath);
  removeIfExists(journal.backupPath);
  removeIfExists(journal.newBackupPath);
  removeIfExists(journalPath(journal.id));
  removeIfExists(`${journalPath(journal.id)}.tmp`);
};

const restoreUncommitted = (journal: OperationJournal): void => {
  if (!fs.existsSync(journal.newPath) || hashFile(journal.newPath) !== journal.newHash) {
    if (
      journal.oldPath &&
      sameFilePath(journal.oldPath, journal.newPath) &&
      fs.existsSync(journal.newPath) &&
      journal.oldHash &&
      hashFile(journal.newPath) !== journal.oldHash
    ) {
      throw new Error(`恢复目标已被外部修改，保留旧内容副本：${journal.newPath}`);
    }
    return;
  }

  if (journal.oldPath && sameFilePath(journal.oldPath, journal.newPath) && journal.backupPath) {
    const restoreTemp = `${journal.oldPath}.${journal.id}.restore`;
    fs.copyFileSync(journal.backupPath, restoreTemp);
    fs.renameSync(restoreTemp, journal.oldPath);
    return;
  }
  // Create and rename operations publish to a previously absent path; the original rename source
  // remains untouched until the DB commit is durable.
  fs.unlinkSync(journal.newPath);
};

const finalizeCommitted = (journal: OperationJournal): void => {
  if (fs.existsSync(journal.newPath)) {
    if (hashFile(journal.newPath) !== journal.newHash) {
      throw new Error(`已提交文档在恢复前被外部修改，保留原文件与恢复材料：${journal.newPath}`);
    }
  } else {
    if (
      !fs.existsSync(journal.newBackupPath) ||
      hashFile(journal.newBackupPath) !== journal.newHash
    ) {
      throw new Error(`已提交文档目标缺失且无有效恢复副本：${journal.newPath}`);
    }
    const restoreTemp = `${journal.newPath}.${journal.id}.recover`;
    fs.copyFileSync(journal.newBackupPath, restoreTemp);
    try {
      fs.linkSync(restoreTemp, journal.newPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (hashFile(journal.newPath) !== journal.newHash) {
        throw new Error(`恢复期间目标路径被外部占用：${journal.newPath}`);
      }
    } finally {
      removeIfExists(restoreTemp);
    }
  }
  if (
    journal.oldPath &&
    !sameFilePath(journal.oldPath, journal.newPath) &&
    fs.existsSync(journal.oldPath) &&
    journal.oldHash &&
    hashFile(journal.oldPath) === journal.oldHash
  ) {
    fs.unlinkSync(journal.oldPath);
  }
  run('DELETE FROM document_file_operations WHERE operation_id = ?', [journal.id]);
  flushDatabase();
  removeJournalArtifacts(journal);
};

/** Publish a same-directory temp file, atomically update SQL.js state, and leave a crash journal. */
export const publishDocumentFileTransaction = (options: PublishOptions): void => {
  const id = `docop_${crypto.randomUUID()}`;
  const oldPath = options.oldPath || null;
  const backupPath =
    oldPath && fs.existsSync(oldPath) ? path.join(journalDir(), `${id}.bak`) : null;
  const tempPath = `${options.newPath}.${id}.tmp`;
  const newBackupPath = path.join(journalDir(), `${id}.new`);
  const journal: OperationJournal = {
    id,
    docId: options.docId,
    projectId: options.projectId,
    operation: options.operation,
    phase: 'preparing',
    oldPath,
    newPath: options.newPath,
    backupPath,
    newBackupPath,
    tempPath,
    oldHash: backupPath ? hashFile(oldPath!) : null,
    newHash: hashText(options.content),
  };
  fs.mkdirSync(path.dirname(options.newPath), { recursive: true });
  writeJournal(journal);

  let published = false;
  let databaseDurable = false;
  try {
    if (backupPath && oldPath) {
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      fs.copyFileSync(oldPath, backupPath, fs.constants.COPYFILE_EXCL);
      const backupFd = fs.openSync(backupPath, 'r+');
      try {
        fs.fsyncSync(backupFd);
      } finally {
        fs.closeSync(backupFd);
      }
    }
    writeDurable(tempPath, options.content);
    writeDurable(newBackupPath, options.content);
    journal.phase = 'prepared';
    writeJournal(journal);

    // Existing targets are permitted only when this is the document's own file.
    if (oldPath && sameFilePath(oldPath, options.newPath)) {
      fs.renameSync(tempPath, options.newPath);
    } else {
      try {
        fs.linkSync(tempPath, options.newPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          const conflict = new Error(
            `目标文档路径已存在，为保护原文件未执行写入：${path.basename(options.newPath)}`,
          );
          Object.assign(conflict, { code: 'DOCUMENT_PATH_CONFLICT' });
          throw conflict;
        }
        throw error;
      }
      fs.unlinkSync(tempPath);
    }
    published = true;

    withTransaction(() => {
      options.commitDb();
      run(
        'INSERT INTO document_file_operations (operation_id, doc_id, operation) VALUES (?, ?, ?)',
        [id, options.docId, options.operation],
      );
    });
    flushDatabase();
    databaseDurable = true;
    journal.phase = 'committed';
    try {
      writeJournal(journal);
      finalizeCommitted(journal);
    } catch (error) {
      // The durable marker/journal lets startup finish cleanup without undoing a committed write.
      logger.warn({ error, operationId: id }, '文档已提交，延后清理恢复材料');
    }
  } catch (error) {
    if (databaseDurable) {
      // A durable marker/journal makes startup finalization safe; never roll back a committed write.
      logger.error({ error, operationId: id }, '文档提交状态不确定，保留恢复材料');
      throw error;
    }
    try {
      if (published) restoreUncommitted(journal);
      withTransaction(() => {
        options.rollbackDb();
        run('DELETE FROM document_file_operations WHERE operation_id = ?', [id]);
      });
      flushDatabase();
      removeJournalArtifacts(journal);
    } catch (rollbackError) {
      logger.error({ error: rollbackError, operationId: id }, '文档写入补偿失败，保留恢复材料');
    }
    throw error;
  }
};

const validateJournal = (journal: OperationJournal): void => {
  if (
    !/^docop_[a-z0-9_-]{1,64}$/i.test(journal.id) ||
    !journal.docId ||
    !journal.projectId ||
    !['create', 'update'].includes(journal.operation) ||
    !['preparing', 'prepared', 'committed'].includes(journal.phase) ||
    !/^[a-f0-9]{64}$/i.test(journal.newHash) ||
    (journal.oldHash !== null && !/^[a-f0-9]{64}$/i.test(journal.oldHash))
  ) {
    throw new Error('文档操作日志字段无效');
  }
  const expectedJournalDir = path.resolve(journalDir());
  const expectedNewBackup = path.join(expectedJournalDir, `${journal.id}.new`);
  const expectedOldBackup = path.join(expectedJournalDir, `${journal.id}.bak`);
  if (
    path.resolve(journal.newBackupPath) !== expectedNewBackup ||
    (journal.backupPath !== null && path.resolve(journal.backupPath) !== expectedOldBackup) ||
    path.resolve(journal.tempPath) !== path.resolve(`${journal.newPath}.${journal.id}.tmp`)
  ) {
    throw new Error('文档操作日志路径无效');
  }
  const project = queryOne<{ docs_dir: string }>('SELECT docs_dir FROM projects WHERE id = ?', [
    journal.projectId,
  ]);
  if (!project) throw new Error('恢复日志对应的项目不存在');
  const expectedDocsDir = path.resolve(
    project.docs_dir?.trim() || path.join(getStoragePaths().docs_dir, journal.projectId),
  );
  const newPath = path.resolve(journal.newPath);
  if (path.dirname(newPath) !== expectedDocsDir || !path.isAbsolute(journal.newPath)) {
    throw new Error('文档操作日志目标不在项目文档目录内');
  }
  if (
    journal.backupPath &&
    journal.oldPath &&
    fs.existsSync(journal.oldPath) &&
    path.dirname(path.resolve(journal.oldPath)) !== expectedDocsDir
  ) {
    throw new Error('文档操作日志源路径不在项目文档目录内');
  }
};

/** Recover interrupted document writes before IPC handlers or the renderer can access documents. */
export const recoverDocumentFileTransactions = (): { recovered: number; unresolved: number } => {
  const directory = journalDir();
  if (!fs.existsSync(directory)) return { recovered: 0, unresolved: 0 };
  let recovered = 0;
  let unresolved = 0;
  for (const file of fs.readdirSync(directory).filter((name) => name.endsWith('.json'))) {
    const filePath = path.join(directory, file);
    let journal: OperationJournal;
    try {
      journal = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as OperationJournal;
      if (!journal.id || journalPath(journal.id) !== filePath) throw new Error('无效操作日志');
      validateJournal(journal);
      if (markerExists(journal.id) || journal.phase === 'committed') {
        finalizeCommitted(journal);
      } else {
        if (journal.phase === 'prepared') restoreUncommitted(journal);
        removeJournalArtifacts(journal);
      }
      recovered += 1;
      logger.info({ operationId: journal.id, phase: journal.phase }, '已恢复中断的文档写入');
    } catch (error) {
      unresolved += 1;
      logger.error({ error, filePath }, '文档写入恢复未完成，已保留恢复材料');
    }
  }
  return { recovered, unresolved };
};
