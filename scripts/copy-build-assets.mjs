import fs from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const directoryAssets = ['renderer', 'prompts', 'templates', 'builtin-skills'];
const requiredArtifacts = [
  'main/main.js',
  'services/embedding-worker.js',
  'renderer/index.html',
  'renderer/styles.css',
  'renderer/vendor/purify.min.js',
  'renderer/vendor/lucide.min.js',
  'renderer/vendor/marked.min.js',
  'renderer/vendor/highlight.min.js',
  'renderer/vendor/atom-one-dark.min.css',
  'renderer/vendor/licenses/lucide.txt',
  'renderer/vendor/licenses/marked.txt',
  'renderer/vendor/licenses/highlight.js.txt',
  'renderer/vendor/THIRD_PARTY_NOTICES.md',
  'prompts/system-prompt.md',
  'prompts/doc-summary-prompt.md',
  'templates/mini-gdd.md',
  'templates/standard-gdd.md',
  'config/game-breakdown-framework.yaml',
  'config/design-framework.yaml',
];

const collectFiles = async (root) => {
  const files = [];
  const visit = async (current, prefix = '') => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const relative = path.posix.join(prefix, entry.name);
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(absolute, relative);
      else if (entry.isFile()) files.push(relative);
    }
  };
  await visit(root);
  return files.sort();
};

const assertDirectory = async (directory, label) => {
  let stat;
  try {
    stat = await fs.stat(directory);
  } catch {
    throw new Error(`构建资源目录不存在：${label}`);
  }
  if (!stat.isDirectory()) throw new Error(`构建资源目录不是目录：${label}`);
};

const rendererVendorSources = [
  ['node_modules/lucide/dist/umd/lucide.min.js', 'renderer/vendor/lucide.min.js'],
  ['node_modules/marked/marked.min.js', 'renderer/vendor/marked.min.js'],
  [
    'node_modules/highlight.js/styles/atom-one-dark.min.css',
    'renderer/vendor/atom-one-dark.min.css',
  ],
  ['node_modules/lucide/LICENSE', 'renderer/vendor/licenses/lucide.txt'],
  ['node_modules/marked/LICENSE.md', 'renderer/vendor/licenses/marked.txt'],
  ['node_modules/highlight.js/LICENSE', 'renderer/vendor/licenses/highlight.js.txt'],
];

const copyRendererVendorAssets = async (root, vendorDir) => {
  const licensesDir = path.join(vendorDir, 'licenses');
  await fs.mkdir(licensesDir, { recursive: true });
  for (const [source, target] of rendererVendorSources) {
    const sourcePath = path.join(root, source);
    const stat = await fs.stat(sourcePath).catch(() => null);
    if (!stat?.isFile() || stat.size === 0) {
      throw new Error(`本地 renderer 依赖或许可证缺失：${source}`);
    }
    const vendorRelativePath = target.replace(/^renderer\/vendor\//, '');
    const targetPath = path.join(vendorDir, vendorRelativePath);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.copyFile(sourcePath, targetPath);
  }

  const entryPoint = path.join(root, 'scripts/highlight-browser-entry.js');
  const entryStat = await fs.stat(entryPoint).catch(() => null);
  if (!entryStat?.isFile() || entryStat.size === 0) {
    throw new Error('highlight.js 浏览器入口缺失：scripts/highlight-browser-entry.js');
  }
  await build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['es2020'],
    minify: true,
    legalComments: 'none',
    outfile: path.join(vendorDir, 'highlight.min.js'),
  });
};

export const validateBuildArtifacts = async (root) => {
  const distDir = path.join(root, 'dist');
  for (const relative of requiredArtifacts) {
    try {
      const stat = await fs.stat(path.join(distDir, relative));
      if (!stat.isFile() || stat.size === 0) throw new Error('empty');
    } catch {
      throw new Error(`构建产物缺失或为空：dist/${relative}`);
    }
  }

  const rendererHtml = await fs.readFile(path.join(root, 'dist/renderer/index.html'), 'utf-8');
  const remoteResourceTag = /<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*['"]https?:\/\//i;
  if (remoteResourceTag.test(rendererHtml)) {
    throw new Error('renderer index.html 仍包含远程脚本或样式资源');
  }

  const sourceSkillDir = path.join(root, 'src', 'builtin-skills');
  const sourceSkills = (await fs.readdir(sourceSkillDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  if (sourceSkills.length === 0) throw new Error('未发现内置 Skill 源目录');

  for (const skillName of sourceSkills) {
    const manifest = path.join(distDir, 'builtin-skills', skillName, 'SKILL.md');
    const stat = await fs.stat(manifest).catch(() => null);
    if (!stat?.isFile() || stat.size === 0) {
      throw new Error(`构建产物缺失内置 Skill：dist/builtin-skills/${skillName}/SKILL.md`);
    }
  }

  for (const relative of ['renderer', 'prompts', 'templates', 'builtin-skills']) {
    const sourceDir = path.join(root, 'src', relative);
    const outputDir = path.join(distDir, relative);
    const expected = await collectFiles(sourceDir);
    for (const file of expected) {
      const stat = await fs.stat(path.join(outputDir, file)).catch(() => null);
      if (!stat?.isFile() || stat.size === 0) {
        throw new Error(`复制产物不完整：dist/${relative}/${file}`);
      }
    }
  }

  const yamlFiles = (await fs.readdir(path.join(root, 'src', 'config'))).filter((file) =>
    file.endsWith('.yaml'),
  );
  if (yamlFiles.length === 0) throw new Error('未发现 config YAML 源文件');
  for (const file of yamlFiles) {
    const stat = await fs.stat(path.join(distDir, 'config', file)).catch(() => null);
    if (!stat?.isFile() || stat.size === 0) {
      throw new Error(`构建产物缺失配置文件：dist/config/${file}`);
    }
  }
};

export const copyBuildAssets = async (root) => {
  const sourceRoot = path.join(root, 'src');
  const distRoot = path.join(root, 'dist');
  await fs.mkdir(distRoot, { recursive: true });

  for (const name of directoryAssets) {
    await assertDirectory(path.join(sourceRoot, name), `src/${name}`);
  }

  const yamlSourceDir = path.join(sourceRoot, 'config');
  await assertDirectory(yamlSourceDir, 'src/config');
  const yamlFiles = (await fs.readdir(yamlSourceDir)).filter((file) => file.endsWith('.yaml'));
  if (yamlFiles.length === 0) throw new Error('未发现 config YAML 源文件');

  for (const name of directoryAssets) {
    const target = path.join(distRoot, name);
    await fs.rm(target, { recursive: true, force: true });
    await fs.cp(path.join(sourceRoot, name), target, { recursive: true, errorOnExist: true });
  }

  const sourceVendorDir = path.join(sourceRoot, 'renderer/vendor');
  await copyRendererVendorAssets(root, sourceVendorDir);
  const distVendorDir = path.join(distRoot, 'renderer/vendor');
  await fs.rm(distVendorDir, { recursive: true, force: true });
  await fs.cp(sourceVendorDir, distVendorDir, { recursive: true, errorOnExist: true });

  const configTarget = path.join(distRoot, 'config');
  await fs.mkdir(configTarget, { recursive: true });
  for (const file of yamlFiles) {
    const source = path.join(yamlSourceDir, file);
    const target = path.join(configTarget, file);
    await fs.rm(target, { force: true });
    await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  }

  await validateBuildArtifacts(root);
};

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const root = path.resolve(path.dirname(scriptPath), '..');
  copyBuildAssets(root).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
