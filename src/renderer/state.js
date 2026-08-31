const state = {
  projects: [],
  currentProjectId: null,
  currentConversationId: null,
  currentConversationTitle: '新对话',
  conversations: [],
  currentDocumentId: null,
  documents: [],
  documentsSyncStatus: [],
  // Map<docId, DocumentSyncStatus>，由 refreshSyncStatuses 维护，renderDocTree O(1) 查找
  documentsSyncStatusMap: {},
  isLoading: false,
  permissionMode: 'edit',
  attachedDocs: [],
  commandSuggestionsVisible: false,
  selectedCommandIndex: 0,
  filteredCommands: [],
  streamingDocId: null,
  streamingDocContent: '',
  aiUpdatingDocId: null,
  aiUpdatingTitle: null,
  aiUpdatingMeta: null,
  aiPreviewDocId: null,
  aiPreviewContent: '',
  aiPreviewTitle: null,
  editingDocId: null,
  editOriginalContent: null,
  hasLLMConfig: false,
  confirmCallback: null,
  confirmCancelCallback: null,
  sidebarOpen: true,
  previewOpen: true,
  isMaximized: false,
  searchQuery: '',
  tocVisible: false,
  docActionsMenuOpen: false,
  selectionEdit: {
    active: false,
    docId: null,
    selectedText: '',
    prefix: '',
    suffix: '',
    instruction: '',
    streamingText: '',
    streaming: false,
    done: false,
    _range: null,
    _contentEl: null,
    _markEl: null,
  }
};


const SLASH_COMMANDS = [
  { command: '/gdd', icon: 'sparkles', title: '/gdd', description: '快速生成迷你版 GDD（直接描述游戏想法）' },
  { command: '/gdd mini', icon: 'file-text', title: '/gdd mini', description: '生成迷你版 GDD（可带描述）' },
  { command: '/gdd standard', icon: 'file-plus-2', title: '/gdd standard', description: '生成标准版完整 GDD（可带描述）' },
  { command: '/roundtable', icon: 'users-round', title: '/roundtable', description: '专家圆桌：多位只读专家多轮互相讨论推演（可附议题）' },
  { command: '/help', icon: 'help-circle', title: '/help', description: '查看所有可用命令和使用说明' },
  { command: '/clear', icon: 'eraser', title: '/clear', description: '清空当前对话历史' },
  { command: '/new', icon: 'message-square-plus', title: '/new', description: '开始新对话' }
];


const $ = (id) => document.getElementById(id);
