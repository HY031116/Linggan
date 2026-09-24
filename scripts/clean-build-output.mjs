import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const cleanBuildOutput = async (root) => {
  const resolvedRoot = path.resolve(root);
  const distDir = path.join(resolvedRoot, 'dist');
  if (path.dirname(distDir) !== resolvedRoot || path.basename(distDir) !== 'dist') {
    throw new Error('拒绝清理非项目 dist 目录');
  }
  await fs.rm(distDir, { recursive: true, force: true });
};

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const root = path.resolve(path.dirname(scriptPath), '..');
  cleanBuildOutput(root).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
