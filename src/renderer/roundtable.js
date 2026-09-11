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
  selected: {}, // expertId -> bool（默认全选，上限按模式：专家 4 位 / 玩家 8 位）
  rounds: 2, // 2 = 首轮发言 + 一轮互相回应（run_roundtable 默认语义）
  responseMode: 'live', // live = 有界实时回应 | rounds = 每轮全员回应
  userTemplates: [], // 用户保存的会议模板（localStorage）
  appliedTemplateId: '', // 当前已应用的模板（供高亮/删除）
  savingTemplate: false, // 「存为模板」行展开中
  overrides: {}, // expertId -> {provider, model} 会议级模型覆盖（仅 expert 模式；打开面板时重置）
};

// ============================================================================
// 会议模板（参会者 + 轮数 + 议题骨架）：内置预设 + 用户自定义（localStorage 持久化）
// ============================================================================
const TEMPLATE_STORAGE_KEY = 'linggan.teamTemplates';

const BUILTIN_TEMPLATES = [
  {
    id: 'builtin-kickoff',
    name: '立项会 · 灵感可行性评估',
    mode: 'expert',
    participants: ['idea-divergence', 'devils-advocate'],
    rounds: 2,
    topic: '评估「（在此替换为你的灵感）」是否值得立项：独特钩子成立吗？最可能死于什么？',
  },
  {
    id: 'builtin-system-review',
    name: '系统评审会 · 核心循环体检',
    mode: 'expert',
    participants: ['system-five-questions', 'devils-advocate'],
    rounds: 2,
    topic: '评审当前核心循环：系统之间有真实交互吗？孤立系统和弱连接在哪里？',
  },
  {
    id: 'builtin-playtest-review',
    name: '试玩复盘会 · 流失归因',
    mode: 'expert',
    participants: ['playtest-analyst', 'devils-advocate'],
    rounds: 2,
    topic: '根据试玩观察诊断流失原因：候选原因排序，并为头号假设设计单变量实验',
  },
  {
    id: 'builtin-player-sim',
    name: '玩家试玩 · 上线首月推演',
    mode: 'playtest',
    participants: ['hardcore', 'casual', 'f2p', 'social', 'competitor', 'story'],
    rounds: 2,
    topic: '（在此替换为设计要点：核心循环/卖点/付费模型）模拟上线首月玩家的真实反应',
  },
];

function loadUserTemplates() {
  try {
    const raw = localStorage.getItem(TEMPLATE_STORAGE_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((t) => t && t.id && t.name) : [];
  } catch (_) {
    return [];
  }
}

function persistUserTemplates(list) {
  try {
    localStorage.setItem(TEMPLATE_STORAGE_KEY, JSON.stringify(list));
  } catch (_) {
    // 存储失败（隐私模式等）：模板仅本次会话内可用
  }
}

function allTemplates() {
  return [...BUILTIN_TEMPLATES, ...roundtableState.userTemplates];
}

function findTemplate(id) {
  return allTemplates().find((t) => t.id === id) || null;
}

/** 应用模板：切换模式、按模板勾选参会者（交集为空则回退全选）、轮数与议题骨架预填 */
function applyRoundtableTemplate(id) {
  const t = findTemplate(id);
  if (!t) return;
  roundtableState.appliedTemplateId = id;
  roundtableState.mode = t.mode === 'playtest' ? 'playtest' : 'expert';
  const list = roundtableActiveList();
  const cap = roundtableMaxParticipants();
  const matched = list.filter((e) => (t.participants || []).includes(e.id)).slice(0, cap);
  roundtableState.selected = {};
  (matched.length ? matched : list.slice(0, cap)).forEach((e) => {
    roundtableState.selected[e.id] = true;
  });
  roundtableState.rounds = t.rounds === 3 ? 3 : 2;
  roundtableState.responseMode = t.responseMode === 'rounds' ? 'rounds' : 'live';
  renderRoundtablePanel({ topicArg: t.topic || '' });
}

/** 一键召开：应用模板后直接发送（议题骨架可在发送前于输入框修改） */
function runRoundtableTemplate() {
  const select = $('roundtableTemplateSelect');
  const id = select?.value || roundtableState.appliedTemplateId;
  if (!id || !findTemplate(id)) {
    toast('请先选择一个会议模板', 'error');
    return;
  }
  applyRoundtableTemplate(id);
  startRoundtable();
}

/** 把当前面板配置（模式+参会者+轮数+议题）保存为用户模板 */
function toggleSaveRoundtableTemplate() {
  roundtableState.savingTemplate = !roundtableState.savingTemplate;
  renderRoundtablePanel();
}

function confirmSaveRoundtableTemplate() {
  const nameInput = $('roundtableTemplateName');
  const name = nameInput?.value.trim() || '';
  if (!name) {
    toast('请先给模板起个名字', 'error');
    return;
  }
  const participants = roundtableActiveList()
    .filter((e) => roundtableState.selected[e.id])
    .slice(0, roundtableMaxParticipants())
    .map((e) => e.id);
  if (participants.length === 0) {
    toast('当前没有勾选任何参会者，无法保存模板', 'error');
    return;
  }
  const topicInput = $('roundtableTopic');
  const template = {
    id: `tpl_${Date.now()}`,
    name,
    mode: roundtableState.mode,
    participants,
    rounds: roundtableState.rounds,
    responseMode: roundtableState.responseMode,
    topic: topicInput?.value.trim() || '',
  };
  roundtableState.userTemplates.push(template);
  persistUserTemplates(roundtableState.userTemplates);
  roundtableState.savingTemplate = false;
  roundtableState.appliedTemplateId = template.id;
  toast(`模板「${name}」已保存`, 'success');
  renderRoundtablePanel();
}

function deleteRoundtableTemplate() {
  const id = roundtableState.appliedTemplateId;
  const idx = roundtableState.userTemplates.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const name = roundtableState.userTemplates[idx].name;
  roundtableState.userTemplates.splice(idx, 1);
  persistUserTemplates(roundtableState.userTemplates);
  roundtableState.appliedTemplateId = '';
  toast(`模板「${name}」已删除`, 'success');
  renderRoundtablePanel();
}

// 玩家画像镜像（与 src/agents/team/player-personas.ts 的 id/name/icon 保持同步）
const PLAYER_PROFILES = [
  { id: 'hardcore', name: '硬核玩家阿凯', description: '追求深度与技巧上限，最恨唯一最优解和数值碾压', icon: 'swords' },
  { id: 'casual', name: '休闲玩家小蔓', description: '通勤睡前玩 15 分钟，上手超过 5 分钟就退', icon: 'coffee' },
  { id: 'f2p', name: '白嫖精算师老K', description: '零氪党，一眼看穿 pay-to-win，为情怀付费', icon: 'coins' },
  { id: 'social', name: '社交玩家糖糖', description: '为朋友而玩，公会组队晒图驱动，独狼内容留不住', icon: 'users' },
  { id: 'competitor', name: '竞技玩家阿泽', description: '排位分即人生，PVP 平衡性和匹配公平是底线', icon: 'trophy' },
  { id: 'analyst', name: '数据党诸葛', description: '用表格玩游戏，一切系统在效率面前无所遁形', icon: 'calculator' },
  { id: 'story', name: '剧情党阿沅', description: '为一句台词买断，剧情注水/OOC 立刻弃坑', icon: 'book-open' },
  { id: 'collector', name: '收集党图图', description: '全图鉴强迫症，99% 完成度等于没完成', icon: 'gem' },
];

/** 各模式参会人数上限：专家发言带工具循环成本高（4 位）；玩家发言短，可承载更多（8 位）。
 *  与 agent-team.ts 的 MAX_ROUNDTABLE_EXPERTS / MAX_PLAYTEST_PLAYERS 保持同步。 */
function roundtableMaxParticipants() {
  return roundtableState.mode === 'playtest' ? 8 : 4;
}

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
  roundtableState.userTemplates = loadUserTemplates();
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
    roundtableState.overrides = {}; // 每次打开都是新会议，模型覆盖不跨开合残留
    // 默认全选当前模式的参会者（专家或玩家画像，上限按模式区分：专家 4 / 玩家 8）
    roundtableState.selected = {};
    roundtableActiveList()
      .slice(0, roundtableMaxParticipants())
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
  // 重开面板回到常态（命名行不跨开合残留）
  roundtableState.savingTemplate = false;
}

function toggleRoundtableExpert(expertId) {
  const participants = roundtableActiveList();
  if (!participants.some((expert) => expert.id === expertId)) return;
  const cap = roundtableMaxParticipants();
  if (
    !roundtableState.selected[expertId] &&
    participants.filter((expert) => roundtableState.selected[expert.id]).length >= cap
  ) {
    toast(`本场最多选择 ${cap} 位，请先取消一位再选择`, 'info');
    return;
  }
  roundtableState.selected[expertId] = !roundtableState.selected[expertId];
  renderRoundtablePanel();
}

function setRoundtableRounds(rounds) {
  roundtableState.rounds = rounds;
  renderRoundtablePanel();
}

function setRoundtableResponseMode(mode) {
  roundtableState.responseMode = mode === 'rounds' ? 'rounds' : 'live';
  renderRoundtablePanel();
}

/** 切换模式（专家圆桌 / 玩家试玩）：重置为该模式下全选；手动切模式即脱离已应用模板 */
function setRoundtableMode(mode) {
  if (roundtableState.mode === mode) return;
  roundtableState.mode = mode;
  roundtableState.appliedTemplateId = '';
  roundtableState.selected = {};
  roundtableActiveList()
    .slice(0, roundtableMaxParticipants())
    .forEach((e) => {
      roundtableState.selected[e.id] = true;
    });
  renderRoundtablePanel();
}

/**
 * 专家模型覆盖：供应商下拉选项。
 * 空选项 = 跟随技能绑定（文案动态反映当前实际生效的参会模型），其余选项复用 ui.js 的
 * PROVIDER_PRESETS（12 供应商，与设置页同源）。expert 模式专用（玩家画像无模型概念）。
 */
function roundtableProviderOptions(expert, selectedProvider) {
  const presets = typeof PROVIDER_PRESETS === 'object' && PROVIDER_PRESETS ? PROVIDER_PRESETS : {};
  const bound = expert.llmProvider
    ? `${expert.llmProvider}${expert.llmModel ? ' · ' + expert.llmModel : ''}`
    : '';
  const emptyLabel = bound ? `跟随技能绑定（${bound}）` : '主模型（技能未绑定）';
  const options = [
    `<option value=""${selectedProvider ? '' : ' selected'}>${escapeHtml(emptyLabel)}</option>`,
  ];
  for (const [id, preset] of Object.entries(presets)) {
    const label = (preset && preset.label) || id;
    options.push(
      `<option value="${escapeHtmlAttr(id)}"${id === selectedProvider ? ' selected' : ''}>${escapeHtml(label)}</option>`,
    );
  }
  return options.join('');
}

/**
 * 专家模型覆盖行：供应商下拉 + 模型名输入。
 * 放在勾选 button 外（item 包裹结构），点击/聚焦控件不会误触发行勾选；
 * 未做覆盖时模型输入禁用，placeholder 提示当前实际生效的模型。
 */
function roundtableExpertBindingHtml(expert) {
  const ov = roundtableState.overrides[expert.id];
  const provider = (ov && ov.provider) || '';
  const model = (ov && ov.model) || '';
  const boundModel = expert.llmProvider ? expert.llmModel || '供应商默认' : '供应商默认';
  const modelPlaceholder = ov ? '模型名（留空用供应商默认）' : `当前生效：${boundModel}`;
  return `
    <div class="roundtable-expert-binding">
      <select class="roundtable-binding-select" data-binding-id="${escapeHtmlAttr(expert.id)}"
        title="为该专家临时指定本次会议的模型供应商（需已在设置中配置该供应商 API Key，缺失时自动回退主模型）">
        ${roundtableProviderOptions(expert, provider)}
      </select>
      <input type="text" class="roundtable-binding-model" data-binding-id="${escapeHtmlAttr(expert.id)}"
        placeholder="${escapeHtmlAttr(modelPlaceholder)}" value="${escapeHtmlAttr(model)}"
        maxlength="120" ${ov ? '' : 'disabled'}
        title="该专家本次会议使用的模型名（留空用供应商默认模型）" />
    </div>`;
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
    .map((e) => {
      // 模型覆盖行仅 expert 模式且勾选时显示（玩家画像无模型概念）
      const binding =
        !isPlaytest && roundtableState.selected[e.id] ? roundtableExpertBindingHtml(e) : '';
      return `
    <div class="roundtable-expert-item">
      <button type="button" class="roundtable-expert-row${roundtableState.selected[e.id] ? ' selected' : ''}"
        role="menuitemcheckbox" aria-checked="${!!roundtableState.selected[e.id]}"
        data-expert="${escapeHtmlAttr(e.id)}">
        <span class="roundtable-expert-check">${roundtableState.selected[e.id] ? '<i aria-hidden="true" data-lucide="check" class="icon-12"></i>' : ''}</span>
        <i aria-hidden="true" data-lucide="${escapeHtmlAttr(e.icon || 'user-round')}" class="icon-14"></i>
        <span class="roundtable-expert-info">
          <span class="roundtable-expert-name">${escapeHtml(e.name)}</span>
          <span class="roundtable-expert-desc">${escapeHtml(e.description)}</span>
        </span>
      </button>
      ${binding}
    </div>`;
    })
    .join('');

  const selectedCount = experts.filter((e) => roundtableState.selected[e.id]).length;
  // 重渲染（勾选/切轮数）时保留已输入的议题，避免 innerHTML 重建丢失
  const topicValue = topicArg || $('roundtableTopic')?.value || '';
  const topicPlaceholder = isPlaytest
    ? '设计要点：核心循环/卖点/付费模型（越具体推演越准）'
    : '议题：要推演的设计问题（留空则取输入框内容）';
  const responseModeRow = isPlaytest
    ? ''
    : `<div class="roundtable-rounds">
      <span class="roundtable-rounds-label">讨论方式</span>
      <button type="button" class="roundtable-round-btn${roundtableState.responseMode === 'live' ? ' selected' : ''}" data-response-mode="live" aria-pressed="${roundtableState.responseMode === 'live'}">实时回应</button>
      <button type="button" class="roundtable-round-btn${roundtableState.responseMode === 'rounds' ? ' selected' : ''}" data-response-mode="rounds" aria-pressed="${roundtableState.responseMode === 'rounds'}">全员轮次</button>
      <span class="roundtable-rounds-hint">${roundtableState.responseMode === 'live' ? '首轮全员，后续每批最多 2 位相关专家' : '每轮所有专家都回应'}</span>
    </div>`;

  // 模板选择器（内置预设 + 用户模板；选中即预填，▶ 一键按模板召开）
  const templates = allTemplates();
  const builtinOpts = BUILTIN_TEMPLATES.map(
    (t) =>
      `<option value="${escapeHtmlAttr(t.id)}"${t.id === roundtableState.appliedTemplateId ? ' selected' : ''}>${escapeHtml(t.name)}</option>`,
  ).join('');
  const userOpts =
    roundtableState.userTemplates.length > 0
      ? roundtableState.userTemplates
          .map(
            (t) =>
              `<option value="${escapeHtmlAttr(t.id)}"${t.id === roundtableState.appliedTemplateId ? ' selected' : ''}>${escapeHtml(t.name)}</option>`,
          )
          .join('')
      : '';
  const templateSelect = `<select class="roundtable-template-select" id="roundtableTemplateSelect" title="选择会议模板（参会者+轮数+议题骨架）">
      <option value="">选择模板…</option>
      <optgroup label="内置模板">${builtinOpts}</optgroup>
      ${userOpts ? `<optgroup label="我的模板">${userOpts}</optgroup>` : ''}
    </select>`;
  const isUserTemplate = !!findTemplate(roundtableState.appliedTemplateId)?.id?.startsWith('tpl_');
  const templateRow = `<div class="roundtable-templates">
      ${templateSelect}
      <button type="button" class="roundtable-template-run" id="roundtableTemplateRun" title="按模板一键召开（发送前可在下方修改议题）" aria-label="按模板一键召开">
        <i aria-hidden="true" data-lucide="play" class="icon-12"></i>
      </button>
      <button type="button" class="roundtable-template-save" id="roundtableTemplateSave" title="把当前配置存为模板">存为模板</button>
      ${isUserTemplate ? '<button type="button" class="roundtable-template-delete" id="roundtableTemplateDelete" title="删除当前选中的我的模板"><i aria-hidden="true" data-lucide="trash-2" class="icon-12"></i></button>' : ''}
    </div>`;
  const saveRow = roundtableState.savingTemplate
    ? `<div class="roundtable-template-save-row">
        <input type="text" id="roundtableTemplateName" class="roundtable-topic-input" placeholder="模板名称，如：周五系统评审会" />
        <button type="button" class="btn-secondary-sm" id="roundtableTemplateNameConfirm">保存</button>
        <button type="button" class="btn-secondary-sm" id="roundtableTemplateNameCancel">取消</button>
      </div>`
    : '';

  panel.innerHTML = `
    <div class="roundtable-header">
      <div class="roundtable-mode-toggle">
        <button type="button" class="roundtable-mode-btn${!isPlaytest ? ' selected' : ''}" data-mode="expert" aria-pressed="${!isPlaytest}">专家圆桌</button>
        <button type="button" class="roundtable-mode-btn${isPlaytest ? ' selected' : ''}" data-mode="playtest" aria-pressed="${isPlaytest}">玩家试玩</button>
      </div>
      <span class="roundtable-header-hint">多轮互相讨论 · 消耗较高</span>
    </div>
    ${templateRow}
    ${saveRow}
    <div class="roundtable-experts">${expertRows}</div>
    ${responseModeRow}
    <div class="roundtable-rounds">
      <span class="roundtable-rounds-label">轮数</span>
      <button type="button" class="roundtable-round-btn${roundtableState.rounds === 2 ? ' selected' : ''}" data-rounds="2" aria-pressed="${roundtableState.rounds === 2}">2 轮</button>
      <button type="button" class="roundtable-round-btn${roundtableState.rounds === 3 ? ' selected' : ''}" data-rounds="3" aria-pressed="${roundtableState.rounds === 3}">3 轮</button>
      <span class="roundtable-rounds-custom" id="roundtableRoundsCustomToggle" role="button" tabindex="0" title="自定义轮数（1-6）">自定义</span>
      <input type="number" id="roundtableRoundsInput" class="roundtable-rounds-input" min="1" max="${isPlaytest ? 3 : 6}" step="1"
        value="${roundtableState.rounds}" style="display:none;" title="轮数（1-${isPlaytest ? 3 : 6}）" />
      <span class="roundtable-rounds-hint">已选 ${selectedCount} 位${isPlaytest ? '玩家' : '专家'} · 最多 ${roundtableMaxParticipants()} 位</span>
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

/** 会议成本粗估：单参会者单轮约 1 万 tokens（persona+简报+工具循环+发言）+ 汇总与纪要开销 */
function estimateRoundtableCost(participants, rounds, responseMode) {
  const PER_PARTICIPANT_ROUND = 10000;
  const OVERHEAD = 5000;
  // 期望轮数：计划轮 + 期望加时（插话落点随机，按 0.5 轮折算）；引导轮按 0 折算（用户注入才有）
  const expectedRounds = rounds + 0.5;
  const expectedRuns = responseMode === 'live'
    ? participants + Math.min(2, participants) * Math.max(0, expectedRounds - 1)
    : participants * expectedRounds;
  const total = Math.round(expectedRuns * PER_PARTICIPANT_ROUND + OVERHEAD);
  return { total, text: total >= 10000 ? `${(total / 10000).toFixed(1)} 万` : `${total}` };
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
  const selected = experts.filter((e) => roundtableState.selected[e.id]).slice(0, roundtableMaxParticipants());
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
  const responseMode = roundtableState.responseMode;
  // 会议级模型覆盖：被覆盖的专家用对象形式 {id, provider, model} 传入，其余保持字符串 ID
  const expertArgs = selected.map((e) => {
    const ov = roundtableState.overrides[e.id];
    if (!ov || !ov.provider) return `'${e.id}'`;
    const model = (ov.model || '').trim();
    return model
      ? `{ id: '${e.id}', provider: '${ov.provider}', model: '${model}' }`
      : `{ id: '${e.id}', provider: '${ov.provider}' }`;
  });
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
          `1. 调用 run_roundtable 工具：experts=[${expertArgs.join(', ')}]、topic="${topic}"、rounds=${rounds}、mode="${responseMode}"；experts 中对象形式 {id, provider, model} 表示为该专家临时指定参会模型（凭据缺失时自动回退主模型）；把与议题相关的项目文档要点和已确认的关键设定作为 material 传入，避免专家盲猜。`,
          '2. 讨论结束后向用户汇总：共识点、分歧点（如实呈现，不替我裁决）、建议的行动项。',
        ].join('\n');

  // 成本预估确认：会议是高消耗操作，召开前让用户看到估算并显式确认
  const isPlaytest = roundtableState.mode === 'playtest';
  const est = estimateRoundtableCost(
    selected.length,
    rounds,
    isPlaytest ? 'rounds' : responseMode,
  );
  showConfirm(
    isPlaytest ? '召开玩家试玩推演' : '召开专家圆桌',
    `预计消耗约 ${est.text} tokens（${isPlaytest || responseMode === 'rounds' ? `${selected.length} 位${isPlaytest ? '玩家' : '专家'}参与每轮` : `${selected.length} 位专家首轮并行，后续每批最多 2 位回应`}；含插话加时期望，会中引导新议题会再增加消耗）。估算值，实际取决于参会者读取文档的量。确定召开吗？`,
    () => {
      closeRoundtablePanel();
      // 议题若来自输入框则清空，避免发送后残留
      if (chatInput && chatInput.value.trim() === topic) {
        chatInput.value = '';
        if (typeof autoResizeTextarea === 'function') autoResizeTextarea(chatInput);
      }
      sendMessage(preset);
    },
    { danger: false, okLabel: isPlaytest ? '开始推演' : '召开圆桌' },
  );
}

function setupRoundtablePanel() {
  const btn = $('roundtableBtn');
  const panel = $('roundtablePanel');
  if (!btn || !panel) return;

  // 事件委托：模式切换 / 模板操作 / 专家勾选 / 轮数切换 / 召开按钮 / 议题回车
  panel.addEventListener('click', (e) => {
    const modeBtn = e.target.closest('.roundtable-mode-btn');
    if (modeBtn) {
      setRoundtableMode(modeBtn.dataset.mode === 'playtest' ? 'playtest' : 'expert');
      return;
    }
    if (e.target.closest('#roundtableTemplateRun')) {
      runRoundtableTemplate();
      return;
    }
    if (e.target.closest('#roundtableTemplateSave')) {
      toggleSaveRoundtableTemplate();
      return;
    }
    if (e.target.closest('#roundtableTemplateDelete')) {
      deleteRoundtableTemplate();
      return;
    }
    if (e.target.closest('#roundtableTemplateNameConfirm')) {
      confirmSaveRoundtableTemplate();
      return;
    }
    if (e.target.closest('#roundtableTemplateNameCancel')) {
      toggleSaveRoundtableTemplate();
      return;
    }
    const expertRow = e.target.closest('.roundtable-expert-row');
    if (expertRow) {
      toggleRoundtableExpert(expertRow.dataset.expert);
      return;
    }
    const responseModeBtn = e.target.closest('[data-response-mode]');
    if (responseModeBtn) {
      setRoundtableResponseMode(responseModeBtn.dataset.responseMode);
      return;
    }
    const roundBtn = e.target.closest('.roundtable-round-btn');
    if (roundBtn) {
      setRoundtableRounds(parseInt(roundBtn.dataset.rounds || '2', 10));
      return;
    }
    if (e.target.closest('#roundtableRoundsCustomToggle')) {
      const input = $('roundtableRoundsInput');
      if (input) {
        input.style.display = input.style.display === 'none' ? '' : 'none';
        if (input.style.display !== 'none') input.focus();
      }
      return;
    }
    if (e.target.closest('#roundtableStartBtn')) {
      startRoundtable();
    }
  });
  // 模板选择：选中即预填面板（mode/参会者/轮数/议题骨架）
  panel.addEventListener('change', (e) => {
    if (e.target.id === 'roundtableTemplateSelect' && e.target.value) {
      applyRoundtableTemplate(e.target.value);
      return;
    }
    // 轮数自定义输入：钳制 1..max 后应用
    if (e.target.id === 'roundtableRoundsInput') {
      const max = parseInt(e.target.max || '6', 10);
      const v = Math.min(max, Math.max(1, Math.floor(Number(e.target.value) || 2)));
      e.target.value = v;
      setRoundtableRounds(v);
      return;
    }
    // 专家模型覆盖：选择/取消供应商（重渲染以启用/禁用模型输入并更新提示文案）
    const bindingSelect = e.target.closest('.roundtable-binding-select');
    if (bindingSelect) {
      const id = bindingSelect.dataset.bindingId;
      if (!id) return;
      if (bindingSelect.value) {
        roundtableState.overrides[id] = {
          provider: bindingSelect.value,
          model: roundtableState.overrides[id]?.model || '',
        };
      } else {
        delete roundtableState.overrides[id];
      }
      renderRoundtablePanel();
    }
  });
  // 专家模型覆盖的模型名输入：实时写入覆盖状态（不重渲染，避免打断输入）
  panel.addEventListener('input', (e) => {
    const modelInput = e.target.closest('.roundtable-binding-model');
    if (!modelInput) return;
    const ov = roundtableState.overrides[modelInput.dataset.bindingId];
    if (ov) ov.model = modelInput.value.trim();
  });
  panel.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (e.target.id === 'roundtableRoundsInput') {
      e.preventDefault();
      e.target.dispatchEvent(new Event('change'));
      e.target.blur();
      return;
    }
    if (e.target.id === 'roundtableTemplateName') {
      e.preventDefault();
      confirmSaveRoundtableTemplate();
      return;
    }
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
