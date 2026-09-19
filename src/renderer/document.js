let documentSelectionRequestToken = 0;

function setupDocumentStreaming() {
  window.api.document.onStreamingStart((data) => {
    const generationContext = captureGenerationEventContext(data);
    if (!generationContext) return;
    const { documentId, title } = data;
    state.streamingDocId = documentId;
    state.streamingDocContent = '';
    const existingIdx = state.documents.findIndex((d) => d.id === documentId);
    const tempDoc = {
      id: documentId,
      project_id: state.currentProjectId,
      title: title || '正在生成...',
      content: '',
      word_count: 0,
      template_id: '',
      file_path: '',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    if (existingIdx >= 0)
      state.documents[existingIdx] = { ...state.documents[existingIdx], ...tempDoc };
    else state.documents.unshift(tempDoc);
    state.currentDocumentId = documentId;
    state.editingDocId = null;
    showPreviewPanel();
    renderDocTree();
    renderDocPreview();
  });

  window.api.document.onStreamingUpdate((data) => {
    const generationContext = captureGenerationEventContext(data);
    if (!generationContext) return;
    const { documentId, token } = data;
    if (!documentId || state.streamingDocId !== documentId) return;
    state.streamingDocContent += token;
    const docIdx = state.documents.findIndex((d) => d.id === documentId);
    if (docIdx >= 0) state.documents[docIdx].content = state.streamingDocContent;
    if (state.currentDocumentId === documentId) {
      renderDocPreview();
      const contentEl = document.querySelector('.doc-preview-content');
      if (contentEl && shouldAutoScroll(contentEl)) contentEl.scrollTop = contentEl.scrollHeight;
    }
  });

  window.api.document.onStreamingError(async (data) => {
    const generationContext = captureGenerationEventContext(data);
    if (!generationContext) return;
    const { documentId, error } = data;
    if (documentId) {
      try {
        const result = await window.api.document.get(documentId);
        if (!isActiveGenerationContext(generationContext)) return;
        if (result.success && result.data) {
          const docIdx = state.documents.findIndex((d) => d.id === documentId);
          if (docIdx >= 0) state.documents[docIdx] = result.data;
        }
      } catch (e) {
        if (!isActiveGenerationContext(generationContext)) return;
        reportError(e, '恢复文档失败');
      }
      if (!isActiveGenerationContext(generationContext)) return;
      if (state.streamingDocId === documentId) {
        state.streamingDocId = null;
        state.streamingDocContent = '';
      }
    }
    toast(`文档生成失败：${error || '未知错误'}`, 'error');
    if (state.currentDocumentId === documentId) {
      renderDocPreview();
      renderDocTree();
    }
  });

  window.api.document.onAiUpdating((data) => {
    const generationContext = captureGenerationEventContext(data);
    if (!generationContext) return;
    const { documentId, title, editSummary, isOnlyRename, creatingTitle, isCreating } = data;
    if (isCreating) {
      state.aiUpdatingDocId = null;
      state.aiUpdatingTitle = creatingTitle || '新文档';
      state.aiUpdatingMeta = { isCreating: true };
    } else if (documentId) {
      state.aiUpdatingDocId = documentId;
      state.aiUpdatingTitle = title || '当前文档';
      state.aiUpdatingMeta = { isOnlyRename, editSummary };
    }
    renderDocPreview();
    if (documentId && !state.currentDocumentId) {
      renderDocTree();
    }
  });

  window.api.document.onAiPreview((data) => {
    const generationContext = captureGenerationEventContext(data);
    if (!generationContext) return;
    const { documentId, content, title } = data;
    if (!documentId) return;
    showPreviewPanel();
    state.aiPreviewDocId = documentId;
    state.aiPreviewContent = content || '';
    if (title) state.aiPreviewTitle = title;
    let docIdx = state.documents.findIndex((d) => d.id === documentId);
    if (docIdx < 0) {
      state.documents.unshift({
        id: documentId,
        project_id: state.currentProjectId,
        title: title || '正在修改...',
        content: content || '',
        word_count: countWords(content || ''),
        template_id: '',
        file_path: '',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      docIdx = 0;
    }
    if (state.currentDocumentId === documentId) {
      renderDocPreview();
      const contentEl = document.querySelector('.doc-preview-content');
      if (contentEl && shouldAutoScroll(contentEl)) contentEl.scrollTop = contentEl.scrollHeight;
    } else {
      renderDocPreview();
      renderDocTree();
    }
  });

  window.api.document.onAiDone(async (data) => {
    const generationContext = captureGenerationEventContext(data);
    if (!generationContext) return;
    const { documentId } = data;
    state.aiPreviewDocId = null;
    state.aiPreviewContent = '';
    state.aiPreviewTitle = null;
    state.aiUpdatingDocId = null;
    state.aiUpdatingTitle = null;
    state.aiUpdatingMeta = null;
    if (documentId) {
      try {
        const result = await window.api.document.get(documentId);
        if (!isActiveGenerationContext(generationContext)) return;
        if (result.success && result.data) {
          const idx = state.documents.findIndex((d) => d.id === documentId);
          if (idx >= 0) state.documents[idx] = result.data;
          else state.documents.push(result.data);
        }
      } catch (e) {
        if (!isActiveGenerationContext(generationContext)) return;
        reportError(e, '刷新AI修改后的文档失败');
      }
    }
    if (!isActiveGenerationContext(generationContext)) return;
    renderDocPreview();
    renderDocTree();
  });
}

function setupDocumentEvents() {
  if (window.api.document.onCreated) {
    window.api.document.onCreated(async (data) => {
      const generationContext = captureGenerationEventContext(data);
      if (!generationContext) return;
      const { documentId } = data;
      const refreshed = await refreshDocs(generationContext.projectId, generationContext);
      if (!refreshed || !isActiveGenerationContext(generationContext)) return;
      if (documentId) {
        const doc = state.documents.find((d) => d.id === documentId);
        if (doc) {
          state.currentDocumentId = documentId;
          renderDocTree();
          await selectDocument(documentId);
          if (!isActiveGenerationContext(generationContext)) return;
        }
      }
    });
  }
  if (window.api.document.onUpdated) {
    window.api.document.onUpdated(async (data) => {
      const generationContext = captureGenerationEventContext(data);
      if (!generationContext) return;
      const { documentId } = data;
      if (state.currentDocumentId === documentId) {
        await refreshDoc(documentId, generationContext);
      } else {
        await refreshDocs(generationContext.projectId, generationContext);
      }
    });
  }

  // delete_document 工具删除成功后的广播：从文档树/当前预览/挂接附件中移除该文档
  // （删除前已由工具内确认卡片把关，此处只负责 UI 收口，assets 图片保留）
  if (window.api.document.onDeleted) {
    window.api.document.onDeleted((data) => {
      const documentId = data?.documentId;
      if (!documentId) return;
      // 防御跨项目事件串扰：文档在当前列表中且不属于当前项目时忽略
      const deletedDoc = state.documents.find((d) => d.id === documentId);
      if (deletedDoc && deletedDoc.project_id !== state.currentProjectId) return;
      state.documents = state.documents.filter((d) => d.id !== documentId);
      state.attachedDocs = state.attachedDocs.filter((id) => id !== documentId);
      if (state.currentDocumentId === documentId) {
        state.currentDocumentId = null;
        state.editingDocId = null;
        state.editOriginalContent = null;
      }
      if (typeof closeSelectionEdit === 'function' && state.selectionEdit?.active) {
        closeSelectionEdit();
      }
      renderAttachmentChips();
      renderDocTree();
      renderDocPreview();
      updateEmptyState();
      toast('文档「' + (data?.title || '未命名文档') + '」已被删除', 'info');
    });
  }
}

async function refreshDocs(projectId = state.currentProjectId, generationContext = null) {
  if (!projectId) return false;
  const isCurrentRequest = () =>
    projectId === state.currentProjectId &&
    (!generationContext || isActiveGenerationContext(generationContext));
  try {
    const result = await window.api.document.list(projectId);
    if (!isCurrentRequest()) return false;
    if (result.success) {
      const currentDocs = state.documents.filter((d) => d.project_id !== projectId);
      state.documents = [...currentDocs, ...result.data];
      renderDocTree();
    }
    return result.success === true;
  } catch (e) {
    if (!isCurrentRequest()) return false;
    reportError(e, '刷新文档列表失败');
    return false;
  }
}

async function refreshDoc(docId, generationContext = null) {
  const projectId = generationContext?.projectId ?? state.currentProjectId;
  const isCurrentRequest = () =>
    projectId === state.currentProjectId &&
    (!generationContext || isActiveGenerationContext(generationContext));
  try {
    const result = await window.api.document.get(docId);
    if (!isCurrentRequest()) return false;
    if (result.success && result.data) {
      const idx = state.documents.findIndex((d) => d.id === docId);
      if (idx >= 0) state.documents[idx] = result.data;
      else state.documents.push(result.data);
      renderDocPreview();
      renderDocTree();
    }
    return result.success === true;
  } catch (e) {
    if (!isCurrentRequest()) return false;
    reportError(e, '刷新文档失败');
    return false;
  }
}

function updateEditorStatus() {
  const editor = $('docEditor');
  if (!editor) return;
  const dirtyEl = $('editorDirty');
  const wordsEl = $('editorWordCount');
  const charsEl = $('editorCharCount');
  if (dirtyEl) {
    const isDirty =
      state.editOriginalContent !== null && editor.value !== state.editOriginalContent;
    dirtyEl.style.display = isDirty ? 'inline-flex' : 'none';
  }
  if (wordsEl) wordsEl.textContent = countWords(editor.value) + ' 字';
  if (charsEl) charsEl.textContent = editor.value.length + ' 字符';
}

function getEditorLineInfo(editor, pos) {
  const lineStart = editor.value.lastIndexOf('\n', pos - 1) + 1;
  const lineEnd = editor.value.indexOf('\n', pos);
  const actualEnd = lineEnd === -1 ? editor.value.length : lineEnd;
  const lineContent = editor.value.substring(lineStart, actualEnd);
  const cursorInLine = pos - lineStart;
  return { lineStart, lineEnd: actualEnd, lineContent, cursorInLine };
}

function getListPrefix(lineContent) {
  const unorderedMatch = lineContent.match(/^(\s*[-*+])\s/);
  if (unorderedMatch) return unorderedMatch[1] + ' ';
  const orderedMatch = lineContent.match(/^(\s*\d+)\.\s/);
  if (orderedMatch) {
    const num = parseInt(orderedMatch[1].trim(), 10);
    return orderedMatch[1].replace(/\d+$/, num + 1) + '. ';
  }
  const taskMatch = lineContent.match(/^(\s*[-*+]\s\[[ xX]\])\s/);
  if (taskMatch) return taskMatch[1].replace(/\[[xX]\]/, '[ ]') + ' ';
  const quoteMatch = lineContent.match(/^(\s*>\s?)/);
  if (quoteMatch && quoteMatch[1].trim().length > 0) return quoteMatch[1];
  return null;
}

function setupEditorShortcuts(editor) {
  if (editor._shortcutsBound) return;
  editor._shortcutsBound = true;

  editor.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      const indent = '  ';
      if (e.shiftKey) {
        const lineStart = editor.value.lastIndexOf('\n', start - 1) + 1;
        const before = editor.value.substring(0, lineStart);
        const after = editor.value.substring(lineStart);
        if (after.startsWith(indent)) {
          editor.value = before + after.substring(indent.length);
          const newPos = Math.max(lineStart, start - indent.length);
          editor.selectionStart = editor.selectionEnd =
            start === end ? newPos : newPos + (end - start);
        }
      } else if (start === end) {
        editor.value = editor.value.substring(0, start) + indent + editor.value.substring(end);
        editor.selectionStart = editor.selectionEnd = start + indent.length;
      } else {
        const selectedText = editor.value.substring(start, end);
        const indented = selectedText
          .split('\n')
          .map((line) => indent + line)
          .join('\n');
        editor.value = editor.value.substring(0, start) + indented + editor.value.substring(end);
        editor.selectionStart = start;
        editor.selectionEnd = start + indented.length;
      }
      updateEditorStatus();
      return;
    }

    if (
      e.key === 'Enter' &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.isComposing
    ) {
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      if (start === end) {
        const { lineStart, lineEnd, lineContent } = getEditorLineInfo(editor, start);
        const prefix = getListPrefix(lineContent);
        const isEmptyListItem = prefix && lineContent.trim() === prefix.trim();
        if (isEmptyListItem) {
          e.preventDefault();
          editor.value = editor.value.substring(0, lineStart) + editor.value.substring(lineEnd);
          const newPos = lineStart;
          editor.selectionStart = editor.selectionEnd = newPos;
          updateEditorStatus();
          return;
        }
        if (prefix) {
          e.preventDefault();
          editor.value =
            editor.value.substring(0, start) + '\n' + prefix + editor.value.substring(end);
          const newPos = start + 1 + prefix.length;
          editor.selectionStart = editor.selectionEnd = newPos;
          updateEditorStatus();
          return;
        }
      }
    }

    if (e.key === 'Backspace' && !e.isComposing) {
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      if (start === end) {
        const { lineStart, lineContent, cursorInLine } = getEditorLineInfo(editor, start);
        const listPrefixRegex = /^(\s*)(?:[-*+](?:\s\[[ xX]\])?|\d+\.|>)\s$/;
        if (cursorInLine > 0 && listPrefixRegex.test(lineContent)) {
          const prefixLen = lineContent.length;
          if (cursorInLine === prefixLen) {
            e.preventDefault();
            editor.value =
              editor.value.substring(0, lineStart) + editor.value.substring(lineStart + prefixLen);
            editor.selectionStart = editor.selectionEnd = lineStart;
            updateEditorStatus();
            return;
          }
        }
      }
    }

    if (
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.isComposing &&
      editor.selectionStart === editor.selectionEnd
    ) {
      const pairs = {
        '`': { pair: '`', skip: true },
        '[': { pair: ']()', placeholder: '链接文字' },
        '(': { pair: ')' },
        '{': { pair: '}' },
        '<': { pair: '>' },
        '"': { pair: '"', onlyAtStart: true },
        "'": { pair: "'", onlyAtStart: true },
      };
      const char = e.key;
      if (pairs[char]) {
        const pair = pairs[char];
        const pos = editor.selectionStart;
        const before = editor.value.substring(0, pos);
        const after = editor.value.substring(pos);
        const prevChar = pos > 0 ? before[pos - 1] : '';
        const nextChar = after.length > 0 ? after[0] : '';
        const isAlphaNum = (c) => /[a-zA-Z0-9\u4e00-\u9fa5]/.test(c);
        const isWordBoundary = (c) => !c || /[\s,.;:!?"'()\[\]{}<>]/.test(c);
        if (pair.skip && nextChar === char && isWordBoundary(prevChar)) {
          e.preventDefault();
          editor.selectionStart = editor.selectionEnd = pos + 1;
          return;
        }
        if (char === '[' && nextChar === ']') {
          e.preventDefault();
          editor.selectionStart = editor.selectionEnd = pos + 1;
          return;
        }
        const shouldPair = !pair.onlyAtStart || isWordBoundary(prevChar) || pos === 0;
        if (shouldPair && !(pair.onlyAtStart && isAlphaNum(prevChar))) {
          if (char === '[') {
            e.preventDefault();
            const placeholder = pair.placeholder || '';
            const insertText = char + placeholder + pair.pair;
            editor.value = before + insertText + after;
            const selStart = pos + 1;
            const selEnd = pos + 1 + placeholder.length;
            editor.selectionStart = selStart;
            editor.selectionEnd = selEnd;
            updateEditorStatus();
            return;
          }
          e.preventDefault();
          editor.value = before + char + pair.pair + after;
          editor.selectionStart = editor.selectionEnd = pos + 1;
          updateEditorStatus();
          return;
        }
      }
    }

    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.shiftKey && !e.altKey) {
      switch (e.key.toLowerCase()) {
        case 's':
          e.preventDefault();
          e.stopPropagation();
          saveDocEdit();
          return;
        case 'b':
          e.preventDefault();
          e.stopPropagation();
          wrapEditorSelection(editor, '**', '**', '粗体文字');
          return;
        case 'i':
          e.preventDefault();
          e.stopPropagation();
          wrapEditorSelection(editor, '*', '*', '斜体文字');
          return;
        case 'e':
          e.preventDefault();
          e.stopPropagation();
          wrapEditorSelection(editor, '`', '`', '代码');
          return;
        case 'k':
          e.preventDefault();
          e.stopPropagation();
          wrapEditorSelection(editor, '[', '](https://)', '链接文字');
          return;
        case 'enter':
          e.preventDefault();
          e.stopPropagation();
          saveDocEdit();
          return;
      }
    }
    if (mod && e.shiftKey && !e.altKey) {
      switch (e.key) {
        case '1':
          e.preventDefault();
          insertEditorLinePrefix(editor, '# ');
          return;
        case '2':
          e.preventDefault();
          insertEditorLinePrefix(editor, '## ');
          return;
        case '3':
          e.preventDefault();
          insertEditorLinePrefix(editor, '### ');
          return;
        case '`':
          e.preventDefault();
          wrapEditorSelection(editor, '```\n', '\n```', '代码块');
          return;
      }
    }
  });

  editor.addEventListener('input', updateEditorStatus);
}

function renderDocPreview(onComplete) {
  const previewPanel = $('docPreviewCard');
  if (state.currentProjectFilePath && typeof renderProjectFilePreview === 'function') {
    renderProjectFilePreview();
    return;
  }
  // 文档切换时隐藏覆盖度面板
  if (typeof hideCoveragePanelIfVisible === 'function') {
    hideCoveragePanelIfVisible();
  }
  if (!state.currentDocumentId) {
    const hasDocs = state.documents.some((d) => d.project_id === state.currentProjectId);
    const ctaHtml = hasDocs
      ? `<p>从左侧选择文档查看和编辑</p>`
      : state.currentProjectId && state.hasLLMConfig
        ? `<p>开始对话生成你的第一个游戏设计文档</p>
           <button class="btn-primary" onclick="useQuickPrompt('帮我生成一份完整的游戏设计文档')" style="margin-top:var(--space-4);">
             <i aria-hidden="true" data-lucide="sparkles" class="icon-16"></i>
             <span>生成 GDD</span>
           </button>`
        : !state.currentProjectId
          ? `<p>选择或创建项目后，即可生成和查看文档</p>`
          : `<p>请先配置 AI 模型才能生成文档</p>
             <button class="btn-secondary" onclick="openSettingsModal()" style="margin-top:var(--space-4);">
               <i aria-hidden="true" data-lucide="settings" class="icon-16"></i>
               <span>去配置</span>
             </button>`;

    const aiBanner = state.aiUpdatingDocId
      ? `
      <button class="doc-ai-banner" onclick="jumpToAiDoc()">
        <span class="doc-ai-banner-dot"></span>
        <span class="doc-ai-banner-text">
          ${state.aiUpdatingMeta?.isCreating ? 'AI 正在创建新文档' : 'AI 正在修改另一篇文档'}
          ${state.aiUpdatingTitle ? '：' + escapeHtml(state.aiUpdatingTitle) : ''}
        </span>
        <span class="doc-ai-banner-jump">
          <i aria-hidden="true" data-lucide="arrow-right" class="icon-12" style="vertical-align:-2px;"></i>
          查看
        </span>
      </button>`
      : '';

    previewPanel.innerHTML =
      aiBanner +
      `
      <div class="doc-preview-empty">
        <div class="preview-empty-mark">✧</div>
        <h3>文档预览</h3>
        ${ctaHtml}
      </div>`;
    lucide.createIcons();
    return;
  }

  const doc = state.documents.find((d) => d.id === state.currentDocumentId);
  if (!doc) return;

  const isStreaming = state.streamingDocId === doc.id;
  const isEditing = state.editingDocId === doc.id;
  const isAiPreview = state.aiPreviewDocId === doc.id && !isEditing;
  const isAiUpdating = state.aiUpdatingDocId === doc.id && !isEditing;
  const displayDoc = isAiPreview
    ? { ...doc, content: state.aiPreviewContent, title: state.aiPreviewTitle || doc.title }
    : doc;
  const docTitle = isStreaming
    ? doc.title.replace(/^正在生成：/, '')
    : displayDoc.title || '未命名文档';

  let statusBadges = '';
  if (isStreaming) {
    statusBadges += `<span class="badge badge--streaming"><span class="badge--streaming-dot"></span>生成中</span>`;
  }
  if (isAiUpdating && !isStreaming) {
    const summary = state.aiUpdatingMeta?.isOnlyRename
      ? '重命名中'
      : state.aiUpdatingMeta?.editSummary || '修改中';
    statusBadges += `<span class="badge badge--streaming"><span class="badge--streaming-dot"></span>AI ${escapeHtml(summary)}</span>`;
  }
  if (isAiPreview) {
    statusBadges += `<span class="badge badge--streaming" style="background:var(--color-accent-bg-strong);color:var(--color-accent);border-color:var(--color-accent-border);"><span class="badge--streaming-dot"></span>预览</span>`;
  }

  const renderContent = (content, withCursor) => {
    const html = renderMarkdown(
      content ||
        (isStreaming
          ? '*正在生成文档内容...*'
          : '*暂无内容。可以在左侧对话中让 AI 生成，或点击「编辑」直接撰写。*'),
    );
    if (withCursor) return html + '<span class="ai-cursor"></span>';
    return html;
  };

  const renderedHtml = renderContent(displayDoc.content || '', isStreaming || isAiPreview);
  const showToc = !isEditing && !isStreaming && !isAiPreview;
  const tocItems = showToc ? extractDocToc(renderedHtml) : [];
  const hasToc = tocItems.length >= 3;
  const tocHtml = hasToc ? renderDocToc(tocItems) : '';

  let actionButtons;
  const disableActions = isStreaming || isAiUpdating;
  if (isEditing) {
    actionButtons = `
      <button class="btn-secondary-sm" onclick="cancelEditDoc()">取消</button>
      <button class="btn-primary-sm" onclick="saveDocEdit()">
        <i aria-hidden="true" data-lucide="save" class="icon-14"></i>保存 (Ctrl+S)
      </button>`;
  } else {
    actionButtons = `
      ${
        hasToc
          ? `<button id="tocToggleBtn" class="btn-secondary-sm ${state.tocVisible ? 'active' : ''}" onclick="toggleToc()" title="目录" aria-label="目录" ${disableActions ? 'disabled' : ''}>
        <i aria-hidden="true" data-lucide="list" class="icon-14"></i>
      </button>`
          : ''
      }
      <button class="btn-secondary-sm" onclick="toggleCoveragePanel()" title="单文档覆盖度" aria-label="单文档覆盖度" ${disableActions ? 'disabled' : ''}>
        <i aria-hidden="true" data-lucide="layout-dashboard" class="icon-14"></i>
      </button>
      <button class="btn-secondary-sm" onclick="toggleProjectCoveragePanel()" title="项目级覆盖度（跨文档）" aria-label="项目级覆盖度" ${disableActions ? 'disabled' : ''}>
        <i aria-hidden="true" data-lucide="folder-tree" class="icon-14"></i>
      </button>
      <button class="btn-secondary-sm" onclick="startEditDoc()" ${disableActions ? 'disabled' : ''}>
        <i aria-hidden="true" data-lucide="pencil" class="icon-14"></i>
        <span>编辑</span>
      </button>
      <button class="btn-primary-sm" onclick="startAiEditFromDoc()" ${disableActions ? 'disabled' : ''}>
        <i aria-hidden="true" data-lucide="wand-2" class="icon-14"></i>
        <span>AI编辑</span>
      </button>
      <div class="doc-actions-menu-wrapper">
        <button class="btn-secondary-sm doc-actions-trigger" onclick="toggleDocActionsMenu(event)" title="更多" aria-label="更多">
          <i aria-hidden="true" data-lucide="more-horizontal" class="icon-14"></i>
        </button>
        ${
          state.docActionsMenuOpen
            ? `
          <div class="doc-actions-dropdown">
            <button class="doc-actions-item" onclick="closeDocActionsMenu(); openVersionHistory();" ${disableActions ? 'disabled' : ''}>
              <i aria-hidden="true" data-lucide="history" class="icon-14"></i>
              <span>历史</span>
            </button>
            <button class="doc-actions-item" onclick="closeDocActionsMenu(); exportCurrentDoc();" ${disableActions ? 'disabled' : ''}>
              <i aria-hidden="true" data-lucide="download" class="icon-14"></i>
              <span>导出</span>
            </button>
            <button class="doc-actions-item" onclick="closeDocActionsMenu(); openKeySettingsDrawer('pending');" ${disableActions ? 'disabled' : ''}>
              <!-- 评审 P1-12：KeySettings 此前仅有同步徽标/审核提醒两个动态入口 -->
              <i aria-hidden="true" data-lucide="sliders-horizontal" class="icon-14"></i>
              <span>关键设定</span>
            </button>
            <div class="doc-actions-divider"></div>
            <button class="doc-actions-item doc-actions-item--danger" onclick="closeDocActionsMenu(); deleteCurrentDoc();" ${disableActions ? 'disabled' : ''}>
              <i aria-hidden="true" data-lucide="trash-2" class="icon-14"></i>
              <span>删除</span>
            </button>
          </div>
        `
            : ''
        }
      </div>`;
  }

  const aiBanner =
    !isEditing && !isStreaming && state.aiUpdatingDocId && state.aiUpdatingDocId !== doc.id
      ? `
    <button class="doc-ai-banner" onclick="jumpToAiDoc()">
      <span class="doc-ai-banner-dot"></span>
      <span class="doc-ai-banner-text">
        AI 正在修改：${escapeHtml(state.aiUpdatingTitle || '另一篇文档')}
      </span>
      <span class="doc-ai-banner-jump">
        <i aria-hidden="true" data-lucide="arrow-right" class="icon-12" style="vertical-align:-2px;"></i>
        跳转查看
      </span>
    </button>`
      : '';

  const editorToolbar = isEditing
    ? `
    <div class="doc-editor-toolbar">
      <div class="doc-editor-toolbar-group">
        <button class="doc-toolbar-btn doc-toolbar-btn--bold" onclick="wrapEditorSelection($('docEditor'),'**','**','粗体')" title="粗体 (Ctrl+B)">B</button>
        <button class="doc-toolbar-btn doc-toolbar-btn--italic" onclick="wrapEditorSelection($('docEditor'),'*','*','斜体')" title="斜体 (Ctrl+I)">I</button>
        <button class="doc-toolbar-btn" onclick="wrapEditorSelection($('docEditor'),'\`','\`','代码')" title="行内代码 (Ctrl+E)">
          <i aria-hidden="true" data-lucide="code" class="icon-13"></i>
        </button>
        <button class="doc-toolbar-btn" onclick="wrapEditorSelection($('docEditor'),'~~','~~','删除线')" title="删除线">
          <i aria-hidden="true" data-lucide="strikethrough" class="icon-13"></i>
        </button>
      </div>
      <div class="doc-editor-toolbar-group">
        <button class="doc-toolbar-btn" onclick="insertEditorLinePrefix($('docEditor'),'# ')" title="一级标题 (Ctrl+Shift+1)">H1</button>
        <button class="doc-toolbar-btn" onclick="insertEditorLinePrefix($('docEditor'),'## ')" title="二级标题 (Ctrl+Shift+2)">H2</button>
        <button class="doc-toolbar-btn" onclick="insertEditorLinePrefix($('docEditor'),'### ')" title="三级标题 (Ctrl+Shift+3)">H3</button>
      </div>
      <div class="doc-editor-toolbar-group">
        <button class="doc-toolbar-btn" onclick="insertEditorLinePrefix($('docEditor'),'- ')" title="无序列表">
          <i aria-hidden="true" data-lucide="list" class="icon-13"></i>
        </button>
        <button class="doc-toolbar-btn" onclick="insertEditorLinePrefix($('docEditor'),'1. ')" title="有序列表">
          <i aria-hidden="true" data-lucide="list-ordered" class="icon-13"></i>
        </button>
        <button class="doc-toolbar-btn" onclick="insertEditorLinePrefix($('docEditor'),'> ')" title="引用">
          <i aria-hidden="true" data-lucide="quote" class="icon-13"></i>
        </button>
      </div>
      <div class="doc-editor-toolbar-group">
        <button class="doc-toolbar-btn" onclick="wrapEditorSelection($('docEditor'),'[','](https://)','链接文字')" title="链接 (Ctrl+K)">
          <i aria-hidden="true" data-lucide="link" class="icon-13"></i>
        </button>
        <button class="doc-toolbar-btn" onclick="wrapEditorSelection($('docEditor'),'\`\`\`\n','\n\`\`\`','代码块')" title="代码块 (Ctrl+Shift+\`)">
          <i aria-hidden="true" data-lucide="file-code" class="icon-13"></i>
        </button>
        <button class="doc-toolbar-btn" onclick="insertEditorLinePrefix($('docEditor'),'- [ ] ')" title="任务列表">
          <i aria-hidden="true" data-lucide="square" class="icon-13"></i>
        </button>
      </div>
    </div>`
    : '';

  const contentArea = isEditing
    ? `
    <div class="doc-editor-wrapper">
      <textarea id="docEditor" class="doc-editor-textarea" name="docEditor" spellcheck="false" autocomplete="off">${escapeHtml(doc.content || '')}</textarea>
      <div class="doc-editor-statusbar">
        <div class="doc-editor-statusbar-left">
          <span id="editorDirty" class="doc-editor-dirty" style="display:none;">未保存</span>
          <span id="editorWordCount">${countWords(doc.content || '')} 字</span>
          <span id="editorCharCount">${(doc.content || '').length} 字符</span>
          <span style="opacity:0.4;">·</span>
          <span>Markdown</span>
        </div>
        <div class="doc-editor-statusbar-right">
          <span class="doc-editor-shortcut-hint">Ctrl+S 保存 · Tab 缩进 · Ctrl+B/I 粗斜体</span>
        </div>
      </div>
    </div>
  `
    : `
    <div class="doc-preview-body">
      ${
        hasToc
          ? `
        <div class="doc-preview-toc-backdrop${state.tocVisible ? ' visible' : ''}" onclick="toggleToc()"></div>
        <div class="doc-preview-toc${state.tocVisible ? ' visible' : ''}" id="docPreviewToc">
          <div class="doc-preview-toc-inner">
            ${tocHtml}
          </div>
        </div>
      `
          : ''
      }
      <div class="doc-preview-content markdown-body${isStreaming ? ' ai-streaming' : ''}${isAiPreview ? ' ai-preview' : ''}">
        ${renderedHtml}
      </div>
    </div>`;

  previewPanel.innerHTML = `
    ${aiBanner}
    <div class="doc-preview-header">
      <div class="doc-preview-title">
        <i aria-hidden="true" data-lucide="${isEditing ? 'edit-3' : 'file-text'}" class="icon-16 icon-accent"></i>
        <span>${escapeHtml(docTitle)}.md</span>
        ${isEditing ? '<span class="badge badge--editing">编辑中</span>' : ''}
        ${statusBadges}
      </div>
      <div class="doc-preview-actions">${actionButtons}</div>
    </div>
    ${editorToolbar}
    ${contentArea}`;
  previewPanel.classList.remove('ai-editing');
  previewPanel.classList.toggle('editing-mode', isEditing);
  const prog = previewPanel.querySelector('.doc-edit-progress');
  if (prog) prog.remove();

  if (isEditing) {
    const editor = $('docEditor');
    if (editor) {
      setupEditorShortcuts(editor);
      updateEditorStatus();
    }
  } else if (showToc) {
    setupTocObserver();
  } else {
    teardownTocObserver();
  }
  lucide.createIcons();
  if (state.selectionEdit.active && !isEditing) {
    renderSelectionEditPanel();
  }
  if (typeof onComplete === 'function') {
    onComplete();
  }
}

function toggleToc() {
  state.tocVisible = !state.tocVisible;
  const tocEl = $('docPreviewToc');
  const backdrop = document.querySelector('.doc-preview-toc-backdrop');
  const tocBtn = $('tocToggleBtn');
  if (state.tocVisible) {
    if (tocEl) tocEl.classList.add('visible');
    if (backdrop) backdrop.classList.add('visible');
    if (tocBtn) tocBtn.classList.add('active');
  } else {
    if (tocEl) tocEl.classList.remove('visible');
    if (backdrop) backdrop.classList.remove('visible');
    if (tocBtn) tocBtn.classList.remove('active');
  }
}

function toggleDocActionsMenu(event) {
  if (event) event.stopPropagation();
  state.docActionsMenuOpen = !state.docActionsMenuOpen;
  renderDocPreview();
}

function closeDocActionsMenu() {
  if (!state.docActionsMenuOpen) return;
  state.docActionsMenuOpen = false;
  renderDocPreview(() => {
    const trigger = document.querySelector('.doc-actions-menu-wrapper > button');
    if (trigger) trigger.focus();
  });
}

function jumpToAiDoc() {
  if (state.aiUpdatingDocId) {
    selectDocument(state.aiUpdatingDocId);
  }
}

function extractDocToc(html) {
  if (!html) return [];
  const items = [];
  const re = /<(h[1-6])([^>]*) id="([^"]+)"[^>]*>(.*?)<\/\1>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    const level = parseInt(match[1].substring(1), 10);
    const id = match[3];
    const text = match[4]
      .replace(/<[^>]+>/g, '')
      .replace(/#\s*$/, '')
      .trim();
    if (text) items.push({ level, id, text });
  }
  return items;
}

function renderDocToc(items) {
  if (!items || items.length < 3) return '';
  const minLevel = Math.min(...items.map((i) => i.level));
  return `
    <div class="doc-toc-header">
      <i aria-hidden="true" data-lucide="list" class="icon-12"></i>
      <span>目录</span>
    </div>
    <nav class="doc-toc-nav" aria-label="文档目录">
      ${items
        .map((item) => {
          const indent = item.level - minLevel;
          return `<a href="#${item.id}" class="doc-toc-link doc-toc-link--${item.level}" data-target="${item.id}" style="padding-left: calc(var(--space-2) + ${indent} * var(--space-3));">${escapeHtml(item.text)}</a>`;
        })
        .join('')}
    </nav>
  `;
}

let tocObserver = null;
let tocScrollHandler = null;
let tocClickHandler = null;

function teardownTocObserver() {
  const contentEl = document.querySelector('.doc-preview-content');
  const tocEl = $('docPreviewToc');
  if (tocScrollHandler && contentEl) {
    contentEl.removeEventListener('scroll', tocScrollHandler);
  }
  if (tocClickHandler && tocEl) {
    tocEl.removeEventListener('click', tocClickHandler);
  }
  tocScrollHandler = null;
  tocClickHandler = null;
  tocObserver = null;
}

function setupTocObserver() {
  const tocEl = $('docPreviewToc');
  const contentEl = document.querySelector('.doc-preview-content');
  if (!tocEl || !contentEl) return;

  teardownTocObserver();

  const headings = contentEl.querySelectorAll('.doc-heading[id]');
  if (headings.length === 0) return;

  const navEl = tocEl.querySelector('.doc-toc-nav');
  let currentActiveId = '';

  const updateActive = () => {
    const scrollTop = contentEl.scrollTop;
    const headerOffset = 90;
    let activeId = '';
    for (const h of headings) {
      if (h.offsetTop - headerOffset <= scrollTop + 10) {
        activeId = h.id;
      } else {
        break;
      }
    }
    if (activeId === currentActiveId) return;
    currentActiveId = activeId;
    tocEl.querySelectorAll('.doc-toc-link').forEach((link) => {
      const isActive = link.getAttribute('data-target') === activeId;
      link.classList.toggle('active', isActive);
      if (isActive && navEl) {
        const linkRect = link.getBoundingClientRect();
        const navRect = navEl.getBoundingClientRect();
        if (linkRect.top < navRect.top + 4 || linkRect.bottom > navRect.bottom - 4) {
          link.scrollIntoView({ block: 'nearest' });
        }
      }
    });
  };

  tocScrollHandler = () => updateActive();
  contentEl.addEventListener('scroll', tocScrollHandler, { passive: true });

  tocClickHandler = (e) => {
    const link = e.target.closest('.doc-toc-link');
    if (!link) return;
    e.preventDefault();
    const targetId = link.getAttribute('data-target');
    const target = contentEl.querySelector(`#${CSS.escape(targetId)}`);
    if (target) {
      contentEl.scrollTo({ top: Math.max(0, target.offsetTop - 80), behavior: 'smooth' });
    }
    if (state.tocVisible) {
      state.tocVisible = false;
      tocEl.classList.remove('visible');
      const backdrop = document.querySelector('.doc-preview-toc-backdrop');
      if (backdrop) backdrop.classList.remove('visible');
      const tocBtn = $('tocToggleBtn');
      if (tocBtn) tocBtn.classList.remove('active');
    }
  };
  tocEl.addEventListener('click', tocClickHandler);

  requestAnimationFrame(() => updateActive());
}

async function selectDocument(docId) {
  if (state.editingDocId && state.editingDocId !== docId) {
    const editor = $('docEditor');
    if (
      editor &&
      state.editOriginalContent !== null &&
      editor.value !== state.editOriginalContent
    ) {
      showConfirm(
        '放弃修改',
        '当前文档有未保存的修改，切换文档将丢失修改。确定要继续吗？',
        async () => {
          cancelEditDoc(true);
          await doSelectDocument(docId);
        },
        { danger: false },
      );
      return;
    }
    cancelEditDoc(true);
  }
  await doSelectDocument(docId);
}

async function doSelectDocument(docId) {
  const requestToken = ++documentSelectionRequestToken;
  const projectId = state.currentProjectId;
  const isCurrentRequest = () =>
    requestToken === documentSelectionRequestToken &&
    projectId === state.currentProjectId &&
    docId === state.currentDocumentId;
  if (state.selectionEdit.active) closeSelectionEdit();
  state.currentProjectFilePath = null;
  state.projectFilePreview = null;
  state.projectFilePreviewCursor = 0;
  state.projectFilePreviewBackStack = [];
  state.currentDocumentId = docId;
  showPreviewPanel();
  renderDocTree();
  renderProjectFileList();
  renderAttachmentChips();
  try {
    const result = await window.api.document.get(docId);
    if (!isCurrentRequest()) return false;
    if (result.success && result.data) {
      const docIndex = state.documents.findIndex((d) => d.id === docId);
      if (docIndex >= 0) state.documents[docIndex] = result.data;
      else state.documents.push(result.data);
      renderDocPreview();
    } else {
      toast('加载文档失败', 'error');
      state.currentDocumentId = null;
      renderDocTree();
      renderDocPreview();
      renderAttachmentChips();
    }
  } catch (e) {
    if (!isCurrentRequest()) return false;
    reportError(e, '加载文档失败');
    toast('加载文档失败', 'error');
    state.currentDocumentId = null;
    renderDocTree();
    renderDocPreview();
    renderAttachmentChips();
  }
  if (!isCurrentRequest()) return false;
  if (typeof refreshSyncStatuses === 'function') {
    // 不 await，避免阻塞 selectDocument 调用方；refreshSyncStatuses 内部异步刷新徽标
    refreshSyncStatuses();
  }
  return true;
}

async function createNewDocument() {
  if (!state.currentProjectId) {
    openNewProjectModal();
    return;
  }
  useQuickPrompt('帮我生成一份完整的游戏设计文档');
}

async function deleteCurrentDoc() {
  const docId = state.currentDocumentId;
  const projectId = state.currentProjectId;
  if (!docId) return;
  if (state.isLoading) {
    toast('请先停止当前生成，再删除文档', 'info');
    return;
  }
  const doc = state.documents.find((d) => d.id === docId);
  if (!doc) return;
  showConfirm(
    '删除文档',
    `确定要删除文档「${doc.title || '未命名文档'}」吗？此操作不可恢复。`,
    async () => {
      if (state.isLoading) {
        toast('请先停止当前生成，再删除文档', 'info');
        return;
      }
      try {
        const result = await window.api.document.delete(docId);
        if (projectId !== state.currentProjectId) return;
        if (result.success) {
          toast('文档已删除', 'success');
          state.documents = state.documents.filter((d) => d.id !== docId);
          state.attachedDocs = state.attachedDocs.filter((id) => id !== docId);
          if (state.currentDocumentId === docId) state.currentDocumentId = null;
          state.editingDocId = null;
          state.editOriginalContent = null;
          renderAttachmentChips();
          renderDocTree();
          renderDocPreview();
          updateEmptyState();
          const projectDocs = state.documents.filter(
            (d) => d.project_id === state.currentProjectId,
          );
          if (projectDocs.length > 0) await selectDocument(projectDocs[0].id);
        } else toast('删除失败：' + result.error, 'error');
      } catch (e) {
        if (projectId === state.currentProjectId) toast('删除失败：' + e.message, 'error');
      }
    },
  );
}

function startEditDoc() {
  if (!state.currentDocumentId) return;
  if (state.isLoading) {
    toast('请等待AI生成完成', 'error');
    return;
  }
  if (state.selectionEdit.active) closeSelectionEdit();
  showPreviewPanel();
  const doc = state.documents.find((d) => d.id === state.currentDocumentId);
  state.editingDocId = state.currentDocumentId;
  state.editOriginalContent = doc ? doc.content : '';
  renderDocPreview();
  setTimeout(() => {
    const editor = $('docEditor');
    if (editor) editor.focus();
  }, 50);
}

function cancelEditDoc(force) {
  const editor = $('docEditor');
  if (
    !force &&
    editor &&
    state.editOriginalContent !== null &&
    editor.value !== state.editOriginalContent
  ) {
    showConfirm(
      '放弃修改',
      '你有未保存的修改，确定要放弃吗？',
      () => {
        state.editingDocId = null;
        state.editOriginalContent = null;
        renderDocPreview();
      },
      { danger: false },
    );
    return;
  }
  state.editingDocId = null;
  state.editOriginalContent = null;
  renderDocPreview();
}

async function saveDocEdit() {
  if (!state.currentDocumentId) return;
  const editor = $('docEditor');
  if (!editor) return;
  const newContent = editor.value;
  const doc = state.documents.find((d) => d.id === state.currentDocumentId);
  if (!doc) return;
  if (newContent === doc.content) {
    state.editingDocId = null;
    state.editOriginalContent = null;
    renderDocPreview();
    toast('内容未修改', 'info');
    return;
  }
  try {
    const result = await window.api.document.update(state.currentDocumentId, doc.title, newContent);
    if (result.success) {
      doc.content = newContent;
      state.editingDocId = null;
      state.editOriginalContent = null;
      try {
        const refreshed = await window.api.document.get(state.currentDocumentId);
        if (refreshed.success && refreshed.data) {
          const idx = state.documents.findIndex((d) => d.id === state.currentDocumentId);
          if (idx >= 0) state.documents[idx] = refreshed.data;
        }
      } catch (e) {}
      renderDocPreview();
      renderDocTree();
      if (
        typeof renderVersionList === 'function' &&
        $('versionHistoryModal')?.classList.contains('show')
      ) {
        try {
          const vResult = await window.api.document.versions(state.currentDocumentId);
          if (vResult.success) renderVersionList(vResult.data);
        } catch (e) {}
      }
      toast('文档已保存', 'success');
    } else toast('保存失败：' + result.error, 'error');
  } catch (e) {
    toast('保存失败：' + e.message, 'error');
  }
}

// ==========================================================================
// 选区级 AI 编辑
// ==========================================================================

let selectedVersionId = null;

async function openVersionHistory() {
  if (!state.currentDocumentId) {
    toast('请先选择文档', 'error');
    return;
  }
  selectedVersionId = null;
  $('rollbackVersionBtn').style.display = 'none';
  $('versionPreview').innerHTML = '<p class="version-preview-empty">选择一个版本查看内容</p>';
  openModal('versionHistoryModal');
  lucide.createIcons();
  try {
    const result = await window.api.document.versions(state.currentDocumentId);
    if (result.success) renderVersionList(result.data);
    else
      $('versionList').innerHTML =
        `<p class="version-error">加载失败：${escapeHtml(result.error || '未知错误')}</p>`;
  } catch (e) {
    $('versionList').innerHTML =
      `<p class="version-error">加载失败：${escapeHtml(e.message || String(e))}</p>`;
  }
}

function closeVersionHistory() {
  closeModal('versionHistoryModal');
  selectedVersionId = null;
}

function renderVersionList(versions) {
  const list = $('versionList');
  if (!versions || versions.length === 0) {
    list.innerHTML =
      '<p class="version-error" style="color:var(--color-text-tertiary);">暂无历史版本</p>';
    return;
  }
  const reasonLabels = {
    create: { label: '创建', class: 'version-reason--create' },
    manual_edit: { label: '手动编辑', class: 'version-reason--manual' },
    ai_edit: { label: 'AI修改', class: 'version-reason--ai' },
    gdd_generate: { label: 'GDD生成', class: 'version-reason--gdd' },
    rollback: { label: '版本回滚', class: 'version-reason--rollback' },
  };
  list.innerHTML = versions
    .map((v) => {
      const reason = reasonLabels[v.reason] || { label: v.reason, class: 'version-reason--manual' };
      const date = new Date(v.created_at + 'Z');
      const timeStr = date.toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
      return `<div class="version-item" data-vid="${v.id}" onclick="selectVersion('${v.id}')"><div class="version-item-header"><span class="version-reason ${reason.class}">${reason.label}</span><span class="version-time">${timeStr}</span></div><div class="version-wordcount">${v.word_count} 字</div></div>`;
    })
    .join('');
}

async function selectVersion(versionId) {
  selectedVersionId = versionId;
  $('rollbackVersionBtn').style.display = 'inline-flex';
  const list = $('versionList');
  list.querySelectorAll('.version-item').forEach((el) => el.classList.remove('selected'));
  const selectedEl = list.querySelector(`[data-vid="${versionId}"]`);
  if (selectedEl) selectedEl.classList.add('selected');
  try {
    const result = await window.api.document.versionGet(versionId);
    if (result.success) {
      const v = result.data;
      $('versionPreview').innerHTML =
        `<div class="version-preview-header">${new Date(v.created_at + 'Z').toLocaleString('zh-CN')} · ${v.word_count} 字</div><div class="doc-preview-content" style="font-size:13px;">${renderMarkdown(v.content || '')}</div>`;
      lucide.createIcons();
    } else {
      $('versionPreview').innerHTML =
        `<p class="version-error">加载失败：${escapeHtml(result.error || '未知错误')}</p>`;
    }
  } catch (e) {
    $('versionPreview').innerHTML =
      `<p class="version-error">加载失败：${escapeHtml(e.message || String(e))}</p>`;
  }
}

async function rollbackToSelectedVersion() {
  if (!selectedVersionId || !state.currentDocumentId) return;
  const doc = state.documents.find((d) => d.id === state.currentDocumentId);
  const docName = doc ? doc.title || '文档' : '当前文档';
  showConfirm(
    '版本回滚',
    `确定要将「${docName}」回滚到所选版本吗？当前内容将作为新版本自动保存，不会丢失历史。`,
    async () => {
      try {
        const result = await window.api.document.versionRollback(selectedVersionId);
        if (result.success) {
          toast('已回滚到所选版本', 'success');
          closeVersionHistory();
          await selectDocument(state.currentDocumentId);
          renderDocTree();
        } else {
          toast('回滚失败：' + result.error, 'error');
        }
      } catch (e) {
        toast('回滚失败：' + e.message, 'error');
      }
    },
    { danger: false },
  );
}

window.addEventListener('error', (e) => reportError(e.error, '全局错误'));
window.addEventListener('unhandledrejection', (e) => reportError(e.reason, '未处理的Promise拒绝'));
