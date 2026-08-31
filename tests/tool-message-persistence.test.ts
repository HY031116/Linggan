import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ToolCall } from '../src/services/llm.js';
import type { ConversationState } from '../src/main/ipc/conversation-state.js';

// Mock 持久层（捕获 addMessage 调用参数）
const { mockPersistMessage } = vi.hoisted(() => ({
  mockPersistMessage: vi.fn(),
}));
vi.mock('../src/main/services/conversation.js', () => ({
  addMessage: mockPersistMessage,
  deleteLastMessage: vi.fn(),
}));

const mockedDeleteLast = vi.mocked(deleteLastMessage);

// Mock logger
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { addMessage, trimOrphanToolMessages } from '../src/main/ipc/chat-shared.js';
import { deleteLastMessage } from '../src/main/services/conversation.js';

const mockedPersist = mockPersistMessage;

const makeConv = (overrides: Partial<ConversationState> = {}): ConversationState => ({
  messages: [{ role: 'system', content: 'sys' }],
  guideState: null,
  guideMode: 'none',
  templateId: 'mini',
  conversationId: 'conv_test',
  projectId: 'proj_test',
  permissionMode: 'edit',
  attachedDocIds: [],
  abortController: null,
  lastCreatedDocId: null,
  lastUpdatedDocIds: [],
  recentToolResults: [],
  activeSkillIds: [],
  ...overrides,
});

const makeToolCall = (id: string): ToolCall => ({
  id,
  type: 'function',
  function: { name: 'get_document', arguments: '{"doc_id":"d1"}' },
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('addMessage — 工具消息持久化透传', () => {
  it('H1: 普通文本消息不传 toolCalls/toolCallId', () => {
    const conv = makeConv();
    addMessage(conv, 'user', '你好');
    expect(mockedPersist).toHaveBeenCalledWith(
      'conv_test',
      'user',
      '你好',
      expect.any(Number),
      undefined,
      undefined,
      undefined, // agentMeta（多智能体讨论板，普通消息为空）
    );
    expect(conv.messages[conv.messages.length - 1]).toEqual({ role: 'user', content: '你好' });
  });

  it('H2: assistant tool_calls 消息透传 toolCalls（token_count 含 tool_calls 开销）', () => {
    const conv = makeConv();
    const toolCalls = [makeToolCall('tc1')];
    addMessage(conv, 'assistant', '', { toolCalls });
    expect(mockedPersist).toHaveBeenCalledWith(
      'conv_test',
      'assistant',
      '',
      expect.any(Number), // token_count 现在纳入 tool_calls 开销，不再恒为 0
      toolCalls,
      undefined,
      undefined,
    );
    const last = conv.messages[conv.messages.length - 1];
    expect(last.role).toBe('assistant');
    expect(last.tool_calls).toEqual(toolCalls);
    // tool_calls 携带函数名和参数，token_count 应大于 0
    const tokenCount = mockedPersist.mock.calls[0][3];
    expect(tokenCount).toBeGreaterThan(0);
  });

  it('H3: tool 结果消息透传 toolCallId', () => {
    const conv = makeConv();
    addMessage(conv, 'tool', '文档内容...', { toolCallId: 'tc1' });
    expect(mockedPersist).toHaveBeenCalledWith(
      'conv_test',
      'tool',
      '文档内容...',
      expect.any(Number),
      undefined,
      'tc1',
      undefined,
    );
    const last = conv.messages[conv.messages.length - 1];
    expect(last.role).toBe('tool');
    expect(last.tool_call_id).toBe('tc1');
  });

  it('H4: agentMeta（多智能体讨论板 JSON）透传到持久化层', () => {
    const conv = makeConv();
    const meta = JSON.stringify([{ id: 'team_1', kind: 'roundtable', transcript: [] }]);
    addMessage(conv, 'assistant', '圆桌结论……', { agentMeta: meta });
    expect(mockedPersist).toHaveBeenCalledWith(
      'conv_test',
      'assistant',
      '圆桌结论……',
      expect.any(Number),
      undefined,
      undefined,
      meta,
    );
    // agentMeta 仅持久化给前端回放，不进入 LLM 上下文消息
    const last = conv.messages[conv.messages.length - 1];
    expect(last.role).toBe('assistant');
    expect((last as Record<string, unknown>).agentMeta).toBeUndefined();
  });

  it('H4: 工具消息被追加到 conv.messages 保持顺序', () => {
    const conv = makeConv();
    addMessage(conv, 'user', '问题');
    addMessage(conv, 'assistant', '', { toolCalls: [makeToolCall('tc1')] });
    addMessage(conv, 'tool', '结果', { toolCallId: 'tc1' });
    addMessage(conv, 'assistant', '最终回答');
    expect(conv.messages).toHaveLength(5); // system + 4
    expect(conv.messages[1].content).toBe('问题');
    expect(conv.messages[2].tool_calls).toBeDefined();
    expect(conv.messages[3].tool_call_id).toBe('tc1');
    expect(conv.messages[4].content).toBe('最终回答');
  });
});

describe('trimOrphanToolMessages — 孤儿 tool 消息防护', () => {
  it('T1: 末尾是孤立的 assistant tool_calls（无配对 tool 结果）→ 删除', () => {
    const conv = makeConv();
    addMessage(conv, 'user', '问题');
    addMessage(conv, 'assistant', '', { toolCalls: [makeToolCall('tc1')] });
    // 模拟中断：没有 tool 结果消息

    trimOrphanToolMessages(conv);

    expect(conv.messages).toHaveLength(2); // system + user
    expect(conv.messages[conv.messages.length - 1].role).toBe('user');
    expect(mockedDeleteLast).toHaveBeenCalledTimes(1);
  });

  it('T2: 末尾是孤立的 tool 消息（无配对 assistant tool_calls）→ 删除', () => {
    const conv = makeConv();
    addMessage(conv, 'user', '问题');
    // 直接 push 一条孤儿 tool 消息（模拟 assistant 已被删除的异常状态）
    conv.messages.push({ role: 'tool', content: '结果', tool_call_id: 'tc_orphan' });

    trimOrphanToolMessages(conv);

    expect(conv.messages).toHaveLength(2); // system + user
    expect(conv.messages[conv.messages.length - 1].role).toBe('user');
  });

  it('T3: 配对完整的 tool 消息链 → 不删除', () => {
    const conv = makeConv();
    addMessage(conv, 'user', '问题');
    addMessage(conv, 'assistant', '', { toolCalls: [makeToolCall('tc1')] });
    addMessage(conv, 'tool', '结果', { toolCallId: 'tc1' });

    trimOrphanToolMessages(conv);

    // 配对完整，不应删除任何消息
    expect(conv.messages).toHaveLength(4); // system + user + assistant(tool_calls) + tool
    expect(mockedDeleteLast).not.toHaveBeenCalled();
  });

  it('T4: 多个 tool_call 中部分配对、部分孤立 → 删除整条 assistant tool_calls', () => {
    const conv = makeConv();
    addMessage(conv, 'user', '问题');
    // 两个 tool_call，只有 tc1 有结果，tc2 缺失
    addMessage(conv, 'assistant', '', {
      toolCalls: [makeToolCall('tc1'), makeToolCall('tc2')],
    });
    addMessage(conv, 'tool', '结果1', { toolCallId: 'tc1' });
    // tc2 缺失，模拟中断

    trimOrphanToolMessages(conv);

    // 应该删除末尾的孤立 tool 消息（tc1 的结果）和 assistant tool_calls
    // 注意：trimOrphanToolMessages 从末尾回溯
    // 末尾是 tool(tc1)，它是孤立的（因为它对应的 assistant 有 tc2 未配对）
    // 实际逻辑：末尾 tool 消息直接删除，然后 assistant tool_calls 检查发现 tc1 有配对但 tc2 没有 → 也删除
    expect(conv.messages[conv.messages.length - 1].role).toBe('user');
  });

  it('T5: 末尾是普通 assistant 文本消息 → 不删除', () => {
    const conv = makeConv();
    addMessage(conv, 'user', '问题');
    addMessage(conv, 'assistant', '回答');

    trimOrphanToolMessages(conv);

    expect(conv.messages).toHaveLength(3);
    expect(mockedDeleteLast).not.toHaveBeenCalled();
  });

  it('T6: 空对话 → 不报错', () => {
    const conv = makeConv({ messages: [] });
    expect(() => trimOrphanToolMessages(conv)).not.toThrow();
    expect(conv.messages).toHaveLength(0);
  });
});
