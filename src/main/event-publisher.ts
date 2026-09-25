import type { AppEventChannel, AppEventMap } from '../contracts/app-events.js';
import type { AppEventPublisher } from '../services/app-events.js';
import { logger } from '../utils/logger.js';

export interface RendererEventTarget {
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
}

/** Keep Electron window lookup at the app boundary and resolve the target for every event. */
export const createRendererEventPublisher = (
  getTarget: () => RendererEventTarget | null,
): AppEventPublisher => ({
  publish<K extends AppEventChannel>(channel: K, payload: AppEventMap[K]): void {
    const target = getTarget();
    if (!target || target.isDestroyed()) return;
    try {
      target.send(channel, payload);
    } catch (error) {
      logger.warn({ error, channel }, '推送应用事件到渲染进程失败');
    }
  },
});
