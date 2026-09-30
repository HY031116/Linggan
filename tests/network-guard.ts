import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import workerThreads from 'node:worker_threads';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export interface NetworkAttemptGuard {
  attempts: string[];
  reject: (target: string) => never;
  clearAttempts: () => void;
  assertNoAttempts: () => void;
}

export const createNetworkAttemptGuard = (): NetworkAttemptGuard => {
  const attempts: string[] = [];
  return {
    attempts,
    reject: (target: string): never => {
      attempts.push(target);
      throw new Error(`测试禁止真实网络请求：${target}`);
    },
    clearAttempts: () => {
      attempts.length = 0;
    },
    assertNoAttempts: () => {
      if (attempts.length > 0) {
        throw new Error(
          `检测到 ${attempts.length} 次未授权网络请求：\n${attempts.map((item) => `- ${item}`).join('\n')}`,
        );
      }
    },
  };
};

const guard = createNetworkAttemptGuard();
const workerLogPath = path.join(
  os.tmpdir(),
  `linggan-network-guard-${process.pid}-${Math.random().toString(36).slice(2)}.log`,
);
fs.writeFileSync(workerLogPath, '', 'utf-8');
process.env.LINGGAN_TEST_NETWORK_LOG = workerLogPath;

const describeFetchTarget = (input: RequestInfo | URL): string => {
  if (input instanceof URL) return input.href;
  if (typeof input === 'string') return input;
  return input.url;
};

globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> =>
  guard.reject(describeFetchTarget(input))) as typeof fetch;

const describeNodeTarget = (args: unknown[]): string => {
  const first = args[0];
  if (first instanceof URL || typeof first === 'string') return String(first);
  if (first && typeof first === 'object') {
    const options = first as { protocol?: string; hostname?: string; host?: string; path?: string };
    return `${options.protocol || ''}//${options.hostname || options.host || 'unknown'}${options.path || ''}`;
  }
  return 'unknown node:http(s) request';
};

for (const [protocol, client] of [
  ['http:', http],
  ['https:', https],
] as const) {
  client.request = ((...args: Parameters<typeof client.request>) =>
    guard.reject(`${protocol}${describeNodeTarget(args)}`)) as typeof client.request;
  client.get = ((...args: Parameters<typeof client.get>) =>
    guard.reject(`${protocol}${describeNodeTarget(args)}`)) as typeof client.get;
}
const originalWorker = workerThreads.Worker;
workerThreads.Worker = class GuardedWorker extends originalWorker {
  constructor(filename: string | URL, options: workerThreads.WorkerOptions = {}) {
    const requestedExecArgv = options.execArgv ?? process.execArgv;
    const bootstrap = new URL('./network-guard-bootstrap.mjs', import.meta.url).pathname;
    super(filename, {
      ...options,
      execArgv: [...requestedExecArgv, '--import', bootstrap],
    });
  }
} as typeof workerThreads.Worker;
syncBuiltinESMExports();

export const getWorkerNetworkLogPath = (): string => workerLogPath;

export const clearNetworkAttemptsForProbe = (): void => {
  guard.clearAttempts();
  fs.writeFileSync(workerLogPath, '', 'utf-8');
};

export const assertNoUnexpectedNetworkAttempts = (): void => {
  guard.assertNoAttempts();
  const workerAttempts = fs.readFileSync(workerLogPath, 'utf-8').trim();
  if (workerAttempts) {
    throw new Error(`Worker 线程检测到真实网络请求：\n${workerAttempts}`);
  }
};
