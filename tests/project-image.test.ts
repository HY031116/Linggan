/**
 * project-image 项目图片安全服务单元测试（真实 fs + 临时目录）
 *
 * 覆盖：
 * - normalizeProjectImagePath：相对路径归一 / 拒绝绝对路径、盘符、路径穿越、嵌套目录、非法字符、控制字符
 * - saveProjectImageDataUrl：合法 PNG/JPEG/WebP data URL 落盘为 chat_<hash>.<ext>；
 *   拒绝非图片 MIME、magic bytes 与声明不符、空内容
 * - resolveProjectImage / readProjectImageDataUrl：合法读取回 data URL；
 *   拒绝非图片扩展名、内容与扩展名不符、超限文件、符号链接、路径穿越
 * - listProjectImages：只列图片、按修改时间倒序、过滤超限文件、元数据正确
 * - createImageRefs：去重、上限 4 张、文件必须存在
 *
 * 项目根解析依赖 getProjectById / getEffectiveProjectRoot，mock 到临时目录。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const mocks = vi.hoisted(() => ({
  projectRoot: '',
  getProjectById: vi.fn(),
}));

vi.mock('../src/main/services/project.js', () => ({
  getProjectById: mocks.getProjectById,
  getEffectiveProjectRoot: (project: { id: string; docs_dir?: string | null }) =>
    project.docs_dir ? path.resolve(project.docs_dir) : path.join(mocks.projectRoot, project.id),
}));

import {
  normalizeProjectImagePath,
  resolveProjectImage,
  readProjectImageDataUrl,
  listProjectImages,
  saveProjectImageDataUrl,
  createImageRefs,
  MAX_MESSAGE_IMAGES,
  MAX_IMAGE_BYTES,
  ProjectImageError,
} from '../src/services/project-image.js';

// 1x1 透明 PNG / 最小 JPEG / 最小 WebP（magic bytes 合法）
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG_BYTES = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2w==', 'base64');
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.alloc(4),
  Buffer.from('WEBP', 'ascii'),
]);
const dataUrl = (mime: string, buf: Buffer) => `data:${mime};base64,${buf.toString('base64')}`;

let tempDir: string;
let assetsDir: string;

const writeAsset = (name: string, buf: Buffer) => {
  fs.writeFileSync(path.join(assetsDir, name), buf);
};

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-proj-image-'));
  assetsDir = path.join(tempDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  mocks.projectRoot = tempDir;
  mocks.getProjectById.mockReturnValue({ id: 'proj_test', docs_dir: tempDir });
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('normalizeProjectImagePath — 路径归一与防护', () => {
  it('合法 assets 相对路径原样通过', () => {
    expect(normalizeProjectImagePath('assets/chat_ab12.png')).toBe('assets/chat_ab12.png');
    expect(normalizeProjectImagePath('assets/带空格 的图片.webp')).toBe(
      'assets/带空格 的图片.webp',
    );
  });

  it('反斜杠统一为正斜杠', () => {
    expect(normalizeProjectImagePath('assets\\chat_ab12.png')).toBe('assets/chat_ab12.png');
  });

  it('拒绝空路径', () => {
    expect(() => normalizeProjectImagePath('')).toThrow(ProjectImageError);
  });

  it('拒绝绝对路径与盘符路径', () => {
    expect(() => normalizeProjectImagePath('/etc/passwd.png')).toThrow(/相对路径/);
    expect(() => normalizeProjectImagePath('C:\\imgs\\a.png')).toThrow(/相对路径/);
    expect(() => normalizeProjectImagePath('E:/imgs/a.png')).toThrow(/相对路径/);
  });

  it('拒绝路径穿越：三段路径先被根目录校验拦截', () => {
    expect(() => normalizeProjectImagePath('assets/../secret.png')).toThrow(/根目录/);
    expect(() => normalizeProjectImagePath('../assets/a.png')).toThrow(ProjectImageError);
    expect(() => normalizeProjectImagePath('assets/./a.png')).toThrow(/根目录/);
  });

  it('拒绝路径穿越：两段路径进入 . / .. 分支', () => {
    expect(() => normalizeProjectImagePath('assets/..')).toThrow(/不能包含/);
    expect(() => normalizeProjectImagePath('assets/.')).toThrow(/不能包含/);
  });

  it('拒绝 assets 嵌套子目录（仅根目录）', () => {
    expect(() => normalizeProjectImagePath('assets/sub/a.png')).toThrow(/根目录/);
  });

  it('拒绝非法字符与控制字符', () => {
    expect(() => normalizeProjectImagePath('assets/bad<name>.png')).toThrow(/不支持的字符/);
    expect(() => normalizeProjectImagePath('assets/bad|name.png')).toThrow(/不支持的字符/);
    expect(() => normalizeProjectImagePath('assets/badname.png')).toThrow(/不支持的字符/);
  });
});

describe('saveProjectImageDataUrl — 上传落盘', () => {
  it('合法 PNG 写入 assets/chat_<hash>.png 并返回安全引用', () => {
    const ref = saveProjectImageDataUrl('proj_test', dataUrl('image/png', PNG_BYTES));
    expect(ref.path).toMatch(/^assets\/chat_[0-9a-f]{16}\.png$/);
    expect(ref.mediaType).toBe('image/png');
    expect(ref.sizeBytes).toBe(PNG_BYTES.length);
    const onDisk = fs.readFileSync(path.join(assetsDir, path.basename(ref.path)));
    expect(onDisk.equals(PNG_BYTES)).toBe(true);
  });

  it('JPEG / WebP 分别落为 .jpg / .webp', () => {
    const jpg = saveProjectImageDataUrl('proj_test', dataUrl('image/jpeg', JPEG_BYTES));
    expect(jpg.path).toMatch(/\.jpg$/);
    expect(jpg.mediaType).toBe('image/jpeg');
    const webp = saveProjectImageDataUrl('proj_test', dataUrl('image/webp', WEBP_BYTES));
    expect(webp.path).toMatch(/\.webp$/);
    expect(webp.mediaType).toBe('image/webp');
  });

  it('拒绝非图片 MIME', () => {
    expect(() =>
      saveProjectImageDataUrl('proj_test', dataUrl('text/plain', Buffer.from('hello'))),
    ).toThrow(/Base64 Data URL/);
  });

  it('拒绝 magic bytes 与声明 MIME 不符', () => {
    expect(() => saveProjectImageDataUrl('proj_test', dataUrl('image/png', JPEG_BYTES))).toThrow(
      /不匹配/,
    );
  });

  it('拒绝空内容', () => {
    expect(() => saveProjectImageDataUrl('proj_test', 'data:image/png;base64,')).toThrow(
      ProjectImageError,
    );
  });

  it('项目不存在时报错', () => {
    mocks.getProjectById.mockReturnValue(null);
    expect(() => saveProjectImageDataUrl('proj_ghost', dataUrl('image/png', PNG_BYTES))).toThrow(
      /项目不存在/,
    );
  });
});

describe('resolveProjectImage / readProjectImageDataUrl — 读取与防护', () => {
  it('合法图片可读取并编码为 data URL', () => {
    writeAsset('manual.png', PNG_BYTES);
    const dataUrlOut = readProjectImageDataUrl('proj_test', 'assets/manual.png');
    expect(dataUrlOut.startsWith('data:image/png;base64,')).toBe(true);
    expect(dataUrlOut).toContain(PNG_BYTES.toString('base64'));
  });

  it('拒绝非图片扩展名', () => {
    writeAsset('note.txt', PNG_BYTES);
    expect(() => resolveProjectImage('proj_test', 'assets/note.txt')).toThrow(/仅支持/);
  });

  it('拒绝内容与扩展名不符（伪装的 .png）', () => {
    writeAsset('fake.png', Buffer.from('this is not a png image at all........'));
    expect(() => resolveProjectImage('proj_test', 'assets/fake.png')).toThrow(/不匹配/);
  });

  it('拒绝超过 10 MiB 的文件', () => {
    const big = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    big[0] = 0x89;
    big[1] = 0x50;
    big[2] = 0x4e;
    big[3] = 0x47;
    writeAsset('big.png', big);
    expect(() => resolveProjectImage('proj_test', 'assets/big.png')).toThrow(/10 MiB/);
  });

  it('拒绝路径穿越与不存在文件', () => {
    expect(() => resolveProjectImage('proj_test', 'assets/../x.png')).toThrow(ProjectImageError);
    expect(() => resolveProjectImage('proj_test', 'assets/ghost.png')).toThrow(/不存在/);
  });

  it('拒绝符号链接（Windows 无权限时自动跳过）', () => {
    const target = path.join(tempDir, 'outside.png');
    fs.writeFileSync(target, PNG_BYTES);
    try {
      fs.symlinkSync(target, path.join(assetsDir, 'link.png'), 'file');
    } catch {
      // Windows 无开发者模式/管理员权限时无法创建符号链接，跳过本断言
      return;
    }
    expect(() => resolveProjectImage('proj_test', 'assets/link.png')).toThrow(/符号链接/);
  });
});

describe('listProjectImages — 列表', () => {
  it('assets 不存在时返回空数组', () => {
    fs.rmSync(assetsDir, { recursive: true, force: true });
    expect(listProjectImages('proj_test')).toEqual([]);
  });

  it('只列图片文件并过滤超限文件，元数据完整', () => {
    writeAsset('b.png', PNG_BYTES);
    writeAsset('a.jpg', JPEG_BYTES);
    writeAsset('c.webp', WEBP_BYTES);
    writeAsset('note.txt', Buffer.from('text'));
    const big = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    big.set([0x89, 0x50, 0x4e, 0x47], 0);
    writeAsset('big.png', big);

    const images = listProjectImages('proj_test');
    expect(images).toHaveLength(3);
    const names = images.map((i) => i.name);
    expect(names).toContain('a.jpg');
    expect(names).toContain('b.png');
    expect(names).toContain('c.webp');

    const jpg = images.find((i) => i.name === 'a.jpg')!;
    expect(jpg.path).toBe('assets/a.jpg');
    expect(jpg.mediaType).toBe('image/jpeg');
    expect(jpg.sizeBytes).toBe(JPEG_BYTES.length);
    expect(jpg.modifiedAt).toBeTruthy();
  });

  it('按修改时间倒序排列', () => {
    writeAsset('old.png', PNG_BYTES);
    writeAsset('new.png', PNG_BYTES);
    const old = new Date('2026-01-01T00:00:00Z');
    const future = new Date('2026-09-18T00:00:00Z');
    fs.utimesSync(path.join(assetsDir, 'old.png'), old, old);
    fs.utimesSync(path.join(assetsDir, 'new.png'), future, future);
    const images = listProjectImages('proj_test');
    expect(images[0].name).toBe('new.png');
    expect(images[1].name).toBe('old.png');
  });
});

describe('createImageRefs — 消息图片组包', () => {
  it('合法路径返回元数据引用', () => {
    writeAsset('a.png', PNG_BYTES);
    const refs = createImageRefs('proj_test', ['assets/a.png']);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({
      path: 'assets/a.png',
      mediaType: 'image/png',
      sizeBytes: PNG_BYTES.length,
    });
  });

  it('重复路径去重', () => {
    writeAsset('a.png', PNG_BYTES);
    const refs = createImageRefs('proj_test', ['assets/a.png', 'assets/a.png', 'assets/a.png']);
    expect(refs).toHaveLength(1);
  });

  it(`超过 ${MAX_MESSAGE_IMAGES} 张拒绝（按去重后计数）`, () => {
    const many = Array.from({ length: MAX_MESSAGE_IMAGES + 1 }, (_, i) => {
      const name = `img${i}.png`;
      writeAsset(name, PNG_BYTES);
      return `assets/${name}`;
    });
    expect(() => createImageRefs('proj_test', many)).toThrow(/最多/);
  });

  it('不存在的文件拒绝', () => {
    expect(() => createImageRefs('proj_test', ['assets/ghost.png'])).toThrow(/不存在/);
  });

  it('非法路径在组包阶段即拒绝', () => {
    expect(() => createImageRefs('proj_test', ['../x.png'])).toThrow(ProjectImageError);
  });
});
