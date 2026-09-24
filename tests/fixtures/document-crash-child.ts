import fs from 'fs';
import { setDataPath } from '../../src/config/index.js';
import { initDatabase, run } from '../../src/main/db.js';
import { publishDocumentFileTransaction } from '../../src/main/document-file-transaction.js';

const requiredEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`missing child test variable ${name}`);
  return value;
};

const main = async (): Promise<void> => {
  const dataRoot = requiredEnv('LINGGAN_CRASH_TEST_DATA_ROOT');
  const markerPath = requiredEnv('LINGGAN_CRASH_TEST_MARKER');
  const oldPath = requiredEnv('LINGGAN_CRASH_TEST_OLD_PATH');
  const newPath = requiredEnv('LINGGAN_CRASH_TEST_NEW_PATH');
  setDataPath(dataRoot);
  await initDatabase();

  const originalLinkSync = fs.linkSync;
  fs.linkSync = ((existingPath: fs.PathLike, newFilePath: fs.PathLike): void => {
    originalLinkSync(existingPath, newFilePath);
    fs.writeFileSync(markerPath, 'published');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }) as typeof fs.linkSync;

  publishDocumentFileTransaction({
    docId: 'doc_crash',
    projectId: 'proj_test',
    operation: 'update',
    oldPath,
    newPath,
    content: '新内容',
    commitDb: () => {
      run('UPDATE documents SET title = ?, file_path = ? WHERE id = ?', [
        '新标题',
        newPath,
        'doc_crash',
      ]);
    },
    rollbackDb: () => {},
  });
};

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});

