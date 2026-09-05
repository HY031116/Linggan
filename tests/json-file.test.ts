import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  projectRoot: '',
}));

vi.mock('../src/main/services/project.js', () => ({
  validateProjectRootIsolation: () => ({ ok: true }),
  getProjectById: (projectId: string) =>
    projectId === 'proj_test' ? { id: projectId, docs_dir: mocks.projectRoot } : null,
}));

import { ProjectFileError } from '../src/main/services/project-file.js';
import { editJsonFile, readJsonFile } from '../src/services/structured-files/json-file.js';

const expectProjectFileError = async (
  action: () => unknown | Promise<unknown>,
  code: string,
): Promise<void> => {
  try {
    await action();
    throw new Error(`预期抛出 ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectFileError);
    expect((error as ProjectFileError).code).toBe(code);
  }
};

describe('JSON 项目文件读写', () => {
  beforeEach(() => {
    mocks.projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-json-file-'));
  });

  afterEach(() => {
    fs.rmSync(mocks.projectRoot, { recursive: true, force: true });
  });

  it('按 JSON Pointer 读取并支持 RFC 6901 转义、数组索引与数字对象键', () => {
    fs.writeFileSync(
      path.join(mocks.projectRoot, 'settings.json'),
      JSON.stringify({
        combat: { enemies: [{ hp: 10 }, { hp: 20 }] },
        'a/b': { '~value': true },
        lookup: { '0': 'zero' },
      }),
    );

    expect(
      JSON.parse(readJsonFile('proj_test', 'settings.json', '/combat/enemies/1').content),
    ).toEqual({
      hp: 20,
    });
    expect(JSON.parse(readJsonFile('proj_test', 'settings.json', '/a~1b/~0value').content)).toBe(
      true,
    );
    expect(JSON.parse(readJsonFile('proj_test', 'settings.json', '/lookup/0').content)).toBe(
      'zero',
    );
  });

  it('分页读取大值时返回稳定 offset 与 nextOffset', () => {
    fs.writeFileSync(
      path.join(mocks.projectRoot, 'large.json'),
      JSON.stringify({ text: 'x'.repeat(300) }),
    );

    const first = readJsonFile('proj_test', 'large.json', '', 0, 100);
    const second = readJsonFile('proj_test', 'large.json', '', first.nextOffset!, 100);

    expect(first.content).toHaveLength(100);
    expect(first.nextOffset).toBe(100);
    expect(second.offset).toBe(100);
    expect(second.nextOffset).toBe(200);
    expect(first.sha256).toBe(second.sha256);
  });

  it('局部 set/delete 保留 CRLF、Tab 缩进与未修改片段', async () => {
    const source = [
      '{',
      '\t"combat": {',
      '\t\t"damage": 10,',
      '\t\t"mode": "turn"',
      '\t},',
      '\t"unchanged": { "keep": true }',
      '}',
      '',
    ].join('\r\n');
    const filePath = path.join(mocks.projectRoot, 'formatted.json');
    fs.writeFileSync(filePath, source, 'utf8');

    const initial = readJsonFile('proj_test', 'formatted.json');
    const setResult = await editJsonFile('proj_test', 'formatted.json', {
      action: 'set',
      pointer: '/combat/damage',
      valueJson: '25',
      expectedSha256: initial.sha256,
    });
    const afterSet = fs.readFileSync(filePath, 'utf8');
    expect(afterSet).toContain('\r\n\t\t"damage": 25,');
    expect(afterSet).toContain('\t"unchanged": { "keep": true }');
    expect(afterSet.replace(/\r\n/g, '')).not.toContain('\n');

    await editJsonFile('proj_test', 'formatted.json', {
      action: 'delete',
      pointer: '/combat/mode',
      expectedSha256: setResult.sha256,
    });
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect(parsed).toEqual({ combat: { damage: 25 }, unchanged: { keep: true } });
  });

  it('读取和修改带 UTF-8 BOM 的 JSON 时保留 BOM', async () => {
    const filePath = path.join(mocks.projectRoot, 'bom.json');
    fs.writeFileSync(filePath, `\ufeff{"name":"before"}\n`, 'utf8');
    const before = readJsonFile('proj_test', 'bom.json');

    await editJsonFile('proj_test', 'bom.json', {
      action: 'set',
      pointer: '/name',
      valueJson: '"after"',
      expectedSha256: before.sha256,
    });

    const source = fs.readFileSync(filePath, 'utf8');
    expect(source.charCodeAt(0)).toBe(0xfeff);
    expect(JSON.parse(source.slice(1))).toEqual({ name: 'after' });
  });

  it('可新建 JSON，也可向对象添加新键', async () => {
    const created = await editJsonFile('proj_test', 'nested/config.json', {
      action: 'create',
      valueJson: '{"name":"demo"}',
    });
    expect(
      JSON.parse(fs.readFileSync(path.join(mocks.projectRoot, 'nested', 'config.json'), 'utf8')),
    ).toEqual({
      name: 'demo',
    });

    await editJsonFile('proj_test', 'nested/config.json', {
      action: 'set',
      pointer: '/enabled',
      valueJson: 'true',
      expectedSha256: created.sha256,
    });
    expect(JSON.parse(readJsonFile('proj_test', 'nested/config.json').content)).toEqual({
      name: 'demo',
      enabled: true,
    });
  });

  it('拒绝注释、尾逗号、无效 Pointer 与陈旧 SHA-256', async () => {
    fs.writeFileSync(path.join(mocks.projectRoot, 'invalid.json'), '{"a": 1,}\n');
    expect(() => readJsonFile('proj_test', 'invalid.json')).toThrow(ProjectFileError);

    fs.writeFileSync(path.join(mocks.projectRoot, 'valid.json'), '{"a":1}\n');
    expect(() => readJsonFile('proj_test', 'valid.json', '/a~2b')).toThrow(ProjectFileError);

    await expectProjectFileError(
      () =>
        editJsonFile('proj_test', 'valid.json', {
          action: 'set',
          pointer: '/a',
          valueJson: '2',
          expectedSha256: '0'.repeat(64),
        }),
      'FILE_CHANGED',
    );
    expect(fs.readFileSync(path.join(mocks.projectRoot, 'valid.json'), 'utf8')).toBe('{"a":1}\n');
  });

  it('拒绝重复键，避免定点修改命中错误的同名属性', async () => {
    fs.writeFileSync(path.join(mocks.projectRoot, 'duplicate.json'), '{"a":1,"a":2}\n');
    expect(() => readJsonFile('proj_test', 'duplicate.json')).toThrowError(
      expect.objectContaining({ code: 'DUPLICATE_JSON_KEY' }),
    );
  });

  it('拒绝超出安全整数范围的裸数字，避免读取或写回时静默失真', async () => {
    const unsafe = '9007199254740993';
    fs.writeFileSync(path.join(mocks.projectRoot, 'unsafe.json'), `{"id":${unsafe}}\n`);
    expect(() => readJsonFile('proj_test', 'unsafe.json')).toThrowError(
      expect.objectContaining({ code: 'UNSAFE_JSON_NUMBER' }),
    );

    await expectProjectFileError(
      () =>
        editJsonFile('proj_test', 'created-unsafe.json', {
          action: 'create',
          valueJson: `{"id":${unsafe}}`,
        }),
      'UNSAFE_JSON_NUMBER',
    );
    expect(fs.existsSync(path.join(mocks.projectRoot, 'created-unsafe.json'))).toBe(false);

    fs.writeFileSync(path.join(mocks.projectRoot, 'safe.json'), '{"id":"stable"}\n');
    const before = readJsonFile('proj_test', 'safe.json');
    await expectProjectFileError(
      () =>
        editJsonFile('proj_test', 'safe.json', {
          action: 'set',
          pointer: '/id',
          valueJson: unsafe,
          expectedSha256: before.sha256,
        }),
      'UNSAFE_JSON_NUMBER',
    );
    expect(fs.readFileSync(path.join(mocks.projectRoot, 'safe.json'), 'utf8')).toBe(
      '{"id":"stable"}\n',
    );
  });

  it('拒绝无法无损往返的高精度小数和近整数', async () => {
    for (const [index, value] of [
      '1.0000000000000001',
      '0.1234567890123456789',
      '1e-400',
    ].entries()) {
      await expectProjectFileError(
        () =>
          editJsonFile('proj_test', `lossy-${index}.json`, {
            action: 'create',
            valueJson: `{"value":${value}}`,
          }),
        'UNSAFE_JSON_NUMBER',
      );
      expect(fs.existsSync(path.join(mocks.projectRoot, `lossy-${index}.json`))).toBe(false);
    }
  });

  it('在完整解析前拒绝 __proto__ 键，避免创建时发生对象结构丢失', async () => {
    fs.writeFileSync(
      path.join(mocks.projectRoot, 'unsafe-key.json'),
      '{"__proto__":{"polluted":true}}\n',
    );
    expect(() => readJsonFile('proj_test', 'unsafe-key.json')).toThrowError(
      expect.objectContaining({ code: 'UNSAFE_JSON_KEY' }),
    );
    await expectProjectFileError(
      () =>
        editJsonFile('proj_test', 'created-unsafe-key.json', {
          action: 'create',
          valueJson: '{"__proto__":{"polluted":true}}',
        }),
      'UNSAFE_JSON_KEY',
    );
  });
});
