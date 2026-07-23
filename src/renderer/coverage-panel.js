/**
 * 设计覆盖度面板模块
 *
 * 功能：
 * - 在文档预览区展示维度完成度条形图
 * - 点击维度跳转到对应章节
 * - 必答问题未答时红色高亮
 * - 充分性标签（充分/待深化/未开始）
 *
 * 使用：在 document.js 的 actionButtons 中加按钮调用 toggleCoveragePanel()
 */
(function () {
  'use strict';

  let coverageVisible = false;
  let lastReport = null;

  /**
   * 切换覆盖度面板显示/隐藏
   */
  window.toggleCoveragePanel = async function () {
    if (coverageVisible) {
      hideCoveragePanel();
      return;
    }
    await showCoveragePanel();
  };

  /**
   * 显示覆盖度面板
   */
  async function showCoveragePanel() {
    if (!window.state || !window.state.currentDocumentId) {
      window.toast('请先选择文档', 'warning');
      return;
    }

    // 插入面板容器
    const previewPanel = document.getElementById('docPreviewCard');
    if (!previewPanel) return;

    // 先显示 loading 状态
    const loadingHtml = `
      <div id="coveragePanel" class="coverage-panel">
        <div class="coverage-panel-header">
          <span class="coverage-panel-title">
            <i aria-hidden="true" data-lucide="layout-dashboard" class="icon-14"></i>
            设计覆盖度
          </span>
          <button class="btn-ghost-sm" onclick="toggleCoveragePanel()" aria-label="关闭">
            <i aria-hidden="true" data-lucide="x" class="icon-14"></i>
          </button>
        </div>
        <div class="coverage-loading">分析中...</div>
      </div>`;

    const contentArea = previewPanel.querySelector('.doc-content-area, .doc-preview-content');
    if (contentArea) {
      contentArea.insertAdjacentHTML('beforebegin', loadingHtml);
    } else {
      previewPanel.insertAdjacentHTML('afterbegin', loadingHtml);
    }

    coverageVisible = true;
    if (window.lucide) window.lucide.createIcons();

    // 调用 IPC
    try {
      const project = window.state.projects.find(p => p.id === window.state.currentProjectId);
      const projectDesc = project ? project.description : '';
      const result = await window.api.document.analyzeCoverage(
        window.state.currentDocumentId,
        undefined,
        projectDesc,
      );

      if (!result.success) {
        const panel = document.getElementById('coveragePanel');
        if (panel) {
          panel.querySelector('.coverage-loading').textContent = '分析失败：' + (result.error || '未知错误');
          panel.querySelector('.coverage-loading').classList.add('coverage-error');
        }
        return;
      }

      lastReport = result.data;
      renderCoverageReport(result.data);
    } catch (err) {
      const panel = document.getElementById('coveragePanel');
      if (panel) {
        panel.querySelector('.coverage-loading').textContent = '分析失败：' + (err.message || err);
        panel.querySelector('.coverage-loading').classList.add('coverage-error');
      }
    }
  }

  /**
   * 渲染覆盖度报告
   */
  function renderCoverageReport(report) {
    const panel = document.getElementById('coveragePanel');
    if (!panel) return;

    const overallColor = report.overall_coverage >= 80 ? 'var(--color-success)' :
      report.overall_coverage >= 50 ? 'var(--color-warning)' : 'var(--color-danger)';

    const mustTotal = report.must_answer_completion.total;
    const mustAnswered = report.must_answer_completion.answered;
    const mustColor = mustAnswered / mustTotal >= 0.8 ? 'var(--color-success)' :
      mustAnswered / mustTotal >= 0.5 ? 'var(--color-warning)' : 'var(--color-danger)';

    let html = `
      <div class="coverage-panel-header">
        <span class="coverage-panel-title">
          <i aria-hidden="true" data-lucide="layout-dashboard" class="icon-14"></i>
          设计覆盖度
          ${report.genre ? `<span class="coverage-genre-tag">${escapeHtml(report.genre)}</span>` : ''}
        </span>
        <button class="btn-ghost-sm" onclick="toggleCoveragePanel()" aria-label="关闭">
          <i aria-hidden="true" data-lucide="x" class="icon-14"></i>
        </button>
      </div>
      <div class="coverage-summary">
        <div class="coverage-metric">
          <span class="coverage-metric-label">总覆盖度</span>
          <span class="coverage-metric-value" style="color:${overallColor}">${report.overall_coverage}%</span>
        </div>
        <div class="coverage-metric">
          <span class="coverage-metric-label">必答完成</span>
          <span class="coverage-metric-value" style="color:${mustColor}">${mustAnswered}/${mustTotal}</span>
        </div>
      </div>
      <div class="coverage-dimensions">`;

    for (const dim of report.dimensions) {
      const barColor = dim.coverage === 100 ? 'var(--color-success)' :
        dim.coverage >= 50 ? 'var(--color-warning)' : 'var(--color-danger)';
      const statusIcon = dim.status === 'complete' ? '✅' :
        dim.status === 'partial' ? '⚠️' : '❌';

      html += `
        <div class="coverage-dim" data-dim-name="${escapeHtmlAttr(dim.name)}">
          <div class="coverage-dim-header">
            <span class="coverage-dim-name">${statusIcon} ${escapeHtml(dim.name)}</span>
            <span class="coverage-dim-pct" style="color:${barColor}">${dim.coverage}%</span>
          </div>
          <div class="coverage-bar">
            <div class="coverage-bar-fill" style="width:${dim.coverage}%;background:${barColor}"></div>
          </div>
          <div class="coverage-questions">`;

      for (const q of dim.questions) {
        const qIcon = q.status === 'answered' ?
          (q.adequacy === 'sufficient' ? '✓' : q.adequacy === 'vague' ? '⚠' : '✗') :
          q.status === 'skipped' ? '⏭' : '○';
        const qClass = q.status === 'answered' ?
          (q.adequacy === 'sufficient' ? 'cov-q-answered' : 'cov-q-vague') :
          q.status === 'skipped' ? 'cov-q-skipped' : 'cov-q-missing';
        const mustTag = q.must_answer ? '<span class="cov-must">必答</span>' : '<span class="cov-optional">可选</span>';

        html += `
          <div class="coverage-question ${qClass}">
            <span class="cov-q-icon">${qIcon}</span>
            <span class="cov-q-text">${escapeHtml(q.question)}</span>
            ${mustTag}
          </div>`;
      }

      html += `</div></div>`;
    }

    if (report.uncategorized_sections && report.uncategorized_sections.length > 0) {
      html += `
        <div class="coverage-uncategorized">
          <span class="cov-uncat-label">未分类章节：</span>
          ${report.uncategorized_sections.map(s => escapeHtml(s)).join('、')}
        </div>`;
    }

    html += `</div>`;

    panel.innerHTML = html;
    if (window.lucide) window.lucide.createIcons();

    // 绑定维度点击跳转（用 data-dim-name 避免内联 onclick 的属性注入风险）
    const dimEls = panel.querySelectorAll('.coverage-dim[data-dim-name]');
    dimEls.forEach((el) => {
      el.addEventListener('click', () => {
        const dimName = el.getAttribute('data-dim-name') || '';
        window.scrollToCoverageSection(dimName);
      });
      el.style.cursor = 'pointer';
    });
  }

  /**
   * 隐藏覆盖度面板
   */
  function hideCoveragePanel() {
    const panel = document.getElementById('coveragePanel');
    if (panel) panel.remove();
    coverageVisible = false;
  }

  /**
   * 点击维度跳转到文档对应章节
   */
  window.scrollToCoverageSection = function (dimName) {
    const contentArea = document.querySelector('.doc-content-area, .doc-preview-content, .markdown-body');
    if (!contentArea) return;

    // 在渲染后的 HTML 中查找包含维度名称的标题
    const headers = contentArea.querySelectorAll('h1, h2, h3');
    for (const h of headers) {
      if (h.textContent.includes(dimName)) {
        h.scrollIntoView({ behavior: 'smooth', block: 'start' });
        h.style.background = 'var(--color-accent-bg)';
        setTimeout(() => { h.style.background = ''; }, 1500);
        return;
      }
    }
    window.toast('未找到对应章节', 'info');
  };

  /**
   * 文档切换时隐藏面板
   */
  window.hideCoveragePanelIfVisible = function () {
    if (coverageVisible) {
      hideCoveragePanel();
    }
  };
})();
