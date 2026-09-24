import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error The .mjs build utility is exercised directly by its exported functions.
import { copyBuildAssets } from '../scripts/copy-build-assets.mjs';
// @ts-expect-error The .mjs cleanup utility is exercised directly by its exported function.
import { cleanBuildOutput } from '../scripts/clean-build-output.mjs';

const roots: string[] = [];

const makeBuildFixture = async (omit?: string): Promise<string> => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'linggan-build-fixture-'));
  roots.push(root);
  const files = [
    'src/renderer/index.html',
    'src/renderer/styles.css',
    'src/renderer/vendor/purify.min.js',
    'src/renderer/vendor/THIRD_PARTY_NOTICES.md',
    'node_modules/lucide/dist/umd/lucide.min.js',
    'node_modules/lucide/LICENSE',
    'node_modules/marked/marked.min.js',
    'node_modules/marked/LICENSE.md',
    'node_modules/highlight.js/styles/atom-one-dark.min.css',
    'node_modules/highlight.js/LICENSE',
    'node_modules/highlight.js/lib/common',
    'scripts/highlight-browser-entry.js',
    'src/prompts/system-prompt.md',
    'src/prompts/doc-summary-prompt.md',
    'src/templates/mini-gdd.md',
    'src/templates/standard-gdd.md',
    'src/config/game-breakdown-framework.yaml',
    'src/config/design-framework.yaml',
    'src/builtin-skills/example/SKILL.md',
    'dist/main/main.js',
    'dist/services/embedding-worker.js',
  ];
  for (const relative of files) {
    if (relative === omit) continue;
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const content =
      relative === 'scripts/highlight-browser-entry.js'
        ? "import hljs from 'highlight.js/lib/common'; window.hljs = hljs;"
        : relative === 'node_modules/highlight.js/lib/common'
          ? 'module.exports = { highlight() {}, highlightAuto() {}, getLanguage() { return false; } };'
          : 'fixture';
    await fs.writeFile(target, content, 'utf-8');
  }
  return root;
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('构建输出清理', () => {
  it('只删除项目 dist 目录，保留项目其他文件', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'linggan-clean-build-'));
    roots.push(root);
    await fs.mkdir(path.join(root, 'dist/main'), { recursive: true });
    await fs.writeFile(path.join(root, 'dist/main/stale.js'), 'stale');
    await fs.writeFile(path.join(root, 'data.txt'), 'preserve');

    await cleanBuildOutput(root);

    await expect(fs.stat(path.join(root, 'dist'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile(path.join(root, 'data.txt'), 'utf-8')).resolves.toBe('preserve');
  });
});

describe('构建资源清单', () => {
  it('清理旧 renderer 资源后复制完整 manifest', async () => {
    const root = await makeBuildFixture();
    const staleFile = path.join(root, 'dist/renderer/stale.js');
    await fs.mkdir(path.dirname(staleFile), { recursive: true });
    await fs.writeFile(staleFile, 'stale');

    await copyBuildAssets(root);

    await expect(fs.readFile(path.join(root, 'dist/renderer/index.html'), 'utf-8')).resolves.toBe(
      'fixture',
    );
    await expect(fs.stat(staleFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fs.readFile(path.join(root, 'dist/builtin-skills/example/SKILL.md'), 'utf-8'),
    ).resolves.toBe('fixture');
  });

  it('缺失的源 prompt 即使 dist 有旧残留也必须让构建失败', async () => {
    const root = await makeBuildFixture('src/prompts/doc-summary-prompt.md');
    const stalePrompt = path.join(root, 'dist/prompts/doc-summary-prompt.md');
    await fs.mkdir(path.dirname(stalePrompt), { recursive: true });
    await fs.writeFile(stalePrompt, 'stale', 'utf-8');

    await expect(copyBuildAssets(root)).rejects.toThrow(
      '构建产物缺失或为空：dist/prompts/doc-summary-prompt.md',
    );
  });

  it('拒绝仍引用远程 CDN 的 renderer 页面', async () => {
    const root = await makeBuildFixture();
    await fs.writeFile(
      path.join(root, 'src/renderer/index.html'),
      '<script src="https://cdn.example.test/asset.js"></script>',
      'utf-8',
    );
    await expect(copyBuildAssets(root)).rejects.toThrow(
      'renderer index.html 仍包含远程脚本或样式资源',
    );
  });

  it('缺少编译后的 Worker 入口时校验失败', async () => {
    const root = await makeBuildFixture('dist/services/embedding-worker.js');
    await expect(copyBuildAssets(root)).rejects.toThrow(
      '构建产物缺失或为空：dist/services/embedding-worker.js',
    );
  });
});
