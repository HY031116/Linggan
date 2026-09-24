import { contextBridge, ipcRenderer } from 'electron';
import type {
  ChatStreamDoneEvent,
  ChatStreamErrorEvent,
  ChatStreamTokenEvent,
} from '../contracts/chat.js';
import type { DocumentRecord, DocumentWithContent } from '../contracts/document.js';
import type { IpcResult } from '../contracts/ipc.js';

const safeInvoke = async <T = unknown>(channel: string, ...args: unknown[]): Promise<T> => {
  try {
    return (await ipcRenderer.invoke(channel, ...args)) as T;
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    } as T;
  }
};
const safeOn = <T>(channel: string, callback: (data: T) => void) => {
  const listener = (_event: unknown, ...args: unknown[]) => callback(args[0] as T);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('api', {
  app: {
    info: () => safeInvoke('app:info'),
    openDataFolder: () => safeInvoke('app:openDataFolder'),
    openExternal: (url: string) => safeInvoke('app:openExternal', { url }),
    // backup 归并到 app 命名空间（AGENTS.md §IPC 规范：Preload API 结构不含 backup）
    // IPC 通道名 backup:* 保持不变（合法的 domain:action），仅暴露名归并
    createBackup: (reason?: 'startup' | 'scheduled' | 'manual') =>
      safeInvoke('backup:create', { reason }),
    listBackups: () => safeInvoke('backup:list'),
    exportProject: (projectId: string, projectName: string) =>
      safeInvoke('backup:export-project', { projectId, projectName }),
  },
  window: {
    minimize: () => safeInvoke('window:minimize'),
    maximize: () => safeInvoke('window:maximize'),
    close: () => safeInvoke('window:close'),
    isMaximized: () => safeInvoke('window:isMaximized'),
    onMaximizedChange: (callback: (isMaximized: boolean) => void) =>
      safeOn('window:maximized-changed', (...args: unknown[]) => {
        const data = args[0] as { isMaximized?: boolean };
        callback(!!data?.isMaximized);
      }),
  },
  project: {
    openDirectory: (id: string) => safeInvoke('project:open-directory', { id }),
    list: () => safeInvoke('project:list'),
    get: (id: string) => safeInvoke('project:get', { id }),
    create: (name: string, description?: string, docsDir?: string) =>
      safeInvoke('project:create', { name, description, docsDir }),
    importExisting: (docsDir: string, name?: string, description?: string) =>
      safeInvoke('project:import', { docsDir, name, description }),
    update: (id: string, updates: { name?: string; description?: string }) =>
      safeInvoke('project:update', { id, ...updates }),
    delete: (id: string) => safeInvoke('project:delete', { id }),
    switch: (id: string) => safeInvoke('project:switch', { id }),
    pickDocsDir: (current?: string) => safeInvoke('project:pickDocsDir', { current }),
    getSummary: (projectId: string) => safeInvoke('project:summary-get', { project_id: projectId }),
    extractSummary: (projectId: string) =>
      safeInvoke('project:summary-extract', { project_id: projectId }),
    // 订阅项目总览提取完成事件（异步提取结果通过此事件推送）
    onSummaryExtracted: (callback: (data: unknown) => void) =>
      safeOn('project:summary-extracted', callback),
    listImages: (projectId: string) => safeInvoke('project:list-images', { projectId }),
    listFiles: (projectId: string) => safeInvoke('project-file:list', { projectId }),
    importFiles: (projectId: string) => safeInvoke('project-file:import', { projectId }),
    previewFile: (projectId: string, path: string, cursor = 0, sheet?: string) =>
      safeInvoke('project-file:preview', {
        projectId,
        path,
        cursor,
        ...(sheet ? { sheet } : {}),
      }),
    onFileChanged: (callback: (data: unknown) => void) => safeOn('project-file:changed', callback),
  },
  document: {
    list: (projectId: string) =>
      safeInvoke<IpcResult<DocumentRecord[]>>('document:list', { projectId }),
    get: (id: string) => safeInvoke<IpcResult<DocumentWithContent>>('document:get', { id }),
    create: (projectId: string, title: string, content: string, templateId?: string) =>
      safeInvoke<IpcResult<DocumentWithContent>>('document:create', {
        projectId,
        title,
        content,
        templateId,
      }),
    update: (id: string, title?: string, content?: string) =>
      safeInvoke<IpcResult<DocumentWithContent>>('document:update', { id, title, content }),
    delete: (id: string) => safeInvoke('document:delete', { id }),
    export: (id: string) => safeInvoke('document:export', { id }),
    exportProject: (projectId: string) => safeInvoke('document:exportProject', { projectId }),
    versions: (id: string) => safeInvoke('document:versions', { id }),
    versionGet: (versionId: string) => safeInvoke('document:version:get', { versionId }),
    versionRollback: (versionId: string) => safeInvoke('document:version:rollback', { versionId }),
    analyzeCoverage: (id: string, genre?: string, projectDescription?: string) =>
      safeInvoke('document:analyze-coverage', { id, genre, projectDescription }),
    analyzeProjectCoverage: (
      projectId: string,
      genre?: string,
      projectDescription?: string,
      excludeDocIds?: string[],
    ) =>
      safeInvoke('document:analyze-coverage', {
        projectId,
        genre,
        projectDescription,
        excludeDocIds,
      }),
    onStreamingUpdate: (callback: (data: unknown) => void) =>
      safeOn('document:streaming-update', callback),
    onStreamingStart: (callback: (data: unknown) => void) =>
      safeOn('document:streaming-start', callback),
    onStreamingError: (callback: (data: unknown) => void) =>
      safeOn('document:streaming-error', callback),
    onCreated: (callback: (data: DocumentWithContent) => void) =>
      safeOn('document:created', callback),
    onUpdated: (callback: (data: DocumentWithContent) => void) =>
      safeOn('document:updated', callback),
    onDeleted: (callback: (data: unknown) => void) => safeOn('document:deleted', callback),
    onAiUpdating: (callback: (data: unknown) => void) => safeOn('document:ai-updating', callback),
    onAiPreview: (callback: (data: unknown) => void) => safeOn('document:ai-preview', callback),
    onAiDone: (callback: (data: unknown) => void) => safeOn('document:ai-done', callback),
  },
  chat: {
    stream: (
      message: string,
      projectId?: string | null,
      conversationId?: string | null,
      documentId?: string | null,
      requestId?: string,
      imagePaths?: string[],
    ) =>
      safeInvoke<IpcResult<ChatStreamDoneEvent>>('chat:stream', {
        message,
        projectId,
        conversationId,
        documentId,
        requestId,
        imagePaths,
      }),
    uploadImage: (projectId: string, dataUrl: string) =>
      safeInvoke('chat:upload-image', { projectId, dataUrl }),
    cancel: (projectId?: string, conversationId?: string) =>
      safeInvoke('chat:cancel', { projectId, conversationId }),
    history: (projectId?: string, conversationId?: string) =>
      safeInvoke('chat:history', { projectId, conversationId }),
    clear: (projectId?: string, conversationId?: string) =>
      safeInvoke('chat:clear', { projectId, conversationId }),
    setMode: (mode: 'ask' | 'edit', projectId?: string, conversationId?: string) =>
      safeInvoke('chat:set-mode', { mode, projectId, conversationId }),
    getMode: (projectId?: string, conversationId?: string) =>
      safeInvoke('chat:get-mode', { projectId, conversationId }),
    attachDoc: (docId: string, projectId?: string, conversationId?: string) =>
      safeInvoke('chat:attach-doc', { docId, projectId, conversationId }),
    detachDoc: (docId: string, projectId?: string, conversationId?: string) =>
      safeInvoke('chat:detach-doc', { docId, projectId, conversationId }),
    attachFile: (path: string, projectId?: string, conversationId?: string) =>
      safeInvoke('chat:attach-file', { path, projectId, conversationId }),
    detachFile: (path: string, projectId?: string, conversationId?: string) =>
      safeInvoke('chat:detach-file', { path, projectId, conversationId }),
    clearAttachments: (projectId?: string, conversationId?: string) =>
      safeInvoke('chat:clear-attachments', { projectId, conversationId }),
    editSelection: (
      docId: string,
      selectedText: string,
      prefix: string,
      suffix: string,
      instruction: string,
    ) => safeInvoke('chat:edit-selection', { docId, selectedText, prefix, suffix, instruction }),
    cancelEditSelection: () => safeInvoke('chat:edit-selection:cancel'),
    applySelectionEdit: (
      docId: string,
      oldText: string,
      prefix: string,
      suffix: string,
      newText: string,
    ) => safeInvoke('chat:apply-selection-edit', { docId, oldText, prefix, suffix, newText }),
    onStreamToken: (callback: (data: ChatStreamTokenEvent) => void) =>
      safeOn('chat:stream-token', callback),
    onStreamDone: (callback: (data: ChatStreamDoneEvent) => void) =>
      safeOn('chat:stream-done', callback),
    onStreamError: (callback: (data: ChatStreamErrorEvent) => void) =>
      safeOn('chat:stream-error', callback),
    onThinkingUpdate: (callback: (data: unknown) => void) =>
      safeOn('chat:thinking-update', callback),
    onThinkingToken: (callback: (data: unknown) => void) => safeOn('chat:thinking-token', callback),
    onReasoningToken: (callback: (data: unknown) => void) =>
      safeOn('chat:reasoning-token', callback),
    onTeamUpdate: (callback: (data: unknown) => void) => safeOn('chat:team-update', callback),
    // ask_user 交互问答：主 Agent 提问事件 + 用户回答回传
    onAskUser: (callback: (data: unknown) => void) => safeOn('chat:ask-user', callback),
    answerAskUser: (payload: {
      projectId?: string | null;
      conversationId?: string;
      requestId?: string;
      questionId: string;
      answer: string;
      selectedOption?: string | null;
      skipped?: boolean;
    }) => safeInvoke('chat:answer-ask-user', payload),
    interject: (conversationId: string, content: string) =>
      safeInvoke('chat:interject', { conversationId, content }),
    guide: (conversationId: string, content: string) =>
      safeInvoke('chat:guide', { conversationId, content }),
    onModeChanged: (callback: (data: unknown) => void) => safeOn('chat:mode-changed', callback),
    onEditSelectionToken: (callback: (data: unknown) => void) =>
      safeOn('chat:edit-selection:token', callback),
    onEditSelectionDone: (callback: (data: unknown) => void) =>
      safeOn('chat:edit-selection:done', callback),
    onEditSelectionError: (callback: (data: unknown) => void) =>
      safeOn('chat:edit-selection:error', callback),
  },
  conversation: {
    list: (projectId?: string | null) => safeInvoke('conversation:list', { projectId }),
    get: (id: string) => safeInvoke('conversation:get', { id }),
    create: (projectId?: string | null, title?: string) =>
      safeInvoke('conversation:create', { projectId, title }),
    rename: (id: string, title: string) => safeInvoke('conversation:rename', { id, title }),
    delete: (id: string) => safeInvoke('conversation:delete', { id }),
  },
  config: {
    get: () => safeInvoke('config:get'),
    update: (updates: Record<string, unknown>) => safeInvoke('config:update', updates),
    testConnection: (llmConfig?: { api_key?: string; base_url?: string; model?: string }) =>
      safeInvoke('config:testConnection', llmConfig),
    pickExportDir: (current?: string) => safeInvoke('config:pickExportDir', { current }),
    switchModel: (payload: { provider: string; model?: string }) =>
      safeInvoke('config:switchModel', payload),
    listModels: (payload: { provider: string }) => safeInvoke('config:listModels', payload),
    listSwitchable: () => safeInvoke('config:listSwitchable'),
  },
  template: {
    list: () => safeInvoke('template:list'),
    get: (id: string) => safeInvoke('template:get', { id }),
  },
  skill: {
    list: (conversationId?: string) => safeInvoke('skill:list', { conversationId }),
    listExperts: () => safeInvoke('skill:listExperts'),
    get: (id: string) => safeInvoke('skill:get', { id }),
    create: (data: {
      id?: string;
      name: string;
      description: string;
      content: string;
      version?: string;
      author?: string;
      tags?: string[];
      role?: string;
      icon?: string;
    }) => safeInvoke('skill:create', data),
    update: (
      id: string,
      updates: {
        name?: string;
        description?: string;
        content?: string;
        role?: string;
        icon?: string;
      },
    ) => safeInvoke('skill:update', { id, ...updates }),
    delete: (id: string) => safeInvoke('skill:delete', { id }),
    setDefaultAttached: (id: string, attached: boolean) =>
      safeInvoke('skill:setDefaultAttached', { id, attached }),
    setConversationSkills: (conversationId: string, skillIds: string[]) =>
      safeInvoke('skill:setConversationSkills', { conversationId, skillIds }),
  },
  keySettings: {
    list: (projectId: string, filters?: { verifiedOnly?: boolean; sourceDocId?: string }) =>
      safeInvoke('key-settings:list', { projectId, ...filters }),
    get: (id: string) => safeInvoke('key-settings:get', { id }),
    verify: (id: string) => safeInvoke('key-settings:verify', { id }),
    reject: (id: string) => safeInvoke('key-settings:reject', { id }),
    updateAndVerify: (
      id: string,
      patch: {
        key?: string;
        value?: string;
        value_type?: 'number' | 'formula' | 'enum' | 'string';
        unit?: string;
      },
    ) => safeInvoke('key-settings:update-and-verify', { id, ...patch }),
    extract: (docId: string) => safeInvoke('key-settings:extract', { docId }),
    removeByDoc: (docId: string) => safeInvoke('key-settings:remove-by-doc', { docId }),
    syncStatusGet: (docId: string) => safeInvoke('key-settings:sync-status:get', { docId }),
    syncStatusList: (projectId: string) =>
      safeInvoke('key-settings:sync-status:list', { projectId }),
    syncStatusClear: (docId: string) => safeInvoke('key-settings:sync-status:clear', { docId }),
    onExtracted: (callback: (data: unknown) => void) => safeOn('key-settings:extracted', callback),
    onSyncStatusChanged: (callback: (data: unknown) => void) =>
      safeOn('key-settings:sync-status-changed', callback),
  },
  memory: {
    list: (filters?: {
      projectId?: string | null;
      type?: 'preference' | 'design_decision' | 'lesson' | 'project_arc';
      keyword?: string;
      verifiedOnly?: boolean;
      limit?: number;
    }) => safeInvoke('memory:list', filters || {}),
    stats: (projectId?: string | null) => safeInvoke('memory:stats', { projectId }),
    get: (id: string) => safeInvoke('memory:get', { id }),
    create: (input: {
      projectId?: string | null;
      type: 'preference' | 'design_decision' | 'lesson' | 'project_arc';
      content: string;
      importance?: number;
      tags?: string[];
    }) => safeInvoke('memory:create', input),
    update: (input: {
      id: string;
      type?: 'preference' | 'design_decision' | 'lesson' | 'project_arc';
      content?: string;
      importance?: number;
      tags?: string[];
    }) => safeInvoke('memory:update', input),
    verify: (id: string) => safeInvoke('memory:verify', { id }),
    delete: (id: string) => safeInvoke('memory:delete', { id }),
    recall: (params: {
      projectId?: string | null;
      type?: 'preference' | 'design_decision' | 'lesson' | 'project_arc';
      keyword?: string;
      limit?: number;
      includeUnverified?: boolean;
    }) => safeInvoke('memory:recall', params),
    extract: (input: {
      projectId?: string | null;
      conversationId: string;
      conversationText: string;
    }) => safeInvoke('memory:extract', input),
    onExtracted: (callback: (data: unknown) => void) => safeOn('memory:extracted', callback),
    onChanged: (callback: (data: unknown) => void) => safeOn('memory:changed', callback),
  },
  designTask: {
    list: (input: { projectId: string; statuses?: string[] }) =>
      safeInvoke('design-task:list', input),
    get: (taskId: string) => safeInvoke('design-task:get', { taskId }),
    create: (input: {
      projectId: string;
      goal: string;
      genre?: string | null;
      primaryDimensionIds?: string[];
      relatedDimensionIds?: string[];
      skeleton?: unknown[];
      conversationId: string;
    }) => safeInvoke('design-task:create', input),
    confirm: (input: { taskId: string; conversationId: string; skeleton?: unknown[] }) =>
      safeInvoke('design-task:confirm', input),
    advance: (taskId: string) => safeInvoke('design-task:advance', { taskId }),
    pause: (taskId: string) => safeInvoke('design-task:pause', { taskId }),
    resume: (taskId: string, conversationId: string) =>
      safeInvoke('design-task:resume', { taskId, conversationId }),
    abort: (taskId: string) => safeInvoke('design-task:abort', { taskId }),
    delete: (taskId: string) => safeInvoke('design-task:delete', { taskId }),
    questions: (input: { projectId: string; statuses?: string[] }) =>
      safeInvoke('design-task:questions', input),
    resolveQuestion: (input: {
      questionId: string;
      resolution: string;
      target?: 'key_setting' | 'memory' | 'none';
      keySetting?: {
        key: string;
        concept: string;
        value: string;
        valueType?: 'number' | 'formula' | 'enum' | 'string';
        unit?: string;
      };
    }) => safeInvoke('design-task:resolve-question', input),
    dismissQuestion: (questionId: string) =>
      safeInvoke('design-task:dismiss-question', { questionId }),
    onTaskChanged: (callback: (data: unknown) => void) => safeOn('design-task:changed', callback),
    onQuestionChanged: (callback: (data: unknown) => void) =>
      safeOn('design-question:changed', callback),
  },
});
