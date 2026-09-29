import { describe, expect, it } from 'vitest';
import {
  cancelBackgroundTasks,
  drainBackgroundTasks,
  trackBackgroundTask,
} from '../src/utils/background-tasks.js';

describe('后台任务生命周期', () => {
  it('drain 等待未完成任务并吸收后续完成', async () => {
    let finish: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    trackBackgroundTask(pending);

    let drained = false;
    const drain = drainBackgroundTasks().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    finish();
    await drain;
    expect(drained).toBe(true);
  });

  it('cancel 调用可取消任务的回调并等待任务退出', async () => {
    let finish: () => void = () => undefined;
    let cancelled = false;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    trackBackgroundTask(pending, () => {
      cancelled = true;
      finish();
    });

    await cancelBackgroundTasks();
    expect(cancelled).toBe(true);
  });
});
