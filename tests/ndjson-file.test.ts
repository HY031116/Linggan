import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ root: '' }));
vi.mock('../src/main/services/project.js', () => ({
  validateProjectRootIsolation: () => ({ ok: true }),
  getProjectById: (id: string) => (id === 'p' ? { id, docs_dir: mocks.root } : null),
}));
import {
  readNdjsonFile,
  validateNdjsonBuffer,
} from '../src/services/structured-files/ndjson-file.js';
import { scanProjectFiles } from '../src/main/services/project-file.js';
beforeEach(() => {
  mocks.root = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-ndjson-'));
});
afterEach(() => {
  fs.rmSync(mocks.root, { recursive: true, force: true });
});

it.each(['ndjson', 'jsonl'])('识别 %s 并分页无损读取含 BOM、空行、CRLF 和大整数的原文', (ext) => {
  const text = '{"id":900719925474099312345}\r\n\r\n{"text":"中文\\n字符串"}\r\n';
  const file = `records.${ext}`;
  fs.writeFileSync(path.join(mocks.root, file), '\ufeff' + text);
  expect(scanProjectFiles('p').files[0]).toMatchObject({
    path: file,
    kind: 'json',
    readable: true,
  });
  let offset = 0;
  let assembled = '';
  while (offset < text.length) {
    const page = readNdjsonFile('p', file, offset, 10);
    assembled += page.content;
    if (page.nextOffset === null) break;
    expect(page.nextOffset).toBeGreaterThan(offset);
    offset = page.nextOffset;
  }
  expect(assembled).toBe(text);
  expect(readNdjsonFile('p', file, text.length + 100).nextOffset).toBeNull();
});
it('坏记录返回物理行号，拒绝非法 UTF-8；空文件可读取', () => {
  expect(() => validateNdjsonBuffer(Buffer.from('{}\n\n{"bad":}\n'))).toThrow('第 3 行');
  expect(() => validateNdjsonBuffer(Buffer.from([0xff]))).toThrow('UTF-8');
  expect(validateNdjsonBuffer(Buffer.from(''))).toBe('');
  expect(validateNdjsonBuffer(Buffer.from('null\n123\n"text"\n[]'))).toBe('null\n123\n"text"\n[]');
});
it('仍拒绝跨项目和目录穿越', () => {
  expect(() => readNdjsonFile('other', 'records.ndjson')).toThrow();
  expect(() => readNdjsonFile('p', '../records.ndjson')).toThrow();
});
