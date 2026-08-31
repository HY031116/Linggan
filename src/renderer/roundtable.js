// ===== 专家圆桌快捷入口 =====
// 输入框工具栏「圆桌」按钮（多智能体协作 UI 入口）：
// 选择参会专家 + 轮数 + 议题 → 生成结构化请求发送给主 Agent，
// 由主 Agent 调用 run_roundtable 工具执行——保持单一编排入口，
// 复用流式思考/讨论时间线/持久化/取消的完整链路（docs/MULTI-AGENT.md）。
// 专家清单来自 skill:listExperts（frontmatter role: agent 的技能）。

const roundtableState = {
  open: false,
  mode: 'expert', // 'expert' = 设计专家圆桌 | 'playtest' = 玩家群像试玩
  experts: null, // [{id, name, description, icon}]
  selected: {}, // expertId -> bool（默认全选，上限 4 位）
  rounds: 2, // 2 = 首轮发言 + 一轮互相回应（run_roundtable 默认语义）
};

// 玩家画像镜像（与 src/agents/team/player-personas.ts 的 id/name/icon 保持同步）
const PLAYER_PROFILES = [
  { id: 'hardcore', name: '硬核玩家阿凯', description: '追求深度与技巧上限，最恨唯一最优解和数值碾压', icon: 'swords' },
  { id: 'casual', name: '休闲玩家小蔓', description: '通勤睡前玩 15 分钟，上手超过 5 分钟就退', icon: 'coffee' },
  { id: 'f2p', name: '白嫖精算师老K', description: '零氪党，一眼看穿 pay-to-win，为情怀付费', icon: 'coins' },
  { id: 'social', name: '社交玩家糖糖', description: '为朋友而玩，公会组队晒图驱动，独狼内容留不住', icon: 'users' },
];

function roundtableActiveList() {
  return roundtableState.mode === 'playtest' ? PLAYER_PROFILES : roundtableState.experts || [];
}

function toggleRoundtablePanel() {
  if (roundtableState.open) {
    closeRoundtablePanel();
  } else {
    openRoundtablePanel();
  }
}

async function openRoundtablePanel(topicArg) {
  const panel = $('roundtablePanel');
  const btn = $('roundtableBtn');
  if (!panel || !btn) return;
  // 与模型切换器互斥（M6 弹层互斥约定）
  if (typeof closeModelSwitcher === 'function') closeModelSwitcher();
  roundtableState.open = true;
  panel.classList.add('show');
  btn.setAttribute('aria-expanded', 'true');
  renderRoundtablePanel({ loading: true });
  try {
    const result = await window.api.skill.listExperts();
    if (!roundtableState.open) return; // 打开期间已被关闭
    if (!result?.success) {
      renderRoundtablePanel({ error: result?.error || '无法获取专家列表，请关闭后重试' });
      return;
    }
    roundtableState.experts = result.data || [];
    // 默认全选当前模式的参会者（专家或玩家画像，编排层上限 4 位）
    roundtableState.selected = {};
    roundtableActiveList()
      .slice(0, 4)
      .forEach((e) => {
        roundtableState.selected[e.id] = true;
      });
    renderRoundtablePanel({ topicArg });
  } catch (e) {
    if (roundtableState.open) {
      renderRoundtablePanel({ error: e?.message || '无法获取专家列表，请检查后重试' });
    }
  }
}

function closeRoundtablePanel() {
  const panel = $('roundtablePanel');
  const btn = $('roundtableBtn');
  if (panel) panel.classList.remove('show');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  roundtableState.open = false;
}

function toggleRoundtableExpert(expertId) {
  roundtableState.selected[expertId] = !roundtableState.selected[expertId];
  renderRoundtablePanel();
}

function setRoundtableRounds(rounds) {
  roundtableState.rounds = rounds;
  renderRoundtablePanel();
}

/** 切换模式（专家圆桌 / 玩家试玩）：重置为该模式下全选 */
function setRoundtableMode(mode) {
  if (roundtableState.mode === mode) return;
  roundtableState.mode = mode;
  roundtableState.selected = {};
  roundtableActiveList()
    .slice(0, 4)
    .forEach((e) => {
      roundtableState.selected[e.id] = true;
    });
  renderRoundtablePanel();
}

function renderRoundtablePanel({ loading = false, error = '', topicArg = '' } = {}) {
  const panel = $('roundtablePanel');
  if (!panel) return;

  if (loading) {
    panel.innerHTML =
      '<div class="model-dropdown-loading"><div class="thinking-indicator"><span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span></div></div>';
    return;
  }
  if (error) {
    panel.innerHTML = `<div class="model-dropdown-empty"><div class="model-dropdown-empty-text">${escapeHtml(error)}</div></div>`;
    return;
  }

  const experts = roundtableActiveList();
  const isPlaytest = roundtableState.mode === 'playtest';
  if (!isPlaytest && experts.length === 0) {
    panel.innerHTML = `<div class="model-dropdown-empty">
      <div class="model-dropdown-empty-text">还没有可派发的专家。</div>
      <div class="model-dropdown-empty-hint">在技能目录的 SKILL.md frontmatter 中加入 role: agent，即可把技能升级为可派发专家。</div>
    </div>`;
    return;
  }

  const expertRows = experts
    .slice(0, 4)
    .map(
      (e) => `
    <button type="button" class="roundtable-expert-row${roundtableState.selected[e.id] ? ' selected' : ''}"
      role="menuitemcheckbox" aria-checked="${!!roundtableState.selected[e.id]}"
      data-expert="${escapeHtmlAttr(e.id)}">
      <span class="roundtable-expert-check">${roundtableState.selected[e.id] ? '<i aria-hidden="true" data-lucide="check" class="icon-12"></i>' : ''}</span>
      <i aria-hidden="true" data-lucide="${escapeHtmlAttr(e.icon || 'user-round')}" class="icon-14"></i>
      <span class="roundtable-expert-info">
        <span class="roundtable-expert-name">${escapeHtml(e.name)}</span>
        <span class="roundtable-expert-desc">${escapeHtml(e.description)}</span>
      </span>
    </button>`,
    )
    .join('');

  const selectedCount = experts.filter((e) => roundtableState.selected[e.id]).length;
  // 重渲染（勾选/切轮数）时保留已输入的议题，避免 innerHTML 重建丢失
  const topicValue = topicArg || $('roundtableTopic')?.value || '';
  const topicPlaceholder = isPlaytest
    ? '设计要点：核心循环/卖点/付费模型（越具体推演越准）'
    : '议题：要推演的设计问题（留空则取输入框内容）';

  panel.innerHTML = `
    <div class="roundtable-header">
      <div class="roundtable-mode-toggle">
        <button type="button" class="roundtable-mode-btn${!isPlaytest ? ' selected' : ''}" data-mode="expert">专家圆桌</button>
        <button type="button" class="roundtable-mode-btn${isPlaytest ? ' selected' : ''}" data-mode="playtest">玩家试玩</button>
      </div>
      <span class="roundtable-header-hint">多轮互相讨论 · 消耗较高</span>
    </div>
    <div class="roundtable-experts">${expertRows}</div>
    <div class="roundtable-rounds">
      <span class="roundtable-rounds-label">轮数</span>
      <button type="button" class="roundtable-round-btn${roundtableState.rounds === 2 ? ' selected' : ''}" data-rounds="2">2 轮</button>
      <button type="button" class="roundtable-round-btn${roundtableState.rounds === 3 ? ' selected' : ''}" data-rounds="3">3 轮</button>
      <span class="roundtable-rounds-hint">${selectedCount} 位${isPlaytest ? '玩家' : '专家'}参会</span>
    </div>
    <div class="roundtable-topic">
      <input type="text" id="roundtableTopic" class="roundtable-topic-input"
        placeholder="${escapeHtmlAttr(topicPlaceholder)}" value="${escapeHtmlAttr(topicValue)}" />
    </div>
    <div class="roundtable-footer">
      <button type="button" class="btn-primary btn-sm roundtable-start-btn" id="roundtableStartBtn">
        <i aria-hidden="true" data-lucide="${isPlaytest ? 'gamepad-2' : 'users-round'}" class="icon-14"></i>${isPlaytest ? '开始试玩推演' : '召开圆桌'}
      </button>
    </div>`;
  lucide.createIcons({ root: panel });
}

function startRoundtable() {
  const topicInput = $('roundtableTopic');
  const panelTopic = topicInput?.value.trim() || '';
  const chatInput = $('chatInput');
  const topic = panelTopic || (chatInput?.value.trim() || '');
  if (!topic) {
    toast('请先输入圆桌议题', 'error');
    return;
  }
  const experts = roundtableActiveList();
  const selected = experts.filter((e) => roundtableState.selected[e.id]).slice(0, 4);
  if (selected.length === 0) {
    toast(roundtableState.mode === 'playtest' ? '请至少选择一位参玩玩家' : '请至少选择一位参会专家', 'error');
    return;
  }
  if (!state.currentProjectId) {
    toast('请先选择一个项目', 'error');
    return;
  }
  if (!state.hasLLMConfig) {
    toast('请先配置 API Key', 'error');
    return;
  }
  if (state.isLoading) {
    toast('请等待当前回复完成再召开圆桌', 'error');
    return;
  }

  const ids = selected.map((e) => e.id);
  const names = selected.map((e) => e.name).join('、');
  const rounds = roundtableState.rounds;
  const preset =
    roundtableState.mode === 'playtest'
      ? [
          '请立即组织一场玩家群像试玩推演（多智能体模拟）。',
          '',
          `设计要点：${topic}`,
          '',
          `参玩玩家：${names}（ID：${ids.join('、')}）`,
          `轮数：${rounds} 轮`,
          '',
          '执行要求：',
          `1. 调用 simulate_players 工具：design_brief="${topic}"、player_types=[${ids
            .map((i) => `'${i}'`)
            .join(', ')}]、rounds=${rounds}；若项目文档中有与本设计相关的设定（核心循环/系统/付费点），提炼进 design_brief，让玩家看材料试玩而不是盲猜。`,
          '2. 推演结束后向用户总结：各玩家的留存/付费判断、共性的流失点（纪要卡已生成时提示查看），保持简短。',
        ].join('\n')
      : [
          '请立即召开专家圆桌讨论（多智能体推演）。',
          '',
          `主题：${topic}`,
          '',
          `参会专家：${names}（ID：${ids.join('、')}）`,
          `轮数：${rounds} 轮`,
          '',
          '执行要求：',
          `1. 调用 run_roundtable 工具：experts=[${ids
            .map((i) => `'${i}'`)
            .join(', ')}]、topic="${topic}"、rounds=${rounds}；把与议题相关的项目文档要点和已确认的关键设定作为 material 传入，避免专家盲猜。`,
          '2. 讨论结束后向用户汇总：共识点、分歧点（如实呈现，不替我裁决）、建议的行动项。',
        ].join('\n');

  closeRoundtablePanel();
  // 议题若来自输入框则清空，避免发送后残留
  if (chatInput && chatInput.value.trim() === topic) {
    chatInput.value = '';
    if (typeof autoResizeTextarea === 'function') autoResizeTextarea(chatInput);
  }
  sendMessage(preset);
}

function setupRoundtablePanel() {
  const btn = $('roundtableBtn');
  const panel = $('roundtablePanel');
  if (!btn || !panel) return;

  // 事件委托：模式切换 / 专家勾选 / 轮数切换 / 召开按钮 / 议题回车
  panel.addEventListener('click', (e) => {
    const modeBtn = e.target.closest('.roundtable-mode-btn');
    if (modeBtn) {
      setRoundtableMode(modeBtn.dataset.mode === 'playtest' ? 'playtest' : 'expert');
      return;
    }
    const expertRow = e.target.closest('.roundtable-expert-row');
    if (expertRow) {
      toggleRoundtableExpert(expertRow.dataset.expert);
      return;
    }
    const roundBtn = e.target.closest('.roundtable-round-btn');
    if (roundBtn) {
      setRoundtableRounds(parseInt(roundBtn.dataset.rounds || '2', 10));
      return;
    }
    if (e.target.closest('#roundtableStartBtn')) {
      startRoundtable();
    }
  });
  panel.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (e.target.closest('.roundtable-topic-input')) {
      e.preventDefault();
      startRoundtable();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && roundtableState.open) {
      closeRoundtablePanel();
    }
  });
  document.addEventListener('mousedown', (e) => {
    if (!roundtableState.open) return;
    const switcher = $('roundtableSwitcher');
    if (switcher && !switcher.contains(e.target)) {
      closeRoundtablePanel();
    }
  });
}

window.toggleRoundtablePanel = toggleRoundtablePanel;
window.openRoundtablePanel = openRoundtablePanel;
window.closeRoundtablePanel = closeRoundtablePanel;
window.setupRoundtablePanel = setupRoundtablePanel;
