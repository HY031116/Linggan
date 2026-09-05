import { describe, expect, it } from 'vitest';
import {
  createGenerationEventSender,
  respond,
  respondError,
  type IpcEventSender,
} from '../src/main/ipc/chat-shared.js';

describe('chat 生成事件身份', () => {
  it('统一发送器为实时事件、完成事件和错误事件附加同一身份', () => {
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const rawSender: IpcEventSender = {
      send: (channel, payload) => sent.push({ channel, payload }),
    };
    const identity = {
      projectId: 'project-a',
      conversationId: 'conversation-a',
      requestId: 'request-a',
    };
    const sender = createGenerationEventSender(rawSender, identity);

    sender.send('chat:stream-token', { content: 'token' });
    const done = respond(sender, {
      content: 'done',
      type: 'text',
      projectId: 'project-a',
      conversationId: 'conversation-a',
    });
    respondError(sender, 'failed', 'TEST_ERROR');

    expect(sent).toEqual([
      {
        channel: 'chat:stream-token',
        payload: { content: 'token', ...identity },
      },
      {
        channel: 'chat:stream-done',
        payload: { toolCalls: 0, content: 'done', type: 'text', ...identity },
      },
      {
        channel: 'chat:stream-error',
        payload: { error: 'failed', code: 'TEST_ERROR', ...identity },
      },
    ]);
    expect(done.data).toMatchObject(identity);
  });
});
