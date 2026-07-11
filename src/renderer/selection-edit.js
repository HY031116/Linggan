function getSelectionContext(contentEl, range) {
  const selectedText = range.toString();
  const CONTEXT_LEN = 50;

  const fullText = contentEl.textContent || '';

  const preRange = document.createRange();
  preRange.selectNodeContents(contentEl);
  preRange.setEnd(range.startContainer, range.startOffset);
  const beforeText = preRange.toString();

  const postRange = document.createRange();
  postRange.selectNodeContents(contentEl);
  postRange.setStart(range.endContainer, range.endOffset);
  const afterText = postRange.toString();

  const prefix = beforeText.slice(-CONTEXT_LEN);
  const suffix = afterText.slice(0, CONTEXT_LEN);

  return { selectedText, prefix, suffix };
}

function captureSelectionFromDOM() {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const contentEl = range.commonAncestorContainer.nodeType === 3
    ? range.commonAncestorContainer.parentElement?.closest('.doc-preview-content')
    : range.commonAncestorContainer.closest?.('.doc-preview-content');
  if (!contentEl || !contentEl.contains(range.commonAncestorContainer)) return null;
  const text = sel.toString().trim();
  if (text.length < 2) return null;
  return { contentEl, range, ...getSelectionContext(contentEl, range) };
}

function setupSelectionEdit() {
  window.api.chat.onEditSelectionToken((data) => {
    if (!data || !state.selectionEdit.streaming) return;
    state.selectionEdit.streamingText += data.token || '';
    updateSelectionEditPanel();
  });

  window.api.chat.onEditSelectionDone((data) => {
    state.selectionEdit.streaming = false;
    state.selectionEdit.done = true;
    state.selectionEdit.streamingText = data.newText || state.selectionEdit.streamingText;
    updateSelectionEditPanel();
  });

  window.api.chat.onEditSelectionError((data) => {
    const err = data.error || '未知错误';
    state.selectionEdit.streaming = false;
    if (err === '已取消') {
      closeSelectionEdit();
    } else {
      updateSelectionEditPanel();
      toast(`选区编辑失败：${err}`, 'error');
    }
  });

  document.addEventListener('mouseup', (e) => {
    if (state.editingDocId || state.selectionEdit.active) return;
    if (state.streamingDocId || state.aiPreviewDocId || state.aiUpdatingDocId) return;
    const contentEl = e.target.closest('.doc-preview-content');
    if (!contentEl) { hideSelectionBubble(); return; }
    setTimeout(() => {
      const ctx = captureSelectionFromDOM();
      if (!ctx) { hideSelectionBubble(); return; }
      showSelectionBubble(ctx.contentEl, ctx.range, ctx.selectedText, ctx.prefix, ctx.suffix);
    }, 10);
  });
}


function showSelectionBubble(contentEl, range, text, prefix, suffix) {
  hideSelectionBubble();
  state.selectionEdit.selectedText = text;
  state.selectionEdit.prefix = prefix || '';
  state.selectionEdit.suffix = suffix || '';
  const previewPanel = contentEl.closest('.workspace-preview');
  if (!previewPanel) return;
  const bubble = document.createElement('div');
  bubble.id = 'selectionEditBubble';
  bubble.className = 'selection-edit-bubble';
  bubble.innerHTML = `
    <button class="selection-edit-bubble-btn" onclick="startSelectionEdit()">
      <i aria-hidden="true" data-lucide="wand-2" class="icon-14"></i>
      AI 改写
    </button>
  `;
  const rect = range.getBoundingClientRect();
  const panelRect = previewPanel.getBoundingClientRect();
  bubble.style.left = `${Math.max(8, rect.left - panelRect.left)}px`;
  bubble.style.top = `${rect.bottom - panelRect.top + 4}px`;
  previewPanel.appendChild(bubble);
  lucide.createIcons();
}


function hideSelectionBubble() {
  const bubble = $('selectionEditBubble');
  if (bubble) bubble.remove();
}


function startSelectionEdit() {
  hideSelectionBubble();
  if (!state.currentDocumentId || !state.selectionEdit.selectedText) return;
  window.getSelection()?.removeAllRanges();
  state.selectionEdit.active = true;
  state.selectionEdit.docId = state.currentDocumentId;
  state.selectionEdit.instruction = '';
  state.selectionEdit.streamingText = '';
  state.selectionEdit.streaming = false;
  state.selectionEdit.done = false;
  renderSelectionEditPanel();
}


function triggerSelectionEditFromShortcut() {
  const ctx = captureSelectionFromDOM();
  if (!ctx) { toast('请先在文档区域选中文本', 'info'); return; }
  hideSelectionBubble();
  window.getSelection()?.removeAllRanges();
  state.selectionEdit.selectedText = ctx.selectedText;
  state.selectionEdit.prefix = ctx.prefix;
  state.selectionEdit.suffix = ctx.suffix;
  state.selectionEdit.active = true;
  state.selectionEdit.docId = state.currentDocumentId;
  state.selectionEdit.instruction = '';
  state.selectionEdit.streamingText = '';
  state.selectionEdit.streaming = false;
  state.selectionEdit.done = false;
  renderSelectionEditPanel();
}


function renderSelectionEditPanel() {
  const existing = $('selectionEditPanel');
  if (existing) existing.remove();
  if (!state.selectionEdit.active) return;

  const previewPanel = $('docPreviewCard');
  if (!previewPanel) return;

  const se = state.selectionEdit;
  const selectedWordCount = countWords(se.selectedText);
  const isAskMode = state.permissionMode === 'ask';
  let panelHTML = '';

  if (!se.streaming && !se.done) {
    panelHTML = `
      <div class="selection-edit-panel" id="selectionEditPanel">
        <div class="selection-edit-panel-header">
          <i aria-hidden="true" data-lucide="wand-2" class="icon-14 icon-accent"></i>
          <span>AI 选区编辑</span>
          <span style="margin-left:auto;color:var(--color-text-tertiary);font-size:var(--font-size-sm);">${selectedWordCount} 字选中</span>
          <button class="btn-secondary-sm" onclick="closeSelectionEdit()" style="padding:2px 6px;" aria-label="关闭" tabindex="-1">
            <i aria-hidden="true" data-lucide="x" class="icon-14"></i>
          </button>
        </div>
        <div class="selection-edit-instruction">
          <input type="text" id="selectionEditInput" placeholder="描述修改意图，如：改成更正式的语气 / 补充数值平衡说明 / 精简表述..."
            aria-label="修改意图"
            onkeydown="if(event.key==='Enter'){event.preventDefault();submitSelectionEdit();}if(event.key==='Escape'){event.preventDefault();closeSelectionEdit();}" />
          <button class="btn-primary-sm" onclick="submitSelectionEdit()" aria-label="提交">
            <i aria-hidden="true" data-lucide="arrow-right" class="icon-14"></i>
          </button>
        </div>
      </div>
    `;
  } else {
    const closeBtn = `<button class="btn-secondary-sm" onclick="closeSelectionEdit()" style="padding:2px 6px;" aria-label="关闭" tabindex="-1"><i aria-hidden="true" data-lucide="x" class="icon-14"></i></button>`;
    const streamingBadge = se.streaming ? '<span class="badge badge--streaming"><span class="badge--streaming-dot"></span>生成中</span>' : '';
    const streamingActions = se.streaming ? `
      <div class="selection-edit-actions">
        <button class="btn-secondary-sm" onclick="cancelSelectionEditStream()" aria-label="取消生成">
          <i aria-hidden="true" data-lucide="square" class="icon-14"></i>
          取消生成
        </button>
      </div>
    ` : '';
    const doneActions = se.done ? `
      <div class="selection-edit-actions">
        <button class="btn-secondary-sm" onclick="rejectSelectionEdit()" aria-label="放弃修改">放弃</button>
        <button class="btn-primary-sm" id="selectionEditAcceptBtn" onclick="acceptSelectionEdit()" aria-label="替换选中内容">
          <i aria-hidden="true" data-lucide="check" class="icon-14"></i>
          替换${isAskMode ? '' : ' (Enter)'}
        </button>
      </div>
    ` : '';

    panelHTML = `
      <div class="selection-edit-panel" id="selectionEditPanel">
        <div class="selection-edit-panel-header">
          <i aria-hidden="true" data-lucide="wand-2" class="icon-14 icon-accent"></i>
          <span>${se.streaming ? 'AI 正在改写...' : '改写结果'}</span>
          ${streamingBadge}
          <div style="margin-left:auto;">${closeBtn}</div>
        </div>
        <div class="selection-edit-diff">
          <div class="selection-edit-diff-side selection-edit-diff-old">
            <div style="color:var(--color-text-tertiary);font-size:var(--font-size-sm);margin-bottom:var(--space-1);">原文 (${selectedWordCount} 字)</div>
            ${escapeHtml(se.selectedText)}
          </div>
          <div class="selection-edit-diff-side selection-edit-diff-new" id="selectionEditNewSide">
            <div style="color:var(--color-text-tertiary);font-size:var(--font-size-sm);margin-bottom:var(--space-1);">新文本${se.done ? ` (${countWords(se.streamingText)} 字)` : ''}</div>
            <span id="selectionEditNewText">${escapeHtml(se.streamingText)}</span>${se.streaming ? '<span class="ai-cursor"></span>' : ''}
          </div>
        </div>
        ${streamingActions}
        ${doneActions}
      </div>
    `;
  }

  const wasFirstRender = !$('selectionEditPanel');
  previewPanel.insertAdjacentHTML('beforeend', panelHTML);
  lucide.createIcons();

  if (!se.streaming && !se.done) {
    const input = $('selectionEditInput');
    if (input) input.focus();
    trapFocusWithin($('selectionEditPanel'));
  } else if (se.done) {
    const btn = $('selectionEditAcceptBtn');
    if (btn) {
      btn.focus();
      trapFocusWithin($('selectionEditPanel'));
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); acceptSelectionEdit(); }
        if (e.key === 'Escape') { e.preventDefault(); closeSelectionEdit(); }
      });
    }
  }

  const panel = $('selectionEditPanel');
  if (panel && (wasFirstRender || se.done)) {
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}


function updateSelectionEditPanel() {
  if (!state.selectionEdit.active) return;
  const newTextEl = $('selectionEditNewText');
  if (newTextEl && state.selectionEdit.streaming) {
    newTextEl.textContent = state.selectionEdit.streamingText;
    return;
  }
  renderSelectionEditPanel();
}


function submitSelectionEdit() {
  const input = $('selectionEditInput');
  if (!input) return;
  const instruction = input.value.trim();
  if (!instruction) {
    toast('请输入修改意图', 'error');
    input.focus();
    return;
  }
  state.selectionEdit.instruction = instruction;
  state.selectionEdit.streaming = true;
  state.selectionEdit.streamingText = '';
  state.selectionEdit.done = false;
  renderSelectionEditPanel();
  window.api.chat.editSelection(
    state.selectionEdit.docId,
    state.selectionEdit.selectedText,
    state.selectionEdit.prefix,
    state.selectionEdit.suffix,
    instruction,
  );
}


async function acceptSelectionEdit() {
  const se = state.selectionEdit;
  if (!se.done || !se.streamingText) return;
  const result = await window.api.chat.applySelectionEdit(
    se.docId,
    se.selectedText,
    se.prefix,
    se.suffix,
    se.streamingText,
  );
  if (result.success) {
    toast('已替换', 'success');
    closeSelectionEdit();
    try {
      const refreshed = await window.api.document.get(se.docId);
      if (refreshed.success && refreshed.data) {
        const idx = state.documents.findIndex(d => d.id === se.docId);
        if (idx >= 0) state.documents[idx] = refreshed.data;
      }
    } catch (e) {}
    renderDocPreview();
    renderDocTree();
  } else {
    toast(result.error || '替换失败', 'error');
  }
}


function rejectSelectionEdit() {
  closeSelectionEdit();
}


function cancelSelectionEditStream() {
  window.api.chat.cancelEditSelection();
  closeSelectionEdit();
  toast('已取消生成', 'info');
}


function closeSelectionEdit() {
  if (state.selectionEdit.streaming) {
    window.api.chat.cancelEditSelection();
  }
  state.selectionEdit.active = false;
  state.selectionEdit.docId = null;
  state.selectionEdit.selectedText = '';
  state.selectionEdit.prefix = '';
  state.selectionEdit.suffix = '';
  state.selectionEdit.instruction = '';
  state.selectionEdit.streamingText = '';
  state.selectionEdit.streaming = false;
  state.selectionEdit.done = false;
  const panel = $('selectionEditPanel');
  if (panel) { releaseFocusWithin(panel); panel.remove(); }
}
