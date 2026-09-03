import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/config/index.js', () => ({
  getConfig: () => ({
    llm: {
      provider: 'custom',
      api_key: 'test-key',
      base_url: 'https://example.test/v1',
      model: 'test-model',
      temperature: 0.7,
      max_tokens: 1000,
    },
  }),
  saveConfig: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { LLMProvider } from '../src/services/llm.js';

const sseResponse = (lines: string[]): Response => {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const line of lines) controller.enqueue(encoder.encode(`data: ${line}\n\n`));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
};

describe('LLMProvider tool arguments stream', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('逐片转发 post_message 参数，并在完整 JSON 后触发 ready', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_1',
                      function: { name: 'post_message', arguments: '{"content":"实时' },
                    },
                  ],
                },
              },
            ],
          }),
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: '发言"}' } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
        ]),
      ),
    );
    const deltas: string[] = [];
    const ready = vi.fn();

    const result = await new LLMProvider().chatStream([], () => {}, {
      onToolCallArgumentsDelta: ({ delta }) => deltas.push(delta),
      onToolCallReady: ready,
    });

    expect(deltas.join('')).toBe('{"content":"实时发言"}');
    expect(ready).toHaveBeenCalledWith({
      index: 0,
      id: 'call_1',
      name: 'post_message',
      arguments: { content: '实时发言' },
    });
    expect(result.finishReason).toBe('tool_calls');
  });
});
