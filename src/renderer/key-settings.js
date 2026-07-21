// KeySettings 一致性中心 抽屉 UI
// 依赖：state.js / utils.js（toast/escapeHtml/escapeHtmlAttr/showConfirm） / document.js（selectDocument） / ui.js（renderDocTree）
//
// 安全规范（AGENTS.md）：
// - 所有用户可见字符串插入 HTML 文本上下文用 escapeHtml
// - 所有用户可控字符串插入 HTML 属性上下文（title/value/onclick 内字符串）用 escapeHtmlAttr
// - 动态绑定的点击事件改用 addEventListener + dataset，避免内联 onclick 拼接字符串被注入

const KS_UNREVIEWED_KEY_PREFIX = 'ks_unreviewed_count';
const KS_UNREVIEWED_THRESHOLD = 3; // 用户决策：累计 3 次生成未审核弹一次确认窗

let ksCurrentTab = 'pending';
let ksAllSettings = [];
let ksSyncStatuses = [];
let ksDrawerOpen = false;
// 保存 safeOn 返回的 unsubscribe，便于未来热重载/多窗口场景清理（m6）
let ksUnsubExtracted = null;
let ksUnsubSyncChanged = null;


/**
 * 构造按项目隔离的 localStorage key（M1：跨项目计数隔离）
 */
function buildUnreviewedKey(projectId) {
  return projectId ? `${KS_UNREVIEWED_KEY_PREFIX}:${projectId}` : KS_UNREVIEWED_KEY_PREFIX;
}


/**
 * 读取当前项目的未审核累计计数
 */
function readUnreviewedCount(projectId) {
  try {
    const raw = localStorage.getItem(buildUnreviewedKey(projectId));
    return parseInt(raw || '0', 10) || 0;
  } catch (_) {
    return 0;
  }
}


/**
 * 写入计数（容错）
 */
function writeUnreviewedCount(projectId, count) {
  try {
    localStorage.setItem(buildUnreviewedKey(projectId), String(count));
  } catch (_) {}
}


/**
 * 重置当前项目的未审核计数
 * 在用户实际审核后调用（M1：审核后重置，避免"已审核"仍被累计）
 */
function resetUnreviewedCount(projectId) {
  try {
    localStorage.removeItem(buildUnreviewedKey(projectId));
  } catch (_) {}
}


function setupKeySettings() {
  if (window.api?.keySettings?.onExtracted) {
    ksUnsubExtracted = window.api.keySettings.onExtracted((data) => {
      const payload = data || {};
      // M2：校验项目归属，避免跨项目误弹窗
      if (payload.projectId && state.currentProjectId && payload.projectId !== state.currentProjectId) {
        return;
      }
      const candidateCount = Number(payload.candidateCount) || 0;
      const docId = payload.docId;
      // 优先用后端 payload 中的 docTitle（m12：避免 state.documents 尚未刷新时找不到 doc）
      const docName = payload.docTitle
        || ((state.documents || []).find((d) => d.id === docId)?.title)
        || '文档';
      if (candidateCount > 0) {
        toast(`已从《${docName}》提取 ${candidateCount} 项 KeySettings 候选`, 'info', 4000);
        checkUnreviewedThreshold(candidateCount);
      } else {
        // M1：候选数 = 0 表示文档已稳定，重置计数
        resetUnreviewedCount(state.currentProjectId);
      }
    });
  }
  if (window.api?.keySettings?.onSyncStatusChanged) {
    ksUnsubSyncChanged = window.api.keySettings.onSyncStatusChanged(() => {
      refreshSyncStatuses();
    });
  }
  // M5：改用冒泡阶段 + preventDefault，避免 stopPropagation 影响其他模块的 Esc 处理
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ksDrawerOpen) {
      e.preventDefault();
      closeKeySettingsDrawer();
    }
  });
}


/**
 * 打开抽屉
 * M2：先 open + 显示 loading，再异步 fetch + render，避免用户点击后无反馈
 * M6：打开前关闭其他面板（selection-edit / 模态框），避免层叠
 */
async function openKeySettingsDrawer(tab) {
  if (!state.currentProjectId) {
    toast('请先选择项目', 'error');
    return;
  }
  // M6：关闭其他面板
  if (state.selectionEdit?.active && typeof closeSelectionEdit === 'function') {
    closeSelectionEdit();
  }
  // 关闭 confirm 模态框（若打开）
  if (typeof closeConfirmModal === 'function') {
    closeConfirmModal();
  }

  ksCurrentTab = tab || 'pending';
  ksDrawerOpen = true;

  // 先打开抽屉 + 显示 loading
  const drawer = $('ksDrawer');
  const overlay = $('ksDrawerOverlay');
  if (drawer) {
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
  }
  if (overlay) overlay.classList.add('open');
  const body = $('ksDrawerBody');
  if (body) {
    body.innerHTML = `<div class="ks-empty"><i data-lucide="loader-2" class="icon-32" style="animation:spin 1s linear infinite;"></i><p>加载中...</p></div>`;
    if (window.lucide) lucide.createIcons({ root: body });
  }

  // 再异步 fetch + render
  await Promise.all([fetchKeySettings(), fetchSyncStatuses()]);
  renderKeySettingsDrawer();
}


/**
 * 关闭抽屉
 * M3：清理编辑表单，但保留 ksCurrentTab（用户体验：下次打开记住上次 Tab）
 */
function closeKeySettingsDrawer() {
  const drawer = $('ksDrawer');
  const overlay = $('ksDrawerOverlay');
  if (drawer) {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
  }
  if (overlay) overlay.classList.remove('open');
  // M3：清理所有展开的编辑表单
  document.querySelectorAll('.ks-edit-form').forEach((f) => f.remove());
  ksDrawerOpen = false;
}


async function fetchKeySettings() {
  if (!state.currentProjectId) {
    ksAllSettings = [];
    return;
  }
  try {
    const result = await window.api.keySettings.list(state.currentProjectId, {
      verifiedOnly: false,
    });
    if (result.success) ksAllSettings = result.data || [];
    else {
      ksAllSettings = [];
      // m1：失败时给用户反馈
      toast('加载 KeySettings 失败', 'error');
    }
  } catch (e) {
    ksAllSettings = [];
    toast('加载 KeySettings 失败：' + (e.message || String(e)), 'error');
  }
}


async function fetchSyncStatuses() {
  if (!state.currentProjectId) {
    ksSyncStatuses = [];
    state.documentsSyncStatus = [];
    state.documentsSyncStatusMap = {};
    return;
  }
  try {
    const result = await window.api.keySettings.syncStatusList(state.currentProjectId);
    if (result.success) {
      ksSyncStatuses = result.data || [];
      state.documentsSyncStatus = ksSyncStatuses;
      // m3：构建 Map 缓存，renderDocTree O(1) 查找
      const map = {};
      for (const s of ksSyncStatuses) map[s.doc_id] = s;
      state.documentsSyncStatusMap = map;
    } else {
      ksSyncStatuses = [];
      state.documentsSyncStatus = [];
      state.documentsSyncStatusMap = {};
      toast('加载同步状态失败', 'error');
    }
  } catch (e) {
    ksSyncStatuses = [];
    state.documentsSyncStatus = [];
    state.documentsSyncStatusMap = {};
    toast('加载同步状态失败：' + (e.message || String(e)), 'error');
  }
}


function switchKeySettingsTab(tab) {
  ksCurrentTab = tab;
  const tabs = document.querySelectorAll('.ks-tab');
  tabs.forEach((t) => {
    const isActive = t.getAttribute('data-tab') === tab;
    t.classList.toggle('active', isActive);
    // M8：同步 aria-selected
    t.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
  // M8：更新 tabpanel 的 aria-labelledby
  const body = $('ksDrawerBody');
  if (body) body.setAttribute('aria-labelledby', `ks-tab-${tab}`);
  renderKeySettingsDrawerBody();
}


function renderKeySettingsDrawer() {
  const pendingCount = ksAllSettings.filter((s) => !s.verified_by_user).length;
  const verifiedCount = ksAllSettings.filter((s) => s.verified_by_user).length;
  const syncCount = ksSyncStatuses.length;
  const pendingEl = $('ksPendingCount');
  const verifiedEl = $('ksVerifiedCount');
  const syncEl = $('ksSyncCount');
  if (pendingEl) pendingEl.textContent = String(pendingCount);
  if (verifiedEl) verifiedEl.textContent = String(verifiedCount);
  if (syncEl) syncEl.textContent = String(syncCount);
  const tabs = document.querySelectorAll('.ks-tab');
  tabs.forEach((t) => {
    const isActive = t.getAttribute('data-tab') === ksCurrentTab;
    t.classList.toggle('active', isActive);
    t.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
  renderKeySettingsDrawerBody();
}


function renderKeySettingsDrawerBody() {
  const body = $('ksDrawerBody');
  if (!body) return;
  let html = '';
  if (ksCurrentTab === 'sync') {
    html = renderSyncTab();
  } else if (ksCurrentTab === 'verified') {
    const items = ksAllSettings.filter((s) => s.verified_by_user);
    html = renderItemsList(items, true);
  } else {
    const items = ksAllSettings.filter((s) => !s.verified_by_user);
    html = renderItemsList(items, false);
  }
  body.innerHTML = html;
  if (window.lucide) lucide.createIcons({ root: body });
  // C1：所有动态生成的交互元素绑定事件，避免内联 onclick
  bindKeySettingItemEvents(body);
}


function renderItemsList(items, verified) {
  if (!items || items.length === 0) {
    const msg = verified ? '暂无已确认的 KeySettings' : '暂无待审核的 KeySettings';
    return `<div class="ks-empty"><i data-lucide="inbox" class="icon-32"></i><p>${msg}</p></div>`;
  }
  return items.map((item) => renderKeySettingItem(item)).join('');
}


/**
 * 渲染单个 KeySetting 卡片
 * C1：所有属性上下文用 escapeHtmlAttr，所有文本上下文用 escapeHtml
 * C1：不使用内联 onclick，事件在 bindKeySettingItemEvents 中绑定
 */
function renderKeySettingItem(item) {
  const verified = !!item.verified_by_user;
  const sourceDoc = (state.documents || []).find((d) => d.id === item.source_doc_id);
  const sourceDocTitle = sourceDoc ? sourceDoc.title || '未命名文档' : '未知文档';
  const typeClass = `ks-item-type--${escapeHtml(item.value_type || 'string')}`;
  // M10：统一用模板字符串 + escapeHtml
  const sectionPart = item.source_section
    ? ` &gt; ${escapeHtml(item.source_section)}`
    : '';
  const actionsHtml = verified
    ? `<div class="ks-item-actions">
        <button class="btn-ghost btn-sm" data-action="update" data-id="${escapeHtmlAttr(item.id)}">
          <i data-lucide="edit-3" class="icon-12"></i>更新值
        </button>
      </div>`
    : `<div class="ks-item-actions">
        <button class="btn-primary btn-sm" data-action="verify" data-id="${escapeHtmlAttr(item.id)}">
          <i data-lucide="check" class="icon-12"></i>通过
        </button>
        <button class="btn-secondary btn-sm" data-action="update" data-id="${escapeHtmlAttr(item.id)}">
          <i data-lucide="edit-3" class="icon-12"></i>修改并通过
        </button>
        <button class="btn-ghost btn-sm" data-action="reject" data-id="${escapeHtmlAttr(item.id)}">
          <i data-lucide="x" class="icon-12"></i>拒绝
        </button>
      </div>`;
  // C1：quote 区域用 data-* 属性携带参数，不用内联 onclick
  const quoteHtml = item.source_quote
    ? `<div class="ks-item-quote" data-action="jump" data-doc-id="${escapeHtmlAttr(item.source_doc_id)}" data-quote="${escapeHtmlAttr(item.source_quote)}" title="点击在原文中定位" tabindex="0" role="button">
         <i data-lucide="quote" class="icon-12"></i>
         <span>${escapeHtml(item.source_quote)}</span>
       </div>`
    : '';
  return `
<div class="ks-item ks-item--${verified ? 'verified' : 'pending'}" data-id="${escapeHtmlAttr(item.id)}">
  <div class="ks-item-row">
    <span class="ks-item-key">${escapeHtml(item.key || '')}</span>
    <span class="ks-item-value">${escapeHtml(item.value || '')}${item.unit ? `<span class="ks-item-unit">${escapeHtml(item.unit)}</span>` : ''}</span>
  </div>
  <div class="ks-item-meta">
    <span class="ks-item-type ${typeClass}">${escapeHtml(item.value_type || 'string')}</span>
    <span class="ks-item-concept" title="${escapeHtmlAttr(item.concept || '')}">${escapeHtml(item.concept || '')}</span>
  </div>
  ${quoteHtml}
  <div class="ks-item-source">
    <i data-lucide="file-text" class="icon-12"></i>
    <span>${escapeHtml(sourceDocTitle)}${sectionPart}</span>
  </div>
  ${actionsHtml}
</div>`;
}


/**
 * C1：为抽屉内所有交互元素绑定事件，避免内联 onclick 拼接字符串被注入
 */
function bindKeySettingItemEvents(root) {
  if (!root) return;
  // verify / reject / update 按钮
  root.querySelectorAll('[data-action="verify"]').forEach((btn) => {
    btn.addEventListener('click', () => verifyKeySetting(btn.dataset.id));
  });
  root.querySelectorAll('[data-action="reject"]').forEach((btn) => {
    btn.addEventListener('click', () => rejectKeySetting(btn.dataset.id));
  });
  root.querySelectorAll('[data-action="update"]').forEach((btn) => {
    btn.addEventListener('click', () => updateAndVerifyKeySetting(btn.dataset.id));
  });
  // quote 跳转（支持键盘 Enter）
  root.querySelectorAll('[data-action="jump"]').forEach((el) => {
    el.addEventListener('click', () => jumpToQuote(el.dataset.docId, el.dataset.quote));
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        jumpToQuote(el.dataset.docId, el.dataset.quote);
      }
    });
  });
  // sync tab 的按钮
  root.querySelectorAll('[data-action="select-doc"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (typeof selectDocument === 'function') selectDocument(btn.dataset.docId);
    });
  });
  root.querySelectorAll('[data-action="clear-sync"]').forEach((btn) => {
    btn.addEventListener('click', () => clearDocSyncStatus(btn.dataset.docId));
  });
}


function renderSyncTab() {
  if (!ksSyncStatuses || ksSyncStatuses.length === 0) {
    return `<div class="ks-empty"><i data-lucide="check-circle-2" class="icon-32"></i><p>所有文档均已同步</p></div>`;
  }
  return ksSyncStatuses
    .map((s) => {
      const doc = (state.documents || []).find((d) => d.id === s.doc_id);
      const docTitle = doc ? doc.title || '未命名文档' : '未知文档';
      const docDeleted = !doc;
      const changes = s.pending_changes || [];
      const changesHtml = changes
        .map((c) => `
        <div class="ks-sync-change">
          <span class="ks-sync-key">${escapeHtml(c.key || '')}</span>
          <span class="ks-sync-values">
            <span class="ks-sync-old">${escapeHtml(c.old_value || '')}</span>
            <i data-lucide="arrow-right" class="icon-12"></i>
            <span class="ks-sync-new">${escapeHtml(c.new_value || '')}</span>
          </span>
        </div>`)
        .join('');
      // M7：文档已删除时显示"文档已删除"提示 + 清理按钮，不显示"查看文档"
      const docDeletedBanner = docDeleted
        ? `<div class="ks-sync-warning"><i data-lucide="alert-triangle" class="icon-12"></i>文档已删除，可清理残留状态</div>`
        : '';
      const viewDocBtn = docDeleted
        ? ''
        : `<button class="btn-secondary btn-sm" data-action="select-doc" data-doc-id="${escapeHtmlAttr(s.doc_id)}">
             <i data-lucide="external-link" class="icon-12"></i>查看文档
           </button>`;
      return `
<div class="ks-sync-item">
  <div class="ks-sync-item-header">
    <i data-lucide="file-warning" class="icon-14"></i>
    <span class="ks-sync-doc-name">${escapeHtml(docTitle)}</span>
    <span class="ks-sync-count">${changes.length} 项变更</span>
  </div>
  ${docDeletedBanner}
  <div class="ks-sync-changes">${changesHtml}</div>
  <div class="ks-sync-actions">
    ${viewDocBtn}
    <button class="btn-ghost btn-sm" data-action="clear-sync" data-doc-id="${escapeHtmlAttr(s.doc_id)}">
      <i data-lucide="check" class="icon-12"></i>${docDeleted ? '清理残留' : '标记已同步'}
    </button>
  </div>
</div>`;
    })
    .join('');
}


async function verifyKeySetting(id) {
  try {
    const result = await window.api.keySettings.verify(id);
    if (result.success) {
      toast('已通过该 KeySetting', 'success');
      // M1：审核动作成功后重置未审核计数
      resetUnreviewedCount(state.currentProjectId);
      await fetchKeySettings();
      renderKeySettingsDrawer();
    } else {
      toast('操作失败：' + (result.error || '未知错误'), 'error');
    }
  } catch (e) {
    toast('操作失败：' + (e.message || String(e)), 'error');
  }
}


function rejectKeySetting(id) {
  showConfirm(
    '拒绝该 KeySetting',
    '拒绝后将删除此候选项，确定吗？',
    async () => {
      try {
        const result = await window.api.keySettings.reject(id);
        if (result.success) {
          toast('已拒绝该 KeySetting', 'success');
          // M1：审核动作成功后重置未审核计数
          resetUnreviewedCount(state.currentProjectId);
          await fetchKeySettings();
          renderKeySettingsDrawer();
        } else {
          toast('操作失败：' + (result.error || '未知错误'), 'error');
        }
      } catch (e) {
        toast('操作失败：' + (e.message || String(e)), 'error');
      }
    },
    { danger: false },
  );
}


function updateAndVerifyKeySetting(id) {
  const item = ksAllSettings.find((s) => s.id === id);
  if (!item) {
    toast('未找到该 KeySetting', 'error');
    return;
  }
  // m11：id 是 ks_<uuid>，不会含特殊字符，直接用 CSS.escape
  const itemEl = document.querySelector(`.ks-item[data-id="${CSS.escape(id)}"]`);
  if (!itemEl) {
    toast('无法定位编辑区域', 'error');
    return;
  }
  const existingForm = itemEl.querySelector('.ks-edit-form');
  if (existingForm) {
    existingForm.remove();
    return;
  }
  const form = document.createElement('div');
  form.className = 'ks-edit-form';
  // C1：input value 用 escapeHtmlAttr 转义
  const keyVal = escapeHtmlAttr(item.key || '');
  const valueVal = escapeHtmlAttr(item.value || '');
  const unitVal = escapeHtmlAttr(item.unit || '');
  const typeOptions = ['number', 'formula', 'enum', 'string']
    .map((t) => `<option value="${t}" ${item.value_type === t ? 'selected' : ''}>${escapeHtml(t)}</option>`)
    .join('');
  form.innerHTML = `
    <div class="ks-edit-row">
      <label>显示名（可选）</label>
      <input type="text" class="ks-edit-key" value="${keyVal}" />
    </div>
    <div class="ks-edit-row">
      <label>数值（必填）</label>
      <input type="text" class="ks-edit-value" value="${valueVal}" />
    </div>
    <div class="ks-edit-row ks-edit-row-inline">
      <div class="ks-edit-field">
        <label>类型</label>
        <select class="ks-edit-type">${typeOptions}</select>
      </div>
      <div class="ks-edit-field">
        <label>单位（可选）</label>
        <input type="text" class="ks-edit-unit" value="${unitVal}" />
      </div>
    </div>
    <div class="ks-edit-actions">
      <button class="btn-secondary btn-sm" data-action="cancel-edit">取消</button>
      <button class="btn-primary btn-sm" data-action="submit-edit" data-id="${escapeHtmlAttr(id)}">提交并通过</button>
    </div>
  `;
  itemEl.appendChild(form);
  if (window.lucide) lucide.createIcons({ root: form });
  // C1：表单按钮用 addEventListener
  const cancelBtn = form.querySelector('[data-action="cancel-edit"]');
  if (cancelBtn) cancelBtn.addEventListener('click', () => form.remove());
  const submitBtn = form.querySelector('[data-action="submit-edit"]');
  if (submitBtn) submitBtn.addEventListener('click', () => submitKeySettingEdit(id));
  const valueInput = form.querySelector('.ks-edit-value');
  if (valueInput) valueInput.focus();
}


async function submitKeySettingEdit(id) {
  const form = document.querySelector(`.ks-item[data-id="${CSS.escape(id)}"] .ks-edit-form`);
  if (!form) return;
  const keyVal = form.querySelector('.ks-edit-key')?.value?.trim() || '';
  const value = form.querySelector('.ks-edit-value')?.value?.trim() || '';
  const value_type = form.querySelector('.ks-edit-type')?.value || 'string';
  const unit = form.querySelector('.ks-edit-unit')?.value?.trim() || '';
  if (!value) {
    toast('数值不能为空', 'error');
    return;
  }
  const patch = { value, value_type, unit };
  if (keyVal) patch.key = keyVal;
  try {
    const result = await window.api.keySettings.updateAndVerify(id, patch);
    if (result.success) {
      toast('已更新并通过', 'success');
      // M1：审核动作成功后重置未审核计数
      resetUnreviewedCount(state.currentProjectId);
      await fetchKeySettings();
      renderKeySettingsDrawer();
    } else {
      toast('操作失败：' + (result.error || '未知错误'), 'error');
    }
  } catch (e) {
    toast('操作失败：' + (e.message || String(e)), 'error');
  }
}


/**
 * 跳转到原文位置并高亮
 * M4：findTextNodeInRange 改用跨节点 TreeWalker 累加 textContent 匹配
 * M8：等待 selectDocument 完成后用 requestAnimationFrame 等下一帧
 */
async function jumpToQuote(docId, quote) {
  closeKeySettingsDrawer();
  if (!docId) {
    toast('未能在文档中定位原文', 'info');
    return;
  }
  if (state.currentDocumentId !== docId) {
    try {
      await selectDocument(docId);
    } catch (_) {
      toast('未能在文档中定位原文', 'info');
      return;
    }
  }
  // m8：等下一帧，确保 renderDocPreview 已渲染 DOM
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const contentEl = document.querySelector('.doc-preview-content');
  if (!contentEl || !quote) {
    toast('未能在文档中定位原文', 'info');
    return;
  }
  const found = findTextNodeInRange(contentEl, quote);
  if (!found) {
    toast('未能在文档中定位原文', 'info');
    return;
  }
  highlightRange(found.startNode, found.startOffset, found.endNode, found.endOffset);
}


/**
 * M4：跨节点 TreeWalker 累加 textContent 匹配 quote
 * 返回 { startNode, startOffset, endNode, endOffset } 或 null
 *
 * 算法：
 * 1. 遍历所有文本节点，累加 textContent 到全局字符串
 * 2. 在全局字符串中查找 quote
 * 3. 反向定位 quote 起止对应的 (node, offset)
 */
function findTextNodeInRange(root, quote) {
  if (!root || !quote) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  const nodes = [];
  let parts = [];
  let node;
  while ((node = walker.nextNode())) {
    const text = node.textContent || '';
    if (text.length === 0) continue;
    nodes.push({ node, text });
    parts.push(text);
  }
  const whole = parts.join('');
  const idx = whole.indexOf(quote);
  if (idx === -1) return null;

  // 反向定位起止 (node, offset)
  let cursor = 0;
  let startNode = null, startOffset = 0;
  let endNode = null, endOffset = 0;
  const end = idx + quote.length;

  for (const { node, text } of nodes) {
    const nodeEnd = cursor + text.length;
    if (startNode === null && idx < nodeEnd) {
      startNode = node;
      startOffset = idx - cursor;
    }
    if (endNode === null && end <= nodeEnd) {
      endNode = node;
      endOffset = end - cursor;
      break;
    }
    cursor = nodeEnd;
  }
  if (!startNode || !endNode) return null;
  return { startNode, startOffset, endNode, endOffset };
}


/**
 * 高亮一段 Range 并 2s 后移除
 * M4：surroundContents 跨节点会抛异常，改用 extractContents + appendChild + insertBefore
 */
function highlightRange(startNode, startOffset, endNode, endOffset) {
  try {
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    const mark = document.createElement('mark');
    mark.className = 'ks-highlight';
    // surroundContents 跨节点会抛异常；extractContents + appendChild 安全
    const fragment = range.extractContents();
    mark.appendChild(fragment);
    range.insertNode(mark);
    mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => {
      const parent = mark.parentNode;
      if (!parent) return;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      try { parent.normalize(); } catch (_) {}
    }, 2000);
  } catch (_) {
    try {
      startNode.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (_) {}
  }
}


/**
 * 刷新同步状态：fetch + 更新 state + 重新渲染 docTree
 * m5：当前规模可接受全量刷新；payload 增量信息未利用（cleared 字段），保持简单
 */
async function refreshSyncStatuses() {
  if (!state.currentProjectId) {
    state.documentsSyncStatus = [];
    state.documentsSyncStatusMap = {};
    ksSyncStatuses = [];
    return;
  }
  try {
    const result = await window.api.keySettings.syncStatusList(state.currentProjectId);
    if (result.success) {
      const data = result.data || [];
      state.documentsSyncStatus = data;
      ksSyncStatuses = data;
      // m3：构建 Map 缓存
      const map = {};
      for (const s of data) map[s.doc_id] = s;
      state.documentsSyncStatusMap = map;
      if (typeof renderDocTree === 'function') renderDocTree();
      if (ksDrawerOpen) {
        const syncEl = $('ksSyncCount');
        if (syncEl) syncEl.textContent = String(ksSyncStatuses.length);
        if (ksCurrentTab === 'sync') renderKeySettingsDrawerBody();
      }
    }
  } catch (_) {
    // 静默失败，避免频繁 toast 干扰
  }
}


async function clearDocSyncStatus(docId) {
  if (!docId) return;
  try {
    const result = await window.api.keySettings.syncStatusClear(docId);
    if (result.success) {
      toast('已标记为同步', 'success');
      // C2：只调用 refreshSyncStatuses（它内部已 fetch + renderDocTree + 更新抽屉）
      await refreshSyncStatuses();
      if (ksDrawerOpen) renderKeySettingsDrawer();
    } else {
      toast('操作失败：' + (result.error || '未知错误'), 'error');
    }
  } catch (e) {
    toast('操作失败：' + (e.message || String(e)), 'error');
  }
}


/**
 * 检查未审核累计阈值，达到 3 次时弹确认窗
 * M1：
 * - 按项目隔离计数（buildUnreviewedKey）
 * - 审核动作成功后调用 resetUnreviewedCount 重置
 * - candidateCount === 0 时重置（文档已稳定）
 */
function checkUnreviewedThreshold(candidateCount) {
  if (!candidateCount || candidateCount <= 0) return;
  const projectId = state.currentProjectId;
  let count = readUnreviewedCount(projectId);
  count += 1;
  writeUnreviewedCount(projectId, count);
  if (count >= KS_UNREVIEWED_THRESHOLD) {
    showConfirm(
      '是否审核 KeySettings？',
      `你已累计 ${count} 次生成未审核 KeySettings 候选，建议现在审核以确保跨文档数值一致性。`,
      () => openKeySettingsDrawer('pending'),
      { danger: false },
    );
    // 弹窗后重置计数（无论用户选择审核还是忽略，都不再连续弹）
    resetUnreviewedCount(projectId);
  }
}


window.setupKeySettings = setupKeySettings;
window.openKeySettingsDrawer = openKeySettingsDrawer;
window.closeKeySettingsDrawer = closeKeySettingsDrawer;
window.switchKeySettingsTab = switchKeySettingsTab;
window.verifyKeySetting = verifyKeySetting;
window.rejectKeySetting = rejectKeySetting;
window.updateAndVerifyKeySetting = updateAndVerifyKeySetting;
window.submitKeySettingEdit = submitKeySettingEdit;
window.jumpToQuote = jumpToQuote;
window.refreshSyncStatuses = refreshSyncStatuses;
window.clearDocSyncStatus = clearDocSyncStatus;
