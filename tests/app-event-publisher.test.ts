import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppEventChannel, AppEventMap } from '../src/contracts/app-events.js';
import { createRendererEventPublisher } from '../src/main/event-publisher.js';
import {
  publishAppEvent,
  setAppEventPublisher,
  type AppEventPublisher,
} from '../src/services/app-events.js';

afterEach(() => setAppEventPublisher(null));

describe('createRendererEventPublisher', () => {
  it('resolves the target for each event and skips missing or destroyed windows', () => {
    const send = vi.fn();
    let destroyed = true;
    let target: {
      isDestroyed: () => boolean;
      send: (channel: string, payload: unknown) => void;
    } | null = null;
    const publisher = createRendererEventPublisher(() => target);

    publisher.publish('design-task:changed', { action: 'create', taskId: 'task_1' });
    target = {
      isDestroyed: () => destroyed,
      send,
    };
    publisher.publish('design-task:changed', { action: 'confirm', taskId: 'task_1' });
    destroyed = false;
    publisher.publish('design-task:changed', { action: 'advance', taskId: 'task_1' });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('design-task:changed', {
      action: 'advance',
      taskId: 'task_1',
    });
  });

  it('preserves synchronous event order for bursts emitted in one turn', () => {
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const publisher = createRendererEventPublisher(() => ({
      isDestroyed: () => false,
      send: (channel, payload) => sent.push({ channel, payload }),
    }));

    publisher.publish('chat:ask-user', {
      projectId: 'project_1',
      conversationId: 'conversation_1',
      requestId: 'request_1',
      questionId: 'question_1',
      question: '选择哪种战斗节奏？',
      options: ['快节奏', '策略型'],
    });
    publisher.publish('design-task:changed', { action: 'create', taskId: 'task_1' });
    publisher.publish('design-task:changed', { action: 'confirm', taskId: 'task_1' });

    expect(sent.map((event) => event.channel)).toEqual([
      'chat:ask-user',
      'design-task:changed',
      'design-task:changed',
    ]);
    expect(sent.map((event) => event.payload)).toEqual([
      expect.objectContaining({ questionId: 'question_1' }),
      { action: 'create', taskId: 'task_1' },
      { action: 'confirm', taskId: 'task_1' },
    ]);
  });
});

describe('app event publisher injection', () => {
  it('is a safe no-op before bootstrap and forwards typed events after installation', () => {
    const received: Array<{ channel: string; payload: unknown }> = [];
    const publisher: AppEventPublisher = {
      publish<K extends AppEventChannel>(channel: K, payload: AppEventMap[K]) {
        received.push({ channel, payload });
      },
    };

    setAppEventPublisher(null);
    publishAppEvent('design-task:changed', { action: 'create', taskId: 'task_1' });
    setAppEventPublisher(publisher);
    publishAppEvent('design-task:changed', { action: 'resume', taskId: 'task_1' });

    expect(received).toEqual([
      { channel: 'design-task:changed', payload: { action: 'resume', taskId: 'task_1' } },
    ]);
  });
});
