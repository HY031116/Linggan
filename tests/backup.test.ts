/**
 * 备份服务测试
 *
 * 覆盖：
 *   - createBackup：核心数据（linggan.db + projects/ + config.yaml）被正确复制
 *   - cleanupOldBackups：保留最近 N 份，删除最旧
 *   - listBackups：按时间倒序返回
 *   - exportProject：导出项目目录 + metadata.json
 *   - startScheduledBackup / stopScheduledBackup：启停不报错
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { initDatabase, closeDatabase, query } from '../src/main/db.js';
import { setDataPath } from '../src/config/index.js';
import { createProject, importProject } from '../src/main/services/project.js';
import {
  createBackup,
  cleanupOldBackups,
  listBackups,
  exportProject,
  startScheduledBackup,
  stopScheduledBackup,
} from '../src/main/services/backup.js';

const makeTempDataDir = (): string => {
  const tmpDir = path.join(
    os.tmpdir(),
    `linggan-backup-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  fs.mkdirSync(tmpDir, { recursive: true });
  return tmpDir;
};

let tmpDir: string;

beforeEach(async () => {
  tmpDir = makeTempDataDir();
  setDataPath(tmpDir);
  await initDatabase();
});

afterEach(async () => {
  stopScheduledBackup();
  await closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('importProject', () => {
  it('应登记目录中的 Markdown 文档并保留原文件', async () => {
    const sourceDir = path.join(tmpDir, 'existing-project');
    fs.mkdirSync(path.join(sourceDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, '设计总览.md'), '# 设计总览\n核心玩法', 'utf-8');
    fs.writeFileSync(path.join(sourceDir, 'notes.MD'), 'English words', 'utf-8');
    fs.writeFileSync(path.join(sourceDir, 'assets', 'ignored.md'), 'ignore', 'utf-8');

    const result = await importProject(sourceDir, '导入项目', '已有项目');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.documentCount).toBe(2);
    expect(result.project.docs_dir).toBe(path.resolve(sourceDir));
    expect(fs.existsSync(path.join(sourceDir, '设计总览.md'))).toBe(true);
    expect(fs.existsSync(path.join(sourceDir, 'notes.MD'))).toBe(true);

    const rows = query<{ title: string; file_path: string }>(
      'SELECT title, file_path FROM documents WHERE project_id = ?',
      [result.project.id],
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.title).sort()).toEqual(['notes', '设计总览']);
    expect(rows.every((row) => row.file_path.startsWith(path.resolve(sourceDir)))).toBe(true);
  });

  it('空目录、同名项目和已占用目录应拒绝导入', async () => {
    const emptyDir = path.join(tmpDir, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    expect((await importProject(emptyDir)).code).toBe('NO_DOCUMENTS');

    const sourceDir = path.join(tmpDir, 'duplicate');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'doc.md'), 'content', 'utf-8');
    const first = await importProject(sourceDir, '重复测试');
    expect(first.ok).toBe(true);
    expect((await importProject(sourceDir, '另一个名字')).code).toBe('DOCS_DIR_IN_USE');
    expect((await importProject(path.join(tmpDir, 'other'), '重复测试')).code).toBe(
      'DIR_NOT_READABLE',
    );
  });
});

describe('createBackup', () => {
  it('应创建备份目录并复制核心数据（linggan.db + projects/ + config.yaml）', () => {
    // 准备：创建项目 + 文档目录 + config.yaml
    const _r = createProject('测试项目');
    expect(_r.ok).toBe(true);
    const project = _r.project;
    const docsDir = path.join(tmpDir, 'projects', project.id);
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'doc1.md'), '# 文档1', 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'config.yaml'), 'llm:\n  provider: deepseek', 'utf-8');

    const meta = createBackup('manual');
    expect(meta).not.toBeNull();
    expect(meta?.name).toMatch(/^\d{4}-\d{2}-\d{2}-\d{6}-manual$/);
    expect(meta?.reason).toBe('manual');
    expect(meta?.sizeBytes).toBeGreaterThan(0);

    // 验证备份目录存在
    expect(fs.existsSync(meta!.path)).toBe(true);

    // 验证 linggan.db 被复制
    const dbPath = path.join(meta!.path, 'linggan.db');
    expect(fs.existsSync(dbPath)).toBe(true);
    expect(fs.statSync(dbPath).size).toBeGreaterThan(0);

    // 验证 projects/ 被复制
    const projectsDir = path.join(meta!.path, 'projects');
    expect(fs.existsSync(projectsDir)).toBe(true);
    const backedDocsDir = path.join(projectsDir, project.id);
    expect(fs.existsSync(backedDocsDir)).toBe(true);
    expect(fs.existsSync(path.join(backedDocsDir, 'doc1.md'))).toBe(true);

    // 验证 config.yaml 被复制
    const configPath = path.join(meta!.path, 'config.yaml');
    expect(fs.existsSync(configPath)).toBe(true);

    // 验证 backups/ 目录未被递归备份
    const backedBackupsDir = path.join(meta!.path, 'backups');
    expect(fs.existsSync(backedBackupsDir)).toBe(false);
  });

  it('不带 reason 时应默认 manual', () => {
    const meta = createBackup();
    expect(meta?.reason).toBe('manual');
  });

  it('应自动触发 cleanupOldBackups（保留 7 份）', () => {
    // 创建 10 个备份（直接调 createBackup 会因时间戳相同而覆盖，这里手动创建目录模拟）
    const backupDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    for (let i = 0; i < 10; i++) {
      const dirName = `2026-01-${String(i + 1).padStart(2, '0')}-000000-manual`;
      fs.mkdirSync(path.join(backupDir, dirName), { recursive: true });
      // 模拟真实备份目录结构（含 linggan.db 文件，触发 Windows rmSync 兼容路径）
      fs.writeFileSync(path.join(backupDir, dirName, 'linggan.db'), 'fake');
    }

    // 再调 createBackup（会触发 cleanup，保留 7 份）
    const meta = createBackup('manual');
    expect(meta).not.toBeNull();

    const remaining = listBackups();
    expect(remaining.length).toBeLessThanOrEqual(7);
  });
});

describe('cleanupOldBackups', () => {
  it('应保留最近 N 份，删除最旧', () => {
    const backupDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    for (let i = 1; i <= 10; i++) {
      const dirName = `2026-01-${String(i).padStart(2, '0')}-000000-manual`;
      fs.mkdirSync(path.join(backupDir, dirName), { recursive: true });
    }

    const deleted = cleanupOldBackups(7);
    expect(deleted).toBe(3);

    const remaining = listBackups();
    expect(remaining.length).toBe(7);
    // 最旧的 3 个（日期 01-03）应被删除；用 startsWith 精确匹配避免误判月份 01
    expect(remaining.some((b) => b.name.startsWith('2026-01-01-'))).toBe(false);
    expect(remaining.some((b) => b.name.startsWith('2026-01-03-'))).toBe(false);
    expect(remaining.some((b) => b.name.startsWith('2026-01-04-'))).toBe(true);
    expect(remaining.some((b) => b.name.startsWith('2026-01-10-'))).toBe(true);
  });

  it('备份数 <= keepCount 时不删除', () => {
    const backupDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    for (let i = 1; i <= 5; i++) {
      const dirName = `2026-01-${String(i).padStart(2, '0')}-000000-manual`;
      fs.mkdirSync(path.join(backupDir, dirName), { recursive: true });
    }

    const deleted = cleanupOldBackups(7);
    expect(deleted).toBe(0);
    expect(listBackups().length).toBe(5);
  });

  it('backup 目录不存在时返回 0 不报错', () => {
    expect(cleanupOldBackups(7)).toBe(0);
  });
});

describe('listBackups', () => {
  it('应按时间倒序返回（最新在前）', () => {
    const backupDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const names = [
      '2026-01-01-000000-manual',
      '2026-01-02-000000-startup',
      '2026-01-03-000000-scheduled',
    ];
    for (const name of names) {
      fs.mkdirSync(path.join(backupDir, name), { recursive: true });
    }

    const list = listBackups();
    expect(list.length).toBe(3);
    // 最新（03）在前
    expect(list[0].name).toBe('2026-01-03-000000-scheduled');
    expect(list[1].name).toBe('2026-01-02-000000-startup');
    expect(list[2].name).toBe('2026-01-01-000000-manual');
    // reason 解析
    expect(list[0].reason).toBe('scheduled');
    expect(list[1].reason).toBe('startup');
    expect(list[2].reason).toBe('manual');
  });

  it('无备份时返回空数组', () => {
    expect(listBackups()).toEqual([]);
  });
});

describe('exportProject', () => {
  it('应导出项目目录 + metadata.json', () => {
    const _r = createProject('导出测试项目');
    expect(_r.ok).toBe(true);
    const project = _r.project;

    // 在项目目录下创建文档
    const docsDir = path.join(tmpDir, 'projects', project.id);
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'doc1.md'), '# 文档1', 'utf-8');
    fs.writeFileSync(path.join(docsDir, 'doc2.md'), '# 文档2', 'utf-8');

    const result = exportProject(project.id, project.name);
    expect(result).not.toBeNull();
    expect(result?.fileCount).toBe(2);
    expect(fs.existsSync(result!.exportPath)).toBe(true);

    // 验证导出目录含原 .md 文件
    expect(fs.existsSync(path.join(result!.exportPath, 'doc1.md'))).toBe(true);
    expect(fs.existsSync(path.join(result!.exportPath, 'doc2.md'))).toBe(true);

    // 验证 metadata.json
    const metaPath = path.join(result!.exportPath, 'metadata.json');
    expect(fs.existsSync(metaPath)).toBe(true);
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    expect(meta.projectId).toBe(project.id);
    expect(meta.projectName).toBe(project.name);
    expect(meta.fileCount).toBe(2);
    expect(meta.exportedAt).toBeTruthy();
  });

  it('项目名含特殊字符时应安全转义', () => {
    const _r = createProject('项目<名>/含*特殊?字符');
    expect(_r.ok).toBe(true);
    const project = _r.project;

    const docsDir = path.join(tmpDir, 'projects', project.id);
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'doc.md'), '# doc', 'utf-8');

    const result = exportProject(project.id, project.name);
    expect(result).not.toBeNull();
    // 导出目录名应不含特殊字符
    const exportName = path.basename(result!.exportPath);
    expect(/[<>:"/\\|?*]/.test(exportName)).toBe(false);
  });

  it('项目目录不存在时返回 null', () => {
    const result = exportProject('proj_nonexistent', '不存在项目');
    expect(result).toBeNull();
  });
});

describe('startScheduledBackup / stopScheduledBackup', () => {
  it('启停不报错', () => {
    expect(() => startScheduledBackup(1000)).not.toThrow();
    expect(() => stopScheduledBackup()).not.toThrow();
  });

  it('重复调用 start 应替换上一个定时器', () => {
    startScheduledBackup(1000);
    startScheduledBackup(2000);
    stopScheduledBackup();
    // 不报错即通过
  });
});
