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
    input.placeholder = mode === 'guide' ? '输入需要专家重新讨论的方向…' : '输入要追问或补充的内容…';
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

async function loadProjects() {
  try {
    const result = await window.api.project.list();
    if (result.success) {
      state.projects = result.data;
      await loadAllDocuments();
      renderProjectLists();
      renderDocTree();
      updateConfigWarning();
      updateEmptyState();
      // 项目管理/编辑弹窗开着时同步刷新（Agent 通过 update_project 改名/改描述后实时可见）
      if (typeof renderProjectManager === 'function') renderProjectManager();
      if (typeof refreshEditProjectModal === 'function') refreshEditProjectModal();
      if (state.projects.length > 0 && !state.currentProjectId)
        await selectProject(state.projects[0].id);
    }
  } catch (e) {
    reportError(e, '加载项目失败');
  }
}

async function loadAllDocuments() {
  state.documents = [];
  for (const p of state.projects) {
    try {
      const result = await window.api.document.list(p.id);
      if (result.success) state.documents.push(...result.data);
      else toast('加载文档列表失败', 'error');
    } catch (e) {
      reportError(e, '加载文档失败');
      toast('加载文档失败', 'error');
    }
  }
}

async function loadConversations() {
  if (!state.currentProjectId) {
    state.conversations = [];
    state.currentConversationId = null;
    renderConvList();
    return;
  }
  try {
    const result = await window.api.conversation.list(state.currentProjectId);
    if (result.success && result.data) {
      state.conversations = result.data;
    } else {
      state.conversations = [];
    }
  } catch (e) {
    reportError(e, '加载对话列表失败');
    state.conversations = [];
  }
  renderConvList();
}

async function loadChatHistory(conversationId) {
  const cid = conversationId || state.currentConversationId;
  if (!cid) {
    const messages = $('chatMessages');
    messages.innerHTML = '';
    updateEmptyState();
    return;
  }
  try {
    const result = await window.api.chat.history(state.currentProjectId, cid);
    const messages = $('chatMessages');
    messages.innerHTML = '';
    historyRoundCounter = 0;
    teamPanels = []; // 历史伪面板不跨会话残留（save 定位以当前 teamPanels 为准）
    closeTeamMeetingDock();
    state.currentConversationId = cid;
    if (result.success && result.data?.messages?.length > 0) {
      result.data.messages.forEach((msg) =>
        addChatMessage(msg.role, msg.content, [], false, null, msg.tool_calls, msg.agentMeta),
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
  } catch (e) {
    reportError(e, '加载历史对话失败');
    toast('加载历史对话失败', 'error');
  }
}

async function selectConversation(conversationId) {
  if (!conversationId || state.isLoading) return;
  if (conversationId === state.currentConversationId) return;
  state.currentConversationId = conversationId;
  state.attachedDocs = [];
  const conv = state.conversations.find((c) => c.id === conversationId);
  state.currentConversationTitle = conv?.title || '新对话';
  await loadChatHistory(conversationId);
  try {
    const modeResult = await window.api.chat.getMode(state.currentProjectId, conversationId);
    if (modeResult?.success && modeResult.data) {
      state.permissionMode = modeResult.data.mode || 'edit';
      state.attachedDocs = modeResult.data.attachedDocIds || [];
      setPermissionMode(state.permissionMode, true);
    }
  } catch (_) {}
  renderAttachmentChips();
  renderConvList();
  updateChatHeader();
  refreshSkillBadgeForConversation(conversationId);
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
  try {
    const result = await window.api.conversation.create(state.currentProjectId, '新对话');
    if (result.success && result.data) {
      state.currentConversationId = result.data.id;
      state.currentConversationTitle = result.data.title || '新对话';
      state.attachedDocs = [];
      await loadConversations();
      await loadChatHistory(result.data.id);
      try {
        await window.api.chat.setMode('edit', state.currentProjectId, state.currentConversationId);
      } catch (_) {}
      state.permissionMode = 'edit';
      setPermissionMode('edit', true);
      renderAttachmentChips();
      renderConvList();
      updateChatHeader();
    } else {
      toast('创建新对话失败: ' + (result.error || ''), 'error');
    }
  } catch (e) {
    reportError(e, '创建新对话失败');
    toast('创建新对话失败', 'error');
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
  showConfirm(
    '删除对话',
    '确定要删除这个对话吗？对话中的所有消息将被永久删除，此操作不可撤销。',
    async () => {
      try {
        const result = await window.api.conversation.delete(id);
        if (result.success) {
          toast('对话已删除', 'success');
          await loadConversations();
          if (id === state.currentConversationId) {
            if (state.conversations.length > 0) {
              await selectConversation(state.conversations[0].id);
            } else {
              state.currentConversationId = null;
              state.currentConversationTitle = '新对话';
              const messages = $('chatMessages');
              messages.innerHTML = '';
              updateEmptyState();
              renderConvList();
              updateChatHeader();
            }
          }
        }
      } catch (e) {
        reportError(e, '删除对话失败');
        toast('删除对话失败', 'error');
      }
    },
    { danger: true },
  );
}

async function selectProject(projectId) {
  if (state.editingDocId) cancelEditDoc(true);
  state.currentProjectId = projectId;
  state.currentDocumentId = null;
  state.currentConversationId = null;
  state.currentConversationTitle = '新对话';
  state.attachedDocs = [];
  renderProjectLists();
  renderDocTree();
  renderAttachmentChips();
  renderConvList();
  updateChatHeader();
  try {
    await window.api.project.switch(projectId);
    const projectDocs = state.documents.filter((d) => d.project_id === projectId);
    if (projectDocs.length > 0) {
      state.currentDocumentId = projectDocs[0].id;
      renderDocTree();
      await selectDocument(projectDocs[0].id);
    } else renderDocPreview();
    await loadConversations();
    if (state.conversations.length > 0) {
      await selectConversation(state.conversations[0].id);
    } else {
      await newConversation();
    }
  } catch (e) {
    reportError(e, '切换项目失败');
    toast('切换项目失败', 'error');
  }
  updateConfigWarning();
  updateEmptyState();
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
  await newConversation();
  toast('已创建新对话', 'success');
}

async function doClearChat() {
  const input = $('chatInput');
  if (!state.currentProjectId) {
    toast('请先选择项目', 'error');
    return;
  }
  if (!state.currentConversationId) return;
  input.value = '';
  input.style.height = 'auto';
  showConfirm('清空对话', '确定要清空当前对话的所有消息吗？此操作不可恢复。', async () => {
    try {
      const result = await window.api.chat.clear(
        state.currentProjectId,
        state.currentConversationId,
      );
      if (result.success) {
        const messages = $('chatMessages');
        messages.innerHTML = '';
        updateEmptyState();
        toast('对话已清空', 'success');
      } else {
        toast('清空失败：' + result.error, 'error');
      }
    } catch (e) {
      toast('清空失败：' + e.message, 'error');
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
- **Ask 模式**：提问和讨论游戏设计，不会修改文档
- **Edit 模式**：AI 可以创建和修改文档，支持添加上下文文档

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
  if (!state.isLoading) return;
  try {
    await window.api.chat.cancel(state.currentProjectId, state.currentConversationId);
  } catch (e) {
    console.warn('取消生成失败:', e);
  }
}

async function sendMessage(presetText) {
  const input = $('chatInput');
  const text = (presetText || input.value).trim();
  if (!text || state.isLoading) return;
  if (!state.currentProjectId) {
    toast('请先选择一个项目', 'error');
    return;
  }
  if (!state.hasLLMConfig) {
    toast('请先配置 API Key', 'error');
    return;
  }

  const sendText = text;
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

  state.isLoading = true;
  const sendBtn = $('sendBtn');
  const sendBtnIcon = $('sendBtnIcon');
  sendBtn.classList.add('stop-btn');
  sendBtn.disabled = false;
  sendBtnIcon.setAttribute('data-lucide', 'square');
  lucide.createIcons();
  addChatMessage('user', text);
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
    // 状态收敛：标记 hasError 防止后续异步事件重复触发
    hasError = true;
    isStreamingDone = true;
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
      // Token 消耗接近上下文窗口阈值（80%），agent.ts 仅触发一次，UI 同步提示一次
      const ratio = data.data?.ratio;
      const pct = ratio ? Math.round(ratio * 100) : 80;
      toast(`⚠️ Token 消耗已达 ${pct}%，建议尽快结束本轮或新建对话`, 'warning', 5000);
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
          durationMs: 0,
        });
      }
      // use_skill 工具调用完成后，刷新对话挂接技能 badge
      if (
        data.tool === 'use_skill' &&
        data.data?.success !== false &&
        data.data?.activatedSkillId
      ) {
        if (typeof state !== 'undefined' && state.currentConversationId) {
          if (typeof refreshSkillBadgeForConversation === 'function') {
            refreshSkillBadgeForConversation(state.currentConversationId);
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

  const offDone = window.api.chat.onStreamDone(async (data) => {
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
        await refreshDoc(docId);
        if (!state.attachedDocs.includes(docId)) {
          state.attachedDocs.push(docId);
        }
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
        await refreshDoc(docId);
        const doc = state.documents.find((d) => d.id === docId);
        if (doc) toast(`✅ 已更新文档：${doc.title}`, 'success');
      }
      renderDocTree();
      renderDocPreview();
    }
    if (data.projectUpdated) {
      await loadProjects();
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
    scheduleRender();
  });

  const offError = window.api.chat.onStreamError((data) => {
    if (hasError) return;
    hasError = true;
    isStreamingDone = true;
    state.aiPreviewDocId = null;
    state.aiPreviewContent = '';
    state.aiPreviewTitle = null;
    state.aiUpdatingDocId = null;
    state.aiUpdatingTitle = null;
    state.aiUpdatingMeta = null;
    const errMsg = humanizeError(data.error);
    finalizeWithError(errMsg, sendText);
  });

  try {
    const result = await window.api.chat.stream(
      sendText,
      state.currentProjectId,
      state.currentConversationId,
      state.currentDocumentId,
    );
    offToken();
    offThinkingToken();
    offReasoningToken();
    offThinking();
    offTeamUpdate();
    offDone();
    offError();
    if (hasError) return;

    if (result.success) {
      await loadConversations();
      if (state.currentConversationId) {
        const conv = state.conversations.find((c) => c.id === state.currentConversationId);
        if (conv) state.currentConversationTitle = conv.title || '新对话';
        updateChatHeader();
      }
      if (gddDocumentId) {
        state.streamingDocId = null;
        state.streamingDocContent = '';
        state.currentDocumentId = gddDocumentId;
        setPermissionMode('edit');
        if (!state.attachedDocs.includes(gddDocumentId)) {
          state.attachedDocs.push(gddDocumentId);
          if (window.api.chat.attachDoc) {
            try {
              window.api.chat.attachDoc(
                gddDocumentId,
                state.currentProjectId,
                state.currentConversationId,
              );
            } catch (_) {}
          }
        }
        try {
          const docResult = await window.api.document.get(gddDocumentId);
          if (docResult.success && docResult.data) {
            const existingIdx = state.documents.findIndex((d) => d.id === gddDocumentId);
            if (existingIdx >= 0) state.documents[existingIdx] = docResult.data;
            else state.documents.unshift(docResult.data);
          }
        } catch (e) {
          reportError(e, '加载新文档失败');
          await loadAllDocuments();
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
    if (!hasError) {
      const errMsg = humanizeError(e.message);
      finalizeWithError(errMsg, sendText);
    }
  } finally {
    state.isLoading = false;
    sendBtn.classList.remove('stop-btn');
    sendBtnIcon.setAttribute('data-lucide', 'send');
    sendBtn.disabled = !state.hasLLMConfig || !state.currentProjectId;
    lucide.createIcons();
    input.focus();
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
  const input = $('chatInput');
  try {
    const result = await window.api.chat.guide(state.currentConversationId, text);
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
  const input = $('chatInput');
  try {
    const result = await window.api.chat.interject(state.currentConversationId, text);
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
    toast('插话失败：' + (e?.message || '请重试'), 'error');
  }
}

function autoResizeTextarea(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 120) + 'px';
}

function setPermissionMode(mode, skipNotify) {
  if (mode !== 'ask' && mode !== 'edit') return;
  state.permissionMode = mode;
  const lockBtn = $('modeLockBtn');
  const lockIcon = $('modeLockIcon');
  const workspace = $('workspace');
  const input = $('chatInput');
  const quickBtn = $('gddQuickBtn');

  const isReadOnly = mode === 'ask';
  if (lockBtn) lockBtn.classList.toggle('locked', isReadOnly);
  if (lockIcon) lockIcon.setAttribute('data-lucide', isReadOnly ? 'lock' : 'lock-open');
  if (workspace) {
    workspace.classList.toggle('edit-mode', !isReadOnly);
    workspace.classList.toggle('readonly-mode', isReadOnly);
  }
  if (quickBtn) quickBtn.disabled = isReadOnly;

  if (isReadOnly) {
    state.attachedDocs = [];
    if (window.api.chat.clearAttachments) {
      try {
        window.api.chat.clearAttachments(state.currentProjectId, state.currentConversationId);
      } catch (_) {}
    }
    if (input)
      input.placeholder =
        '只读模式：我只能回答你的问题，不会修改文档... (点击锁图标切换回编辑模式)';
  } else {
    if (input)
      input.placeholder =
        '描述你的游戏想法，例如：做一个赛博朋克题材的Roguelike卡牌游戏... (Enter发送)';
  }
  renderAttachmentChips();

  if (!skipNotify && window.api.chat.setMode) {
    try {
      window.api.chat.setMode(mode, state.currentProjectId, state.currentConversationId);
    } catch (_) {}
  }
  lucide.createIcons();
}

function toggleReadOnlyMode() {
  const newMode = state.permissionMode === 'edit' ? 'ask' : 'edit';
  if (newMode === 'ask') {
    toast('已切换到只读模式 · AI 只会回答问题，不会修改你的文档', 'info');
  } else {
    toast('已切换到编辑模式 · AI 可以创建和修改文档', 'success');
  }
  setPermissionMode(newMode);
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
  const hasManual = state.attachedDocs.length > 0;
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
  try {
    if (window.api.chat.attachDoc) {
      await window.api.chat.attachDoc(docId, state.currentProjectId, state.currentConversationId);
    }
    state.attachedDocs.push(docId);
    renderAttachmentChips();
    renderDocTree();
    setPermissionMode('edit');
    const input = $('chatInput');
    if (input) input.focus();
    toast('文档已添加到上下文', 'success');
  } catch (e) {
    toast('添加文档失败：' + e.message, 'error');
  }
}

async function detachDoc(docId) {
  try {
    if (window.api.chat.detachDoc) {
      await window.api.chat.detachDoc(docId, state.currentProjectId, state.currentConversationId);
    }
    state.attachedDocs = state.attachedDocs.filter((id) => id !== docId);
    renderAttachmentChips();
    renderDocTree();
  } catch (e) {
    toast('移除文档失败：' + e.message, 'error');
  }
}

async function attachDocToContext(docId) {
  if (state.attachedDocs.includes(docId)) return;
  try {
    if (window.api.chat.attachDoc) {
      await window.api.chat.attachDoc(docId, state.currentProjectId, state.currentConversationId);
    }
    state.attachedDocs.push(docId);
    renderAttachmentChips();
    renderDocTree();
    const doc = state.documents.find((d) => d.id === docId);
    if (doc) toast(`已添加「${doc.title}」到上下文`, 'success');
  } catch (e) {
    toast('添加文档失败：' + e.message, 'error');
  }
}

async function detachDocFromContext(docId) {
  try {
    if (window.api.chat.detachDoc) {
      await window.api.chat.detachDoc(docId, state.currentProjectId, state.currentConversationId);
    }
    state.attachedDocs = state.attachedDocs.filter((id) => id !== docId);
    renderAttachmentChips();
    renderDocTree();
    const doc = state.documents.find((d) => d.id === docId);
    if (doc) toast(`已从上下文移除「${doc.title}」`, 'info');
  } catch (e) {
    toast('移除文档失败：' + e.message, 'error');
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

function startAiEditFromDoc() {
  if (!state.currentDocumentId) {
    toast('请先打开一个文档', 'error');
    return;
  }
  if (state.isLoading) return;
  setPermissionMode('edit');
  if (!state.attachedDocs.includes(state.currentDocumentId)) {
    state.attachedDocs.push(state.currentDocumentId);
    if (window.api.chat.attachDoc) {
      try {
        window.api.chat.attachDoc(
          state.currentDocumentId,
          state.currentProjectId,
          state.currentConversationId,
        );
      } catch (_) {}
    }
    renderAttachmentChips();
  }
  const input = $('chatInput');
  if (input) input.focus();
}
