import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'node:child_process';
import { createHash } from 'crypto';
import { pathToFileURL } from 'node:url';

const state = vi.hoisted(() => ({ root: '' }));
vi.mock('../src/config/index.js', () => ({
  getDataPath: () => state.root,
  getStoragePaths: () => ({
    docs_dir: path.join(state.root, 'projects'),
    db_path: path.join(state.root, 'linggan.db'),
    index_dir: path.join(state.root, 'indexes'),
    logs_dir: path.join(state.root, 'logs'),
    models_dir: path.join(state.root, 'models'),
  }),
}));
vi.mock('../src/services/doc-chunks.js', () => ({
  scheduleDocumentIndexing: vi.fn(),
  removeDocumentChunks: vi.fn(),
}));
vi.mock('../src/services/doc-summary.js', () => ({
  triggerSummaryExtraction: vi.fn(),
  removeSummary: vi.fn(),
}));
vi.mock('../src/services/project-summary.js', () => ({ invalidateProjectSummary: vi.fn() }));
vi.mock('../src/services/key-settings.js', () => ({ diffKeySettingsOnDocumentUpdate: vi.fn() }));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { closeDatabase, flushDatabase, initDatabase, query, run } from '../src/main/db.js';
import { recoverDocumentFileTransactions } from '../src/main/document-file-transaction.js';
import {
  createDocument,
  getDocumentById,
  getDocumentVersions,
  readDocumentContent,
  rollbackToVersion,
  updateDocument,
} from '../src/main/services/document.js';

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const journalPath = (id: string): string =>
  path.join(state.root, 'document-operations', `${id}.json`);
const externalDirs: string[] = [];

beforeEach(async () => {
  externalDirs.length = 0;
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), `linggan-doc-persist-${process.pid}-`));
  await initDatabase();
  run('INSERT INTO projects (id, name) VALUES (?, ?)', ['proj_test', '事务测试项目']);
  fs.mkdirSync(path.join(state.root, 'projects', 'proj_test'), { recursive: true });
});

afterEach(async () => {
  await closeDatabase();
  fs.rmSync(state.root, { recursive: true, force: true });
  for (const directory of externalDirs) fs.rmSync(directory, { recursive: true, force: true });
});

describe('document operation recovery across database reload', () => {
  it('keeps normal create, rename, version snapshot, and rollback behavior', () => {
    const created = createDocument('proj_test', '旧标题', '旧内容', '', true);
    expect(created).not.toBeNull();
    const oldPath = created!.file_path;

    const versionId = updateDocument(created!.id, '新标题', '新内容', true, 'manual_edit');
    expect(versionId).not.toBe('no_change');
    expect(fs.existsSync(oldPath)).toBe(false);
    expect(readDocumentContent(created!.id)).toBe('新内容');
    expect(getDocumentVersions(created!.id).some((version) => version.id === versionId)).toBe(true);

    expect(rollbackToVersion(getDocumentVersions(created!.id).at(-1)!.id)).toBe(true);
    expect(readDocumentContent(created!.id)).toBe('旧内容');
    expect(getDocumentById(created!.id)?.title).toBe('新标题');
  });

  it('rolls back a published rename when the durable DB marker is absent', async () => {
    const oldPath = path.join(state.root, 'projects', 'proj_test', 'old.md');
    const newPath = path.join(state.root, 'projects', 'proj_test', 'new.md');
    const backupPath = path.join(state.root, 'document-operations', 'docop_rollback.bak');
    const newBackupPath = path.join(state.root, 'document-operations', 'docop_rollback.new');
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.writeFileSync(oldPath, '旧内容');
    fs.writeFileSync(backupPath, '旧内容');
    fs.writeFileSync(newBackupPath, '新内容');
    fs.writeFileSync(newPath, '新内容');
    run(
      'INSERT INTO documents (id, project_id, title, file_path, word_count) VALUES (?, ?, ?, ?, ?)',
      ['doc_test', 'proj_test', '旧标题', oldPath, 3],
    );
    fs.writeFileSync(
      journalPath('docop_rollback'),
      JSON.stringify({
        id: 'docop_rollback',
        docId: 'doc_test',
        projectId: 'proj_test',
        operation: 'update',
        phase: 'prepared',
        oldPath,
        newPath,
        backupPath,
        newBackupPath,
        tempPath: `${newPath}.docop_rollback.tmp`,
        oldHash: hash('旧内容'),
        newHash: hash('新内容'),
      }),
    );
    flushDatabase();
    await closeDatabase();

    await initDatabase();
    expect(recoverDocumentFileTransactions()).toEqual({ recovered: 1, unresolved: 0 });
    expect(fs.readFileSync(oldPath, 'utf-8')).toBe('旧内容');
    expect(fs.existsSync(newPath)).toBe(false);
    expect(
      query<{ title: string; file_path: string }>(
        'SELECT title, file_path FROM documents WHERE id = ?',
        ['doc_test'],
      )[0],
    ).toEqual({ title: '旧标题', file_path: oldPath });
  });

  it('finishes a durable rename and keeps its version after database reload', async () => {
    const oldPath = path.join(state.root, 'projects', 'proj_test', 'old.md');
    const newPath = path.join(state.root, 'projects', 'proj_test', 'new.md');
    const backupPath = path.join(state.root, 'document-operations', 'docop_commit.bak');
    const newBackupPath = path.join(state.root, 'document-operations', 'docop_commit.new');
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.writeFileSync(oldPath, '旧内容');
    fs.writeFileSync(backupPath, '旧内容');
    fs.writeFileSync(newBackupPath, '新内容');
    fs.writeFileSync(newPath, '新内容');
    run(
      'INSERT INTO documents (id, project_id, title, file_path, word_count) VALUES (?, ?, ?, ?, ?)',
      ['doc_test', 'proj_test', '新标题', newPath, 3],
    );
    run(
      'INSERT INTO doc_versions (id, doc_id, content, word_count, reason) VALUES (?, ?, ?, ?, ?)',
      ['ver_test', 'doc_test', '旧内容', 3, 'manual_edit'],
    );
    run('INSERT INTO document_file_operations (operation_id, doc_id, operation) VALUES (?, ?, ?)', [
      'docop_commit',
      'doc_test',
      'update',
    ]);
    fs.writeFileSync(
      journalPath('docop_commit'),
      JSON.stringify({
        id: 'docop_commit',
        docId: 'doc_test',
        projectId: 'proj_test',
        operation: 'update',
        phase: 'prepared',
        oldPath,
        newPath,
        backupPath,
        newBackupPath,
        tempPath: `${newPath}.docop_commit.tmp`,
        oldHash: hash('旧内容'),
        newHash: hash('新内容'),
      }),
    );
    flushDatabase();
    await closeDatabase();

    await initDatabase();
    expect(recoverDocumentFileTransactions()).toEqual({ recovered: 1, unresolved: 0 });
    expect(fs.existsSync(oldPath)).toBe(false);
    expect(fs.readFileSync(newPath, 'utf-8')).toBe('新内容');
    expect(
      query<{ content: string }>('SELECT content FROM doc_versions WHERE id = ?', ['ver_test']),
    ).toEqual([{ content: '旧内容' }]);
    expect(
      query('SELECT operation_id FROM document_file_operations WHERE operation_id = ?', [
        'docop_commit',
      ]),
    ).toEqual([]);
  });

  it('recovers an interrupted rename in a user-selected external document directory', async () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), `linggan-doc-custom-${process.pid}-`));
    externalDirs.push(customDir);
    run('UPDATE projects SET docs_dir = ? WHERE id = ?', [customDir, 'proj_test']);

    const oldPath = path.join(customDir, 'old.md');
    const newPath = path.join(customDir, 'new.md');
    const backupPath = path.join(state.root, 'document-operations', 'docop_custom.bak');
    const newBackupPath = path.join(state.root, 'document-operations', 'docop_custom.new');
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.writeFileSync(oldPath, '旧内容');
    fs.writeFileSync(backupPath, '旧内容');
    fs.writeFileSync(newBackupPath, '新内容');
    fs.writeFileSync(newPath, '新内容');
    run(
      'INSERT INTO documents (id, project_id, title, file_path, word_count) VALUES (?, ?, ?, ?, ?)',
      ['doc_custom', 'proj_test', '旧标题', oldPath, 3],
    );
    fs.writeFileSync(
      journalPath('docop_custom'),
      JSON.stringify({
        id: 'docop_custom',
        docId: 'doc_custom',
        projectId: 'proj_test',
        operation: 'update',
        phase: 'prepared',
        oldPath,
        newPath,
        backupPath,
        newBackupPath,
        tempPath: `${newPath}.docop_custom.tmp`,
        oldHash: hash('旧内容'),
        newHash: hash('新内容'),
      }),
    );
    flushDatabase();
    await closeDatabase();

    await initDatabase();
    expect(recoverDocumentFileTransactions()).toEqual({ recovered: 1, unresolved: 0 });
    expect(fs.readFileSync(oldPath, 'utf-8')).toBe('旧内容');
    expect(fs.existsSync(newPath)).toBe(false);
    expect(
      query<{ title: string; file_path: string }>(
        'SELECT title, file_path FROM documents WHERE id = ?',
        ['doc_custom'],
      )[0],
    ).toEqual({ title: '旧标题', file_path: oldPath });
  });

  it('recovers an actually terminated process after publishing a renamed file', async () => {
    const oldPath = path.join(state.root, 'projects', 'proj_test', 'old.md');
    const newPath = path.join(state.root, 'projects', 'proj_test', 'new.md');
    const markerPath = path.join(state.root, 'child-published');
    fs.writeFileSync(oldPath, '旧内容');
    run(
      'INSERT INTO documents (id, project_id, title, file_path, word_count) VALUES (?, ?, ?, ?, ?)',
      ['doc_crash', 'proj_test', '旧标题', oldPath, 3],
    );
    flushDatabase();
    await closeDatabase();

    const child = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(path.join(process.cwd(), 'tests/fixtures/node-userinfo-test-shim.mjs')).href,
        '--import',
        'tsx',
        path.join(process.cwd(), 'tests/fixtures/document-crash-child.ts'),
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          LLM_API_KEY: '',
          LLM_BASE_URL: '',
          LLM_MODEL: '',
          TAVILY_API_KEY: '',
          LINGGAN_CRASH_TEST_DATA_ROOT: state.root,
          LINGGAN_CRASH_TEST_MARKER: markerPath,
          LINGGAN_CRASH_TEST_OLD_PATH: oldPath,
          LINGGAN_CRASH_TEST_NEW_PATH: newPath,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let childOutput = '';
    child.stdout.setEncoding('utf-8').on('data', (chunk: string) => (childOutput += chunk));
    child.stderr.setEncoding('utf-8').on('data', (chunk: string) => (childOutput += chunk));
    const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );
    let databaseReopened = false;

    try {
      const deadline = Date.now() + 15_000;
      while (!fs.existsSync(markerPath) && Date.now() < deadline && child.exitCode === null) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(fs.existsSync(markerPath), childOutput).toBe(true);
      expect(child.kill()).toBe(true);
      await childExit;

      await initDatabase();
      databaseReopened = true;
      expect(recoverDocumentFileTransactions()).toEqual({ recovered: 1, unresolved: 0 });
      expect(fs.readFileSync(oldPath, 'utf-8')).toBe('旧内容');
      expect(fs.existsSync(newPath)).toBe(false);
      expect(
        query<{ title: string; file_path: string }>(
          'SELECT title, file_path FROM documents WHERE id = ?',
          ['doc_crash'],
        )[0],
      ).toEqual({ title: '旧标题', file_path: oldPath });
    } finally {
      if (child.exitCode === null) {
        child.kill();
        await childExit;
      }
      if (!databaseReopened) {
        await initDatabase();
      }
    }
  }, 20_000);
});
