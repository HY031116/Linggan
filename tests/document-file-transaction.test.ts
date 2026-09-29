import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';

const state = vi.hoisted(() => ({
  root: '',
  markers: new Set<string>(),
  failNextFlush: false,
}));

vi.mock('../src/config/index.js', () => ({
  getDataPath: () => state.root,
  getStoragePaths: () => ({ docs_dir: path.join(state.root, 'projects') }),
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/main/db.js', () => ({
  flushDatabase: vi.fn(() => {
    if (state.failNextFlush) {
      state.failNextFlush = false;
      throw new Error('injected database flush failure');
    }
  }),
  queryOne: vi.fn((sql: string, params: string[]) => {
    if (/FROM projects/i.test(sql)) return { docs_dir: '' };
    return state.markers.has(params[0]) ? { operation_id: params[0] } : null;
  }),
  run: vi.fn((sql: string, params: string[]) => {
    if (/INSERT INTO document_file_operations/i.test(sql)) state.markers.add(params[0]);
    if (/DELETE FROM document_file_operations/i.test(sql)) state.markers.delete(params[0]);
  }),
  withTransaction: vi.fn((operation: () => unknown) => operation()),
}));

import {
  publishDocumentFileTransaction,
  recoverDocumentFileTransactions,
} from '../src/main/document-file-transaction.js';

const makeJournal = (values: Record<string, unknown>) => ({
  id: 'docop_test',
  docId: 'doc_test',
  projectId: 'proj_test',
  operation: 'update',
  phase: 'prepared',
  oldPath: null,
  newPath: '',
  backupPath: null,
  newBackupPath: '',
  tempPath: '',
  oldHash: null,
  newHash: '',
  ...values,
});

beforeEach(() => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), `linggan-doc-tx-${process.pid}-`));
  state.markers.clear();
  state.failNextFlush = false;
  fs.mkdirSync(path.join(state.root, 'projects', 'proj_test'), { recursive: true });
});

afterEach(() => fs.rmSync(state.root, { recursive: true, force: true }));

describe('document file transaction and recovery', () => {
  it('publishes a same-path update and removes recovery material after durable commit', () => {
    const target = path.join(state.root, 'projects', 'proj_test', 'doc.md');
    fs.writeFileSync(target, 'before');
    publishDocumentFileTransaction({
      docId: 'doc_test',
      projectId: 'proj_test',
      operation: 'update',
      oldPath: target,
      newPath: target,
      content: 'after',
      commitDb: () => {},
      rollbackDb: () => {},
    });
    expect(fs.readFileSync(target, 'utf-8')).toBe('after');
    expect(fs.readdirSync(path.join(state.root, 'document-operations'))).toEqual([]);
  });

  it('restores the original file and metadata callback when DB flush fails', () => {
    const target = path.join(state.root, 'projects', 'proj_test', 'doc.md');
    fs.writeFileSync(target, 'before');
    let rolledBack = false;
    state.failNextFlush = true;
    expect(() =>
      publishDocumentFileTransaction({
        docId: 'doc_test',
        operation: 'update',
        oldPath: target,
        newPath: target,
        content: 'after',
        commitDb: () => {},
        rollbackDb: () => {
          rolledBack = true;
        },
      }),
    ).toThrow('injected database flush failure');
    expect(rolledBack).toBe(true);
    expect(fs.readFileSync(target, 'utf-8')).toBe('before');
    expect(fs.readdirSync(path.join(state.root, 'document-operations'))).toEqual([]);
  });

  it('leaves the original untouched when publishing the new file fails', () => {
    const target = path.join(state.root, 'projects', 'proj_test', 'doc.md');
    fs.writeFileSync(target, 'before');
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
      const error = new Error('injected disk publication failure');
      Object.assign(error, { code: 'ENOSPC' });
      throw error;
    });
    expect(() =>
      publishDocumentFileTransaction({
        docId: 'doc_test',
        projectId: 'proj_test',
        operation: 'update',
        oldPath: target,
        newPath: path.join(state.root, 'projects', 'proj_test', 'renamed.md'),
        content: 'after',
        commitDb: () => {},
        rollbackDb: () => {},
      }),
    ).toThrow('injected disk publication failure');
    linkSpy.mockRestore();
    expect(fs.readFileSync(target, 'utf-8')).toBe('before');
    expect(fs.existsSync(path.join(state.root, 'projects', 'proj_test', 'renamed.md'))).toBe(false);
    expect(fs.readdirSync(path.join(state.root, 'document-operations'))).toEqual([]);
  });

  it('restores the old file when the database callback fails', () => {
    const target = path.join(state.root, 'projects', 'proj_test', 'doc.md');
    fs.writeFileSync(target, 'before');
    let rolledBack = false;
    expect(() =>
      publishDocumentFileTransaction({
        docId: 'doc_test',
        operation: 'update',
        oldPath: target,
        newPath: target,
        content: 'after',
        commitDb: () => {
          throw new Error('injected snapshot failure');
        },
        rollbackDb: () => {
          rolledBack = true;
        },
      }),
    ).toThrow('injected snapshot failure');
    expect(rolledBack).toBe(true);
    expect(fs.readFileSync(target, 'utf-8')).toBe('before');
    expect(fs.readdirSync(path.join(state.root, 'document-operations'))).toEqual([]);
  });

  it('finalizes a durable rename marker after restart without losing the new file', () => {
    const oldPath = path.join(state.root, 'projects', 'proj_test', 'old.md');
    const newPath = path.join(state.root, 'projects', 'proj_test', 'new.md');
    const backupPath = path.join(state.root, 'document-operations', 'docop_test.bak');
    const newBackupPath = path.join(state.root, 'document-operations', 'docop_test.new');
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.writeFileSync(oldPath, 'before');
    fs.writeFileSync(backupPath, 'before');
    fs.writeFileSync(newPath, 'after');
    fs.writeFileSync(newBackupPath, 'after');
    const oldHash = createHash('sha256').update('before').digest('hex');
    const newHash = createHash('sha256').update('after').digest('hex');
    fs.writeFileSync(
      path.join(state.root, 'document-operations', 'docop_test.json'),
      JSON.stringify(
        makeJournal({
          oldPath,
          newPath,
          backupPath,
          newBackupPath,
          tempPath: `${newPath}.docop_test.tmp`,
          oldHash,
          newHash,
        }),
      ),
    );
    state.markers.add('docop_test');

    expect(recoverDocumentFileTransactions()).toEqual({ recovered: 1, unresolved: 0 });
    expect(fs.existsSync(oldPath)).toBe(false);
    expect(fs.readFileSync(newPath, 'utf-8')).toBe('after');
    expect(state.markers.has('docop_test')).toBe(false);
  });

  it('preserves an externally modified committed target and its old source for manual recovery', () => {
    const oldPath = path.join(state.root, 'projects', 'proj_test', 'old.md');
    const newPath = path.join(state.root, 'projects', 'proj_test', 'new.md');
    const backupPath = path.join(state.root, 'document-operations', 'docop_test.bak');
    const newBackupPath = path.join(state.root, 'document-operations', 'docop_test.new');
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.writeFileSync(oldPath, 'before');
    fs.writeFileSync(backupPath, 'before');
    fs.writeFileSync(newPath, 'external edit');
    fs.writeFileSync(newBackupPath, 'after');
    const oldHash = createHash('sha256').update('before').digest('hex');
    const newHash = createHash('sha256').update('after').digest('hex');
    fs.writeFileSync(
      path.join(state.root, 'document-operations', 'docop_test.json'),
      JSON.stringify(
        makeJournal({ oldPath, newPath, backupPath, newBackupPath, oldHash, newHash }),
      ),
    );
    state.markers.add('docop_test');

    expect(recoverDocumentFileTransactions()).toEqual({ recovered: 0, unresolved: 1 });
    expect(fs.readFileSync(oldPath, 'utf-8')).toBe('before');
    expect(fs.readFileSync(newPath, 'utf-8')).toBe('external edit');
    expect(fs.existsSync(path.join(state.root, 'document-operations', 'docop_test.json'))).toBe(
      true,
    );
  });

  it('rolls back a published rename after recovery when DB commit marker is absent', () => {
    const oldPath = path.join(state.root, 'projects', 'proj_test', 'old.md');
    const newPath = path.join(state.root, 'projects', 'proj_test', 'new.md');
    const backupPath = path.join(state.root, 'document-operations', 'docop_test.bak');
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.writeFileSync(oldPath, 'before');
    fs.writeFileSync(backupPath, 'before');
    fs.writeFileSync(newPath, 'after');
    const newHash = createHash('sha256').update('after').digest('hex');
    const newBackupPath = path.join(state.root, 'document-operations', 'docop_test.new');
    fs.writeFileSync(newBackupPath, 'after');
    fs.writeFileSync(
      path.join(state.root, 'document-operations', 'docop_test.json'),
      JSON.stringify(
        makeJournal({
          oldPath,
          newPath,
          backupPath,
          newBackupPath,
          tempPath: `${newPath}.docop_test.tmp`,
          newHash,
        }),
      ),
    );
    expect(recoverDocumentFileTransactions()).toEqual({ recovered: 1, unresolved: 0 });
    expect(fs.existsSync(newPath)).toBe(false);
    expect(fs.readFileSync(oldPath, 'utf-8')).toBe('before');
  });
});
