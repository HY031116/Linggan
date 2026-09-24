/**
 * 文档路径解析回归测试（resolveDocFilePath）
 *
 * 背景（2026-08-29）：
 * 项目从 D:\My Project\SOLO\Linggan 迁移到 E:\HY\Linggan 后，documents 表存量 file_path
 * 仍指向 D 盘旧绝对路径，readDocumentContent 全部返回 null——所有已有文档预览为空。
 *
 * 修复：读取/删除/改名时实时推导路径（projects/<projectId>/<safeTitle>.md），
 * 存量路径仅作优先回退；推导命中时回写 DB 自愈。
 *
 * 测试隔离：os.tmpdir() 唯一临时目录 + 真实 fs（跨平台测试铁律），
 * db/heavy services mock 为内存实现。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const mocks = vi.hoisted(() => ({
  tempDir: '' as string,
  docRows: new Map<string, Record<string, unknown>>(),
  projectRows: new Map<string, Record<string, unknown>>(),
  runCalls: [] as Array<{ sql: string; params: unknown[] }>,
}));

vi.mock('../src/config/index.js', () => ({
  getDataPath: () => mocks.tempDir,
  getStoragePaths: () => ({
    docs_dir: path.join(mocks.tempDir, 'projects'),
    db_path: path.join(mocks.tempDir, 'linggan.db'),
    index_dir: path.join(mocks.tempDir, 'indexes'),
    logs_dir: path.join(mocks.tempDir, 'logs'),
    models_dir: path.join(mocks.tempDir, 'models'),
  }),
}));

vi.mock('../src/main/db.js', () => ({
  query: vi.fn(() => []),
  queryOne: vi.fn((sql: string, params?: unknown[]) => {
    const id = params?.[0] as string;
    if (/FROM\s+documents/i.test(sql)) return mocks.docRows.get(id);
    if (/FROM\s+projects/i.test(sql)) return mocks.projectRows.get(id);
    return undefined;
  }),
  run: vi.fn((sql: string, params?: unknown[]) => {
    mocks.runCalls.push({ sql, params: params || [] });
    // 模拟自愈回写：UPDATE documents SET file_path = ?
    const heal = sql.match(/UPDATE\s+documents\s+SET\s+file_path/i);
    if (heal && params) {
      const row = mocks.docRows.get(params[1] as string);
      if (row) row.file_path = params[0];
    }
    if (/INSERT\s+INTO\s+documents/i.test(sql) && params) {
      const [id, project_id, title, template_id, file_path, word_count] = params;
      mocks.docRows.set(id as string, {
        id,
        project_id,
        title,
        template_id,
        file_path,
        word_count,
        created_at: '',
        updated_at: '',
      });
    }
    if (/UPDATE\s+documents\s+SET\s+title/i.test(sql) && params) {
      const [title, file_path, word_count, id] = params;
      const row = mocks.docRows.get(id as string);
      if (row) Object.assign(row, { title, file_path, word_count });
    }
    // 模拟删除
    const del = sql.match(/DELETE\s+FROM\s+documents\s+WHERE\s+id/i);
    if (del && params) {
      mocks.docRows.delete(params[0] as string);
    }
  }),
}));

vi.mock('../src/main/document-file-transaction.js', () => ({
  publishDocumentFileTransaction: (options: {
    docId: string;
    operation: string;
    oldPath?: string | null;
    newPath: string;
    content: string;
    commitDb: () => void;
  }) => {
    fs.mkdirSync(path.dirname(options.newPath), { recursive: true });
    const tempPath = `${options.newPath}.test-tmp`;
    fs.writeFileSync(tempPath, options.content, 'utf-8');
    if (options.oldPath && path.resolve(options.oldPath) === path.resolve(options.newPath)) {
      fs.renameSync(tempPath, options.newPath);
    } else {
      try {
        fs.linkSync(tempPath, options.newPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          Object.assign(error as object, { code: 'DOCUMENT_PATH_CONFLICT' });
        }
        throw error;
      }
      fs.unlinkSync(tempPath);
    }
    options.commitDb();
    if (options.oldPath && path.resolve(options.oldPath) !== path.resolve(options.newPath)) {
      fs.unlinkSync(options.oldPath);
    }
  },
}));

vi.mock('../src/services/doc-chunks.js', () => ({
  indexDocument: vi.fn(async () => {}),
  removeDocumentChunks: vi.fn(),
  semanticSearch: vi.fn(async () => []),
}));
vi.mock('../src/services/doc-summary.js', () => ({
  triggerSummaryExtraction: vi.fn(),
  removeSummary: vi.fn(),
}));
vi.mock('../src/services/project-summary.js', () => ({
  invalidateProjectSummary: vi.fn(),
}));
vi.mock('../src/services/key-settings.js', () => ({
  diffKeySettingsOnDocumentUpdate: vi.fn(),
}));

import {
  createDocument,
  deleteDocument,
  DocumentPathConflictError,
  readDocumentContent,
  updateDocument,
} from '../src/main/services/document.js';

const PID = 'proj_test';

const makeDocRow = (id: string, title: string, filePath: string): void => {
  mocks.docRows.set(id, {
    id,
    project_id: PID,
    title,
    template_id: '',
    file_path: filePath,
    created_at: '',
    updated_at: '',
    word_count: 0,
  });
};

const derivedPath = (title: string): string =>
  path.join(mocks.tempDir, 'projects', PID, `${title.replace(/[<>:"/\\|?*]/g, '_')}.md`);

beforeEach(() => {
  mocks.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `linggan-docpath-${process.pid}-`));
  mocks.docRows.clear();
  mocks.projectRows.clear();
  mocks.runCalls = [];
  fs.mkdirSync(path.join(mocks.tempDir, 'projects', PID), { recursive: true });
});

afterEach(() => {
  fs.rmSync(mocks.tempDir, { recursive: true, force: true });
});

describe('文档路径解析 — 目录迁移后存量绝对路径失效', () => {
  it('M1: 存量路径失效时按当前目录推导读取，并回写 DB 自愈', () => {
    makeDocRow('doc_1', '核心玩法设计', 'D:\\old\\projects\\proj_test\\核心玩法设计.md');
    const derived = derivedPath('核心玩法设计');
    fs.writeFileSync(derived, '# 核心玩法\n内容A', 'utf-8');

    expect(readDocumentContent('doc_1')).toBe('# 核心玩法\n内容A');
    // 自愈：DB 中的 file_path 已被改写为当前可用路径
    expect(mocks.docRows.get('doc_1')!.file_path).toBe(derived);
    expect(mocks.runCalls.some((c) => /UPDATE\s+documents\s+SET\s+file_path/i.test(c.sql))).toBe(
      true,
    );
  });

  it('M2: 存量路径仍有效时原样使用，不回写', () => {
    const validPath = path.join(mocks.tempDir, 'projects', PID, '旧路径文档.md');
    fs.writeFileSync(validPath, '内容B', 'utf-8');
    makeDocRow('doc_2', '改名后的标题', validPath);

    expect(readDocumentContent('doc_2')).toBe('内容B');
    expect(mocks.runCalls.some((c) => /UPDATE\s+documents/i.test(c.sql))).toBe(false);
  });

  it('M3: 存量与推导均不存在 → 返回 null', () => {
    makeDocRow('doc_3', '不存在文档', 'D:\\nowhere\\不存在文档.md');
    expect(readDocumentContent('doc_3')).toBeNull();
  });

  it('M4: 标题含非法字符时按同款净化规则推导文件名', () => {
    const title = 'UI/交互:设计文档';
    makeDocRow('doc_4', title, 'D:\\old\\x.md');
    const expected = path.join(mocks.tempDir, 'projects', PID, 'UI_交互_设计文档.md');
    fs.writeFileSync(expected, '内容C', 'utf-8');

    expect(readDocumentContent('doc_4')).toBe('内容C');
    expect(mocks.docRows.get('doc_4')!.file_path).toBe(expected);
  });

  it('M5: deleteDocument 存量失效时删除推导位置的文件', () => {
    makeDocRow('doc_5', '待删除文档', 'D:\\old\\projects\\proj_test\\待删除文档.md');
    const derived = derivedPath('待删除文档');
    fs.writeFileSync(derived, '内容D', 'utf-8');

    expect(deleteDocument('doc_5')).toBe(true);
    expect(fs.existsSync(derived)).toBe(false);
    expect(mocks.docRows.has('doc_5')).toBe(false);
  });
});

describe('文档写入路径碰撞防护', () => {
  beforeEach(() => {
    mocks.projectRows.set(PID, { id: PID, docs_dir: '' });
  });

  it('创建同名文档时拒绝覆盖已有文件', () => {
    const target = derivedPath('核心玩法');
    fs.writeFileSync(target, '用户已有内容', 'utf-8');

    let conflict: unknown;
    try {
      createDocument(PID, '核心玩法', '新内容', '', true, true);
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toMatchObject({
      code: 'DOCUMENT_PATH_CONFLICT',
      message: expect.stringContaining('已存在'),
    });
    expect(fs.readFileSync(target, 'utf-8')).toBe('用户已有内容');
    expect(mocks.docRows.size).toBe(0);
  });

  it('不同标题经非法字符归一化到同一路径时拒绝覆盖', () => {
    const target = derivedPath('a/b');
    fs.writeFileSync(target, '原文件', 'utf-8');

    expect(() => createDocument(PID, 'a:b', '覆盖内容', '', true, true)).toThrowError(
      DocumentPathConflictError,
    );
    expect(fs.readFileSync(target, 'utf-8')).toBe('原文件');
  });

  it('改名到另一篇已登记文档的路径时保留两篇原文件和元数据', () => {
    const source = derivedPath('源文档');
    const destination = derivedPath('目标文档');
    fs.writeFileSync(source, '源内容', 'utf-8');
    fs.writeFileSync(destination, '目标内容', 'utf-8');
    makeDocRow('doc_source', '源文档', source);
    makeDocRow('doc_target', '目标文档', destination);

    expect(() =>
      updateDocument('doc_source', '目标文档', '新内容', true, 'test', true),
    ).toThrowError(DocumentPathConflictError);

    expect(fs.readFileSync(source, 'utf-8')).toBe('源内容');
    expect(fs.readFileSync(destination, 'utf-8')).toBe('目标内容');
    expect(mocks.docRows.get('doc_source')!.title).toBe('源文档');
    expect(mocks.docRows.get('doc_source')!.file_path).toBe(source);
  });

  it('改名到未登记但已存在的 Markdown 文件时拒绝覆盖', () => {
    const source = derivedPath('源文档');
    const destination = derivedPath('外部文件');
    fs.writeFileSync(source, '源内容', 'utf-8');
    fs.writeFileSync(destination, '不在数据库中的内容', 'utf-8');
    makeDocRow('doc_source', '源文档', source);

    expect(() =>
      updateDocument('doc_source', '外部文件', '新内容', true, 'test', true),
    ).toThrowError(DocumentPathConflictError);

    expect(fs.readFileSync(source, 'utf-8')).toBe('源内容');
    expect(fs.readFileSync(destination, 'utf-8')).toBe('不在数据库中的内容');
  });

  it('允许编辑当前文档自己的文件', () => {
    const target = derivedPath('核心玩法');
    fs.writeFileSync(target, '旧内容', 'utf-8');
    makeDocRow('doc_self', '核心玩法', target);

    expect(updateDocument('doc_self', '核心玩法', '新内容', true, 'test', true)).toBe('no_change');
    expect(fs.readFileSync(target, 'utf-8')).toBe('新内容');
  });

  it.skipIf(process.platform !== 'win32')('Windows 下按不区分大小写的路径拒绝创建碰撞', () => {
    const upper = path.join(mocks.tempDir, 'projects', PID, 'CaseName.md');
    fs.writeFileSync(upper, '原文件', 'utf-8');

    expect(() => createDocument(PID, 'casename', '新内容', '', true, true)).toThrowError(
      DocumentPathConflictError,
    );
    expect(fs.readFileSync(upper, 'utf-8')).toBe('原文件');
  });
});
