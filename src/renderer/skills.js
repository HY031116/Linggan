/**
 * 技能管理模块（渲染进程）
 *
 * 功能：
 * - 设置面板中的技能列表（列表/新建/编辑/删除/默认挂接开关）
 * - 对话面板的技能快捷选择器（挂载/卸载对话级 skill）
 * - 技能编辑器模态框
 */

// 编辑器状态
let _editingSkillId = null;
// 对话技能选择器临时状态
let _skillPickerState = [];
let _skillPickerContext = null;
let _skillPickerRequestToken = 0;
let _skillPickerSavePending = false;
let _skillPickerOpened = false;
// 专家库：可派发专家 ID 集合 + 列表筛选（'all' | 'expert'）
let _expertIds = new Set();
let _expertIcons = {};
let _skillListFilter = 'all';

/** 拉取可派发专家清单（skill:listExperts），供徽标/筛选/编辑器预填 */
async function refreshExpertIds() {
  try {
    const result = await window.api.skill.listExperts();
    const experts = result?.success && result.data ? result.data : [];
    _expertIds = new Set(experts.map((e) => e.id));
    _expertIcons = {};
    experts.forEach((e) => {
      _expertIcons[e.id] = e.icon || 'user-round';
    });
  } catch (_) {
    _expertIds = new Set();
    _expertIcons = {};
  }
}

function setSkillListFilter(filter) {
  _skillListFilter = filter === 'expert' ? 'expert' : 'all';
  loadSkillList();
}

// ============================================================================
// 设置面板：技能列表
// ============================================================================

async function loadSkillList() {
  const container = $('skillList');
  if (!container) return;
  try {
    const result = await window.api.skill.list();
    if (!result || !result.success || !result.data) {
      container.innerHTML = '<div class="form-hint">暂无技能</div>';
      return;
    }
    await refreshExpertIds();
    const skills = result.data;
    const expertCount = skills.filter((s) => _expertIds.has(s.id)).length;
    if (skills.length === 0) {
      container.innerHTML =
        '<div class="form-hint">暂无技能。点击下方按钮新建，或将技能文件夹放入 data/skills/ 目录。</div>';
      lucide.createIcons();
      return;
    }
    const filtered =
      _skillListFilter === 'expert' ? skills.filter((s) => _expertIds.has(s.id)) : skills;
    const filterChips = `
      <div style="display:flex;gap:6px;margin-bottom:8px;">
        <button class="btn-secondary-sm${_skillListFilter === 'all' ? ' skill-filter-active' : ''}" onclick="setSkillListFilter('all')">全部 ${skills.length}</button>
        <button class="btn-secondary-sm${_skillListFilter === 'expert' ? ' skill-filter-active' : ''}" onclick="setSkillListFilter('expert')">可派发专家 ${expertCount}</button>
      </div>`;
    if (filtered.length === 0) {
      container.innerHTML = `${filterChips}<div class="form-hint">还没有可派发专家。点击技能右侧「编辑」，勾选「作为可派发专家」即可把技能升级为专家。</div>`;
      lucide.createIcons();
      return;
    }
    container.innerHTML = `${filterChips}${filtered
      .map(
        (s) => `
      <div class="skill-list-item" data-skill-id="${s.id}" style="display:flex;align-items:center;gap:var(--space-2);padding:var(--space-2);border-radius:var(--radius-md);background:var(--color-bg-secondary);">
        <div style="flex:1;min-width:0;">
          <div style="display:flex;align-items:center;gap:var(--space-1);flex-wrap:wrap;">
            <span style="font-weight:500;font-size:13px;">${escapeHtml(s.name)}</span>
            ${_expertIds.has(s.id) ? `<span style="font-size:11px;color:var(--color-accent);display:inline-flex;align-items:center;gap:2px;" title="可作为专家被派发/组队"><i data-lucide="${_expertIcons[s.id] || 'user-round'}" class="icon-12"></i>专家</span>` : ''}
            ${s.containsScripts ? '<span style="font-size:11px;color:var(--color-warning);display:inline-flex;align-items:center;gap:2px;"><i data-lucide="alert-triangle" class="icon-12"></i>含脚本</span>' : ''}
            ${s.author ? '<span style="font-size:11px;color:var(--color-text-tertiary);">第三方</span>' : '<span style="font-size:11px;color:var(--color-text-tertiary);">自建</span>'}
          </div>
          <div style="font-size:12px;color:var(--color-text-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(s.description)}</div>
        </div>
        <label style="display:flex;align-items:center;gap:4px;cursor:pointer;font-size:11px;color:var(--color-text-tertiary);white-space:nowrap;" title="勾选后新对话自动挂载此技能">
          <input type="checkbox" ${s.defaultAttached ? 'checked' : ''} onchange="toggleDefaultAttached('${s.id}', this.checked)">
          默认挂载
        </label>
        <button class="btn-ghost btn-secondary-sm" onclick="editSkill('${s.id}')" title="编辑" style="padding:4px 6px;">
          <i data-lucide="edit-3" class="icon-12"></i>
        </button>
        <button class="btn-ghost btn-secondary-sm" onclick="deleteSkillConfirm('${s.id}', '${escapeHtml(s.name)}')" title="删除" style="padding:4px 6px;color:var(--color-danger);">
          <i data-lucide="trash-2" class="icon-12"></i>
        </button>
      </div>
    `,
      )
      .join('')}`;
    lucide.createIcons();
  } catch (error) {
    container.innerHTML =
      '<div class="form-hint" style="color:var(--color-error-text, var(--color-danger));">技能加载失败，请点击「管理技能」检查技能文件</div>';
  }
}

async function toggleDefaultAttached(skillId, attached) {
  try {
    if (attached) {
      const skillResult = await window.api.skill.get(skillId);
      if (skillResult?.success && skillResult.data?.meta?.containsScripts) {
        const confirmed = await new Promise((resolve) => {
          showConfirm(
            '设置含脚本的技能为默认挂接',
            '该技能包含可执行脚本。设为默认挂接后，每次新建对话都会自动加载此技能，其脚本可能会被执行。\n\n请确认你信任此技能的来源。',
            () => resolve(true),
            { danger: true, onCancel: () => resolve(false) },
          );
        });
        if (!confirmed) {
          loadSkillList();
          return;
        }
      }
    }
    const result = await window.api.skill.setDefaultAttached(skillId, attached);
    if (!result || !result.success) {
      toast('操作失败', 'error');
      loadSkillList();
    }
  } catch (error) {
    toast('操作失败', 'error');
    loadSkillList();
  }
}

// ============================================================================
// 技能编辑器
// ============================================================================

function openSkillEditor(skillId) {
  _editingSkillId = skillId || null;
  const nameInput = $('skillName');
  const descInput = $('skillDescription');
  const contentInput = $('skillContent');
  const modeLabel = $('skillEditorMode');
  const expertCheck = $('skillIsExpert');
  const expertIconInput = $('skillExpertIcon');
  const expertFields = $('skillExpertFields');
  // 「可派发专家」字段联动显隐
  if (expertCheck) {
    expertCheck.onchange = () => {
      if (expertFields) expertFields.style.display = expertCheck.checked ? '' : 'none';
    };
  }

  if (skillId) {
    modeLabel.textContent = '编辑技能';
    Promise.all([window.api.skill.get(skillId), refreshExpertIds()]).then(([result]) => {
      if (result && result.success && result.data) {
        const skill = result.data.meta;
        nameInput.value = skill.name || '';
        descInput.value = skill.description || '';
        contentInput.value = result.data.content || '';
        const isExpert = _expertIds.has(skillId);
        if (expertCheck) expertCheck.checked = isExpert;
        if (expertIconInput) expertIconInput.value = isExpert ? _expertIcons[skillId] || '' : '';
        if (expertFields) expertFields.style.display = isExpert ? '' : 'none';
        setTimeout(() => nameInput.focus(), 50);
      }
    });
  } else {
    modeLabel.textContent = '新建技能';
    nameInput.value = '';
    descInput.value = '';
    contentInput.value = '';
    if (expertCheck) expertCheck.checked = false;
    if (expertIconInput) expertIconInput.value = '';
    if (expertFields) expertFields.style.display = 'none';
    if (expertProviderSelect) expertProviderSelect.value = '';
    if (expertModelInput) expertModelInput.value = '';
  }
  openModal('skillEditorModal', skillId ? null : 'skillName');
  if (!skillId) {
    setTimeout(() => nameInput.focus(), 100);
  }
}

function closeSkillEditor() {
  closeModal('skillEditorModal');
  _editingSkillId = null;
}

async function saveSkillFromEditor() {
  const name = $('skillName').value.trim();
  const description = $('skillDescription').value.trim();
  const content = $('skillContent').value.trim();
  const expertCheck = $('skillIsExpert');
  const expertIconInput = $('skillExpertIcon');
  const isExpert = !!(expertCheck && expertCheck.checked);
  const expertIcon = (expertIconInput?.value.trim() || 'user-round').trim();

  if (!name) {
    toast('请填写技能名称', 'error');
    return;
  }
  if (!description) {
    toast('请填写描述', 'error');
    return;
  }
  if (!content) {
    toast('请填写指令正文', 'error');
    return;
  }

  try {
    if (_editingSkillId) {
      // role 传空串 = 取消专家身份；icon 传空串 = 恢复默认
      const result = await window.api.skill.update(_editingSkillId, {
        name,
        description,
        content,
        role: isExpert ? 'agent' : '',
        icon: isExpert ? expertIcon : '',
      });
      if (result && result.success) {
        toast(isExpert ? '技能已更新（可派发专家）' : '技能已更新', 'success');
      } else {
        toast('保存失败', 'error');
        return;
      }
    } else {
      const result = await window.api.skill.create({
        name,
        description,
        content,
        ...(isExpert
          ? { role: 'agent', icon: expertIcon, llmProvider: expertProvider, llmModel: expertModel }
          : {}),
      });
      if (result && result.success) {
        toast(isExpert ? '技能已创建（可派发专家）' : '技能已创建', 'success');
      } else {
        toast('创建失败', 'error');
        return;
      }
    }
    closeSkillEditor();
    loadSkillList();
  } catch (error) {
    toast('操作失败', 'error');
  }
}

async function editSkill(skillId) {
  openSkillEditor(skillId);
}

async function deleteSkillConfirm(skillId, skillName) {
  showConfirm(
    `确定要删除技能「${skillName}」吗？此操作不可撤销。`,
    async () => {
      try {
        const result = await window.api.skill.delete(skillId);
        if (result && result.success) {
          toast('技能已删除', 'success');
          loadSkillList();
        } else {
          toast('删除失败', 'error');
        }
      } catch (error) {
        toast('删除失败', 'error');
      }
    },
    { danger: true },
  );
}

// ============================================================================
// 对话面板：技能快捷选择器
// ============================================================================

async function toggleConversationSkills() {
  if (!state.currentConversationId) {
    toast('请先开始一个对话', 'info');
    return;
  }
  await openSkillPicker();
}

async function openSkillPicker() {
  const listContainer = $('skillPickerList');
  const context = {
    ...captureChatContext(),
    requestToken: ++_skillPickerRequestToken,
  };
  _skillPickerContext = context;
  const isCurrentRequest = () =>
    _skillPickerContext?.requestToken === context.requestToken &&
    context.requestToken === _skillPickerRequestToken &&
    isCurrentChatContext(context);
  try {
    const result = await window.api.skill.list(context.conversationId);
    if (!isCurrentRequest()) return;
    if (!result || !result.success || !result.data) {
      listContainer.innerHTML = '<div class="form-hint">暂无可用技能</div>';
      openModal('skillPickerModal');
      _skillPickerOpened = true;
      return;
    }
    const skills = result.data;
    if (skills.length === 0) {
      listContainer.innerHTML =
        '<div class="form-hint">暂无技能。点击左下角「管理技能」创建新技能。</div>';
    } else {
      _skillPickerState = skills.map((s) => ({ ...s, _active: !!s.activeInConv }));
      listContainer.innerHTML = _skillPickerState
        .map(
          (s, i) => `
        <label style="display:flex;align-items:flex-start;gap:var(--space-2);padding:var(--space-2);border-radius:var(--radius-md);background:var(--color-bg-secondary);cursor:pointer;">
          <input type="checkbox" ${s._active ? 'checked' : ''} onchange="_skillPickerState[${i}]._active = this.checked" style="margin-top:2px;">
          <div style="flex:1;min-width:0;">
            <div style="display:flex;align-items:center;gap:var(--space-1);flex-wrap:wrap;">
              <span style="font-weight:500;font-size:13px;">${escapeHtml(s.name)}</span>
              ${s.containsScripts ? '<span style="font-size:11px;color:var(--color-warning);">含脚本</span>' : ''}
              ${s.defaultAttached ? '<span style="font-size:11px;color:var(--color-text-tertiary);">默认</span>' : ''}
            </div>
            <div style="font-size:12px;color:var(--color-text-tertiary);">${escapeHtml(s.description)}</div>
          </div>
        </label>
      `,
        )
        .join('');
    }
  } catch (error) {
    if (!isCurrentRequest()) return;
    listContainer.innerHTML =
      '<div class="form-hint" style="color:var(--color-error-text, var(--color-danger));">技能加载失败，请点击「管理技能」检查技能文件</div>';
  }
  if (!isCurrentRequest()) return;
  openModal('skillPickerModal');
  _skillPickerOpened = true;
}

function closeSkillPicker() {
  _skillPickerRequestToken += 1;
  _skillPickerContext = null;
  _skillPickerSavePending = false;
  if (_skillPickerOpened) closeModal('skillPickerModal');
  _skillPickerOpened = false;
}

function invalidateSkillPickerContext() {
  closeSkillPicker();
}

async function openSkillManager() {
  closeSkillPicker();
  openModal('skillManagerModal');
  await loadSkillList();
}

function closeSkillManager() {
  closeModal('skillManagerModal');
}

async function applyConversationSkills() {
  const context = _skillPickerContext;
  if (
    !context ||
    _skillPickerSavePending ||
    context.requestToken !== _skillPickerRequestToken ||
    !isCurrentChatContext(context)
  )
    return;
  const skillIds = _skillPickerState.filter((s) => s._active).map((s) => s.id);
  _skillPickerSavePending = true;
  const isCurrentRequest = () =>
    _skillPickerContext?.requestToken === context.requestToken &&
    context.requestToken === _skillPickerRequestToken &&
    isCurrentChatContext(context);
  try {
    const result = await window.api.skill.setConversationSkills(context.conversationId, skillIds);
    if (!isCurrentRequest()) return;
    if (result && result.success) {
      toast(`已挂载 ${skillIds.length} 个技能`, 'success');
      updateSkillBadge(skillIds.length);
    } else {
      // 评审 P1-10：错误须给原因与下一步，不留 dead-end
      toast('技能挂载保存失败，请重试；若持续失败请重启应用', 'error');
    }
  } catch (error) {
    if (!isCurrentRequest()) return;
    toast('技能挂载保存失败，请重试；若持续失败请重启应用', 'error');
  } finally {
    if (isCurrentRequest()) _skillPickerSavePending = false;
  }
  if (!isCurrentRequest()) return;
  closeSkillPicker();
}

function updateSkillBadge(count) {
  const badge = $('skillBadge');
  if (!badge) return;
  if (count > 0) {
    badge.style.display = '';
    badge.textContent = String(count);
  } else {
    badge.style.display = 'none';
  }
}

// 当对话切换时刷新 badge
async function refreshSkillBadgeForConversation(conversationId) {
  if (!conversationId) {
    updateSkillBadge(0);
    return;
  }
  const projectId = state.currentProjectId;
  const isCurrentRequest = () =>
    projectId === state.currentProjectId && conversationId === state.currentConversationId;
  try {
    const result = await window.api.skill.list(conversationId);
    if (!isCurrentRequest()) return;
    if (result && result.success && result.data) {
      const activeCount = result.data.filter((s) => s.activeInConv).length;
      updateSkillBadge(activeCount);
    }
  } catch (_) {
    if (!isCurrentRequest()) return;
    updateSkillBadge(0);
  }
}
