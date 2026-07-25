// 项目级总览摘要 抽屉 UI
// 依赖：state.js / utils.js（toast/escapeHtml/escapeHtmlAttr/renderMarkdown/$）
//
// 定位（参考 src/services/project-summary.ts）：
// - 跨文档综合，输出项目整体蓝图（项目定位/核心玩法/主要系统/关键设计决策/覆盖状态）
// - 区别于 KeySettings（数值硬约束）/ doc_summaries（单文档摘要软约束）/ agent_memories（跨会话软背景）
// - 项目总览是"项目级认知"层，不参与约束检测
//
// 安全规范（AGENTS.md）：
// - 所有用户可见字符串插入 HTML 文本上下文用 escapeHtml
// - 所有用户可控字符串插入 HTML 属性上下文用 escapeHtmlAttr
// - LLM 生成的 Markdown 摘要用 renderMarkdown 渲染（已内置 DOMPurify 防 XSS）
// - 动态绑定的点击事件改用 addEventListener + dataset，避免内联 onclick 拼接字符串被注入

let psumDrawerOpen = false;
let psumExtracting = false; // 防止重复触发提取
let psumUnsubExtracted = null;

/**
 * 打开项目总览抽屉
 * 先 open + 显示 loading，再异步读取缓存
 */
async function openProjectSummaryDrawer() {
  // M6：关闭其他面板
  if (state.selectionEdit?.active && typeof closeSelectionEdit === 'function') {
    closeSelectionEdit();
  }
  if (typeof closeConfirmModal === 'function') closeConfirmModal();
  if (typeof closeKeySettingsDrawer === 'function') closeKeySettingsDrawer();
  if (typeof closeMemoryDrawer === 'function') closeMemoryDrawer();

  if (!state.currentProjectId) {
    toast('请先选择项目', 'warning');
    return;
  }

  psumDrawerOpen = true;

  const drawer = $('projectSummaryDrawer');
  const overlay = $('projectSummaryDrawerOverlay');
  if (drawer) {
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
  }
  if (overlay) overlay.classList.add('open');

  // 渲染 loading
  const body = $('projectSummaryBody');
  if (body) {
    body.innerHTML =
      '<div class="ks-empty"><i data-lucide="loader-2" class="icon-32" style="animation:spin 1s linear infinite;"></i><p>加载中...</p></div>';
    if (window.lucide) lucide.createIcons({ root: body });
  }

  await fetchAndRenderProjectSummary();
}

/**
 * 关闭项目总览抽屉
 */
function closeProjectSummaryDrawer() {
  const drawer = $('projectSummaryDrawer');
  const overlay = $('projectSummaryDrawerOverlay');
  if (drawer) {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
  }
  if (overlay) overlay.classList.remove('open');
  psumDrawerOpen = false;
  psumExtracting = false;
}

/**
 * 读取缓存并渲染
 * 缓存命中 → 渲染摘要；缓存未命中 → 渲染空状态 + 生成按钮
 */
async function fetchAndRenderProjectSummary() {
  if (!state.currentProjectId) return;
  const body = $('projectSummaryBody');
  if (!body) return;

  try {
    const result = await window.api.project.getSummary(state.currentProjectId);
    if (!result.success) {
      renderProjectSummaryError(result.error || '读取失败');
      return;
    }
    const summary = result.data;
    if (!summary) {
      // 无缓存：渲染空状态 + 生成按钮
      renderProjectSummaryEmpty();
      return;
    }
    renderProjectSummaryContent(summary);
  } catch (e) {
    renderProjectSummaryError(e.message || String(e));
  }
}

/**
 * 渲染摘要内容（Markdown 渲染 + 元信息 + 重新生成按钮）
 */
function renderProjectSummaryContent(summary) {
  const body = $('projectSummaryBody');
  if (!body) return;

  // 元信息（生成时间、文档数）
  const updatedText = formatProjectSummaryTime(summary.updated_at);
  const docCount = Number(summary.doc_count) || 0;
  const sourceCount = Array.isArray(summary.source_doc_ids)
    ? summary.source_doc_ids.length
    : 0;

  // 摘要正文（LLM 生成的 Markdown，renderMarkdown 已含 DOMPurify）
  const summaryHtml = renderMarkdown(summary.summary || '');

  body.innerHTML = `
    <div class="psum-content">
      <div class="psum-meta">
        <span class="psum-meta-item" title="${escapeHtmlAttr('生成时间')}">
          <i data-lucide="clock" class="icon-12"></i>
          ${escapeHtml(updatedText || '未知时间')}
        </span>
        <span class="psum-meta-item" title="${escapeHtmlAttr('基于文档数')}">
          <i data-lucide="files" class="icon-12"></i>
          基于 ${docCount} 篇文档
          ${sourceCount !== docCount ? `（${sourceCount} 篇来源）` : ''}
        </span>
      </div>
      <div class="psum-summary markdown-body">${summaryHtml}</div>
    </div>
    <div class="psum-actions">
      <button class="btn-primary btn-sm" data-action="regenerate" ${
        psumExtracting ? 'disabled' : ''
      }>
        <i data-lucide="refresh-cw" class="icon-14"></i>
        ${psumExtracting ? '提取中...' : '重新生成'}
      </button>
    </div>
  `;
  if (window.lucide) lucide.createIcons({ root: body });

  // 绑定重新生成按钮
  const regenBtn = body.querySelector('[data-action="regenerate"]');
  if (regenBtn) {
    regenBtn.addEventListener('click', () => {
      triggerProjectSummaryExtraction();
    });
  }
}

/**
 * 渲染空状态（无缓存）
 */
function renderProjectSummaryEmpty() {
  const body = $('projectSummaryBody');
  if (!body) return;
  body.innerHTML = `
    <div class="ks-empty">
      <i data-lucide="file-text" class="icon-32"></i>
      <p>暂无项目总览</p>
      <p style="font-size: var(--text-xs); opacity: 0.7;">
        点击下方按钮，AI 将综合所有文档生成项目整体蓝图
      </p>
      <button class="btn-primary btn-sm" data-action="generate" style="margin-top: var(--space-3);">
        <i data-lucide="sparkles" class="icon-14"></i>
        生成项目总览
      </button>
    </div>
  `;
  if (window.lucide) lucide.createIcons({ root: body });

  const genBtn = body.querySelector('[data-action="generate"]');
  if (genBtn) {
    genBtn.addEventListener('click', () => {
      triggerProjectSummaryExtraction();
    });
  }
}

/**
 * 渲染错误状态
 */
function renderProjectSummaryError(message) {
  const body = $('projectSummaryBody');
  if (!body) return;
  body.innerHTML = `
    <div class="ks-empty">
      <i data-lucide="alert-circle" class="icon-32" style="color: var(--color-danger);"></i>
      <p>加载失败</p>
      <p style="font-size: var(--text-xs); color: var(--color-text-secondary); word-break: break-all;">
        ${escapeHtml(String(message || '未知错误'))}
      </p>
      <button class="btn-secondary btn-sm" data-action="retry" style="margin-top: var(--space-3);">
        <i data-lucide="refresh-cw" class="icon-14"></i>
        重试
      </button>
    </div>
  `;
  if (window.lucide) lucide.createIcons({ root: body });

  const retryBtn = body.querySelector('[data-action="retry"]');
  if (retryBtn) {
    retryBtn.addEventListener('click', () => {
      fetchAndRenderProjectSummary();
    });
  }
}

/**
 * 渲染提取中状态（保留在抽屉内，不关闭）
 */
function renderProjectSummaryExtracting() {
  const body = $('projectSummaryBody');
  if (!body) return;
  body.innerHTML = `
    <div class="ks-empty">
      <i data-lucide="loader-2" class="icon-32" style="animation:spin 1s linear infinite;"></i>
      <p>AI 正在生成项目总览...</p>
      <p style="font-size: var(--text-xs); opacity: 0.7;">
        综合所有文档生成项目整体蓝图，请稍候
      </p>
    </div>
  `;
  if (window.lucide) lucide.createIcons({ root: body });
}

/**
 * 触发异步提取（调用 extractSummary，结果通过 project:summary-extracted 事件推送）
 */
async function triggerProjectSummaryExtraction() {
  if (!state.currentProjectId) {
    toast('请先选择项目', 'warning');
    return;
  }
  if (psumExtracting) {
    toast('正在生成中，请稍候', 'info');
    return;
  }
  psumExtracting = true;
  renderProjectSummaryExtracting();
  try {
    const result = await window.api.project.extractSummary(state.currentProjectId);
    if (!result.success) {
      psumExtracting = false;
      renderProjectSummaryError(result.error || '触发提取失败');
    }
    // 成功触发后，等待 project:summary-extracted 事件回调刷新
  } catch (e) {
    psumExtracting = false;
    renderProjectSummaryError(e.message || String(e));
  }
}

/**
 * 格式化时间（与 utils.js formatTime 逻辑一致，但用于 ISO 字符串）
 */
function formatProjectSummaryTime(isoString) {
  if (!isoString) return '';
  try {
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return isoString;
    const now = new Date();
    const diff = now - d;
    if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
    return d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
  } catch {
    return isoString;
  }
}

/**
 * 初始化：订阅 IPC 事件 + Esc 关闭抽屉
 */
function setupProjectSummary() {
  if (window.api?.project?.onSummaryExtracted) {
    psumUnsubExtracted = window.api.project.onSummaryExtracted((data) => {
      const payload = data || {};
      const projectId = payload.projectId;
      // 仅当抽屉打开且项目匹配时刷新
      if (!psumDrawerOpen) return;
      if (projectId && state.currentProjectId && projectId !== state.currentProjectId) {
        return;
      }
      psumExtracting = false;
      if (payload.success && payload.summary) {
        renderProjectSummaryContent(payload.summary);
        toast('项目总览已生成', 'success');
      } else if (!payload.success) {
        renderProjectSummaryError(payload.error || '生成失败');
        toast('项目总览生成失败', 'error');
      } else {
        // success=true 但 summary=null（项目无文档等情况）
        renderProjectSummaryEmpty();
        toast('项目总览暂无可生成内容（请先创建文档）', 'info');
      }
    });
  }

  // Esc 关闭抽屉
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && psumDrawerOpen) {
      closeProjectSummaryDrawer();
    }
  });
}

window.openProjectSummaryDrawer = openProjectSummaryDrawer;
window.closeProjectSummaryDrawer = closeProjectSummaryDrawer;
window.setupProjectSummary = setupProjectSummary;
