import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setDataPath } from '../src/config/index.js';
import { closeDatabase, initDatabase } from '../src/main/db.js';
import {
  normalizeProjectRelativePath,
  ProjectFileError,
} from '../src/main/services/project-file-path.js';
import { scanProjectFiles } from '../src/main/services/project-file.js';
import { importProject } from '../src/main/services/project.js';

describe('已有项目结构化文件路径契约', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-project-import-path-'));
    setDataPath(dataDir);
    await initDatabase();
  });

  afterEach(async () => {
    await closeDatabase();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('统一拒绝跨平台不支持的字符、控制字符和 Windows 保留名', () => {
    for (const relativePath of [
      'data:config.json',
      `control${String.fromCharCode(1)}.csv`,
      'CON.docx',
      'nested/PRN.xlsx',
      'pipe|name.tsv',
      'question?.json',
    ]) {
      expect(() => normalizeProjectRelativePath(relativePath)).toThrowError(
        expect.objectContaining<ProjectFileError>({ code: 'INVALID_PATH' }),
      );
    }
  });

  it('只有超过 Agent 读取上限的结构化文件时拒绝导入', async () => {
    const sourceDir = path.join(dataDir, 'oversized-structured-only');
    fs.mkdirSync(sourceDir, { recursive: true });
    const oversizedFile = path.join(sourceDir, 'oversized.json');
    fs.closeSync(fs.openSync(oversizedFile, 'w'));
    fs.truncateSync(oversizedFile, 20 * 1024 * 1024 + 1);

    await expect(importProject(sourceDir, '只有超大结构化文件')).resolves.toMatchObject({
      ok: false,
      code: 'NO_DOCUMENTS',
    });
  });

  it('Linux/macOS 下仅含不可访问结构化文件的目录拒绝导入，加入安全文件后只计安全文件', async () => {
    if (process.platform === 'win32') return;

    const sourceDir = path.join(dataDir, 'unsafe-names-only');
    fs.mkdirSync(sourceDir, { recursive: true });
    const unsafeNames = [
      'data:config.json',
      `control${String.fromCharCode(1)}.csv`,
      'CON.docx',
      'pipe|name.xlsx',
      'raw\\separator.tsv',
    ];
    for (const name of unsafeNames) {
      fs.writeFileSync(path.join(sourceDir, name), 'not addressable by project tools', 'utf-8');
    }

    await expect(importProject(sourceDir, '只有非法文件')).resolves.toMatchObject({
      ok: false,
      code: 'NO_DOCUMENTS',
    });

    fs.mkdirSync(path.join(sourceDir, 'safe'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'safe', 'settings.json'), '{}', 'utf-8');
    const imported = await importProject(sourceDir, '混合路径项目');
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.projectFileCount).toBe(1);
    expect(scanProjectFiles(imported.project.id).files.map((file) => file.path)).toEqual([
      'safe/settings.json',
    ]);
  });
});
