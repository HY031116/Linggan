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
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../src/services/doc-summary.js', () => ({
  triggerSummaryExtraction: vi.fn(),
  removeSummary: vi.fn(),
  extractSummary: vi.fn(async () => null),
}));
vi.mock('../src/services/doc-chunks.js', () => ({
  indexDocument: vi.fn(async () => {}),
  scheduleDocumentIndexing: vi.fn(),
  removeDocumentChunks: vi.fn(),
  semanticSearch: vi.fn(async () => []),
}));
import path from 'path';
import fs from 'fs';
import os from 'os';
import { initDatabase, closeDatabase, exportDatabaseSnapshot, query, run } from '../src/main/db.js';
import { setDataPath } from '../src/config/index.js';
import { createProject, importProject } from '../src/main/services/project.js';
import { resolveProjectFilePath } from '../src/main/services/project-file.js';
import {
  createBackup,
  createBackupAsync,
  cleanupOldBackups,
  listBackups,
  listBackupsAsync,
  exportProject,
  exportProjectToDirectory,
  exportProjectToDirectoryAsync,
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
let externalDirs: string[];

const makeExternalExportDir = (label: string): string => {
  const target = path.join(
    os.tmpdir(),
    `linggan-external-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  externalDirs.push(target);
  return target;
};

beforeEach(async () => {
  tmpDir = makeTempDataDir();
  externalDirs = [];
  setDataPath(tmpDir);
  await initDatabase();
});

afterEach(async () => {
  stopScheduledBackup();
  await closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  for (const directory of externalDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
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
    expect(result.projectFileCount).toBe(0);
  });

  it('应允许导入只有受支持结构化文件而没有 Markdown 的项目', async () => {
    const sourceDir = path.join(tmpDir, 'structured-only-project');
    fs.mkdirSync(path.join(sourceDir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'settings.json'), '{"difficulty":"hard"}', 'utf-8');
    fs.writeFileSync(path.join(sourceDir, 'data', 'balance.xlsx'), Buffer.from('xlsx-fixture'));
    fs.writeFileSync(path.join(sourceDir, 'plan.docx'), Buffer.from('docx-fixture'));
    fs.writeFileSync(path.join(sourceDir, 'ignored.txt'), 'not supported', 'utf-8');

    const result = await importProject(sourceDir, '结构化项目');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.documentCount).toBe(0);
    expect(result.projectFileCount).toBe(3);
    expect(result.project.docs_dir).toBe(path.resolve(sourceDir));
    expect(
      query<{ id: string }>('SELECT id FROM documents WHERE project_id = ?', [result.project.id]),
    ).toEqual([]);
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
    expect((await importProject(sourceDir, '另一个名字')).code).toBe('PROJECT_ROOT_OVERLAP');
    expect((await importProject(path.join(tmpDir, 'other'), '重复测试')).code).toBe(
      'DIR_NOT_READABLE',
    );
  });

  it('拒绝项目根目录互为父子目录或占用应用内部目录', () => {
    const firstParent = path.join(tmpDir, 'project-roots', 'parent-first');
    const firstChild = path.join(firstParent, 'child');
    const parentProject = createProject('父目录项目', '', firstParent);
    expect(parentProject.ok).toBe(true);
    expect(createProject('被父目录覆盖的项目', '', firstChild)).toMatchObject({
      ok: false,
      code: 'PROJECT_ROOT_OVERLAP',
    });

    const secondChild = path.join(tmpDir, 'project-roots', 'child-first', 'nested');
    const secondParent = path.dirname(secondChild);
    const childProject = createProject('子目录项目', '', secondChild);
    expect(childProject.ok).toBe(true);
    expect(createProject('会覆盖子目录的项目', '', secondParent)).toMatchObject({
      ok: false,
      code: 'PROJECT_ROOT_OVERLAP',
    });

    expect(createProject('内部项目目录', '', path.join(tmpDir, 'projects'))).toMatchObject({
      ok: false,
      code: 'PROJECT_ROOT_RESERVED',
    });
    expect(createProject('应用数据根', '', tmpDir)).toMatchObject({
      ok: false,
      code: 'PROJECT_ROOT_RESERVED',
    });
  });

  it('创建或导入项目时拒绝文件系统根、用户主目录等过宽目录', async () => {
    const overlyBroadRoots = new Set([
      path.parse(tmpDir).root,
      os.homedir(),
      os.tmpdir(),
      path.join(os.homedir(), 'Desktop'),
      path.join(os.homedir(), 'Documents'),
      path.join(os.homedir(), 'Downloads'),
    ]);

    for (const [index, root] of [...overlyBroadRoots].entries()) {
      expect(createProject(`过宽目录-${index}`, '', root)).toMatchObject({
        ok: false,
        code: 'PROJECT_ROOT_TOO_BROAD',
      });
    }

    for (const [index, root] of [...overlyBroadRoots].entries()) {
      if (!fs.existsSync(root)) continue;
      await expect(importProject(root, `过宽导入-${index}`)).resolves.toMatchObject({
        ok: false,
        code: 'PROJECT_ROOT_TOO_BROAD',
      });
    }
  });

  it('存量重叠配置在每次项目文件访问时仍会被阻断', () => {
    const parent = path.join(tmpDir, 'project-roots', 'legacy-parent');
    const child = path.join(parent, 'child');
    const project = createProject('历史父目录项目', '', parent);
    expect(project.ok).toBe(true);
    if (!project.ok) return;
    fs.mkdirSync(child, { recursive: true });
    run('INSERT INTO projects (id, name, description, docs_dir) VALUES (?, ?, ?, ?)', [
      'proj_legacy_child',
      '历史子目录项目',
      '',
      child,
    ]);

    expect(() => resolveProjectFilePath(project.project.id, 'child/data.json')).toThrowError(
      expect.objectContaining({ code: 'PROJECT_ROOT_OVERLAP' }),
    );
  });

  it('导入超大 Markdown 时在写入数据库前拒绝，避免一次性占满主进程内存', async () => {
    const sourceDir = path.join(tmpDir, 'oversized-markdown-import');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'huge.md'), Buffer.alloc(5 * 1024 * 1024 + 1, 0x61));

    const result = await importProject(sourceDir, '超大文档项目');
    expect(result).toMatchObject({ ok: false, code: 'DOCUMENT_READ_FAILED' });
    expect(
      query<{ id: string }>('SELECT id FROM projects WHERE name = ?', ['超大文档项目']),
    ).toEqual([]);
  });
});

describe('createBackup', () => {
  // 冷 Worker 启动与三段文件操作在共享 CI 主机上可能超过默认 5s；仍保留 20s 硬超时。
  it('异步入口应通过 Worker 完成备份和完整项目导出', async () => {
    const created = createProject('后台文件任务');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const projectRoot = path.join(tmpDir, 'projects', created.project.id);
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.writeFileSync(path.join(projectRoot, 'settings.json'), '{"speed":12}', 'utf-8');

    const backup = await createBackupAsync('manual');
    expect(backup).not.toBeNull();
    expect(
      fs.readFileSync(
        path.join(backup!.path, 'projects', created.project.id, 'settings.json'),
        'utf-8',
      ),
    ).toBe('{"speed":12}');
    await expect(listBackupsAsync()).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: backup!.name })]),
    );

    const exportBase = makeExternalExportDir('worker');
    const exported = await exportProjectToDirectoryAsync(
      created.project.id,
      created.project.name,
      exportBase,
    );
    expect(fs.readFileSync(path.join(exported.exportPath, 'settings.json'), 'utf-8')).toBe(
      '{"speed":12}',
    );
  }, 20_000);

  it('异步备份应使用调用时冻结的数据库字节，而不是稍后读取活动数据库文件', async () => {
    const expected = Buffer.from(exportDatabaseSnapshot());
    const pending = createBackupAsync('manual');
    fs.writeFileSync(path.join(tmpDir, 'linggan.db'), 'later-corrupt-file', 'utf-8');

    const backup = await pending;
    expect(backup).not.toBeNull();
    expect(fs.readFileSync(path.join(backup!.path, 'linggan.db'))).toEqual(expected);
  });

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
    expect(meta?.name).toMatch(/^\d{4}-\d{2}-\d{2}-\d{6}-manual-[0-9a-f]{8}$/i);
    expect(meta?.reason).toBe('manual');
    expect(meta?.partial).toBe(false);
    expect(meta?.unavailableProjectCount).toBe(0);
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

  it('同一秒连续备份应创建唯一目录且不覆盖已有备份', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-04T12:34:56.000Z'));
    try {
      const first = createBackup('scheduled');
      expect(first).not.toBeNull();
      fs.writeFileSync(path.join(first!.path, 'preserve.txt'), 'first', 'utf-8');

      const second = createBackup('scheduled');
      expect(second).not.toBeNull();
      expect(second!.path).not.toBe(first!.path);
      expect(second!.name).toMatch(/^\d{4}-\d{2}-\d{2}-\d{6}-scheduled-[0-9a-f]{8}$/i);
      expect(second!.name).not.toBe(first!.name);
      expect(fs.readFileSync(path.join(first!.path, 'preserve.txt'), 'utf-8')).toBe('first');
      expect(fs.existsSync(second!.path)).toBe(true);

      const listed = listBackups();
      expect(listed).toHaveLength(2);
      expect(listed.every((backup) => backup.reason === 'scheduled')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('应将自定义 docs_dir 的 JSON、Excel 和 DOCX 纳入统一项目备份', () => {
    const customDir = path.join(tmpDir, 'external-project-root');
    fs.mkdirSync(path.join(customDir, 'tables'), { recursive: true });
    const created = createProject('外部目录项目', '', customDir);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const json = Buffer.from('{"hp":100}', 'utf-8');
    const xlsx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    const docx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 4, 5, 6]);
    fs.writeFileSync(path.join(customDir, 'settings.json'), json);
    fs.writeFileSync(path.join(customDir, 'tables', 'balance.xlsx'), xlsx);
    fs.writeFileSync(path.join(customDir, 'design.docx'), docx);
    fs.writeFileSync(path.join(customDir, '.settings.json.linggan-lock'), 'lock', 'utf-8');
    fs.writeFileSync(
      path.join(customDir, '.settings.json.123e4567-e89b-42d3-a456-426614174000.tmp'),
      'partial',
      'utf-8',
    );

    const meta = createBackup('manual');
    expect(meta).not.toBeNull();
    const backedProject = path.join(meta!.path, 'projects', created.project.id);
    expect(fs.readFileSync(path.join(backedProject, 'settings.json'))).toEqual(json);
    expect(fs.readFileSync(path.join(backedProject, 'tables', 'balance.xlsx'))).toEqual(xlsx);
    expect(fs.readFileSync(path.join(backedProject, 'design.docx'))).toEqual(docx);
    expect(fs.existsSync(path.join(backedProject, '.settings.json.linggan-lock'))).toBe(false);
    expect(
      fs.existsSync(
        path.join(backedProject, '.settings.json.123e4567-e89b-42d3-a456-426614174000.tmp'),
      ),
    ).toBe(false);

    const roots = JSON.parse(fs.readFileSync(path.join(meta!.path, 'project-roots.json'), 'utf-8'));
    expect(roots.projects).toEqual([
      expect.objectContaining({
        projectId: created.project.id,
        originalPath: path.resolve(customDir),
        backupRelativePath: `projects/${created.project.id}`,
      }),
    ]);
  });

  it('一个自定义目录失联时仍应备份核心数据和其他可用项目', () => {
    const defaultProject = createProject('默认目录项目');
    expect(defaultProject.ok).toBe(true);
    if (!defaultProject.ok) return;
    const defaultRoot = path.join(tmpDir, 'projects', defaultProject.project.id);
    fs.mkdirSync(defaultRoot, { recursive: true });
    fs.writeFileSync(path.join(defaultRoot, 'default.json'), '{"ok":true}', 'utf-8');

    const availableDir = path.join(tmpDir, 'available-external-root');
    const availableProject = createProject('可用外部项目', '', availableDir);
    expect(availableProject.ok).toBe(true);
    if (!availableProject.ok) return;
    fs.writeFileSync(path.join(availableDir, 'available.docx'), 'available', 'utf-8');

    const missingDir = path.join(tmpDir, 'missing-external-root');
    const missingProject = createProject('失联目录项目', '', missingDir);
    expect(missingProject.ok).toBe(true);
    if (!missingProject.ok) return;
    fs.rmSync(missingDir, { recursive: true, force: true });
    fs.writeFileSync(path.join(tmpDir, 'config.yaml'), 'app:\n  theme: auto', 'utf-8');

    const backup = createBackup('manual');
    expect(backup).not.toBeNull();
    expect(backup?.partial).toBe(true);
    expect(backup?.unavailableProjectCount).toBe(1);
    expect(fs.existsSync(path.join(backup!.path, 'linggan.db'))).toBe(true);
    expect(fs.existsSync(path.join(backup!.path, 'config.yaml'))).toBe(true);
    expect(
      fs.existsSync(path.join(backup!.path, 'projects', defaultProject.project.id, 'default.json')),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(backup!.path, 'projects', availableProject.project.id, 'available.docx'),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(backup!.path, 'projects', missingProject.project.id))).toBe(
      false,
    );

    const roots = JSON.parse(
      fs.readFileSync(path.join(backup!.path, 'project-roots.json'), 'utf-8'),
    );
    expect(roots.projects).toEqual([
      expect.objectContaining({ projectId: availableProject.project.id }),
    ]);
    expect(roots.unavailableProjects).toEqual([
      expect.objectContaining({
        projectId: missingProject.project.id,
        originalPath: path.resolve(missingDir),
        error: expect.stringContaining('项目目录不可用'),
      }),
    ]);
  });

  it('一个项目超过复制深度上限时仍应备份核心数据和其他项目', () => {
    const defaultProject = createProject('受限备份默认项目');
    expect(defaultProject.ok).toBe(true);
    if (!defaultProject.ok) return;
    const defaultRoot = path.join(tmpDir, 'projects', defaultProject.project.id);
    fs.mkdirSync(defaultRoot, { recursive: true });
    fs.writeFileSync(path.join(defaultRoot, 'default.json'), '{"ok":true}', 'utf-8');

    const availableDir = path.join(tmpDir, 'bounded-available-root');
    const availableProject = createProject('受限备份可用项目', '', availableDir);
    expect(availableProject.ok).toBe(true);
    if (!availableProject.ok) return;
    fs.writeFileSync(path.join(availableDir, 'available.docx'), 'available', 'utf-8');

    const tooDeepDir = path.join(tmpDir, 'bounded-too-deep-root');
    const tooDeepProject = createProject('受限备份超深项目', '', tooDeepDir);
    expect(tooDeepProject.ok).toBe(true);
    if (!tooDeepProject.ok) return;
    fs.mkdirSync(path.join(tooDeepDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(tooDeepDir, 'nested', 'data.json'), '{}', 'utf-8');

    const backup = createBackup('manual', { copyLimits: { maxDepth: 0 } });
    expect(backup).not.toBeNull();
    expect(fs.existsSync(path.join(backup!.path, 'linggan.db'))).toBe(true);
    expect(
      fs.existsSync(path.join(backup!.path, 'projects', defaultProject.project.id, 'default.json')),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(backup!.path, 'projects', availableProject.project.id, 'available.docx'),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(backup!.path, 'projects', tooDeepProject.project.id))).toBe(
      false,
    );

    const roots = JSON.parse(
      fs.readFileSync(path.join(backup!.path, 'project-roots.json'), 'utf-8'),
    );
    expect(roots.projects).toEqual([
      expect.objectContaining({ projectId: availableProject.project.id }),
    ]);
    expect(roots.unavailableProjects).toEqual([
      expect.objectContaining({
        projectId: tooDeepProject.project.id,
        sourceType: 'custom',
        error: expect.stringContaining('目录深度超过 0 层'),
      }),
    ]);
  });

  it('应在同一预算内保留未登记的默认项目目录并隔离超限目录', () => {
    const projectsRoot = path.join(tmpDir, 'projects');
    const availableRoot = path.join(projectsRoot, 'legacy-available');
    const tooDeepRoot = path.join(projectsRoot, 'legacy-too-deep');
    fs.mkdirSync(availableRoot, { recursive: true });
    fs.mkdirSync(path.join(tooDeepRoot, 'nested'), { recursive: true });
    const originalBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 7, 8, 9]);
    fs.writeFileSync(path.join(availableRoot, 'legacy.xlsx'), originalBytes);
    fs.writeFileSync(path.join(tooDeepRoot, 'nested', 'data.json'), '{}', 'utf-8');

    const backup = createBackup('manual', { copyLimits: { maxDepth: 0 } });
    expect(backup).not.toBeNull();
    expect(
      fs.readFileSync(path.join(backup!.path, 'projects', 'legacy-available', 'legacy.xlsx')),
    ).toEqual(originalBytes);
    expect(fs.existsSync(path.join(backup!.path, 'projects', 'legacy-too-deep'))).toBe(false);

    const roots = JSON.parse(
      fs.readFileSync(path.join(backup!.path, 'project-roots.json'), 'utf-8'),
    );
    expect(roots.unregisteredProjects).toEqual([
      expect.objectContaining({
        syntheticId: 'unregistered:legacy-available',
        backupRelativePath: 'projects/legacy-available',
      }),
    ]);
    expect(roots.unavailableProjects).toEqual([
      expect.objectContaining({
        projectId: 'unregistered:legacy-too-deep',
        sourceType: 'unregistered-default',
        error: expect.stringContaining('目录深度超过 0 层'),
      }),
    ]);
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
  it('所有权不明的 incomplete 暂存目录不进入列表，也不会被误删', () => {
    const backupDir = path.join(tmpDir, 'backups');
    const staging = path.join(backupDir, '.2026-01-01-000000-manual-deadbeef.incomplete');
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(staging, 'linggan.db'), 'partial');

    expect(listBackups()).toEqual([]);
    const staleTime = new Date(Date.now() - 2 * 60 * 1000);
    fs.utimesSync(staging, staleTime, staleTime);
    expect(cleanupOldBackups(0)).toBe(0);
    expect(fs.existsSync(staging)).toBe(true);
  });

  it('Worker 已过截止时间时，即使与主线程共用 PID 也应回收暂存目录', () => {
    const backupDir = path.join(tmpDir, 'backups');
    const staging = path.join(backupDir, '.2026-01-01-000000-manual-deadbeef.incomplete');
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(
      path.join(staging, '.linggan-backup-owner'),
      JSON.stringify({
        version: 1,
        application: 'linggan',
        pid: process.pid,
        token: '123e4567-e89b-42d3-a456-426614174000',
        createdAt: Date.now() - 5 * 60 * 1000,
        expiresAt: Date.now() - 2 * 60 * 1000,
      }),
      'utf-8',
    );
    const staleTime = new Date(Date.now() - 2 * 60 * 1000);
    fs.utimesSync(staging, staleTime, staleTime);

    cleanupOldBackups(0);
    expect(fs.existsSync(staging)).toBe(false);
  });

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

  it('应从自定义 docs_dir 导出完整目录并保持结构化文件字节不变', () => {
    const customDir = path.join(tmpDir, 'custom-export-root');
    fs.mkdirSync(path.join(customDir, 'nested'), { recursive: true });
    const created = createProject('自定义目录导出', '', customDir);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const json = Buffer.from('{\n  "speed": 12\n}\n', 'utf-8');
    const xlsx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 9, 8, 7]);
    const docx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 6, 5, 4]);
    fs.writeFileSync(path.join(customDir, 'config.json'), json);
    fs.writeFileSync(path.join(customDir, 'nested', 'balance.xlsx'), xlsx);
    fs.writeFileSync(path.join(customDir, 'design.docx'), docx);
    fs.writeFileSync(path.join(customDir, '.config.json.linggan-lock'), 'lock', 'utf-8');
    fs.writeFileSync(
      path.join(customDir, '.config.json.123e4567-e89b-42d3-a456-426614174000.tmp'),
      'partial',
      'utf-8',
    );

    const result = exportProject(created.project.id, created.project.name);
    expect(result).not.toBeNull();
    expect(result?.fileCount).toBe(3);
    expect(fs.readFileSync(path.join(result!.exportPath, 'config.json'))).toEqual(json);
    expect(fs.readFileSync(path.join(result!.exportPath, 'nested', 'balance.xlsx'))).toEqual(xlsx);
    expect(fs.readFileSync(path.join(result!.exportPath, 'design.docx'))).toEqual(docx);
    expect(fs.existsSync(path.join(result!.exportPath, '.config.json.linggan-lock'))).toBe(false);
    expect(
      fs.existsSync(
        path.join(result!.exportPath, '.config.json.123e4567-e89b-42d3-a456-426614174000.tmp'),
      ),
    ).toBe(false);
  });

  it('导出到用户目录时不覆盖同名文件夹', () => {
    const created = createProject('同名导出项目');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const docsDir = path.join(tmpDir, 'projects', created.project.id);
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'settings.json'), '{}', 'utf-8');

    const target = makeExternalExportDir('same-name');
    fs.mkdirSync(path.join(target, created.project.name), { recursive: true });
    fs.writeFileSync(path.join(target, created.project.name, 'keep.txt'), 'keep', 'utf-8');

    const result = exportProjectToDirectory(created.project.id, created.project.name, target);
    expect(path.basename(result.exportPath)).toBe(`${created.project.name} (2)`);
    expect(fs.readFileSync(path.join(target, created.project.name, 'keep.txt'), 'utf-8')).toBe(
      'keep',
    );
    expect(fs.existsSync(path.join(result.exportPath, 'settings.json'))).toBe(true);
  });

  it('用户导出目录不能落入应用数据区或任何其他项目目录', () => {
    const first = createProject('受保护导出源');
    const secondRoot = makeExternalExportDir('protected-project');
    fs.mkdirSync(secondRoot, { recursive: true });
    const second = createProject('受保护导出目标', '', secondRoot);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    const firstRoot = path.join(tmpDir, 'projects', first.project.id);
    fs.mkdirSync(firstRoot, { recursive: true });
    fs.writeFileSync(path.join(firstRoot, 'settings.json'), '{}', 'utf-8');

    expect(() =>
      exportProjectToDirectory(first.project.id, first.project.name, secondRoot),
    ).toThrow('导出目录不能与任何项目目录');
    expect(() =>
      exportProjectToDirectory(first.project.id, first.project.name, path.join(tmpDir, 'backups')),
    ).toThrow('导出目录不能位于灵感数据目录内');
    expect(fs.readdirSync(secondRoot)).toEqual([]);
  });

  it('并发导出应串行发布且不覆盖同名目录', async () => {
    const created = createProject('串行导出项目');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const projectRoot = path.join(tmpDir, 'projects', created.project.id);
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.writeFileSync(path.join(projectRoot, 'settings.json'), '{"speed":9}', 'utf-8');
    const target = makeExternalExportDir('queued');

    const [first, second] = await Promise.all([
      exportProjectToDirectoryAsync(created.project.id, created.project.name, target),
      exportProjectToDirectoryAsync(created.project.id, created.project.name, target),
    ]);
    expect([path.basename(first.exportPath), path.basename(second.exportPath)].sort()).toEqual([
      created.project.name,
      `${created.project.name} (2)`,
    ]);
  });

  it('后续导出只回收已过期且所有权有效的导出暂存目录', () => {
    const created = createProject('过期暂存导出项目');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const projectRoot = path.join(tmpDir, 'projects', created.project.id);
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.writeFileSync(path.join(projectRoot, 'settings.json'), '{}', 'utf-8');
    const target = makeExternalExportDir('expired-staging');
    fs.mkdirSync(target, { recursive: true });
    const token = '123e4567-e89b-42d3-a456-426614174000';
    const staging = path.join(target, `.linggan-export-${token}.incomplete`);
    fs.mkdirSync(staging);
    fs.writeFileSync(
      path.join(staging, '.linggan-export-owner'),
      JSON.stringify({
        version: 1,
        application: 'linggan',
        pid: process.pid,
        token,
        createdAt: Date.now() - 5 * 60 * 1000,
        expiresAt: Date.now() - 2 * 60 * 1000,
      }),
      'utf-8',
    );
    const staleTime = new Date(Date.now() - 2 * 60 * 1000);
    fs.utimesSync(staging, staleTime, staleTime);

    exportProjectToDirectory(created.project.id, created.project.name, target);
    expect(fs.existsSync(staging)).toBe(false);
  });

  it('导出目标通过符号链接或目录联接指回项目目录时应拒绝', () => {
    const customDir = path.join(tmpDir, 'export-overlap-source');
    fs.mkdirSync(customDir, { recursive: true });
    const created = createProject('导出路径重叠项目', '', customDir);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    fs.writeFileSync(path.join(customDir, 'settings.json'), '{}', 'utf-8');

    const alias = path.join(tmpDir, 'export-overlap-alias');
    fs.symlinkSync(customDir, alias, process.platform === 'win32' ? 'junction' : 'dir');

    expect(() => exportProjectToDirectory(created.project.id, created.project.name, alias)).toThrow(
      '导出父目录必须是可安全写入的真实目录',
    );
    expect(fs.existsSync(path.join(customDir, created.project.name))).toBe(false);
  });

  it('导出超过文件数上限时应拒绝并清理不完整目录', () => {
    const created = createProject('文件数受限导出项目');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const docsDir = path.join(tmpDir, 'projects', created.project.id);
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'one.json'), '{}', 'utf-8');
    fs.writeFileSync(path.join(docsDir, 'two.json'), '{}', 'utf-8');
    const target = makeExternalExportDir('file-limit');

    expect(() =>
      exportProjectToDirectory(created.project.id, created.project.name, target, {
        copyLimits: { maxFiles: 1 },
      }),
    ).toThrow('文件数超过 1 个');
    expect(fs.existsSync(path.join(target, created.project.name))).toBe(false);
    expect(fs.readdirSync(target).some((name) => name.startsWith('.linggan-export-'))).toBe(false);
  });

  it('导出超过总字节上限时应拒绝并清理不完整目录', () => {
    const created = createProject('字节受限导出项目');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const docsDir = path.join(tmpDir, 'projects', created.project.id);
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'large.json'), Buffer.alloc(9, 0x61));
    const target = makeExternalExportDir('byte-limit');

    expect(() =>
      exportProjectToDirectory(created.project.id, created.project.name, target, {
        copyLimits: { maxTotalBytes: 8 },
      }),
    ).toThrow('项目文件总量超过 8 字节');
    expect(fs.existsSync(path.join(target, created.project.name))).toBe(false);
    expect(fs.readdirSync(target).some((name) => name.startsWith('.linggan-export-'))).toBe(false);
  });

  it('项目自带 metadata.json 时不应被导出元数据覆盖', () => {
    const created = createProject('元数据冲突项目');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const docsDir = path.join(tmpDir, 'projects', created.project.id);
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'metadata.json'), '{"ownedBy":"project"}', 'utf-8');

    const result = exportProject(created.project.id, created.project.name);
    expect(result).not.toBeNull();
    expect(fs.readFileSync(path.join(result!.exportPath, 'metadata.json'), 'utf-8')).toBe(
      '{"ownedBy":"project"}',
    );
    expect(fs.existsSync(path.join(result!.exportPath, '_linggan-export-metadata.json'))).toBe(
      true,
    );
  });

  it('项目同时含两个保留元数据名时仍不覆盖，并选择新的唯一文件名', () => {
    const created = createProject('双元数据冲突项目');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const docsDir = path.join(tmpDir, 'projects', created.project.id);
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'metadata.json'), 'project-metadata', 'utf-8');
    fs.writeFileSync(
      path.join(docsDir, '_linggan-export-metadata.json'),
      'project-reserved-metadata',
      'utf-8',
    );

    const result = exportProject(created.project.id, created.project.name);
    expect(result).not.toBeNull();
    expect(fs.readFileSync(path.join(result!.exportPath, 'metadata.json'), 'utf-8')).toBe(
      'project-metadata',
    );
    expect(
      fs.readFileSync(path.join(result!.exportPath, '_linggan-export-metadata.json'), 'utf-8'),
    ).toBe('project-reserved-metadata');
    expect(fs.existsSync(path.join(result!.exportPath, '_linggan-export-metadata (2).json'))).toBe(
      true,
    );
  });

  it('导出拒绝硬链接，并在源文件同尺寸变化时清理不完整结果', () => {
    const created = createProject('快照边界项目');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const docsDir = path.join(tmpDir, 'projects', created.project.id);
    fs.mkdirSync(docsDir, { recursive: true });
    const source = path.join(docsDir, 'source.json');
    const linked = path.join(docsDir, 'linked.json');
    fs.writeFileSync(source, 'AAAA', 'utf-8');
    fs.linkSync(source, linked);
    const hardLinkTarget = makeExternalExportDir('hard-link');
    expect(() =>
      exportProjectToDirectory(created.project.id, created.project.name, hardLinkTarget),
    ).toThrow('硬链接');
    expect(fs.existsSync(path.join(hardLinkTarget, created.project.name))).toBe(false);

    fs.unlinkSync(linked);
    const sourceStat = fs.statSync(source);
    const originalRead = fs.readSync.bind(fs);
    let mutated = false;
    const readSpy = vi.spyOn(fs, 'readSync').mockImplementation((fd, ...args) => {
      const bytesRead = originalRead(fd, ...(args as Parameters<typeof fs.readSync>[1][]));
      if (!mutated) {
        try {
          const opened = fs.fstatSync(fd);
          if (opened.dev === sourceStat.dev && opened.ino === sourceStat.ino && bytesRead > 0) {
            mutated = true;
            fs.writeFileSync(source, 'BBBB', 'utf-8');
            const future = new Date(Date.now() + 5_000);
            fs.utimesSync(source, future, future);
          }
        } catch {
          // Ignore unrelated descriptors used by the test harness.
        }
      }
      return bytesRead;
    });
    const mutationTarget = makeExternalExportDir('mutating');
    try {
      expect(() =>
        exportProjectToDirectory(created.project.id, created.project.name, mutationTarget),
      ).toThrow('发生变化');
      expect(fs.existsSync(path.join(mutationTarget, created.project.name))).toBe(false);
    } finally {
      readSpy.mockRestore();
    }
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
