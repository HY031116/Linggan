import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import unzipper from 'unzipper';

const mocks = vi.hoisted(() => ({
  projectRoot: '',
}));

vi.mock('../src/main/services/project.js', () => ({
  validateProjectRootIsolation: () => ({ ok: true }),
  getProjectById: (projectId: string) =>
    projectId === 'proj_test'
      ? {
          id: projectId,
          name: '测试项目',
          description: '',
          docs_dir: mocks.projectRoot,
          created_at: '',
          updated_at: '',
          last_opened_at: '',
        }
      : null,
}));

import {
  ProjectFileError,
  inspectOfficeArchive,
  listProjectFiles,
  normalizeProjectRelativePath,
  readProjectFileBuffer,
  resolveProjectFilePath,
  scanProjectFiles,
  sha256Buffer,
  writeProjectFileAtomic,
} from '../src/main/services/project-file.js';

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

describe('项目结构化文件边界', () => {
  beforeEach(() => {
    mocks.projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-project-file-'));
  });

  afterEach(() => {
    fs.rmSync(mocks.projectRoot, { recursive: true, force: true });
  });

  it('规范化项目相对路径并拒绝绝对路径、穿越段与空路径段', async () => {
    expect(normalizeProjectRelativePath('data\\balance.json')).toBe('data/balance.json');

    await expectProjectFileError(
      () => normalizeProjectRelativePath('../secret.json'),
      'PATH_TRAVERSAL_REJECTED',
    );
    await expectProjectFileError(
      () => normalizeProjectRelativePath('data/../secret.json'),
      'PATH_TRAVERSAL_REJECTED',
    );
    await expectProjectFileError(
      () => normalizeProjectRelativePath('data//secret.json'),
      'PATH_TRAVERSAL_REJECTED',
    );
    await expectProjectFileError(
      () => normalizeProjectRelativePath('C:\\secret.json'),
      'ABSOLUTE_PATH_REJECTED',
    );
    await expectProjectFileError(
      () => normalizeProjectRelativePath('/secret.json'),
      'ABSOLUTE_PATH_REJECTED',
    );
    await expectProjectFileError(
      () => normalizeProjectRelativePath(' config.json'),
      'INVALID_PATH',
    );
    await expectProjectFileError(
      () => normalizeProjectRelativePath('config.json '),
      'INVALID_PATH',
    );
  });

  it('只接受明确支持的结构化文件扩展名', async () => {
    const supported = ['a.json', 'a.xlsx', 'a.xls', 'a.csv', 'a.tsv', 'a.docx'];
    for (const file of supported) {
      expect(resolveProjectFilePath('proj_test', file).relativePath).toBe(file);
    }

    await expectProjectFileError(
      () => resolveProjectFilePath('proj_test', 'notes.md'),
      'UNSUPPORTED_EXTENSION',
    );
    await expectProjectFileError(
      () => resolveProjectFilePath('proj_test', 'script.exe'),
      'UNSUPPORTED_EXTENSION',
    );
  });

  it('直接指定路径也不能绕过隐藏目录和内部目录过滤', async () => {
    for (const file of [
      '.vscode/settings.json',
      'node_modules/package/config.json',
      'assets/private.json',
      '.hidden.json',
      '~$draft.xlsx',
    ]) {
      await expectProjectFileError(() => resolveProjectFilePath('proj_test', file), 'IGNORED_PATH');
    }
  });

  it('列表忽略隐藏文件、Office 临时文件、assets 与不支持的文件', () => {
    fs.mkdirSync(path.join(mocks.projectRoot, 'nested'), { recursive: true });
    fs.mkdirSync(path.join(mocks.projectRoot, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(mocks.projectRoot, 'config.json'), '{}');
    fs.writeFileSync(path.join(mocks.projectRoot, 'nested', 'data.CSV'), 'a,b\n1,2\n');
    fs.writeFileSync(path.join(mocks.projectRoot, '.hidden.json'), '{}');
    fs.writeFileSync(path.join(mocks.projectRoot, '~$draft.xlsx'), 'temporary');
    fs.writeFileSync(path.join(mocks.projectRoot, 'assets', 'ignored.json'), '{}');
    fs.writeFileSync(path.join(mocks.projectRoot, 'notes.md'), '# ignored');

    expect(
      listProjectFiles('proj_test')
        .map((file) => file.path)
        .sort(),
    ).toEqual(['config.json', 'nested/data.CSV']);
  });

  it('扫描与直读使用同一跨平台路径口径，忽略可注入提示的文件名', () => {
    if (process.platform === 'win32') return;
    fs.writeFileSync(path.join(mocks.projectRoot, 'evil\nignore.json'), '{}');
    fs.writeFileSync(path.join(mocks.projectRoot, 'pipe|name.json'), '{}');
    expect(listProjectFiles('proj_test')).toEqual([]);
  });

  it('现有文件必须携带最新 SHA-256，陈旧哈希不得覆盖外部修改', async () => {
    const target = path.join(mocks.projectRoot, 'balance.json');
    const original = Buffer.from('{"hp":100}\n');
    fs.writeFileSync(target, original);
    const firstRead = readProjectFileBuffer('proj_test', 'balance.json');
    expect(firstRead.sha256).toBe(sha256Buffer(original));

    const externalChange = Buffer.from('{"hp":120}\n');
    fs.writeFileSync(target, externalChange);
    await expectProjectFileError(
      () =>
        writeProjectFileAtomic('proj_test', 'balance.json', Buffer.from('{"hp":150}\n'), {
          expectedSha256: firstRead.sha256,
        }),
      'FILE_CHANGED',
    );
    expect(fs.readFileSync(target)).toEqual(externalChange);

    const latest = readProjectFileBuffer('proj_test', 'balance.json');
    const output = Buffer.from('{"hp":150}\n');
    const result = await writeProjectFileAtomic('proj_test', 'balance.json', output, {
      expectedSha256: latest.sha256,
    });
    expect(result.sha256).toBe(sha256Buffer(output));
    expect(fs.readFileSync(target)).toEqual(output);
    expect(fs.readdirSync(mocks.projectRoot).some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('同一目标的跨进程式并发写入由文件锁串行化', async () => {
    const target = path.join(mocks.projectRoot, 'locked.json');
    fs.writeFileSync(target, '{"value":0}\n');
    const before = readProjectFileBuffer('proj_test', 'locked.json');
    let releaseValidation!: () => void;
    let markValidationEntered!: () => void;
    const validationEntered = new Promise<void>((resolve) => {
      markValidationEntered = resolve;
    });
    const validationBarrier = new Promise<void>((resolve) => {
      releaseValidation = resolve;
    });

    const firstWrite = writeProjectFileAtomic(
      'proj_test',
      'locked.json',
      Buffer.from('{"value":1}\n'),
      {
        expectedSha256: before.sha256,
        validate: async () => {
          markValidationEntered();
          await validationBarrier;
        },
      },
    );
    await validationEntered;

    await expectProjectFileError(
      () =>
        writeProjectFileAtomic('proj_test', 'locked.json', Buffer.from('{"value":2}\n'), {
          expectedSha256: before.sha256,
        }),
      'FILE_BUSY',
    );
    releaseValidation();
    await firstWrite;
    expect(fs.readFileSync(target, 'utf8')).toBe('{"value":1}\n');
    expect(fs.readdirSync(mocks.projectRoot).some((name) => name.endsWith('.lock'))).toBe(false);
  });

  it('提交前发现写入锁令牌被改写时停止覆盖原文件', async () => {
    const target = path.join(mocks.projectRoot, 'lock-owner.json');
    const original = Buffer.from('{"value":0}\n');
    fs.writeFileSync(target, original);
    const before = readProjectFileBuffer('proj_test', 'lock-owner.json');
    let tamperedLock = '';

    await expectProjectFileError(
      () =>
        writeProjectFileAtomic('proj_test', 'lock-owner.json', Buffer.from('{"value":1}\n'), {
          expectedSha256: before.sha256,
          validate: () => {
            const lockName = fs
              .readdirSync(mocks.projectRoot)
              .find((name) => /^\.linggan-[0-9a-f]{24}\.lock$/i.test(name));
            expect(lockName).toBeTruthy();
            tamperedLock = path.join(mocks.projectRoot, lockName!);
            fs.writeFileSync(
              tamperedLock,
              JSON.stringify({
                pid: process.pid,
                token: crypto.randomUUID(),
                createdAt: Date.now(),
              }),
            );
          },
        }),
      'FILE_BUSY',
    );
    expect(fs.readFileSync(target)).toEqual(original);
    expect(fs.existsSync(tamperedLock)).toBe(true);
    fs.unlinkSync(tamperedLock);
  });

  it.skipIf(process.platform === 'win32')(
    '提交前发现写入锁文件被替换时停止覆盖原文件',
    async () => {
      const target = path.join(mocks.projectRoot, 'lock-replaced.json');
      const original = Buffer.from('{"value":0}\n');
      fs.writeFileSync(target, original);
      const before = readProjectFileBuffer('proj_test', 'lock-replaced.json');
      let replacementLock = '';

      await expectProjectFileError(
        () =>
          writeProjectFileAtomic('proj_test', 'lock-replaced.json', Buffer.from('{"value":1}\n'), {
            expectedSha256: before.sha256,
            validate: () => {
              const lockName = fs
                .readdirSync(mocks.projectRoot)
                .find((name) => /^\.linggan-[0-9a-f]{24}\.lock$/i.test(name));
              expect(lockName).toBeTruthy();
              replacementLock = path.join(mocks.projectRoot, lockName!);
              fs.unlinkSync(replacementLock);
              fs.writeFileSync(
                replacementLock,
                JSON.stringify({
                  pid: process.pid,
                  token: crypto.randomUUID(),
                  createdAt: Date.now(),
                }),
              );
            },
          }),
        'FILE_BUSY',
      );
      expect(fs.readFileSync(target)).toEqual(original);
      expect(fs.existsSync(replacementLock)).toBe(true);
      fs.unlinkSync(replacementLock);
    },
  );
  it('长文件名使用固定长度内部名称，并在下次写入清理崩溃遗留临时文件', async () => {
    const relativePath = `${'a'.repeat(210)}.json`;
    const target = path.join(mocks.projectRoot, relativePath);
    fs.writeFileSync(target, '{}\n');
    const artifactKey = crypto
      .createHash('sha256')
      .update(process.platform === 'win32' ? target.toLowerCase() : target)
      .digest('hex')
      .slice(0, 24);
    const abandoned = path.join(
      mocks.projectRoot,
      `.linggan-${artifactKey}-${crypto.randomUUID()}.tmp`,
    );
    fs.writeFileSync(abandoned, 'abandoned');

    const before = readProjectFileBuffer('proj_test', relativePath);
    await writeProjectFileAtomic('proj_test', relativePath, Buffer.from('{"ok":true}\n'), {
      expectedSha256: before.sha256,
    });

    expect(fs.readFileSync(target, 'utf8')).toBe('{"ok":true}\n');
    expect(fs.existsSync(abandoned)).toBe(false);
    expect(
      fs
        .readdirSync(mocks.projectRoot)
        .filter((name) => name.startsWith('.linggan-') && /\.(?:tmp|lock)$/i.test(name)),
    ).toEqual([]);
  });

  it('拒绝硬链接文件，避免读取或覆盖项目外共享 inode', async () => {
    const source = path.join(mocks.projectRoot, 'source.json');
    const linked = path.join(mocks.projectRoot, 'linked.json');
    fs.writeFileSync(source, '{"secret":true}\n');
    fs.linkSync(source, linked);

    await expectProjectFileError(
      () => readProjectFileBuffer('proj_test', 'linked.json'),
      'HARD_LINK_REJECTED',
    );
    expect(
      scanProjectFiles('proj_test').files.find((file) => file.path === 'linked.json'),
    ).toMatchObject({
      readable: false,
      reason: expect.stringContaining('硬链接'),
    });
  });

  it('拒绝规范化后名称重复的 Office ZIP 部件', async () => {
    const directory = {
      files: [
        { type: 'File', path: 'word/document.xml', flags: 0, uncompressedSize: 10 },
        { type: 'File', path: 'word/document.xml', flags: 0, uncompressedSize: 10 },
      ],
    } as unknown as Awaited<ReturnType<typeof unzipper.Open.buffer>>;
    const openSpy = vi.spyOn(unzipper.Open, 'buffer').mockResolvedValueOnce(directory);
    try {
      await expectProjectFileError(
        () => inspectOfficeArchive(Buffer.from('duplicate-test')),
        'DUPLICATE_OFFICE_ENTRY',
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('不信任 Office ZIP 目录声明，校验条目的实际解压大小', async () => {
    const directory = {
      files: [
        {
          type: 'File',
          path: 'word/document.xml',
          flags: 0,
          uncompressedSize: 1,
          stream: () => Readable.from([Buffer.from('ab')]),
        },
      ],
    } as unknown as Awaited<ReturnType<typeof unzipper.Open.buffer>>;
    const openSpy = vi.spyOn(unzipper.Open, 'buffer').mockResolvedValueOnce(directory);
    try {
      await expectProjectFileError(
        () => inspectOfficeArchive(Buffer.from('forged-size-test')),
        'CORRUPT_OFFICE_FILE',
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('Office ZIP 的实际流式解压体积超过单条上限时立即拒绝', async () => {
    const repeatedChunk = Buffer.alloc(1024 * 1024);
    const directory = {
      files: [
        {
          type: 'File',
          path: 'word/document.xml',
          flags: 0,
          uncompressedSize: 1,
          stream: () => Readable.from(Array.from({ length: 33 }, () => repeatedChunk)),
        },
      ],
    } as unknown as Awaited<ReturnType<typeof unzipper.Open.buffer>>;
    const openSpy = vi.spyOn(unzipper.Open, 'buffer').mockResolvedValueOnce(directory);
    try {
      await expectProjectFileError(
        () => inspectOfficeArchive(Buffer.from('forged-zip-bomb-test')),
        'OFFICE_ARCHIVE_LIMIT',
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('新建必须显式允许，覆盖则不能只传 allowCreate', async () => {
    await expectProjectFileError(
      () => writeProjectFileAtomic('proj_test', 'new.json', Buffer.from('{}\n')),
      'FILE_NOT_FOUND',
    );

    await writeProjectFileAtomic('proj_test', 'new.json', Buffer.from('{}\n'), {
      allowCreate: true,
    });
    await expectProjectFileError(
      () =>
        writeProjectFileAtomic('proj_test', 'new.json', Buffer.from('{"changed":true}\n'), {
          allowCreate: true,
        }),
      'EXPECTED_HASH_REQUIRED',
    );
  });

  it('新建验证期间若目标被外部创建则拒绝覆盖', async () => {
    const target = path.join(mocks.projectRoot, 'race.json');
    const external = Buffer.from('{"external":true}\n');

    await expectProjectFileError(
      () =>
        writeProjectFileAtomic('proj_test', 'race.json', Buffer.from('{"agent":true}\n'), {
          allowCreate: true,
          validate: () => {
            fs.writeFileSync(target, external);
          },
        }),
      'FILE_CHANGED',
    );
    expect(fs.readFileSync(target)).toEqual(external);
  });

  it('验证期间收到取消信号时不写入目标文件', async () => {
    const target = path.join(mocks.projectRoot, 'cancel.json');
    const original = Buffer.from('{"before":true}\n');
    fs.writeFileSync(target, original);
    const current = readProjectFileBuffer('proj_test', 'cancel.json');
    const controller = new AbortController();

    await expect(
      writeProjectFileAtomic('proj_test', 'cancel.json', Buffer.from('{"after":true}\n'), {
        expectedSha256: current.sha256,
        signal: controller.signal,
        validate: () => controller.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fs.readFileSync(target)).toEqual(original);
  });

  it('拒绝失效的符号链接目标，不把它当作可创建的新文件', async () => {
    const link = path.join(mocks.projectRoot, 'dangling.json');
    try {
      fs.symlinkSync(path.join(mocks.projectRoot, 'missing-target.json'), link, 'file');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code || '')) {
        return;
      }
      throw error;
    }

    await expectProjectFileError(
      () =>
        writeProjectFileAtomic('proj_test', 'dangling.json', Buffer.from('{}\n'), {
          allowCreate: true,
        }),
      'SYMLINK_REJECTED',
    );
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('覆盖现有文件时保留其 POSIX 权限位', async () => {
    if (process.platform === 'win32') return;
    const target = path.join(mocks.projectRoot, 'private.json');
    fs.writeFileSync(target, '{}\n', { mode: 0o600 });
    fs.chmodSync(target, 0o600);
    const before = readProjectFileBuffer('proj_test', 'private.json');

    await writeProjectFileAtomic('proj_test', 'private.json', Buffer.from('{"ok":true}\n'), {
      expectedSha256: before.sha256,
    });

    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  it('POSIX 只读文件不会被目录级 rename 绕过', async () => {
    if (process.platform === 'win32') return;
    const target = path.join(mocks.projectRoot, 'readonly.json');
    const original = Buffer.from('{}\n');
    fs.writeFileSync(target, original, { mode: 0o444 });
    fs.chmodSync(target, 0o444);
    const before = readProjectFileBuffer('proj_test', 'readonly.json');

    await expectProjectFileError(
      () =>
        writeProjectFileAtomic('proj_test', 'readonly.json', Buffer.from('{"changed":true}\n'), {
          expectedSha256: before.sha256,
        }),
      'READ_ONLY_FILE',
    );
    expect(fs.readFileSync(target)).toEqual(original);
  });
});
