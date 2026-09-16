import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

type PermissionMode = 'ask' | 'edit' | null;

interface RendererState {
  currentProjectId: string | null;
  currentConversationId: string | null;
  currentDocumentId: string | null;
  attachedDocs: string[];
  attachedProjectFiles: string[];
  chatHistoryReady: boolean;
  permissionMode: PermissionMode;
  permissionModeReady: boolean;
  permissionModeLoading: boolean;
  permissionModeError: boolean;
  permissionModeChangePending: boolean;
  hasLLMConfig: boolean;
  projectSelectionPending: boolean;
  conversationSelectionPending: boolean;
  projectFiles: Array<{ path: string; kind: string }>;
  currentProjectFilePath: string | null;
}

interface IpcResult {
  success: boolean;
  data?: {
    mode?: Exclude<PermissionMode, null>;
    projectId?: string;
    conversationId?: string;
    attachedDocIds?: string[];
    attachedFilePaths?: string[];
  };
  error?: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
};

const makeState = (): RendererState => ({
  currentProjectId: 'project-a',
  currentConversationId: 'conversation-a',
  currentDocumentId: 'doc-a',
  attachedDocs: [],
  attachedProjectFiles: [],
  chatHistoryReady: true,
  permissionMode: 'edit',
  permissionModeReady: true,
  permissionModeLoading: false,
  permissionModeError: false,
  permissionModeChangePending: false,
  hasLLMConfig: true,
  projectSelectionPending: false,
  conversationSelectionPending: false,
  projectFiles: [],
  currentProjectFilePath: null,
});

interface ChatHarnessApi {
  sendMessage: (text: string) => Promise<void>;
  loadPermissionModeForContext: (projectId: string, conversationId: string) => Promise<boolean>;
  updateDocumentAttachment: (docId: string, shouldAttach: boolean) => Promise<boolean>;
  sendInterjection: (text: string) => Promise<void>;
  setActiveGenerationContext: (context: {
    projectId: string;
    conversationId: string;
    requestToken: number;
    requestId: string;
  }) => void;
  generationEventMatchesContext: (
    payload: Record<string, unknown>,
    context: Record<string, unknown>,
  ) => boolean;
}

const createChatHarness = (overrides: Record<string, unknown> = {}) => {
  const state = makeState();
  const toasts: string[] = [];
  const sandbox = {
    state,
    window: {
      api: {
        chat: {},
      },
    },
    document: {
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    $: () => null,
    lucide: { createIcons: () => undefined },
    syncContextControls: () => undefined,
    isChatContextReady: () =>
      !!(
        state.hasLLMConfig &&
        state.currentProjectId &&
        state.currentConversationId &&
        state.chatHistoryReady &&
        state.permissionModeReady &&
        !state.permissionModeLoading &&
        !state.permissionModeChangePending &&
        !state.projectSelectionPending &&
        !state.conversationSelectionPending
      ),
    renderAttachmentChips: () => undefined,
    renderDocTree: () => undefined,
    renderProjectFileList: () => undefined,
    toast: (message: unknown) => toasts.push(String(message)),
    reportError: () => undefined,
    console,
    ...overrides,
  };
  const source = readFileSync(new URL('../src/renderer/chat.js', import.meta.url), 'utf8');
  runInNewContext(
    `${source}\n;globalThis.__chatHarness = {
      sendMessage,
      loadPermissionModeForContext,
      updateDocumentAttachment,
      sendInterjection,
      generationEventMatchesContext,
      setActiveGenerationContext: (context) => { activeGenerationContext = context; },
    };`,
    sandbox,
  );
  const api = (sandbox as unknown as { __chatHarness: ChatHarnessApi }).__chatHarness;
  return { state, toasts, sandbox, api };
};

describe('renderer 上下文竞态', () => {
  it.each(['rejection', 'error-event'])(
    '请求以 %s 失败时立即清除文档预览和树中的 AI 状态',
    async (failure) => {
      const input = { value: '', style: {}, focus: vi.fn() };
      const sendButton = { classList: { add: vi.fn(), remove: vi.fn() }, disabled: false };
      const icon = { setAttribute: vi.fn() };
      const subscribe = () => () => undefined;
      let onError: (data: Record<string, unknown>) => void = () => undefined;
      const previewStates: Array<Record<string, unknown>> = [];
      const treeStates: Array<Record<string, unknown>> = [];
      const { state, api } = createChatHarness({
        $: (id: string) =>
          ({ chatInput: input, sendBtn: sendButton, sendBtnIcon: icon })[
            id as 'chatInput' | 'sendBtn' | 'sendBtnIcon'
          ] ?? null,
        addChatMessage: vi.fn(),
        addTypingIndicator: vi.fn(),
        scheduleRender: vi.fn(),
        humanizeError: (error: string) => error,
        renderDocPreview: () => previewStates.push({ ...state }),
        renderDocTree: () => treeStates.push({ ...state }),
        window: {
          api: {
            chat: {
              onStreamToken: subscribe,
              onThinkingToken: subscribe,
              onReasoningToken: subscribe,
              onThinkingUpdate: subscribe,
              onTeamUpdate: subscribe,
              onAskUser: subscribe,
              onStreamDone: subscribe,
              onStreamError: (callback: typeof onError) => {
                onError = callback;
                return subscribe();
              },
              stream: async (
                _text: string,
                projectId: string,
                conversationId: string,
                _documentId: string,
                requestId: string,
              ) => {
                if (failure === 'rejection') throw new Error('连接中断');
                const data = { projectId, conversationId, requestId, error: '连接中断' };
                onError(data);
                return { success: false, data };
              },
            },
          },
        },
      });
      Object.assign(state, {
        aiUpdatingDocId: 'doc-a',
        aiUpdatingTitle: '正在修改',
        aiUpdatingMeta: { editSummary: '修改中' },
        aiPreviewDocId: 'doc-a',
        aiPreviewContent: '未保存的草稿',
        aiPreviewTitle: '草稿标题',
      });

      await api.sendMessage('修改文档');

      for (const snapshots of [previewStates, treeStates]) {
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]).toMatchObject({
          aiUpdatingDocId: null,
          aiUpdatingTitle: null,
          aiUpdatingMeta: null,
          aiPreviewDocId: null,
          aiPreviewContent: '',
          aiPreviewTitle: null,
        });
      }
    },
  );

  it('A -> B -> A 时只有最后一次权限读取能恢复可发送状态', async () => {
    const requests: Array<Deferred<IpcResult>> = [];
    const { state, api, sandbox } = createChatHarness();
    (sandbox.window.api.chat as Record<string, unknown>).getMode = () => {
      const request = deferred<IpcResult>();
      requests.push(request);
      return request.promise;
    };

    const firstA = api.loadPermissionModeForContext('project-a', 'conversation-a');
    state.currentProjectId = 'project-b';
    state.currentConversationId = 'conversation-b';
    const requestB = api.loadPermissionModeForContext('project-b', 'conversation-b');
    state.currentProjectId = 'project-a';
    state.currentConversationId = 'conversation-a';
    const lastA = api.loadPermissionModeForContext('project-a', 'conversation-a');

    requests[0].resolve({
      success: true,
      data: { mode: 'ask', conversationId: 'conversation-a', attachedDocIds: ['stale-a'] },
    });
    expect(await firstA).toBe(false);
    expect(state.permissionMode).toBe(null);
    expect(state.attachedDocs).toEqual([]);

    requests[2].resolve({
      success: true,
      data: { mode: 'edit', conversationId: 'conversation-a', attachedDocIds: ['latest-a'] },
    });
    expect(await lastA).toBe(true);
    expect(state.permissionMode).toBe('edit');
    expect(state.permissionModeReady).toBe(true);
    expect(state.attachedDocs).toEqual(['latest-a']);

    requests[1].resolve({
      success: true,
      data: { mode: 'ask', conversationId: 'conversation-b', attachedDocIds: ['stale-b'] },
    });
    expect(await requestB).toBe(false);
    expect(state.permissionMode).toBe('edit');
    expect(state.attachedDocs).toEqual(['latest-a']);
  });

  it('Markdown 附件连点只发一次，切换对话后的旧响应不写回也不提示', async () => {
    const attachRequest = deferred<IpcResult>();
    let calls = 0;
    const { state, toasts, api, sandbox } = createChatHarness();
    (sandbox.window.api.chat as Record<string, unknown>).attachDoc = () => {
      calls += 1;
      return attachRequest.promise;
    };

    const first = api.updateDocumentAttachment('doc-a', true);
    const duplicate = api.updateDocumentAttachment('doc-a', true);
    expect(await duplicate).toBe(false);
    expect(calls).toBe(1);

    state.currentConversationId = 'conversation-b';
    state.attachedDocs = ['current-b'];
    attachRequest.resolve({
      success: true,
      data: { conversationId: 'conversation-a', attachedDocIds: ['doc-a'] },
    });

    expect(await first).toBe(false);
    expect(state.attachedDocs).toEqual(['current-b']);
    expect(toasts).toEqual([]);
  });

  it('旧会议插话返回时不清空新对话输入，也不上屏', async () => {
    const request = deferred<IpcResult>();
    const input = { value: '旧对话插话', style: { height: '80px' } };
    const messages: string[] = [];
    let requestedConversationId = '';
    const { state, toasts, api, sandbox } = createChatHarness({
      $: (id: string) => (id === 'chatInput' ? input : null),
      addChatMessage: (_role: string, content: string) => messages.push(content),
    });
    (sandbox.window.api.chat as Record<string, unknown>).interject = (conversationId: string) => {
      requestedConversationId = conversationId;
      return request.promise;
    };
    api.setActiveGenerationContext({
      projectId: 'project-a',
      conversationId: 'conversation-a',
      requestToken: 1,
      requestId: 'request-a',
    });

    const pending = api.sendInterjection('旧对话插话');
    expect(requestedConversationId).toBe('conversation-a');
    state.currentConversationId = 'conversation-b';
    input.value = '新对话草稿';
    request.resolve({ success: true });
    await pending;

    expect(input.value).toBe('新对话草稿');
    expect(messages).toEqual([]);
    expect(toasts).toEqual([]);
  });

  it('生成事件缺少或不匹配三段身份时一律拒绝', () => {
    const { api } = createChatHarness();
    const context = {
      projectId: 'project-a',
      conversationId: 'conversation-a',
      requestToken: 1,
      requestId: 'request-a',
    };
    api.setActiveGenerationContext(context);

    expect(api.generationEventMatchesContext({}, context)).toBe(false);
    expect(
      api.generationEventMatchesContext(
        {
          projectId: 'project-a',
          conversationId: 'conversation-a',
          requestId: 'request-old',
        },
        context,
      ),
    ).toBe(false);
    expect(
      api.generationEventMatchesContext(
        {
          projectId: 'project-a',
          conversationId: 'conversation-a',
          requestId: 'request-a',
        },
        context,
      ),
    ).toBe(true);
  });

  it('项目文件附件采用服务端去重快照', async () => {
    const state = makeState();
    const sandbox = {
      state,
      window: {
        api: {
          chat: {
            attachFile: async (): Promise<IpcResult> => ({
              success: true,
              data: {
                conversationId: 'conversation-a',
                attachedFilePaths: ['balance.xlsx', 'balance.xlsx', 'settings.json'],
              },
            }),
          },
          project: {},
        },
      },
      document: { createElement: () => ({}) },
      $: () => null,
      lucide: { createIcons: () => undefined },
      captureChatContext: () => ({
        projectId: state.currentProjectId,
        conversationId: state.currentConversationId,
      }),
      isCurrentChatContext: (context: { projectId: string; conversationId: string }) =>
        context.projectId === state.currentProjectId &&
        context.conversationId === state.currentConversationId,
      responseMatchesChatContext: (
        payload: { conversationId?: string },
        context: { conversationId: string },
      ) => payload.conversationId === context.conversationId,
      isChatContextReady: () => true,
      renderAttachmentChips: () => undefined,
      renderProjectFilePreview: () => undefined,
      toast: () => undefined,
      reportError: () => undefined,
    };
    const source = readFileSync(
      new URL('../src/renderer/project-files.js', import.meta.url),
      'utf8',
    );
    runInNewContext(
      `${source}\n;globalThis.__fileHarness = { updateProjectFileAttachment, refreshProjectFiles };`,
      sandbox,
    );
    const api = (
      sandbox as unknown as {
        __fileHarness: {
          updateProjectFileAttachment: (path: string, shouldAttach: boolean) => Promise<boolean>;
          refreshProjectFiles: () => Promise<boolean>;
        };
      }
    ).__fileHarness;

    expect(await api.updateProjectFileAttachment('balance.xlsx', true)).toBe(true);
    expect(state.attachedProjectFiles).toEqual(['balance.xlsx', 'settings.json']);

    const staleRequest = deferred<IpcResult>();
    let staleCalls = 0;
    sandbox.window.api.chat.attachFile = () => {
      staleCalls += 1;
      return staleRequest.promise;
    };
    const stale = api.updateProjectFileAttachment('legacy.json', true);
    const duplicate = api.updateProjectFileAttachment('legacy.json', true);
    expect(await duplicate).toBe(false);
    expect(staleCalls).toBe(1);
    state.currentConversationId = 'conversation-b';
    state.attachedProjectFiles = ['current-b.json'];
    staleRequest.resolve({
      success: true,
      data: { conversationId: 'conversation-a', attachedFilePaths: ['legacy.json'] },
    });
    expect(await stale).toBe(false);
    expect(state.attachedProjectFiles).toEqual(['current-b.json']);

    const listRequests: Array<
      Deferred<{
        success: boolean;
        data: Array<{ path: string; kind: string }>;
      }>
    > = [];
    (sandbox.window.api.project as Record<string, unknown>).listFiles = () => {
      const request = deferred<{
        success: boolean;
        data: Array<{ path: string; kind: string }>;
      }>();
      listRequests.push(request);
      return request.promise;
    };
    state.currentProjectId = 'project-a';
    state.projectFiles = [];
    const firstA = api.refreshProjectFiles();
    state.currentProjectId = 'project-b';
    const requestB = api.refreshProjectFiles();
    state.currentProjectId = 'project-a';
    const lastA = api.refreshProjectFiles();
    listRequests[0].resolve({ success: true, data: [{ path: 'stale-a.json', kind: 'json' }] });
    expect(await firstA).toBe(false);
    expect(state.projectFiles).toEqual([]);
    listRequests[2].resolve({ success: true, data: [{ path: 'latest-a.json', kind: 'json' }] });
    expect(await lastA).toBe(true);
    expect(state.projectFiles).toEqual([{ path: 'latest-a.json', kind: 'json' }]);
    listRequests[1].resolve({ success: true, data: [{ path: 'stale-b.json', kind: 'json' }] });
    expect(await requestB).toBe(false);
    expect(state.projectFiles).toEqual([{ path: 'latest-a.json', kind: 'json' }]);
  });
});

describe('选区编辑上下文竞态', () => {
  it('接受改写的迟到响应不能刷新或提示到新对话', async () => {
    const applyRequest = deferred<IpcResult>();
    let documentGets = 0;
    const toasts: string[] = [];
    const state = {
      ...makeState(),
      documents: [],
      selectionEdit: {
        active: true,
        projectId: null,
        conversationId: null,
        docId: null,
        requestToken: null,
        selectedText: '旧文本',
        prefix: '',
        suffix: '',
        instruction: '',
        streamingText: '新文本',
        streaming: false,
        done: true,
        _range: null,
        _contentEl: null,
        _markEl: null,
      },
    };
    const sandbox = {
      state,
      window: {
        api: {
          chat: {
            applySelectionEdit: () => applyRequest.promise,
            cancelEditSelection: async () => ({ success: true }),
          },
          document: {
            get: async () => {
              documentGets += 1;
              return { success: true, data: null };
            },
          },
        },
      },
      document: {
        querySelector: () => null,
        createTreeWalker: () => ({ nextNode: () => null }),
      },
      NodeFilter: { SHOW_TEXT: 4 },
      $: () => null,
      lucide: { createIcons: () => undefined },
      isChatContextReady: () =>
        state.chatHistoryReady && state.permissionModeReady && !state.permissionModeLoading,
      renderDocPreview: () => undefined,
      renderDocTree: () => undefined,
      updateSelectionEditPanel: () => undefined,
      toast: (message: unknown) => toasts.push(String(message)),
      reportError: () => undefined,
      countWords: () => 1,
      escapeHtml: (value: string) => value,
      setTimeout,
      clearTimeout,
      console,
    };
    const source = readFileSync(
      new URL('../src/renderer/selection-edit.js', import.meta.url),
      'utf8',
    );
    runInNewContext(
      `${source}\n;setSelectionEditContext(); globalThis.__selectionHarness = { acceptSelectionEdit };`,
      sandbox,
    );
    const api = (
      sandbox as unknown as {
        __selectionHarness: { acceptSelectionEdit: () => Promise<void> };
      }
    ).__selectionHarness;

    const pending = api.acceptSelectionEdit();
    state.currentConversationId = 'conversation-b';
    applyRequest.resolve({ success: true, data: {} });
    await pending;

    expect(documentGets).toBe(0);
    expect(toasts).toEqual([]);
  });
});

describe('技能选择器上下文竞态', () => {
  it('只把技能保存到打开选择器时的对话，迟到响应不更新新对话', async () => {
    const saveRequest = deferred<IpcResult>();
    const listContainer = { innerHTML: '' };
    const opened: string[] = [];
    const toasts: string[] = [];
    const badgeCounts: number[] = [];
    let savedConversationId = '';
    const state = makeState();
    const sandbox = {
      state,
      window: {
        api: {
          skill: {
            list: async () => ({
              success: true,
              data: [
                {
                  id: 'skill-a',
                  name: '技能 A',
                  description: '',
                  activeInConv: true,
                },
              ],
            }),
            setConversationSkills: (conversationId: string) => {
              savedConversationId = conversationId;
              return saveRequest.promise;
            },
          },
        },
      },
      $: (id: string) => (id === 'skillPickerList' ? listContainer : null),
      captureChatContext: () => ({
        projectId: state.currentProjectId,
        conversationId: state.currentConversationId,
      }),
      isCurrentChatContext: (context: { projectId: string; conversationId: string }) =>
        context.projectId === state.currentProjectId &&
        context.conversationId === state.currentConversationId,
      openModal: (id: string) => opened.push(id),
      closeModal: () => undefined,
      escapeHtml: (value: string) => value,
      updateSkillBadge: (count: number) => badgeCounts.push(count),
      toast: (message: unknown) => toasts.push(String(message)),
      lucide: { createIcons: () => undefined },
      console,
    };
    const source = readFileSync(new URL('../src/renderer/skills.js', import.meta.url), 'utf8');
    runInNewContext(
      `${source}\n;globalThis.__skillHarness = { openSkillPicker, applyConversationSkills };`,
      sandbox,
    );
    const api = (
      sandbox as unknown as {
        __skillHarness: {
          openSkillPicker: () => Promise<void>;
          applyConversationSkills: () => Promise<void>;
        };
      }
    ).__skillHarness;

    await api.openSkillPicker();
    expect(opened).toEqual(['skillPickerModal']);
    const pending = api.applyConversationSkills();
    expect(savedConversationId).toBe('conversation-a');
    state.currentConversationId = 'conversation-b';
    saveRequest.resolve({ success: true });
    await pending;

    expect(badgeCounts).toEqual([]);
    expect(toasts).toEqual([]);
  });
});
