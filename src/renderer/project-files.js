const PROJECT_FILE_ICONS = {
  json: 'braces',
  spreadsheet: 'table-2',
  document: 'file-type-2',
};

let projectFilePreviewRequestToken = 0;
let projectFileRefreshRequestToken = 0;
let projectFileImportRequestToken = 0;
let projectFileChangedEventToken = 0;
const pendingProjectFileAttachmentRequests = new Set();

const projectFileName = (filePath) => {
  const segments = String(filePath || '').split('/');
  return segments[segments.length - 1] || filePath;
};

const formatProjectFileSize = (size) => {
  if (!Number.isFinite(size)) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
};

const appendProjectFileScanNotice = (list) => {
  if (!state.projectFilesTruncated) return;
  const notice = document.createElement('div');
  notice.className = 'project-file-scan-notice';
  notice.title = '项目目录内容较多，文件扫描已达安全上限';
  const icon = document.createElement('i');
  icon.setAttribute('aria-hidden', 'true');
  icon.dataset.lucide = 'triangle-alert';
  icon.className = 'icon-12';
  const text = document.createElement('span');
  text.textContent = '列表仅显示部分文件';
  notice.append(icon, text);
  list.appendChild(notice);
};

function renderProjectFileList() {
  const list = $('projectFileList');
  if (!list) return;
  list.replaceChildren();

  if (!state.currentProjectId) {
    const empty = document.createElement('div');
    empty.className = 'sidebar-empty sidebar-empty--compact';
    const message = document.createElement('p');
    message.textContent = '选择项目后查看文件';
    empty.appendChild(message);
    list.appendChild(empty);
    return;
  }

  if (state.projectFiles.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sidebar-empty sidebar-empty--compact';
    const message = document.createElement('p');
    message.textContent = '暂无项目文件';
    const importButton = document.createElement('button');
    importButton.type = 'button';
    importButton.className = 'project-file-empty-action';
    importButton.innerHTML =
      '<i aria-hidden="true" data-lucide="file-up" class="icon-12"></i><span>导入文件</span>';
    importButton.addEventListener('click', () => {
      void importProjectFiles();
    });
    empty.append(message, importButton);
    list.appendChild(empty);
    appendProjectFileScanNotice(list);
    lucide.createIcons({ root: list });
    return;
  }

  for (const file of state.projectFiles) {
    const row = document.createElement('div');
    row.className = 'project-file-row';
    const item = document.createElement('div');
    item.className = `project-file-item${file.path === state.currentProjectFilePath ? ' active' : ''}${file.readable ? '' : ' unreadable'}`;
    item.dataset.kind = file.kind;
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    item.title = file.readable
      ? `${file.path} · ${formatProjectFileSize(file.size)}`
      : file.reason || '该文件暂时无法读取';

    const icon = document.createElement('i');
    icon.setAttribute('aria-hidden', 'true');
    icon.dataset.lucide = PROJECT_FILE_ICONS[file.kind] || 'file';
    icon.className = 'icon-14';

    const name = document.createElement('span');
    name.className = 'project-file-name';
    name.textContent = file.name;

    const extension = document.createElement('span');
    extension.className = 'project-file-extension';
    extension.textContent = file.extension.slice(1).toUpperCase();

    const isAttached = state.attachedProjectFiles.includes(file.path);
    const attach = document.createElement('button');
    attach.className = `project-file-attach-btn${isAttached ? ' is-attached' : ''}`;
    attach.type = 'button';
    const attachmentContextReady = typeof isChatContextReady === 'function' && isChatContextReady();
    const attachmentRequestKey = `${state.currentProjectId}:${state.currentConversationId}:${file.path}`;
    attach.disabled =
      !file.readable ||
      !attachmentContextReady ||
      pendingProjectFileAttachmentRequests.has(attachmentRequestKey);
    attach.title = isAttached ? '从上下文移除' : '添加到上下文';
    attach.setAttribute('aria-label', attach.title);
    const attachIcon = document.createElement('i');
    attachIcon.setAttribute('aria-hidden', 'true');
    attachIcon.dataset.lucide = isAttached ? 'paperclip' : 'plus';
    attachIcon.className = 'icon-13';
    attach.appendChild(attachIcon);
    attach.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!file.readable) return;
      if (isAttached) detachProjectFile(file.path);
      else attachProjectFile(file.path);
    });

    const open = () => {
      if (file.readable) selectProjectFile(file.path);
      else toast(file.reason || '该文件暂时无法读取', 'error');
    };
    item.addEventListener('click', open);
    item.addEventListener('keydown', (event) => {
      if (event.target !== item) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open();
      }
    });
    item.append(icon, name, extension);
    row.append(item, attach);
    list.appendChild(row);
  }
  appendProjectFileScanNotice(list);
  lucide.createIcons({ root: list });
}

async function refreshProjectFiles() {
  const requestToken = ++projectFileRefreshRequestToken;
  if (!state.currentProjectId || !window.api.project?.listFiles) {
    state.projectFiles = [];
    state.projectFilesTruncated = false;
    renderProjectFileList();
    return true;
  }
  const projectId = state.currentProjectId;
  const isCurrentRequest = () =>
    requestToken === projectFileRefreshRequestToken && projectId === state.currentProjectId;
  try {
    const result = await window.api.project.listFiles(projectId);
    if (!isCurrentRequest()) return false;
    if (result?.success) {
      const scan = Array.isArray(result.data)
        ? { files: result.data, truncated: false }
        : result.data || { files: [], truncated: false };
      state.projectFiles = scan.files || [];
      state.projectFilesTruncated = scan.truncated === true;
    } else throw new Error(result?.error || '读取项目文件失败');
  } catch (error) {
    if (!isCurrentRequest()) return false;
    reportError(error, '读取项目文件失败');
    state.projectFiles = [];
    state.projectFilesTruncated = false;
    renderProjectFileList();
    return false;
  }
  if (!isCurrentRequest()) return false;
  renderProjectFileList();
  return true;
}

async function importProjectFiles() {
  if (!state.currentProjectId) {
    toast('请先选择项目', 'error');
    return;
  }
  if (state.projectSelectionPending) {
    toast('项目仍在加载，请稍后再导入', 'info');
    return;
  }
  const projectId = state.currentProjectId;
  const requestToken = ++projectFileImportRequestToken;
  const isCurrentRequest = () =>
    requestToken === projectFileImportRequestToken && projectId === state.currentProjectId;
  try {
    const result = await window.api.project.importFiles(projectId);
    if (!isCurrentRequest()) return;
    if (result?.code === 'CANCELLED') return;
    const failed = result?.data?.failed || [];
    if (!result?.success) {
      const firstFailure = failed[0];
      toast(
        firstFailure
          ? `「${firstFailure.sourceName}」未导入：${firstFailure.error}`
          : result?.error || '导入失败',
        'error',
      );
      return;
    }
    if (Array.isArray(result.data?.files)) {
      state.projectFiles = result.data.files;
      state.projectFilesTruncated = result.data?.truncated === true;
      renderProjectFileList();
    } else {
      await refreshProjectFiles();
      if (!isCurrentRequest()) return;
    }
    const imported = result.data?.imported || [];
    toast(
      result.data?.refreshError
        ? `${imported.length} 个文件已导入；列表刷新失败，请稍后重试`
        : failed.length > 0
          ? `已导入 ${imported.length} 个；${failed.length} 个未导入（${failed[0].sourceName}：${failed[0].error}）`
          : `已导入 ${imported.length} 个项目文件`,
      failed.length > 0 ? 'info' : 'success',
    );
    if (imported[0]?.path) {
      await selectProjectFile(imported[0].path);
      if (!isCurrentRequest()) return;
    }
  } catch (error) {
    if (!isCurrentRequest()) return;
    reportError(error, '导入项目文件失败');
    toast('导入项目文件失败', 'error');
  }
}

async function selectProjectFile(filePath) {
  if (state.selectionEdit?.active && typeof closeSelectionEdit === 'function') {
    closeSelectionEdit();
  }
  if (state.editingDocId) {
    const editor = $('docEditor');
    if (
      editor &&
      state.editOriginalContent !== null &&
      editor.value !== state.editOriginalContent
    ) {
      showConfirm('放弃修改', '当前文档有未保存的修改，切换文件将丢失修改。确定要继续吗？', () => {
        cancelEditDoc(true);
        void doSelectProjectFile(filePath);
      });
      return;
    }
    cancelEditDoc(true);
  }
  await doSelectProjectFile(filePath);
}

async function doSelectProjectFile(filePath) {
  state.currentDocumentId = null;
  state.currentProjectFilePath = filePath;
  state.projectFilePreviewCursor = 0;
  state.projectFilePreviewBackStack = [];
  state.projectFilePreviewSheet = null;
  state.projectFilePreview = null;
  showPreviewPanel();
  renderDocTree();
  renderProjectFileList();
  renderAttachmentChips();
  await loadProjectFilePreview(filePath, 0);
}

async function loadProjectFilePreview(filePath, cursor, sheet = state.projectFilePreviewSheet) {
  const requestToken = ++projectFilePreviewRequestToken;
  const requestedSheet = typeof sheet === 'string' && sheet.length > 0 ? sheet : null;
  state.projectFilePreviewCursor = cursor;
  state.projectFilePreviewSheet = requestedSheet;
  state.projectFilePreviewLoading = true;
  renderProjectFilePreview();
  const projectId = state.currentProjectId;
  const isCurrentRequest = () =>
    requestToken === projectFilePreviewRequestToken &&
    projectId === state.currentProjectId &&
    filePath === state.currentProjectFilePath;
  try {
    const result = await window.api.project.previewFile(
      projectId,
      filePath,
      cursor,
      requestedSheet || undefined,
    );
    if (!isCurrentRequest()) return;
    state.projectFilePreview = result?.success
      ? { success: true, data: result.data }
      : { success: false, error: result?.error || '无法预览该文件' };
    if (result?.success && result.data?.kind === 'spreadsheet') {
      state.projectFilePreviewSheet = result.data.selectedSheet || requestedSheet;
    }
  } catch (error) {
    if (!isCurrentRequest()) return;
    state.projectFilePreview = { success: false, error: error?.message || '无法预览该文件' };
  } finally {
    if (isCurrentRequest()) {
      state.projectFilePreviewLoading = false;
      renderProjectFilePreview();
    }
  }
}

const projectFileNextCursor = (data) => {
  if (!data) return null;
  if (data.kind === 'json') return data.nextOffset;
  if (data.kind === 'spreadsheet') return data.nextRowOffset;
  return data.nextBlock;
};

const projectFilePreviewPosition = (data) => {
  if (!data) return '';
  if (data.kind === 'json') {
    const start = data.totalLength > 0 ? (data.offset || 0) + 1 : 0;
    const end = (data.offset || 0) + String(data.content || '').length;
    return `${start}-${end} / ${data.totalLength || 0} 字符`;
  }
  if (data.kind === 'spreadsheet') {
    const sheet = (data.sheets || []).find((candidate) => candidate.name === data.selectedSheet);
    const total = sheet ? ` · 共 ${sheet.rows} 行 × ${sheet.columns} 列` : '';
    const range = String(data.selectedRange || '').match(/^([A-Z]+)([1-9]\d*):([A-Z]+)([1-9]\d*)/i);
    const visibleColumns = range
      ? spreadsheetColumnNumber(range[3]) - spreadsheetColumnNumber(range[1]) + 1
      : 0;
    const horizontalLimit =
      sheet && visibleColumns > 0 && sheet.columns > visibleColumns
        ? ` · 横向预览 ${visibleColumns} 列`
        : '';
    return `${data.selectedSheet || '工作表'} · ${data.selectedRange || '空范围'}${total}${horizontalLimit}`;
  }
  const start = data.totalBlocks > 0 ? (data.startBlock || 0) + 1 : 0;
  const end = (data.startBlock || 0) + (data.blocks?.length || 0);
  return `${start}-${end} / ${data.totalBlocks || 0} 个内容块`;
};

async function navigateProjectFilePreview(direction) {
  const data = state.projectFilePreview?.data;
  if (!data || state.projectFilePreviewLoading) return;
  if (direction === 'next') {
    const nextCursor = projectFileNextCursor(data);
    if (nextCursor === null || nextCursor === undefined) return;
    state.projectFilePreviewBackStack.push(state.projectFilePreviewCursor);
    await loadProjectFilePreview(state.currentProjectFilePath, nextCursor);
    return;
  }
  const previousCursor = state.projectFilePreviewBackStack.pop();
  if (previousCursor === undefined) return;
  await loadProjectFilePreview(state.currentProjectFilePath, previousCursor);
}

async function selectProjectFileSheet(sheetName) {
  const data = state.projectFilePreview?.data;
  if (
    !data ||
    data.kind !== 'spreadsheet' ||
    !(data.sheets || []).some((sheet) => sheet.name === sheetName) ||
    sheetName === state.projectFilePreviewSheet
  ) {
    return;
  }
  state.projectFilePreviewCursor = 0;
  state.projectFilePreviewBackStack = [];
  await loadProjectFilePreview(state.currentProjectFilePath, 0, sheetName);
}

const spreadsheetColumnName = (column) => {
  let current = column;
  let name = '';
  while (current > 0) {
    current -= 1;
    name = String.fromCharCode(65 + (current % 26)) + name;
    current = Math.floor(current / 26);
  }
  return name;
};

const spreadsheetColumnNumber = (name) => {
  let column = 0;
  for (const character of String(name || '').toUpperCase()) {
    column = column * 26 + character.charCodeAt(0) - 64;
  }
  return column || 1;
};

const spreadsheetCellText = (value) => {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return String(value);
  if (Object.prototype.hasOwnProperty.call(value, 'formula')) return `=${value.formula}`;
  if (Object.prototype.hasOwnProperty.call(value, 'mergedInto')) return `↳ ${value.mergedInto}`;
  if (Object.prototype.hasOwnProperty.call(value, 'hyperlink'))
    return value.text || value.hyperlink;
  if (Object.prototype.hasOwnProperty.call(value, 'error')) return value.error;
  return JSON.stringify(value);
};

function renderSpreadsheetPreview(container, data) {
  const wrap = document.createElement('div');
  wrap.className = 'project-file-sheet-wrap';
  const table = document.createElement('table');
  table.className = 'project-file-sheet';
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const columns = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const rangeStart = String(data.selectedRange || '').match(/^([A-Z]+)([1-9]\d*)/i);
  const startColumn = spreadsheetColumnNumber(rangeStart?.[1]);
  const startRow = rangeStart ? Number(rangeStart[2]) : (data.rowOffset || 0) + 1;
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  const corner = document.createElement('th');
  corner.textContent = data.selectedSheet || '';
  headRow.appendChild(corner);
  for (let column = 0; column < columns; column += 1) {
    const cell = document.createElement('th');
    cell.textContent = spreadsheetColumnName(startColumn + column);
    headRow.appendChild(cell);
  }
  head.appendChild(headRow);
  table.appendChild(head);

  const body = document.createElement('tbody');
  rows.forEach((row, rowIndex) => {
    const tr = document.createElement('tr');
    const rowNumber = document.createElement('th');
    rowNumber.textContent = String(startRow + rowIndex);
    tr.appendChild(rowNumber);
    for (let column = 0; column < columns; column += 1) {
      const td = document.createElement('td');
      const value = row[column];
      td.textContent = spreadsheetCellText(value);
      if (value && typeof value === 'object' && 'formula' in value) {
        td.title = `结果：${spreadsheetCellText(value.result)}`;
      } else if (value && typeof value === 'object' && 'mergedInto' in value) {
        td.className = 'project-file-sheet-merged';
        td.title = `合并到 ${value.mergedInto}`;
      } else {
        td.title = td.textContent;
      }
      tr.appendChild(td);
    }
    body.appendChild(tr);
  });
  table.appendChild(body);
  wrap.appendChild(table);
  container.appendChild(wrap);
}

function renderSpreadsheetSheetSwitcher(container, data) {
  const sheets = Array.isArray(data.sheets) ? data.sheets : [];
  if (sheets.length <= 1) return;
  container.hidden = false;

  const label = document.createElement('label');
  label.htmlFor = 'projectFileSheetSelect';
  label.textContent = '工作表';

  const select = document.createElement('select');
  select.id = 'projectFileSheetSelect';
  select.setAttribute('aria-label', '选择工作表');
  for (const sheet of sheets) {
    const option = document.createElement('option');
    option.value = sheet.name;
    option.textContent = sheet.name;
    select.appendChild(option);
  }
  select.value = data.selectedSheet || state.projectFilePreviewSheet || sheets[0].name;
  select.addEventListener('change', () => {
    void selectProjectFileSheet(select.value);
  });
  container.append(label, select);
}

function renderWordPreview(container, data) {
  const article = document.createElement('article');
  article.className = 'project-file-word';
  let activeTable = null;
  let activeTableIndex = null;
  for (const block of data.blocks || []) {
    if (block.type === 'table_row') {
      if (!activeTable || activeTableIndex !== block.tableIndex) {
        activeTable = document.createElement('table');
        activeTableIndex = block.tableIndex;
        article.appendChild(activeTable);
      }
      const row = document.createElement('tr');
      for (const value of block.cells || []) {
        const cell = document.createElement('td');
        cell.textContent = value;
        row.appendChild(cell);
      }
      if (block.truncated && Number(block.omittedCells) > 0) {
        const omitted = document.createElement('td');
        omitted.className = 'project-file-word-omitted';
        omitted.textContent = `另有 ${Number(block.omittedCells)} 个单元格未显示`;
        omitted.title = '该行内容超过安全预览上限，可让 Agent 按需读取更小范围';
        row.appendChild(omitted);
      }
      activeTable.appendChild(row);
      continue;
    }
    activeTable = null;
    activeTableIndex = null;
    const paragraph = document.createElement('p');
    paragraph.textContent = block.text || '';
    const style = String(block.style || '').toLowerCase();
    if (style.includes('title')) paragraph.className = 'word-title';
    else if (style.includes('heading')) paragraph.className = 'word-heading';
    article.appendChild(paragraph);
  }
  container.appendChild(article);
}

function renderProjectFilePreview() {
  const panel = $('docPreviewCard');
  if (!panel || !state.currentProjectFilePath) return;
  if (typeof hideCoveragePanelIfVisible === 'function') hideCoveragePanelIfVisible();
  const file = state.projectFiles.find(
    (candidate) => candidate.path === state.currentProjectFilePath,
  );
  const isAttached = state.attachedProjectFiles.includes(state.currentProjectFilePath);

  panel.innerHTML = `
    <div class="project-file-preview">
      <div class="doc-preview-header">
        <div class="doc-preview-title">
          <i aria-hidden="true" data-lucide="${PROJECT_FILE_ICONS[file?.kind] || 'file'}" class="icon-18"></i>
          <div>
            <h2></h2>
            <div class="project-file-preview-meta">
              <span class="project-file-preview-path"></span>
              <span class="project-file-preview-size"></span>
            </div>
          </div>
        </div>
        <div class="doc-preview-actions">
          <button class="btn-secondary-sm project-file-preview-attach" title="${isAttached ? '从上下文移除' : '添加到上下文'}" aria-label="${isAttached ? '从上下文移除' : '添加到上下文'}">
            <i aria-hidden="true" data-lucide="${isAttached ? 'paperclip' : 'paperclip-plus'}" class="icon-14"></i>
          </button>
          <button class="btn-secondary-sm project-file-preview-refresh" title="刷新预览" aria-label="刷新预览">
            <i aria-hidden="true" data-lucide="refresh-cw" class="icon-14"></i>
          </button>
        </div>
      </div>
      <div class="project-file-sheet-switcher" hidden></div>
      <div class="project-file-preview-body"></div>
      <div class="project-file-preview-pagination" hidden></div>
    </div>`;

  panel.querySelector('h2').textContent =
    file?.name || projectFileName(state.currentProjectFilePath);
  panel.querySelector('.project-file-preview-path').textContent = state.currentProjectFilePath;
  panel.querySelector('.project-file-preview-size').textContent = formatProjectFileSize(file?.size);
  panel.querySelector('.project-file-preview-attach').addEventListener('click', () => {
    if (isAttached) detachProjectFile(state.currentProjectFilePath);
    else attachProjectFile(state.currentProjectFilePath);
  });
  panel.querySelector('.project-file-preview-refresh').addEventListener('click', () => {
    void loadProjectFilePreview(state.currentProjectFilePath, state.projectFilePreviewCursor);
  });

  const body = panel.querySelector('.project-file-preview-body');
  if (state.projectFilePreviewLoading) {
    const loading = document.createElement('div');
    loading.className = 'project-file-preview-loading';
    loading.textContent = '正在读取文件...';
    body.appendChild(loading);
  } else if (!state.projectFilePreview?.success) {
    const error = document.createElement('div');
    error.className = 'project-file-preview-error';
    error.textContent = state.projectFilePreview?.error || '无法预览该文件';
    body.appendChild(error);
  } else {
    const data = state.projectFilePreview.data;
    if (data.kind === 'json') {
      const pre = document.createElement('pre');
      pre.className = 'project-file-json';
      pre.textContent = data.content || '';
      body.appendChild(pre);
    } else if (data.kind === 'spreadsheet') {
      renderSpreadsheetSheetSwitcher(panel.querySelector('.project-file-sheet-switcher'), data);
      renderSpreadsheetPreview(body, data);
    } else {
      renderWordPreview(body, data);
    }

    const nextCursor = projectFileNextCursor(data);
    const hasPrevious = state.projectFilePreviewBackStack.length > 0;
    const hasNext = nextCursor !== null && nextCursor !== undefined;
    const pagination = panel.querySelector('.project-file-preview-pagination');
    pagination.hidden = false;
    const label = document.createElement('span');
    label.textContent = projectFilePreviewPosition(data);
    pagination.appendChild(label);
    if (hasPrevious || hasNext) {
      const previous = document.createElement('button');
      previous.className = 'btn-secondary-sm';
      previous.type = 'button';
      previous.disabled = !hasPrevious;
      previous.title = '上一页';
      previous.setAttribute('aria-label', '上一页');
      previous.innerHTML = '<i aria-hidden="true" data-lucide="chevron-left" class="icon-14"></i>';
      previous.addEventListener('click', () => navigateProjectFilePreview('previous'));
      const next = document.createElement('button');
      next.className = 'btn-secondary-sm';
      next.type = 'button';
      next.disabled = !hasNext;
      next.title = '下一页';
      next.setAttribute('aria-label', '下一页');
      next.innerHTML = '<i aria-hidden="true" data-lucide="chevron-right" class="icon-14"></i>';
      next.addEventListener('click', () => navigateProjectFilePreview('next'));
      pagination.append(previous, next);
    }
  }
  lucide.createIcons({ root: panel });
}

async function attachProjectFile(filePath) {
  const attached = await updateProjectFileAttachment(filePath, true);
  if (attached) {
    toast(`已添加「${projectFileName(filePath)}」到上下文`, 'success');
  }
  return attached;
}

async function detachProjectFile(filePath) {
  return updateProjectFileAttachment(filePath, false);
}

async function updateProjectFileAttachment(filePath, shouldAttach) {
  const requestContext = captureChatContext();
  if (!requestContext.projectId || !requestContext.conversationId || !isChatContextReady()) {
    toast('当前对话尚未准备好，请稍后重试', 'info');
    return false;
  }
  const requestKey = `${requestContext.projectId}:${requestContext.conversationId}:${filePath}`;
  if (pendingProjectFileAttachmentRequests.has(requestKey)) return false;
  pendingProjectFileAttachmentRequests.add(requestKey);
  renderProjectFileList();
  try {
    const request = shouldAttach ? window.api.chat.attachFile : window.api.chat.detachFile;
    const result = await request(filePath, requestContext.projectId, requestContext.conversationId);
    if (!isCurrentChatContext(requestContext)) return false;
    if (!result?.success) {
      throw new Error(result?.error || (shouldAttach ? '添加失败' : '移除失败'));
    }
    if (!responseMatchesChatContext(result.data, requestContext)) return false;
    if (!Array.isArray(result.data.attachedFilePaths)) {
      throw new Error('附件状态无效，请重试');
    }
    state.attachedProjectFiles = [...new Set(result.data.attachedFilePaths)];
    renderProjectFileList();
    renderAttachmentChips();
    if (filePath === state.currentProjectFilePath) renderProjectFilePreview();
    return true;
  } catch (error) {
    if (isCurrentChatContext(requestContext)) {
      toast(`${shouldAttach ? '添加' : '移除'}文件失败：${error?.message || '请重试'}`, 'error');
    }
    return false;
  } finally {
    pendingProjectFileAttachmentRequests.delete(requestKey);
    if (isCurrentChatContext(requestContext)) renderProjectFileList();
  }
}

function setupProjectFiles() {
  renderProjectFileList();
  if (window.api.project?.onFileChanged) {
    window.api.project.onFileChanged(async (data) => {
      const generationContext = captureGenerationEventContext(data);
      if (!generationContext || data.projectId !== state.currentProjectId) return;
      const eventToken = ++projectFileChangedEventToken;
      const projectId = data.projectId;
      const filePath = data.path;
      const isCurrentEvent = () =>
        eventToken === projectFileChangedEventToken &&
        projectId === state.currentProjectId &&
        isActiveGenerationContext(generationContext);
      try {
        const refreshed = await refreshProjectFiles();
        if (!isCurrentEvent() || !refreshed) return;
        if (filePath === state.currentProjectFilePath) {
          await doSelectProjectFile(filePath);
          if (!isCurrentEvent()) return;
        }
      } catch (error) {
        if (!isCurrentEvent()) return;
        reportError(error, '刷新项目文件变更失败');
      }
    });
  }
}
