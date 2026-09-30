let modalFocusTrap = null;

const focusStack = [];

const AI_AVATAR_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l3.5 6.5L22 12l-6.5 3.5L12 22l-3.5-6.5L2 12l6.5-3.5z"/></svg>`;

function aiAvatarHtml() {
  return `<div class="message-avatar ai" aria-label="AI">${AI_AVATAR_SVG}</div>`;
}

function getFocusableElements(container) {
  return Array.from(
    container.querySelectorAll(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => !el.disabled && el.offsetParent !== null);
}

function trapFocus(modalId) {
  const modal = $(modalId);
  if (!modal) return;
  const focusables = getFocusableElements(modal);
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  first.focus();

  const handler = (e) => {
    if (e.key !== 'Tab') return;
    if (e.shiftKey) {
      if (document.activeElement === first) {
        e.preventDefault();
        last.focus();
      }
    } else {
      if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };
  modal.addEventListener('keydown', handler);
  modalFocusTrap = { modal, handler };
}

function shouldAutoScroll(contentEl, threshold = 80) {
  if (!contentEl) return false;
  const distanceToBottom = contentEl.scrollHeight - contentEl.scrollTop - contentEl.clientHeight;
  return distanceToBottom <= threshold;
}

function releaseFocusTrap() {
  if (modalFocusTrap) {
    modalFocusTrap.modal.removeEventListener('keydown', modalFocusTrap.handler);
    modalFocusTrap = null;
  }
}

function trapFocusWithin(container) {
  if (!container) return;
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const handler = (e) => {
    if (e.key !== 'Tab') return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  container._focusTrapHandler = handler;
  container.addEventListener('keydown', handler);
}

function releaseFocusWithin(container) {
  if (container && container._focusTrapHandler) {
    container.removeEventListener('keydown', container._focusTrapHandler);
    delete container._focusTrapHandler;
  }
}

function openModal(modalId, focusSelector) {
  focusStack.push(document.activeElement);
  const modal = $(modalId);
  if (modal) modal.classList.add('show');
  trapFocus(modalId);
  if (focusSelector) {
    const el = $(focusSelector);
    if (el) setTimeout(() => el.focus(), 50);
  }
}

function closeModal(modalId) {
  const modal = $(modalId);
  if (modal) modal.classList.remove('show');
  releaseFocusTrap();
  const lastFocusedElement = focusStack.pop();
  if (lastFocusedElement && typeof lastFocusedElement.focus === 'function') {
    lastFocusedElement.focus();
  }
}

function syncSidebarLayout(isInit) {
  const sidebar = $('sidebar');
  const overlay = $('sidebarOverlay');
  const toggleBtn = $('sidebarToggle');
  if (!sidebar) return;
  const isMobile = window.innerWidth <= 768;
  if (isMobile) {
    sidebar.classList.remove('collapsed');
    if (isInit) state.sidebarOpen = false;
    sidebar.classList.toggle('open', state.sidebarOpen);
    if (overlay) overlay.classList.toggle('show', state.sidebarOpen);
  } else {
    sidebar.classList.remove('open');
    sidebar.classList.toggle('collapsed', !state.sidebarOpen);
    if (overlay) overlay.classList.remove('show');
  }
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', String(state.sidebarOpen));
    toggleBtn.title = state.sidebarOpen ? '隐藏侧边栏' : '显示侧边栏';
  }
}

async function minimizeWindow() {
  await window.api.window.minimize();
}

async function maximizeWindow() {
  await window.api.window.maximize();
}

async function closeWindow() {
  await window.api.window.close();
}

function updateMaximizeIcon() {
  const icon = $('maximizeIcon');
  if (icon) icon.setAttribute('data-lucide', state.isMaximized ? 'copy' : 'square');
  lucide.createIcons();
}

function toggleSidebar() {
  const sidebar = $('sidebar');
  const overlay = $('sidebarOverlay');
  const isMobile = window.innerWidth <= 768;
  state.sidebarOpen = !state.sidebarOpen;
  if (isMobile) {
    sidebar.classList.toggle('open', state.sidebarOpen);
    sidebar.classList.remove('collapsed');
    if (overlay) overlay.classList.toggle('show', state.sidebarOpen);
  } else {
    sidebar.classList.toggle('collapsed', !state.sidebarOpen);
    sidebar.classList.remove('open');
    if (overlay) overlay.classList.remove('show');
  }
  const toggleBtn = $('sidebarToggle');
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', String(state.sidebarOpen));
    toggleBtn.title = state.sidebarOpen ? '隐藏侧边栏' : '显示侧边栏';
  }
}

function closeMobileSidebar() {
  if (window.innerWidth > 768) return;
  state.sidebarOpen = false;
  const sidebar = $('sidebar');
  const overlay = $('sidebarOverlay');
  if (sidebar) sidebar.classList.remove('open');
  if (overlay) overlay.classList.remove('show');
  const toggleBtn = $('sidebarToggle');
  if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
}

function syncPreviewPanelLayout() {
  const preview = $('docPreviewCard');
  const toggleBtn = $('previewToggle');
  if (!preview) return;
  // ≤900px 右栏由媒体查询整体隐藏，collapsed 类保留以便恢复桌面尺寸时还原用户选择
  preview.classList.toggle('collapsed', !state.previewOpen);
  if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(state.previewOpen));
}

function togglePreviewPanel() {
  if (window.innerWidth <= 900) return; // 移动端右栏恒隐藏，无需切换
  state.previewOpen = !state.previewOpen;
  syncPreviewPanelLayout();
  const toggleBtn = $('previewToggle');
  if (toggleBtn) toggleBtn.title = state.previewOpen ? '隐藏文档面板' : '显示文档面板';
}

// 用户主动查看右栏内容（打开文档/选区编辑/AI 预览）时自动展开，避免面板隐藏时操作无反馈
function showPreviewPanel() {
  if (state.previewOpen || window.innerWidth <= 900) return;
  state.previewOpen = true;
  syncPreviewPanelLayout();
  const toggleBtn = $('previewToggle');
  if (toggleBtn) toggleBtn.title = '隐藏文档面板';
}

function setupGlobalClick() {
  document.addEventListener('click', (e) => {
    if (state.docActionsMenuOpen && !e.target.closest('.doc-actions-menu-wrapper')) {
      state.docActionsMenuOpen = false;
      renderDocPreview();
    }
  });
}

function setupGlobalKeyboard() {
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
      e.preventDefault();
      const sel = window.getSelection();
      const selText = sel ? sel.toString().trim() : '';
      const hasDocSelection =
        selText.length >= 2 &&
        sel.rangeCount > 0 &&
        (() => {
          const r = sel.getRangeAt(0);
          const el =
            r.commonAncestorContainer.nodeType === 3
              ? r.commonAncestorContainer.parentElement?.closest('.doc-preview-content')
              : r.commonAncestorContainer.closest?.('.doc-preview-content');
          return !!el && !state.editingDocId && !state.selectionEdit.active;
        })();
      if (hasDocSelection) {
        triggerSelectionEditFromShortcut();
        return;
      }
      const searchInput = $('docSearchInput') || $('mobileSearchInput');
      if (searchInput) {
        searchInput.focus();
        searchInput.select();
      }
      return;
    }
    if (e.key === 'Escape') {
      if (state.commandSuggestionsVisible) {
        hideCommandSuggestions();
        return;
      }
      if (state.selectionEdit.active) {
        closeSelectionEdit();
        return;
      }
      if (state.editingDocId) {
        cancelEditDoc();
        return;
      }
      if (state.searchQuery) {
        clearSearch();
        return;
      }
      if (state.tocVisible) {
        toggleToc();
        return;
      }
      closeTopModal();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'n') {
      e.preventDefault();
      newConversation();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'b') {
      e.preventDefault();
      toggleSidebar();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'B') {
      e.preventDefault();
      togglePreviewPanel();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'e') {
      e.preventDefault();
      toggleReadOnlyMode();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === ',') {
      // 评审 P1-11：USAGE.md 承诺的设置快捷键此前无实现
      e.preventDefault();
      openSettingsModal();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'E') {
      e.preventDefault();
      triggerSelectionEditFromShortcut();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      if (state.editingDocId) {
        e.preventDefault();
        saveDocEdit();
        return;
      }
    }
  });
}

function handleSearch(query) {
  state.searchQuery = query.toLowerCase().trim();
  const sideInput = $('docSearchInput');
  const mobileInput = $('mobileSearchInput');
  if (sideInput && sideInput.value !== query) sideInput.value = query;
  if (mobileInput && mobileInput.value !== query) mobileInput.value = query;
  const clearBtn = $('docSearchClear');
  if (clearBtn) clearBtn.style.display = query ? 'flex' : 'none';
  renderDocTree();
}

function clearSearch() {
  state.searchQuery = '';
  const sideInput = $('docSearchInput');
  const mobileInput = $('mobileSearchInput');
  if (sideInput) sideInput.value = '';
  if (mobileInput) mobileInput.value = '';
  const clearBtn = $('docSearchClear');
  if (clearBtn) clearBtn.style.display = 'none';
  renderDocTree();
}

async function checkLLMConfig() {
  try {
    const result = await window.api.config.get();
    if (result.success) {
      const cfg = result.data;
      state.hasLLMConfig = !!(cfg.llm?.api_key && cfg.llm?.api_key.trim());
    }
  } catch (e) {
    reportError(e, '检查配置失败');
  }
  updateConfigWarning();
}

function updateConfigWarning() {
  const badge = $('configWarningBadge');
  if (badge) badge.style.display = state.hasLLMConfig ? 'none' : 'flex';
  syncContextControls();
  updateEmptyState();
}

function isChatContextReady() {
  return !!(
    state.hasLLMConfig &&
    state.currentProjectId &&
    state.currentConversationId &&
    state.chatHistoryReady &&
    state.permissionModeReady &&
    !state.permissionModeLoading &&
    !state.permissionModeChangePending &&
    !state.projectSelectionPending &&
    !state.conversationSelectionPending
  );
}

async function openCurrentProjectDirectory() {
  const id = state.currentProjectId;
  if (!id || state.projectSelectionPending) return;
  $('projectDropdown')?.classList.remove('show');
  try {
    const result = await window.api.project.openDirectory(id);
    if (!result.success) toast(result.error || '打开项目目录失败', 'error');
  } catch (error) {
    toast('打开项目目录失败：' + (error.message || String(error)), 'error');
  }
}

function syncContextControls() {
  if (typeof syncDesignTaskControls === 'function') syncDesignTaskControls();
  const openDirectoryBtn = $('openProjectDirectoryBtn');
  if (openDirectoryBtn) openDirectoryBtn.disabled = !state.currentProjectId || state.projectSelectionPending;
  const contextReady = isChatContextReady();
  const projectSwitchBlocked =
    state.isLoading || state.projectSelectionPending || state.conversationSelectionPending;
  const chatInput = $('chatInput');
  const sendBtn = $('sendBtn');
  const modeLockBtn = $('modeLockBtn');
  const projectSwitcher = $('projectSwitcher');
  const newConversationBtn = $('newConversationBtn');
  const quickGddBtn = $('gddQuickBtn');

  if (chatInput) {
    chatInput.disabled = !state.hasLLMConfig || !state.currentProjectId;
  }
  if (sendBtn) {
    // 生成期间按钮承担“停止”职责；其他时候必须等历史与权限都确认。
    sendBtn.disabled = state.isLoading ? false : !contextReady;
    sendBtn.title = contextReady || state.isLoading ? '' : '正在确认当前对话权限';
  }
  if (modeLockBtn) {
    modeLockBtn.disabled =
      !state.currentProjectId ||
      !state.currentConversationId ||
      !state.chatHistoryReady ||
      !state.permissionModeReady ||
      state.permissionModeLoading ||
      state.permissionModeChangePending ||
      state.projectSelectionPending ||
      state.conversationSelectionPending;
  }
  if (projectSwitcher) {
    projectSwitcher.classList.toggle('is-disabled', projectSwitchBlocked);
    projectSwitcher.setAttribute('aria-disabled', projectSwitchBlocked ? 'true' : 'false');
    projectSwitcher.tabIndex = projectSwitchBlocked ? -1 : 0;
    if (projectSwitchBlocked) $('projectDropdown')?.classList.remove('show');
  }
  if (newConversationBtn) {
    newConversationBtn.disabled =
      state.isLoading || state.projectSelectionPending || state.conversationSelectionPending;
  }
  if (quickGddBtn) {
    quickGddBtn.disabled = !contextReady || state.permissionMode !== 'edit' || state.isLoading;
  }
  // 图片上传/选择按钮：有项目且非加载/切换中才可用（不要求已配置文本模型，上传本身可先保存）
  if (typeof syncChatImageControls === 'function') syncChatImageControls();

  document.querySelectorAll('.dropdown-project-item').forEach((item) => {
    item.classList.toggle('is-disabled', projectSwitchBlocked);
    item.setAttribute('aria-disabled', projectSwitchBlocked ? 'true' : 'false');
    item.tabIndex = projectSwitchBlocked ? -1 : 0;
  });
  document.querySelectorAll('[data-project-open]').forEach((button) => {
    button.disabled = projectSwitchBlocked;
  });
  document.querySelectorAll('[data-project-mutation]').forEach((button) => {
    button.disabled = projectSwitchBlocked;
  });
}

function updateEmptyState() {
  const emptyContent = $('emptyStateContent');
  if (!emptyContent) return;

  if (state.projects.length === 0) {
    emptyContent.innerHTML = `
      <div class="welcome-mark">✦</div>
      <h2 class="welcome-title">构思你的游戏</h2>
      <p class="welcome-desc">AI 驱动的游戏设计文档助手。描述你的想法，即可生成结构化 GDD。</p>
      <button class="btn-primary welcome-cta" onclick="openNewProjectModal()">
        创建第一个项目
      </button>
      <div class="welcome-footer-note">数据完全存储在本地，仅在调用 AI 时联网</div>
    `;
  } else if (!state.hasLLMConfig) {
    emptyContent.innerHTML = `
      <div class="config-setup-card">
        <div class="config-setup-icon"><i aria-hidden="true" data-lucide="key"></i></div>
        <h2 class="config-setup-title">配置 AI 密钥以开始</h2>
        <p class="config-setup-desc">灵感使用 DeepSeek AI 来生成游戏设计文档。你需要先配置一个 API Key 才能开始使用。Key 只保存在你的电脑本地。</p>
        <div class="config-setup-steps">
          <div class="config-setup-step">
            <div class="config-setup-step-num">1</div>
            <div>前往 <a href="#" onclick="event.preventDefault();window.api.app.openExternal('https://platform.deepseek.com/api_keys')" style="color:var(--color-text-link);">DeepSeek 开放平台</a> 注册账号并充值（首充10元可用数月）</div>
          </div>
          <div class="config-setup-step">
            <div class="config-setup-step-num">2</div>
            <div>在 API Keys 页面创建一个新的 Secret Key 并复制</div>
          </div>
          <div class="config-setup-step">
            <div class="config-setup-step-num">3</div>
            <div>点击下方按钮，将 Key 粘贴到设置中保存</div>
          </div>
        </div>
        <button class="btn-primary" onclick="openSettingsModal()" style="width:100%;justify-content:center;">
          <i aria-hidden="true" data-lucide="settings" class="icon-16"></i>
          <span>去配置 API Key</span>
        </button>
      </div>
    `;
  } else {
    const projectDocs = state.documents.filter((d) => d.project_id === state.currentProjectId);
    const projectName = state.projects.find((p) => p.id === state.currentProjectId)?.name || '';
    if (projectDocs.length === 0) {
      emptyContent.innerHTML = `
        <div class="welcome-mark">✧</div>
        <h2 class="welcome-title">${escapeHtml(projectName)}</h2>
        <p class="welcome-desc">描述你的游戏想法，或一键生成完整 GDD 文档。</p>
        <button class="btn-primary welcome-cta" onclick="quickStartGDD()">
          一键生成 GDD
        </button>
        <div class="quick-prompts">
          <button class="prompt-btn" onclick="useQuickPrompt('我想做一个赛博朋克风格的Roguelike卡牌游戏')">
            赛博朋克 Roguelike 卡牌
          </button>
          <button class="prompt-btn" onclick="useQuickPrompt('帮我设计一款治愈系田园模拟经营游戏')">
            治愈系田园模拟经营
          </button>
          <button class="prompt-btn" onclick="useQuickPrompt('设计一款2D平台跳跃游戏，核心机制是时间倒流')">
            时间倒流平台跳跃
          </button>
        </div>
      `;
    } else {
      // 评审 P1-1：有文档的项目此前空态完全空白，补引导（value → action）
      const docCount = projectDocs.length;
      emptyContent.innerHTML = `
        <div class="welcome-mark">✧</div>
        <h2 class="welcome-title">继续构思</h2>
        <p class="welcome-desc">「${escapeHtml(projectName)}」已有 ${docCount} 篇设计文档。描述你的想法继续迭代，输入 /gdd 直接生成，或在右侧打开文档编辑。</p>
        <div class="quick-prompts">
          <button class="prompt-btn" onclick="useQuickPrompt('基于现有文档，找出演变系统之间的设计矛盾并给出修复建议')">
            检查设计矛盾
          </button>
          <button class="prompt-btn" onclick="useQuickPrompt('为当前项目补充一个还没覆盖到的系统设计')">
            补全缺失系统
          </button>
          <button class="prompt-btn" onclick="useQuickPrompt('从玩家体验出发，评审当前核心循环的节奏是否成立')">
            评审核心循环
          </button>
        </div>
      `;
    }
  }
  lucide.createIcons();
  syncContextControls();
}

function toggleProjectDropdown() {
  if (state.isLoading || state.projectSelectionPending || state.conversationSelectionPending) {
    toast('请等待当前操作完成后再切换项目', 'info');
    return;
  }
  $('projectDropdown').classList.toggle('show');
}

async function chooseProject(projectId, closeManager = false) {
  if (state.isLoading || state.projectSelectionPending || state.conversationSelectionPending) {
    toast('请等待当前操作完成后再切换项目', 'info');
    return false;
  }
  $('projectDropdown')?.classList.remove('show');
  const selected = await selectProject(projectId);
  if (selected && closeManager) closeProjectManager();
  return selected;
}

function renderProjectLists() {
  const dropdownList = $('dropdownProjectList');
  const switcherName = $('currentProjectName');
  const chatProjectName = $('chatProjectName');

  if (state.projects.length === 0) {
    dropdownList.innerHTML = '';
    switcherName.textContent = '选择项目';
    if (chatProjectName) chatProjectName.textContent = '未选择项目';
    syncContextControls();
    return;
  }

  dropdownList.innerHTML = state.projects
    .map((p) => {
      const active = p.id === state.currentProjectId;
      const dotClass = active ? 'dot--active' : 'dot--inactive';
      return `<div class="dropdown-project-item ${active ? 'active' : ''}" role="button" tabindex="0" onclick="chooseProject('${p.id}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();chooseProject('${p.id}');}">
      <span class="dot ${dotClass}"></span>
      <span>${escapeHtml(p.name)}</span>
    </div>`;
    })
    .join('');

  const current = state.projects.find((p) => p.id === state.currentProjectId);
  const name = current ? current.name : '选择项目';
  switcherName.textContent = name;
  if (chatProjectName) chatProjectName.textContent = current ? current.name : '未选择项目';
  syncContextControls();
}

function renderDocTree() {
  const tree = $('docTree');
  if (!state.currentProjectId) {
    tree.innerHTML = `
      <div class="sidebar-empty">
        <p style="font-size:var(--text-xs);color:var(--color-text-tertiary);">选择或创建项目以开始</p>
        <button class="btn-primary btn-sm" onclick="openNewProjectModal()" style="margin-top:var(--space-4);">
          <i aria-hidden="true" data-lucide="plus" class="icon-14"></i>
          <span>创建项目</span>
        </button>
      </div>`;
    lucide.createIcons();
    return;
  }

  let projectDocs = state.documents.filter((d) => d.project_id === state.currentProjectId);
  if (state.searchQuery) {
    projectDocs = projectDocs.filter((d) => {
      const title = (d.title || '').toLowerCase();
      const content = (d.content || '').toLowerCase();
      return title.includes(state.searchQuery) || content.includes(state.searchQuery);
    });
  }

  if (projectDocs.length === 0) {
    const emptyText = state.searchQuery ? '没有找到匹配的文档' : '开始对话生成第一个文档';
    const emptyIcon = state.searchQuery ? 'search-x' : 'sparkles';
    const ctaHtml = state.searchQuery
      ? ''
      : `
        <button class="btn-primary btn-sm" onclick="useQuickPrompt('帮我生成一份完整的游戏设计文档')" style="margin-top:var(--space-4);">
          <i aria-hidden="true" data-lucide="sparkles" class="icon-14"></i>
          <span>生成 GDD</span>
        </button>`;
    tree.innerHTML = `
      <div class="sidebar-empty">
        <i aria-hidden="true" data-lucide="${emptyIcon}" class="icon-32 icon-tertiary"></i>
        <p>${emptyText}</p>
        ${ctaHtml}
      </div>`;
    lucide.createIcons();
    return;
  }

  tree.innerHTML = projectDocs
    .map((d) => {
      const isActive = d.id === state.currentDocumentId;
      const isStreaming = state.streamingDocId === d.id;
      const isAttached = state.attachedDocs.includes(d.id);
      const name = d.title || '文档';
      const displayName = escapeHtml(name);
      const attachIcon = isAttached ? 'paperclip' : 'plus';
      const attachTitle = isAttached ? '从上下文移除' : '添加到上下文';
      const attachAction = isAttached
        ? `detachDocFromContext('${d.id}')`
        : `attachDocToContext('${d.id}')`;
      const attachedBadge = isAttached
        ? `<i aria-hidden="true" data-lucide="paperclip" class="icon-11" style="color:var(--color-text-tertiary);flex-shrink:0;"></i>`
        : '';
      const syncBadge = state.documentsSyncStatusMap ? state.documentsSyncStatusMap[d.id] : null;
      const syncBadgeHtml = syncBadge
        ? `<span class="doc-sync-badge" title="${escapeHtmlAttr(syncBadge.pending_changes.length + ' 项 KeySettings 待同步')}" onclick="event.stopPropagation(); openKeySettingsDrawer('sync')">${syncBadge.pending_changes.length}</span>`
        : '';
      return `
      <div class="doc-tree-item ${isActive ? 'active' : ''}" role="button" tabindex="0" onclick="selectDocument('${d.id}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();selectDocument('${d.id}');}">
        ${isStreaming ? '<span class="badge--streaming-dot icon-5" style="background:var(--color-accent);animation:pulse 1.5s infinite;border-radius:50%;flex-shrink:0;"></span>' : ''}
        <span class="doc-name">${displayName}</span>
        ${syncBadgeHtml}
        ${attachedBadge}
        <button class="doc-tree-attach-btn" onclick="event.stopPropagation();${attachAction}" title="${attachTitle}">
          <i aria-hidden="true" data-lucide="${attachIcon}" class="icon-13"></i>
        </button>
      </div>`;
    })
    .join('');
  lucide.createIcons();
}

function renderProjectManager() {
  const list = $('projectManagerList');
  if (state.projects.length === 0) {
    list.innerHTML =
      '<p style="text-align:center;color:var(--color-text-tertiary);padding:40px;">暂无项目</p>';
    syncContextControls();
    return;
  }
  list.innerHTML = state.projects
    .map((p) => {
      const docCount = state.documents.filter((d) => d.project_id === p.id).length;
      return `
      <div class="project-manager-item">
        <div class="project-manager-item-info">
          <div class="project-manager-item-name">
            <span class="project-dot"></span>
            ${escapeHtml(p.name)}
          </div>
          <div class="project-manager-item-meta">${docCount} 篇文档 · ${p.updated_at ? formatTime(p.updated_at) : '刚刚'}${p.description ? ' · ' + escapeHtml(p.description) : ''}</div>
        </div>
        <div class="project-manager-item-actions">
          <button class="btn-secondary-sm" onclick="openEditProjectModal('${p.id}')">
            <i aria-hidden="true" data-lucide="pencil" class="icon-14"></i>
          </button>
          <button class="btn-secondary-sm" onclick="exportProject('${p.id}')" title="导出整个项目">
            <i aria-hidden="true" data-lucide="download" class="icon-14"></i>
          </button>
          <button class="btn-primary-sm" data-project-open onclick="chooseProject('${p.id}', true)">打开</button>
          <button class="btn-secondary-sm btn-danger-sm" data-project-mutation onclick="deleteProjectFromManager('${p.id}')">
            <i aria-hidden="true" data-lucide="trash-2" class="icon-14"></i>
          </button>
        </div>
      </div>`;
    })
    .join('');
  lucide.createIcons();
  syncContextControls();
}

function openProjectManager() {
  renderProjectManager();
  openModal('projectManagerModal');
}

function closeProjectManager() {
  closeModal('projectManagerModal');
}

let importingProject = false;

function openImportProjectModal() {
  closeProjectManager();
  $('importProjectDir').value = '';
  $('importProjectName').value = '';
  $('importProjectDesc').value = '';
  $('importProjectSubmitBtn').disabled = false;
  $('importProjectSubmitBtn').textContent = '添加项目';
  openModal('importProjectModal', 'importProjectDir');
}

function closeImportProjectModal() {
  if (importingProject) return;
  closeModal('importProjectModal');
}

async function pickImportProjectDir() {
  const current = $('importProjectDir').value || '';
  try {
    const result = await window.api.project.pickDocsDir(current);
    if (result.success && result.data?.path) $('importProjectDir').value = result.data.path;
    else if (result.code !== 'CANCELLED')
      toast('选择项目目录失败：' + (result.error || '请重试'), 'error');
  } catch (e) {
    toast('选择项目目录失败：' + e.message, 'error');
  }
}

async function importExistingProject() {
  if (importingProject) return;
  const docsDir = $('importProjectDir').value.trim();
  const name = $('importProjectName').value.trim();
  const description = $('importProjectDesc').value.trim();
  if (!docsDir) {
    toast('还没有选择项目目录，请选择包含文档或项目文件的文件夹。', 'error');
    return;
  }
  importingProject = true;
  const submit = $('importProjectSubmitBtn');
  submit.disabled = true;
  submit.textContent = '添加中…';
  try {
    const result = await window.api.project.importExisting(docsDir, name || undefined, description);
    if (!result.success) {
      toast('添加项目失败：' + (result.error || '请检查目录后重试'), 'error');
      return;
    }
    closeModal('importProjectModal');
    const documentCount = result.data?.documentCount || 0;
    const projectFileCount = result.data?.projectFileCount || 0;
    const importedParts = [];
    if (documentCount > 0) importedParts.push(`${documentCount} 篇 Markdown 文档`);
    if (projectFileCount > 0) importedParts.push(`${projectFileCount} 个项目文件`);
    toast(
      importedParts.length > 0
        ? `项目已添加，已识别 ${importedParts.join('、')}`
        : '项目已添加，未发现可识别的 Markdown 或项目文件',
      'success',
    );
    await loadProjects();
    if (result.data?.project?.id) await selectProject(result.data.project.id);
  } catch (e) {
    toast('添加项目失败：' + e.message, 'error');
  } finally {
    importingProject = false;
    submit.disabled = false;
    submit.textContent = '添加项目';
  }
}

let editingProjectId = null;
// 编辑弹窗打开时的表单快照（refreshEditProjectModal 区分“用户已改”与“未改”）
let editProjectFormSnapshot = { name: '', description: '' };

// 项目数据重载后同步编辑弹窗内容（弹窗开着 + 仍在编辑同一项目时回填最新值）
function refreshEditProjectModal() {
  if (!editingProjectId) return;
  const modal = $('editProjectModal');
  if (!modal || !modal.classList.contains('show')) return;
  const project = state.projects.find((p) => p.id === editingProjectId);
  if (!project) return;
  const nameInput = $('editProjectName');
  const descInput = $('editProjectDesc');
  // 只回填用户尚未改动过的字段（与打开弹窗时的快照比较，避免覆盖正在输入的内容）
  if (nameInput && nameInput.value === editProjectFormSnapshot.name) {
    nameInput.value = project.name;
  }
  if (descInput && descInput.value === editProjectFormSnapshot.description) {
    descInput.value = project.description || '';
  }
  editProjectFormSnapshot = { name: project.name, description: project.description || '' };
}

function openEditProjectModal(projectId) {
  const __proj = state.projects.find((p) => p.id === projectId);
  editProjectFormSnapshot = { name: __proj?.name ?? '', description: __proj?.description ?? '' };
  const project = state.projects.find((p) => p.id === projectId);
  if (!project) return;
  editingProjectId = projectId;
  $('editProjectName').value = project.name;
  $('editProjectDesc').value = project.description || '';
  closeProjectManager();
  openModal('editProjectModal', 'editProjectName');
}

function closeEditProjectModal() {
  closeModal('editProjectModal');
  editingProjectId = null;
  editProjectFormSnapshot = { name: '', description: '' };
}

async function saveProjectEdit() {
  if (!editingProjectId) return;
  const name = $('editProjectName').value.trim();
  if (!name) {
    toast('项目名称不能为空', 'error');
    return;
  }
  const description = $('editProjectDesc').value.trim();
  try {
    const result = await window.api.project.update(editingProjectId, { name, description });
    if (result.success) {
      const idx = state.projects.findIndex((p) => p.id === editingProjectId);
      if (idx >= 0) {
        state.projects[idx] = {
          ...state.projects[idx],
          name,
          description,
          updated_at: new Date().toISOString(),
        };
      }
      renderProjectLists();
      if (state.currentProjectId === editingProjectId) {
        updateChatHeader();
      }
      closeEditProjectModal();
      toast('项目信息已更新', 'success');
    } else {
      toast('更新失败：' + result.error, 'error');
    }
  } catch (e) {
    toast('更新失败：' + e.message, 'error');
  }
}

async function deleteProjectFromManager(projectId) {
  await deleteProject(projectId);
  renderProjectManager();
}

function showChatWelcome() {
  const messages = $('chatMessages');
  const empty = $('chatEmpty');
  if (empty) empty.style.display = 'none';
  messages.innerHTML = `
    <div class="chat-message assistant">
      ${aiAvatarHtml()}
      <div class="message-content">
        <div class="message-speaker">灵感 GDD</div>
        <div class="message-bubble">
          <p>你好！我是灵感 GDD 助手，专注于游戏设计文档的生成与管理。</p>
          <p>你可以告诉我：</p>
          <ul><li>游戏的核心玩法是什么？</li><li>这是什么类型的游戏？</li><li>目标玩家群体是谁？</li></ul>
          <p>或者直接描述你的游戏想法，我会帮你整理成完整的 GDD 文档。</p>
        </div>
        <span class="message-time">刚刚</span>
      </div>
    </div>`;
  lucide.createIcons();
}

let historyRoundCounter = 0;

function buildChatAttachmentsHtml(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  const items = attachments
    .map((att) => {
      if (!att || att.kind !== 'image' || !att.path) return '';
      const src = att.dataUrl || resolveAssetSrc(att.path);
      const name = att.name || att.path.split('/').pop() || '图片';
      return `<img class="chat-image-attachment" src="${escapeHtmlAttr(src)}" alt="${escapeHtmlAttr(name)}" title="${escapeHtmlAttr(att.path)}" loading="lazy" />`;
    })
    .filter(Boolean);
  if (items.length === 0) return '';
  return `<div class="chat-image-attachments">${items.join('')}</div>`;
}

function addChatMessage(
  role,
  content,
  sourceRefs = [],
  isError = false,
  retryText = null,
  toolCalls = null,
  agentMeta = null,
  attachments = null,
) {
  // tool 消息不直接渲染（作为工具步骤的数据源，历史回看时暂不重建工具步骤）
  if (role === 'tool') return;

  const messages = $('chatMessages');
  const empty = $('chatEmpty');
  if (empty) empty.style.display = 'none';
  const div = document.createElement('div');
  div.className = `chat-message ${role}`;
  if (role === 'assistant') {
    // 工具调用消息（assistant + tool_calls）：渲染为 thought-card + tool-steps-summary（历史回看）
    if (toolCalls && toolCalls.length > 0) {
      const roundIndex = `history-${historyRoundCounter++}`;
      // thought-card 仅当有思考文本时渲染
      const thoughtHtml = content
        ? buildThoughtCardHtml({ thought: content, thoughtDone: true }, roundIndex)
        : '';
      // 从 tool_calls 重建工具步骤（不依赖 tool 消息，因 tool_calls 本身含工具名+参数）
      const historyToolSteps = toolCalls.map((tc, idx) => {
        let args = {};
        try {
          args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch (_) {
          /* 兼容历史脏数据 */
        }
        return {
          id: `${roundIndex}-${idx}`,
          tool: tc.function?.name || '',
          args,
          done: true,
        };
      });
      const toolStepsHtml = buildRoundToolStepsHtml(historyToolSteps, false, roundIndex);
      const thinkingHtml = thoughtHtml + toolStepsHtml;
      if (!thinkingHtml) return; // 既无 thought 也无 tool 步骤，跳过
      div.innerHTML = `
      ${aiAvatarHtml()}
      <div class="message-content">
        <div class="message-speaker">灵感 GDD</div>
        <div class="message-thinking" style="display:flex;">${thinkingHtml}</div>
      </div>`;
      messages.appendChild(div);
      messages.scrollTop = messages.scrollHeight;
      lucide.createIcons();
      return;
    }

    const actionsHtml = isError
      ? `<button class="message-action-btn retry-btn"><i aria-hidden="true" data-lucide="refresh-cw" class="icon-12"></i><span>重试</span></button><button class="message-action-btn copy-btn"><i aria-hidden="true" data-lucide="copy" class="icon-12"></i><span>复制</span></button>`
      : `<button class="message-action-btn copy-btn"><i aria-hidden="true" data-lucide="copy" class="icon-12"></i><span>复制</span></button>`;
    // 多智能体讨论时间线回放（agent_meta 附带在最终 assistant 消息上）
    const historyTeamHtml = buildHistoryTeamPanelsHtml(agentMeta);
    div.innerHTML = `
      ${aiAvatarHtml()}
      <div class="message-content">
        <div class="message-speaker">灵感 GDD</div>
        <div class="message-bubble" style="${isError ? 'border-left:3px solid var(--color-error);' : ''}">
          ${historyTeamHtml ? `<div class="message-thinking" style="display:flex;">${historyTeamHtml}</div>` : ''}
          ${renderMarkdown(content)}
          ${
            sourceRefs.length > 0
              ? `
            <div class="message-source-refs">
              ${sourceRefs.map((ref) => `<span class="source-ref"><i aria-hidden="true" data-lucide="file-text" class="icon-12"></i>${escapeHtml(ref)}</span>`).join('')}
            </div>`
              : ''
          }
        </div>
        <div class="message-meta">
          <span class="message-time">刚刚</span>
          <div class="message-actions">${actionsHtml}</div>
        </div>
      </div>`;
  } else {
    const attachmentsHtml = buildChatAttachmentsHtml(attachments);
    const textHtml = content ? `<p>${escapeHtml(content)}</p>` : '';
    div.innerHTML = `
      <div class="message-avatar user">你</div>
      <div class="message-content">
        <div class="message-speaker">你</div>
        <div class="message-bubble user-image-bubble">${attachmentsHtml}${textHtml}</div>
        <span class="message-time">刚刚</span>
      </div>`;
  }
  messages.appendChild(div);
  const copyBtn = div.querySelector('.copy-btn');
  if (copyBtn) {
    copyBtn.setAttribute('data-raw', content);
    copyBtn.addEventListener('click', () => copyMessage(copyBtn));
  }
  const retryBtn = div.querySelector('.retry-btn');
  if (retryBtn && retryText) {
    retryBtn.addEventListener('click', () => {
      const prevUserMsg = div.previousElementSibling;
      if (
        prevUserMsg &&
        prevUserMsg.classList.contains('chat-message') &&
        prevUserMsg.classList.contains('user')
      ) {
        prevUserMsg.remove();
      }
      div.remove();
      sendMessage(retryText);
    });
  }
  messages.scrollTop = messages.scrollHeight;
  lucide.createIcons();
}

async function copyMessage(btn) {
  const raw = btn.getAttribute('data-raw') || '';
  try {
    await navigator.clipboard.writeText(raw);
    const span = btn.querySelector('span');
    const icon = btn.querySelector('i');
    if (span) span.textContent = '已复制';
    if (icon) icon.setAttribute('data-lucide', 'check');
    btn.classList.add('copied');
    lucide.createIcons();
    setTimeout(() => {
      if (span) span.textContent = '复制';
      if (icon) icon.setAttribute('data-lucide', 'copy');
      btn.classList.remove('copied');
      lucide.createIcons();
    }, 2000);
  } catch (e) {
    toast('复制失败', 'error');
  }
}

function addTypingIndicator() {
  const messages = $('chatMessages');
  // 防御：上一轮流式消息若因异常路径（如空回复未走收口逻辑）仍占用 #streamingMessage id，
  // 先摘除 id，避免出现重复 id 导致 $('streamingMessage') 命中旧消息、流式渲染写错容器
  const stale = $('streamingMessage');
  if (stale) stale.removeAttribute('id');
  const div = document.createElement('div');
  div.className = 'chat-message assistant';
  div.id = 'streamingMessage';
  div.innerHTML = `
    ${aiAvatarHtml()}
    <div class="message-content">
      <div class="message-speaker">灵感 GDD</div>
      <div class="message-thinking" style="display:flex;">
        <div class="thinking-indicator">
          <span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span>
        </div>
      </div>
      <div class="message-bubble"></div>
    </div>`;
  messages.appendChild(div);
  messages.scrollTop = messages.scrollHeight;
}

function removeTypingIndicator() {
  const el = $('typingIndicator');
  if (el) el.remove();
  const sm = $('streamingMessage');
  if (sm) sm.remove();
}

function scheduleRender() {
  _rafDirty = true;
  if (_rafPending) return;
  _rafPending = true;
  requestAnimationFrame(() => {
    _rafPending = false;
    if (!_rafDirty) return;
    _rafDirty = false;
    flushRender();
  });
}

function flushRender() {
  const streamingMsg = $('streamingMessage');
  if (!streamingMsg) return;
  const bubble = streamingMsg.querySelector('.message-bubble');
  let thinking = streamingMsg.querySelector('.message-thinking');

  // 智能吸底（修复流式/协作期间滚轮被拽回底部的问题）：
  // 渲染前记录用户是否已在底部附近（容差 80px）——是则渲染后跟随到底部，
  // 否则用户正在回看上文，不打扰。新内容增长会自然把"距底距离"拉大，
  // 当内容高度超过视口后 distanceToBottom 重新变小 → 自动恢复跟随。
  const messagesEl = $('chatMessages');
  const stickToBottom =
    !messagesEl || messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight <= 80;

  // 首次创建 .message-thinking 容器（addTypingIndicator 已创建，此处防御性兜底）
  if (!thinking) {
    bubble.insertAdjacentHTML(
      'beforebegin',
      '<div class="message-thinking" style="display:flex;"></div>',
    );
    thinking = streamingMsg.querySelector('.message-thinking');
  }

  // 增量同步各部分：只更新需要变化的节点，不整体重建 DOM
  // 这保证了入场动画（msgFadeIn / thoughtIn / toolStepIn）只在首次创建时播放
  syncReasoningCard(thinking);
  syncReactRounds(thinking);
  syncTeamPanels(thinking);
  syncThinkingIndicator(thinking);

  // thinking 容器显示状态
  const hasThinkingContent =
    reasoningContent ||
    reactRounds.length > 0 ||
    (!$('teamMeetingDockBody') && teamPanels.length > 0);
  thinking.style.display = hasThinkingContent ? 'flex' : 'none';

  // message-bubble 内容（保持原样重建，bubble 是简单容器无入场动画）
  const hasContent = fullResponse && fullResponse.length > 0;
  let contentInner = '';
  if (hasContent) {
    contentInner = renderMarkdown(fullResponse);
    if (!isStreamingDone) {
      contentInner += '<span class="streaming-cursor"></span>';
    }
  }
  if (bubble) {
    bubble.innerHTML = contentInner;
    streamingMsg.setAttribute('data-raw', fullResponse);
  }

  if (stickToBottom && messagesEl) {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
  lucide.createIcons();
}

/**
 * 增量同步 reasoning-card（全局兜底）：仅覆盖无 ReAct round 的场景（无工具单轮直答路径）。
 * 有 round 时推理模型深度推理按轮分块，由 syncRoundReasoningCard 渲染在各轮位置。
 * 首次创建时播放 thoughtIn 动画，后续只更新 body 文本
 */
function syncReasoningCard(thinking) {
  const card = thinking.querySelector(':scope > .reasoning-card:not([data-round])');

  if (!reasoningContent) {
    if (card) card.remove();
    return;
  }

  if (!card) {
    // 首次创建：插入到 thinking 最前面（兜底卡优先显示）
    thinking.insertAdjacentHTML('afterbegin', buildReasoningCardHtml(reasoningContent));
    return;
  }

  // 已存在：只更新 body 内容（保留折叠状态、不重置动画）
  const body = card.querySelector('.reasoning-card-body');
  const bodyHtml = isStreamingDone
    ? renderMarkdown(reasoningContent)
    : escapeHtml(reasoningContent) + '<span class="streaming-cursor"></span>';
  body.innerHTML = bodyHtml;
}

/**
 * 增量同步所有 ReAct Rounds 的 thought-card 和 tool-steps
 * 按 data-round 定位现有元素，新 round 才创建 DOM，老 round 只更新内容
 */
function syncReactRounds(thinking) {
  // 防御性清理：超出 round 数量的残留按轮 reasoning-card（正常不会发生）
  thinking.querySelectorAll(':scope > .reasoning-card[data-round]').forEach((el) => {
    if (parseInt(el.dataset.round || '0', 10) >= reactRounds.length) el.remove();
  });
  // 移除多余的 thought-card / tool-steps（防御性，正常不会发生）
  const allCards = thinking.querySelectorAll(':scope > .thought-card');
  if (allCards.length > reactRounds.length) {
    for (let i = reactRounds.length; i < allCards.length; i++) {
      const card = allCards[i];
      const round = parseInt(card.dataset.round || '0', 10);
      card.remove();
      const steps = thinking.querySelector(`:scope > .tool-steps[data-round="${round}"]`);
      if (steps) steps.remove();
      const summary = thinking.querySelector(`:scope > .tool-steps-summary[data-round="${round}"]`);
      if (summary) summary.remove();
    }
  }

  reactRounds.forEach((round, i) => {
    syncRoundReasoningCard(thinking, round, i);
    syncThoughtCard(thinking, round, i);
    syncToolSteps(thinking, round, i);
  });
}

/**
 * 增量同步单个 round 的 reasoning-card（推理模型该轮原生思考链）
 * 轮内顺序：reasoning-card → thought-card → tool-steps，随轮次位置穿插显示
 */
function syncRoundReasoningCard(thinking, round, roundIndex) {
  const card = thinking.querySelector(`:scope > .reasoning-card[data-round="${roundIndex}"]`);

  if (!round.reasoning) {
    if (card) card.remove();
    return;
  }

  if (!card) {
    // 新建：插到本轮 thought-card 之前（若已存在），否则追加到末尾
    const html = buildReasoningCardHtml(round.reasoning, roundIndex);
    if (!html) return;
    const thoughtCard = thinking.querySelector(
      `:scope > .thought-card[data-round="${roundIndex}"]`,
    );
    if (thoughtCard) thoughtCard.insertAdjacentHTML('beforebegin', html);
    else thinking.insertAdjacentHTML('beforeend', html);
  } else {
    // 已存在：只更新 body
    const body = card.querySelector('.reasoning-card-body');
    const bodyHtml =
      round.thoughtDone || round.reasoningDone || isStreamingDone
        ? renderMarkdown(round.reasoning)
        : escapeHtml(round.reasoning) + '<span class="streaming-cursor"></span>';
    body.innerHTML = bodyHtml;
  }
}

/**
 * 增量同步单个 thought-card
 */
function syncThoughtCard(thinking, round, roundIndex) {
  const card = thinking.querySelector(`:scope > .thought-card[data-round="${roundIndex}"]`);

  if (!round.thought) {
    if (card) card.remove();
    return;
  }

  if (!card) {
    // 新建：播放 thoughtIn 入场动画
    const html = buildThoughtCardHtml(round, roundIndex);
    if (html) thinking.insertAdjacentHTML('beforeend', html);
  } else {
    // 已存在：只更新 body
    const body = card.querySelector('.thought-card-body');
    const bodyHtml = round.thoughtDone
      ? renderMarkdown(round.thought)
      : escapeHtml(round.thought) + '<span class="streaming-cursor"></span>';
    body.innerHTML = bodyHtml;
  }
}

/**
 * 增量同步单个 round 的 tool-steps
 * 历史轮（summary 模式）：不更新内容（已固定），避免 toolStepIn 动画重置
 * 当前轮（展开模式）：按 step.id 增量同步，新 step 播放 toolStepIn，老 step 只更新 done 状态
 */
function syncToolSteps(thinking, round, roundIndex) {
  const roundTools = toolSteps.filter((s) => round.toolIds.includes(s.id));
  const stepsEl = thinking.querySelector(`:scope > .tool-steps[data-round="${roundIndex}"]`);
  const summaryEl = thinking.querySelector(
    `:scope > .tool-steps-summary[data-round="${roundIndex}"]`,
  );

  if (roundTools.length === 0) {
    if (stepsEl) stepsEl.remove();
    if (summaryEl) summaryEl.remove();
    return;
  }

  const isLastRound = roundIndex === reactRounds.length - 1;
  const isCurrentStreaming = isLastRound && !isStreamingDone;
  const shouldUseSummary = isStreamingDone || !isCurrentStreaming;

  if (shouldUseSummary) {
    // summary 模式（历史轮或 stream-done 后）
    if (!summaryEl) {
      // 从展开转为 summary（或新建）
      if (stepsEl) stepsEl.remove();
      const html = buildRoundToolStepsHtml(roundTools, isCurrentStreaming, roundIndex);
      if (html) thinking.insertAdjacentHTML('beforeend', html);
    }
    // summary 模式下不更新内容（已固定，避免动画重置）
  } else {
    // 展开模式（当前轮流式中）：按 step.id 增量同步
    if (!stepsEl) {
      // 新建
      if (summaryEl) summaryEl.remove();
      const html = buildRoundToolStepsHtml(roundTools, isCurrentStreaming, roundIndex);
      if (html) thinking.insertAdjacentHTML('beforeend', html);
    } else {
      // 按 step.id 增量同步：新 step 创建播放 toolStepIn，老 step 只更新 done 状态
      syncToolStepItems(stepsEl, roundTools);
    }
  }
}

/**
 * 按 step.id 增量同步 tool-step 子元素
 * 新 step 创建时播放 toolStepIn，已存在 step 只更新 done 状态和 icon，不重建 DOM
 */
function syncToolStepItems(stepsEl, roundTools) {
  const existingMap = new Map(Array.from(stepsEl.children).map((el) => [el.dataset.stepId, el]));

  // 按 roundTools 顺序同步
  let cursor = null;
  for (const step of roundTools) {
    let el = existingMap.get(step.id);
    if (!el) {
      // 新建 step（播放 toolStepIn）
      const wrapper = document.createElement('div');
      wrapper.innerHTML = renderSingleStep(step);
      el = wrapper.firstElementChild;
      if (cursor) cursor.after(el);
      else stepsEl.prepend(el);
    } else {
      // 已存在：只更新 done 状态相关内容，不重建 DOM（避免动画重置）
      const doneClass = step.done ? ' tool-step--done' : '';
      el.className = `tool-step${doneClass}`;
      // 同步 label / target：工具完成后文案要从"正在修改文档"切换为"修改了文档《xxx》"，
      // target 依赖 tool_call 阶段带回的完整 args / skillName，这里一并刷新
      const { label, target } = getToolLabel(step.tool, step.args, step.done, step.skillName);
      const labelEl = el.querySelector('.tool-step-label');
      if (labelEl) labelEl.textContent = label;
      let targetEl = el.querySelector('.tool-step-target');
      if (target) {
        if (!targetEl) {
          targetEl = document.createElement('span');
          targetEl.className = 'tool-step-target';
          if (labelEl) labelEl.after(targetEl);
        }
        targetEl.textContent = target;
      } else if (targetEl) {
        targetEl.remove();
      }
      const iconEl = el.querySelector('.tool-step-icon');
      if (iconEl) {
        if (step.done) {
          const iconName = getToolIcon(step.tool);
          iconEl.innerHTML = `<i aria-hidden="true" data-lucide="${iconName}" class="tool-step-done-icon"></i>`;
        } else {
          iconEl.innerHTML = '<span class="spinner"></span>';
        }
      }
      // 如果位置不对（cursor 后面不是它），调整顺序
      const expectedNext = cursor ? cursor.nextElementSibling : stepsEl.firstElementChild;
      if (el !== expectedNext) {
        if (cursor) cursor.after(el);
        else stepsEl.prepend(el);
      }
    }
    cursor = el;
    existingMap.delete(step.id);
  }

  // 移除多余 step（roundTools 中已不存在的）
  for (const el of existingMap.values()) {
    el.remove();
  }
}

/**
 * 增量同步等待指示器（跳点）
 */
function syncThinkingIndicator(thinking) {
  const indicator = thinking.querySelector(':scope > .thinking-indicator');
  const shouldShow =
    reactRounds.length === 0 &&
    !reasoningContent &&
    (teamPanels.length === 0 || !!$('teamMeetingDockBody')) &&
    !isStreamingDone &&
    !fullResponse;

  if (shouldShow) {
    if (!indicator) {
      thinking.insertAdjacentHTML(
        'beforeend',
        '<div class="thinking-indicator"><span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span></div>',
      );
    }
  } else {
    if (indicator) indicator.remove();
  }
}

/**
 * 构建 reasoning-card HTML（推理模型原生思考链）
 * 与 thought-card 视觉区分：冷紫蓝色调 + flask-conical 图标
 * @param text 思考链文本（全局兜底卡传 reasoningContent，按轮卡传 round.reasoning）
 * @param roundIndex 非空时构建按轮卡片（带 data-round 供增量同步定位）
 * 折叠状态从 DOM 读取（避免 flushRender 重建时丢失用户展开状态）
 */
function buildReasoningCardHtml(text, roundIndex = null) {
  if (!text) return '';

  // 读取当前 DOM 的展开状态（限定在 streamingMessage 内）
  const streamingMsg = $('streamingMessage');
  const selector =
    roundIndex === null
      ? '.reasoning-card:not([data-round])'
      : `.reasoning-card[data-round="${roundIndex}"]`;
  const existingCard = streamingMsg?.querySelector(selector);
  const isExpanded = existingCard && !existingCard.classList.contains('collapsed');
  const collapsedClass = isExpanded ? '' : 'collapsed';
  const toggleText = isExpanded ? '收起 ▴' : '展开全部 ▾';
  const roundAttr = roundIndex === null ? '' : ` data-round="${roundIndex}"`;

  // 流式中纯文本 + cursor，完成后 markdown 渲染
  const bodyHtml = isStreamingDone
    ? renderMarkdown(text)
    : escapeHtml(text) + '<span class="streaming-cursor"></span>';

  return `<div class="reasoning-card ${collapsedClass}"${roundAttr}>
      <div class="reasoning-card-header">
        <i aria-hidden="true" data-lucide="flask-conical" class="icon-14"></i>
        <span>深度推理</span>
      </div>
      <div class="reasoning-card-body">${bodyHtml}</div>
      <span class="reasoning-card-toggle" onclick="this.closest('.reasoning-card').classList.toggle('collapsed');this.textContent = this.closest('.reasoning-card').classList.contains('collapsed') ? '展开全部 ▾' : '收起 ▴';">${toggleText}</span>
    </div>`;
}

/**
 * 构建 thought-card HTML
 * 折叠状态从 DOM 读取（避免 flushRender 重建时丢失用户展开状态）
 */
function buildThoughtCardHtml(round, roundIndex) {
  if (!round.thought) return '';

  // 读取当前 DOM 的展开状态（限定在 streamingMessage 内，避免与历史消息的 thought-card 冲突）
  const streamingMsg = $('streamingMessage');
  const existingCard = streamingMsg?.querySelector(`.thought-card[data-round="${roundIndex}"]`);
  const isExpanded = existingCard && !existingCard.classList.contains('collapsed');
  const collapsedClass = isExpanded ? '' : 'collapsed';
  const toggleText = isExpanded ? '收起 ▴' : '展开全部 ▾';

  // 流式中纯文本（避免不完整 markdown 渲染出错），完成后 markdown 渲染
  const bodyHtml = round.thoughtDone
    ? renderMarkdown(round.thought)
    : escapeHtml(round.thought) + '<span class="streaming-cursor"></span>';

  return `<div class="thought-card ${collapsedClass}" data-round="${roundIndex}">
      <div class="thought-card-header">
        <i data-lucide="brain" class="icon-14"></i>
        <span>思考</span>
      </div>
      <div class="thought-card-body">${bodyHtml}</div>
      <span class="thought-card-toggle" onclick="toggleThoughtCard(this)">${toggleText}</span>
    </div>`;
}

/** thought-card 展开/折叠切换（inline onclick 调用） */
function toggleThoughtCard(toggleEl) {
  const card = toggleEl.parentElement;
  card.classList.toggle('collapsed');
  toggleEl.textContent = card.classList.contains('collapsed') ? '展开全部 ▾' : '收起 ▴';
}

// ============================================================================
// 多智能体协作面板（讨论时间线）
// 数据源：chat.js 的 teamPanels（chat:team-update 事件驱动），
// 历史回放走 buildHistoryTeamPanelsHtml（agent_meta JSON），两者共用消息卡片构建。
// ============================================================================

function resolveTeamEvidenceDocument(source) {
  const normalize = (value) =>
    String(value || '')
      .toLowerCase()
      .replace(/[\s:：·《》「」\[\]()_—\-/\\]/g, '');
  const needle = normalize(source);
  if (!needle || needle.length < 2) return null;
  return (state.documents || [])
    .filter((doc) => doc.project_id === state.currentProjectId)
    .find((doc) => {
      const title = normalize(doc.title);
      return title === needle || title.includes(needle) || needle.includes(title);
    });
}

function focusTeamMessage(button, event) {
  event?.stopPropagation();
  const replyId = button?.dataset?.replyId;
  if (!replyId) return;
  const panel = button.closest('.team-panel');
  const target = panel?.querySelector(`.team-msg[data-msg-id="${CSS.escape(replyId)}"]`);
  if (!target) {
    toast('原发言不在当前记录中', 'info');
    return;
  }
  const transcript = target.closest('.team-transcript-shell');
  if (transcript && !transcript.open) transcript.open = true;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.focus({ preventScroll: true });
  target.classList.remove('team-msg--located');
  requestAnimationFrame(() => target.classList.add('team-msg--located'));
  setTimeout(() => target.classList.remove('team-msg--located'), 1800);
}

async function openTeamEvidenceSource(button, event) {
  event?.stopPropagation();
  const source = button?.dataset?.source || '';
  const doc = resolveTeamEvidenceDocument(source);
  if (!doc) {
    toast('该依据未匹配到当前项目文档', 'info');
    return;
  }
  closeTeamMeetingDock();
  await selectDocument(doc.id);
}

window.focusTeamMessage = focusTeamMessage;
window.openTeamEvidenceSource = openTeamEvidenceSource;

/** 占位卡 pending 态正文：草稿流式优先，否则展示工具活动状态（toolStatus 变化需原地刷新） */
function buildTeamMsgPendingBodyHtml(m) {
  if (m.draftContent) {
    return `<p class="team-msg-draft">${escapeHtml(m.draftContent)}<span class="team-msg-caret" aria-hidden="true"></span></p>`;
  }
  const activity = m.toolStatus ? getToolLabel(m.toolStatus, {}, false) : null;
  return activity
    ? `<span class="team-msg-activity"><span class="team-msg-activity__dots"><span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span></span>${escapeHtml(activity.label)}…</span>`
    : `<div class="thinking-indicator"><span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span></div>`;
}

/** 单条专家发言卡（pending = 发言中占位；moderator = 主持人/用户插话） */
function buildTeamMessageHtml(m, transcript = []) {
  const isModerator = m.role === 'moderator';
  const icon = m.icon || 'user-round';
  const roundBadge = m.round ? `<span class="team-msg-round">第${m.round}轮</span>` : '';
  const sysBadge = m.role === 'system' ? '<span class="team-msg-sys">系统</span>' : '';
  const replyTarget = m.replyToMessageId
    ? transcript.find((candidate) => candidate.id === m.replyToMessageId)
    : null;
  const replyHtml = replyTarget
    ? `<button type="button" class="team-msg-reply" data-reply-id="${escapeHtmlAttr(replyTarget.id)}" onclick="focusTeamMessage(this,event)" title="定位原发言"><i aria-hidden="true" data-lucide="corner-up-left" class="icon-11"></i>回应 ${escapeHtml(replyTarget.agentName)}</button>`
    : '';
  const evidence = Array.isArray(m.evidence) ? m.evidence.filter(Boolean).slice(0, 5) : [];
  const evidenceItems = evidence
    .map((source) => {
      const matchedDoc = resolveTeamEvidenceDocument(source);
      return matchedDoc
        ? `<button type="button" class="team-evidence-source team-evidence-source--document" data-source="${escapeHtmlAttr(source)}" onclick="openTeamEvidenceSource(this,event)" title="打开项目文档 ${escapeHtmlAttr(matchedDoc.title)}"><i aria-hidden="true" data-lucide="file-text" class="icon-11"></i>${escapeHtml(source)}</button>`
        : `<span class="team-evidence-source" title="背景材料或外部来源"><i aria-hidden="true" data-lucide="link" class="icon-11"></i>${escapeHtml(source)}</span>`;
    })
    .join('');
  const evidenceHtml = evidence.length
    ? `<details class="team-msg-evidence" onclick="event.stopPropagation()"><summary><i aria-hidden="true" data-lucide="book-open-check" class="icon-11"></i>依据 ${evidence.length}</summary><div class="team-evidence-list">${evidenceItems}</div></details>`
    : !m.pending && m.role === 'expert'
      ? '<span class="team-msg-no-evidence"><i aria-hidden="true" data-lucide="circle-dashed" class="icon-11"></i>未声明依据</span>'
      : '';
  const contextHtml =
    replyHtml || evidenceHtml
      ? `<div class="team-msg-context">${replyHtml}${evidenceHtml}</div>`
      : '';
  let bodyHtml;
  if (m.pending) {
    bodyHtml = buildTeamMsgPendingBodyHtml(m);
  } else if (m.role === 'system') {
    bodyHtml = `<p class="team-msg-sys-text">${escapeHtml(m.content)}</p>`;
  } else if (isModerator) {
    // 主持人插话/引导：用户原文纯文本展示 + 种类徽标（按内容前缀推导，历史回放同样生效）
    const isGuidance = (m.content || '').startsWith('【引导新议题】');
    const kindBadge = `<span class="team-msg-kind">${isGuidance ? '引导' : '插话'}</span>`;
    const body = isGuidance ? (m.content || '').replace(/^【引导新议题】/, '') : m.content || '';
    bodyHtml = `<p class="team-msg-mod-text">${kindBadge}${escapeHtml(body)}</p>`;
  } else {
    bodyHtml = renderMarkdown(m.content);
  }
  if (!m.pending && m.role === 'expert' && (m.content || '').length > 2000) {
    bodyHtml = '<p>' + escapeHtml(m.content.slice(0, 320)) + '…</p><details class="team-msg-full"><summary>展开完整发言（' + m.content.length + ' 字符）</summary>' + bodyHtml + '</details>';
  }
  const depth = Math.min(3, Math.max(0, Number(m.responseDepth) || 0));
  return `<article class="team-msg${m.pending ? ' team-msg--pending' : ''}${m.role === 'system' ? ' team-msg--system' : ''}${isModerator ? ' team-msg--moderator' : ''}${m.replyToMessageId ? ' team-msg--reply' : ''}" data-msg-id="${escapeHtml(m.id)}" tabindex="-1" style="--thread-depth:${depth}">
    <div class="team-msg-header">
      <i aria-hidden="true" data-lucide="${icon}" class="icon-14"></i>
      <span class="team-msg-name">${escapeHtml(m.agentName)}</span>
      ${roundBadge}
      ${sysBadge}
    </div>
    ${contextHtml}
    <div class="team-msg-body">${bodyHtml}</div>
  </article>`;
}

/** 会议驾驶舱抬头：主题是第一层，运行状态与模式为第二层。 */
function buildTeamPanelHeaderHtml(panel) {
  const kindLabels = { roundtable: '专家圆桌', playtest: '玩家群像试玩', spawn: '专家派发' };
  const kindLabel = kindLabels[panel.kind] || '专家派发';
  const phase = panel.cancelled
    ? '已停止'
    : panel.minutesPending
      ? '整理结论'
      : panel.done
        ? '已结束'
        : panel.currentRound
          ? '讨论中'
          : '准备中';
  const roundText = panel.currentRound
    ? panel.currentRound > panel.rounds
      ? `第 ${panel.currentRound} 轮 · 加时`
      : `第 ${panel.currentRound}/${panel.rounds} 轮`
    : `计划 ${panel.rounds || 1} 轮`;
  const messageCount = (panel.messages || []).filter((message) => !message.pending).length;
  return `<header class="team-panel-header">
    <div class="team-panel-eyebrow">
      <span class="team-panel-kind"><i aria-hidden="true" data-lucide="users-round" class="icon-12"></i>${kindLabel}</span>
      ${panel.responseMode === 'live' ? '<span class="team-panel-mode">实时回应</span>' : ''}
      <span class="team-panel-phase${panel.done ? ' is-done' : ''}"><span class="team-panel-live__dot"></span>${phase}</span>
    </div>
    <h2 class="team-panel-topic">${escapeHtml(panel.topic || '未命名议题')}</h2>
    <div class="team-panel-meta"><span>${roundText}</span><span>${messageCount} 条记录</span>${panel.activityText && !panel.done ? `<strong>${escapeHtml(panel.activityText)}</strong>` : ''}</div>
  </header>`;
}

function buildTeamParticipantsHtml(panel) {
  const experts = Array.isArray(panel.experts) ? panel.experts : [];
  if (experts.length === 0) return '';
  const statusLabels = {
    waiting: '等待',
    queued: '排队',
    thinking: '思考',
    researching: '取证',
    speaking: '发言',
    complete: '完成',
  };
  const items = experts
    .map((expert) => {
      const state = panel.participantStates?.[expert.id] || {
        ...expert,
        status: panel.done ? 'complete' : 'waiting',
        detail: panel.done ? '会议已结束' : '等待开始',
      };
      const status = statusLabels[state.status] ? state.status : 'waiting';
      // 专家模型徽标：session.experts 带 provider/model 时显示（技能绑定或会议级覆盖，
      // 主模型参会不带字段则不显示；历史回放复用同一路径）
      const modelBadge = expert.provider
        ? `<span class="team-participant-model" title="该专家的参会模型（供应商/模型名）">${escapeHtml(expert.model ? `${expert.provider}/${expert.model}` : expert.provider)}</span>`
        : '';
      return `<li class="team-participant team-participant--${status}" title="${escapeHtmlAttr(state.detail || statusLabels[status])}">
        <span class="team-participant-icon"><i aria-hidden="true" data-lucide="${escapeHtmlAttr(expert.icon || 'user-round')}" class="icon-13"></i></span>
        <span class="team-participant-copy"><strong>${escapeHtml(expert.name)}${modelBadge}</strong><small>${statusLabels[status]}</small></span>
      </li>`;
    })
    .join('');
  return `<section class="team-participants" aria-label="参会者状态"><div class="team-section-label">参会者</div><ul>${items}</ul></section>`;
}

/** 会议调度审计：展示统一快照、专家简报边界与发言落板方式。 */
function buildTeamAuditHtml(panel) {
  const entries = panel.auditLog || [];
  if (entries.length === 0) return '';
  const outcomeLabels = {
    posted: '正式发言已提交',
    fallback: '最终回答兜底上板',
    failed: '发言失败',
    skipped: '因上限跳过',
  };
  const rows = entries.map((entry) => {
    if (entry.event === 'host_action') {
      const actionLabels = {
        schedule: '安排回应',
        start: '开始回应',
        skip_duplicate: '停止重复传播',
        stop_depth: '达到讨论深度',
        stop_budget: '达到会议预算',
      };
      const actor = entry.agentName ? `${escapeHtml(entry.agentName)} · ` : '';
      return `<li class="team-audit-host">主持调度：${actor}${escapeHtml(actionLabels[entry.action] || '调整议程')}${entry.reason ? ` · ${escapeHtml(entry.reason)}` : ''}</li>`;
    }
    if (entry.event === 'round_snapshot') {
      return `<li>第 ${entry.round} 轮冻结快照：${entry.messageCount || 0} 条会议消息 · ${entry.elapsedMs || 0}ms</li>`;
    }
    if (entry.event === 'expert_brief') {
      return `<li>${escapeHtml(entry.agentName)}收到统一快照：游标 ${entry.cursor || 0}，板上 ${entry.messageCount || 0} 条</li>`;
    }
    if (entry.event === 'expert_tool') {
      const phase =
        entry.toolPhase === 'complete' ? (entry.success === false ? '失败' : '完成') : '开始';
      const args =
        entry.toolArguments && entry.toolArguments !== '{}'
          ? ` · 参数 ${escapeHtml(entry.toolArguments)}`
          : '';
      const result = entry.toolResult ? ` · 结果 ${escapeHtml(entry.toolResult)}` : '';
      return `<li>${escapeHtml(entry.agentName)}：${escapeHtml(entry.toolName || '工具')} ${phase}${args}${result}</li>`;
    }
    const duration = Number.isFinite(entry.durationMs) ? ` · ${entry.durationMs}ms` : '';
    return `<li>${escapeHtml(entry.agentName)}：${escapeHtml(outcomeLabels[entry.outcome] || entry.outcome || '已结束')}${duration}</li>`;
  });
  return `<details class="team-audit" onclick="event.stopPropagation()" onkeydown="event.stopPropagation()"><summary><i aria-hidden="true" data-lucide="list-checks" class="icon-12"></i>过程审计 · ${entries.length} 条</summary><ol>${rows.join('')}</ol></details>`;
}

function buildTeamHostStatusHtml(panel) {
  if (!panel.hostActionText || panel.responseMode !== 'live') return '';
  return `<div class="team-host-status" role="status"><i aria-hidden="true" data-lucide="waypoints" class="icon-13"></i><span>主持</span><strong>${escapeHtml(panel.hostActionText)}</strong></div>`;
}

/** 实时面板：结果在记录之前，完整发言由独立 details 收起。 */
function buildTeamPanelHtml(panel) {
  const cancelledClass = panel.cancelled ? ' team-panel--cancelled' : '';
  return `<section class="team-panel${cancelledClass}" data-session-id="${escapeHtml(panel.sessionId)}" aria-label="${escapeHtmlAttr(panel.topic || '会议')}">
    ${buildTeamPanelHeaderHtml(panel)}
    ${buildTeamParticipantsHtml(panel)}
    ${buildTeamHostStatusHtml(panel)}
    <div class="team-result-slot"></div>
    <details class="team-transcript-shell" open onclick="event.stopPropagation()">
      <summary><span>讨论记录</span><small>${panel.messages.length} 条</small></summary>
      <div class="team-panel-body"></div>
    </details>
    ${buildTeamAuditHtml(panel)}
  </section>`;
}

/** 历史回放：agent_meta（JSON 数组）→ 静态面板 HTML（无占位、无动画） */
function buildHistoryTeamPanelsHtml(agentMeta) {
  if (!agentMeta) return '';
  let sessions;
  try {
    sessions = JSON.parse(agentMeta);
  } catch (_) {
    return '';
  }
  if (!Array.isArray(sessions) || sessions.length === 0) return '';
  return sessions
    .map((s) => {
      if (!s || !Array.isArray(s.transcript)) return '';
      const panel = {
        kind: s.kind,
        topic: s.topic,
        rounds: s.rounds,
        responseMode: s.responseMode || 'rounds',
        currentRound: s.rounds,
        done: true,
        cancelled: s.status === 'cancelled',
        auditLog: Array.isArray(s.auditTrail) ? s.auditTrail : [],
        experts: Array.isArray(s.experts) ? s.experts : [],
        messages: s.transcript,
      };
      const messages = s.transcript.map((m) => ({ ...m, pending: false }));
      // 历史纪要可补沉淀（UX 裁决）：把快照注册为"历史伪面板"（done=true 防状态条误报），
      // 纪要卡以 live 模式渲染 → 保存按钮可用，save 函数经 teamPanels 定位零改动
      if (s.minutes && s.id) {
        const existing = teamPanels.find((p) => p.sessionId === s.id);
        if (!existing) {
          teamPanels.push({
            sessionId: s.id,
            kind: s.kind,
            topic: s.topic,
            rounds: s.rounds,
            responseMode: panel.responseMode,
            currentRound: s.rounds,
            done: true,
            cancelled: panel.cancelled,
            messages,
            auditLog: panel.auditLog,
            experts: panel.experts,
            participantStates: Object.fromEntries(
              panel.experts.map((expert) => [
                expert.id,
                { ...expert, status: 'complete', detail: '会议已结束' },
              ]),
            ),
            hostActionText: '',
            minutes: s.minutes,
          });
        }
      }
      // 有纪要的伪面板已在 teamPanels 中，live 渲染（含保存按钮）；无纪要保持只读
      const minutesHtml = s.minutes
        ? buildTeamMinutesHtml({ sessionId: s.id, topic: s.topic, minutes: s.minutes }, true)
        : '';
      const historyClass = `team-panel--history${panel.cancelled ? ' team-panel--cancelled' : ''}`;
      return `<section class="team-panel ${historyClass}" data-session-id="${escapeHtml(s.id || '')}" aria-label="${escapeHtmlAttr(s.topic || '会议回放')}">
        ${buildTeamPanelHeaderHtml(panel)}
        ${buildTeamParticipantsHtml(panel)}
        ${buildTeamHostStatusHtml(panel)}
        <div class="team-result-slot">${minutesHtml}</div>
        <details class="team-transcript-shell" onclick="event.stopPropagation()">
          <summary><span>讨论记录</span><small>${messages.length} 条</small></summary>
          <div class="team-panel-body">${messages.map((message) => buildTeamMessageHtml(message, messages)).join('')}</div>
        </details>
        ${buildTeamAuditHtml(panel)}
      </section>`;
    })
    .join('');
}

/**
 * 增量同步团队面板（仅流式消息内）。
 * 按 data-session-id 定位面板、data-msg-id 定位发言卡：新面板/新卡才创建 DOM，
 * 占位卡完成时只填充内容（保留入场动画、不重建）。
 */
function syncTeamPanels(thinking) {
  const dockBody = $('teamMeetingDockBody');
  const host = dockBody || thinking;
  // 防御性清理：状态里已不存在的面板移除
  host.querySelectorAll(':scope > .team-panel').forEach((el) => {
    if (!teamPanels.find((p) => p.sessionId === el.dataset.sessionId)) el.remove();
  });

  teamPanels.forEach((panel) => {
    let panelEl = host.querySelector(
      `:scope > .team-panel[data-session-id="${CSS.escape(panel.sessionId)}"]`,
    );
    if (!panelEl) {
      host.insertAdjacentHTML('beforeend', buildTeamPanelHtml(panel));
      panelEl = host.querySelector(
        `:scope > .team-panel[data-session-id="${CSS.escape(panel.sessionId)}"]`,
      );
      if (!panelEl) return;
    }

    const headerEl = panelEl.querySelector(':scope > .team-panel-header');
    if (headerEl) headerEl.outerHTML = buildTeamPanelHeaderHtml(panel);
    const participantsHtml = buildTeamParticipantsHtml(panel);
    const participantsEl = panelEl.querySelector(':scope > .team-participants');
    if (participantsHtml) {
      if (participantsEl) participantsEl.outerHTML = participantsHtml;
      else
        panelEl
          .querySelector('.team-panel-header')
          ?.insertAdjacentHTML('afterend', participantsHtml);
    } else if (participantsEl) {
      participantsEl.remove();
    }
    panelEl.classList.toggle('team-panel--cancelled', !!panel.cancelled);

    const transcriptSummary = panelEl.querySelector('.team-transcript-shell > summary small');
    if (transcriptSummary) transcriptSummary.textContent = `${panel.messages.length} 条`;
    const transcriptShell = panelEl.querySelector('.team-transcript-shell');
    if (panel.done && transcriptShell && !transcriptShell.dataset.autoCollapsed) {
      transcriptShell.open = false;
      transcriptShell.dataset.autoCollapsed = 'true';
    }

    const auditHtml = buildTeamAuditHtml(panel);
    const auditEl = panelEl.querySelector(':scope > .team-audit');
    if (auditHtml) {
      if (auditEl) auditEl.outerHTML = auditHtml;
      else panelEl.insertAdjacentHTML('beforeend', auditHtml);
    } else if (auditEl) {
      auditEl.remove();
    }

    const hostStatusHtml = buildTeamHostStatusHtml(panel);
    const hostStatusEl = panelEl.querySelector(':scope > .team-host-status');
    if (hostStatusHtml) {
      if (hostStatusEl) hostStatusEl.outerHTML = hostStatusHtml;
      else
        panelEl
          .querySelector('.team-result-slot, .team-transcript-shell')
          ?.insertAdjacentHTML('beforebegin', hostStatusHtml);
    } else if (hostStatusEl) {
      hostStatusEl.remove();
    }

    // 发言卡增量同步
    const body = panelEl.querySelector('.team-panel-body');
    if (!body) return;
    body.querySelectorAll(':scope > .team-msg').forEach((el) => {
      if (!panel.messages.find((m) => m.id === el.dataset.msgId)) el.remove();
    });
    panel.messages.forEach((m) => {
      let cardEl = body.querySelector(`:scope > .team-msg[data-msg-id="${CSS.escape(m.id)}"]`);
      if (!cardEl) {
        body.insertAdjacentHTML('beforeend', buildTeamMessageHtml(m, panel.messages));
        cardEl = body.querySelector(`:scope > .team-msg[data-msg-id="${CSS.escape(m.id)}"]`);
        return;
      }
      if (!m.pending && cardEl.classList.contains('team-msg--pending')) {
        // 占位卡 → 完成卡：整体替换，确保回应关系和证据来源一并出现。
        cardEl.outerHTML = buildTeamMessageHtml(m, panel.messages);
      } else if (m.pending) {
        // 占位卡原地刷新：草稿流式增长 + 工具活动状态（toolStatus）变化都要反馈，
        // 否则专家换工具后文案会冻结在创建时的第一条（如永远"正在读取文档"）
        const cardBody = cardEl.querySelector('.team-msg-body');
        if (cardBody) {
          const bodyHtml = buildTeamMsgPendingBodyHtml(m);
          if (cardBody.innerHTML !== bodyHtml) cardBody.innerHTML = bodyHtml;
        }
      }
    });

    syncTeamMinutes(panelEl, panel, true);
  });

  const activePanel = [...teamPanels].reverse().find((panel) => !panel.done);
  const visiblePanel = activePanel || teamPanels[teamPanels.length - 1];
  const dockTitle = $('teamMeetingDockTitle');
  const dockSubtitle = $('teamMeetingDockSubtitle');
  const stopButton = $('teamMeetingStopBtn');
  if (dockTitle) dockTitle.textContent = visiblePanel?.topic || '会议驾驶舱';
  if (dockSubtitle) {
    dockSubtitle.textContent = activePanel
      ? activePanel.activityText || '会议进行中'
      : visiblePanel
        ? visiblePanel.cancelled
          ? '会议已停止'
          : '结论已生成'
        : '等待会议开始';
  }
  if (stopButton) stopButton.hidden = !activePanel;

  syncTeamStatusBar();
}

/**
 * 「圆桌进行中」常驻状态条（输入区上方，滚动到任何位置都可见）。
 * 显示最新会议：进行中展示活动与停止按钮，结束后保留查看入口，直到下一次发送或切换会话。
 * 超过 90s 无任何事件 → 显示"仍在运行（长任务），可点停止"防卡死焦虑。
 */
function syncTeamStatusBar() {
  const bar = $('teamStatusBar');
  if (!bar) return;
  const active = teamPanels.filter((p) => !p.done);
  // 卡顿兜底计时器：有活跃面板时每 5s 重算（90s 无事件 → 状态条切"仍在运行"提示）；
  // 无活跃面板时停表。事件驱动的刷新照常走 flushRender。
  if (active.length > 0 && !syncTeamStatusBar._timer) {
    syncTeamStatusBar._timer = setInterval(() => {
      if (!teamPanels.some((p) => !p.done)) {
        clearInterval(syncTeamStatusBar._timer);
        syncTeamStatusBar._timer = null;
        return;
      }
      syncTeamStatusBar();
    }, 5000);
  }
  if (teamPanels.length === 0) {
    if (bar.style.display !== 'none') bar.style.display = 'none';
    return;
  }
  // 活跃会议优先，否则保留最后一场已结束会议的查看入口。
  const panel = active[active.length - 1] || teamPanels[teamPanels.length - 1];
  const isDone = !!panel.done;
  const idleMs = panel.lastActivityAt ? Date.now() - panel.lastActivityAt : 0;
  const stalled = !isDone && idleMs > 90000;
  const kindLabel = panel.kind === 'playtest' ? '玩家试玩推演' : '专家圆桌';
  const progress =
    panel.rounds > 1 && panel.currentRound ? ` · 第 ${panel.currentRound}/${panel.rounds} 轮` : '';
  const activity = isDone ? '讨论与会议过程已生成' : panel.activityText || '运行中';
  const staleHint = stalled ? ' · 已较长时间无新进展（长任务正常，可点停止终止）' : '';
  const stateIcon = isDone
    ? '<i aria-hidden="true" data-lucide="circle-check" class="team-status-bar__done icon-14"></i>'
    : '<span class="team-status-bar__spinner"></span>';
  const stopButton = isDone
    ? ''
    : `<button type="button" class="team-status-bar__stop" onclick="cancelGeneration()" title="停止生成">
        <i aria-hidden="true" data-lucide="square" class="icon-12"></i>停止
      </button>`;
  const html = `<div class="team-status-bar__inner${stalled ? ' team-status-bar__inner--stalled' : ''}">
    ${stateIcon}
    <span class="team-status-bar__kind">${kindLabel}${isDone ? '已结束' : '进行中'}</span>
    <span class="team-status-bar__activity">${escapeHtml(activity)}${progress}${staleHint}</span>
    <button type="button" class="team-status-bar__view" onclick="openTeamMeetingDock()" title="查看实时会议">
      <i aria-hidden="true" data-lucide="panel-right-open" class="icon-12"></i>查看
    </button>
    ${stopButton}
  </div>`;
  if (bar.dataset.sig !== `${panel.sessionId}:${activity}:${stalled}:${isDone}`) {
    bar.innerHTML = html;
    bar.dataset.sig = `${panel.sessionId}:${activity}:${stalled}:${isDone}`;
    lucide.createIcons();
  }
  bar.style.display = '';
}

/**
 * 圆桌结论（共识/分歧/待验证/行动建议 + 沉淀按钮）。
 * 状态变化少（占位 → 纪要 → 按钮置灰），按签名重建整卡，避免复杂的局部同步。
 * @param live 实时面板（有保存按钮）；历史回放为只读
 */
function buildTeamMinutesHtml(panel, live) {
  if (!panel.minutes && !panel.minutesPending) return '';
  const sig = `${panel.minutes ? 'm' : ''}${panel.minutesSavedDoc ? 'd' : ''}${
    panel.minutesSavedMemory ? 'y' : ''
  }${panel.minutesPending ? 'p' : ''}`;
  const m = panel.minutes;
  let bodyHtml;
  if (!m) {
    bodyHtml = `<div class="team-minutes-pending"><div class="thinking-indicator"><span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span></div><span>正在提炼会议纪要…</span></div>`;
  } else {
    const section = (icon, label, items) => {
      const list = items.length
        ? `<ul class="team-minutes-list">${items.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>`
        : '<p class="team-minutes-empty">无</p>';
      return `<section class="team-minutes-section"><div class="team-minutes-row"><i aria-hidden="true" data-lucide="${icon}" class="icon-12"></i><span class="team-minutes-label">${label}</span></div>${list}</section>`;
    };
    bodyHtml = `<div class="team-minutes-grid">${section(
      'check-circle',
      '共识',
      m.consensus || [],
    )}${section('split', '分歧', m.disagreements || [])}${section(
      'circle-help',
      '待验证',
      m.openQuestions || [],
    )}${section('arrow-right', '行动建议', m.actionItems || [])}</div>`;
  }
  const actions =
    live && m
      ? `<div class="team-minutes-actions">
          <button type="button" class="btn-secondary-sm"${panel.minutesSavedDoc ? ' disabled' : ''} onclick="saveTeamMinutesAsDoc('${escapeHtml(panel.sessionId)}')">保存为文档</button>
          <button type="button" class="btn-secondary-sm"${panel.minutesSavedMemory ? ' disabled' : ''} onclick="saveTeamMinutesToMemory('${escapeHtml(panel.sessionId)}')">存入记忆</button>
        </div>`
      : '';
  return `<div class="team-minutes" data-sig="${sig}">
    <div class="team-minutes-header">
      <i aria-hidden="true" data-lucide="clipboard-list" class="icon-14"></i>
      <span>会议结论</span>
    </div>
    ${bodyHtml}
    ${actions}
  </div>`;
}

function syncTeamMinutes(panelEl, panel, live) {
  const slot = panelEl.querySelector(':scope > .team-result-slot');
  if (!slot) return;
  const html = buildTeamMinutesHtml(panel, live);
  let el = slot.querySelector(':scope > .team-minutes');
  if (!html) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    slot.innerHTML = html;
    return;
  }
  const nextSig = html.match(/data-sig="([^"]*)"/)?.[1] || '';
  if (el.dataset.sig !== nextSig) {
    el.outerHTML = html;
  }
}

/** 纪要 → 文档 Markdown（含完整讨论板记录） */
function buildTeamMinutesDocMarkdown(panel) {
  const m = panel.minutes;
  const section = (title, items) => {
    const lines = [`## ${title}`, ''];
    lines.push(...(items.length ? items.map((t) => `- ${t}`) : ['_（无）_']), '');
    return lines.join('\n');
  };
  const transcript = (panel.messages || panel.transcript || [])
    .filter((x) => x.role !== 'system')
    .map((x) => `[第${x.round}轮·${x.agentName}]\n${x.content}\n`)
    .join('\n');
  return [
    `# 圆桌纪要：${panel.topic}`,
    '',
    section('共识', m.consensus),
    section('分歧', m.disagreements),
    section('待验证', m.openQuestions || []),
    section('行动建议', m.actionItems),
    '---',
    '',
    '## 讨论板记录',
    '',
    transcript,
  ].join('\n');
}

async function saveTeamMinutesAsDoc(sessionId) {
  const panel = teamPanels.find((p) => p.sessionId === sessionId);
  if (!panel || !panel.minutes) return;
  if (!state.currentProjectId) {
    toast('请先选择一个项目', 'error');
    return;
  }
  try {
    const result = await window.api.document.create(
      state.currentProjectId,
      `圆桌纪要 · ${truncateText(panel.topic, 30)}`,
      buildTeamMinutesDocMarkdown(panel),
    );
    if (result?.success) {
      panel.minutesSavedDoc = true;
      toast('✅ 已保存圆桌纪要文档', 'success');
      if (typeof loadAllDocuments === 'function') {
        await loadAllDocuments();
        if (typeof renderDocTree === 'function') renderDocTree();
      }
      scheduleRender();
    } else {
      toast('保存失败：' + (result?.error || '原因未知，请重试'), 'error');
    }
  } catch (e) {
    toast('保存失败：' + (e?.message || '请重试'), 'error');
  }
}

async function saveTeamMinutesToMemory(sessionId) {
  const panel = teamPanels.find((p) => p.sessionId === sessionId);
  if (!panel || !panel.minutes) return;
  if (!state.currentProjectId) {
    toast('请先选择一个项目', 'error');
    return;
  }
  const m = panel.minutes;
  const section = (label, items) => (items.length ? `${label}：${items.join('；')}` : '');
  const content = [
    `圆桌「${panel.topic}」纪要`,
    section('共识', m.consensus),
    section('分歧', m.disagreements),
    section('待验证', m.openQuestions || []),
    section('行动建议', m.actionItems),
  ]
    .filter(Boolean)
    .join('\n');
  try {
    const result = await window.api.memory.create({
      projectId: state.currentProjectId,
      type: 'design_decision',
      content,
      importance: 3,
      tags: ['圆桌纪要'],
    });
    if (result?.success) {
      panel.minutesSavedMemory = true;
      toast('💾 圆桌结论已存入记忆池（长期记忆面板可查看）', 'success');
      scheduleRender();
    } else {
      toast('存入记忆失败：' + (result?.error || '原因未知，请重试'), 'error');
    }
  } catch (e) {
    toast('存入记忆失败：' + (e?.message || '请重试'), 'error');
  }
}

/**
 * 构建单个 round 的工具步骤 HTML
 * @param roundTools 该 round 的工具步骤数组
 * @param isCurrentStreaming 是否为当前正在流式的 round
 * @param roundIndex round 索引（用于增量更新时定位）
 */
function buildRoundToolStepsHtml(roundTools, isCurrentStreaming, roundIndex) {
  if (roundTools.length === 0) return '';
  // 完成后或历史 round：折叠为 summary
  if (isStreamingDone || !isCurrentStreaming) {
    const doneCount = roundTools.filter((s) => s.done).length;
    const hasCreate = roundTools.some((s) => s.tool === 'create_document');
    const hasUpdate = roundTools.some((s) => ['update_document', 'edit_document'].includes(s.tool));
    let summaryText = `已完成 ${doneCount} 个操作`;
    if (hasCreate && hasUpdate) summaryText = '已创建并更新文档';
    else if (hasCreate) summaryText = '已创建文档';
    else if (hasUpdate) summaryText = '已更新文档';
    return `<div class="tool-steps-summary" data-round="${roundIndex}" role="button" tabindex="0" onclick="this.nextElementSibling.classList.toggle('collapsed');this.querySelector('.toggle-icon').classList.toggle('collapsed');" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.nextElementSibling.classList.toggle('collapsed');this.querySelector('.toggle-icon').classList.toggle('collapsed');}">
      <span class="check">✓</span>
      <span>${summaryText}</span>
      <span class="toggle-icon collapsed" style="margin-left:auto;font-size:10px;">▾</span>
    </div><div class="tool-steps collapsed" data-round="${roundIndex}">${roundTools.map(renderSingleStep).join('')}</div>`;
  }
  // 当前 round 流式中：展开显示
  return `<div class="tool-steps" data-round="${roundIndex}">${roundTools.map(renderSingleStep).join('')}</div>`;
}

function getToolIcon(toolName) {
  const iconMap = {
    search_docs: 'search',
    get_document: 'file-text',
    list_documents: 'files',
    get_current_project: 'folder',
    create_document: 'file-plus',
    edit_document: 'file-pen',
    update_document: 'file-pen',
    use_skill: 'zap',
    breakdown_game: 'gamepad-2',
    save_memory: 'save',
    recall_memory: 'brain',
    check_consistency: 'shield-check',
    check_terminology: 'spell-check',
    web_search: 'globe',
    fetch_url: 'download',
    analyze_coverage: 'bar-chart-3',
    update_project: 'folder-cog',
    spawn_agent: 'send',
    ask_user: 'message-circle-question',
    run_roundtable: 'users-round',
    simulate_players: 'gamepad-2',
    list_project_files: 'folder-search',
    read_project_file: 'file-search',
    edit_json_file: 'braces',
    edit_spreadsheet: 'table-2',
    edit_docx_file: 'file-pen',
  };
  return iconMap[toolName] || 'check-circle';
}

function renderSingleStep(step) {
  const { label, target } = getToolLabel(step.tool, step.args, step.done, step.skillName);
  let statusIcon;
  if (step.done) {
    const iconName = getToolIcon(step.tool);
    statusIcon = `<i aria-hidden="true" data-lucide="${iconName}" class="tool-step-done-icon"></i>`;
  } else {
    statusIcon = '<span class="spinner"></span>';
  }
  const targetHtml = target ? `<span class="tool-step-target">${escapeHtml(target)}</span>` : '';
  const doneClass = step.done ? ' tool-step--done' : '';
  return `<div class="tool-step${doneClass}" data-step-id="${escapeHtml(step.id)}"><span class="tool-step-icon">${statusIcon}</span><span class="tool-step-label">${escapeHtml(label)}</span>${targetHtml}</div>`;
}

function updateStreamingMessage(content, thinkingContent, isHtml) {
  scheduleRender();
}

function getToolLabel(toolName, args, isDone, skillName) {
  const labelMap = {
    search_docs: isDone ? '检索了相关文档' : '检索相关文档中',
    get_document: isDone ? '读取了文档' : '读取文档中',
    list_documents: isDone ? '查看了文档列表' : '查看文档列表中',
    get_current_project: isDone ? '获取了项目信息' : '获取项目信息中',
    create_document: isDone ? '创建了新文档' : '正在创建文档',
    edit_document: isDone ? '修改了文档' : '正在修改文档',
    update_document: isDone ? '更新了文档内容' : '正在更新文档',
    use_skill: isDone ? '激活了技能' : '正在激活技能',
    // 新增工具（避免原始工具名泄露到 UI）
    breakdown_game: isDone ? '拆解了游戏' : '正在拆解游戏',
    save_memory: isDone ? '保存了记忆' : '正在保存记忆',
    recall_memory: isDone ? '检索了记忆' : '正在检索记忆',
    check_consistency: isDone ? '自检了一致性' : '正在自检一致性',
    check_terminology: isDone ? '检查了术语规范' : '正在检查术语规范',
    web_search: isDone ? '搜索了网络信息' : '正在搜索网络信息',
    fetch_url: isDone ? '提取了网页内容' : '正在提取网页内容',
    analyze_coverage: isDone ? '分析了覆盖度' : '正在分析覆盖度',
    update_project: isDone ? '更新了项目信息' : '正在更新项目信息',
    spawn_agent: isDone ? '专家已返回报告' : '专家调研中',
    ask_user: isDone ? '询问了用户' : '正在等待用户回答',
    run_roundtable: isDone ? '圆桌讨论已完成' : '圆桌讨论进行中',
    simulate_players: isDone ? '玩家试玩推演已完成' : '玩家试玩推演进行中',
    list_project_files: isDone ? '查看了项目文件列表' : '正在查看项目文件',
    read_project_file: isDone ? '读取了项目文件' : '正在读取项目文件',
    edit_json_file: isDone ? '修改了 JSON 文件' : '正在修改 JSON 文件',
    edit_spreadsheet: isDone ? '修改了表格文件' : '正在修改表格文件',
    edit_docx_file: isDone ? '修改了 Word 文件' : '正在修改 Word 文件',
  };
  const label = labelMap[toolName] || toolName;
  let target = '';
  if (args) {
    if (toolName === 'search_docs' && args.query) target = `"${truncateText(args.query, 25)}"`;
    else if (toolName === 'get_document') {
      if (args.doc_id) {
        const doc = state.documents.find((d) => d.id === args.doc_id);
        target = doc ? `《${truncateText(doc.title, 22)}》` : '';
      } else if (args.title) target = `《${truncateText(args.title, 22)}》`;
    } else if (toolName === 'create_document' && args.title)
      target = `《${truncateText(args.title, 25)}》`;
    else if (toolName === 'edit_document' || toolName === 'update_document') {
      if (args.title) target = `《${truncateText(args.title, 25)}》`;
      else if (args.doc_id) {
        const doc = state.documents.find((d) => d.id === args.doc_id);
        target = doc ? `《${truncateText(doc.title, 22)}》` : '';
      }
    } else if (toolName === 'use_skill') {
      // 优先展示 skillName（工具完成后从结果获取），其次用 args.id
      const display = skillName || args.id;
      if (display) target = `「${truncateText(display, 25)}」`;
    } else if (toolName === 'breakdown_game' && args.game_name) {
      target = `《${truncateText(args.game_name, 25)}》`;
    } else if (toolName === 'save_memory') {
      const typeMap = {
        preference: '偏好',
        design_decision: '决策',
        lesson: '教训',
        project_arc: '脉络',
      };
      const typeLabel = typeMap[args.type] || args.type;
      if (typeLabel) target = `[${typeLabel}]`;
    } else if (toolName === 'recall_memory') {
      if (args.keyword) target = `"${truncateText(args.keyword, 25)}"`;
      else if (args.type) {
        const typeMap = {
          preference: '偏好',
          design_decision: '决策',
          lesson: '教训',
          project_arc: '脉络',
        };
        const typeLabel = typeMap[args.type] || args.type;
        if (typeLabel) target = `[${typeLabel}]`;
      }
    } else if (toolName === 'check_consistency') {
      if (args.doc_id) {
        const doc = state.documents.find((d) => d.id === args.doc_id);
        target = doc ? `《${truncateText(doc.title, 22)}》` : '';
      }
      if (args.section)
        target = target
          ? `${target}·${truncateText(args.section, 15)}`
          : `·${truncateText(args.section, 15)}`;
    } else if (toolName === 'analyze_coverage') {
      if (args.doc_id) {
        const doc = state.documents.find((d) => d.id === args.doc_id);
        target = doc ? `《${truncateText(doc.title, 22)}》` : '单文档';
      } else if (args.project_id) {
        target = '项目级';
      }
    } else if (toolName === 'update_project') {
      if (args.name) target = `《${truncateText(args.name, 25)}》`;
      else if (args.description !== undefined) target = '项目描述';
    } else if (toolName === 'spawn_agent') {
      if (args.expert) target = `「${truncateText(args.expert, 25)}」`;
    } else if (toolName === 'run_roundtable') {
      if (args.topic) target = `"${truncateText(args.topic, 25)}"`;
    } else if (toolName === 'simulate_players') {
      if (args.design_brief) target = `"${truncateText(args.design_brief, 25)}"`;
    } else if (
      ['read_project_file', 'edit_json_file', 'edit_spreadsheet', 'edit_docx_file'].includes(
        toolName,
      ) &&
      args.file_path
    ) {
      target = `「${truncateText(projectFileName(args.file_path), 25)}」`;
    } else if (toolName === 'list_project_files' && args.extension) {
      target = `.${args.extension}`;
    }
  }
  return { label, target };
}

function finishStreamingMessage() {
  const streamingMsg = $('streamingMessage');
  if (streamingMsg) {
    streamingMsg.removeAttribute('id');
    const meta = streamingMsg.querySelector('.message-meta');
    if (meta && !meta.querySelector('.copy-btn')) {
      const actions = document.createElement('div');
      actions.className = 'message-actions';
      const raw =
        streamingMsg.getAttribute('data-raw') ||
        streamingMsg.querySelector('.message-bubble')?.innerText ||
        '';
      actions.innerHTML = `<button class="message-action-btn copy-btn"><i aria-hidden="true" data-lucide="copy" class="icon-12"></i><span>复制</span></button>`;
      meta.appendChild(actions);
      const copyBtn = actions.querySelector('.copy-btn');
      if (copyBtn) {
        copyBtn.setAttribute('data-raw', raw);
        copyBtn.addEventListener('click', () => copyMessage(copyBtn));
      }
      lucide.createIcons();
    }
    // 仅当用户位于底部附近时才跟随（流结束不打断回看上文）
    const messages = $('chatMessages');
    if (messages && messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 80) {
      messages.scrollTop = messages.scrollHeight;
    }
  }
}

function updateChatHeader() {
  const nameEl = $('chatProjectName');
  const sepEl = $('chatConvSeparator');
  const titleEl = $('chatConvTitle');
  const project = state.projects.find((p) => p.id === state.currentProjectId);
  if (nameEl) nameEl.textContent = project ? project.name : '未选择项目';
  if (sepEl && titleEl) {
    if (state.currentConversationId && state.currentConversationTitle) {
      sepEl.style.display = '';
      titleEl.style.display = '';
      titleEl.textContent = state.currentConversationTitle || '新对话';
    } else {
      sepEl.style.display = 'none';
      titleEl.style.display = 'none';
    }
  }
}

function renderConvList() {
  const list = $('convList');
  if (!list) return;
  if (!state.currentProjectId) {
    list.innerHTML = `<div class="sidebar-empty" style="padding:var(--space-4) 0;"><p style="font-size:var(--text-xs);color:var(--color-text-tertiary);">请先选择项目</p></div>`;
    return;
  }
  if (state.conversations.length === 0) {
    list.innerHTML = `<div class="sidebar-empty" style="padding:var(--space-3) 0;"><p style="font-size:var(--text-xs);color:var(--color-text-tertiary);">点击 + 新建会话</p></div>`;
    return;
  }
  list.innerHTML = state.conversations
    .map((c) => {
      const isActive = c.id === state.currentConversationId;
      const title = escapeHtml(c.title || '新对话');
      return `
      <div class="conv-item${isActive ? ' active' : ''}" data-id="${c.id}" role="button" tabindex="0" onclick="selectConversation('${c.id}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();selectConversation('${c.id}');}" title="${title}">
        <span class="conv-item__title">${title}</span>
        <div class="conv-item__actions">
          <button class="conv-item__action-btn" onclick="event.stopPropagation(); showRenameConvInput('${c.id}', '${(c.title || '').replace(/'/g, "\\'")}')" title="重命名">
            <i aria-hidden="true" data-lucide="pencil" class="icon-12"></i>
          </button>
          <button class="conv-item__action-btn conv-item__action-btn--danger" onclick="event.stopPropagation(); deleteConversation('${c.id}')" title="删除">
            <i aria-hidden="true" data-lucide="trash-2" class="icon-12"></i>
          </button>
        </div>
      </div>
    `;
    })
    .join('');
  lucide.createIcons({ root: list });
}

function renderDocEditCards(container, edits) {
  const existing = container.querySelector('.doc-edit-cards');
  if (existing) existing.remove();
  if (!edits || edits.length === 0) return;

  const cardsHtml = edits
    .map((edit) => {
      const isRename = edit.isOnlyRename;
      const delta = edit.wordDelta || 0;
      let deltaClass = 'doc-edit-card__delta--add';
      let deltaText = '';
      if (isRename) {
        deltaClass = 'doc-edit-card__delta--rename';
        deltaText = '重命名';
      } else if (delta > 0) {
        deltaText = `+${delta} 字`;
      } else if (delta < 0) {
        deltaClass = 'doc-edit-card__delta--del';
        deltaText = `${delta} 字`;
      } else {
        deltaText = '内容调整';
      }
      const wordInfo = isRename ? '' : `${edit.oldWordCount} → ${edit.newWordCount}`;
      const canUndo = edit.versionId && edit.versionId !== 'null' && edit.versionId !== null;
      const canShowDiff =
        edit.oldTextPreview !== undefined &&
        edit.newTextPreview !== undefined &&
        (edit.oldTextPreview || edit.newTextPreview);
      const summaryText = edit.editSummary || (isRename ? '重命名文档' : '修改文档');
      const diffSection = canShowDiff
        ? `
      <div class="doc-edit-diff">
        <div class="doc-edit-diff__row doc-edit-diff__row--del">
          <span class="doc-edit-diff__label">-</span>
          <span class="doc-edit-diff__text">${escapeHtml(edit.oldTextPreview || '(空)')}</span>
        </div>
        <div class="doc-edit-diff__row doc-edit-diff__row--add">
          <span class="doc-edit-diff__label">+</span>
          <div class="doc-edit-diff__text doc-edit-diff__text--rendered markdown-body${edit.newTextTruncated ? ' is-truncated' : ''}">${edit.newTextPreview ? renderMarkdown(edit.newTextPreview) : '<p>(空)</p>'}</div>
        </div>
        ${edit.newTextTruncated ? '<div class="doc-edit-diff__hint">内容较长已截断，查看文档看完整</div>' : ''}
      </div>`
        : '';
      return `
      <div class="doc-edit-card" data-version-id="${edit.versionId || ''}" data-doc-id="${edit.docId}">
        <div class="doc-edit-card__header">
          <div class="doc-edit-card__title">
            <i aria-hidden="true" data-lucide="file-pen-line" class="icon-14 icon-accent"></i>
            <span>${escapeHtml(edit.title)}</span>
          </div>
          <span class="doc-edit-card__delta ${deltaClass}">${deltaText}</span>
        </div>
        <div class="doc-edit-card__summary">${escapeHtml(summaryText)}</div>
        ${wordInfo ? `<div class="doc-edit-card__meta">字数：${wordInfo}</div>` : ''}
        ${diffSection}
        <div class="doc-edit-card__actions">
          <button class="doc-edit-card__btn" onclick="selectDocument('${edit.docId}')">
            <i aria-hidden="true" data-lucide="eye" class="icon-12"></i>查看文档
          </button>
          ${
            canUndo
              ? `<button class="doc-edit-card__btn doc-edit-card__btn--danger" onclick="undoDocEdit('${edit.versionId}', '${edit.docId}', this)">
            <i aria-hidden="true" data-lucide="undo-2" class="icon-12"></i>撤销修改
          </button>`
              : ''
          }
        </div>
      </div>
    `;
    })
    .join('');

  const bubble = container.querySelector('.message-bubble');
  const refsEl = container.querySelector('.message-source-refs');
  const insertAfter = refsEl || bubble;
  if (insertAfter) {
    insertAfter.insertAdjacentHTML('afterend', `<div class="doc-edit-cards">${cardsHtml}</div>`);
  }
}

function openNewProjectModal() {
  $('projectName').value = '';
  $('projectDesc').value = '';
  $('projectDocsDir').value = '';
  openModal('newProjectModal', 'projectName');
}

function closeNewProjectModal() {
  closeModal('newProjectModal');
}

async function pickProjectDocsDir() {
  const current = $('projectDocsDir').value || '';
  try {
    const result = await window.api.project.pickDocsDir(current);
    if (result.success && result.data?.path) {
      $('projectDocsDir').value = result.data.path;
    }
  } catch (e) {
    toast('选择目录失败：' + e.message, 'error');
  }
}

// ===== 每服务商独立凭据 =====
// providerVault：磁盘 config.llm.providers 的内存镜像（每服务商独立保存 api_key/base_url/model）
// providerDrafts：本窗口内未保存的编辑（切换服务商时暂存，保存后清空）
// lastViewedProvider：onProviderChange 触发时 select 值已变，用它找回"切出"的服务商
let providerVault = {};
let providerDrafts = {};
let lastViewedProvider = '';
// 非凭据字段（温度/tokens/导出目录/Tavily）的干净基准，在打开设置和保存成功时采集
let fixedBaseline = null;
let modelCapabilities = {};
let modelCapabilitiesBaseline = {};
let viewedCapabilityKey = '';

function readModelCapabilityDrafts() {
  const drafts = { ...modelCapabilities };
  if (
    viewedCapabilityKey &&
    ($('cfgSupportsImages').checked || Object.hasOwn(drafts, viewedCapabilityKey))
  ) {
    drafts[viewedCapabilityKey] = { supports_images: $('cfgSupportsImages').checked };
  }
  return drafts;
}

function syncModelCapabilityFields() {
  modelCapabilities = readModelCapabilityDrafts();
  const model = $('cfgModel').value.trim();
  viewedCapabilityKey = model ? `${$('cfgProvider').value}:${model}` : '';
  const checkbox = $('cfgSupportsImages');
  checkbox.checked = !!modelCapabilities[viewedCapabilityKey]?.supports_images;
  checkbox.disabled = !model;
}

function imageCapabilityKeys(capabilities) {
  return Object.keys(capabilities)
    .filter((key) => capabilities[key]?.supports_images)
    .sort();
}

function getPresetDefaults(providerId) {
  const preset = PROVIDER_PRESETS[providerId] || PROVIDER_PRESETS.custom;
  return { api_key: '', base_url: preset.defaultBaseUrl, model: preset.defaultModel };
}

function readProviderFields() {
  return {
    api_key: $('cfgApiKey').value.trim(),
    base_url: $('cfgBaseUrl').value.trim(),
    model: $('cfgModel').value.trim(),
  };
}

function applyProviderFields(providerId) {
  const preset = PROVIDER_PRESETS[providerId] || PROVIDER_PRESETS.custom;
  const src =
    providerDrafts[providerId] || providerVault[providerId] || getPresetDefaults(providerId);
  $('cfgApiKey').value = src.api_key || '';
  $('cfgBaseUrl').value = src.base_url || '';
  $('cfgBaseUrl').placeholder = preset.defaultBaseUrl || 'https://…';
  $('cfgModel').value = src.model || '';
  $('cfgModel').placeholder = preset.defaultModel || '模型名称';
}

// 切换服务商时调用：当前视图若与磁盘值不同，暂存为该服务商的草稿
function stashProviderDraft(providerId) {
  const clean = providerVault[providerId] || getPresetDefaults(providerId);
  const cur = readProviderFields();
  const differs =
    cur.api_key !== (clean.api_key || '') ||
    cur.base_url !== (clean.base_url || '') ||
    cur.model !== (clean.model || '');
  if (differs) {
    providerDrafts[providerId] = cur;
  } else {
    delete providerDrafts[providerId];
  }
}

// ===== 图像生成（AI 生图）=====
// 服务商预设镜像表（与 src/services/image-gen.ts 的 IMAGE_GEN_PROVIDER_DEFAULTS 同步维护）
const IMAGEGEN_PRESETS = {
  zhipu: { defaultModel: 'cogview-3-flash' },
  dashscope: { defaultModel: 'wanx2.1-t2i-turbo' },
};

// 识图模型服务商下拉：仅列凭据完整供应商（config:listSwitchable），失败时静默降级为只有"未配置"。
async function populateVisionProviders(cfg) {
  const select = $('cfgVisionProvider');
  if (!select) return;
  const current = cfg?.vision?.provider || '';
  let providers = [];
  try {
    const result = await window.api.config.listSwitchable();
    if (result?.success) providers = result.data?.providers || [];
  } catch (_) {
    /* 拉取失败保留默认选项 */
  }
  const options = ['<option value="">不使用备用模型</option>'];
  const seen = new Set();
  for (const p of providers) {
    if (!p.provider || seen.has(p.provider)) continue;
    seen.add(p.provider);
    const label =
      (typeof PROVIDER_PRESETS !== 'undefined' && PROVIDER_PRESETS[p.provider]?.label) ||
      p.provider;
    options.push(
      `<option value="${escapeHtmlAttr(p.provider)}">${escapeHtml(label)}${p.model ? ' · ' + escapeHtml(p.model) : ''}</option>`,
    );
  }
  // 当前已保存的视觉供应商若凭据已不完整，也保留显示，避免静默丢失用户选择。
  if (current && !seen.has(current)) {
    options.push(
      `<option value="${escapeHtmlAttr(current)}">${escapeHtml(current)}（凭据未配置完整）</option>`,
    );
  }
  select.innerHTML = options.join('');
  select.value = current;
}

// 识图模型选择器（设置 → 识图模型）：在线拉取所选服务商的模型列表供点选。
// 模型列表接口不返回模态能力，"名称含视觉标识" 只用于置顶与提示，不假装已校验支持图片输入。
const VISION_NAME_HINT_RE = /(v(ision)?|vl|4o|omni|image|glm-4v|qwen-vl|claude|gemini)/i;

const visionModelPickerState = { provider: '', models: [] };

function renderVisionModelList({ loading = false, error = '' } = {}) {
  const box = $('visionModelList');
  if (!box) return;
  if (loading) {
    box.innerHTML =
      '<div class="thinking-indicator"><span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span></div>';
    return;
  }
  const models = visionModelPickerState.models;
  if (error) {
    box.innerHTML = `<div class="vision-model-empty">${escapeHtml(error)}，请在下方手动输入模型名。</div>`;
    return;
  }
  if (models.length === 0) {
    box.innerHTML =
      '<div class="vision-model-empty">该服务商未返回模型列表，请在下方手动输入模型名。</div>';
    return;
  }
  const hinted = new Set(models.filter((m) => VISION_NAME_HINT_RE.test(m)));
  const ranked = [
    ...models.filter((m) => hinted.has(m)),
    ...models.filter((m) => !hinted.has(m)),
  ];
  const current = ($('cfgVisionModel')?.value || '').trim();
  box.innerHTML = ranked
    .map(
      (m) => `
      <button type="button" class="vision-model-option${
        m === current ? ' is-active' : ''
      }" data-model="${escapeHtmlAttr(m)}">
        <span class="vision-model-name">${escapeHtml(m)}</span>
        ${hinted.has(m) ? '<span class="vision-model-tag">名称含视觉标识</span>' : ''}
      </button>`,
    )
    .join('');
}

function setupVisionModelPicker() {
  const box = $('visionModelList');
  if (box && !box.dataset.bound) {
    box.dataset.bound = '1';
    box.addEventListener('click', (e) => {
      const option = e.target.closest('.vision-model-option');
      if (option) chooseVisionModel(option.dataset.model);
    });
  }
  const manual = $('visionModelManual');
  if (manual && !manual.dataset.bound) {
    manual.dataset.bound = '1';
    manual.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      applyManualVisionModel();
    });
  }
}

// 点选/手填只写进设置表单（不直接保存），与其余设置字段同一保存链路。
function chooseVisionModel(model) {
  const trimmed = (model || '').trim();
  if (!trimmed) {
    toast('请先输入模型名称', 'info');
    return;
  }
  const input = $('cfgVisionModel');
  if (input) input.value = trimmed;
  closeVisionModelModal();
  updateSettingsDirtyState();
  toast(`识图模型已填为 ${trimmed}，点「保存配置」后生效`, 'success');
}

function applyManualVisionModel() {
  chooseVisionModel($('visionModelManual')?.value);
}

function closeVisionModelModal() {
  closeModal('visionModelModal');
}

async function fetchVisionModels() {
  const provider = $('cfgVisionProvider')?.value;
  if (!provider) {
    toast('请先选择识图模型的服务商', 'info');
    return;
  }
  setupVisionModelPicker();
  visionModelPickerState.provider = provider;
  visionModelPickerState.models = [];
  const label = $('visionModelProviderLabel');
  if (label) label.textContent = (PROVIDER_PRESETS[provider] || {}).label || provider;
  const manual = $('visionModelManual');
  if (manual) manual.value = '';
  renderVisionModelList({ loading: true });
  openModal('visionModelModal', 'visionModelList');
  try {
    const result = await window.api.config.listModels({ provider });
    if (!result?.success) {
      renderVisionModelList({ error: result?.error || '该服务商不支持模型列表接口' });
      return;
    }
    visionModelPickerState.models = result.data?.models || [];
    renderVisionModelList();
  } catch (e) {
    renderVisionModelList({
      error: '拉取模型失败：' + (e?.message || '请检查网络'),
    });
  }
}

// 切换生图服务商：模型为空或仍是某家预设默认值时，自动换成新服务商的默认模型
function onImageGenProviderChange() {
  const modelInput = $('cfgImageGenModel');
  const current = modelInput.value.trim();
  const untouched =
    !current || Object.values(IMAGEGEN_PRESETS).some((p) => p.defaultModel === current);
  if (untouched) {
    modelInput.value = (IMAGEGEN_PRESETS[$('cfgImageGenProvider').value] || {}).defaultModel || '';
  }
}

function onContextWindowPresetChange() {
  const preset = $('cfgContextWindowPreset').value;
  const input = $('cfgContextWindow');
  input.style.display = preset === 'custom' ? '' : 'none';
  if (preset !== 'custom') input.value = preset;
  updateSettingsDirtyState();
}

function loadContextWindowSetting(value) {
  const preset = $('cfgContextWindowPreset');
  const input = $('cfgContextWindow');
  input.value = value;
  preset.value = Array.from(preset.options).some((option) => option.value === String(value))
    ? String(value)
    : 'custom';
  input.style.display = preset.value === 'custom' ? '' : 'none';
}

function onMaxTokensPresetChange() {
  const preset = $('cfgMaxTokensPreset').value;
  const input = $('cfgMaxTokens');
  input.style.display = preset === 'custom' ? '' : 'none';
  if (preset !== 'custom') input.value = preset;
  updateSettingsDirtyState();
}

function loadMaxTokensSetting(value) {
  const preset = $('cfgMaxTokensPreset');
  const input = $('cfgMaxTokens');
  input.value = value;
  preset.value = Array.from(preset.options).some((option) => option.value === String(value))
    ? String(value)
    : 'custom';
  input.style.display = preset.value === 'custom' ? '' : 'none';
}

function captureFixedBaseline() {
  fixedBaseline = {
    temperature: $('cfgTemperature').value,
    maxTokens: $('cfgMaxTokens').value,
    contextWindow: $('cfgContextWindow').value,
    exportDir: $('cfgExportDir').value,
    tavily: $('cfgTavilyApiKey').value,
    imageGenProvider: $('cfgImageGenProvider').value,
    imageGenApiKey: $('cfgImageGenApiKey').value,
    imageGenModel: $('cfgImageGenModel').value,
    visionProvider: $('cfgVisionProvider').value,
    visionModel: $('cfgVisionModel').value,
  };
}

// 当前完整可编辑状态（凭据视图 + 非凭据字段 + 草稿）
function fullSettingsState() {
  return {
    provider: $('cfgProvider').value,
    ...readProviderFields(),
    temperature: $('cfgTemperature').value,
    maxTokens: $('cfgMaxTokens').value,
    contextWindow: $('cfgContextWindow').value,
    imageCapabilities: imageCapabilityKeys(readModelCapabilityDrafts()),
    exportDir: $('cfgExportDir').value,
    tavily: $('cfgTavilyApiKey').value,
    imageGenProvider: $('cfgImageGenProvider').value,
    imageGenApiKey: $('cfgImageGenApiKey').value,
    imageGenModel: $('cfgImageGenModel').value,
    visionProvider: $('cfgVisionProvider').value,
    visionModel: $('cfgVisionModel').value,
    drafts: providerDrafts,
  };
}

// 当前服务商的"干净"状态：凭据取磁盘保险库（草稿不算干净值），非凭据字段取打开/保存时的基准
function cleanSettingsState() {
  const provider = $('cfgProvider').value;
  const clean = providerVault[provider] || getPresetDefaults(provider);
  return {
    provider,
    api_key: clean.api_key || '',
    base_url: clean.base_url || '',
    model: clean.model || '',
    temperature: fixedBaseline?.temperature ?? '',
    maxTokens: fixedBaseline?.maxTokens ?? '',
    contextWindow: fixedBaseline?.contextWindow ?? '',
    imageCapabilities: imageCapabilityKeys(modelCapabilitiesBaseline),
    exportDir: fixedBaseline?.exportDir ?? '',
    tavily: fixedBaseline?.tavily ?? '',
    imageGenProvider: fixedBaseline?.imageGenProvider ?? '',
    imageGenApiKey: fixedBaseline?.imageGenApiKey ?? '',
    imageGenModel: fixedBaseline?.imageGenModel ?? '',
    visionProvider: fixedBaseline?.visionProvider ?? '',
    visionModel: fixedBaseline?.visionModel ?? '',
    drafts: {},
  };
}

function isSettingsDirty() {
  return JSON.stringify(fullSettingsState()) !== JSON.stringify(cleanSettingsState());
}

function updateSettingsDirtyState() {
  const saveBtn = $('saveSettingsBtn');
  if (!saveBtn) return;
  saveBtn.disabled = !isSettingsDirty();
}

function openSettingsModal() {
  loadConfigForSettings();
  openModal('settingsModal', 'cfgApiKey');
}

function closeSettingsModal() {
  if (isSettingsDirty()) {
    showConfirm(
      '有未保存的修改',
      '你有未保存的配置修改，确定关闭吗？',
      () => {
        closeModal('settingsModal');
      },
      { danger: false },
    );
    return;
  }
  closeModal('settingsModal');
}

async function createProject() {
  const name = $('projectName').value.trim();
  const desc = $('projectDesc').value.trim();
  const docsDir = $('projectDocsDir').value.trim();
  if (!name) {
    toast('请输入项目名称', 'error');
    return;
  }
  try {
    const result = await window.api.project.create(name, desc, docsDir);
    if (result.success) {
      closeNewProjectModal();
      toast('项目创建成功', 'success');
      await loadProjects();
      if (result.data?.id) await selectProject(result.data.id);
    } else toast('创建失败：' + result.error, 'error');
  } catch (e) {
    toast('创建失败：' + e.message, 'error');
  }
}

// Provider 预设（与 src/services/providers.ts 保持一致）
const PROVIDER_PRESETS = {
  deepseek: {
    requiresAuth: true,
    defaultBaseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    apiKeyUrl: 'https://platform.deepseek.com/api_keys',
    label: 'DeepSeek',
    title: '使用 DeepSeek AI 驱动',
    desc: '推荐使用 DeepSeek，首充 10 元可用数月，性价比高。你的 API Key 和数据都存储在本地，不会上传到第三方服务器。',
    hint: '推荐，首充 10 元可用数月，性价比高',
    apiKeyHint:
      '前往 <a href="#" onclick="event.preventDefault();window.api.app.openExternal(\'https://platform.deepseek.com/api_keys\')" style="color:var(--color-text-link)">DeepSeek 开放平台</a> 注册账号后获取 API Key',
  },
  zhipu: {
    requiresAuth: true,
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.6',
    apiKeyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    label: '智谱 GLM',
    title: '使用智谱 GLM 驱动',
    desc: '国内直连，GLM 系列模型，新用户有免费额度。API Key 和数据都存储在本地。',
    hint: '国内直连，GLM 系列模型，新用户有免费额度',
    apiKeyHint:
      '前往 <a href="#" onclick="event.preventDefault();window.api.app.openExternal(\'https://open.bigmodel.cn/usercenter/apikeys\')" style="color:var(--color-text-link)">智谱开放平台</a> 获取 API Key',
  },
  moonshot: {
    requiresAuth: true,
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0905-preview',
    apiKeyUrl: 'https://platform.moonshot.cn/console/api-keys',
    label: 'Kimi（月之暗面）',
    title: '使用 Kimi 驱动',
    desc: 'Kimi 系列模型，长上下文能力强。API Key 和数据都存储在本地。',
    hint: 'Kimi 系列模型，长上下文能力强',
    apiKeyHint:
      '前往 <a href="#" onclick="event.preventDefault();window.api.app.openExternal(\'https://platform.moonshot.cn/console/api-keys\')" style="color:var(--color-text-link)">Moonshot 开放平台</a> 获取 API Key',
  },
  qwen: {
    requiresAuth: true,
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    apiKeyUrl: 'https://bailian.console.aliyun.com/',
    label: '通义千问 Qwen',
    title: '使用通义千问 Qwen 驱动',
    desc: '阿里云百炼，qwen 系列模型，需先开通百炼服务。API Key 和数据都存储在本地。',
    hint: '阿里云百炼，qwen 系列模型，需先开通百炼服务',
    apiKeyHint:
      '前往 <a href="#" onclick="event.preventDefault();window.api.app.openExternal(\'https://bailian.console.aliyun.com/\')" style="color:var(--color-text-link)">阿里云百炼控制台</a> 开通服务并获取 API Key',
  },
  doubao: {
    requiresAuth: true,
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-pro-32k',
    apiKeyUrl: 'https://console.volcengine.com/ark',
    label: '豆包（火山方舟）',
    title: '使用豆包（火山方舟）驱动',
    desc: '火山方舟，模型名可换成推理接入点 ID（ep- 开头）。API Key 和数据都存储在本地。',
    hint: '火山方舟，模型名可换成推理接入点 ID（ep- 开头）',
    apiKeyHint:
      '前往 <a href="#" onclick="event.preventDefault();window.api.app.openExternal(\'https://console.volcengine.com/ark\')" style="color:var(--color-text-link)">火山方舟控制台</a> 获取 API Key',
  },
  siliconflow: {
    requiresAuth: true,
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    apiKeyUrl: 'https://cloud.siliconflow.cn/account/ak',
    label: '硅基流动 SiliconFlow',
    title: '使用硅基流动 SiliconFlow 驱动',
    desc: '国内聚合平台，托管 DeepSeek/Qwen 等开源模型，注册送额度。API Key 和数据都存储在本地。',
    hint: '国内聚合平台，托管 DeepSeek/Qwen 等开源模型，注册送额度',
    apiKeyHint:
      '前往 <a href="#" onclick="event.preventDefault();window.api.app.openExternal(\'https://cloud.siliconflow.cn/account/ak\')" style="color:var(--color-text-link)">硅基流动控制台</a> 获取 API Key',
  },
  openai: {
    requiresAuth: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    apiKeyUrl: 'https://platform.openai.com/api-keys',
    label: 'OpenAI',
    title: '使用 OpenAI 驱动',
    desc: '通过 OpenAI 官方 API 调用 GPT 系列模型，兼容所有 OpenAI 兼容服务。',
    hint: '官方协议，兼容所有 OpenAI 兼容服务',
    apiKeyHint:
      '前往 <a href="#" onclick="event.preventDefault();window.api.app.openExternal(\'https://platform.openai.com/api-keys\')" style="color:var(--color-text-link)">OpenAI Platform</a> 获取 API Key',
  },
  gemini: {
    requiresAuth: true,
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    defaultModel: 'gemini-2.5-flash',
    apiKeyUrl: 'https://aistudio.google.com/apikey',
    label: 'Google Gemini',
    title: '使用 Google Gemini 驱动',
    desc: 'Gemini 官方 OpenAI 兼容端点，国内使用需代理。API Key 和数据都存储在本地。',
    hint: 'Gemini 官方 OpenAI 兼容端点，国内使用需代理',
    apiKeyHint:
      '前往 <a href="#" onclick="event.preventDefault();window.api.app.openExternal(\'https://aistudio.google.com/apikey\')" style="color:var(--color-text-link)">Google AI Studio</a> 获取 API Key',
  },
  xai: {
    requiresAuth: true,
    defaultBaseUrl: 'https://api.x.ai/v1',
    defaultModel: 'grok-4',
    apiKeyUrl: 'https://console.x.ai',
    label: 'xAI Grok',
    title: '使用 xAI Grok 驱动',
    desc: 'Grok 系列模型，国内使用需代理。API Key 和数据都存储在本地。',
    hint: 'Grok 系列模型，国内使用需代理',
    apiKeyHint:
      '前往 <a href="#" onclick="event.preventDefault();window.api.app.openExternal(\'https://console.x.ai\')" style="color:var(--color-text-link)">xAI Console</a> 获取 API Key',
  },
  openrouter: {
    requiresAuth: true,
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    apiKeyUrl: 'https://openrouter.ai/settings/keys',
    label: 'OpenRouter',
    title: '使用 OpenRouter 驱动',
    desc: '国际聚合平台，一个 Key 调用多家模型，国内使用需代理。API Key 和数据都存储在本地。',
    hint: '国际聚合平台，一个 Key 调用多家模型，国内使用需代理',
    apiKeyHint:
      '前往 <a href="#" onclick="event.preventDefault();window.api.app.openExternal(\'https://openrouter.ai/settings/keys\')" style="color:var(--color-text-link)">OpenRouter Keys</a> 获取 API Key',
  },
  ollama: {
    requiresAuth: false,
    defaultBaseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen2.5:7b',
    apiKeyUrl: null,
    label: 'Ollama（本地）',
    title: '使用 Ollama 本地模型',
    desc: '完全本地运行，无需联网，无需 API Key。需先安装 Ollama 并拉取模型（如 qwen2.5:7b）。',
    hint: '本地部署，无需联网，需先安装 Ollama 并拉取模型',
    apiKeyHint: 'Ollama 本地部署无需 API Key，留空即可',
  },
  custom: {
    requiresAuth: true,
    defaultBaseUrl: '',
    defaultModel: '',
    apiKeyUrl: null,
    label: '自定义',
    title: '自定义 AI 服务',
    desc: '手动填写所有参数，适用于其他 OpenAI 兼容服务（如 Azure OpenAI、vLLM 等）。',
    hint: '手动填写所有参数，适用于其他 OpenAI 兼容服务',
    apiKeyHint: '填写你的服务提供商提供的 API Key',
  },
};

/** Provider 选择器联动：切换时更新默认值、intro 卡片、API Key 必填状态 */
function onProviderChange() {
  modelCapabilities = readModelCapabilityDrafts();
  const provider = $('cfgProvider').value;
  // 切换时把"切出"服务商的未保存编辑暂存为草稿（回到该服务商时可恢复）
  if (lastViewedProvider && lastViewedProvider !== provider) {
    stashProviderDraft(lastViewedProvider);
  }
  lastViewedProvider = provider;
  const preset = PROVIDER_PRESETS[provider] || PROVIDER_PRESETS.custom;

  // 更新 intro 卡片
  $('cfgProviderTitle').textContent = preset.title;
  $('cfgProviderDesc').textContent = preset.desc;
  $('cfgProviderHint').textContent = preset.hint;

  // 更新 API Key 区域
  const apiKeyGroup = $('cfgApiKeyGroup');
  const apiKeyBadge = $('cfgApiKeyBadge');
  const apiKeyLink = $('cfgApiKeyLink');
  const apiKeyHint = $('cfgApiKeyHint');

  if (preset.requiresAuth) {
    apiKeyGroup.style.display = '';
    apiKeyBadge.textContent = '必填';
    apiKeyBadge.style.display = '';
  } else {
    apiKeyGroup.style.display = '';
    apiKeyBadge.textContent = '可选';
    apiKeyBadge.style.display = '';
  }

  // 更新获取 Key 按钮
  if (preset.apiKeyUrl) {
    apiKeyLink.style.display = '';
    apiKeyLink.setAttribute('onclick', `window.api.app.openExternal('${preset.apiKeyUrl}')`);
  } else {
    apiKeyLink.style.display = 'none';
  }

  // 更新 API Key hint
  apiKeyHint.innerHTML = preset.apiKeyHint;

  // 按目标服务商载入各自凭据：草稿 > 磁盘保险库 > 预设默认值
  applyProviderFields(provider);
  syncModelCapabilityFields();

  updateSettingsDirtyState();
}

function setupSettingsEvents() {
  $('cfgModel').addEventListener('input', syncModelCapabilityFields);
  $('cfgModel').addEventListener('change', syncModelCapabilityFields);
  const fields = [
    'cfgProvider',
    'cfgApiKey',
    'cfgBaseUrl',
    'cfgModel',
    'cfgSupportsImages',
    'cfgTemperature',
    'cfgMaxTokens',
    'cfgContextWindow',
    'cfgExportDir',
    // Tavily / AI 生图字段：修改后必须点亮保存按钮（此前缺失导致这两区改动保存按钮永远置灰）
    'cfgTavilyApiKey',
    'cfgImageGenProvider',
    'cfgImageGenApiKey',
    'cfgImageGenModel',
    'cfgVisionProvider',
    'cfgVisionModel',
  ];
  fields.forEach((id) => {
    const el = $(id);
    if (el) {
      el.addEventListener('input', updateSettingsDirtyState);
      el.addEventListener('change', updateSettingsDirtyState);
    }
  });

  const apiKeyInput = $('cfgApiKey');
  if (apiKeyInput) {
    apiKeyInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const saveBtn = $('saveSettingsBtn');
        if (saveBtn && !saveBtn.disabled) {
          saveSettings();
        } else {
          testLLMConnection();
        }
      }
    });
  }
}

async function loadConfigForSettings() {
  try {
    const result = await window.api.config.get();
    if (result.success) {
      const cfg = result.data;
      // 每服务商凭据保险库；首次升级时把顶层生效凭据种入当前服务商槽位，避免旧配置迁移丢失。
      // 值统一 trim：脏检查用 trim 后的视图值与 vault 对比，不归一会产生幻影 dirty
      providerVault = {};
      for (const [id, entry] of Object.entries(cfg.llm?.providers || {})) {
        providerVault[id] = {
          api_key: (entry.api_key || '').trim(),
          base_url: (entry.base_url || '').trim(),
          model: (entry.model || '').trim(),
        };
      }
      const activeProvider = cfg.llm?.provider || 'deepseek';
      if (!providerVault[activeProvider]) {
        providerVault[activeProvider] = {
          api_key: (cfg.llm?.api_key || '').trim(),
          base_url: (cfg.llm?.base_url || '').trim(),
          model: (cfg.llm?.model || '').trim(),
        };
      }
      providerDrafts = {};
      modelCapabilities = structuredClone(cfg.llm?.model_capabilities || {});
      modelCapabilitiesBaseline = structuredClone(modelCapabilities);
      viewedCapabilityKey = '';
      lastViewedProvider = '';
      $('cfgProvider').value = activeProvider;
      onProviderChange();
      $('cfgTemperature').value = cfg.llm?.temperature ?? 0.7;
      loadMaxTokensSetting(cfg.llm?.max_tokens ?? 32000);
      loadContextWindowSetting(cfg.llm?.context_window ?? 256000);
      $('cfgExportDir').value = cfg.app?.export_dir || '';
      $('cfgTavilyApiKey').value = cfg.tavily?.api_key || '';
      $('cfgImageGenProvider').value = cfg.imageGen?.provider || 'zhipu';
      $('cfgImageGenApiKey').value = cfg.imageGen?.api_key || '';
      $('cfgImageGenModel').value = cfg.imageGen?.model || '';
      await populateVisionProviders(cfg);
      $('cfgVisionProvider').value = cfg.vision?.provider || '';
      $('cfgVisionModel').value = cfg.vision?.model || '';
      captureFixedBaseline();
      updateSettingsDirtyState();
    }
  } catch (e) {
    toast('获取配置失败', 'error');
  }
}

async function testLLMConnection() {
  const btn = $('testConnectionBtn');
  const btnText = $('testConnectionText');
  const resultEl = $('testConnectionResult');
  const originalText = btnText.textContent;

  try {
    btn.disabled = true;
    btnText.textContent = '测试中…';
    resultEl.style.display = 'none';
    resultEl.textContent = '';
    resultEl.className = 'settings-result';

    const llmConfig = {
      provider: $('cfgProvider').value,
      api_key: $('cfgApiKey').value.trim(),
      base_url: $('cfgBaseUrl').value.trim(),
      model: $('cfgModel').value.trim(),
    };

    const result = await window.api.config.testConnection(llmConfig);

    resultEl.style.display = 'flex';
    if (result.success) {
      resultEl.classList.add('success');
      resultEl.innerHTML = `<i aria-hidden="true" data-lucide="check-circle" class="icon-14" style="flex-shrink:0"></i>连接成功！可以开始使用了`;
      lucide.createIcons();
    } else {
      resultEl.classList.add('error');
      const friendlyMsg = humanizeError(result.error)
        .split('\n')[0]
        .replace(/^[^\u4e00-\u9fa5a-zA-Z]+/, '')
        .replace(/\*\*/g, '');
      resultEl.innerHTML = `<i aria-hidden="true" data-lucide="x-circle" class="icon-14" style="flex-shrink:0"></i>${escapeHtml(friendlyMsg)}`;
      lucide.createIcons();
    }
  } catch (e) {
    resultEl.style.display = 'flex';
    resultEl.classList.add('error');
    const friendlyMsg = humanizeError(e.message)
      .split('\n')[0]
      .replace(/^[^\u4e00-\u9fa5a-zA-Z]+/, '')
      .replace(/\*\*/g, '');
    resultEl.innerHTML = `<i aria-hidden="true" data-lucide="x-circle" class="icon-14" style="flex-shrink:0"></i>${escapeHtml(friendlyMsg)}`;
    lucide.createIcons();
  } finally {
    btn.disabled = false;
    btnText.textContent = originalText;
  }
}

async function saveSettings() {
  const maxTokens = Number($('cfgMaxTokens').value);
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
    toast('最大输出长度必须是正整数', 'error');
    return;
  }
  const contextWindow = Number($('cfgContextWindow').value);
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
    toast('上下文窗口必须是正整数', 'error');
    return;
  }
  const provider = $('cfgProvider').value;
  const apiKey = $('cfgApiKey').value.trim();
  const exportDir = $('cfgExportDir').value.trim();
  // 当前视图保存进该服务商槽位；顶层字段保持"当前生效服务商"镜像（llm.ts / 测试连接 / 环境变量链路不变）
  delete providerDrafts[provider];
  const vaultUpdate = { ...providerVault, [provider]: readProviderFields() };
  const capabilitiesUpdate = readModelCapabilityDrafts();
  const updates = {
    llm: {
      provider,
      base_url: $('cfgBaseUrl').value.trim(),
      api_key: apiKey,
      model: $('cfgModel').value.trim(),
      temperature: parseFloat($('cfgTemperature').value) || 0.7,
      max_tokens: maxTokens,
      context_window: contextWindow,
      providers: vaultUpdate,
      model_capabilities: capabilitiesUpdate,
    },
    app: { export_dir: exportDir || null },
    tavily: {
      api_key: $('cfgTavilyApiKey').value.trim(),
    },
    imageGen: {
      provider: $('cfgImageGenProvider').value,
      api_key: $('cfgImageGenApiKey').value.trim(),
      model: $('cfgImageGenModel').value.trim(),
    },
    vision: {
      provider: $('cfgVisionProvider').value,
      model: $('cfgVisionModel').value.trim(),
    },
  };
  try {
    const result = await window.api.config.update(updates);
    if (result.success) {
      providerVault = vaultUpdate;
      modelCapabilities = capabilitiesUpdate;
      modelCapabilitiesBaseline = structuredClone(capabilitiesUpdate);
      const preset = PROVIDER_PRESETS[provider] || PROVIDER_PRESETS.custom;
      state.hasLLMConfig = preset.requiresAuth ? !!apiKey : true;
      updateConfigWarning();
      // 设置里可能改了当前生效模型/凭据，同步刷新输入区切换按钮的标签
      if (typeof window.refreshModelSwitcherLabel === 'function') {
        window.refreshModelSwitcherLabel();
      }
      captureFixedBaseline();
      updateSettingsDirtyState();
      toast('配置已保存', 'success');
      closeSettingsModal();
      updateEmptyState();
    } else toast('保存失败：' + result.error, 'error');
  } catch (e) {
    toast('保存失败：' + e.message, 'error');
  }
}

async function openDataFolder() {
  try {
    const result = await window.api.app.openDataFolder();
    if (!result.success) toast('打开失败：' + result.error, 'error');
  } catch (e) {
    toast('打开失败：' + e.message, 'error');
  }
}

async function pickExportDir() {
  try {
    const current = $('cfgExportDir').value.trim() || undefined;
    const result = await window.api.config.pickExportDir(current);
    if (result.success && result.data?.path) {
      $('cfgExportDir').value = result.data.path;
      updateSettingsDirtyState();
    } else if (result.code !== 'CANCELLED') {
      toast('选择目录失败：' + (result.error || '未知错误'), 'error');
    }
  } catch (e) {
    toast('选择目录失败：' + e.message, 'error');
  }
}

function resetExportDir() {
  $('cfgExportDir').value = '';
  updateSettingsDirtyState();
}

async function exportCurrentDoc() {
  if (!state.currentDocumentId) {
    toast('暂无文档可导出', 'error');
    return;
  }
  try {
    const result = await window.api.document.export(state.currentDocumentId);
    if (result.success) toast('已导出到：' + result.data.path, 'success');
    else if (result.code === 'CANCELLED') {
      /* 用户取消，不打扰 */
    } else toast('导出失败：' + result.error, 'error');
  } catch (e) {
    toast('导出失败：' + e.message, 'error');
  }
}

async function exportProject(projectId) {
  if (!projectId) {
    toast('请先选择项目', 'error');
    return;
  }
  try {
    const result = await window.api.document.exportProject(projectId);
    if (result.success)
      toast(`已导出 ${result.data.count} 个文件到：${result.data.dir}`, 'success');
    else if (result.code === 'CANCELLED') {
      /* 用户取消，不打扰 */
    } else toast('导出失败：' + result.error, 'error');
  } catch (e) {
    toast('导出失败：' + e.message, 'error');
  }
}

function showConfirm(title, message, callback, options = {}) {
  $('confirmTitle').textContent = title;
  $('confirmMessage').textContent = message;
  state.confirmCallback = callback;
  state.confirmCancelCallback = options.onCancel || null;
  const okBtn = $('confirmOkBtn');
  const iconEl = $('confirmIcon');
  const iconWrapper = iconEl.parentElement;
  const isDanger = options.danger !== false;
  // 评审 P1-8：确认按钮须复述动作与对象，不用笼统的「确定」。
  // 默认从标题推导（删除对话→「删除对话」），调用方可用 options.okLabel 显式覆盖。
  const derived = /删除/.test(title)
    ? title
    : /清空/.test(title)
      ? title
      : /回滚/.test(title)
        ? '回滚到此版本'
        : /放弃/.test(title)
          ? '放弃修改'
          : null;
  okBtn.textContent = options.okLabel || derived || '确认';
  okBtn.classList.toggle('btn-danger', isDanger);
  okBtn.classList.toggle('btn-primary', !isDanger);
  iconEl.setAttribute('data-lucide', isDanger ? 'alert-triangle' : 'help-circle');
  iconWrapper.classList.toggle('confirm-icon-wrapper--warning', isDanger);
  iconWrapper.classList.toggle('confirm-icon-wrapper--info', !isDanger);
  openModal('confirmModal', 'confirmOkBtn');
  lucide.createIcons();
}

function closeConfirmModal() {
  closeModal('confirmModal');
  const cancelCb = state.confirmCancelCallback;
  state.confirmCallback = null;
  state.confirmCancelCallback = null;
  if (typeof cancelCb === 'function') cancelCb();
}

function handleConfirmOk() {
  const cb = state.confirmCallback;
  state.confirmCallback = null;
  state.confirmCancelCallback = null;
  closeModal('confirmModal');
  if (typeof cb === 'function') cb();
}

async function deleteProject(projectId) {
  if (state.isLoading) {
    toast('请先停止当前生成，再删除项目', 'info');
    return;
  }
  const project = state.projects.find((p) => p.id === projectId);
  if (!project) return;
  return new Promise((resolve) => {
    showConfirm(
      '删除项目',
      `确定要删除项目「${project.name}」吗？项目下的所有文档和对话都将被删除，此操作不可恢复。`,
      async () => {
        if (state.isLoading) {
          toast('请先停止当前生成，再删除项目', 'info');
          resolve();
          return;
        }
        try {
          const result = await window.api.project.delete(projectId);
          if (result.success) {
            toast('项目已删除', 'success');
            state.projects = state.projects.filter((p) => p.id !== projectId);
            state.documents = state.documents.filter((d) => d.project_id !== projectId);
            if (state.currentProjectId === projectId) {
              state.currentProjectId = null;
              state.currentDocumentId = null;
              state.currentProjectFilePath = null;
              state.attachedDocs = [];
              state.attachedProjectFiles = [];
              if (typeof clearPendingImages === 'function') clearPendingImages();
              state.projectFiles = [];
              state.projectFilesTruncated = false;
            }
            renderProjectLists();
            renderDocTree();
            renderProjectFileList();
            renderDocPreview();
            renderAttachmentChips();
            updateConfigWarning();
            updateEmptyState();
            if (state.projects.length === 0) {
              const messages = $('chatMessages');
              messages.innerHTML = `<div class="chat-empty-state" id="chatEmpty"><div class="empty-state-content" id="emptyStateContent"></div></div>`;
              updateEmptyState();
            } else if (!state.currentProjectId) await selectProject(state.projects[0].id);
            resolve();
          } else {
            toast('删除失败：' + result.error, 'error');
            resolve();
          }
        } catch (e) {
          toast('删除失败：' + e.message, 'error');
          resolve();
        }
      },
    );
  });
}

async function clearCurrentConversation() {
  if (!state.currentProjectId) {
    toast('请先选择项目', 'error');
    return;
  }
  if (!state.currentConversationId) return;
  if (state.isLoading) {
    toast('请先停止当前生成，再清空对话', 'info');
    return;
  }
  const requestContext = captureChatContext();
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
        toast('对话已清空', 'success');
        loadChatHistory(requestContext.conversationId);
      } else toast('清空失败：' + result.error, 'error');
    } catch (e) {
      if (isCurrentChatContext(requestContext)) toast('清空失败：' + e.message, 'error');
    }
  });
}

function closeTopModal() {
  if ($('confirmModal').classList.contains('show')) {
    closeConfirmModal();
    return true;
  }
  if ($('visionModelModal').classList.contains('show')) {
    closeVisionModelModal();
    return true;
  }
  if ($('skillEditorModal').classList.contains('show')) {
    closeSkillEditor();
    return true;
  }
  if ($('skillManagerModal').classList.contains('show')) {
    closeSkillManager();
    return true;
  }
  if ($('skillPickerModal').classList.contains('show')) {
    closeSkillPicker();
    return true;
  }
  if ($('versionHistoryModal').classList.contains('show')) {
    closeVersionHistory();
    return true;
  }
  if ($('editProjectModal').classList.contains('show')) {
    closeEditProjectModal();
    return true;
  }
  if ($('projectManagerModal').classList.contains('show')) {
    closeProjectManager();
    return true;
  }
  if ($('settingsModal').classList.contains('show')) {
    closeSettingsModal();
    return true;
  }
  if ($('newProjectModal').classList.contains('show')) {
    closeNewProjectModal();
    return true;
  }
  return false;
}

function setupModalBackdropClose() {
  const modals = [
    'newProjectModal',
    'settingsModal',
    'versionHistoryModal',
    'confirmModal',
    'visionModelModal',
    'projectManagerModal',
    'editProjectModal',
    'skillEditorModal',
    'skillPickerModal',
    'skillManagerModal',
  ];
  modals.forEach((id) => {
    const modal = $(id);
    if (modal) {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) {
          if (id === 'newProjectModal') closeNewProjectModal();
          else if (id === 'settingsModal') closeSettingsModal();
          else if (id === 'versionHistoryModal') closeVersionHistory();
          else if (id === 'confirmModal') closeConfirmModal();
          else if (id === 'visionModelModal') closeVisionModelModal();
          else if (id === 'projectManagerModal') closeProjectManager();
          else if (id === 'editProjectModal') closeEditProjectModal();
          else if (id === 'skillEditorModal') closeSkillEditor();
          else if (id === 'skillPickerModal') closeSkillPicker();
          else if (id === 'skillManagerModal') closeSkillManager();
        }
      });
    }
  });
}
