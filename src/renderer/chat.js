function setupCommandSuggestions() {
  const listEl = $('commandList');
  if (listEl) {
    listEl.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const item = e.target.closest('.command-item');
      if (item) {
        const index = parseInt(item.dataset.index || '0', 10);
        selectCommandByIndex(index);
      }
    });
    listEl.addEventListener('mousemove', (e) => {
      const item = e.target.closest('.command-item');
      if (item) {
        const index = parseInt(item.dataset.index || '0', 10);
        if (index !== state.selectedCommandIndex) {
          state.selectedCommandIndex = index;
          updateCommandSelection();
        }
      }
    });
  }
}

function showCommandSuggestions(filter = '') {
  const suggestionsEl = $('commandSuggestions');
  const listEl = $('commandList');
  if (!suggestionsEl || !listEl) return;
  const searchTerm = filter.toLowerCase();
  state.filteredCommands = SLASH_COMMANDS.filter((cmd) => {
    if (!filter || filter === '/') return true;
    return cmd.command.toLowerCase().startsWith(searchTerm);
  });
  if (state.filteredCommands.length === 0) {
    hideCommandSuggestions();
    return;
  }
  state.selectedCommandIndex = 0;
  state.commandSuggestionsVisible = true;
  listEl.innerHTML = state.filteredCommands
    .map(
      (cmd, i) => `
    <div class="command-item ${i === 0 ? 'selected' : ''}" data-index="${i}" data-command="${escapeHtml(cmd.command)}">
      <div class="command-icon"><i aria-hidden="true" data-lucide="${escapeHtml(cmd.icon)}" class="icon-16"></i></div>
      <div class="command-info">
        <div class="command-name">${escapeHtml(cmd.title)}</div>
        <div class="command-desc">${escapeHtml(cmd.description)}</div>
      </div>
    </div>
  `,
    )
    .join('');
  suggestionsEl.classList.add('show');
  lucide.createIcons({ root: listEl });
}

function hideCommandSuggestions() {
  const suggestionsEl = $('commandSuggestions');
  const listEl = $('commandList');
  if (suggestionsEl) suggestionsEl.classList.remove('show');
  if (listEl) listEl.innerHTML = '';
  state.commandSuggestionsVisible = false;
  state.selectedCommandIndex = 0;
}

function updateCommandSelection() {
  const listEl = $('commandList');
  if (!listEl) return;
  const items = listEl.querySelectorAll('.command-item');
  items.forEach((item, i) => {
    item.classList.toggle('selected', i === state.selectedCommandIndex);
    if (i === state.selectedCommandIndex) item.scrollIntoView({ block: 'nearest' });
  });
}

function selectCommandByIndex(index) {
  if (index < 0 || index >= state.filteredCommands.length) return;
  const cmd = state.filteredCommands[index];
  const input = $('chatInput');
  hideCommandSuggestions();
  // /roundtable：不填入输入框，直接打开专家圆桌配置面板
  if (cmd.command === '/roundtable') {
    if (input) input.value = '';
    if (typeof openRoundtablePanel === 'function') openRoundtablePanel();
    return;
  }
  if (input) {
    input.value = cmd.command + ' ';
    input.focus();
    autoResizeTextarea(input);
  }
}

function handleCommandKeydown(e) {
  if (!state.commandSuggestionsVisible) return false;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    state.selectedCommandIndex = Math.min(
      state.selectedCommandIndex + 1,
      state.filteredCommands.length - 1,
    );
    updateCommandSelection();
    return true;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    state.selectedCommandIndex = Math.max(state.selectedCommandIndex - 1, 0);
    updateCommandSelection();
    return true;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    selectCommandByIndex(state.selectedCommandIndex);
    return true;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    hideCommandSuggestions();
    return true;
  }
  if (e.key === 'Tab') {
    e.preventDefault();
    selectCommandByIndex(state.selectedCommandIndex);
    return true;
  }
  return false;
}

function handleChatInput(e) {
  autoResizeTextarea(e.target);
  const value = e.target.value;
  if (value.startsWith('/') && !value.includes(' ')) showCommandSuggestions(value);
  else hideCommandSuggestions();
}

let _rafPending = false;

let _rafDirty = false;

let isStreamingDone = false;

let fullResponse = '';

// 推理模型原生思考链（reasoning_content 字段），独立于 ReAct thought（content 字段）
let reasoningContent = '';

let gddDocumentId = null;

let hasError = false;

let toolSteps = [];

let docEdits = [];

// ReAct Round 状态：每个 round = { reasoning: '', reasoningDone: false, thought: '', thoughtDone: false, toolIds: [] }
// thinking_start 时 push 新 round；reasoning_token 追加到当前 round.reasoning（按轮分块，
// 深度推理跟随各轮 thought/tool-steps 穿插显示，无 round 时退回全局 reasoningContent）；
// thinking_token 追加到当前 round.thought；
// tool_start 时把 toolId 关联到当前 round；responding 时若 thought 非空且无 tools 则提升为最终回答
let reactRounds = [];

// 专家工具活动 → 状态条中文标签：复用 ui.js 的 getToolLabel（单一来源，词法作用域可达）
// getToolLabel(tool, {}, false).label 返回进行时文案（如"读取文档中"），截去尾缀"中/…"后用于状态条
function toolActivityLabel(toolName) {
  if (typeof getToolLabel !== 'function') return '工作中';
  const label = getToolLabel(toolName, {}, false).label || '工作中';
  return label.replace(/中$/, '');
}

// 多智能体协作面板（讨论时间线）状态：由 chat:team-update 事件驱动，ui.js 的 syncTeamPanels 渲染。
// 每个 panel = { sessionId, kind, topic, rounds, currentRound, done, lastActivityAt, activityText,
//                messages: [{ id, agentId, agentName, icon, round, content, pending, toolStatus }] }
// lastActivityAt/activityText 供输入区上方的「圆桌进行中」状态条显示实时活动（不依赖滚动到面板）。
let teamPanels = [];
let meetingInputMode = 'interject';
let projectSelectionRequestToken = 0;
let projectListRequestToken = 0;
let documentListRequestToken = 0;
let generationRequestToken = 0;
let activeGenerationContext = null;

function captureChatContext(projectId, conversationId) {
  return {
    projectId: projectId === undefined ? (state.currentProjectId ?? null) : projectId,
    conversationId:
      conversationId === undefined ? (state.currentConversationId ?? null) : conversationId,
  };
}

function chatContextsMatch(left, right) {
  return left?.projectId === right?.projectId && left?.conversationId === right?.conversationId;
}

function isCurrentChatContext(context) {
  return chatContextsMatch(context, captureChatContext());
}

function responseMatchesChatContext(payload, context) {
  if (!payload || typeof payload !== 'object' || !isCurrentChatContext(context)) return false;
  if ((payload.conversationId ?? null) !== context.conversationId) return false;
  if (
    Object.prototype.hasOwnProperty.call(payload, 'projectId') &&
    (payload.projectId ?? null) !== context.projectId
  ) {
    return false;
  }
  return true;
}

function beginChatContextLoad(context, { resetHistory = true } = {}) {
  if (!isCurrentChatContext(context)) return false;
  if (typeof invalidateSelectionEditContext === 'function') {
    invalidateSelectionEditContext();
  }
  if (typeof invalidateSkillPickerContext === 'function') {
    invalidateSkillPickerContext();
  }
  if (
    pendingPermissionModeContext &&
    !permissionModeContextsMatch(pendingPermissionModeContext, context)
  ) {
    permissionModeChangeRequestToken += 1;
    permissionModeChangePending = false;
    state.permissionModeChangePending = false;
    pendingPermissionModeContext = null;
  }
  if (resetHistory) state.chatHistoryReady = false;
  state.permissionMode = null;
  state.permissionModeReady = false;
  state.permissionModeLoading = true;
  state.permissionModeError = false;
  const workspace = $('workspace');
  workspace?.classList.remove('edit-mode', 'readonly-mode');
  const lockBtn = $('modeLockBtn');
  const lockIcon = $('modeLockIcon');
  const input = $('chatInput');
  if (lockBtn) lockBtn.title = '正在确认当前对话权限';
  if (lockIcon) lockIcon.setAttribute('data-lucide', 'loader-circle');
  if (input) input.placeholder = '正在加载当前对话与权限…';
  syncContextControls();
  lucide.createIcons();
  return true;
}

function failChatContextLoad(context, message) {
  if (!isCurrentChatContext(context)) return false;
  state.permissionMode = null;
  state.permissionModeReady = false;
  state.permissionModeLoading = false;
  state.permissionModeError = true;
  const lockBtn = $('modeLockBtn');
  const lockIcon = $('modeLockIcon');
  const input = $('chatInput');
  if (lockBtn) lockBtn.title = '权限确认失败，请重新选择当前对话重试';
  if (lockIcon) lockIcon.setAttribute('data-lucide', 'circle-alert');
  if (input) input.placeholder = '权限确认失败，请重新选择当前对话重试';
  syncContextControls();
  lucide.createIcons();
  if (message) toast(message, 'error');
  return true;
}

function isActiveGenerationContext(context) {
  return !!(
    context &&
    activeGenerationContext?.requestToken === context.requestToken &&
    chatContextsMatch(activeGenerationContext, context) &&
    isCurrentChatContext(context)
  );
}

function generationEventMatchesContext(payload, context) {
  if (!isActiveGenerationContext(context)) return false;
  if (!payload || typeof payload !== 'object') return false;
  return (
    (payload.projectId ?? null) === context.projectId &&
    (payload.conversationId ?? null) === context.conversationId &&
    payload.requestId === context.requestId
  );
}

function captureGenerationEventContext(payload) {
  const context = activeGenerationContext;
  return generationEventMatchesContext(payload, context) ? context : null;
}

function updateTeamParticipant(panel, agent, status, detail) {
  if (!panel || !agent?.id) return;
  panel.participantStates ||= {};
  const previous = panel.participantStates[agent.id] || {};
  panel.participantStates[agent.id] = { ...previous, ...agent, status, detail };
}

function setMeetingInputMode(mode) {
  if (mode !== 'interject' && mode !== 'guide') return;
  meetingInputMode = mode;
  document.querySelectorAll('.meeting-compose-mode').forEach((button) => {
    const selected = button.dataset.mode === mode;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-checked', selected ? 'true' : 'false');
  });
  const input = $('chatInput');
  if (input && hasActiveTeamPanel()) {
    input.placeholder =
      mode === 'guide' ? '输入需要专家重新讨论的方向…' : '输入要追问或补充的内容…';
  }
  const status = $('meetingComposeStatus');
  if (status) {
    status.textContent = mode === 'guide' ? '将开启新讨论线' : '专家会优先回应';
  }
  const sendButton = $('interjectSendBtn');
  if (sendButton) {
    sendButton.setAttribute('aria-label', mode === 'guide' ? '发送新议题' : '发送插话');
    sendButton.title = mode === 'guide' ? '发送新议题' : '发送插话';
  }
}

window.setMeetingInputMode = setMeetingInputMode;

function handleMeetingModeKeydown(event) {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
  event.preventDefault();
  const mode = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? 'interject' : 'guide';
  setMeetingInputMode(mode);
  document.querySelector(`.meeting-compose-mode[data-mode="${mode}"]`)?.focus();
}

window.handleMeetingModeKeydown = handleMeetingModeKeydown;

function openTeamMeetingDock() {
  const dock = $('teamMeetingDock');
  const preview = $('docPreviewCard');
  if (!dock || !preview) return;
  dock.classList.add('show');
  dock.setAttribute('aria-hidden', 'false');
  preview.classList.add('meeting-suppressed');
}

function closeTeamMeetingDock() {
  const dock = $('teamMeetingDock');
  const preview = $('docPreviewCard');
  if (dock) {
    dock.classList.remove('show');
    dock.setAttribute('aria-hidden', 'true');
  }
  if (preview) preview.classList.remove('meeting-suppressed');
}

window.openTeamMeetingDock = openTeamMeetingDock;
window.closeTeamMeetingDock = closeTeamMeetingDock;

async function loadProjects(requestGuard = null) {
  const requestToken = ++projectListRequestToken;
  const isCurrentRequest = () =>
    requestToken === projectListRequestToken && (!requestGuard || requestGuard());
  try {
    const result = await window.api.project.list();
    if (!isCurrentRequest()) return false;
    if (result.success) {
      const projects = result.data || [];
      const documentsLoaded = await loadAllDocuments(projects, isCurrentRequest);
      if (!documentsLoaded || !isCurrentRequest()) return false;
      state.projects = projects;
      renderProjectLists();
      renderDocTree();
      updateConfigWarning();
      updateEmptyState();
      // 项目管理/编辑弹窗开着时同步刷新（Agent 通过 update_project 改名/改描述后实时可见）
      if (typeof renderProjectManager === 'function') renderProjectManager();
      if (typeof refreshEditProjectModal === 'function') refreshEditProjectModal();
      if (state.projects.length > 0 && !state.currentProjectId)
        await selectProject(state.projects[0].id);
      if (!isCurrentRequest()) return false;
      return true;
    }
    return false;
  } catch (e) {
    if (!isCurrentRequest()) return false;
    reportError(e, '加载项目失败');
    return false;
  }
}

async function loadAllDocuments(projects = state.projects, requestGuard = null) {
  const requestToken = ++documentListRequestToken;
  const isCurrentRequest = () =>
    requestToken === documentListRequestToken && (!requestGuard || requestGuard());
  const documents = [];
  for (const p of projects) {
    try {
      const result = await window.api.document.list(p.id);
      if (!isCurrentRequest()) return false;
      if (result.success) documents.push(...result.data);
      else toast('加载文档列表失败', 'error');
    } catch (e) {
      if (!isCurrentRequest()) return false;
      reportError(e, '加载文档失败');
      toast('加载文档失败', 'error');
    }
  }
  if (!isCurrentRequest()) return false;
  state.documents = documents;
  return true;
}

async function loadConversations(projectId = state.currentProjectId, requestGuard = null) {
  const isCurrentRequest = () =>
    projectId === state.currentProjectId && (!requestGuard || requestGuard());
  if (!projectId) {
    state.conversations = [];
    state.currentConversationId = null;
    renderConvList();
    return true;
  }
  try {
    const result = await window.api.conversation.list(projectId);
    if (!isCurrentRequest()) return false;
    if (result.success && result.data) {
      state.conversations = result.data;
    } else {
      state.conversations = [];
      renderConvList();
      return false;
    }
  } catch (e) {
    if (!isCurrentRequest()) return false;
    reportError(e, '加载对话列表失败');
    state.conversations = [];
    renderConvList();
    return false;
  }
  renderConvList();
  return true;
}

let conversationSelectionRequestToken = 0;

async function loadChatHistory(conversationId, selectionToken = conversationSelectionRequestToken) {
  const projectId = state.currentProjectId;
  const cid = conversationId || state.currentConversationId;
  if (!cid) {
    state.chatHistoryReady = false;
    const messages = $('chatMessages');
    messages.innerHTML = '';
    updateEmptyState();
    return true;
  }
  try {
    const result = await window.api.chat.history(projectId, cid);
    if (
      selectionToken !== conversationSelectionRequestToken ||
      state.currentProjectId !== projectId ||
      state.currentConversationId !== cid
    ) {
      return false;
    }
    if (!result?.success) {
      reportError(new Error(result?.error || '加载历史对话失败'), '加载历史对话失败');
      toast(result?.error || '加载历史对话失败', 'error');
      return false;
    }
    state.chatHistoryReady = true;
    const messages = $('chatMessages');
    messages.innerHTML = '';
    historyRoundCounter = 0;
    teamPanels = []; // 历史伪面板不跨会话残留（save 定位以当前 teamPanels 为准）
    closeTeamMeetingDock();
    state.currentConversationId = cid;
    if (result.success && result.data?.messages?.length > 0) {
      result.data.messages.forEach((msg) =>
        addChatMessage(
          msg.role,
          msg.content,
          [],
          false,
          null,
          msg.tool_calls,
          msg.agentMeta,
          msg.attachments || null,
        ),
      );
    } else {
      const projectDocs = state.documents.filter((d) => d.project_id === state.currentProjectId);
      if (projectDocs.length === 0) updateEmptyState();
      else {
        messages.innerHTML = `<div class="chat-empty-state" id="chatEmpty"><div class="empty-state-content" id="emptyStateContent"></div></div>`;
        updateEmptyState();
      }
    }
    renderConvList();
    updateChatHeader();
    lucide.createIcons();
    syncContextControls();
    return true;
  } catch (e) {
    if (
      selectionToken === conversationSelectionRequestToken &&
      state.currentProjectId === projectId &&
      state.currentConversationId === cid
    ) {
      reportError(e, '加载历史对话失败');
      toast('加载历史对话失败', 'error');
    }
    return false;
  }
}

async function selectConversation(conversationId) {
  if (!conversationId || state.isLoading) return;
  const projectId = state.currentProjectId;
  if (!projectId) return false;
  const selectionToken = ++conversationSelectionRequestToken;
  permissionModeReadRequestToken += 1;
  state.conversationSelectionPending = true;
  state.currentConversationId = conversationId;
  state.attachedDocs = [];
  state.attachedProjectFiles = [];
  beginChatContextLoad(captureChatContext(projectId, conversationId));
  syncPermissionModeLock();
  const conv = state.conversations.find((c) => c.id === conversationId);
  state.currentConversationTitle = conv?.title || '新对话';
  try {
    const historyLoaded = await loadChatHistory(conversationId, selectionToken);
    if (
      !historyLoaded ||
      selectionToken !== conversationSelectionRequestToken ||
      state.currentProjectId !== projectId ||
      state.currentConversationId !== conversationId
    ) {
      if (selectionToken === conversationSelectionRequestToken) {
        failChatContextLoad(captureChatContext(projectId, conversationId));
      }
      return false;
    }
    const modeLoaded = await loadPermissionModeForContext(projectId, conversationId);
    if (
      !modeLoaded ||
      selectionToken !== conversationSelectionRequestToken ||
      state.currentProjectId !== projectId ||
      state.currentConversationId !== conversationId
    ) {
      return false;
    }
    renderAttachmentChips();
    renderProjectFileList();
    if (state.currentProjectFilePath) renderProjectFilePreview();
    renderConvList();
    updateChatHeader();
    refreshSkillBadgeForConversation(conversationId);
    return true;
  } finally {
    if (
      selectionToken === conversationSelectionRequestToken &&
      state.currentProjectId === projectId &&
      state.currentConversationId === conversationId
    ) {
      state.conversationSelectionPending = false;
      syncContextControls();
    }
  }
}

async function newConversation() {
  if (!state.currentProjectId) {
    toast('请先选择项目', 'error');
    return;
  }
  if (state.isLoading) {
    toast('请等待当前对话完成', 'error');
    return;
  }
  if (state.conversationSelectionPending) return false;
  const projectId = state.currentProjectId;
  const previousContext = captureChatContext();
  const previousContextStatus = {
    chatHistoryReady: state.chatHistoryReady,
    permissionMode: state.permissionMode,
    permissionModeReady: state.permissionModeReady,
    permissionModeLoading: state.permissionModeLoading,
    permissionModeError: state.permissionModeError,
  };
  const createToken = ++conversationSelectionRequestToken;
  state.conversationSelectionPending = true;
  beginChatContextLoad(previousContext, { resetHistory: false });
  try {
    const result = await window.api.conversation.create(projectId, '新对话');
    if (createToken !== conversationSelectionRequestToken || state.currentProjectId !== projectId) {
      return false;
    }
    if (result.success && result.data) {
      const selectionToken = createToken;
      permissionModeReadRequestToken += 1;
      state.currentConversationId = result.data.id;
      state.currentConversationTitle = result.data.title || '新对话';
      state.attachedDocs = [];
      state.attachedProjectFiles = [];
      beginChatContextLoad(captureChatContext(projectId, result.data.id));
      syncPermissionModeLock();
      const conversationsLoaded = await loadConversations(
        projectId,
        () =>
          createToken === conversationSelectionRequestToken && state.currentProjectId === projectId,
      );
      if (
        !conversationsLoaded ||
        createToken !== conversationSelectionRequestToken ||
        state.currentProjectId !== projectId
      ) {
        return false;
      }
      const historyLoaded = await loadChatHistory(result.data.id, selectionToken);
      if (
        !historyLoaded ||
        selectionToken !== conversationSelectionRequestToken ||
        state.currentProjectId !== projectId ||
        state.currentConversationId !== result.data.id
      ) {
        return false;
      }
      const modeLoaded = await loadPermissionModeForContext(projectId, result.data.id);
      if (!modeLoaded) return false;
      renderAttachmentChips();
      renderProjectFileList();
      if (state.currentProjectFilePath) renderProjectFilePreview();
      renderConvList();
      updateChatHeader();
      return true;
    } else {
      toast('创建新对话失败: ' + (result.error || ''), 'error');
      return false;
    }
  } catch (e) {
    if (createToken === conversationSelectionRequestToken && state.currentProjectId === projectId) {
      reportError(e, '创建新对话失败');
      toast('创建新对话失败', 'error');
    }
    return false;
  } finally {
    if (createToken === conversationSelectionRequestToken && state.currentProjectId === projectId) {
      state.conversationSelectionPending = false;
      if (state.currentConversationId === previousContext.conversationId) {
        Object.assign(state, previousContextStatus);
        if (
          previousContextStatus.permissionModeReady &&
          (previousContextStatus.permissionMode === 'ask' ||
            previousContextStatus.permissionMode === 'edit')
        ) {
          applyPermissionMode(previousContextStatus.permissionMode);
        }
      }
      syncContextControls();
    }
  }
}

async function renameConversation(id, title) {
  if (!title || !title.trim()) return;
  try {
    const result = await window.api.conversation.rename(id, title.trim());
    if (result.success) {
      const conv = state.conversations.find((c) => c.id === id);
      if (conv) conv.title = title.trim();
      if (id === state.currentConversationId) state.currentConversationTitle = title.trim();
      renderConvList();
      updateChatHeader();
    }
  } catch (e) {
    reportError(e, '重命名对话失败');
  }
}

let renamingConvId = null;

function showRenameConvInput(id, currentTitle) {
  if (renamingConvId) return;
  renamingConvId = id;
  const item = document.querySelector(`.conv-item[data-id="${id}"]`);
  if (!item) {
    renamingConvId = null;
    return;
  }
  const titleSpan = item.querySelector('.conv-item__title');
  if (!titleSpan) {
    renamingConvId = null;
    return;
  }
  const currentText = titleSpan.textContent || currentTitle || '';
  const input = document.createElement('input');
  input.type = 'text';
  input.value = currentText;
  input.style.cssText =
    'flex:1;min-width:0;background:var(--color-bg-tertiary);border:1px solid var(--color-accent);color:var(--color-text-primary);font-size:var(--text-sm);padding:2px 6px;border-radius:var(--radius-sm);outline:none;font-family:inherit;';
  titleSpan.replaceWith(input);
  input.focus();
  input.select();
  const actionsEl = item.querySelector('.conv-item__actions');
  if (actionsEl) actionsEl.style.display = 'none';
  const finish = async (save) => {
    if (!renamingConvId) return;
    const newTitle = save ? input.value.trim() : '';
    renamingConvId = null;
    if (actionsEl) actionsEl.style.display = '';
    if (save && newTitle && newTitle !== currentText) {
      await renameConversation(id, newTitle);
    } else {
      renderConvList();
    }
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}

async function deleteConversation(id) {
  if (state.isLoading) {
    toast('请先停止当前生成，再删除对话', 'info');
    return;
  }
  showConfirm(
    '删除对话',
    '确定要删除这个对话吗？对话中的所有消息将被永久删除，此操作不可撤销。',
    async () => {
      if (state.isLoading) {
        toast('请先停止当前生成，再删除对话', 'info');
        return;
      }
      const projectId = state.currentProjectId;
      try {
        const result = await window.api.conversation.delete(id);
        if (projectId !== state.currentProjectId) return;
        if (result.success) {
          toast('对话已删除', 'success');
          await loadConversations(projectId);
          if (id === state.currentConversationId) {
            if (state.conversations.length > 0) {
              await selectConversation(state.conversations[0].id);
            } else {
              state.currentConversationId = null;
              state.currentConversationTitle = '新对话';
              state.attachedDocs = [];
              state.attachedProjectFiles = [];
              state.chatHistoryReady = false;
              state.permissionMode = null;
              state.permissionModeReady = false;
              state.permissionModeLoading = false;
              state.permissionModeError = false;
              permissionModeReadRequestToken += 1;
              syncPermissionModeLock();
              const messages = $('chatMessages');
              messages.innerHTML = '';
              updateEmptyState();
              renderConvList();
              renderDocTree();
              renderProjectFileList();
              renderAttachmentChips();
              if (state.currentProjectFilePath) renderProjectFilePreview();
              updateChatHeader();
            }
          }
        }
      } catch (e) {
        if (projectId === state.currentProjectId) {
          reportError(e, '删除对话失败');
          toast('删除对话失败', 'error');
        }
      }
    },
    { danger: true },
  );
}

async function selectProject(projectId) {
  if (!projectId) return false;
  if (state.isLoading || state.conversationSelectionPending) {
    toast('请等待当前操作完成后再切换项目', 'info');
    return false;
  }
  const requestToken = ++projectSelectionRequestToken;
  const isCurrentRequest = () =>
    requestToken === projectSelectionRequestToken && state.currentProjectId === projectId;
  state.projectSelectionPending = true;
  syncContextControls();
  if (state.editingDocId) cancelEditDoc(true);
  conversationSelectionRequestToken += 1;
  permissionModeReadRequestToken += 1;
  state.currentProjectId = projectId;
  state.currentDocumentId = null;
  state.currentProjectFilePath = null;
  state.projectFilePreview = null;
  state.projectFilePreviewCursor = 0;
  state.projectFilePreviewBackStack = [];
  state.projectFilePreviewSheet = null;
  state.currentConversationId = null;
  state.currentConversationTitle = '新对话';
  state.attachedDocs = [];
  state.attachedProjectFiles = [];
  // 待发送图片路径属于旧项目的 assets/，换项目后无法解析，必须随项目上下文一起清空
  clearPendingImages();
  state.projectFiles = [];
  state.projectFilesTruncated = false;
  beginChatContextLoad(captureChatContext(projectId, null));
  syncPermissionModeLock();
  renderProjectLists();
  renderDocTree();
  renderProjectFileList();
  renderAttachmentChips();
  renderConvList();
  updateChatHeader();
  try {
    const switchResult = await window.api.project.switch(projectId);
    if (!isCurrentRequest()) return false;
    if (!switchResult?.success) throw new Error(switchResult?.error || '切换项目失败');
    await refreshProjectFiles();
    if (!isCurrentRequest()) return false;
    const projectDocs = state.documents.filter((d) => d.project_id === projectId);
    if (projectDocs.length > 0) {
      state.currentDocumentId = projectDocs[0].id;
      renderDocTree();
      await selectDocument(projectDocs[0].id);
      if (!isCurrentRequest()) return false;
    } else renderDocPreview();
    const conversationsLoaded = await loadConversations(projectId, isCurrentRequest);
    if (!isCurrentRequest()) return false;
    if (!conversationsLoaded) throw new Error('加载项目对话失败');
    if (state.conversations.length > 0) {
      const selected = await selectConversation(state.conversations[0].id);
      if (!isCurrentRequest() || !selected) return false;
    } else {
      const created = await newConversation();
      if (!isCurrentRequest()) return false;
      if (!created) {
        failChatContextLoad(captureChatContext(projectId, null), '创建项目对话失败，请重试');
        return false;
      }
    }
    return true;
  } catch (e) {
    if (isCurrentRequest()) {
      failChatContextLoad(captureChatContext(projectId, state.currentConversationId));
      reportError(e, '切换项目失败');
      toast('切换项目失败', 'error');
    }
    return false;
  } finally {
    if (isCurrentRequest()) {
      state.projectSelectionPending = false;
      syncContextControls();
      updateConfigWarning();
      updateEmptyState();
    }
  }
}

function useQuickPrompt(prompt) {
  if (!state.currentProjectId) {
    toast('请先选择一个项目', 'error');
    return;
  }
  if (!state.hasLLMConfig) {
    toast('请先配置 API Key', 'error');
    return;
  }
  const input = $('chatInput');
  input.value = prompt;
  sendMessage();
}

async function doNewChat() {
  if (!state.currentProjectId) {
    toast('请先选择项目', 'error');
    return;
  }
  const input = $('chatInput');
  if (input) {
    input.value = '';
    input.style.height = 'auto';
  }
  if (await newConversation()) toast('已创建新对话', 'success');
}

async function doClearChat() {
  const input = $('chatInput');
  if (!state.currentProjectId) {
    toast('请先选择项目', 'error');
    return;
  }
  if (!state.currentConversationId) return;
  const requestContext = captureChatContext();
  input.value = '';
  input.style.height = 'auto';
  showConfirm('清空对话', '确定要清空当前对话的所有消息吗？此操作不可恢复。', async () => {
    try {
      if (!isCurrentChatContext(requestContext) || state.isLoading) return;
      const result = await window.api.chat.clear(
        requestContext.projectId,
        requestContext.conversationId,
      );
      if (!isCurrentChatContext(requestContext)) return;
      if (result.success && (result.data?.conversationId ?? null) !== requestContext.conversationId)
        return;
      if (result.success) {
        state.attachedDocs = [];
        state.attachedProjectFiles = [];
        renderAttachmentChips();
        renderDocTree();
        renderProjectFileList();
        if (state.currentProjectFilePath) renderProjectFilePreview();
        const messages = $('chatMessages');
        messages.innerHTML = '';
        updateEmptyState();
        toast('对话已清空', 'success');
      } else {
        toast('清空失败：' + result.error, 'error');
      }
    } catch (e) {
      if (isCurrentChatContext(requestContext)) toast('清空失败：' + e.message, 'error');
    }
  });
}

function showHelpMessage() {
  const helpContent = `
### 📖 可用命令

| 命令 | 说明 |
|------|------|
| **/gdd [描述]** | 快速生成迷你版 GDD |
| **/gdd mini [描述]** | 生成迷你版 GDD |
| **/gdd standard [描述]** | 生成标准版完整 GDD |
| **/roundtable [议题]** | 专家圆桌：多位只读专家多轮互相讨论推演（也可点输入框工具栏「圆桌」按钮） |
| **/clear** | 清空当前对话历史 |
| **/new** | 开始新对话 |
| **/help** | 显示此帮助信息 |

**模式说明**：
- **Ask 模式**：可以阅读文档和项目文件，不会修改内容
- **Edit 模式**：AI 可以创建和修改文档、JSON、表格和 Word 文件

**快捷键**：
- \`Enter\` 发送消息，\`Shift+Enter\` 换行
- \`Ctrl+E\` 切换 Ask/Edit 模式
- \`Ctrl+K\` 聚焦文档搜索（选中文字时启动 AI 选区编辑）
- \`Ctrl+Shift+E\` AI 选区编辑
- \`Ctrl+B\` 切换侧边栏
- \`Ctrl+Shift+B\` 切换文档面板（右侧预览栏）
- \`Ctrl+N\` 新对话
- \`Esc\` 关闭模态框/取消编辑
`;
  addChatMessage('assistant', helpContent);
}

function handleSendClick() {
  if (state.isLoading) {
    cancelGeneration();
  } else {
    sendMessage();
  }
}

async function cancelGeneration() {
  const generationContext = activeGenerationContext;
  if (!state.isLoading || !generationContext) return;
  try {
    await window.api.chat.cancel(generationContext.projectId, generationContext.conversationId);
  } catch (e) {
    if (isActiveGenerationContext(generationContext)) console.warn('取消生成失败:', e);
  }
}

// ============================================================================
// ask_user 交互问答卡片（主 Agent 向用户提问，对标 Claude Code AskUserQuestion）
// ============================================================================

/** 渲染问题卡片：插入当前流式消息的 message-content 内（thinking 之后、气泡之前，flushRender 不会重建该区域） */
function renderAskUserCard(data) {
  const streaming = $('streamingMessage');
  if (!streaming || streaming.querySelector(`[data-question-id="${data.questionId}"]`)) return;
  const content = streaming.querySelector('.message-content');
  const bubble = streaming.querySelector('.message-bubble');
  if (!content || !bubble) return;

  const options = Array.isArray(data.options) ? data.options : [];
  const card = document.createElement('div');
  card.className = 'ask-user-card';
  card.dataset.askState = 'pending';
  card.dataset.questionId = data.questionId;
  card.dataset.requestId = data.requestId || '';
  card.dataset.projectId = data.projectId ?? '';
  card.dataset.conversationId = data.conversationId ?? '';
  card.innerHTML = `
    <div class="ask-user-card__header">
      <i aria-hidden="true" data-lucide="message-circle-question" class="icon-14"></i>
      <span class="ask-user-card__label">灵感 GDD 想先和你确认</span>
    </div>
    <div class="ask-user-card__question">${escapeHtml(data.question || '')}</div>
    ${
      options.length > 0
        ? `<div class="ask-user-card__options">${options
            .map(
              (opt) =>
                `<button type="button" class="ask-user-card__option" data-option="${escapeHtmlAttr(opt)}">${escapeHtml(opt)}</button>`,
            )
            .join('')}</div>`
        : ''
    }
    <div class="ask-user-card__free">
      <input type="text" class="ask-user-card__input" maxlength="2000"
        placeholder="${options.length > 0 ? '或输入自定义回答…' : '输入你的回答…'}" />
      <button type="button" class="ask-user-card__send">回答</button>
      <button type="button" class="ask-user-card__skip" title="跳过此问题，Agent 将按默认方案继续">跳过</button>
    </div>`;
  bubble.before(card);
  lucide.createIcons({ root: card });

  card.querySelectorAll('.ask-user-card__option').forEach((btn) => {
    btn.addEventListener('click', () => {
      const option = btn.dataset.option || '';
      submitAskUserAnswer(card, { answer: option, selectedOption: option });
    });
  });
  const send = () => {
    const input = card.querySelector('.ask-user-card__input');
    const text = (input?.value || '').trim();
    if (!text) {
      toast('请先选择一个选项，或输入你的回答', 'info');
      return;
    }
    submitAskUserAnswer(card, { answer: text });
  };
  card.querySelector('.ask-user-card__send')?.addEventListener('click', send);
  card.querySelector('.ask-user-card__input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      send();
    }
  });
  card.querySelector('.ask-user-card__skip')?.addEventListener('click', () => {
    submitAskUserAnswer(card, { answer: '', skipped: true });
  });

  const messages = $('chatMessages');
  if (messages) messages.scrollTop = messages.scrollHeight;
}

/** 提交回答：锁定卡片为已回答态并回传主进程；失败（问题已失效）时降级为失效态 */
function submitAskUserAnswer(card, { answer, selectedOption = null, skipped = false }) {
  if (!card || card.dataset.askState !== 'pending') return;
  card.dataset.askState = 'answered';
  const answerText = skipped ? '（已跳过，Agent 将按默认方案继续）' : answer;
  card.innerHTML = `
    <div class="ask-user-card__header">
      <i aria-hidden="true" data-lucide="check-circle-2" class="icon-14"></i>
      <span class="ask-user-card__label">已回答</span>
    </div>
    <div class="ask-user-card__answered">${escapeHtml(answerText)}</div>`;
  lucide.createIcons({ root: card });

  window.api.chat
    .answerAskUser({
      projectId: card.dataset.projectId || null,
      conversationId: card.dataset.conversationId || undefined,
      requestId: card.dataset.requestId || undefined,
      questionId: card.dataset.questionId,
      answer,
      selectedOption,
      skipped,
    })
    .then((result) => {
      if (!result?.success) {
        card.dataset.askState = 'invalid';
        card.innerHTML = `
          <div class="ask-user-card__header">
            <i aria-hidden="true" data-lucide="circle-off" class="icon-14"></i>
            <span class="ask-user-card__label">该问题已失效</span>
          </div>`;
        lucide.createIcons({ root: card });
        if (result?.error) toast(result.error, 'warning');
      }
    })
    .catch(() => {
      card.dataset.askState = 'invalid';
    });
}

/** 生成收口（完成/错误/取消）时失效所有仍未回答的问题卡片，避免幽灵等待 */
function invalidateAskUserCards() {
  document
    .querySelectorAll('#chatMessages .ask-user-card[data-ask-state="pending"]')
    .forEach((card) => {
      card.dataset.askState = 'invalid';
      card.innerHTML = `
        <div class="ask-user-card__header">
          <i aria-hidden="true" data-lucide="circle-off" class="icon-14"></i>
          <span class="ask-user-card__label">本次生成已结束，该问题已失效</span>
        </div>`;
      lucide.createIcons({ root: card });
    });
}

async function sendMessage(presetText) {
  const input = $('chatInput');
  const text = (presetText || input.value).trim();
  const pendingImages = Array.isArray(state.pendingImages) ? state.pendingImages : [];
  const hasImages = pendingImages.length > 0;
  if (state.isLoading) return;
  if ((!text && !hasImages) || state.isLoading) return;
  if (!state.currentProjectId) {
    toast('请先选择一个项目', 'error');
    return;
  }
  if (!state.hasLLMConfig) {
    toast('请先配置 API Key', 'error');
    return;
  }
  if (!isChatContextReady()) {
    toast(
      state.permissionModeError
        ? '当前对话权限确认失败，请重新选择该对话后重试'
        : '正在确认当前对话，请稍后再发送',
      'info',
    );
    return;
  }
  // 图片是单条普通对话附件：斜杠命令不携带图片（输入框已有命令时提示并不清草稿）。
  if (hasImages && text.startsWith('/')) {
    toast('图片请通过普通对话发送，斜杠命令暂不支持图片', 'info');
    return;
  }

  const sendText = text;
  // 快照本次发送的图片路径；成功后清空，失败保留（用路径快照回滚/清空，避免异步竞态）。
  const sendImagePaths = pendingImages.map((img) => img.path).filter(Boolean);
  const localCmd = text.trim().toLowerCase();

  if (localCmd === '/help' || localCmd === '/help ') {
    addChatMessage('user', text);
    input.value = '';
    input.style.height = 'auto';
    showHelpMessage();
    return;
  }
  if (localCmd === '/clear' || localCmd === '/clear ') {
    doClearChat();
    return;
  }
  if (localCmd === '/new' || localCmd === '/new ') {
    doNewChat();
    return;
  }
  // /roundtable：不发送文本，打开专家圆桌配置面板（议题可随命令附带，预填进面板）
  if (localCmd === '/roundtable' || localCmd.startsWith('/roundtable ')) {
    const topicArg = text.slice('/roundtable'.length).trim();
    if (!presetText) {
      input.value = '';
      input.style.height = 'auto';
    }
    if (typeof openRoundtablePanel === 'function') openRoundtablePanel(topicArg);
    return;
  }

  const generationContext = {
    ...captureChatContext(),
    documentId: state.currentDocumentId,
    requestToken: ++generationRequestToken,
    requestId: `renderer-${Date.now()}-${generationRequestToken}`,
  };
  activeGenerationContext = generationContext;

  state.isLoading = true;
  syncContextControls();
  const sendBtn = $('sendBtn');
  const sendBtnIcon = $('sendBtnIcon');
  sendBtn.classList.add('stop-btn');
  sendBtn.disabled = false;
  sendBtnIcon.setAttribute('data-lucide', 'square');
  lucide.createIcons();
  addChatMessage('user', text, [], false, null, null, null, pendingImages);
  if (!presetText) {
    input.value = '';
    input.style.height = 'auto';
  }

  isStreamingDone = false;
  fullResponse = '';
  gddDocumentId = null;
  hasError = false;
  toolSteps = [];
  docEdits = [];
  reactRounds = [];
  teamPanels = [];
  closeTeamMeetingDock();
  reasoningContent = '';
  addTypingIndicator();
  // 会前空窗反馈：圆桌/试玩请求已发出、session_start 未到——状态条先显示 pending 态
  // （等主 Agent 收集材料并调用 run_roundtable，可能数十秒）
  if (/召开专家圆桌|玩家群像试玩推演/.test(sendText)) {
    const pendingPanel = {
      sessionId: `pending_${Date.now()}`,
      kind: sendText.includes('玩家群像试玩推演') ? 'playtest' : 'roundtable',
      topic:
        sendText
          .split('\n')
          .find((l) => l.startsWith('主题：') || l.startsWith('设计要点：'))
          ?.slice(4)
          .slice(0, 40) || '',
      rounds: 0,
      currentRound: 0,
      done: false,
      lastActivityAt: Date.now(),
      activityText: '等待会议开始（主 Agent 正在准备材料）…',
      messages: [],
    };
    teamPanels.push(pendingPanel);
    const bar = $('teamStatusBar');
    if (bar) {
      bar.innerHTML = `<div class="team-status-bar__inner">
        <span class="team-status-bar__spinner"></span>
        <span class="team-status-bar__kind">${pendingPanel.kind === 'playtest' ? '玩家试玩推演' : '专家圆桌'}筹备中</span>
        <span class="team-status-bar__activity">等待会议开始（主 Agent 正在收集材料并调用协作工具）…</span>
        <button type="button" class="team-status-bar__stop" onclick="cancelGeneration()" title="停止生成">
          <i aria-hidden="true" data-lucide="square" class="icon-12"></i>停止
        </button>
      </div>`;
      bar.style.display = '';
      lucide.createIcons();
    }
    // session_start 到达时移除 pending 占位（真实面板接管状态条）
    pendingPanel._isPendingPlaceholder = true;
  }
  scheduleRender();

  // 错误收敛：保留 Agent 已完成的思考/工具步骤/部分回复，仅停止 spinner 并追加错误提示
  // 避免破坏式清理（streaming.remove()）丢失可观测性
  const finalizeWithError = (errMsg, retryText) => {
    if (!isActiveGenerationContext(generationContext)) return;
    // 状态收敛：标记 hasError 防止后续异步事件重复触发
    hasError = true;
    isStreamingDone = true;
    // 清理文档面板的 AI 状态（与 onStreamError 一致）：catch 路径直接进入这里，
    // 若 tool_start 已发出 document:ai-updating 但工具未执行完，徽标会永久卡在"AI 更新中"
    state.aiPreviewDocId = null;
    state.aiPreviewContent = '';
    state.aiPreviewTitle = null;
    state.aiUpdatingDocId = null;
    state.aiUpdatingTitle = null;
    state.aiUpdatingMeta = null;
    invalidateAskUserCards();
    renderDocPreview();
    renderDocTree();
    toolSteps = toolSteps.map((s) => ({ ...s, done: true }));
    const streaming = $('streamingMessage');
    if (!streaming) {
      // 流式消息尚未创建（极早期失败），回退到传统错误气泡
      addChatMessage('assistant', errMsg, null, true, retryText);
      return;
    }
    // 错误信息以 blockquote 追加到 fullResponse 末尾，保留已有内容
    const errorBlock = `\n\n> ⚠️ **错误**：${errMsg}`;
    fullResponse = fullResponse ? `${fullResponse}${errorBlock}` : `> ⚠️ **错误**：${errMsg}`;
    // 必须同步渲染：removeAttribute('id') 后 flushRender 会因 $('streamingMessage') 返回 null 而 return
    // 因此在 removeAttribute 之前调用 flushRender() 同步写入 bubble.innerHTML + toolSteps done 状态
    flushRender();
    // 应用错误样式（红色左边框）
    const bubble = streaming.querySelector('.message-bubble');
    if (bubble) bubble.style.borderLeft = '3px solid var(--color-error)';
    // 脱离流式状态（removeAttribute id，避免后续 onToken 误写入）
    streaming.removeAttribute('id');
    // 补充 message-meta + 重试/复制按钮（addTypingIndicator 未创建 meta）
    const contentEl = streaming.querySelector('.message-content');
    let meta = streaming.querySelector('.message-meta');
    if (!meta && contentEl) {
      meta = document.createElement('div');
      meta.className = 'message-meta';
      meta.innerHTML = '<span class="message-time">刚刚</span>';
      contentEl.appendChild(meta);
    }
    if (meta && !meta.querySelector('.retry-btn')) {
      const actions = document.createElement('div');
      actions.className = 'message-actions';
      actions.innerHTML = `<button class="message-action-btn retry-btn"><i aria-hidden="true" data-lucide="refresh-cw" class="icon-12"></i><span>重试</span></button><button class="message-action-btn copy-btn"><i aria-hidden="true" data-lucide="copy" class="icon-12"></i><span>复制</span></button>`;
      meta.appendChild(actions);
      const retryBtn = actions.querySelector('.retry-btn');
      if (retryBtn && retryText) {
        retryBtn.addEventListener('click', () => {
          const prevUserMsg = streaming.previousElementSibling;
          if (
            prevUserMsg &&
            prevUserMsg.classList.contains('chat-message') &&
            prevUserMsg.classList.contains('user')
          ) {
            prevUserMsg.remove();
          }
          streaming.remove();
          sendMessage(retryText);
        });
      }
      const copyBtn = actions.querySelector('.copy-btn');
      if (copyBtn) {
        copyBtn.setAttribute('data-raw', fullResponse);
        copyBtn.addEventListener('click', () => copyMessage(copyBtn));
      }
    }
    lucide.createIcons();
  };

  let frontendDsmlHit = false;
  let dsmlPendingPrefix = '';
  let thoughtDsmlHit = false;
  let thoughtDsmlPendingPrefix = '';
  let reasoningDsmlHit = false;
  let reasoningDsmlPendingPrefix = '';
  const offToken = window.api.chat.onStreamToken((data) => {
    if (!generationEventMatchesContext(data, generationContext)) return;
    if (data.content && !hasError && !frontendDsmlHit) {
      const testContent = fullResponse + dsmlPendingPrefix + data.content;
      dsmlPendingPrefix = '';
      // 检查完整 DSML 标记
      const dsmlMatch = RENDERER_DSML_PATTERN.exec(testContent);
      if (dsmlMatch) {
        frontendDsmlHit = true;
        fullResponse = testContent.substring(0, dsmlMatch.index);
        console.warn('[DSML] 前端检测到DSML标记，已截断');
        scheduleRender();
        return;
      }
      // 检查尾部是否匹配 DSML 前缀（跨 token 保护）
      const prefixMatch = RENDERER_DSML_PREFIX.exec(testContent);
      if (prefixMatch) {
        fullResponse = testContent.substring(0, prefixMatch.index);
        dsmlPendingPrefix = testContent.substring(prefixMatch.index);
        scheduleRender();
        return;
      }
      fullResponse = testContent;
      scheduleRender();
    }
  });
  const offThinkingToken = window.api.chat.onThinkingToken((data) => {
    if (!generationEventMatchesContext(data, generationContext)) return;
    if (hasError) return;
    if (reactRounds.length === 0) return;
    if (thoughtDsmlHit) return; // DSML 已检出，后续 token 丢弃
    const currentRound = reactRounds[reactRounds.length - 1];
    // content 开始到达说明本轮 reasoning 已结束（推理模型 reasoning_content 先于 content）
    if (currentRound.reasoning && !currentRound.reasoningDone) currentRound.reasoningDone = true;
    const testContent = currentRound.thought + thoughtDsmlPendingPrefix + data.token;
    thoughtDsmlPendingPrefix = '';
    // 检查完整 DSML 标记
    const dsmlMatch = RENDERER_DSML_PATTERN.exec(testContent);
    if (dsmlMatch) {
      thoughtDsmlHit = true;
      currentRound.thought = testContent.substring(0, dsmlMatch.index);
      console.warn('[DSML] thought 检测到DSML标记，已截断');
      scheduleRender();
      return;
    }
    // 检查尾部 DSML 前缀（跨 token 保护）
    const prefixMatch = RENDERER_DSML_PREFIX.exec(testContent);
    if (prefixMatch) {
      currentRound.thought = testContent.substring(0, prefixMatch.index);
      thoughtDsmlPendingPrefix = testContent.substring(prefixMatch.index);
      scheduleRender();
      return;
    }
    currentRound.thought = testContent;
    scheduleRender();
  });
  // 推理模型原生思考链（reasoning_content 字段）：按 ReAct 轮次分块挂到当前 round，
  // 深度推理跟随各轮 thought/tool-steps 穿插显示；无 round（无工具单轮直答路径）时退回全局 reasoningContent。
  // 同步应用 DSML 防御层（与 stream-token/thinking-token 一致，纵深防御）
  const offReasoningToken = window.api.chat.onReasoningToken((data) => {
    if (!generationEventMatchesContext(data, generationContext)) return;
    if (hasError) return;
    if (!data.token) return;
    if (reasoningDsmlHit) return; // DSML 已检出，后续 token 丢弃
    const target = reactRounds.length > 0 ? reactRounds[reactRounds.length - 1] : null;
    const base = target ? target.reasoning : reasoningContent;
    const testContent = base + reasoningDsmlPendingPrefix + data.token;
    reasoningDsmlPendingPrefix = '';
    // 检查完整 DSML 标记
    const dsmlMatch = RENDERER_DSML_PATTERN.exec(testContent);
    if (dsmlMatch) {
      reasoningDsmlHit = true;
      if (target) target.reasoning = testContent.substring(0, dsmlMatch.index);
      else reasoningContent = testContent.substring(0, dsmlMatch.index);
      console.warn('[DSML] reasoning 检测到DSML标记，已截断');
      scheduleRender();
      return;
    }
    // 检查尾部 DSML 前缀（跨 token 保护）
    const prefixMatch = RENDERER_DSML_PREFIX.exec(testContent);
    if (prefixMatch) {
      if (target) target.reasoning = testContent.substring(0, prefixMatch.index);
      else reasoningContent = testContent.substring(0, prefixMatch.index);
      reasoningDsmlPendingPrefix = testContent.substring(prefixMatch.index);
      scheduleRender();
      return;
    }
    if (target) target.reasoning = testContent;
    else reasoningContent = testContent;
    scheduleRender();
  });
  const offThinking = window.api.chat.onThinkingUpdate((data) => {
    if (!generationEventMatchesContext(data, generationContext)) return;
    if (hasError) return;

    // ReAct Round 边界事件
    if (data.phase === 'thinking_start') {
      reactRounds.push({
        reasoning: '',
        reasoningDone: false,
        thought: '',
        thoughtDone: false,
        toolIds: [],
      });
      scheduleRender();
      return;
    }
    if (data.phase === 'thinking_end') {
      if (reactRounds.length > 0) {
        reactRounds[reactRounds.length - 1].thoughtDone = true;
      }
      scheduleRender();
      return;
    }
    if (data.phase === 'responding') {
      // 边界处理：当前 round 有 thought 但无 tools → 模型直接回答了，把 thought 提升为最终回答
      if (reactRounds.length > 0) {
        const currentRound = reactRounds[reactRounds.length - 1];
        if (currentRound.thought && currentRound.toolIds.length === 0) {
          fullResponse = currentRound.thought;
          // thought 提升为最终回答：本轮有按轮 reasoning 时保留 round（仅清空 thought），
          // 让 reasoning 卡片继续显示在最终回答上方；无 reasoning 则维持旧行为 pop，
          // 避免非推理模型留下空轮次（空白容器）
          if (currentRound.reasoning) currentRound.thought = '';
          else reactRounds.pop();
          // thought 已提升为最终回答，agent 不再推 stream-token（见 agent.ts:337-341）
          // 立即标记流式完成，避免 message-bubble 末尾出现短暂 cursor（m2 修复）
          isStreamingDone = true;
        }
      }
      scheduleRender();
      return;
    }
    if (data.phase === 'token_warning') {
      // 单次请求容量占用（含输出预留），与累计消耗分开。
      const ratio = data.data?.ratio;
      const pct = ratio ? Math.round(ratio * 100) : 80;
      toast(
        `当前请求预计占用模型容量 ${pct}%（含输出预留），历史会按需整理并保留原文`,
        'warning',
        5000,
      );
      return;
    }

    if (data.phase === 'context_update') {
      state.contextUsage = data.data;
      const input = $('chatInput');
      if (input && data.data) {
        const { inputTokens, outputTokens, safetyTokens, contextWindow } = data.data;
        input.title = `本次上下文估算：输入 ${inputTokens} + 输出预留 ${outputTokens} + 安全余量 ${safetyTokens} / ${contextWindow}`;
      }
      if (data.data?.noteError)
        toast('本次工作笔记未能生成，原始历史仍可搜索，任务继续执行', 'warning', 5000);
      return;
    }
    const stepId = data.toolId || data.tool;
    if (data.phase === 'tool_start' && data.tool) {
      const existingIdx = toolSteps.findIndex((s) => s.id === stepId);
      if (existingIdx < 0) {
        toolSteps.push({
          id: stepId,
          tool: data.tool,
          args: data.data?.arguments,
          done: false,
          startTime: performance.now(),
        });
      } else {
        toolSteps[existingIdx].args = data.data?.arguments;
      }
      // 关联到当前 ReAct Round（tool_start 会因 onToolCallStart/onToolCallReady 各发一次，按 stepId 去重）
      if (reactRounds.length > 0 && !reactRounds[reactRounds.length - 1].toolIds.includes(stepId)) {
        reactRounds[reactRounds.length - 1].toolIds.push(stepId);
      }
    } else if (data.phase === 'tool_call' && data.tool) {
      const existingIdx = toolSteps.findIndex((s) => s.id === stepId);
      if (existingIdx >= 0) {
        toolSteps[existingIdx].done = true;
        toolSteps[existingIdx].failed = data.data?.success === false;
        toolSteps[existingIdx].error = data.data?.error || data.result || '';
        toolSteps[existingIdx].args = data.data?.arguments;
        toolSteps[existingIdx].durationMs =
          performance.now() - (toolSteps[existingIdx].startTime || performance.now());
        // use_skill 完成后存入 skillName 供前端展示（优先于 args.id）
        if (data.tool === 'use_skill' && data.data?.activatedSkillName) {
          toolSteps[existingIdx].skillName = data.data.activatedSkillName;
        }
      } else {
        toolSteps.push({
          id: stepId,
          tool: data.tool,
          args: data.data?.arguments,
          done: true,
          failed: data.data?.success === false,
          error: data.data?.error || data.result || '',
          durationMs: 0,
        });
      }
      // use_skill 工具调用完成后，刷新对话挂接技能 badge
      if (
        data.tool === 'use_skill' &&
        data.data?.success !== false &&
        data.data?.activatedSkillId
      ) {
        if (generationContext.conversationId) {
          if (typeof refreshSkillBadgeForConversation === 'function') {
            refreshSkillBadgeForConversation(generationContext.conversationId);
          }
        }
      }
      if (
        (data.tool === 'update_document' || data.tool === 'edit_document') &&
        data.data?.documentId &&
        data.data.success !== false
      ) {
        const args = data.data.arguments || {};
        const editSummary =
          args.edit_summary ||
          (data.tool === 'edit_document'
            ? '文本替换'
            : data.data.isOnlyRename
              ? '重命名'
              : '内容更新');
        let oldTextPreview = '';
        let newTextPreview = '';
        let newTextTruncated = false;
        if (data.tool === 'edit_document') {
          const oldT = args.old_text || '';
          const newT = args.new_text || '';
          const maxPreview = 120;
          oldTextPreview = oldT.length > maxPreview ? oldT.substring(0, maxPreview) + '…' : oldT;
          // 新文本不截断源码，交给 renderMarkdown 完整解析，避免截断破坏 markdown 语法
          newTextPreview = newT;
          newTextTruncated = newT.length > maxPreview;
        }
        docEdits.push({
          docId: data.data.documentId,
          title: data.data.documentTitle || args.title || '文档',
          versionId: data.data.versionId,
          oldWordCount: data.data.oldWordCount,
          newWordCount: data.data.newWordCount,
          wordDelta: data.data.wordDelta,
          isOnlyRename: data.data.isOnlyRename,
          tool: data.tool,
          editSummary,
          oldTextPreview,
          newTextPreview,
          newTextTruncated,
        });
      }
      // save_memory 成功后给出 toast 反馈（候选状态，需用户在记忆面板审核）
      if (data.tool === 'save_memory' && data.data?.success !== false) {
        toast('💾 已保存到记忆池（待审核）', 'success');
      }
    }
    scheduleRender();
  });

  // 多智能体协作事件（chat:team-update）：右侧实时会议的数据源。
  // expert_spawn 建占位卡，expert_stream 只读展示草稿，message 用正式发言收口。
  const offTeamUpdate = window.api.chat.onTeamUpdate((data) => {
    if (!generationEventMatchesContext(data, generationContext)) return;
    if (hasError || !data || !data.sessionId) return;
    let panel = teamPanels.find((p) => p.sessionId === data.sessionId);
    if (data.event === 'session_start') {
      // 真实面板到达：清掉会前 pending 占位（状态条切真实数据）
      const pendingIdx = teamPanels.findIndex((p) => p._isPendingPlaceholder);
      if (pendingIdx >= 0) teamPanels.splice(pendingIdx, 1);
      if (!panel) {
        panel = {
          sessionId: data.sessionId,
          kind: data.kind,
          topic: data.topic || '',
          rounds: data.rounds || 1,
          responseMode: data.responseMode || 'rounds',
          currentRound: 0,
          done: false,
          acceptingInput: true,
          messages: [],
          auditLog: [],
          experts: Array.isArray(data.experts) ? data.experts : [],
          participantStates: Object.fromEntries(
            (Array.isArray(data.experts) ? data.experts : []).map((expert) => [
              expert.id,
              { ...expert, status: 'waiting', detail: '等待开始' },
            ]),
          ),
        };
        teamPanels.push(panel);
      }
      openTeamMeetingDock();
      // 圆桌/试玩进行中：输入框进入「主持人插话」模式（Enter 或可见按钮发送）
      if (data.kind === 'roundtable' || data.kind === 'playtest') {
        const input = $('chatInput');
        if (input && !input.dataset.originalPlaceholder) {
          input.dataset.originalPlaceholder = input.placeholder;
          input.classList.add('interject-mode');
          const wrapper = $('chatInputWrapper');
          if (wrapper && !wrapper.querySelector('.interject-badge')) {
            wrapper.classList.add('interject-active');
            wrapper
              .querySelector('.chat-input-toolbar')
              .insertAdjacentHTML(
                'beforeend',
                '<span class="interject-badge" aria-live="polite">插话模式</span>',
              );
          }
          const iBtn = $('interjectSendBtn');
          if (iBtn) {
            iBtn.style.display = '';
            iBtn.disabled = false;
          }
          const composer = $('meetingComposeBar');
          if (composer) composer.hidden = false;
          setMeetingInputMode('interject');
        }
      }
      scheduleRender();
      return;
    }
    if (!panel) return;
    if (data.event === 'expert_stream') {
      panel.lastActivityAt = Date.now();
      panel.activityText = `${data.agent?.name || '专家'}正在发言`;
      updateTeamParticipant(panel, data.agent, 'speaking', '正在发言');
      const holder = panel.messages.find((x) => x.pending && x.agentId === data.agent?.id);
      if (holder && data.delta) {
        holder.draftContent = (holder.draftContent || '') + data.delta;
        holder.toolStatus = '';
        scheduleRender();
      }
      return;
    }
    if (
      data.event === 'round_snapshot' ||
      data.event === 'expert_brief' ||
      data.event === 'expert_done' ||
      data.event === 'host_action'
    ) {
      panel.lastActivityAt = Date.now();
      panel.auditLog ||= [];
      panel.auditLog.push({
        event: data.event,
        round: data.currentRound || panel.currentRound,
        agentName: data.agent?.name || '',
        elapsedMs: data.elapsedMs,
        ...data.audit,
      });
      if (data.event === 'round_snapshot') {
        panel.activityText = `第 ${data.currentRound || panel.currentRound} 轮上下文已冻结`;
      } else if (data.event === 'expert_brief') {
        panel.activityText = `${data.agent?.name || '专家'}已收到统一会议快照`;
      } else if (data.event === 'host_action') {
        const actionLabels = {
          schedule: `安排${data.agent?.name || '相关专家'}回应`,
          start: `${data.agent?.name || '专家'}开始回应`,
          skip_duplicate: '观点重复，停止传播',
          stop_depth: '已达到讨论深度',
          stop_budget: '已达到会议预算',
        };
        panel.hostActionText = actionLabels[data.audit?.action] || '正在调度回应';
        panel.activityText = `主持调度 · ${panel.hostActionText}`;
        if (data.audit?.action === 'schedule') {
          for (const responderId of data.audit?.responderIds || []) {
            const expert = panel.experts?.find((candidate) => candidate.id === responderId);
            updateTeamParticipant(panel, expert, 'queued', '已排入回应');
          }
        } else if (data.audit?.action === 'start') {
          updateTeamParticipant(panel, data.agent, 'thinking', '正在组织回应');
        }
      }
      scheduleRender();
      return;
    }
    if (data.event === 'round_start' || data.event === 'round_end') {
      if (data.currentRound) panel.currentRound = data.currentRound;
      panel.lastActivityAt = Date.now();
      panel.activityText =
        data.event === 'round_start'
          ? `第 ${data.currentRound || panel.currentRound} 轮开始`
          : `第 ${data.currentRound || panel.currentRound} 轮结束`;
      if (data.event === 'round_end' && data.currentRound > panel.rounds) {
        panel.activityText = `第 ${data.currentRound} 轮（加时/引导）结束`;
      }
      scheduleRender();
      return;
    }
    if (data.event === 'expert_spawn') {
      panel.lastActivityAt = Date.now();
      panel.activityText = `${data.agent?.name || '专家'}思考中`;
      updateTeamParticipant(panel, data.agent, 'thinking', '正在思考');
      panel.messages.push({
        id: `spawn-${data.sessionId}-${data.agent?.id || 'x'}-${panel.messages.length}`,
        agentId: data.agent?.id || '',
        agentName: data.agent?.name || '专家',
        icon: data.agent?.icon,
        round: data.currentRound || panel.currentRound,
        content: '',
        pending: true,
        toolStatus: '',
      });
      scheduleRender();
      return;
    }
    // 阶段⑤：专家工具调用活动——更新占位卡的活动状态（如"正在读取文档…"），
    // 不改 pending（发言完成仍以 message 事件为准）；找不到占位卡时静默忽略
    if (data.event === 'expert_tool') {
      panel.lastActivityAt = Date.now();
      panel.auditLog ||= [];
      if (data.audit) {
        panel.auditLog.push({
          event: 'expert_tool',
          round: data.currentRound || panel.currentRound,
          agentName: data.agent?.name || '',
          elapsedMs: data.elapsedMs,
          ...data.audit,
        });
      }
      if (data.agent?.name) {
        panel.activityText = `${data.agent.name}·${toolActivityLabel(data.message?.content)}`;
      }
      updateTeamParticipant(
        panel,
        data.agent,
        'researching',
        data.message?.content ? `${toolActivityLabel(data.message.content)}中` : '正在取证',
      );
      const holder = panel.messages.find((x) => x.pending && x.agentId === data.agent?.id);
      if (holder && data.message?.content) {
        holder.toolStatus = data.message.content;
        scheduleRender();
      }
      return;
    }
    if (data.event === 'message') {
      const m = data.message;
      if (!m) return;
      panel.lastActivityAt = Date.now();
      if (m.role === 'expert') panel.activityText = `${m.agentName}发言完成`;
      else if (m.role === 'moderator') {
        panel.activityText = m.content?.startsWith('【引导新议题】')
          ? '主持人引导已注入'
          : '主持人插话已送达';
      }
      const placeholder = panel.messages.find((x) => x.pending && x.agentId === m.agentId);
      if (placeholder) {
        Object.assign(placeholder, m, { pending: false, draftContent: '', toolStatus: '' });
      } else {
        panel.messages.push({ ...m, pending: false });
      }
      if (m.role === 'expert') {
        updateTeamParticipant(panel, m, 'complete', '已完成本次发言');
      }
      scheduleRender();
      return;
    }
    if (data.event === 'session_end') {
      panel.done = true;
      panel.acceptingInput = false;
      panel.cancelled = data.status === 'cancelled';
      panel.minutesPending = false;
      panel.messages.forEach((x) => {
        x.pending = false;
      });
      Object.values(panel.participantStates || {}).forEach((participant) => {
        participant.status = 'complete';
        participant.detail = panel.cancelled ? '会议已停止' : '会议已结束';
      });
      restoreRoundtableInput();
      scheduleRender();
      return;
    }
    if (data.event === 'minutes_start') {
      panel.acceptingInput = false;
      panel.minutesPending = true;
      panel.lastActivityAt = Date.now();
      panel.activityText = '正在提炼会议纪要';
      restoreRoundtableInput();
      scheduleRender();
      return;
    }
    if (data.event === 'minutes') {
      panel.minutesPending = false;
      panel.minutes = data.minutes || null;
      panel.lastActivityAt = Date.now();
      panel.activityText = '会议纪要已生成';
      scheduleRender();
    }
  });

  const generationDocumentRefreshes = new Map();
  const refreshGenerationDocument = (docId) => {
    if (!generationDocumentRefreshes.has(docId)) {
      generationDocumentRefreshes.set(docId, refreshDoc(docId, generationContext));
    }
    return generationDocumentRefreshes.get(docId);
  };
  let generationProjectRefresh = null;
  const refreshGenerationProject = () => {
    if (!generationProjectRefresh) {
      generationProjectRefresh = loadProjects(() => isActiveGenerationContext(generationContext));
    }
    return generationProjectRefresh;
  };

  // ask_user 交互问答：主 Agent 提问事件 → 在流式消息里渲染问题卡片，
  // 用户点选/输入后经 chat:answer-ask-user 回传，工具结果回喂 Agent 继续执行
  const offAskUser = window.api.chat.onAskUser((data) => {
    if (!generationEventMatchesContext(data, generationContext)) return;
    if (hasError || !data || !data.questionId) return;
    renderAskUserCard(data);
  });

  const offDone = window.api.chat.onStreamDone(async (data) => {
    if (!generationEventMatchesContext(data, generationContext)) return;
    state.aiPreviewDocId = null;
    state.aiPreviewContent = '';
    state.aiPreviewTitle = null;
    state.aiUpdatingDocId = null;
    state.aiUpdatingTitle = null;
    state.aiUpdatingMeta = null;
    if (data.type === 'gdd_generated') {
      gddDocumentId = data.documentId;
    }
    if (data.type === 'doc_created' && data.createdDocIds) {
      for (const docId of data.createdDocIds) {
        await refreshGenerationDocument(docId);
        if (!isActiveGenerationContext(generationContext)) return;
        const doc = state.documents.find((d) => d.id === docId);
        if (doc && !gddDocumentId) toast(`✅ 已创建文档：${doc.title}`, 'success');
      }
      if (!state.currentDocumentId && data.createdDocIds.length > 0) {
        state.currentDocumentId = data.createdDocIds[0];
      }
      renderAttachmentChips();
      renderDocTree();
    } else if (data.type === 'doc_updated' && data.updatedDocIds) {
      for (const docId of data.updatedDocIds) {
        await refreshGenerationDocument(docId);
        if (!isActiveGenerationContext(generationContext)) return;
        const doc = state.documents.find((d) => d.id === docId);
        if (doc) toast(`✅ 已更新文档：${doc.title}`, 'success');
      }
      renderDocTree();
      renderDocPreview();
    }
    if (data.projectUpdated) {
      await refreshGenerationProject();
      if (!isActiveGenerationContext(generationContext)) return;
    }
    if (data.content && !hasError) {
      let finalContent = data.content;
      if (data.truncated && !finalContent.includes('输出已达到长度上限')) {
        finalContent += '\n\n⚠️ *输出已达到长度上限被截断，你可以发送「继续」让AI接着说完。*';
      }
      if (finalContent !== fullResponse) {
        fullResponse = finalContent;
      }
    }
    isStreamingDone = true;
    toolSteps = toolSteps.map((s) => ({ ...s, done: true }));
    invalidateAskUserCards();
    scheduleRender();
  });

  const offError = window.api.chat.onStreamError((data) => {
    if (!generationEventMatchesContext(data, generationContext)) return;
    if (hasError) return;
    hasError = true;
    isStreamingDone = true;
    state.aiPreviewDocId = null;
    state.aiPreviewContent = '';
    state.aiPreviewTitle = null;
    state.aiUpdatingDocId = null;
    state.aiUpdatingTitle = null;
    state.aiUpdatingMeta = null;
    const errMsg = humanizeError(data.error, data.code);
    finalizeWithError(errMsg, sendText);
  });

  try {
    const result = await window.api.chat.stream(
      sendText,
      generationContext.projectId,
      generationContext.conversationId,
      generationContext.documentId,
      generationContext.requestId,
      sendImagePaths.length ? sendImagePaths : undefined,
    );
    offToken();
    offThinkingToken();
    offReasoningToken();
    offThinking();
    offTeamUpdate();
    offAskUser();
    offDone();
    offError();
    // 业务成功（含用户消息已持久化的中止收口）才清空待发送图片；校验失败/请求失败保留草稿。
    if (result?.success && typeof removePendingImagesByPaths === 'function') {
      removePendingImagesByPaths(sendImagePaths);
    }
    if (!generationEventMatchesContext(result?.data, generationContext)) return;
    if (hasError) return;
    if (result?.success && result.data?.type === 'gdd_generated') {
      gddDocumentId = result.data.documentId;
    }

    if (result.success) {
      for (const docId of [
        ...(result.data?.createdDocIds || []),
        ...(result.data?.updatedDocIds || []),
      ]) {
        await refreshGenerationDocument(docId);
        if (!isActiveGenerationContext(generationContext)) return;
      }
      if (result.data?.projectUpdated) {
        await refreshGenerationProject();
        if (!isActiveGenerationContext(generationContext)) return;
      }
      await loadConversations(generationContext.projectId, () =>
        isActiveGenerationContext(generationContext),
      );
      if (!isActiveGenerationContext(generationContext)) return;
      if (generationContext.conversationId) {
        const conv = state.conversations.find((c) => c.id === generationContext.conversationId);
        if (conv) state.currentConversationTitle = conv.title || '新对话';
        updateChatHeader();
      }
      await loadPermissionModeForContext(
        generationContext.projectId,
        generationContext.conversationId,
      );
      if (!isActiveGenerationContext(generationContext)) return;
      if (gddDocumentId) {
        state.streamingDocId = null;
        state.streamingDocContent = '';
        state.currentDocumentId = gddDocumentId;
        setPermissionMode('edit', true);
        try {
          const docResult = await window.api.document.get(gddDocumentId);
          if (!isActiveGenerationContext(generationContext)) return;
          if (docResult.success && docResult.data) {
            const existingIdx = state.documents.findIndex((d) => d.id === gddDocumentId);
            if (existingIdx >= 0) state.documents[existingIdx] = docResult.data;
            else state.documents.unshift(docResult.data);
          }
        } catch (e) {
          if (!isActiveGenerationContext(generationContext)) return;
          reportError(e, '加载新文档失败');
          await loadAllDocuments(state.projects, () =>
            isActiveGenerationContext(generationContext),
          );
          if (!isActiveGenerationContext(generationContext)) return;
        }
        renderAttachmentChips();
        renderDocTree();
        renderDocPreview();
        toast('GDD 文档已生成！', 'success');
      }
      const reply = result.data?.content || fullResponse;
      if (reply) {
        const streaming = $('streamingMessage');
        if (streaming) {
          // 先同步收敛工具步骤状态再移除 id：id 一旦移除，rAF 中的 flushRender 会因
          // $('streamingMessage') 为 null 直接 return，工具步骤将永远停留在
          // "正在修改文档"的 pending 态（与 finalizeWithError 中的处理同理）
          isStreamingDone = true;
          toolSteps = toolSteps.map((s) => ({ ...s, done: true }));
          invalidateAskUserCards();
          flushRender();
          streaming.removeAttribute('id');
          const bubble = streaming.querySelector('.message-bubble');
          if (bubble) {
            bubble.innerHTML = renderMarkdown(reply);
            const cursor = bubble.querySelector('.streaming-cursor');
            if (cursor) cursor.remove();
          }
          streaming.setAttribute('data-raw', reply);
          const refs = gddDocumentId ? ['GDD 文档'] : [];
          if (refs.length > 0) {
            const existingRefs = streaming.querySelector('.message-source-refs');
            if (existingRefs) existingRefs.remove();
            bubble.insertAdjacentHTML(
              'afterend',
              `<div class="message-source-refs">${refs.map((ref) => `<span class="source-ref"><i aria-hidden="true" data-lucide="file-text" class="icon-12"></i>${escapeHtml(ref)}</span>`).join('')}</div>`,
            );
          }
          if (docEdits.length > 0) {
            renderDocEditCards(streaming, docEdits);
          }
          const wasTruncated =
            result.data?.truncated ||
            (reply && (reply.includes('输出已达到长度上限') || reply.includes('_（已停止）_')));
          if (wasTruncated && !streaming.querySelector('.continue-btn')) {
            const contentDiv = streaming.querySelector('.message-content');
            if (contentDiv) {
              const btn = document.createElement('button');
              btn.className = 'continue-btn';
              btn.innerHTML =
                '<i aria-hidden="true" data-lucide="refresh-cw" class="icon-12"></i><span>继续生成</span>';
              btn.addEventListener('click', () => {
                btn.remove();
                sendMessage('请继续');
              });
              contentDiv.appendChild(btn);
            }
          }
          if (!streaming.querySelector('.message-meta')) {
            const contentDiv = streaming.querySelector('.message-content');
            if (contentDiv) {
              contentDiv.insertAdjacentHTML(
                'beforeend',
                `<div class="message-meta">
                <span class="message-time">灵感 GDD · 刚刚</span>
                <div class="message-actions">
                  <button class="message-action-btn copy-btn">
                    <i aria-hidden="true" data-lucide="copy" class="icon-12"></i>
                    <span>复制</span>
                  </button>
                </div>
              </div>`,
              );
              const copyBtn = contentDiv.querySelector('.copy-btn');
              if (copyBtn) {
                copyBtn.setAttribute('data-raw', reply);
                copyBtn.addEventListener('click', () => copyMessage(copyBtn));
              }
            }
          }
          finishStreamingMessage();
          lucide.createIcons();
        } else {
          const refs = gddDocumentId ? ['GDD 文档'] : [];
          addChatMessage('assistant', reply, refs);
        }
      }
    } else {
      if (!hasError) {
        const errMsg = humanizeError(result.error);
        finalizeWithError(errMsg, sendText);
      }
    }
  } catch (e) {
    if (!hasError && isActiveGenerationContext(generationContext)) {
      const errMsg = humanizeError(e.message);
      finalizeWithError(errMsg, sendText);
    }
  } finally {
    if (activeGenerationContext?.requestToken === generationContext.requestToken) {
      activeGenerationContext = null;
      state.isLoading = false;
      sendBtn.classList.remove('stop-btn');
      sendBtnIcon.setAttribute('data-lucide', 'send');
      syncContextControls();
      lucide.createIcons();
      input.focus();
    }
  }
}

function handleChatKeydown(e) {
  if (handleCommandKeydown(e)) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    // 圆桌进行中：Enter 按显式选中的主持发言模式发送。
    if (state.isLoading && hasInteractiveTeamPanel()) {
      const text = $('chatInput').value.trim();
      if (text) {
        if (meetingInputMode === 'guide') sendGuidance(text);
        else sendInterjection(text);
      }
      return;
    }
    sendMessage();
  }
}

// 圆桌进行中判定：任一面板未收口（session_end 前 done=false）
function hasActiveTeamPanel() {
  return teamPanels.some((p) => !p.done);
}

function hasInteractiveTeamPanel() {
  return teamPanels.some((panel) => !panel.done && panel.acceptingInput !== false);
}

// 状态条/主持发送按钮的可见入口，与 Enter 等效。
function handleInterjectSendClick() {
  const input = $('chatInput');
  if (!input) return;
  const text = input.value.trim();
  if (!text) {
    toast(meetingInputMode === 'guide' ? '请先输入新议题' : '请先输入插话内容', 'info');
    return;
  }
  if (meetingInputMode === 'guide') sendGuidance(text);
  else sendInterjection(text);
}

// 主持人引导：注入新的讨论方向/议题（编排器追加一轮围绕该议题的讨论）
async function sendGuidance(text) {
  const generationContext = activeGenerationContext;
  if (!isActiveGenerationContext(generationContext)) return;
  const input = $('chatInput');
  try {
    const result = await window.api.chat.guide(generationContext.conversationId, text);
    if (!generationEventMatchesContext(result?.data, generationContext)) return;
    if (result?.success) {
      if (input) {
        input.value = '';
        input.style.height = 'auto';
      }
      addChatMessage('user', `〔引导新议题〕${text}`);
    } else {
      toast(result?.error || '引导失败，请重试', 'error');
    }
  } catch (e) {
    if (!isActiveGenerationContext(generationContext)) return;
    toast('引导失败：' + (e?.message || '请重试'), 'error');
  }
}

// 圆桌全部收口后恢复输入框常态（占位符 + 插话模式样式）
function restoreRoundtableInput() {
  if (hasInteractiveTeamPanel()) return;
  const input = $('chatInput');
  if (input && input.dataset.originalPlaceholder) {
    input.placeholder = input.dataset.originalPlaceholder;
    delete input.dataset.originalPlaceholder;
    input.classList.remove('interject-mode');
  }
  const wrapper = $('chatInputWrapper');
  if (wrapper) {
    wrapper.classList.remove('interject-active');
    const badge = wrapper.querySelector('.interject-badge');
    if (badge) badge.remove();
  }
  const iBtn = $('interjectSendBtn');
  if (iBtn) {
    iBtn.style.display = 'none';
    iBtn.disabled = true;
  }
  const composer = $('meetingComposeBar');
  if (composer) composer.hidden = true;
  meetingInputMode = 'interject';
}

// 主持人插话：写入进行中圆桌的讨论板（chat:interject），下一轮专家自动回应；
// 插话落在计划最后一轮时主进程编排器自动加时一轮。
// 插话只入讨论板（随 agent_meta 持久化回放），不写入对话消息流。
async function sendInterjection(text) {
  const generationContext = activeGenerationContext;
  if (!isActiveGenerationContext(generationContext)) return;
  const input = $('chatInput');
  try {
    const result = await window.api.chat.interject(generationContext.conversationId, text);
    if (!generationEventMatchesContext(result?.data, generationContext)) return;
    if (result?.success) {
      if (input) {
        input.value = '';
        input.style.height = 'auto';
      }
      addChatMessage('user', `〔插话〕${text}`);
    } else {
      toast(result?.error || '插话失败，请重试', 'error');
    }
  } catch (e) {
    if (!isActiveGenerationContext(generationContext)) return;
    toast('插话失败：' + (e?.message || '请重试'), 'error');
  }
}

function autoResizeTextarea(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 120) + 'px';
}

let permissionModeChangePending = false;
let permissionModeChangeRequestToken = 0;
let permissionModeReadRequestToken = 0;
let pendingPermissionModeContext = null;

function capturePermissionModeContext(projectId, conversationId) {
  return captureChatContext(projectId, conversationId);
}

function permissionModeContextsMatch(left, right) {
  return chatContextsMatch(left, right);
}

function isCurrentPermissionModeContext(context) {
  return isCurrentChatContext(context);
}

function permissionModePayloadMatchesContext(payload, context) {
  return responseMatchesChatContext(payload, context);
}

function syncPermissionModeLock() {
  syncContextControls();
  const lockBtn = $('modeLockBtn');
  if (!lockBtn) return;
  const changePendingForCurrentContext =
    permissionModeChangePending &&
    permissionModeContextsMatch(pendingPermissionModeContext, capturePermissionModeContext());
  if (changePendingForCurrentContext) lockBtn.disabled = true;
}

function applyPermissionMode(mode) {
  if (mode !== 'ask' && mode !== 'edit') return;
  state.permissionMode = mode;
  const lockBtn = $('modeLockBtn');
  const lockIcon = $('modeLockIcon');
  const workspace = $('workspace');
  const input = $('chatInput');
  const quickBtn = $('gddQuickBtn');

  const isReadOnly = mode === 'ask';
  if (lockBtn) lockBtn.classList.toggle('locked', isReadOnly);
  if (lockBtn) {
    lockBtn.title = isReadOnly
      ? '只读模式：AI 可以阅读文档和项目文件，但不会修改内容'
      : '编辑模式：AI 可以创建和修改文档及项目文件';
  }
  if (lockIcon) lockIcon.setAttribute('data-lucide', isReadOnly ? 'lock' : 'lock-open');
  if (workspace) {
    workspace.classList.toggle('edit-mode', !isReadOnly);
    workspace.classList.toggle('readonly-mode', isReadOnly);
  }
  if (quickBtn) quickBtn.disabled = isReadOnly;

  if (isReadOnly) {
    state.attachedDocs = [];
    if (input)
      input.placeholder =
        '只读模式：我可以阅读文档和项目文件，但不会修改内容... (点击锁图标切换回编辑模式)';
  } else {
    if (input)
      input.placeholder =
        '描述你的游戏想法，例如：做一个赛博朋克题材的Roguelike卡牌游戏... (Enter发送)';
  }
  renderAttachmentChips();
  renderDocTree();
  syncPermissionModeLock();
  lucide.createIcons();
}

function applyPermissionModePayload(payload, fallbackMode, context) {
  if (!permissionModePayloadMatchesContext(payload, context)) return false;
  const mode = payload.mode || fallbackMode;
  if (mode !== 'ask' && mode !== 'edit') return false;
  if (Array.isArray(payload.attachedDocIds)) {
    state.attachedDocs = payload.attachedDocIds;
  }
  if (Array.isArray(payload.attachedFilePaths)) {
    state.attachedProjectFiles = payload.attachedFilePaths;
  }
  state.permissionModeReady = true;
  state.permissionModeLoading = false;
  state.permissionModeError = false;
  applyPermissionMode(mode);
  return true;
}

async function loadPermissionModeForContext(projectId, conversationId) {
  const requestContext = capturePermissionModeContext(projectId, conversationId);
  if (!requestContext.projectId || !requestContext.conversationId) {
    failChatContextLoad(requestContext);
    return false;
  }
  if (!window.api.chat.getMode) {
    failChatContextLoad(requestContext, '无法确认当前对话权限');
    return false;
  }
  const requestToken = ++permissionModeReadRequestToken;
  beginChatContextLoad(requestContext, { resetHistory: false });
  try {
    const result = await window.api.chat.getMode(
      requestContext.projectId,
      requestContext.conversationId,
    );
    if (requestToken !== permissionModeReadRequestToken || !isCurrentChatContext(requestContext)) {
      return false;
    }
    if (!result?.success) {
      failChatContextLoad(requestContext, result?.error || '权限确认失败，请重新选择当前对话重试');
      return false;
    }
    return applyPermissionModePayload(result.data, 'edit', requestContext);
  } catch (error) {
    if (requestToken === permissionModeReadRequestToken && isCurrentChatContext(requestContext)) {
      reportError(error, '确认对话权限失败');
      failChatContextLoad(requestContext, '权限确认失败，请重新选择当前对话重试');
    }
    return false;
  } finally {
    if (
      requestToken === permissionModeReadRequestToken &&
      isCurrentPermissionModeContext(requestContext)
    ) {
      syncPermissionModeLock();
    }
  }
}

function handlePermissionModeChanged(data) {
  const eventContext = capturePermissionModeContext();
  if (
    !permissionModeChangePending ||
    !permissionModeContextsMatch(pendingPermissionModeContext, eventContext)
  ) {
    return false;
  }
  if (!permissionModePayloadMatchesContext(data, eventContext)) return false;
  permissionModeReadRequestToken += 1;
  return applyPermissionModePayload(data, data.mode, eventContext);
}

async function setPermissionMode(mode, skipNotify) {
  if (mode !== 'ask' && mode !== 'edit') return false;
  if (skipNotify || !window.api.chat.setMode) {
    applyPermissionMode(mode);
    return true;
  }
  if (!state.chatHistoryReady || !state.permissionModeReady || state.permissionModeLoading) {
    return false;
  }
  const requestContext = capturePermissionModeContext();
  if (
    permissionModeChangePending &&
    permissionModeContextsMatch(pendingPermissionModeContext, requestContext)
  ) {
    return false;
  }

  const requestToken = ++permissionModeChangeRequestToken;
  permissionModeChangePending = true;
  state.permissionModeChangePending = true;
  pendingPermissionModeContext = requestContext;
  syncPermissionModeLock();
  try {
    const result = await window.api.chat.setMode(
      mode,
      requestContext.projectId,
      requestContext.conversationId,
    );
    if (
      requestToken !== permissionModeChangeRequestToken ||
      !isCurrentPermissionModeContext(requestContext)
    ) {
      return false;
    }
    if (!result?.success) {
      toast(result?.error || '切换模式失败，当前权限保持不变', 'error');
      return false;
    }
    return applyPermissionModePayload(result.data, mode, requestContext);
  } catch (error) {
    if (
      requestToken === permissionModeChangeRequestToken &&
      isCurrentPermissionModeContext(requestContext)
    ) {
      toast('切换模式失败：' + (error?.message || '请重试'), 'error');
    }
    return false;
  } finally {
    if (requestToken === permissionModeChangeRequestToken) {
      permissionModeChangePending = false;
      state.permissionModeChangePending = false;
      pendingPermissionModeContext = null;
      syncPermissionModeLock();
    }
  }
}

async function toggleReadOnlyMode() {
  if (!state.chatHistoryReady || !state.permissionModeReady || state.permissionModeLoading) {
    if (
      state.currentProjectId &&
      state.currentConversationId &&
      !state.conversationSelectionPending
    ) {
      await selectConversation(state.currentConversationId);
    }
    return;
  }
  const newMode = state.permissionMode === 'edit' ? 'ask' : 'edit';
  const changed = await setPermissionMode(newMode);
  if (!changed) return;
  if (newMode === 'ask') {
    toast('已切换到只读模式 · AI 可以阅读项目内容，但不会修改', 'info');
  } else {
    toast('已切换到编辑模式 · AI 可以创建和修改文档及项目文件', 'success');
  }
}

async function undoDocEdit(versionId, docId, btnEl) {
  try {
    btnEl.disabled = true;
    btnEl.innerHTML = '<span style="opacity:0.6">撤销中...</span>';
    const result = await window.api.document.versionRollback(versionId);
    if (result.success) {
      toast('已撤销修改', 'success');
      const card = btnEl.closest('.doc-edit-card');
      if (card) {
        card.style.opacity = '0.5';
        btnEl.disabled = true;
        btnEl.style.pointerEvents = 'none';
        btnEl.innerHTML = '<i aria-hidden="true" data-lucide="check" class="icon-12"></i>已撤销';
      }
      await refreshDoc(docId);
      renderDocTree();
      renderDocPreview();
      renderAttachmentChips();
      lucide.createIcons();
    } else {
      toast('撤销失败：' + (result.error || '未知错误'), 'error');
      btnEl.disabled = false;
      btnEl.innerHTML = '<i aria-hidden="true" data-lucide="undo-2" class="icon-12"></i>撤销修改';
      lucide.createIcons();
    }
  } catch (e) {
    toast('撤销失败：' + e.message, 'error');
    btnEl.disabled = false;
    btnEl.innerHTML = '<i aria-hidden="true" data-lucide="undo-2" class="icon-12"></i>撤销修改';
    lucide.createIcons();
  }
}

function renderAttachmentChips() {
  const chipsContainer = $('attachmentChips');
  const attachBtn = $('attachCurrentDocBtn');
  const attachmentsBar = $('attachmentsBar');
  const attachmentsLabel = attachmentsBar?.querySelector('.attachments-label');
  if (!chipsContainer) return;
  let html = '';

  const isCurrentAttached =
    state.currentDocumentId && state.attachedDocs.includes(state.currentDocumentId);
  const isEditMode = state.permissionMode === 'edit';
  const hasImplicit = !!(state.currentDocumentId && !isCurrentAttached);
  const hasManual = state.attachedDocs.length > 0 || state.attachedProjectFiles.length > 0;
  const hasAny = hasImplicit || hasManual;

  if (state.currentDocumentId && !isCurrentAttached) {
    const doc = state.documents.find((d) => d.id === state.currentDocumentId);
    const title = doc ? doc.title || '未命名文档' : '当前文档';
    html += `
      <div class="attachment-chip attachment-chip--implicit" onclick="selectDocument('${state.currentDocumentId}')" title="当前打开文档（自动在上下文中）">
        <i aria-hidden="true" data-lucide="eye" class="icon-12"></i>
        <span>${escapeHtml(title)}</span>
        <span style="font-size:10px;color:var(--color-text-tertiary);margin-left:2px;">当前</span>
      </div>
    `;
  }

  for (const docId of state.attachedDocs) {
    const doc = state.documents.find((d) => d.id === docId);
    const title = doc ? doc.title || '未命名文档' : '文档';
    const isCurrent = docId === state.currentDocumentId;
    html += `
      <div class="attachment-chip${isCurrent ? ' attachment-chip--current' : ''}" onclick="selectDocument('${docId}')">
        <i aria-hidden="true" data-lucide="file-text" class="icon-12"></i>
        <span>${escapeHtml(title)}</span>
        ${isCurrent ? '<span style="font-size:10px;color:var(--color-accent);margin-left:2px;">当前</span>' : ''}
        <button class="chip-remove" onclick="event.stopPropagation(); detachDoc('${docId}')" title="移除">
          <i aria-hidden="true" data-lucide="x" class="icon-10"></i>
        </button>
      </div>
    `;
  }

  chipsContainer.innerHTML = html;
  for (const filePath of state.attachedProjectFiles) {
    const chip = document.createElement('div');
    chip.className = `attachment-chip attachment-chip--file${filePath === state.currentProjectFilePath ? ' attachment-chip--current' : ''}`;
    chip.title = filePath;
    const icon = document.createElement('i');
    icon.setAttribute('aria-hidden', 'true');
    const file = state.projectFiles.find((candidate) => candidate.path === filePath);
    icon.dataset.lucide = PROJECT_FILE_ICONS[file?.kind] || 'file';
    icon.className = 'icon-12';
    const label = document.createElement('span');
    label.textContent = projectFileName(filePath);
    const remove = document.createElement('button');
    remove.className = 'chip-remove';
    remove.type = 'button';
    remove.title = '移除';
    remove.setAttribute('aria-label', `移除 ${projectFileName(filePath)}`);
    const removeIcon = document.createElement('i');
    removeIcon.setAttribute('aria-hidden', 'true');
    removeIcon.dataset.lucide = 'x';
    removeIcon.className = 'icon-10';
    remove.appendChild(removeIcon);
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      detachProjectFile(filePath);
    });
    chip.addEventListener('click', () => selectProjectFile(filePath));
    chip.append(icon, label, remove);
    chipsContainer.appendChild(chip);
  }
  lucide.createIcons({ root: chipsContainer });

  if (attachmentsBar) {
    attachmentsBar.style.display = hasAny ? 'flex' : 'none';
  }
  if (attachmentsLabel) {
    attachmentsLabel.style.display = hasManual ? '' : 'none';
  }
  if (attachBtn) {
    if (!isEditMode || !state.currentDocumentId || isCurrentAttached) {
      attachBtn.style.display = 'none';
    } else {
      attachBtn.style.display = '';
    }
  }
}

async function attachCurrentDoc() {
  const docId = state.currentDocumentId;
  if (!docId) {
    toast('请先打开一个文档', 'error');
    return;
  }
  if (state.attachedDocs.includes(docId)) {
    toast('文档已在上下文中', 'info');
    return;
  }
  const attached = await updateDocumentAttachment(docId, true);
  if (attached) {
    const input = $('chatInput');
    if (input) input.focus();
    toast('文档已添加到上下文', 'success');
  }
}

async function detachDoc(docId) {
  await updateDocumentAttachment(docId, false);
}

async function attachDocToContext(docId) {
  if (state.attachedDocs.includes(docId)) return;
  const attached = await updateDocumentAttachment(docId, true);
  if (attached) {
    const doc = state.documents.find((d) => d.id === docId);
    if (doc) toast(`已添加「${doc.title}」到上下文`, 'success');
  }
  return attached;
}

async function detachDocFromContext(docId) {
  const detached = await updateDocumentAttachment(docId, false);
  if (detached) {
    const doc = state.documents.find((d) => d.id === docId);
    if (doc) toast(`已从上下文移除「${doc.title}」`, 'info');
  }
  return detached;
}

const pendingDocumentAttachmentRequests = new Set();

async function updateDocumentAttachment(docId, shouldAttach) {
  const requestContext = captureChatContext();
  if (!requestContext.projectId || !requestContext.conversationId || !isChatContextReady()) {
    toast('当前对话尚未准备好，请稍后重试', 'info');
    return false;
  }
  const requestKey = `${requestContext.projectId}:${requestContext.conversationId}:${docId}`;
  if (pendingDocumentAttachmentRequests.has(requestKey)) return false;
  pendingDocumentAttachmentRequests.add(requestKey);
  try {
    const request = shouldAttach ? window.api.chat.attachDoc : window.api.chat.detachDoc;
    if (!request) throw new Error('当前版本不支持文档附件');
    const result = await request(docId, requestContext.projectId, requestContext.conversationId);
    if (!isCurrentChatContext(requestContext)) return false;
    if (!result?.success) {
      toast(result?.error || (shouldAttach ? '添加文档失败' : '移除文档失败'), 'error');
      return false;
    }
    if (!responseMatchesChatContext(result.data, requestContext)) return false;
    if (!Array.isArray(result.data.attachedDocIds)) {
      toast('附件状态无效，请重试', 'error');
      return false;
    }
    state.attachedDocs = [...new Set(result.data.attachedDocIds)];
    if (shouldAttach) applyPermissionMode('edit');
    renderAttachmentChips();
    renderDocTree();
    renderProjectFileList();
    return true;
  } catch (e) {
    if (isCurrentChatContext(requestContext)) {
      toast(`${shouldAttach ? '添加' : '移除'}文档失败：${e?.message || '请重试'}`, 'error');
    }
    return false;
  } finally {
    pendingDocumentAttachmentRequests.delete(requestKey);
  }
}

function quickStartGDD() {
  const input = $('chatInput');
  if (!input) return;
  input.value = '/gdd ';
  input.focus();
  autoResizeTextarea(input);
  showCommandSuggestions('/gdd');
}

async function startAiEditFromDoc() {
  const docId = state.currentDocumentId;
  const requestContext = captureChatContext();
  if (!docId) {
    toast('请先打开一个文档', 'error');
    return;
  }
  if (state.isLoading) return;
  if (!(await setPermissionMode('edit'))) return;
  if (!isCurrentChatContext(requestContext) || state.currentDocumentId !== docId) return;
  if (!state.attachedDocs.includes(docId)) {
    const attached = await attachDocToContext(docId);
    if (!attached || !isCurrentChatContext(requestContext) || state.currentDocumentId !== docId) {
      return;
    }
  }
  const input = $('chatInput');
  if (input) input.focus();
}
