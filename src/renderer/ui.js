let modalFocusTrap = null;

const focusStack = [];


function getFocusableElements(container) {
  return Array.from(container.querySelectorAll(
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
  )).filter(el => !el.disabled && el.offsetParent !== null);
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
  if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(state.sidebarOpen));
}


async function minimizeWindow() { await window.api.window.minimize(); }

async function maximizeWindow() { await window.api.window.maximize(); }

async function closeWindow() { await window.api.window.close(); }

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
  if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(state.sidebarOpen));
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
      const hasDocSelection = selText.length >= 2 && sel.rangeCount > 0 && (() => {
        const r = sel.getRangeAt(0);
        const el = r.commonAncestorContainer.nodeType === 3
          ? r.commonAncestorContainer.parentElement?.closest('.doc-preview-content')
          : r.commonAncestorContainer.closest?.('.doc-preview-content');
        return !!el && !state.editingDocId && !state.selectionEdit.active;
      })();
      if (hasDocSelection) {
        triggerSelectionEditFromShortcut();
        return;
      }
      const searchInput = $('docSearchInput') || $('mobileSearchInput');
      if (searchInput) { searchInput.focus(); searchInput.select(); }
      return;
    }
    if (e.key === 'Escape') {
      if (state.commandSuggestionsVisible) { hideCommandSuggestions(); return; }
      if (state.selectionEdit.active) { closeSelectionEdit(); return; }
      if (state.editingDocId) { cancelEditDoc(); return; }
      if (state.searchQuery) { clearSearch(); return; }
      if (state.tocVisible) { toggleToc(); return; }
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
    if ((e.ctrlKey || e.metaKey) && e.key === 'e') {
      e.preventDefault();
      toggleReadOnlyMode();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'E') {
      e.preventDefault();
      triggerSelectionEditFromShortcut();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      if (state.editingDocId) { e.preventDefault(); saveDocEdit(); return; }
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
  } catch (e) { console.error('检查配置失败:', e); }
  updateConfigWarning();
}


function updateConfigWarning() {
  const badge = $('configWarningBadge');
  const chatInput = $('chatInput');
  const sendBtn = $('sendBtn');
  if (badge) badge.style.display = state.hasLLMConfig ? 'none' : 'flex';
  if (chatInput) chatInput.disabled = !state.hasLLMConfig || !state.currentProjectId;
  if (sendBtn) sendBtn.disabled = !state.hasLLMConfig || !state.currentProjectId;
  updateEmptyState();
}


function updateEmptyState() {
  const emptyContent = $('emptyStateContent');
  if (!emptyContent) return;

  if (state.projects.length === 0) {
    emptyContent.innerHTML = `
      <div class="terminal-welcome">
        <div class="terminal-line">[SYSTEM] LINGGAN CONSOLE v0.1.0</div>
        <div class="terminal-line">[SYSTEM] 本地AI游戏设计构思台已就绪</div>
        <div class="terminal-line terminal-line--blink">>_</div>
        <div class="terminal-prompt">INITIALIZE PROJECT TO BEGIN</div>
      </div>
      <button class="btn-primary welcome-cta terminal-btn" onclick="openNewProjectModal()">
        <span>> INIT</span> 初始化第一个项目
      </button>
      <div class="welcome-footer-note terminal-note">// 所有数据本地存储 · 仅LLM调用时联网</div>
    `;
  } else if (!state.hasLLMConfig) {
    emptyContent.innerHTML = `
      <div class="terminal-welcome">
        <div class="terminal-line terminal-line--error">[ERROR] API_KEY_NOT_CONFIGURED</div>
        <div class="terminal-line">[SYSTEM] 需要配置LLM访问凭证以启用AI功能</div>
        <div class="terminal-line terminal-line--dim">// Key仅存储在本地，不会上传至任何服务器</div>
      </div>
      <div class="config-setup-steps terminal-steps">
        <div class="config-setup-step terminal-step">
          <div class="config-setup-step-num terminal-step-num">[1]</div>
          <div>前往 <a href="#" onclick="event.preventDefault();window.api.app.openExternal('https://platform.deepseek.com/api_keys')" style="color:var(--color-accent);">DeepSeek 开放平台</a> 注册账号并获取API Key</div>
        </div>
        <div class="config-setup-step terminal-step">
          <div class="config-setup-step-num terminal-step-num">[2]</div>
          <div>点击下方按钮打开设置，粘贴Key并保存</div>
        </div>
      </div>
      <button class="btn-primary welcome-cta terminal-btn" onclick="openSettingsModal()">
        <span>> CONFIG</span> 配置 API Key
      </button>
    `;
  } else {
    const projectDocs = state.documents.filter(d => d.project_id === state.currentProjectId);
    if (projectDocs.length === 0) {
      emptyContent.innerHTML = `
        <div class="terminal-welcome">
          <div class="terminal-line">[PROJECT] ${escapeHtml(state.projects.find(p => p.id === state.currentProjectId)?.name || 'UNKNOWN')}</div>
          <div class="terminal-line">[READY] 等待输入指令</div>
          <div class="terminal-line terminal-line--blink">>_</div>
        </div>
        <button class="btn-primary welcome-cta terminal-btn" onclick="quickStartGDD()">
          <span>> GDD</span> 一键生成完整GDD
        </button>
        <div class="quick-prompts terminal-prompts">
          <button class="prompt-btn terminal-prompt-btn" onclick="useQuickPrompt('我想做一个赛博朋克风格的Roguelike卡牌游戏')">
            > 赛博朋克 Roguelike
          </button>
          <button class="prompt-btn terminal-prompt-btn" onclick="useQuickPrompt('帮我设计一款治愈系田园模拟经营游戏')">
            > 治愈系模拟经营
          </button>
          <button class="prompt-btn terminal-prompt-btn" onclick="useQuickPrompt('设计一款2D平台跳跃游戏，核心机制是时间倒流')">
            > 时间倒流平台跳跃
          </button>
        </div>
      `;
    }
  }
  lucide.createIcons();
  const chatInput = $('chatInput');
  const sendBtn = $('sendBtn');
  if (chatInput) chatInput.disabled = !state.hasLLMConfig || !state.currentProjectId;
  if (sendBtn) sendBtn.disabled = !state.hasLLMConfig || !state.currentProjectId;
}


function toggleProjectDropdown() { $('projectDropdown').classList.toggle('show'); }


function renderProjectLists() {
  const dropdownList = $('dropdownProjectList');
  const switcherName = $('currentProjectName');
  const chatProjectName = $('chatProjectName');

  if (state.projects.length === 0) {
    dropdownList.innerHTML = '';
    switcherName.textContent = 'NO_PROJECT';
    if (chatProjectName) chatProjectName.textContent = '[ 未初始化项目 ]';
    return;
  }

  dropdownList.innerHTML = state.projects.map(p => {
    const active = p.id === state.currentProjectId;
    const dotClass = active ? 'dot--active' : 'dot--inactive';
    return `<div class="dropdown-project-item ${active ? 'active' : ''}" onclick="selectProject('${p.id}'); toggleProjectDropdown();">
      <span class="dot ${dotClass}"></span>
      <span>${escapeHtml(p.name)}</span>
    </div>`;
  }).join('');
  
  const current = state.projects.find(p => p.id === state.currentProjectId);
  const name = current ? current.name : '选择项目';
  switcherName.textContent = name;
  if (chatProjectName) chatProjectName.textContent = current ? current.name : '未选择项目';
}


function renderDocTree() {
  const tree = $('docTree');
  if (!state.currentProjectId) {
    tree.innerHTML = `
      <div class="sidebar-empty">
        <div style="font-family:var(--font-mono);font-size:10px;color:var(--color-text-tertiary);letter-spacing:0.1em;opacity:0.5;margin-bottom:var(--space-3);">[NO_PROJECT]</div>
        <p style="font-family:var(--font-mono);font-size:var(--text-xs);color:var(--color-text-tertiary);">初始化项目以开始</p>
        <button class="btn-primary btn-sm" onclick="openNewProjectModal()" style="margin-top:var(--space-4);">
          <span>> INIT</span>
        </button>
      </div>`;
    lucide.createIcons();
    return;
  }

  let projectDocs = state.documents.filter(d => d.project_id === state.currentProjectId);
  if (state.searchQuery) {
    projectDocs = projectDocs.filter(d => {
      const title = (d.title || '').toLowerCase();
      const content = (d.content || '').toLowerCase();
      return title.includes(state.searchQuery) || content.includes(state.searchQuery);
    });
  }

  if (projectDocs.length === 0) {
    const emptyText = state.searchQuery ? 'NO_MATCH_FOUND' : 'NO_DOCUMENTS';
    const emptyDesc = state.searchQuery ? '无匹配文档' : '> 生成第一个GDD文档';
    const ctaHtml = state.searchQuery ? '' : `
        <button class="btn-primary btn-sm" onclick="useQuickPrompt('帮我生成一份完整的游戏设计文档')" style="margin-top:var(--space-4);">
          <span>> GDD</span>
        </button>`;
    tree.innerHTML = `
      <div class="sidebar-empty">
        <div style="font-family:var(--font-mono);font-size:10px;color:var(--color-accent);letter-spacing:0.1em;opacity:0.6;margin-bottom:var(--space-2);text-shadow:var(--glow-accent-soft);">${emptyText}</div>
        <p style="font-family:var(--font-mono);font-size:var(--text-xs);color:var(--color-text-tertiary);">${emptyDesc}</p>
        ${ctaHtml}
      </div>`;
    lucide.createIcons();
    return;
  }

  tree.innerHTML = projectDocs.map((d) => {
    const isActive = d.id === state.currentDocumentId;
    const isStreaming = state.streamingDocId === d.id;
    const isAttached = state.attachedDocs.includes(d.id);
    const name = d.title || '文档';
    const displayName = escapeHtml(name);
    const attachIcon = isAttached ? 'paperclip' : 'plus';
    const attachTitle = isAttached ? '从上下文移除' : '添加到上下文';
    const attachAction = isAttached ? `detachDocFromContext('${d.id}')` : `attachDocToContext('${d.id}')`;
    const attachedBadge = isAttached ? `<i aria-hidden="true" data-lucide="paperclip" class="icon-11" style="color:var(--color-text-tertiary);flex-shrink:0;"></i>` : '';
    return `
      <div class="doc-tree-item ${isActive ? 'active' : ''}" onclick="selectDocument('${d.id}')">
        ${isStreaming ? '<span class="badge--streaming-dot icon-5" style="background:var(--color-accent);animation:pulse 1.5s infinite;border-radius:50%;flex-shrink:0;"></span>' : ''}
        <span class="doc-name">${displayName}</span>
        ${attachedBadge}
        <button class="doc-tree-attach-btn" onclick="event.stopPropagation();${attachAction}" title="${attachTitle}">
          <i aria-hidden="true" data-lucide="${attachIcon}" class="icon-13"></i>
        </button>
      </div>`;
  }).join('');
  lucide.createIcons();
}


function renderProjectManager() {
  const list = $('projectManagerList');
  if (state.projects.length === 0) {
    list.innerHTML = '<p style="text-align:center;color:var(--color-text-tertiary);padding:40px;">暂无项目</p>';
    return;
  }
  list.innerHTML = state.projects.map(p => {
    const docCount = state.documents.filter(d => d.project_id === p.id).length;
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
          <button class="btn-primary-sm" onclick="selectProject('${p.id}'); closeProjectManager();">打开</button>
          <button class="btn-secondary-sm btn-danger-sm" onclick="deleteProjectFromManager('${p.id}')">
            <i aria-hidden="true" data-lucide="trash-2" class="icon-14"></i>
          </button>
        </div>
      </div>`;
  }).join('');
  lucide.createIcons();
}


function openProjectManager() { renderProjectManager(); openModal('projectManagerModal'); }

function closeProjectManager() { closeModal('projectManagerModal'); }


let editingProjectId = null;

function openEditProjectModal(projectId) {
  const project = state.projects.find(p => p.id === projectId);
  if (!project) return;
  editingProjectId = projectId;
  $('editProjectName').value = project.name;
  $('editProjectDesc').value = project.description || '';
  closeProjectManager();
  openModal('editProjectModal', 'editProjectName');
}

function closeEditProjectModal() { closeModal('editProjectModal'); editingProjectId = null; }


async function saveProjectEdit() {
  if (!editingProjectId) return;
  const name = $('editProjectName').value.trim();
  if (!name) { toast('项目名称不能为空', 'error'); return; }
  const description = $('editProjectDesc').value.trim();
  try {
    const result = await window.api.project.update(editingProjectId, { name, description });
    if (result.success) {
      const idx = state.projects.findIndex(p => p.id === editingProjectId);
      if (idx >= 0) {
        state.projects[idx] = { ...state.projects[idx], name, description, updated_at: new Date().toISOString() };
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
  } catch (e) { toast('更新失败：' + e.message, 'error'); }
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
      <div class="message-avatar ai"><img src="assets/ai-avatar.png" alt="AI"></div>
      <div class="message-content">
        <div class="message-bubble">
          <p><span style="color:var(--color-accent);font-family:var(--font-mono);">[SYSTEM]</span> LINGGAN AI CORE v0.1 ONLINE</p>
          <p>GDD 构思引擎已就绪。你可以输入：</p>
          <ul>
            <li><code style="color:var(--color-cyan);">/gdd</code> 一键生成完整游戏设计文档</li>
            <li>直接描述你的游戏核心玩法与概念</li>
            <li>选中已有文档内容进行选区迭代编辑</li>
          </ul>
          <p><span style="color:var(--color-text-tertiary);font-size:12px;">// 所有数据本地存储 · Enter发送 · Ctrl+E切换读写模式</span></p>
        </div>
        <span class="message-time">LINGGAN · 刚刚</span>
      </div>
    </div>`;
  lucide.createIcons();
}


function addChatMessage(role, content, sourceRefs = [], isError = false, retryText = null) {
  const messages = $('chatMessages');
  const empty = $('chatEmpty');
  if (empty) empty.style.display = 'none';
  const div = document.createElement('div');
  div.className = `chat-message ${role}`;
  if (role === 'assistant') {
    const actionsHtml = isError
      ? `<button class="message-action-btn retry-btn"><i aria-hidden="true" data-lucide="refresh-cw" class="icon-12"></i><span>重试</span></button><button class="message-action-btn copy-btn"><i aria-hidden="true" data-lucide="copy" class="icon-12"></i><span>复制</span></button>`
      : `<button class="message-action-btn copy-btn"><i aria-hidden="true" data-lucide="copy" class="icon-12"></i><span>复制</span></button>`;
    div.innerHTML = `
      <div class="message-avatar ai"><img src="assets/ai-avatar.png" alt="AI"></div>
      <div class="message-content">
        <div class="message-bubble" style="${isError ? 'border-left:3px solid var(--color-error);' : ''}">
          ${renderMarkdown(content)}
          ${sourceRefs.length > 0 ? `
            <div class="message-source-refs">
              ${sourceRefs.map(ref => `<span class="source-ref"><i aria-hidden="true" data-lucide="file-text" class="icon-12"></i>${escapeHtml(ref)}</span>`).join('')}
            </div>` : ''}
        </div>
        <div class="message-meta">
          <span class="message-time">灵感 GDD · 刚刚</span>
          <div class="message-actions">${actionsHtml}</div>
        </div>
      </div>`;
  } else {
    div.innerHTML = `
      <div class="message-avatar user">你</div>
      <div class="message-content">
        <div class="message-bubble"><p>${escapeHtml(content)}</p></div>
        <span class="message-time">你 · 刚刚</span>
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
      if (prevUserMsg && prevUserMsg.classList.contains('chat-message') && prevUserMsg.classList.contains('user')) {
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
  const div = document.createElement('div');
  div.className = 'chat-message assistant';
  div.id = 'streamingMessage';
  div.innerHTML = `
    <div class="message-avatar ai"><img src="assets/ai-avatar.png" alt="AI"></div>
    <div class="message-content">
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
  const thinking = streamingMsg.querySelector('.message-thinking');

  const stepsHtml = buildToolStepsHtml();
  const hasSteps = toolSteps.length > 0;
  const hasContent = fullResponse && fullResponse.length > 0;

  let thinkingHtml = '';
  if (!isStreamingDone && (hasSteps || !hasContent)) {
    const stepsHtmlRendered = hasSteps ? stepsHtml : '';
    const waitingHtml = !hasSteps ? `<div class="thinking-indicator"><span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span></div>` : '';
    thinkingHtml = `<div class="message-thinking" style="display:flex;">${stepsHtmlRendered}${waitingHtml}</div>`;
  } else {
    thinkingHtml = '<div class="message-thinking" style="display:none;"></div>';
  }

  let contentInner = '';
  if (hasContent) {
    contentInner = renderMarkdown(fullResponse);
    if (!isStreamingDone) {
      contentInner += '<span class="streaming-cursor"></span>';
    }
  }

  if (thinking) {
    thinking.outerHTML = thinkingHtml;
  }
  if (bubble) {
    bubble.innerHTML = contentInner;
    streamingMsg.setAttribute('data-raw', fullResponse);
  }

  const messages = $('chatMessages');
  messages.scrollTop = messages.scrollHeight;
  lucide.createIcons();
}


function buildToolStepsHtml() {
  if (toolSteps.length === 0) return '';
  if (isStreamingDone && toolSteps.length > 0) {
    const doneCount = toolSteps.filter(s => s.done).length;
    const hasCreate = toolSteps.some(s => s.tool === 'create_document');
    const hasUpdate = toolSteps.some(s => ['update_document', 'edit_document'].includes(s.tool));
    let summaryText = `已完成 ${doneCount} 个操作`;
    if (hasCreate && hasUpdate) summaryText = '已创建并更新文档';
    else if (hasCreate) summaryText = '已创建文档';
    else if (hasUpdate) summaryText = '已更新文档';
    return `<div class="tool-steps-summary" onclick="this.nextElementSibling.classList.toggle('collapsed');this.querySelector('.toggle-icon').classList.toggle('collapsed');">
      <span class="check">✓</span>
      <span>${summaryText}</span>
      <span class="toggle-icon collapsed" style="margin-left:auto;font-size:10px;">▾</span>
    </div><div class="tool-steps collapsed">${toolSteps.map(renderSingleStep).join('')}</div>`;
  }
  return `<div class="tool-steps">${toolSteps.map(renderSingleStep).join('')}</div>`;
}


function renderSingleStep(step) {
  const { label, target } = getToolLabel(step.tool, step.args, step.done);
  let statusIcon;
  if (step.done) {
    statusIcon = '<span class="check">✓</span>';
  } else {
    statusIcon = '<span class="spinner"></span>';
  }
  const targetHtml = target ? `<span class="tool-step-target">${escapeHtml(target)}</span>` : '';
  const doneClass = step.done ? ' tool-step--done' : '';
  return `<div class="tool-step${doneClass}"><span class="tool-step-icon">${statusIcon}</span><span class="tool-step-label">${escapeHtml(label)}</span>${targetHtml}</div>`;
}


function updateStreamingMessage(content, thinkingContent, isHtml) {
  scheduleRender();
}


function getToolLabel(toolName, args, isDone) {
  const labelMap = {
    search_docs: isDone ? '检索了相关文档' : '检索相关文档中',
    get_document: isDone ? '读取了文档' : '读取文档中',
    list_documents: isDone ? '查看了文档列表' : '查看文档列表中',
    get_current_project: isDone ? '获取了项目信息' : '获取项目信息中',
    create_document: isDone ? '创建了新文档' : '正在创建文档',
    edit_document: isDone ? '修改了文档' : '正在修改文档',
    update_document: isDone ? '更新了文档内容' : '正在更新文档'
  };
  const label = labelMap[toolName] || toolName;
  let target = '';
  if (args) {
    if (toolName === 'search_docs' && args.query) target = `"${truncateText(args.query, 25)}"`;
    else if (toolName === 'get_document') {
      if (args.doc_id) {
        const doc = state.documents.find(d => d.id === args.doc_id);
        target = doc ? `《${truncateText(doc.title, 22)}》` : '';
      } else if (args.title) target = `《${truncateText(args.title, 22)}》`;
    }
    else if (toolName === 'create_document' && args.title) target = `《${truncateText(args.title, 25)}》`;
    else if (toolName === 'edit_document' || toolName === 'update_document') {
      if (args.title) target = `《${truncateText(args.title, 25)}》`;
      else if (args.doc_id) {
        const doc = state.documents.find(d => d.id === args.doc_id);
        target = doc ? `《${truncateText(doc.title, 22)}》` : '';
      }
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
      const raw = streamingMsg.getAttribute('data-raw') || streamingMsg.querySelector('.message-bubble')?.innerText || '';
      actions.innerHTML = `<button class="message-action-btn copy-btn"><i aria-hidden="true" data-lucide="copy" class="icon-12"></i><span>复制</span></button>`;
      meta.appendChild(actions);
      const copyBtn = actions.querySelector('.copy-btn');
      if (copyBtn) {
        copyBtn.setAttribute('data-raw', raw);
        copyBtn.addEventListener('click', () => copyMessage(copyBtn));
      }
      lucide.createIcons();
    }
    const messages = $('chatMessages');
    messages.scrollTop = messages.scrollHeight;
  }
}


function updateChatHeader() {
  const nameEl = $('chatProjectName');
  const sepEl = $('chatConvSeparator');
  const titleEl = $('chatConvTitle');
  const project = state.projects.find(p => p.id === state.currentProjectId);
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
    list.innerHTML = `<div class="sidebar-empty" style="padding:var(--space-4) 0;"><p style="font-size:var(--text-xs);font-family:var(--font-mono);color:var(--color-text-tertiary);">[等待项目初始化]</p></div>`;
    return;
  }
  if (state.conversations.length === 0) {
    list.innerHTML = `<div class="sidebar-empty" style="padding:var(--space-3) 0;"><p style="font-size:var(--text-xs);font-family:var(--font-mono);color:var(--color-text-tertiary);">> 点击 + 新建会话</p></div>`;
    return;
  }
  list.innerHTML = state.conversations.map(c => {
    const isActive = c.id === state.currentConversationId;
    const title = escapeHtml(c.title || '新对话');
    return `
      <div class="conv-item${isActive ? ' active' : ''}" data-id="${c.id}" onclick="selectConversation('${c.id}')" title="${title}">
        <span class="conv-item__title">${title}</span>
        <div class="conv-item__actions">
          <button class="conv-item__action-btn" onclick="event.stopPropagation(); showRenameConvInput('${c.id}', '${(c.title||'').replace(/'/g, "\\'")}')" title="重命名">
            <i aria-hidden="true" data-lucide="pencil" class="icon-12"></i>
          </button>
          <button class="conv-item__action-btn conv-item__action-btn--danger" onclick="event.stopPropagation(); deleteConversation('${c.id}')" title="删除">
            <i aria-hidden="true" data-lucide="trash-2" class="icon-12"></i>
          </button>
        </div>
      </div>
    `;
  }).join('');
  lucide.createIcons({ root: list });
}


function renderDocEditCards(container, edits) {
  const existing = container.querySelector('.doc-edit-cards');
  if (existing) existing.remove();
  if (!edits || edits.length === 0) return;

  const cardsHtml = edits.map((edit) => {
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
    const canShowDiff = edit.oldTextPreview !== undefined && edit.newTextPreview !== undefined && (edit.oldTextPreview || edit.newTextPreview);
    const summaryText = edit.editSummary || (isRename ? '重命名文档' : '修改文档');
    const diffSection = canShowDiff ? `
      <div class="doc-edit-diff">
        <div class="doc-edit-diff__row doc-edit-diff__row--del">
          <span class="doc-edit-diff__label">-</span>
          <span class="doc-edit-diff__text">${escapeHtml(edit.oldTextPreview || '(空)')}</span>
        </div>
        <div class="doc-edit-diff__row doc-edit-diff__row--add">
          <span class="doc-edit-diff__label">+</span>
          <span class="doc-edit-diff__text">${escapeHtml(edit.newTextPreview || '(空)')}</span>
        </div>
      </div>` : '';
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
          ${canUndo ? `<button class="doc-edit-card__btn doc-edit-card__btn--danger" onclick="undoDocEdit('${edit.versionId}', '${edit.docId}', this)">
            <i aria-hidden="true" data-lucide="undo-2" class="icon-12"></i>撤销修改
          </button>` : ''}
        </div>
      </div>
    `;
  }).join('');

  const bubble = container.querySelector('.message-bubble');
  const refsEl = container.querySelector('.message-source-refs');
  const insertAfter = refsEl || bubble;
  if (insertAfter) {
    insertAfter.insertAdjacentHTML('afterend', `<div class="doc-edit-cards">${cardsHtml}</div>`);
  }
}


function openNewProjectModal() { $('projectName').value = ''; $('projectDesc').value = ''; openModal('newProjectModal', 'projectName'); }

function closeNewProjectModal() { closeModal('newProjectModal'); }

function openSettingsModal() { loadConfigForSettings(); openModal('settingsModal', 'cfgApiKey'); }

function closeSettingsModal() { closeModal('settingsModal'); }


async function createProject() {
  const name = $('projectName').value.trim();
  const desc = $('projectDesc').value.trim();
  if (!name) { toast('请输入项目名称', 'error'); return; }
  try {
    const result = await window.api.project.create(name, desc);
    if (result.success) {
      closeNewProjectModal(); toast('项目创建成功', 'success');
      await loadProjects();
      if (result.data?.id) await selectProject(result.data.id);
    } else toast('创建失败：' + result.error, 'error');
  } catch (e) { toast('创建失败：' + e.message, 'error'); }
}


async function loadConfigForSettings() {
  try {
    const result = await window.api.config.get();
    if (result.success) {
      const cfg = result.data;
      $('cfgBaseUrl').value = cfg.llm?.base_url || 'https://api.deepseek.com';
      $('cfgApiKey').value = cfg.llm?.api_key || '';
      $('cfgModel').value = cfg.llm?.model || 'deepseek-chat';
      $('cfgTemperature').value = cfg.llm?.temperature ?? 0.7;
      $('cfgMaxTokens').value = cfg.llm?.max_tokens ?? 8000;
    }
  } catch (e) { toast('获取配置失败', 'error'); }
}


async function testLLMConnection() {
  const btn = $('testConnectionBtn');
  const btnText = $('testConnectionText');
  const resultEl = $('testConnectionResult');
  const originalText = btnText.textContent;

  try {
    btn.disabled = true;
    btnText.textContent = '测试中...';
    resultEl.style.display = 'none';
    resultEl.textContent = '';

    const llmConfig = {
      api_key: $('cfgApiKey').value.trim(),
      base_url: $('cfgBaseUrl').value.trim(),
      model: $('cfgModel').value.trim()
    };

    const result = await window.api.config.testConnection(llmConfig);

    resultEl.style.display = 'block';
    if (result.success) {
      resultEl.style.color = 'var(--color-success)';
      resultEl.innerHTML = `<i aria-hidden="true" data-lucide="check-circle" class="icon-14" style="vertical-align:-2px;margin-right:4px;"></i>连接成功！可以开始使用了`;
      lucide.createIcons();
    } else {
      resultEl.style.color = 'var(--color-error)';
      const friendlyMsg = humanizeError(result.error).split('\n')[0].replace(/^[^\u4e00-\u9fa5a-zA-Z]+/, '').replace(/\*\*/g, '');
      resultEl.innerHTML = `<i aria-hidden="true" data-lucide="x-circle" class="icon-14" style="vertical-align:-2px;margin-right:4px;"></i>${escapeHtml(friendlyMsg)}`;
      lucide.createIcons();
    }
  } catch (e) {
    resultEl.style.display = 'block';
    resultEl.style.color = 'var(--color-error)';
    const friendlyMsg = humanizeError(e.message).split('\n')[0].replace(/^[^\u4e00-\u9fa5a-zA-Z]+/, '').replace(/\*\*/g, '');
    resultEl.innerHTML = `<i aria-hidden="true" data-lucide="x-circle" class="icon-14" style="vertical-align:-2px;margin-right:4px;"></i>${escapeHtml(friendlyMsg)}`;
    lucide.createIcons();
  } finally {
    btn.disabled = false;
    btnText.textContent = originalText;
  }
}


async function saveSettings() {
  const apiKey = $('cfgApiKey').value.trim();
  const updates = { llm: { base_url: $('cfgBaseUrl').value.trim(), api_key: apiKey, model: $('cfgModel').value.trim(), temperature: parseFloat($('cfgTemperature').value) || 0.7, max_tokens: parseInt($('cfgMaxTokens').value) || 8000 } };
  try {
    const result = await window.api.config.update(updates);
    if (result.success) {
      state.hasLLMConfig = !!apiKey;
      updateConfigWarning();
      toast('配置已保存', 'success');
      closeSettingsModal();
      updateEmptyState();
    } else toast('保存失败：' + result.error, 'error');
  } catch (e) { toast('保存失败：' + e.message, 'error'); }
}


async function openDataFolder() {
  try {
    const result = await window.api.app.openDataFolder();
    if (!result.success) toast('打开失败：' + result.error, 'error');
  } catch (e) { toast('打开失败：' + e.message, 'error'); }
}


async function exportCurrentDoc() {
  if (!state.currentDocumentId) { toast('暂无文档可导出', 'error'); return; }
  try {
    const result = await window.api.document.export(state.currentDocumentId);
    if (result.success) toast('导出成功：' + result.data.path, 'success');
    else toast('导出失败：' + result.error, 'error');
  } catch (e) { toast('导出失败：' + e.message, 'error'); }
}


function showConfirm(title, message, callback, options = {}) {
  $('confirmTitle').textContent = title;
  $('confirmMessage').textContent = message;
  state.confirmCallback = callback;
  const okBtn = $('confirmOkBtn');
  const iconEl = $('confirmIcon');
  const iconWrapper = iconEl.parentElement;
  const isDanger = options.danger !== false;
  okBtn.classList.toggle('btn-danger', isDanger);
  okBtn.classList.toggle('btn-primary', !isDanger);
  iconEl.setAttribute('data-lucide', isDanger ? 'alert-triangle' : 'help-circle');
  iconWrapper.classList.toggle('confirm-icon-wrapper--warning', isDanger);
  iconWrapper.classList.toggle('confirm-icon-wrapper--info', !isDanger);
  openModal('confirmModal', 'confirmOkBtn');
  lucide.createIcons();
}


function closeConfirmModal() { closeModal('confirmModal'); state.confirmCallback = null; }

function handleConfirmOk() { const cb = state.confirmCallback; closeConfirmModal(); if (typeof cb === 'function') cb(); }


async function deleteProject(projectId) {
  const project = state.projects.find(p => p.id === projectId);
  if (!project) return;
  return new Promise((resolve) => {
    showConfirm('删除项目', `确定要删除项目「${project.name}」吗？项目下的所有文档和对话都将被删除，此操作不可恢复。`, async () => {
      try {
        const result = await window.api.project.delete(projectId);
        if (result.success) {
          toast('项目已删除', 'success');
          state.projects = state.projects.filter(p => p.id !== projectId);
          state.documents = state.documents.filter(d => d.project_id !== projectId);
          if (state.currentProjectId === projectId) {
            state.currentProjectId = null; state.currentDocumentId = null;
            state.attachedDocs = [];
          }
          renderProjectLists(); renderDocTree(); renderDocPreview(); renderAttachmentChips(); updateConfigWarning(); updateEmptyState();
          if (state.projects.length === 0) {
            const messages = $('chatMessages');
            messages.innerHTML = `<div class="chat-empty-state" id="chatEmpty"><div class="empty-state-content" id="emptyStateContent"></div></div>`;
            updateEmptyState();
          } else if (!state.currentProjectId) await selectProject(state.projects[0].id);
          resolve();
        } else { toast('删除失败：' + result.error, 'error'); resolve(); }
      } catch (e) { toast('删除失败：' + e.message, 'error'); resolve(); }
    });
  });
}


async function clearCurrentConversation() {
  if (!state.currentProjectId) { toast('请先选择项目', 'error'); return; }
  if (!state.currentConversationId) return;
  showConfirm('清空对话', '确定要清空当前对话的所有消息吗？此操作不可恢复。', async () => {
    try {
      const result = await window.api.chat.clear(state.currentProjectId, state.currentConversationId);
      if (result.success) { toast('对话已清空', 'success'); loadChatHistory(state.currentConversationId); }
      else toast('清空失败：' + result.error, 'error');
    } catch (e) { toast('清空失败：' + e.message, 'error'); }
  });
}


function closeTopModal() {
  if ($('confirmModal').classList.contains('show')) { closeConfirmModal(); return true; }
  if ($('versionHistoryModal').classList.contains('show')) { closeVersionHistory(); return true; }
  if ($('editProjectModal').classList.contains('show')) { closeEditProjectModal(); return true; }
  if ($('projectManagerModal').classList.contains('show')) { closeProjectManager(); return true; }
  if ($('settingsModal').classList.contains('show')) { closeSettingsModal(); return true; }
  if ($('newProjectModal').classList.contains('show')) { closeNewProjectModal(); return true; }
  return false;
}


function setupModalBackdropClose() {
  const modals = ['newProjectModal', 'settingsModal', 'versionHistoryModal', 'confirmModal', 'projectManagerModal', 'editProjectModal'];
  modals.forEach(id => {
    const modal = $(id);
    if (modal) {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) {
          if (id === 'newProjectModal') closeNewProjectModal();
          else if (id === 'settingsModal') closeSettingsModal();
          else if (id === 'versionHistoryModal') closeVersionHistory();
          else if (id === 'confirmModal') closeConfirmModal();
          else if (id === 'projectManagerModal') closeProjectManager();
          else if (id === 'editProjectModal') closeEditProjectModal();
        }
      });
    }
  });
}
