import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directoryAssets = ['renderer', 'prompts', 'templates', 'builtin-skills'];
const requiredArtifacts = [
  'main/main.js',
  'services/embedding-worker.js',
  'renderer/index.html',
  'renderer/styles.css',
  'renderer/vendor/purify.min.js',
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

const assertNonEmptyFile = async (file, message) => {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile() || stat.size === 0) throw new Error(message);
};

export const validateBuildArtifacts = async (root) => {
  const distDir = path.join(root, 'dist');
  for (const relative of requiredArtifacts) {
    await assertNonEmptyFile(path.join(distDir, relative), `构建产物缺失或为空：dist/${relative}`);
  }

  const sourceSkillDir = path.join(root, 'src', 'builtin-skills');
  const skillEntries = await fs.readdir(sourceSkillDir, { withFileTypes: true });
  const sourceSkills = skillEntries.filter((entry) => entry.isDirectory());
  if (sourceSkills.length === 0) throw new Error('未发现内置 Skill 源目录');

  for (const skill of sourceSkills) {
    const manifest = path.join(distDir, 'builtin-skills', skill.name, 'SKILL.md');
    await assertNonEmptyFile(
      manifest,
      `构建产物缺失内置 Skill：dist/builtin-skills/${skill.name}/SKILL.md`,
    );
  }

  for (const relative of directoryAssets) {
    const sourceDir = path.join(root, 'src', relative);
    const outputDir = path.join(distDir, relative);
    const expected = await collectFiles(sourceDir);
    if (expected.length === 0) throw new Error(`构建资源目录为空：src/${relative}`);
    for (const file of expected) {
      await assertNonEmptyFile(
        path.join(outputDir, file),
        `复制产物不完整：dist/${relative}/${file}`,
      );
    }
  }

  const yamlSourceDir = path.join(root, 'src', 'config');
  const yamlFiles = (await fs.readdir(yamlSourceDir)).filter((file) => file.endsWith('.yaml'));
  if (yamlFiles.length === 0) throw new Error('未发现 config YAML 源文件');
  for (const file of yamlFiles) {
    await assertNonEmptyFile(
      path.join(distDir, 'config', file),
      `构建产物缺失配置文件：dist/config/${file}`,
    );
  }
};

export const copyBuildAssets = async (root) => {
  const sourceRoot = path.join(root, 'src');
  const distRoot = path.join(root, 'dist');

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

  const configTarget = path.join(distRoot, 'config');
  await fs.rm(configTarget, { recursive: true, force: true });
  await fs.mkdir(configTarget, { recursive: true });
  for (const file of yamlFiles) {
    await fs.copyFile(path.join(yamlSourceDir, file), path.join(configTarget, file));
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
