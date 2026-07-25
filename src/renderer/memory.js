// 长期记忆中心 抽屉 UI
// 依赖：state.js / utils.js（toast/escapeHtml/escapeHtmlAttr/showConfirm）
//
// 安全规范（AGENTS.md）：
// - 所有用户可见字符串插入 HTML 文本上下文用 escapeHtml
// - 所有用户可控字符串插入 HTML 属性上下文用 escapeHtmlAttr
// - 动态绑定的点击事件改用 addEventListener + dataset，避免内联 onclick 拼接字符串被注入
//
// 与 KeySettings 的边界：
// - KeySettings = 项目内具体数值（硬约束），用户审核后注入 prompt 标注"必须原样使用"
// - Memory = 软背景（偏好/决策/教训/脉络），注入 prompt 标注"参考背景"

const MEM_TYPE_LABELS = {
  preference: '用户偏好',
  design_decision: '设计决策',
  lesson: '历史教训',
  project_arc: '项目脉络',
};

const MEM_TYPE_ICONS = {
  preference: 'user',
  design_decision: 'compass',
  lesson: 'alert-circle',
  project_arc: 'git-branch',
};

let memCurrentTab = 'pending';
let memAllMemories = [];
let memDrawerOpen = false;
let memSearchKeyword = '';
let memUnsubExtracted = null;
let memUnsubChanged = null;

/**
 * 打开记忆抽屉
 * 先 open + 显示 loading，再异步 fetch + render
 */
async function openMemoryDrawer(tab) {
  // M6：关闭其他面板
  if (state.selectionEdit?.active && typeof closeSelectionEdit === 'function') {
    closeSelectionEdit();
  }
  if (typeof closeConfirmModal === 'function') closeConfirmModal();
  if (typeof closeKeySettingsDrawer === 'function') closeKeySettingsDrawer();

  memCurrentTab = tab || 'pending';
  memDrawerOpen = true;
  memSearchKeyword = '';

  const drawer = $('memoryDrawer');
  const overlay = $('memoryDrawerOverlay');
  if (drawer) {
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
  }
  if (overlay) overlay.classList.add('open');
  const body = $('memoryDrawerBody');
  if (body) {
    body.innerHTML = `<div class="ks-empty"><i data-lucide="loader-2" class="icon-32" style="animation:spin 1s linear infinite;"></i><p>加载中...</p></div>`;
    if (window.lucide) lucide.createIcons({ root: body });
  }
  const searchInput = $('memorySearchInput');
  if (searchInput) searchInput.value = '';

  await fetchMemories();
  renderMemoryDrawer();
}

function closeMemoryDrawer() {
  const drawer = $('memoryDrawer');
  const overlay = $('memoryDrawerOverlay');
  if (drawer) {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
  }
  if (overlay) overlay.classList.remove('open');
  document.querySelectorAll('.mem-edit-form').forEach((f) => f.remove());
  memDrawerOpen = false;
}

async function fetchMemories() {
  try {
    // 拉项目级 + 跨项目 preference（projectId=null）
    const [projRes, prefRes] = await Promise.all([
      state.currentProjectId
        ? window.api.memory.list({ projectId: state.currentProjectId })
        : Promise.resolve({ success: true, data: [] }),
      window.api.memory.list({ projectId: null }),
    ]);
    const projList = projRes.success ? projRes.data || [] : [];
    const prefList = prefRes.success ? prefRes.data || [] : [];
    memAllMemories = [...projList, ...prefList];
  } catch (e) {
    memAllMemories = [];
    toast('加载记忆失败：' + (e.message || String(e)), 'error');
  }
}

function switchMemoryTab(tab) {
  memCurrentTab = tab;
  const tabs = document.querySelectorAll('#memoryDrawer .ks-tab');
  tabs.forEach((t) => {
    const isActive = t.getAttribute('data-tab') === tab;
    t.classList.toggle('active', isActive);
    t.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
  const body = $('memoryDrawerBody');
  if (body) body.setAttribute('aria-labelledby', `mem-tab-${tab}`);
  renderMemoryDrawerBody();
}

function onMemorySearchInput(value) {
  memSearchKeyword = (value || '').trim();
  renderMemoryDrawerBody();
}

function renderMemoryDrawer() {
  const pendingCount = memAllMemories.filter((m) => !m.verified_by_user).length;
  const confirmedCount = memAllMemories.filter((m) => m.verified_by_user).length;
  const pendingEl = $('memPendingCount');
  const confirmedEl = $('memConfirmedCount');
  if (pendingEl) pendingEl.textContent = String(pendingCount);
  if (confirmedEl) confirmedEl.textContent = String(confirmedCount);
  const tabs = document.querySelectorAll('#memoryDrawer .ks-tab');
  tabs.forEach((t) => {
    const isActive = t.getAttribute('data-tab') === memCurrentTab;
    t.classList.toggle('active', isActive);
    t.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
  renderMemoryDrawerBody();
}

function renderMemoryDrawerBody() {
  const body = $('memoryDrawerBody');
  if (!body) return;

  let items = [];
  if (memCurrentTab === 'pending') {
    items = memAllMemories.filter((m) => !m.verified_by_user);
  } else if (memCurrentTab === 'confirmed') {
    items = memAllMemories.filter((m) => m.verified_by_user);
  } else if (memCurrentTab === 'preference') {
    items = memAllMemories.filter((m) => m.type === 'preference');
  }

  // 关键词过滤
  if (memSearchKeyword) {
    const kw = memSearchKeyword.toLowerCase();
    items = items.filter(
      (m) =>
        (m.content || '').toLowerCase().includes(kw) ||
        (m.tags || []).some((t) => String(t).toLowerCase().includes(kw)),
    );
  }

  // 按 importance DESC, updated_at DESC 排序
  items.sort((a, b) => {
    if (b.importance !== a.importance) return b.importance - a.importance;
    return (b.updated_at || '').localeCompare(a.updated_at || '');
  });

  if (items.length === 0) {
    body.innerHTML = `<div class="ks-empty"><i data-lucide="inbox" class="icon-32"></i><p>${
      memCurrentTab === 'pending'
        ? '没有待审核的记忆候选'
        : memCurrentTab === 'preference'
          ? '没有跨项目偏好记忆'
          : '没有已确认的记忆'
    }</p></div>`;
    if (window.lucide) lucide.createIcons({ root: body });
    return;
  }

  body.innerHTML = items.map((m) => renderMemoryItem(m)).join('');
  if (window.lucide) lucide.createIcons({ root: body });
  bindMemoryItemEvents();
}

function renderMemoryItem(m) {
  const typeLabel = MEM_TYPE_LABELS[m.type] || m.type;
  const typeIcon = MEM_TYPE_ICONS[m.type] || 'circle';
  const verifiedBadge = m.verified_by_user
    ? '<span class="mem-badge mem-badge-verified"><i data-lucide="check" class="icon-12"></i> 已确认</span>'
    : '<span class="mem-badge mem-badge-pending"><i data-lucide="circle-dot" class="icon-12"></i> 待审核</span>';
  const importanceStars = '★'.repeat(m.importance) + '☆'.repeat(5 - m.importance);
  const tagsHtml = (m.tags || [])
    .map((t) => `<span class="mem-tag">${escapeHtml(t)}</span>`)
    .join('');
  const scopeLabel =
    m.project_id === null
      ? '跨项目'
      : m.project_id === state.currentProjectId
        ? '当前项目'
        : '其他项目';

  return `
    <div class="ks-item mem-item" data-id="${escapeHtmlAttr(m.id)}">
      <div class="ks-item-header">
        <div class="ks-item-type">
          <i data-lucide="${typeIcon}" class="icon-14"></i>
          <span>${escapeHtml(typeLabel)}</span>
          ${verifiedBadge}
        </div>
        <div class="ks-item-actions">
          <span class="mem-importance" title="重要度">${importanceStars}</span>
          <button class="icon-btn-sm" data-action="edit" data-id="${escapeHtmlAttr(m.id)}" title="编辑">
            <i data-lucide="pencil" class="icon-14"></i>
          </button>
          <button class="icon-btn-sm" data-action="delete" data-id="${escapeHtmlAttr(m.id)}" title="删除">
            <i data-lucide="trash-2" class="icon-14"></i>
          </button>
        </div>
      </div>
      <div class="ks-item-content">${escapeHtml(m.content)}</div>
      <div class="ks-item-meta">
        <span class="mem-scope">${escapeHtml(scopeLabel)}</span>
        ${tagsHtml ? `<span class="mem-tags">${tagsHtml}</span>` : ''}
        <span class="mem-use-count">使用 ${m.use_count} 次</span>
      </div>
      ${!m.verified_by_user ? `<div class="ks-item-actions-bottom">
        <button class="btn-primary btn-sm" data-action="verify" data-id="${escapeHtmlAttr(m.id)}">
          <i data-lucide="check" class="icon-12"></i> 审核通过
        </button>
      </div>` : ''}
    </div>
  `;
}

function bindMemoryItemEvents() {
  const body = $('memoryDrawerBody');
  if (!body) return;
  body.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const action = btn.getAttribute('data-action');
      const id = btn.getAttribute('data-id');
      if (action === 'verify') verifyMemoryItem(id);
      else if (action === 'edit') openMemoryEditForm(id);
      else if (action === 'delete') deleteMemoryItem(id);
    });
  });
}

async function verifyMemoryItem(id) {
  try {
    const result = await window.api.memory.verify(id);
    if (result.success) {
      toast('已确认', 'success');
      await fetchMemories();
      renderMemoryDrawer();
    } else {
      toast('审核失败：' + (result.error || '未知错误'), 'error');
    }
  } catch (e) {
    toast('审核失败：' + (e.message || String(e)), 'error');
  }
}

function deleteMemoryItem(id) {
  showConfirm(
    '删除记忆？',
    '此操作不可撤销，确定删除这条记忆吗？',
    async () => {
      try {
        const result = await window.api.memory.delete(id);
        if (result.success) {
          toast('已删除', 'success');
          await fetchMemories();
          renderMemoryDrawer();
        } else {
          toast('删除失败：' + (result.error || '未知错误'), 'error');
        }
      } catch (e) {
        toast('删除失败：' + (e.message || String(e)), 'error');
      }
    },
    { danger: true },
  );
}

/**
 * 打开新增表单
 */
function openMemoryCreateForm() {
  const body = $('memoryDrawerBody');
  if (!body) return;
  // 移除已存在的表单
  body.querySelectorAll('.mem-edit-form').forEach((f) => f.remove());
  const formHtml = renderMemoryFormHtml(null);
  body.insertAdjacentHTML('afterbegin', formHtml);
  if (window.lucide) lucide.createIcons({ root: body });
  bindMemoryFormEvents(null);
}

function openMemoryEditForm(id) {
  const m = memAllMemories.find((x) => x.id === id);
  if (!m) return;
  const body = $('memoryDrawerBody');
  if (!body) return;
  // 移除已存在的表单
  body.querySelectorAll('.mem-edit-form').forEach((f) => f.remove());
  const formHtml = renderMemoryFormHtml(m);
  // 在对应 item 上方插入
  const itemEl = body.querySelector(`.mem-item[data-id="${CSS.escape(id)}"]`);
  if (itemEl) {
    itemEl.insertAdjacentHTML('beforebegin', formHtml);
  } else {
    body.insertAdjacentHTML('afterbegin', formHtml);
  }
  if (window.lucide) lucide.createIcons({ root: body });
  bindMemoryFormEvents(m);
}

function renderMemoryFormHtml(existing) {
  const isEdit = !!existing;
  const type = existing?.type || 'design_decision';
  const content = existing?.content || '';
  const importance = existing?.importance || 3;
  const tags = (existing?.tags || []).join(', ');
  const typeOptions = Object.entries(MEM_TYPE_LABELS)
    .map(([k, v]) => `<option value="${k}" ${type === k ? 'selected' : ''}>${escapeHtml(v)}</option>`)
    .join('');

  return `
    <div class="ks-item mem-edit-form" data-id="${escapeHtmlAttr(existing?.id || '')}">
      <div class="ks-item-header">
        <div class="ks-item-type">
          <i data-lucide="edit-3" class="icon-14"></i>
          <span>${isEdit ? '编辑记忆' : '新增记忆'}</span>
        </div>
        <div class="ks-item-actions">
          <button class="icon-btn-sm" data-action="cancel-form" title="取消">
            <i data-lucide="x" class="icon-14"></i>
          </button>
        </div>
      </div>
      <div class="mem-form-body" style="padding: 8px 12px; display: flex; flex-direction: column; gap: 8px;">
        <div>
          <label style="font-size: 12px; color: var(--color-text-secondary);">类型</label>
          <select id="memFormType" style="width: 100%; padding: 6px 10px; background: var(--color-bg-secondary); border: 1px solid var(--color-border); border-radius: var(--radius-sm); color: var(--color-text); margin-top: 4px;">
            ${typeOptions}
          </select>
        </div>
        <div>
          <label style="font-size: 12px; color: var(--color-text-secondary);">内容（≤500字）</label>
          <textarea id="memFormContent" rows="3" maxlength="500" style="width: 100%; padding: 6px 10px; background: var(--color-bg-secondary); border: 1px solid var(--color-border); border-radius: var(--radius-sm); color: var(--color-text); margin-top: 4px; resize: vertical;">${escapeHtml(content)}</textarea>
        </div>
        <div>
          <label style="font-size: 12px; color: var(--color-text-secondary);">重要度（1-5）</label>
          <input type="number" id="memFormImportance" min="1" max="5" value="${importance}" style="width: 80px; padding: 6px 10px; background: var(--color-bg-secondary); border: 1px solid var(--color-border); border-radius: var(--radius-sm); color: var(--color-text); margin-top: 4px;">
        </div>
        <div>
          <label style="font-size: 12px; color: var(--color-text-secondary);">标签（逗号分隔）</label>
          <input type="text" id="memFormTags" value="${escapeHtmlAttr(tags)}" placeholder="如：战斗系统, 数值" style="width: 100%; padding: 6px 10px; background: var(--color-bg-secondary); border: 1px solid var(--color-border); border-radius: var(--radius-sm); color: var(--color-text); margin-top: 4px;">
        </div>
        <div style="display: flex; gap: 8px; justify-content: flex-end; margin-top: 4px;">
          <button class="btn-ghost btn-sm" data-action="cancel-form">取消</button>
          <button class="btn-primary btn-sm" data-action="save-form" data-id="${escapeHtmlAttr(existing?.id || '')}">
            <i data-lucide="check" class="icon-12"></i> 保存
          </button>
        </div>
      </div>
    </div>
  `;
}

function bindMemoryFormEvents(existing) {
  const body = $('memoryDrawerBody');
  if (!body) return;
  body.querySelectorAll('[data-action="cancel-form"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      body.querySelectorAll('.mem-edit-form').forEach((f) => f.remove());
    });
  });
  body.querySelectorAll('[data-action="save-form"]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      const type = $('memFormType')?.value;
      const content = $('memFormContent')?.value?.trim();
      const importance = parseInt($('memFormImportance')?.value || '3', 10);
      const tagsStr = $('memFormTags')?.value?.trim() || '';
      const tags = tagsStr
        ? tagsStr.split(',').map((t) => t.trim()).filter(Boolean)
        : [];

      if (!content) {
        toast('内容不能为空', 'error');
        return;
      }
      if (!type) {
        toast('请选择类型', 'error');
        return;
      }

      try {
        let result;
        if (id) {
          result = await window.api.memory.update({ id, type, content, importance, tags });
        } else {
          // preference 强制跨项目（projectId=null），其他类型用当前项目
          const projectId = type === 'preference' ? null : state.currentProjectId || null;
          if (type !== 'preference' && !projectId) {
            toast('请在项目内创建项目级记忆', 'error');
            return;
          }
          result = await window.api.memory.create({
            projectId,
            type,
            content,
            importance,
            tags,
          });
        }
        if (result.success) {
          toast(id ? '已更新' : '已新增', 'success');
          body.querySelectorAll('.mem-edit-form').forEach((f) => f.remove());
          await fetchMemories();
          renderMemoryDrawer();
        } else {
          toast('保存失败：' + (result.error || '未知错误'), 'error');
        }
      } catch (e) {
        toast('保存失败：' + (e.message || String(e)), 'error');
      }
    });
  });
}

/**
 * 初始化：监听 IPC 事件
 */
function setupMemory() {
  if (window.api?.memory?.onExtracted) {
    memUnsubExtracted = window.api.memory.onExtracted((data) => {
      const payload = data || {};
      const count = Number(payload.count) || 0;
      if (count > 0) {
        toast(`从对话提取 ${count} 条记忆候选`, 'info');
        // 若抽屉打开，自动刷新
        if (memDrawerOpen) {
          fetchMemories().then(() => renderMemoryDrawer());
        }
      }
    });
  }
  if (window.api?.memory?.onChanged) {
    memUnsubChanged = window.api.memory.onChanged(() => {
      if (memDrawerOpen) {
        fetchMemories().then(() => renderMemoryDrawer());
      }
    });
  }
  // Esc 关闭抽屉
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && memDrawerOpen) {
      closeMemoryDrawer();
    }
  });
}

window.openMemoryDrawer = openMemoryDrawer;
window.closeMemoryDrawer = closeMemoryDrawer;
window.switchMemoryTab = switchMemoryTab;
window.onMemorySearchInput = onMemorySearchInput;
window.openMemoryCreateForm = openMemoryCreateForm;
window.setupMemory = setupMemory;
