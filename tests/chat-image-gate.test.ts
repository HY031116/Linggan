/**
 * chat.ts 图片附件闸口回归测试（真实 fs + 真实 DB，只 mock Agent 运行器与上下文构建）
 *
 * 覆盖：
 * - chat:upload-image：data URL 落盘到项目 assets/，返回可关联消息的安全相对引用
 * - fail-closed：未配置识图模型时拒发（VISION_NOT_CONFIGURED），用户消息不落库（草稿留在输入区）
 * - 图片引用非法（不存在/越界）→ INVALID_IMAGE；单条 >4 张被 Zod 入参校验拒绝
 * - 斜杠命令 / 引导模式带图 → IMAGES_UNSUPPORTED_PATH；无项目 → PROJECT_REQUIRED
 * - 视觉路由：整轮 ReAct 传 providerId/model/requireProviderBinding=true；
 *   只有本条消息编码 data URL，历史带图消息降级为路径提示（不重发像素）
 * - 附件写库 + 清空内存状态后 chat:history 仍能从 DB 回放附件
 * - delete_document 工具结果 → document:deleted 广播 + attachedDocIds 清理
 *
 * 跨平台：数据根目录用 os.tmpdir() 唯一临时目录（真实 fs 写图片），结束后清理。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMain } from 'electron';
import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { initDatabase, closeDatabase, run, queryOne } from '../src/main/db.js';
import { getConfig, setDataPath, saveConfig } from '../src/config/index.js';
import { registerChatIpc } from '../src/main/ipc/chat.js';
import {
  getOrCreateConvState,
  removeConversationState,
} from '../src/main/ipc/conversation-state.js';
import { SYSTEM_PROMPT } from '../src/main/ipc/chat-context.js';
import type { LLMMessage } from '../src/services/llm.js';

const dataRoot = path.join(os.tmpdir(), `linggan-chat-image-${process.pid}-${Date.now()}`);

// 1x1 透明 PNG：magic bytes 校验通过，且体积远小于 10 MiB 上限
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1}`;

const mocks = vi.hoisted(() => ({
  runAgentStream: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
  shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() },
}));

vi.mock('../src/main/main.js', () => ({
  getMainWebContents: () => ({ send: vi.fn(), isDestroyed: () => false }),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Agent 运行器替换：视觉绑定参数、上下文消息与工具状态回调全部由本文件断言
vi.mock('../src/agents/agent.js', () => ({
  runAgentStream: (...args: unknown[]) => mocks.runAgentStream(...args),
}));

// 上下文构建替换为「原样取内存消息」，让 prepareVisionContext 的像素/提示降级可被直接观察
vi.mock('../src/main/ipc/chat-context.js', () => ({
  SYSTEM_PROMPT: { role: 'system', content: 'test' },
  buildContextMessages: (conv: { messages: LLMMessage[] }) => [...conv.messages],
}));

vi.mock('../src/main/ipc/chat-gdd.js', () => ({
  handleGddCommandStream: vi.fn(),
  handleGuideModeStream: vi.fn(),
}));

type IpcHandler = (event: { sender: object }, raw: unknown) => Promise<unknown>;
type IpcResult = {
  success: boolean;
  data?: Record<string, unknown>;
  error?: string;
  code?: string;
};

const handlers = new Map<string, IpcHandler>();
let events: Array<{ channel: string; payload: Record<string, unknown> }>;
const rawSender = {
  send: (channel: string, payload: unknown) => {
    events.push({ channel, payload: payload as Record<string, unknown> });
  },
};

const invoke = async (channel: string, raw: unknown): Promise<IpcResult> => {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`IPC handler 未注册：${channel}`);
  return (await handler({ sender: rawSender }, raw)) as IpcResult;
};

const sentChannels = () => events.map((e) => e.channel);
const sentPayload = (channel: string) =>
  events.filter((e) => e.channel === channel).map((e) => e.payload);

const uploadImage = (dataUrl = PNG_DATA_URL) =>
  invoke('chat:upload-image', { projectId: 'proj', dataUrl });

const sendChat = (payload: Record<string, unknown>) =>
  invoke('chat:stream', {
    requestId: 'req-1',
    projectId: 'proj',
    conversationId: 'conv',
    message: '',
    ...payload,
  });

const configureVision = () =>
  saveConfig({
    llm: {
      ...getConfig().llm,
      providers: {
        ...getConfig().llm.providers,
        openai: { api_key: 'test-key', base_url: 'https://api.openai.com/v1', model: 'gpt-4o' },
      },
    },
    vision: { provider: 'openai', model: 'gpt-4o' },
  });

const userMessages = (callIndex: number): LLMMessage[] =>
  (mocks.runAgentStream.mock.calls[callIndex][0] as LLMMessage[]).filter(
    (m) => m.role === 'user' && !m.contextType,
  );

const messageRowCount = () =>
  queryOne<{ count: number }>('SELECT count(*) AS count FROM messages')?.count ?? -1;

beforeAll(async () => {
  setDataPath(dataRoot);
  await initDatabase();
  registerChatIpc({
    handle: (name: string, handler: IpcHandler) => handlers.set(name, handler),
  } as unknown as IpcMain);
});

afterAll(async () => {
  await closeDatabase();
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  events = [];
  handlers.clear();
  registerChatIpc({
    handle: (name: string, handler: IpcHandler) => handlers.set(name, handler),
  } as unknown as IpcMain);
  removeConversationState('conv');
  run('DELETE FROM message_attachments');
  run('DELETE FROM messages');
  run('DELETE FROM conversations');
  run('DELETE FROM documents');
  run('DELETE FROM projects');
  run("INSERT INTO projects (id, name) VALUES ('proj', '测试项目')");
  run("INSERT INTO documents (id, project_id, title) VALUES ('doc', 'proj', '废弃草稿')");
  run("INSERT INTO conversations (id, project_id, title) VALUES ('conv', 'proj', '图片讨论')");
  mocks.runAgentStream.mockResolvedValue({
    content: '已看到图片',
    toolCalls: 0,
    iterations: 1,
    usedTools: [],
    finishReason: 'stop',
    tokenUsage: {
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      contextWindow: 100000,
      estimated: true,
    },
  });
});

describe('chat:upload-image', () => {
  it('把 data URL 落盘到项目 assets/ 并返回安全相对引用', async () => {
    const result = await uploadImage();
    expect(result.success).toBe(true);
    const ref = result.data as { path: string; mediaType: string; sizeBytes: number };
    expect(ref.path).toMatch(/^assets\/chat_[0-9a-f]{16}\.png$/);
    expect(ref.mediaType).toBe('image/png');
    expect(ref.sizeBytes).toBeGreaterThan(0);

    const onDisk = path.join(dataRoot, 'projects', 'proj', ref.path);
    expect(fs.existsSync(onDisk)).toBe(true);
    expect(fs.readFileSync(onDisk).subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('内容与图片类型不符时拒绝写入', async () => {
    const result = await uploadImage(
      'data:image/png;base64,' + Buffer.from('not a png').toString('base64'),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('图片');
  });
});

describe('识图模型闸口（fail-closed）', () => {
  it('未配置识图模型时拒发，且用户消息不落库', async () => {
    const ref = (await uploadImage()).data as { path: string };
    const result = await sendChat({ message: '看看这张图', imagePaths: [ref.path] });

    expect(result).toMatchObject({ success: false, code: 'VISION_NOT_CONFIGURED' });
    expect(sentPayload('chat:stream-error')[0]).toMatchObject({ code: 'VISION_NOT_CONFIGURED' });
    expect(mocks.runAgentStream).not.toHaveBeenCalled();
    expect(messageRowCount()).toBe(0);
  });

  it('纯图片无文字时同样走闸口（入参允许 message 为空）', async () => {
    const ref = (await uploadImage()).data as { path: string };
    const result = await sendChat({ message: '', imagePaths: [ref.path] });
    expect(result).toMatchObject({ success: false, code: 'VISION_NOT_CONFIGURED' });
  });

  it('识图供应商凭据不完整时在入库前拒发，保留原消息供重试', async () => {
    saveConfig({ vision: { provider: 'qwen', model: 'qwen-vl-plus' } });
    const ref = (await uploadImage()).data as { path: string };
    const result = await sendChat({ message: '看看这张图', imagePaths: [ref.path] });

    expect(result).toMatchObject({ success: false, code: 'NOT_CONFIGURED' });
    expect(sentPayload('chat:stream-error')[0]).toMatchObject({ code: 'NOT_CONFIGURED' });
    expect(mocks.runAgentStream).not.toHaveBeenCalled();
    expect(messageRowCount()).toBe(0);
  });

  it('配置识图模型后整轮路由到视觉模型，并只为本条消息编码像素', async () => {
    configureVision();
    const ref = (await uploadImage()).data as { path: string };
    const result = await sendChat({ message: '看看这张图', imagePaths: [ref.path] });

    expect(result.success).toBe(true);
    expect(mocks.runAgentStream).toHaveBeenCalledTimes(1);

    const options = mocks.runAgentStream.mock.calls[0][3] as Record<string, unknown>;
    expect(options).toMatchObject({
      providerId: 'openai',
      model: 'gpt-4o',
      requireProviderBinding: true,
    });

    // Agent 上下文仍然带对话身份与删除回调（含图片时不得丢失常规上下文）
    const agentContext = mocks.runAgentStream.mock.calls[0][1] as Record<string, unknown>;
    expect(agentContext).toMatchObject({
      projectId: 'proj',
      conversationId: 'conv',
      permissionMode: 'edit',
    });
    expect(typeof agentContext.onDocumentDeleted).toBe('function');

    const latest = userMessages(0).at(-1)!;
    expect(latest.activeImageDataUrls).toEqual([PNG_DATA_URL]);

    // 附件写库：路径与消息绑定，base64 不入库
    const att = queryOne<{ path: string }>(
      'SELECT path FROM message_attachments WHERE conversation_id = ?',
      ['conv'],
    );
    expect(att?.path).toBe(ref.path);
  });

  it('识图 API 在回答前拒绝请求时回滚消息与附件，便于原样重试', async () => {
    configureVision();
    const ref = (await uploadImage()).data as { path: string };
    mocks.runAgentStream.mockRejectedValueOnce(new Error('视觉模型不支持图片输入'));

    const result = await sendChat({ message: '看看这张图', imagePaths: [ref.path] });
    expect(result).toMatchObject({ success: false, code: 'VISION_REQUEST_FAILED' });
    expect(messageRowCount()).toBe(0);
    expect(
      queryOne<{ count: number }>('SELECT count(*) AS count FROM message_attachments')?.count,
    ).toBe(0);
  });

  it('历史带图消息不重发像素，只在文本末尾追加路径提示', async () => {
    configureVision();
    const first = (await uploadImage()).data as { path: string };
    const second = (await uploadImage()).data as { path: string };

    await sendChat({ message: '第一张', imagePaths: [first.path] });
    await sendChat({ message: '再看第二张', imagePaths: [second.path] });

    expect(mocks.runAgentStream).toHaveBeenCalledTimes(2);
    const [older, latest] = userMessages(1);
    expect(older.activeImageDataUrls).toBeUndefined();
    expect(older.content).toContain(first.path);
    expect(older.content).toContain('view_image');
    expect(older.content).not.toContain('base64');
    expect(latest.activeImageDataUrls).toEqual([PNG_DATA_URL]);

    // 本轮请求里只有一份像素数据（历史消息降级为提示，不重复计费）
    const allDataUrls = (mocks.runAgentStream.mock.calls[1][0] as LLMMessage[]).flatMap(
      (m) => m.activeImageDataUrls ?? [],
    );
    expect(allDataUrls).toHaveLength(1);
  });

  it('图片引用不存在或路径越界时拒绝，用户消息不落库', async () => {
    configureVision();
    await expect(
      sendChat({ message: '图呢', imagePaths: ['assets/missing.png'] }),
    ).resolves.toMatchObject({ success: false, code: 'INVALID_IMAGE' });
    await expect(
      sendChat({ message: '越界', imagePaths: ['assets/../linggan.db'] }),
    ).resolves.toMatchObject({ success: false, code: 'INVALID_IMAGE' });

    expect(mocks.runAgentStream).not.toHaveBeenCalled();
    expect(messageRowCount()).toBe(0);
  });

  it('单条消息超过 4 张被入参校验拒绝', async () => {
    configureVision();
    const paths = await Promise.all(
      Array.from({ length: 4 }, async () => (await uploadImage()).data as { path: string }),
    );
    const result = await sendChat({
      message: '五张图',
      imagePaths: [...paths.map((p) => p.path), 'assets/missing.png'],
    });
    expect(result.success).toBe(false);
    expect(mocks.runAgentStream).not.toHaveBeenCalled();
  });
});

describe('图片仅支持普通对话路径', () => {
  it('斜杠命令带图 → IMAGES_UNSUPPORTED_PATH，消息不发出', async () => {
    configureVision();
    const ref = (await uploadImage()).data as { path: string };
    const result = await sendChat({ message: '/gdd 战斗系统', imagePaths: [ref.path] });

    expect(result).toMatchObject({ success: false, code: 'IMAGES_UNSUPPORTED_PATH' });
    expect(mocks.runAgentStream).not.toHaveBeenCalled();
    expect(messageRowCount()).toBe(0);
  });

  it('引导模式带图 → IMAGES_UNSUPPORTED_PATH', async () => {
    configureVision();
    const ref = (await uploadImage()).data as { path: string };
    getOrCreateConvState('conv', 'proj', SYSTEM_PROMPT).guideMode = 'guide';

    await expect(sendChat({ message: '继续引导', imagePaths: [ref.path] })).resolves.toMatchObject({
      success: false,
      code: 'IMAGES_UNSUPPORTED_PATH',
    });
    expect(mocks.runAgentStream).not.toHaveBeenCalled();
  });

  it('未选择项目时拒收图片', async () => {
    configureVision();
    const ref = (await uploadImage()).data as { path: string };
    removeConversationState('conv');
    run('DELETE FROM conversations');

    await expect(
      invoke('chat:stream', {
        requestId: 'req-1',
        projectId: null,
        conversationId: null,
        message: '这张图',
        imagePaths: [ref.path],
      }),
    ).resolves.toMatchObject({ success: false, code: 'PROJECT_REQUIRED' });
    expect(mocks.runAgentStream).not.toHaveBeenCalled();
  });
});

describe('附件持久化与回放', () => {
  it('清空内存状态后 chat:history 仍从 DB 还原图片附件', async () => {
    configureVision();
    const ref = (await uploadImage()).data as { path: string };
    await sendChat({ message: '记住这张图', imagePaths: [ref.path] });

    removeConversationState('conv');
    const history = await invoke('chat:history', { projectId: 'proj', conversationId: 'conv' });
    const messages = (history.data as { messages: LLMMessage[] }).messages;
    const userMsg = messages.find((m) => m.role === 'user');
    expect(userMsg?.attachments?.[0]).toMatchObject({
      kind: 'image',
      path: ref.path,
      mediaType: 'image/png',
    });
  });
});

describe('失败工具的文档状态', () => {
  it('update_document 失败时清理更新中状态且不广播文档已更新', async () => {
    mocks.runAgentStream.mockImplementation(
      async (_messages, _context, _onToken, _options, onStatus) => {
        onStatus({
          phase: 'tool_start',
          toolName: 'update_document',
          toolId: 'call_update',
          toolData: { arguments: { doc_id: 'doc' } },
        });
        onStatus({
          phase: 'tool_call',
          toolName: 'update_document',
          toolId: 'call_update',
          toolData: { documentId: 'doc', success: false, error: '写入失败' },
        });
        return {
          content: '文档更新失败',
          toolCalls: 1,
          iterations: 1,
          usedTools: ['update_document'],
          finishReason: 'stop',
          tokenUsage: {
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            contextWindow: 100000,
            estimated: true,
          },
        };
      },
    );

    const result = await sendChat({ message: '修改文档' });
    expect(result.success).toBe(true);
    expect(sentPayload('document:ai-done')).toMatchObject([{ documentId: 'doc' }]);
    expect(sentChannels()).not.toContain('document:updated');
    expect(result.data?.updatedDocIds).toBeUndefined();
  });
});

describe('delete_document 收口', () => {
  it('工具结果 documentDeleted → 广播 document:deleted 并清理挂接集', async () => {
    const conv = getOrCreateConvState('conv', 'proj', SYSTEM_PROMPT);
    conv.attachedDocIds = ['doc', 'other'];

    mocks.runAgentStream.mockImplementation(
      async (
        _messages: LLMMessage[],
        context: { onDocumentDeleted?: (id: string) => void },
        _onToken: unknown,
        _options: unknown,
        onStatus: (status: Record<string, unknown>) => void,
      ) => {
        onStatus({ phase: 'tool_start', toolName: 'delete_document', toolId: 'call_1' });
        context.onDocumentDeleted?.('doc');
        onStatus({
          phase: 'tool_call',
          toolName: 'delete_document',
          toolId: 'call_1',
          toolResult: '文档已删除',
          toolData: { documentId: 'doc', documentDeleted: true, documentTitle: '废弃草稿' },
        });
        return {
          content: '已删除废弃草稿',
          toolCalls: 1,
          iterations: 1,
          usedTools: ['delete_document'],
          finishReason: 'stop',
          tokenUsage: {
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            contextWindow: 100000,
            estimated: true,
          },
        };
      },
    );

    const result = await sendChat({ message: '删掉废弃草稿' });
    expect(result.success).toBe(true);
    expect(sentPayload('document:deleted')).toEqual([
      {
        documentId: 'doc',
        title: '废弃草稿',
        projectId: 'proj',
        conversationId: 'conv',
        requestId: 'req-1',
      },
    ]);
    expect(conv.attachedDocIds).toEqual(['other']);
  });

  it('未删除成功（用户取消）时不广播 document:deleted', async () => {
    mocks.runAgentStream.mockImplementation(
      async (
        _messages: unknown,
        _context: unknown,
        _onToken: unknown,
        _options: unknown,
        onStatus: (status: Record<string, unknown>) => void,
      ) => {
        onStatus({
          phase: 'tool_call',
          toolName: 'delete_document',
          toolId: 'call_1',
          toolData: { documentId: 'doc', documentDeleted: false, documentTitle: '废弃草稿' },
        });
        return {
          content: '已取消删除',
          toolCalls: 1,
          iterations: 1,
          usedTools: ['delete_document'],
          finishReason: 'stop',
          tokenUsage: {
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            contextWindow: 100000,
            estimated: true,
          },
        };
      },
    );

    await sendChat({ message: '还是别删了' });
    expect(sentChannels()).not.toContain('document:deleted');
  });
});
