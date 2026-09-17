// 设计任务面板 抽屉 UI（docs/DESIGN-TASK.md M4：任务管理 + openQuestions 裁决）
// 依赖：state.js / utils.js（toast/escapeHtml/escapeHtmlAttr/showConfirm/openDrawerPanel/closeDrawerPanel）
//
// 安全规范（AGENTS.md）：
// - 用户可见字符串插入 HTML 文本上下文用 escapeHtml，属性上下文用 escapeHtmlAttr
// - 动态绑定点击事件用 addEventListener + dataset，不用内联 onclick 拼接
//
// 与主路径的边界：任务创建/推进主路径在 Agent 工具（对话内），
// 本面板承担 UI 侧任务管理（暂停/续作/中止/删除）与未决问题裁决（裁决点 3）。

const DT_STATUS_LABELS = {
  draft: '草稿',
  running: '进行中',
  paused: '已暂停',
  done: '已完成',
  aborted: '已中止',
};

const DT_STATUS_ICONS = {
  draft: 'file-edit',
  running: 'loader',
  paused: 'pause-circle',
  done: 'check-circle-2',
  aborted: 'x-circle',
};

const DT_QUESTION_STATUS_LABELS = {
  open: '待裁决',
  resolved: '已裁决',
  dismissed: '已忽略',
  superseded: '已被覆盖',
};

const DT_TARGET_LABELS = {
  key_setting: '关键设定',
  memory: '长期记忆',
  none: '仅记录',
};

let dtCurrentTab = 'tasks';
let dtDrawerOpen = false;
let dtTasks = [];
let dtQuestions = [];
let dtLoadError = '';
let dtFetchToken = 0;
let dtMutationPending = false;
let dtFormContext = null;

function designTaskWriteReady() {
  return !!(
    state.currentProjectId &&
    state.currentConversationId &&
    state.chatHistoryReady &&
    state.permissionModeReady &&
    !state.permissionModeLoading &&
    !state.permissionModeChangePending &&
    !state.projectSelectionPending &&
    !state.conversationSelectionPending &&
    state.permissionMode === 'edit' &&
    !state.isLoading
  );
}

function syncDesignTaskControls() {
  const ready = designTaskWriteReady() && !dtMutationPending;
  for (const id of ['dtNewTaskBtn', 'dtCreateSubmit']) {
    const button = $(id);
    if (button) button.disabled = !ready;
  }
  const hint = $('dtModeHint');
  if (hint)
    hint.textContent =
      state.permissionMode === 'ask'
        ? 'Ask 模式只能查看。切换到 Edit（Ctrl+E）后可创建和启动任务。'
        : state.isLoading
          ? '对话生成完成后可创建或启动任务。'
          : !designTaskWriteReady()
            ? '请先选择项目和对话，等待权限加载完成。'
            : '先创建草稿，查看阶段安排后再确认开始。';
  $('designTaskDrawerBody')
    ?.querySelectorAll('[data-action="confirm"], [data-action="execute"], [data-action="resume"]')
    .forEach((button) => {
      button.disabled = !ready || !state.hasLLMConfig;
      button.title = state.hasLLMConfig ? '' : '请先在设置中配置模型';
    });
}

function designTaskContextMatches(context) {
  return (
    context.projectId === state.currentProjectId &&
    context.conversationId === state.currentConversationId
  );
}

async function createDesignTaskFromPanel(event) {
  event.preventDefault();
  if (!designTaskWriteReady() || dtMutationPending) return;
  if (dtFormContext && !designTaskContextMatches(dtFormContext)) {
    toast('项目或对话已切换，请重新打开新建表单再提交。', 'info');
    return;
  }
  const goal = $('dtGoalInput').value.trim();
  if (!goal) {
    toast('请填写设计目标，再创建草稿', 'info');
    return;
  }
  const context = {
    projectId: state.currentProjectId,
    conversationId: state.currentConversationId,
  };
  const scope = $('dtScopeInput').value;
  dtMutationPending = true;
  syncDesignTaskControls();
  try {
    const result = await window.api.designTask.create({
      ...context,
      goal,
      primaryDimensionIds: scope === 'full' ? undefined : [scope],
      relatedDimensionIds: scope === 'systems' ? ['economy_numbers'] : [],
    });
    if (!result.success) throw new Error(result.error || '未能保存任务');
    if (!designTaskContextMatches(context)) return;
    $('dtCreateForm').hidden = true;
    $('dtGoalInput').value = '';
    switchDesignTaskTab('tasks');
    await refreshDesignTaskDrawer();
    toast('草稿已创建，请查看阶段安排后确认开始', 'success');
  } catch (error) {
    toast('创建草稿失败：' + (error.message || String(error)) + '。请检查后重试。', 'error');
  } finally {
    dtMutationPending = false;
    syncDesignTaskControls();
  }
}

async function confirmDesignTaskFromPanel(id) {
  if (!designTaskWriteReady() || dtMutationPending || !isChatContextReady()) return;
  const context = {
    projectId: state.currentProjectId,
    conversationId: state.currentConversationId,
  };
  dtMutationPending = true;
  syncDesignTaskControls();
  try {
    const result = await window.api.designTask.confirm({
      taskId: id,
      conversationId: context.conversationId,
    });
    if (!result.success) throw new Error(result.error || '未能确认任务');
    if (!designTaskContextMatches(context)) return;
    if (designTaskWriteReady() && isChatContextReady()) {
      closeDesignTaskDrawer();
      // presetText 发送不会覆盖输入框中尚未发送的草稿。
      void sendMessage(
        '我已在任务面板确认设计任务 ' + id + ' 的骨架，请按已确认范围开始执行，不要重复创建任务。',
      );
    } else {
      toast('任务已确认；对话就绪后可在任务卡点击“继续执行”。', 'info');
    }
    await refreshDesignTaskDrawer();
  } catch (error) {
    toast('确认任务失败：' + (error.message || String(error)) + '。请检查后重试。', 'error');
  } finally {
    dtMutationPending = false;
    syncDesignTaskControls();
  }
}

function executeDesignTaskFromPanel(id) {
  if (!designTaskWriteReady() || dtMutationPending || !isChatContextReady()) return;
  const task = dtTasks.find((item) => item.id === id);
  if (!task || task.lastConversationId !== state.currentConversationId) {
    toast('请切换到该任务的原对话，或暂停后在当前对话续作。', 'info');
    return;
  }
  closeDesignTaskDrawer();
  void sendMessage('请继续执行设计任务 ' + id + '，沿用已有进度，不要重复创建任务。');
}
let dtUnsubTaskChanged = null;
let dtUnsubQuestionChanged = null;

/**
 * 打开设计任务抽屉（projectId 校验须在 openDrawerPanel 之前，AGENTS.md 抽屉规范）
 */
async function openDesignTaskDrawer() {
  if (!state.currentProjectId) {
    toast('请先选择一个项目', 'error');
    return;
  }
  openDrawerPanel('designTaskDrawer', 'designTaskDrawerOverlay');
  dtDrawerOpen = true;
  dtCurrentTab = 'tasks';
  $('dtCreateForm').hidden = true;
  syncDesignTaskControls();

  const body = $('designTaskDrawerBody');
  if (body) {
    body.innerHTML = `<div class="ks-empty"><div class="thinking-indicator ks-loading-dots"><span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span></div><p>加载中...</p></div>`;
    if (window.lucide) lucide.createIcons({ root: body });
  }

  await fetchDesignTaskData();
  renderDesignTaskDrawer();
}

/**
 * 关闭设计任务抽屉并清理内联裁决表单
 */
function closeDesignTaskDrawer() {
  closeDrawerPanel('designTaskDrawer', 'designTaskDrawerOverlay');
  dtDrawerOpen = false;
  dtFetchToken += 1;
}

/**
 * 切换 tab（任务 / 未决问题）
 */
function switchDesignTaskTab(tab) {
  dtCurrentTab = tab;
  const tabs = document.querySelectorAll('#designTaskDrawer .ks-tab');
  tabs.forEach((t) => {
    const isActive = t.getAttribute('data-tab') === tab;
    t.classList.toggle('active', isActive);
    t.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
  renderDesignTaskDrawerBody();
}

/**
 * 拉取任务列表 + 未决问题清单
 */
async function fetchDesignTaskData() {
  const projectId = state.currentProjectId;
  const token = ++dtFetchToken;
  dtLoadError = '';
  if (!projectId) {
    dtTasks = [];
    dtQuestions = [];
    return;
  }
  try {
    const [taskRes, questionRes] = await Promise.all([
      window.api.designTask.list({ projectId }),
      window.api.designTask.questions({ projectId }),
    ]);
    if (token !== dtFetchToken || projectId !== state.currentProjectId) return;
    if (!taskRes.success) throw new Error(taskRes.error || '任务列表读取失败');
    if (!questionRes.success) throw new Error(questionRes.error || '未决问题读取失败');
    dtTasks = taskRes.data || [];
    dtQuestions = questionRes.data || [];
  } catch (error) {
    if (token !== dtFetchToken || projectId !== state.currentProjectId) return;
    dtTasks = [];
    dtQuestions = [];
    dtLoadError = error.message || String(error);
  }
}

/**
 * 渲染抽屉（tab 状态 + 未决问题计数 + 主体）
 */
function renderDesignTaskDrawer() {
  const openCount = dtQuestions.filter((q) => q.status === 'open').length;
  const countEl = $('dtOpenQuestionCount');
  if (countEl) countEl.textContent = dtLoadError ? '—' : String(openCount);

  const tabs = document.querySelectorAll('#designTaskDrawer .ks-tab');
  tabs.forEach((t) => {
    const isActive = t.getAttribute('data-tab') === dtCurrentTab;
    t.classList.toggle('active', isActive);
    t.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
  renderDesignTaskDrawerBody();
}

/**
 * 渲染主体（按当前 tab 分发）
 */
function renderDesignTaskDrawerBody() {
  const body = $('designTaskDrawerBody');
  if (!body) return;
  if (dtLoadError) {
    body.innerHTML =
      '<div class="ks-empty" role="alert"><p>设计任务未能加载</p><p>' +
      escapeHtml(dtLoadError) +
      '</p><button class="btn-secondary btn-sm" id="dtRetryBtn">重新加载</button></div>';
    $('dtRetryBtn')?.addEventListener('click', refreshDesignTaskDrawer);
  } else if (dtCurrentTab === 'tasks') {
    renderTaskList(body);
  } else {
    renderQuestionList(body);
  }
  if (window.lucide) lucide.createIcons({ root: body });
  syncDesignTaskControls();
}

/**
 * 渲染任务 tab：任务卡列表（状态徽标 + 阶段进度 + 操作）
 */
function renderTaskList(body) {
  if (dtTasks.length === 0) {
    body.innerHTML = `<div class="ks-empty"><i data-lucide="layers" class="icon-32"></i><p>还没有设计任务</p><p class="ks-empty-hint">点击上方“新建设计任务”创建草稿；也可以在 Edit 对话中提出完整的系统设计需求</p></div>`;
    return;
  }

  const sorted = [...dtTasks].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  body.innerHTML = sorted.map((t) => renderTaskItem(t)).join('');
  bindTaskItemEvents();
}

/**
 * 渲染单个任务卡
 */
function renderTaskItem(t) {
  const statusLabel = DT_STATUS_LABELS[t.status] || t.status;
  const statusIcon = DT_STATUS_ICONS[t.status] || 'circle';
  const openQuestionCount = dtQuestions.filter(
    (q) => q.taskId === t.id && q.status === 'open',
  ).length;

  // 阶段进度条（S1 ✓ → S2 ◀当前 → S3 ·）
  const progressLine = (t.skeleton || [])
    .map((s) => {
      const mark = s.status === 'done' ? '✓' : s.status === 'in_progress' ? '◀' : '·';
      return `S${s.stage}${mark}`;
    })
    .join(' → ');

  const stageLabel =
    t.skeleton && t.skeleton.length > 0
      ? `阶段 ${t.currentStageIndex + 1}/${t.skeleton.length}`
      : '';

  // 按状态渲染操作按钮
  const actions = [];
  if (t.status === 'draft') {
    actions.push(
      '<button class="btn-primary btn-sm" data-action="confirm" data-id="' +
        escapeHtmlAttr(t.id) +
        '">确认骨架并开始</button>',
    );
  }
  if (t.status === 'running') {
    actions.push(
      '<button class="btn-primary btn-sm" data-action="execute" data-id="' +
        escapeHtmlAttr(t.id) +
        '">继续执行</button>',
    );
    actions.push(
      `<button class="btn-secondary btn-sm" data-action="pause" data-id="${escapeHtmlAttr(t.id)}">暂停</button>`,
    );
  }
  if (t.status === 'paused') {
    actions.push(
      `<button class="btn-primary btn-sm" data-action="resume" data-id="${escapeHtmlAttr(t.id)}">续作</button>`,
    );
  }
  if (t.status === 'running' || t.status === 'paused') {
    actions.push(
      `<button class="btn-secondary btn-sm" data-action="abort" data-id="${escapeHtmlAttr(t.id)}">中止</button>`,
    );
  }
  actions.push(
    `<button class="btn-danger btn-sm" data-action="delete" data-id="${escapeHtmlAttr(t.id)}">删除</button>`,
  );

  return `
    <div class="ks-item dt-task-item" data-id="${escapeHtmlAttr(t.id)}">
      <div class="ks-item-header">
        <div class="ks-item-type">
          <i data-lucide="${statusIcon}" class="icon-14"></i>
          <span>${escapeHtml(statusLabel)}</span>
          ${openQuestionCount > 0 ? `<span class="mem-badge mem-badge-pending">${openQuestionCount} 个待裁决</span>` : ''}
        </div>
        <span class="dt-task-time">${escapeHtml(t.updatedAt || '')}</span>
      </div>
      <div class="ks-item-content">${escapeHtml(t.goal)}</div>
      <div class="ks-item-meta">
        <span class="dt-stage-progress">${escapeHtml(progressLine)}</span>
        ${stageLabel ? `<span>${escapeHtml(stageLabel)}</span>` : ''}
        <span>产出 ${t.targetDocIds?.length || 0} 篇文档</span>
      </div>
      ${t.status === 'draft' ? '<details class="dt-skeleton-preview" open><summary>待确认的阶段安排</summary><ol>' + (t.skeleton || []).map((stage) => '<li>' + escapeHtml(stage.title) + '（' + stage.questionIds.length + ' 个设计问题）</li>').join('') + '</ol><p>范围不合适时，可在对话中要求调整此草稿，再确认开始。</p></details>' : ''}
      <div class="ks-item-actions-bottom">${actions.join('')}</div>
    </div>
  `;
}

/**
 * 绑定任务卡操作事件（暂停/续作/中止/删除）
 */
function bindTaskItemEvents() {
  const body = $('designTaskDrawerBody');
  if (!body) return;
  body.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = btn.getAttribute('data-action');
      const id = btn.getAttribute('data-id');
      if (action === 'confirm') await confirmDesignTaskFromPanel(id);
      else if (action === 'execute') executeDesignTaskFromPanel(id);
      else if (action === 'pause') await pauseDesignTask(id);
      else if (action === 'resume') await resumeDesignTask(id);
      else if (action === 'abort') await abortDesignTask(id);
      else if (action === 'delete') await deleteDesignTask(id);
    });
  });
}

/**
 * 暂停任务（running → paused）
 */
async function pauseDesignTask(id) {
  const result = await window.api.designTask.pause(id);
  if (result.success) {
    toast('任务已暂停', 'success');
    await refreshDesignTaskDrawer();
  } else {
    toast('暂停失败：' + (result.error || '未知错误'), 'error');
  }
}

/**
 * 续作任务（paused → running，锚定到当前对话恢复上下文注入）
 */
async function resumeDesignTask(id) {
  if (!designTaskWriteReady() || dtMutationPending) return;
  const result = await window.api.designTask.resume(id, state.currentConversationId);
  if (result.success) {
    toast('任务已续作，可在对话中继续推进', 'success');
    await refreshDesignTaskDrawer();
  } else {
    toast('续作失败：' + (result.error || '未知错误'), 'error');
  }
}

/**
 * 中止任务（产出文档保留）
 */
async function abortDesignTask(id) {
  showConfirm(
    '中止设计任务？',
    '任务将被终结（产出文档保留），确定中止吗？',
    async () => {
      const result = await window.api.designTask.abort(id);
      if (result.success) {
        toast('任务已中止', 'success');
        await refreshDesignTaskDrawer();
      } else {
        toast('中止失败：' + (result.error || '未知错误'), 'error');
      }
    },
    { danger: true, okLabel: '中止任务' },
  );
}

/**
 * 删除任务（级联删除未决问题，不影响产出文档）
 */
async function deleteDesignTask(id) {
  showConfirm(
    '删除设计任务？',
    '任务及其未决问题将被删除（产出文档不受影响），此操作不可撤销。',
    async () => {
      const result = await window.api.designTask.delete(id);
      if (result.success) {
        toast('任务已删除', 'success');
        await refreshDesignTaskDrawer();
      } else {
        toast('删除失败：' + (result.error || '未知错误'), 'error');
      }
    },
    { danger: true, okLabel: '删除任务' },
  );
}

/**
 * 渲染问题 tab：open 问题优先 + 已裁决折叠
 */
function renderQuestionList(body) {
  const openQuestions = dtQuestions.filter((q) => q.status === 'open');
  const closedQuestions = dtQuestions.filter((q) => q.status !== 'open');

  if (dtQuestions.length === 0) {
    body.innerHTML = `<div class="ks-empty"><i data-lucide="help-circle" class="icon-32"></i><p>没有未决设计问题</p><p class="ks-empty-hint">Agent 在设计任务中遇到需要用户裁决的决策点时会登记到这里</p></div>`;
    return;
  }

  const openHtml = openQuestions.map((q) => renderOpenQuestionItem(q)).join('');
  const closedHtml =
    closedQuestions.length > 0
      ? `<div class="dt-closed-section">
          <div class="dt-closed-title">已处理（${closedQuestions.length}）</div>
          ${closedQuestions.map((q) => renderClosedQuestionItem(q)).join('')}
        </div>`
      : '';

  body.innerHTML = openHtml + closedHtml;
  bindQuestionItemEvents();
}

/**
 * 渲染待裁决问题卡（含内联裁决表单触发）
 */
function renderOpenQuestionItem(q) {
  const optionsHtml = (q.options || [])
    .map((o) => `<span class="mem-tag">${escapeHtml(o)}</span>`)
    .join('');
  return `
    <div class="ks-item dt-question-item" data-id="${escapeHtmlAttr(q.id)}">
      <div class="ks-item-header">
        <div class="ks-item-type">
          <i data-lucide="help-circle" class="icon-14"></i>
          <span>待裁决${q.sourceStage ? ` · S${q.sourceStage}` : ''}</span>
        </div>
      </div>
      <div class="ks-item-content">${escapeHtml(q.question)}</div>
      ${q.context ? `<div class="dt-question-context">${escapeHtml(q.context)}</div>` : ''}
      ${optionsHtml ? `<div class="ks-item-meta">${optionsHtml}</div>` : ''}
      <div class="ks-item-actions-bottom">
        <button class="btn-primary btn-sm" data-action="open-resolve" data-id="${escapeHtmlAttr(q.id)}">裁决</button>
        <button class="btn-secondary btn-sm" data-action="dismiss" data-id="${escapeHtmlAttr(q.id)}">不用管</button>
      </div>
    </div>
  `;
}

/**
 * 渲染已处理问题卡（决议 + 沉淀去向）
 */
function renderClosedQuestionItem(q) {
  const statusLabel = DT_QUESTION_STATUS_LABELS[q.status] || q.status;
  const targetLabel = q.resolutionTarget ? DT_TARGET_LABELS[q.resolutionTarget] : null;
  return `
    <div class="ks-item dt-question-item dt-question-closed" data-id="${escapeHtmlAttr(q.id)}">
      <div class="ks-item-header">
        <div class="ks-item-type">
          <i data-lucide="check" class="icon-14"></i>
          <span>${escapeHtml(statusLabel)}${targetLabel ? ` · ${escapeHtml(targetLabel)}` : ''}</span>
        </div>
      </div>
      <div class="ks-item-content">${escapeHtml(q.question)}</div>
      ${q.resolution ? `<div class="dt-question-resolution">决议：${escapeHtml(q.resolution)}</div>` : ''}
    </div>
  `;
}

/**
 * 绑定问题卡事件（展开裁决表单 / dismiss）
 */
function bindQuestionItemEvents() {
  const body = $('designTaskDrawerBody');
  if (!body) return;
  body.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = btn.getAttribute('data-action');
      const id = btn.getAttribute('data-id');
      if (action === 'open-resolve') openResolveForm(id);
      else if (action === 'dismiss') await dismissQuestion(id);
      else if (action === 'cancel-resolve') closeResolveForm();
      else if (action === 'submit-resolve') await submitResolveForm(id);
    });
  });
  // 沉淀去向切换时显隐数值字段
  const targetSelect = $('dtResolveTarget');
  if (targetSelect) {
    targetSelect.addEventListener('change', () => {
      const keyRows = $('dtKeySettingRows');
      if (keyRows) {
        keyRows.style.display = targetSelect.value === 'key_setting' ? 'flex' : 'none';
      }
    });
  }
}

/**
 * 在目标问题卡上方展开内联裁决表单
 */
function openResolveForm(questionId) {
  const body = $('designTaskDrawerBody');
  if (!body) return;
  closeResolveForm();
  const q = dtQuestions.find((x) => x.id === questionId);
  if (!q) return;

  const itemEl = body.querySelector(`.dt-question-item[data-id="${CSS.escape(questionId)}"]`);
  if (!itemEl) return;

  const form = document.createElement('div');
  form.className = 'ks-item dt-resolve-form';
  form.innerHTML = `
    <div class="ks-item-header">
      <div class="ks-item-type">
        <i data-lucide="gavel" class="icon-14"></i>
        <span>裁决</span>
      </div>
      <div class="ks-item-actions">
        <button class="icon-btn-sm" data-action="cancel-resolve" title="取消">
          <i data-lucide="x" class="icon-14"></i>
        </button>
      </div>
    </div>
    <div class="dt-resolve-body">
      <textarea id="dtResolveInput" rows="3" maxlength="2000" placeholder="你的决议（如：基础血量取 150）">${escapeHtml((q.options || [])[0] || '')}</textarea>
      <select id="dtResolveTarget">
        <option value="none">仅记录决议</option>
        <option value="memory">存入长期记忆（方向类决策）</option>
        <option value="key_setting">沉淀为关键设定（数值类，需审核）</option>
      </select>
      <div id="dtKeySettingRows" style="display: none; flex-direction: column; gap: 6px;">
        <input type="text" id="dtKeyInput" placeholder="设定名（如：基础血量）" maxlength="100">
        <input type="text" id="dtValueInput" placeholder="设定值（如：150）" maxlength="500">
      </div>
      <button class="btn-primary btn-sm" data-action="submit-resolve" data-id="${escapeHtmlAttr(questionId)}">
        <i data-lucide="check" class="icon-12"></i> 提交裁决
      </button>
    </div>
  `;
  itemEl.insertAdjacentElement('beforebegin', form);
  if (window.lucide) lucide.createIcons({ root: form });
  form.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = btn.getAttribute('data-action');
      const id = btn.getAttribute('data-id');
      if (action === 'cancel-resolve') closeResolveForm();
      else if (action === 'submit-resolve') await submitResolveForm(id);
    });
  });
  const targetSelect = form.querySelector('#dtResolveTarget');
  targetSelect?.addEventListener('change', () => {
    const keyRows = form.querySelector('#dtKeySettingRows');
    if (keyRows) keyRows.style.display = targetSelect.value === 'key_setting' ? 'flex' : 'none';
  });
  form.querySelector('#dtResolveInput')?.focus();
}

/**
 * 关闭内联裁决表单
 */
function closeResolveForm() {
  document.querySelectorAll('.dt-resolve-form').forEach((f) => f.remove());
}

/**
 * 提交裁决（决议 + 沉淀去向；key_setting 时携带结构化载荷）
 */
async function submitResolveForm(questionId) {
  const resolution = $('dtResolveInput')?.value?.trim();
  const target = $('dtResolveTarget')?.value || 'none';
  if (!resolution) {
    toast('请填写决议内容', 'error');
    return;
  }

  let keySetting;
  if (target === 'key_setting') {
    const key = $('dtKeyInput')?.value?.trim();
    const value = $('dtValueInput')?.value?.trim();
    if (!key || !value) {
      toast('数值类沉淀需要填写设定名和设定值', 'error');
      return;
    }
    keySetting = { key, concept: key, value };
  }

  const result = await window.api.designTask.resolveQuestion({
    questionId,
    resolution,
    target,
    keySetting,
  });
  if (result.success) {
    toast(
      target === 'memory'
        ? '已裁决并存入长期记忆'
        : target === 'key_setting'
          ? '已裁决，关键设定候选待审核'
          : '已裁决',
      'success',
    );
    closeResolveForm();
    await refreshDesignTaskDrawer();
  } else {
    toast('裁决失败：' + (result.error || '未知错误'), 'error');
  }
}

/**
 * 忽略问题（open → dismissed）
 */
async function dismissQuestion(questionId) {
  const result = await window.api.designTask.dismissQuestion(questionId);
  if (result.success) {
    toast('已忽略', 'success');
    await refreshDesignTaskDrawer();
  } else {
    toast('操作失败：' + (result.error || '未知错误'), 'error');
  }
}

/**
 * 刷新面板数据并重绘（抽屉打开时）
 */
async function refreshDesignTaskDrawer() {
  if (!dtDrawerOpen) return;
  await fetchDesignTaskData();
  renderDesignTaskDrawer();
}

/**
 * 初始化：订阅主进程事件（任务/问题变化 → 抽屉打开时刷新）
 */
function setupDesignTask() {
  $('dtNewTaskBtn')?.addEventListener('click', () => {
    if (!designTaskWriteReady() || dtMutationPending) return;
    dtFormContext = {
      projectId: state.currentProjectId,
      conversationId: state.currentConversationId,
    };
    $('dtCreateForm').hidden = false;
    $('dtGoalInput').focus();
  });
  $('dtCreateCancel')?.addEventListener('click', () => {
    $('dtCreateForm').hidden = true;
  });
  $('dtCreateForm')?.addEventListener('submit', createDesignTaskFromPanel);
  if (window.api?.designTask?.onTaskChanged) {
    dtUnsubTaskChanged = window.api.designTask.onTaskChanged(() => {
      refreshDesignTaskDrawer();
    });
  }
  if (window.api?.designTask?.onQuestionChanged) {
    dtUnsubQuestionChanged = window.api.designTask.onQuestionChanged(() => {
      refreshDesignTaskDrawer();
    });
  }
  // Esc 关闭抽屉
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && dtDrawerOpen) {
      closeDesignTaskDrawer();
    }
  });
}

window.openDesignTaskDrawer = openDesignTaskDrawer;
window.closeDesignTaskDrawer = closeDesignTaskDrawer;
window.switchDesignTaskTab = switchDesignTaskTab;
window.setupDesignTask = setupDesignTask;
