import type { AppEventChannel, AppEventMap } from '../contracts/app-events.js';

export interface AppEventPublisher {
  publish<K extends AppEventChannel>(channel: K, payload: AppEventMap[K]): void;
}

const NOOP_PUBLISHER: AppEventPublisher = {
  publish: () => undefined,
};

let publisher: AppEventPublisher = NOOP_PUBLISHER;

/** Install the Electron adapter once during main-process bootstrap; null restores the safe no-op. */
export const setAppEventPublisher = (next: AppEventPublisher | null): void => {
  publisher = next ?? NOOP_PUBLISHER;
};

/** Publish a typed main-to-renderer event. Calls before bootstrap are safely ignored. */
export const publishAppEvent = <K extends AppEventChannel>(
  channel: K,
  payload: AppEventMap[K],
): void => {
  publisher.publish(channel, payload);
};
