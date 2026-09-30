import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { Worker } from 'node:worker_threads';
import {
  assertNoUnexpectedNetworkAttempts,
  clearNetworkAttemptsForProbe,
  createNetworkAttemptGuard,
  getWorkerNetworkLogPath,
} from './network-guard.js';

describe('测试出网守卫', () => {
  it('底层调用吞掉 fetch 异常时，teardown 仍能发现请求尝试', async () => {
    const guard = createNetworkAttemptGuard();

    const guardedFetch = async (): Promise<void> => {
      guard.reject('https://example.invalid/probe');
    };
    await guardedFetch().catch(() => undefined);

    expect(guard.attempts).toEqual(['https://example.invalid/probe']);
    expect(() => guard.assertNoAttempts()).toThrow('检测到 1 次未授权网络请求');
  });

  it('主线程 fetch、http 和 https 的失败请求仍会被 teardown 记录', async () => {
    await fetch('https://example.invalid/fetch-probe').catch(() => undefined);
    try {
      http.get('http://example.invalid/http-probe');
    } catch {
      // 模拟业务层吞掉连接异常。
    }
    try {
      https.request('https://example.invalid/https-probe');
    } catch {
      // 模拟业务层吞掉连接异常。
    }

    expect(() => assertNoUnexpectedNetworkAttempts()).toThrow('检测到 3 次未授权网络请求');
    clearNetworkAttemptsForProbe();
  });

  it('Worker 线程有独立拒网守卫，且尝试会回传 teardown 记录', async () => {
    const worker = new Worker(new URL('./fixtures/network-guard-probe.mjs', import.meta.url), {
      execArgv: [],
    });
    const message = await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    await worker.terminate();

    expect(message).toBe('blocked');
    expect(fs.readFileSync(getWorkerNetworkLogPath(), 'utf-8')).toContain(
      'https://example.invalid/worker-probe',
    );
    fs.writeFileSync(getWorkerNetworkLogPath(), '', 'utf-8');
  });
});
