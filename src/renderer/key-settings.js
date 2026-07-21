// KeySettings 一致性中心 抽屉 UI
// 依赖：state.js / utils.js（toast/escapeHtml/showConfirm） / document.js（selectDocument） / ui.js（renderDocTree）

const KS_UNREVIEWED_KEY = 'ks_unreviewed_count';
const KS_UNREVIEWED_THRESHOLD = 3;

let ksCurrentTab = 'pending';
let ksAllSettings = [];
let ksSyncStatuses = [];
let ksDrawerOpen = false;


function setupKeySettings() {
  if (window.api?.keySettings?.onExtracted) {
    window.api.keySettings.onExtracted((data) => {
      const payload = data || {};
      const candidateCount = Number(payload.candidateCount) || 0;
      const docId = payload.docId;
      const doc = (state.documents || []).find((d) => d.id === docId);
      const docName = doc ? doc.title || '文档' : '文档';
      if (candidateCount > 0) {
        toast(`已从《${docName}》提取 ${candidateCount} 项 KeySettings 候选`, 'info', 4000);
        checkUnreviewedThreshold(candidateCount);
      }
    });
  }
  if (window.api?.keySettings?.onSyncStatusChanged) {
    window.api.keySettings.onSyncStatusChanged(() => {
      refreshSyncStatuses();
    });
  }
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && ksDrawerOpen) {
        e.stopPropagation();
        closeKeySettingsDrawer();
      }
    },
    true,
  );
}


async function openKeySettingsDrawer(tab) {
  if (!state.currentProjectId) {
    toast('请先选择项目', 'error');
    return;
  }
  ksCurrentTab = tab || 'pending';
  await Promise.all([fetchKeySettings(), fetchSyncStatuses()]);
  renderKeySettingsDrawer();
  const drawer = $('ksDrawer');
  const overlay = $('ksDrawerOverlay');
  if (drawer) {
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
  }
  if (overlay) overlay.classList.add('open');
  ksDrawerOpen = true;
}


function closeKeySettingsDrawer() {
  const drawer = $('ksDrawer');
  const overlay = $('ksDrawerOverlay');
  if (drawer) {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
  }
  if (overlay) overlay.classList.remove('open');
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
    else ksAllSettings = [];
  } catch (_) {
    ksAllSettings = [];
  }
}


async function fetchSyncStatuses() {
  if (!state.currentProjectId) {
    ksSyncStatuses = [];
    state.documentsSyncStatus = [];
    return;
  }
  try {
    const result = await window.api.keySettings.syncStatusList(state.currentProjectId);
    if (result.success) {
      ksSyncStatuses = result.data || [];
      state.documentsSyncStatus = ksSyncStatuses;
    } else {
      ksSyncStatuses = [];
      state.documentsSyncStatus = [];
    }
  } catch (_) {
    ksSyncStatuses = [];
    state.documentsSyncStatus = [];
  }
}


function switchKeySettingsTab(tab) {
  ksCurrentTab = tab;
  const tabs = document.querySelectorAll('.ks-tab');
  tabs.forEach((t) => {
    t.classList.toggle('active', t.getAttribute('data-tab') === tab);
  });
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
    t.classList.toggle('active', t.getAttribute('data-tab') === ksCurrentTab);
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
}


function renderItemsList(items, verified) {
  if (!items || items.length === 0) {
    const msg = verified ? '暂无已确认的 KeySettings' : '暂无待审核的 KeySettings';
    return `<div class="ks-empty"><i data-lucide="inbox" class="icon-32"></i><p>${msg}</p></div>`;
  }
  return items.map((item) => renderKeySettingItem(item)).join('');
}


function renderKeySettingItem(item) {
  const verified = !!item.verified_by_user;
  const sourceDoc = (state.documents || []).find((d) => d.id === item.source_doc_id);
  const sourceDocTitle = sourceDoc ? sourceDoc.title || '未命名文档' : '未知文档';
  const quoteAttr = escapeHtml(JSON.stringify(item.source_quote || ''));
  const typeClass = `ks-item-type--${item.value_type || 'string'}`;
  const sectionPart = item.source_section
    ? ' &gt; ' + escapeHtml(item.source_section)
    : '';
  const actionsHtml = verified
    ? `<div class="ks-item-actions">
        <button class="btn-ghost btn-sm" onclick="updateAndVerifyKeySetting('${escapeHtml(item.id)}')">
          <i data-lucide="edit-3" class="icon-12"></i>更新值
        </button>
      </div>`
    : `<div class="ks-item-actions">
        <button class="btn-primary btn-sm" onclick="verifyKeySetting('${escapeHtml(item.id)}')">
          <i data-lucide="check" class="icon-12"></i>通过
        </button>
        <button class="btn-secondary btn-sm" onclick="updateAndVerifyKeySetting('${escapeHtml(item.id)}')">
          <i data-lucide="edit-3" class="icon-12"></i>修改并通过
        </button>
        <button class="btn-ghost btn-sm" onclick="rejectKeySetting('${escapeHtml(item.id)}')">
          <i data-lucide="x" class="icon-12"></i>拒绝
        </button>
      </div>`;
  const quoteHtml = item.source_quote
    ? `<div class="ks-item-quote" onclick="jumpToQuote('${escapeHtml(item.source_doc_id)}', ${quoteAttr})" title="点击在原文中定位">
         <i data-lucide="quote" class="icon-12"></i>
         <span>${escapeHtml(item.source_quote)}</span>
       </div>`
    : '';
  return `
<div class="ks-item ks-item--${verified ? 'verified' : 'pending'}" data-id="${escapeHtml(item.id)}">
  <div class="ks-item-row">
    <span class="ks-item-key">${escapeHtml(item.key || '')}</span>
    <span class="ks-item-value">${escapeHtml(item.value || '')}${item.unit ? '<span class="ks-item-unit">' + escapeHtml(item.unit) + '</span>' : ''}</span>
  </div>
  <div class="ks-item-meta">
    <span class="ks-item-type ${typeClass}">${escapeHtml(item.value_type || 'string')}</span>
    <span class="ks-item-concept" title="${escapeHtml(item.concept || '')}">${escapeHtml(item.concept || '')}</span>
  </div>
  ${quoteHtml}
  <div class="ks-item-source">
    <i data-lucide="file-text" class="icon-12"></i>
    <span>${escapeHtml(sourceDocTitle)}${sectionPart}</span>
  </div>
  ${actionsHtml}
</div>`;
}


function renderSyncTab() {
  if (!ksSyncStatuses || ksSyncStatuses.length === 0) {
    return `<div class="ks-empty"><i data-lucide="check-circle-2" class="icon-32"></i><p>所有文档均已同步</p></div>`;
  }
  return ksSyncStatuses
    .map((s) => {
      const doc = (state.documents || []).find((d) => d.id === s.doc_id);
      const docTitle = doc ? doc.title || '未命名文档' : '未知文档';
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
      return `
<div class="ks-sync-item">
  <div class="ks-sync-item-header">
    <i data-lucide="file-warning" class="icon-14"></i>
    <span class="ks-sync-doc-name">${escapeHtml(docTitle)}</span>
    <span class="ks-sync-count">${changes.length} 项变更</span>
  </div>
  <div class="ks-sync-changes">${changesHtml}</div>
  <div class="ks-sync-actions">
    <button class="btn-secondary btn-sm" onclick="selectDocument('${escapeHtml(s.doc_id)}')">
      <i data-lucide="external-link" class="icon-12"></i>查看文档
    </button>
    <button class="btn-ghost btn-sm" onclick="clearDocSyncStatus('${escapeHtml(s.doc_id)}')">
      <i data-lucide="check" class="icon-12"></i>标记已同步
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
  let itemEl = null;
  try {
    itemEl = document.querySelector(`.ks-item[data-id="${CSS.escape(id)}"]`);
  } catch (_) {
    itemEl = document.querySelector(`.ks-item[data-id="${id}"]`);
  }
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
  form.innerHTML = `
    <div class="ks-edit-row">
      <label>显示名（可选）</label>
      <input type="text" class="ks-edit-key" value="${escapeHtml(item.key || '')}" />
    </div>
    <div class="ks-edit-row">
      <label>数值（必填）</label>
      <input type="text" class="ks-edit-value" value="${escapeHtml(item.value || '')}" />
    </div>
    <div class="ks-edit-row ks-edit-row-inline">
      <div class="ks-edit-field">
        <label>类型</label>
        <select class="ks-edit-type">
          <option value="number" ${item.value_type === 'number' ? 'selected' : ''}>number</option>
          <option value="formula" ${item.value_type === 'formula' ? 'selected' : ''}>formula</option>
          <option value="enum" ${item.value_type === 'enum' ? 'selected' : ''}>enum</option>
          <option value="string" ${item.value_type === 'string' ? 'selected' : ''}>string</option>
        </select>
      </div>
      <div class="ks-edit-field">
        <label>单位（可选）</label>
        <input type="text" class="ks-edit-unit" value="${escapeHtml(item.unit || '')}" />
      </div>
    </div>
    <div class="ks-edit-actions">
      <button class="btn-secondary btn-sm" onclick="this.closest('.ks-edit-form').remove()">取消</button>
      <button class="btn-primary btn-sm" onclick="submitKeySettingEdit('${escapeHtml(id)}')">提交并通过</button>
    </div>
  `;
  itemEl.appendChild(form);
  if (window.lucide) lucide.createIcons({ root: form });
  const valueInput = form.querySelector('.ks-edit-value');
  if (valueInput) valueInput.focus();
}


async function submitKeySettingEdit(id) {
  let form = null;
  try {
    form = document.querySelector(`.ks-item[data-id="${CSS.escape(id)}"] .ks-edit-form`);
  } catch (_) {
    form = document.querySelector(`.ks-item[data-id="${id}"] .ks-edit-form`);
  }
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
      await fetchKeySettings();
      renderKeySettingsDrawer();
    } else {
      toast('操作失败：' + (result.error || '未知错误'), 'error');
    }
  } catch (e) {
    toast('操作失败：' + (e.message || String(e)), 'error');
  }
}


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
  await new Promise((resolve) => setTimeout(resolve, 150));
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
  try {
    const range = document.createRange();
    range.setStart(found.node, found.offset);
    range.setEnd(found.node, found.offset + quote.length);
    const mark = document.createElement('mark');
    mark.className = 'ks-highlight';
    range.surroundContents(mark);
    mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => {
      const parent = mark.parentNode;
      if (!parent) return;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      try {
        parent.normalize();
      } catch (_) {}
    }, 2000);
  } catch (_) {
    try {
      found.node.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (_) {}
  }
}


function findTextNodeInRange(root, quote) {
  if (!root || !quote) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let node;
  while ((node = walker.nextNode())) {
    const text = node.textContent || '';
    if (text.trim().length === 0) continue;
    const idx = text.indexOf(quote);
    if (idx !== -1) {
      return { node, offset: idx };
    }
  }
  return null;
}


async function refreshSyncStatuses() {
  if (!state.currentProjectId) {
    state.documentsSyncStatus = [];
    ksSyncStatuses = [];
    return;
  }
  try {
    const result = await window.api.keySettings.syncStatusList(state.currentProjectId);
    if (result.success) {
      state.documentsSyncStatus = result.data || [];
      ksSyncStatuses = state.documentsSyncStatus;
      if (typeof renderDocTree === 'function') renderDocTree();
      if (ksDrawerOpen) {
        const syncEl = $('ksSyncCount');
        if (syncEl) syncEl.textContent = String(ksSyncStatuses.length);
        if (ksCurrentTab === 'sync') renderKeySettingsDrawerBody();
      }
    }
  } catch (_) {
    // 静默失败
  }
}


async function clearDocSyncStatus(docId) {
  if (!docId) return;
  try {
    const result = await window.api.keySettings.syncStatusClear(docId);
    if (result.success) {
      toast('已标记为同步', 'success');
      await Promise.all([fetchSyncStatuses(), refreshSyncStatuses()]);
      if (ksDrawerOpen) renderKeySettingsDrawer();
    } else {
      toast('操作失败：' + (result.error || '未知错误'), 'error');
    }
  } catch (e) {
    toast('操作失败：' + (e.message || String(e)), 'error');
  }
}


function checkUnreviewedThreshold(candidateCount) {
  if (!candidateCount || candidateCount <= 0) return;
  let count = 0;
  try {
    const raw = localStorage.getItem(KS_UNREVIEWED_KEY);
    count = parseInt(raw || '0', 10) || 0;
  } catch (_) {
    count = 0;
  }
  count += 1;
  try {
    localStorage.setItem(KS_UNREVIEWED_KEY, String(count));
  } catch (_) {}
  if (count >= KS_UNREVIEWED_THRESHOLD) {
    showConfirm(
      '是否审核 KeySettings？',
      `你已累计 ${count} 次生成未审核 KeySettings 候选，建议现在审核以确保跨文档数值一致性。`,
      () => openKeySettingsDrawer('pending'),
      { danger: false },
    );
    try {
      localStorage.removeItem(KS_UNREVIEWED_KEY);
    } catch (_) {}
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
