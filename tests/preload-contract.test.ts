import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: mocks.expose },
  ipcRenderer: {
    invoke: mocks.invoke,
    on: mocks.on,
    removeListener: mocks.removeListener,
  },
}));

import '../src/main/preload.js';

type PreloadApi = {
  document: {
    get: (id: string) => Promise<unknown>;
  };
  chat: {
    onStreamToken: (callback: (data: { content: string }) => void) => () => void;
  };
};

const getApi = (): PreloadApi => mocks.expose.mock.calls[0][1] as PreloadApi;

describe('preload contract facade', () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.on.mockReset();
    mocks.removeListener.mockReset();
  });

  it('keeps document request channel and payload shape', async () => {
    mocks.invoke.mockResolvedValue({ success: true, data: { id: 'd1' } });
    const api = getApi();
    await api.document.get('d1');
    expect(mocks.invoke).toHaveBeenCalledWith('document:get', { id: 'd1' });
  });

  it('returns an unsubscribe that removes the registered event listener', () => {
    const api = getApi();
    const callback = vi.fn();
    const unsubscribe = api.chat.onStreamToken(callback);
    const listener = mocks.on.mock.calls[0][1];
    const eventPayload = {
      content: 'token',
      projectId: 'p1',
      conversationId: 'c1',
      requestId: 'r1',
    };

    listener({}, eventPayload);
    expect(callback).toHaveBeenCalledWith(eventPayload);
    unsubscribe();
    expect(mocks.removeListener).toHaveBeenCalledWith('chat:stream-token', listener);
  });
});
