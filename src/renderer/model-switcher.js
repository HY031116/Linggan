// ===== 模型快速切换器 =====
// 输入框工具栏入口：按供应商分组 → 组内列模型。
// 分组数据来自 config:listSwitchable（仅凭据完整的供应商，判定规则在主进程 resolveProviderCredentials）；
// 展开分组时在线拉取模型列表（config:listModels，会话内缓存），失败可手动输入模型名兜底；
// 切换走 config:switchModel（全局生效：更新顶层镜像字段，下一条消息即刻生效）。

const modelSwitcherState = {
  open: false,
  switchable: null, // config:listSwitchable 结果 { current: {provider, model}, providers: [{provider, model, base_url}] }
  modelCache: {}, // providerId -> 模型名数组（会话内缓存，避免重复拉取）
  expanded: {}, // providerId -> bool
  loading: {}, // providerId -> bool（正在拉取模型列表）
  errors: {}, // providerId -> 拉取失败原因
  switchError: '', // 最近一次模型切换失败原因（保留在下拉框，避免只闪 toast）
  switchInFlight: false, // 防止连续点击产生交叉写入与错误的当前模型标签
};

function getProviderLabel(providerId) {
  const preset =
    typeof PROVIDER_PRESETS !== 'undefined' && PROVIDER_PRESETS[providerId]
      ? PROVIDER_PRESETS[providerId]
      : null;
  return preset ? preset.label : providerId || '自定义';
}

function renderModelSwitcherLabel() {
  const labelEl = $('modelSwitchLabel');
  const btn = $('modelSwitchBtn');
  if (!labelEl || !btn) return;
  const data = modelSwitcherState.switchable;
  if (!data?.current) {
    labelEl.textContent = '模型';
    return;
  }
  const model = data.current.model || '';
  labelEl.textContent = model || '模型';
  btn.title = `当前模型：${getProviderLabel(data.current.provider)} · ${model || '未设置'}`;
}

// 刷新按钮标签与供应商快照（设置保存后由 ui.js 调用，避免标签陈旧）
async function refreshModelSwitcherLabel() {
  const btn = $('modelSwitchBtn');
  if (!btn) return;
  try {
    const result = await window.api.config.listSwitchable();
    if (result?.success && result.data) {
      modelSwitcherState.switchable = result.data;
      modelSwitcherState.modelCache = {};
      modelSwitcherState.errors = {};
      modelSwitcherState.switchError = '';
      renderModelSwitcherLabel();
    }
  } catch (_) {
    // 静默：按钮标签保持原值
  }
}

function toggleModelSwitcher() {
  if (modelSwitcherState.open) {
    closeModelSwitcher();
  } else {
    openModelSwitcher();
  }
}

async function openModelSwitcher() {
  const dropdown = $('modelDropdown');
  const btn = $('modelSwitchBtn');
  if (!dropdown || !btn) return;
  modelSwitcherState.open = true;
  dropdown.classList.add('show');
  btn.setAttribute('aria-expanded', 'true');
  // 每次打开都重新拉取（凭据可能在设置中已变更）
  dropdown.innerHTML =
    '<div class="model-dropdown-loading"><div class="thinking-indicator"><span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span></div></div>';
  try {
    const result = await window.api.config.listSwitchable();
    if (!modelSwitcherState.open) return; // 打开期间已被关闭
    if (!result?.success) {
      renderModelDropdownError(result?.error || '无法获取供应商列表，请关闭后重试');
      return;
    }
    modelSwitcherState.switchable = result.data;
    renderModelSwitcherLabel();
    // 当前生效供应商默认展开并拉取模型列表
    const currentProvider = result.data.current?.provider;
    if (currentProvider) {
      if (!(currentProvider in modelSwitcherState.expanded)) {
        modelSwitcherState.expanded[currentProvider] = true;
      }
      if (modelSwitcherState.expanded[currentProvider]) loadProviderModels(currentProvider);
    }
    renderModelDropdown();
  } catch (e) {
    if (modelSwitcherState.open) {
      renderModelDropdownError(e?.message || '无法获取供应商列表，请关闭后重试');
    }
  }
}

function closeModelSwitcher() {
  const dropdown = $('modelDropdown');
  const btn = $('modelSwitchBtn');
  if (dropdown) dropdown.classList.remove('show');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  modelSwitcherState.open = false;
}

async function loadProviderModels(providerId, { force = false } = {}) {
  if (
    !force &&
    (modelSwitcherState.modelCache[providerId] || modelSwitcherState.loading[providerId])
  ) {
    renderModelDropdown();
    return;
  }
  modelSwitcherState.loading[providerId] = true;
  delete modelSwitcherState.errors[providerId];
  renderModelDropdown();
  try {
    const result = await window.api.config.listModels({ provider: providerId });
    if (result?.success) {
      modelSwitcherState.modelCache[providerId] = result.data?.models || [];
      delete modelSwitcherState.errors[providerId];
    } else {
      modelSwitcherState.errors[providerId] = result?.error || '获取模型列表失败，请检查网络后重试';
    }
  } catch (e) {
    modelSwitcherState.errors[providerId] = e?.message || '获取模型列表失败，请检查网络后重试';
  } finally {
    modelSwitcherState.loading[providerId] = false;
    if (modelSwitcherState.open) renderModelDropdown();
  }
}

function toggleProviderGroup(providerId) {
  if (modelSwitcherState.expanded[providerId]) {
    modelSwitcherState.expanded[providerId] = false;
    renderModelDropdown();
  } else {
    modelSwitcherState.expanded[providerId] = true;
    loadProviderModels(providerId);
  }
}

async function selectModelOption(providerId, model) {
  const trimmed = (model || '').trim();
  if (modelSwitcherState.switchInFlight) return;
  if (!trimmed) {
    toast('请输入模型名称，例如 deepseek-chat', 'info');
    return;
  }
  modelSwitcherState.switchInFlight = true;
  modelSwitcherState.switchError = '';
  const dropdown = $('modelDropdown');
  if (dropdown) dropdown.setAttribute('aria-busy', 'true');
  try {
    const result = await window.api.config.switchModel({ provider: providerId, model: trimmed });
    if (result?.success) {
      const appliedProvider = result.data?.provider || providerId;
      const appliedModel = result.data?.model || trimmed;
      modelSwitcherState.switchError = '';
      modelSwitcherState.switchable.current = { provider: appliedProvider, model: appliedModel };
      const entry = modelSwitcherState.switchable.providers?.find(
        (p) => p.provider === appliedProvider,
      );
      if (entry) entry.model = appliedModel;
      const cached = modelSwitcherState.modelCache[appliedProvider];
      if (cached && !cached.includes(appliedModel)) cached.push(appliedModel);
      renderModelSwitcherLabel();
      closeModelSwitcher();
      toast(
        `已切换到 ${getProviderLabel(appliedProvider)} · ${appliedModel}（下条消息生效）`,
        'success',
      );
      // 仅凭据完整的供应商可切换，hasLLMConfig 不会因此变为 false；与 saveSettings 保持同一刷新链路
      state.hasLLMConfig = true;
      if (typeof updateConfigWarning === 'function') updateConfigWarning();
    } else {
      modelSwitcherState.switchError = result?.error || '原因未知，请重试';
      if (modelSwitcherState.open) renderModelDropdown();
      toast('切换失败：' + modelSwitcherState.switchError, 'error');
    }
  } catch (e) {
    modelSwitcherState.switchError = e?.message || '请检查网络后重试';
    if (modelSwitcherState.open) renderModelDropdown();
    toast('切换失败：' + modelSwitcherState.switchError, 'error');
  } finally {
    modelSwitcherState.switchInFlight = false;
    if (dropdown) dropdown.removeAttribute('aria-busy');
  }
}

function renderModelOption(providerId, model, isActive) {
  return `
    <button type="button" class="model-option${isActive ? ' active' : ''}" role="menuitemradio"
      aria-checked="${isActive}" data-provider="${escapeHtmlAttr(providerId)}" data-model="${escapeHtmlAttr(model)}">
      <span class="model-option-name">${escapeHtml(model)}</span>
      ${isActive ? '<i aria-hidden="true" data-lucide="check" class="icon-14"></i>' : ''}
    </button>`;
}

function renderManualInputRow(providerId) {
  return `
    <div class="model-manual-row" data-provider="${escapeHtmlAttr(providerId)}">
      <input type="text" class="model-manual-input" placeholder="手动输入模型名，回车确认"
        aria-label="手动输入模型名" autocomplete="off" />
    </div>`;
}

function renderProviderGroup(entry, currentProvider, currentModel) {
  const providerId = entry.provider;
  const expanded = !!modelSwitcherState.expanded[providerId];
  const label = escapeHtml(getProviderLabel(providerId));
  const groupModel = entry.model || '';
  const isCurrentGroup = providerId === currentProvider;

  let body = '';
  if (expanded) {
    if (modelSwitcherState.loading[providerId]) {
      body = `${groupModel ? renderModelOption(providerId, groupModel, isCurrentGroup && groupModel === currentModel) : ''}<div class="model-group-loading"><div class="thinking-indicator"><span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span></div></div>`;
    } else if (modelSwitcherState.errors[providerId]) {
      body = `${groupModel ? renderModelOption(providerId, groupModel, isCurrentGroup && groupModel === currentModel) : ''}<div class="model-group-error">${escapeHtml(
        modelSwitcherState.errors[providerId],
      )}</div><button type="button" class="model-group-retry" data-provider="${escapeHtmlAttr(providerId)}">重新拉取</button>${renderManualInputRow(providerId)}`;
    } else {
      const models = modelSwitcherState.modelCache[providerId] || [];
      // 该供应商记录的模型置顶（保证一键切回该供应商），其余按接口返回的字典序
      const items = [];
      if (groupModel) items.push(groupModel);
      for (const m of models) {
        if (m !== groupModel) items.push(m);
      }
      body = items.length
        ? items
            .map((m) => renderModelOption(providerId, m, isCurrentGroup && m === currentModel))
            .join('')
        : '<div class="model-group-empty">该供应商未返回任何模型</div>';
      body += renderManualInputRow(providerId);
    }
  }

  return `
    <div class="model-group${isCurrentGroup ? ' model-group--current' : ''}">
      <button type="button" class="model-group-header" role="menuitem" aria-expanded="${expanded}"
        data-provider="${escapeHtmlAttr(providerId)}">
        <span class="model-group-label">${label}</span>
        <span class="model-group-hint">${escapeHtml(groupModel || '未设置模型')}</span>
        ${isCurrentGroup ? '<span class="label-badge">当前</span>' : ''}
        <i aria-hidden="true" data-lucide="${expanded ? 'chevron-up' : 'chevron-down'}" class="icon-12"></i>
      </button>
      ${expanded ? `<div class="model-group-body">${body}</div>` : ''}
    </div>`;
}

function renderModelDropdownFooter() {
  return `
    <div class="dropdown-divider"></div>
    <button type="button" class="model-dropdown-footer-btn" role="menuitem">
      <i aria-hidden="true" data-lucide="settings" class="icon-14"></i>
      <span>管理供应商与密钥（设置）</span>
    </button>`;
}

function renderModelSwitchError() {
  return modelSwitcherState.switchError
    ? `<div class="model-switch-error" role="alert"><strong>模型切换失败</strong><span>${escapeHtml(modelSwitcherState.switchError)}</span><span>当前模型未更改。你可以选择其他模型或检查供应商设置后重试。</span></div>`
    : '';
}

function renderModelDropdown() {
  const dropdown = $('modelDropdown');
  const data = modelSwitcherState.switchable;
  if (!dropdown || !data) return;
  const currentProvider = data.current?.provider || '';
  const currentModel = data.current?.model || '';
  const providers = data.providers || [];

  if (!providers.length) {
    dropdown.innerHTML = `
      ${renderModelSwitchError()}
      <div class="model-dropdown-empty">
        <div class="model-dropdown-empty-text">还没有可切换的供应商。</div>
        <div class="model-dropdown-empty-hint">请先在 设置 → AI 服务 中配置 API Key，再回到这里切换模型。</div>
      </div>
      ${renderModelDropdownFooter()}`;
    lucide.createIcons();
    return;
  }

  dropdown.innerHTML =
    renderModelSwitchError() +
    providers.map((entry) => renderProviderGroup(entry, currentProvider, currentModel)).join('') +
    renderModelDropdownFooter();
  lucide.createIcons();
}

function renderModelDropdownError(message) {
  const dropdown = $('modelDropdown');
  if (!dropdown) return;
  dropdown.innerHTML = `
    <div class="model-dropdown-empty">
      <div class="model-dropdown-empty-text">${escapeHtml(message)}</div>
    </div>
    ${renderModelDropdownFooter()}`;
  lucide.createIcons();
}

function setupModelSwitcher() {
  const btn = $('modelSwitchBtn');
  const dropdown = $('modelDropdown');
  if (!btn || !dropdown) return;

  // 事件委托：模型项 / 分组头 / 手动输入 / 底部设置入口
  dropdown.addEventListener('click', (e) => {
    const retry = e.target.closest('.model-group-retry');
    if (retry) {
      loadProviderModels(retry.dataset.provider, { force: true });
      return;
    }
    const option = e.target.closest('.model-option');
    if (option) {
      selectModelOption(option.dataset.provider, option.dataset.model);
      return;
    }
    const header = e.target.closest('.model-group-header');
    if (header) {
      toggleProviderGroup(header.dataset.provider);
      return;
    }
    const footerBtn = e.target.closest('.model-dropdown-footer-btn');
    if (footerBtn) {
      closeModelSwitcher();
      openSettingsModal();
    }
  });

  dropdown.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const input = e.target.closest('.model-manual-input');
    if (!input) return;
    e.preventDefault();
    const providerId = input.closest('.model-manual-row')?.dataset.provider;
    selectModelOption(providerId, input.value);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modelSwitcherState.open) {
      closeModelSwitcher();
    }
  });

  refreshModelSwitcherLabel();
}

window.toggleModelSwitcher = toggleModelSwitcher;
window.openModelSwitcher = openModelSwitcher;
window.closeModelSwitcher = closeModelSwitcher;
window.refreshModelSwitcherLabel = refreshModelSwitcherLabel;
window.setupModelSwitcher = setupModelSwitcher;
