// 选区编辑常量
const CONTEXT_LEN = 50; // 选区上下文锚点长度（字符）
const MAX_PANEL_WIDTH = 520; // 编辑面板最大宽度（px）
const PANEL_HEIGHT_RATIO = 0.7; // 面板高度占视口比例
const BUBBLE_HEIGHT = 34; // 浮层气泡高度（px）
const BUBBLE_DEBOUNCE_MS = 300; // 选区稳定后气泡显示延迟（ms）
const HIGHLIGHT_DURATION_MS = 600; // 替换文本高亮持续时间（ms）
const ANIMATION_FAST_MS = 100; // 快速动画时长（ms）
const ANIMATION_NORMAL_MS = 150; // 标准动画时长（ms）
const TEXTAREA_MAX_HEIGHT = 120; // textarea 最大高度（px）
const APPLY_DELAY_MS = 200; // 接受替换后延迟（ms）
const UNDO_TOAST_DURATION = 3000; // 撤销提示显示时长（ms）
const TOAST_FADE_MS = 200; // toast 消失动画时长（ms）
const SPACE_THRESHOLD = 20; // 空间判定阈值（px）

function getSelectionContext(contentEl, range) {
  const selectedText = range.toString();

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
  const contentEl =
    range.commonAncestorContainer.nodeType === 3
      ? range.commonAncestorContainer.parentElement?.closest('.doc-preview-content')
      : range.commonAncestorContainer.closest?.('.doc-preview-content');
  if (!contentEl || !contentEl.contains(range.commonAncestorContainer)) return null;
  const text = sel.toString().trim();
  if (text.length < 2) return null;
  return { contentEl, range, ...getSelectionContext(contentEl, range) };
}

function positionPanelNearSelection(panel, range) {
  const rect = range.getBoundingClientRect();
  const panelWidth = Math.min(MAX_PANEL_WIDTH, window.innerWidth - 48);
  const panelHeight = panel.offsetHeight || window.innerHeight * PANEL_HEIGHT_RATIO;

  let left = rect.left;
  let top;
  let placement = 'bottom';

  const spaceBelow = window.innerHeight - rect.bottom;
  const spaceAbove = rect.top;

  if (spaceBelow < panelHeight + SPACE_THRESHOLD && spaceAbove > panelHeight + SPACE_THRESHOLD) {
    placement = 'top';
  }

  left = Math.max(8, Math.min(left, window.innerWidth - panelWidth - 8));

  if (placement === 'bottom') {
    top = rect.bottom + 8;
  } else {
    top = rect.top - panelHeight - 8;
  }

  panel.style.position = 'fixed';
  panel.style.left = `${left}px`;
  panel.style.top = `${top}px`;
  panel.style.width = `${panelWidth}px`;
  panel.dataset.placement = placement;

  if (placement === 'top') {
    panel.style.transformOrigin = 'bottom center';
  } else {
    panel.style.transformOrigin = 'top center';
  }
}

function positionBubbleNearSelection(bubble, range) {
  const rect = range.getBoundingClientRect();
  const bubbleRect = bubble.getBoundingClientRect();
  const bubbleHeight = BUBBLE_HEIGHT;

  let left = rect.left;
  let top;
  let placement = 'bottom';

  const spaceBelow = window.innerHeight - rect.bottom;

  if (spaceBelow < bubbleHeight + SPACE_THRESHOLD) {
    placement = 'top';
  }

  left = Math.max(8, Math.min(left, window.innerWidth - bubbleRect.width - 8));

  if (placement === 'bottom') {
    top = rect.bottom + 6;
  } else {
    top = rect.top - bubbleHeight - 6;
  }

  bubble.style.position = 'fixed';
  bubble.style.left = `${left}px`;
  bubble.style.top = `${top}px`;
  bubble.dataset.placement = placement;
}

let selectionBubbleTimeout = null;
let selectionEditRequestToken = 0;
let selectionEditInvocation = null;
let selectionEditCancellationBarrier = Promise.resolve();

function setSelectionEditContext() {
  state.selectionEdit.projectId = state.currentProjectId;
  state.selectionEdit.conversationId = state.currentConversationId;
  state.selectionEdit.docId = state.currentDocumentId;
  state.selectionEdit.requestToken = ++selectionEditRequestToken;
}

function captureSelectionEditRequestContext() {
  const se = state.selectionEdit;
  return {
    projectId: se.projectId,
    conversationId: se.conversationId,
    docId: se.docId,
    requestToken: se.requestToken,
  };
}

function isSelectionEditTargetCurrent(context) {
  return !!(
    context &&
    context.projectId === state.currentProjectId &&
    context.conversationId === state.currentConversationId &&
    context.docId === state.currentDocumentId &&
    isChatContextReady() &&
    state.permissionMode === 'edit'
  );
}

function isCurrentSelectionEditRequest(context) {
  const se = state.selectionEdit;
  return !!(
    isSelectionEditTargetCurrent(context) &&
    se.active &&
    se.projectId === context.projectId &&
    se.conversationId === context.conversationId &&
    se.docId === context.docId &&
    se.requestToken === context.requestToken &&
    context.requestToken === selectionEditRequestToken
  );
}

function captureCurrentSelectionEditRequest() {
  const context = captureSelectionEditRequestContext();
  return isCurrentSelectionEditRequest(context) ? context : null;
}

function setupSelectionEdit() {
  window.api.chat.onEditSelectionToken((data) => {
    if (!data || !state.selectionEdit.streaming || !captureCurrentSelectionEditRequest()) return;
    state.selectionEdit.streamingText += data.token || '';
    updateSelectionEditPanel();
  });

  window.api.chat.onEditSelectionDone((data) => {
    if (!data || !captureCurrentSelectionEditRequest()) return;
    state.selectionEdit.streaming = false;
    state.selectionEdit.done = true;
    state.selectionEdit.streamingText = data.newText || state.selectionEdit.streamingText;
    updateSelectionEditPanel();
  });

  window.api.chat.onEditSelectionError((data) => {
    if (!data || !captureCurrentSelectionEditRequest()) return;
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

    if (selectionBubbleTimeout) {
      clearTimeout(selectionBubbleTimeout);
      selectionBubbleTimeout = null;
    }

    const contentEl = e.target.closest('.doc-preview-content');
    if (!contentEl) {
      hideSelectionBubble();
      return;
    }

    selectionBubbleTimeout = setTimeout(() => {
      const ctx = captureSelectionFromDOM();
      if (!ctx) {
        hideSelectionBubble();
        return;
      }
      showSelectionBubble(ctx.contentEl, ctx.range, ctx.selectedText, ctx.prefix, ctx.suffix);
    }, BUBBLE_DEBOUNCE_MS);
  });

  document.addEventListener('mousedown', (e) => {
    const bubble = $('selectionEditBubble');
    const panel = $('selectionEditPanel');
    const isInBubble = bubble && bubble.contains(e.target);
    const isInPanel = panel && panel.contains(e.target);
    const isInDocContent = e.target.closest('.doc-preview-content');

    if (bubble && !isInBubble && !isInPanel) {
      hideSelectionBubble();
    }
    if (panel && !isInPanel && !isInBubble && isInDocContent) {
      closeSelectionEdit();
    }
  });

  window.addEventListener(
    'scroll',
    (e) => {
      const panel = $('selectionEditPanel');
      if (panel && panel.contains(e.target)) return;
      if (state.selectionEdit.streaming) return;
      if (state.selectionEdit.active) {
        closeSelectionEdit();
      } else {
        hideSelectionBubble();
      }
    },
    true,
  );

  window.addEventListener('resize', () => {
    if (state.selectionEdit.active || $('selectionEditBubble')) {
      closeSelectionEdit();
      hideSelectionBubble();
    }
  });
}

function showSelectionBubble(contentEl, range, text, prefix, suffix) {
  hideSelectionBubble();
  setSelectionEditContext();
  state.selectionEdit.selectedText = text;
  state.selectionEdit.prefix = prefix || '';
  state.selectionEdit.suffix = suffix || '';
  state.selectionEdit._range = range;
  state.selectionEdit._contentEl = contentEl;
  const bubble = document.createElement('div');
  bubble.id = 'selectionEditBubble';
  bubble.className = 'selection-edit-bubble';
  bubble.innerHTML = `
    <button class="selection-edit-bubble-btn" onclick="startSelectionEdit()">
      <i aria-hidden="true" data-lucide="wand-2" class="icon-14"></i>
      AI 改写
    </button>
  `;
  document.body.appendChild(bubble);
  lucide.createIcons();
  positionBubbleNearSelection(bubble, range);
}

function wrapSelectionWithMark(range) {
  const mark = document.createElement('mark');
  mark.className = 'selection-active-mark';
  mark.id = 'selectionActiveMark';
  try {
    range.surroundContents(mark);
  } catch (e) {
    const contents = range.extractContents();
    mark.appendChild(contents);
    range.insertNode(mark);
  }
  return mark;
}

function unwrapSelectionMark() {
  const mark = $('selectionActiveMark');
  if (!mark) return;
  const parent = mark.parentNode;
  if (!parent) return;
  while (mark.firstChild) {
    parent.insertBefore(mark.firstChild, mark);
  }
  parent.removeChild(mark);
  parent.normalize();
}

function highlightReplacedText(newText) {
  if (!newText || newText.length < 2) return;
  const contentEl = document.querySelector('.doc-preview-content');
  if (!contentEl) return;
  const walker = document.createTreeWalker(contentEl, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const idx = node.textContent.indexOf(newText);
    if (idx !== -1 && idx + newText.length <= node.textContent.length) {
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + newText.length);
      const mark = document.createElement('mark');
      mark.className = 'replace-highlight';
      try {
        range.surroundContents(mark);
        setTimeout(() => {
          const p = mark.parentNode;
          if (!p) return;
          while (mark.firstChild) p.insertBefore(mark.firstChild, mark);
          p.removeChild(mark);
          p.normalize();
        }, HIGHLIGHT_DURATION_MS);
      } catch (e) {}
      return;
    }
  }
}

function hideSelectionBubble() {
  const bubble = $('selectionEditBubble');
  if (bubble) {
    bubble.style.animation = 'bubbleDisappear 100ms var(--ease-exit) forwards';
    setTimeout(() => bubble.remove(), ANIMATION_FAST_MS);
  }
  if (selectionBubbleTimeout) {
    clearTimeout(selectionBubbleTimeout);
    selectionBubbleTimeout = null;
  }
}

function startSelectionEdit() {
  hideSelectionBubble();
  if (
    !state.currentDocumentId ||
    !state.selectionEdit.selectedText ||
    !isSelectionEditTargetCurrent(captureSelectionEditRequestContext())
  ) {
    invalidateSelectionEditContext();
    return;
  }
  if (state.selectionEdit._range) {
    state.selectionEdit._markEl = wrapSelectionWithMark(state.selectionEdit._range);
  }
  state.selectionEdit.active = true;
  setSelectionEditContext();
  state.selectionEdit.instruction = '';
  state.selectionEdit.streamingText = '';
  state.selectionEdit.streaming = false;
  state.selectionEdit.done = false;
  renderSelectionEditPanel();
}

function triggerSelectionEditFromShortcut() {
  const ctx = captureSelectionFromDOM();
  if (!ctx) {
    toast('请先在文档区域选中文本', 'info');
    return;
  }
  showPreviewPanel();
  hideSelectionBubble();
  setSelectionEditContext();
  state.selectionEdit.selectedText = ctx.selectedText;
  state.selectionEdit.prefix = ctx.prefix;
  state.selectionEdit.suffix = ctx.suffix;
  state.selectionEdit._range = ctx.range;
  state.selectionEdit._contentEl = ctx.contentEl;
  state.selectionEdit._markEl = wrapSelectionWithMark(ctx.range);
  state.selectionEdit.active = true;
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

  const se = state.selectionEdit;
  const selectedWordCount = countWords(se.selectedText);
  const isAskMode = !isChatContextReady() || state.permissionMode !== 'edit';
  let panelHTML = '';

  if (!se.streaming && !se.done) {
    panelHTML = `
      <div class="selection-edit-panel" id="selectionEditPanel">
        <div class="selection-edit-panel-header">
          <i aria-hidden="true" data-lucide="wand-2" class="icon-14 icon-accent"></i>
          <span class="selection-edit-panel-title">AI 选区改写</span>
          ${isAskMode ? '<span class="selection-edit-panel-ask-badge"><i data-lucide="lock" class="icon-10"></i> 只读预览</span>' : ''}
          <span class="selection-edit-panel-wordcount">${selectedWordCount} 字</span>
          <button class="selection-edit-panel-close" onclick="closeSelectionEdit()" aria-label="关闭" tabindex="-1">
            <i aria-hidden="true" data-lucide="x" class="icon-14"></i>
          </button>
        </div>
        <div class="selection-edit-input-area">
          <div class="selection-edit-input-row">
            <textarea class="selection-edit-input" id="selectionEditInput" placeholder="描述修改意图，如：改成更正式的语气 / 补充数值平衡说明 / 精简表述..."
              aria-label="修改意图" rows="1"
              onkeydown="handleSelectionEditKeydown(event)"
              oninput="autoResizeTextarea(this)"></textarea>
            <button class="selection-edit-submit-btn" onclick="submitSelectionEdit()" aria-label="提交" id="selectionEditSubmitBtn">
              <i aria-hidden="true" data-lucide="arrow-right" class="icon-16"></i>
            </button>
          </div>
        </div>
      </div>
    `;
  } else {
    const closeBtn = `<button class="selection-edit-panel-close" onclick="closeSelectionEdit()" aria-label="关闭" tabindex="-1"><i aria-hidden="true" data-lucide="x" class="icon-14"></i></button>`;

    const thinkingHTML =
      se.streaming && !se.streamingText
        ? `
      <div class="selection-edit-thinking">
        <span class="thinking-dot"></span>
        <span class="thinking-dot"></span>
        <span class="thinking-dot"></span>
        <span class="selection-edit-thinking-text">AI 正在思考...</span>
      </div>
    `
        : '';

    const streamingActions = se.streaming
      ? `
      <div class="selection-edit-actions">
        <button class="selection-edit-btn-cancel-stream" onclick="cancelSelectionEditStream()" aria-label="取消生成">
          <i aria-hidden="true" data-lucide="square" class="icon-14"></i>
          取消生成
        </button>
      </div>
    `
      : '';

    const acceptBtnText = isAskMode ? '插入到文档' : '替换';
    const acceptBtnShortcut = isAskMode ? '' : ' (Enter)';
    const doneActions = se.done
      ? `
      <div class="selection-edit-actions">
        <button class="selection-edit-btn-cancel" onclick="rejectSelectionEdit()" aria-label="放弃修改">放弃</button>
        <button class="selection-edit-btn-accept" id="selectionEditAcceptBtn" onclick="acceptSelectionEdit()" aria-label="替换选中内容">
          <i aria-hidden="true" data-lucide="check" class="icon-14"></i>
          ${acceptBtnText}${acceptBtnShortcut}
        </button>
      </div>
    `
      : '';

    panelHTML = `
      <div class="selection-edit-panel" id="selectionEditPanel">
        <div class="selection-edit-panel-header">
          <i aria-hidden="true" data-lucide="wand-2" class="icon-14 icon-accent"></i>
          <span class="selection-edit-panel-title">${se.streaming ? 'AI 正在改写' : '改写建议'}</span>
          ${isAskMode ? '<span class="selection-edit-panel-ask-badge"><i data-lucide="lock" class="icon-10"></i> 只读预览</span>' : ''}
          ${closeBtn}
        </div>
        <div class="selection-edit-diff">
          <div class="selection-edit-diff-side selection-edit-diff-old">
            <div class="selection-edit-diff-label">原文 · ${selectedWordCount} 字</div>
            ${escapeHtml(se.selectedText)}
          </div>
          <div class="selection-edit-diff-side selection-edit-diff-new" id="selectionEditNewSide">
            <div class="selection-edit-diff-label">新文本${se.done ? ` · ${countWords(se.streamingText)} 字` : ''}</div>
            ${thinkingHTML}
            <span id="selectionEditNewText">${escapeHtml(se.streamingText)}</span>${se.streaming && se.streamingText ? '<span class="ai-cursor"></span>' : ''}
          </div>
        </div>
        ${streamingActions}
        ${doneActions}
      </div>
    `;
  }

  document.body.insertAdjacentHTML('beforeend', panelHTML);
  lucide.createIcons();

  const range = se._range;
  const panel = $('selectionEditPanel');
  if (panel && range) {
    positionPanelNearSelection(panel, range);
  }

  if (!se.streaming && !se.done) {
    const input = $('selectionEditInput');
    if (input) {
      input.focus();
      setTimeout(() => autoResizeTextarea(input), 0);
    }
  } else if (se.done && !isAskMode) {
    const btn = $('selectionEditAcceptBtn');
    if (btn) {
      btn.focus();
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !isAskMode) {
          e.preventDefault();
          acceptSelectionEdit();
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          closeSelectionEdit();
        }
      });
    }
  }
}

function autoResizeTextarea(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = Math.min(textarea.scrollHeight, TEXTAREA_MAX_HEIGHT) + 'px';
}

function handleSelectionEditKeydown(e) {
  const isAskMode = !isChatContextReady() || state.permissionMode !== 'edit';
  if (e.key === 'Enter' && !e.shiftKey) {
    if (!isAskMode) {
      e.preventDefault();
      submitSelectionEdit();
    }
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    closeSelectionEdit();
  }
}

function updateSelectionEditPanel() {
  if (!state.selectionEdit.active) return;
  const newTextEl = $('selectionEditNewText');
  if (newTextEl && state.selectionEdit.streaming) {
    newTextEl.textContent = state.selectionEdit.streamingText;
    const cursor = document.querySelector('.selection-edit-panel .ai-cursor');
    if (!cursor && state.selectionEdit.streamingText) {
      const newSide = $('selectionEditNewSide');
      if (newSide) {
        const cursorEl = document.createElement('span');
        cursorEl.className = 'ai-cursor';
        newSide.appendChild(cursorEl);
      }
    }
    return;
  }
  renderSelectionEditPanel();
}

async function submitSelectionEdit() {
  const contextBeforeBarrier = captureSelectionEditRequestContext();
  if (!isSelectionEditTargetCurrent(contextBeforeBarrier)) {
    toast('当前对话不是可编辑状态', 'info');
    return;
  }
  const input = $('selectionEditInput');
  if (!input) return;
  const instruction = input.value.trim();
  if (!instruction) {
    toast('请输入修改意图', 'error');
    input.focus();
    return;
  }
  await selectionEditCancellationBarrier;
  if (!isSelectionEditTargetCurrent(contextBeforeBarrier) || !state.selectionEdit.active) return;
  const requestContext = {
    ...contextBeforeBarrier,
    requestToken: contextBeforeBarrier.requestToken,
  };
  state.selectionEdit.requestToken = requestContext.requestToken;
  state.selectionEdit.instruction = instruction;
  state.selectionEdit.streaming = true;
  state.selectionEdit.streamingText = '';
  state.selectionEdit.done = false;
  renderSelectionEditPanel();
  const invocation = Promise.resolve(
    window.api.chat.editSelection(
      requestContext.docId,
      state.selectionEdit.selectedText,
      state.selectionEdit.prefix,
      state.selectionEdit.suffix,
      instruction,
    ),
  );
  selectionEditInvocation = { requestToken: requestContext.requestToken, promise: invocation };
  try {
    await invocation;
  } catch (e) {
    if (!isCurrentSelectionEditRequest(requestContext)) return;
    state.selectionEdit.streaming = false;
    updateSelectionEditPanel();
    toast('选区编辑失败：' + (e?.message || '请重试'), 'error');
  } finally {
    if (selectionEditInvocation?.requestToken === requestContext.requestToken) {
      selectionEditInvocation = null;
    }
  }
}

async function acceptSelectionEdit() {
  const se = state.selectionEdit;
  const requestContext = captureCurrentSelectionEditRequest();
  if (!requestContext || !se.done || !se.streamingText) return;
  const docId = se.docId;
  const oldText = se.selectedText;
  const prefix = se.prefix;
  const suffix = se.suffix;
  const replacedText = se.streamingText;

  const acceptBtn = $('selectionEditAcceptBtn');
  if (acceptBtn) acceptBtn.disabled = true;

  const panel = $('selectionEditPanel');
  if (panel) {
    panel.classList.add('closing');
  }

  try {
    const result = await window.api.chat.applySelectionEdit(
      docId,
      oldText,
      prefix,
      suffix,
      replacedText,
    );
    if (!isCurrentSelectionEditRequest(requestContext)) return;
    await new Promise((resolve) => setTimeout(resolve, APPLY_DELAY_MS));
    if (!isCurrentSelectionEditRequest(requestContext)) return;
    if (result.success) {
      showUndoToast(docId, result.data?.versionId);
      closeSelectionEdit();
      const refreshGuardToken = selectionEditRequestToken;
      try {
        const refreshed = await window.api.document.get(docId);
        if (
          refreshGuardToken !== selectionEditRequestToken ||
          !isSelectionEditTargetCurrent(requestContext)
        )
          return;
        if (refreshed.success && refreshed.data) {
          const idx = state.documents.findIndex((d) => d.id === docId);
          if (idx >= 0) state.documents[idx] = refreshed.data;
        }
      } catch (e) {
        if (
          refreshGuardToken !== selectionEditRequestToken ||
          !isSelectionEditTargetCurrent(requestContext)
        )
          return;
        reportError(e, '刷新替换后文档失败');
      }
      renderDocPreview();
      renderDocTree();
      highlightReplacedText(replacedText);
    } else {
      toast(result.error || '替换失败', 'error');
      if (panel) panel.classList.remove('closing');
      if (acceptBtn) acceptBtn.disabled = false;
    }
  } catch (e) {
    if (!isCurrentSelectionEditRequest(requestContext)) return;
    toast('替换失败：' + (e?.message || '请重试'), 'error');
    if (panel) panel.classList.remove('closing');
    if (acceptBtn) acceptBtn.disabled = false;
  }
}

function showUndoToast(docId, versionId) {
  const container = $('toastContainer');
  if (!container) return;

  const toastEl = document.createElement('div');
  toastEl.className = 'toast success toast-undo-toast';
  toastEl.innerHTML = `
    <i data-lucide="check" class="icon-14 toast-icon"></i>
    <span>已替换</span>
    <button class="toast-undo" type="button">撤销</button>
  `;
  container.appendChild(toastEl);
  lucide.createIcons();

  const undoBtn = toastEl.querySelector('.toast-undo');
  if (undoBtn) {
    undoBtn.addEventListener('click', () => undoSelectionEdit(docId, versionId, toastEl));
  }

  setTimeout(() => {
    if (toastEl.parentNode) {
      toastEl.style.opacity = '0';
      toastEl.style.transform = 'translateX(20px)';
      toastEl.style.transition = 'opacity 200ms var(--ease-exit), transform 200ms var(--ease-exit)';
      setTimeout(() => toastEl.remove(), TOAST_FADE_MS);
    }
  }, UNDO_TOAST_DURATION);
}

async function undoSelectionEdit(docId, versionId, toastEl) {
  try {
    const rollback = await window.api.document.versionRollback(versionId);
    if (rollback.success) {
      toast('已撤销替换', 'success');
      if (state.currentDocumentId === docId) {
        const refreshed = await window.api.document.get(docId);
        if (refreshed.success && refreshed.data) {
          const idx = state.documents.findIndex((d) => d.id === docId);
          if (idx >= 0) state.documents[idx] = refreshed.data;
          renderDocPreview();
        }
      }
      renderDocTree();
    } else {
      toast('撤销失败：' + (rollback.error || '未知错误'), 'error');
    }
  } catch (e) {
    toast('撤销失败', 'error');
  }
  if (toastEl) {
    toastEl.style.opacity = '0';
    toastEl.style.transform = 'translateX(20px)';
    toastEl.style.transition = 'opacity 200ms var(--ease-exit), transform 200ms var(--ease-exit)';
    setTimeout(() => toastEl.remove(), TOAST_FADE_MS);
  }
}

function rejectSelectionEdit() {
  closeSelectionEdit();
}

function cancelSelectionEditStream() {
  closeSelectionEdit();
  toast('已取消生成', 'info');
}

function closeSelectionEdit() {
  const wasStreaming = state.selectionEdit.streaming;
  const invocation = selectionEditInvocation?.promise;
  selectionEditRequestToken += 1;
  selectionEditInvocation = null;
  if (wasStreaming) {
    let cancellation;
    try {
      cancellation = Promise.resolve(window.api.chat.cancelEditSelection());
    } catch (_) {
      cancellation = Promise.resolve();
    }
    selectionEditCancellationBarrier = Promise.allSettled(
      invocation ? [cancellation, invocation] : [cancellation],
    ).then(() => undefined);
  }
  unwrapSelectionMark();
  const panel = $('selectionEditPanel');
  if (panel) {
    panel.classList.add('closing');
    setTimeout(() => panel.remove(), ANIMATION_NORMAL_MS);
  }
  hideSelectionBubble();
  state.selectionEdit.active = false;
  state.selectionEdit.projectId = null;
  state.selectionEdit.conversationId = null;
  state.selectionEdit.docId = null;
  state.selectionEdit.requestToken = null;
  state.selectionEdit.selectedText = '';
  state.selectionEdit.prefix = '';
  state.selectionEdit.suffix = '';
  state.selectionEdit.instruction = '';
  state.selectionEdit.streamingText = '';
  state.selectionEdit.streaming = false;
  state.selectionEdit.done = false;
  state.selectionEdit._range = null;
  state.selectionEdit._contentEl = null;
  state.selectionEdit._markEl = null;
}

function invalidateSelectionEditContext() {
  closeSelectionEdit();
  hideSelectionBubble();
}
