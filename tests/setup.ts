import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach } from 'vitest';
import { cancelBackgroundTasks, drainBackgroundTasks } from '../src/utils/background-tasks.js';
import { assertNoUnexpectedNetworkAttempts, getWorkerNetworkLogPath } from './network-guard.js';

const testDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), `linggan-vitest-${process.pid}-`));
const protectedEnvKeys = [
  'LLM_API_KEY',
  'LLM_BASE_URL',
  'LLM_MODEL',
  'TAVILY_API_KEY',
  'LINGGAN_TEST_DATA_DIR',
] as const;
const originalEnv = new Map(protectedEnvKeys.map((key) => [key, process.env[key]]));
const clearCredentialEnvironment = (): void => {
  for (const key of protectedEnvKeys) delete process.env[key];
};

process.env.LINGGAN_TEST_DATA_DIR = testDataRoot;
clearCredentialEnvironment();

beforeEach(() => {
  clearCredentialEnvironment();
});

afterEach(async () => {
  await cancelBackgroundTasks();
  await drainBackgroundTasks();
  try {
    const llm = await import('../src/services/llm.js');
    llm.resetLLMProvider?.();
  } catch {
    // Some suites replace the complete LLM module; no singleton exists to reset there.
  }
  clearCredentialEnvironment();
  assertNoUnexpectedNetworkAttempts();
});

afterAll(() => {
  fs.rmSync(testDataRoot, { recursive: true, force: true });
  fs.rmSync(getWorkerNetworkLogPath(), { force: true });
  for (const key of protectedEnvKeys) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
