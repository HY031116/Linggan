/**
 * 设计覆盖度面板模块
 *
 * 功能：
 * - 单文档覆盖度分析（文档预览区按钮触发）
 * - 项目级跨文档覆盖度分析（项目侧边栏按钮触发，聚合所有文档）
 * - 维度完成度条形图 + 来源文档标签
 * - 点击维度跳转章节
 * - 必答问题未答红色高亮
 * - 充分性标签（充分/待深化/未开始）
 * - 项目级模式支持"排除文档"（临时，不持久化）
 *
 * 使用：
 * - 文档级：document.js actionButtons 调 toggleCoveragePanel()
 * - 项目级：项目侧边栏调 toggleProjectCoveragePanel()
 */
(function () {
  'use strict';

  let coverageVisible = false;
  let lastReport = null;
  let isProjectMode = false; // 项目级 vs 单文档级
  let excludedDocIds = []; // 项目级模式临时排除的文档 ID

  /**
   * 切换单文档覆盖度面板
   */
  window.toggleCoveragePanel = async function () {
    if (coverageVisible) {
      hideCoveragePanel();
      return;
    }
    isProjectMode = false;
    excludedDocIds = [];
    await showCoveragePanel();
  };

  /**
   * 切换项目级跨文档覆盖度面板
   */
  window.toggleProjectCoveragePanel = async function () {
    if (coverageVisible) {
      hideCoveragePanel();
      return;
    }
    if (!window.state || !window.state.currentProjectId) {
      window.toast('请先选择项目', 'warning');
      return;
    }
    isProjectMode = true;
    excludedDocIds = [];
    await showCoveragePanel();
  };

  /**
   * 显示覆盖度面板
   */
  async function showCoveragePanel() {
    if (!isProjectMode && (!window.state || !window.state.currentDocumentId)) {
      window.toast('请先选择文档', 'warning');
      return;
    }
    if (isProjectMode && !window.state.currentProjectId) {
      window.toast('请先选择项目', 'warning');
      return;
    }

    // 插入面板容器
    const previewPanel = document.getElementById('docPreviewCard');
    if (!previewPanel) return;

    const modeLabel = isProjectMode ? '项目级覆盖度' : '设计覆盖度';
    const closeHandler = isProjectMode ? 'toggleProjectCoveragePanel' : 'toggleCoveragePanel';
    const loadingHtml = `
      <div id="coveragePanel" class="coverage-panel">
        <div class="coverage-panel-header">
          <span class="coverage-panel-title">
            <i aria-hidden="true" data-lucide="layout-dashboard" class="icon-14"></i>
            ${modeLabel}
          </span>
          <button class="btn-ghost-sm" onclick="${closeHandler}()" aria-label="关闭">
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

      let result;
      if (isProjectMode) {
        result = await window.api.document.analyzeProjectCoverage(
          window.state.currentProjectId,
          undefined,
          projectDesc,
          excludedDocIds.length > 0 ? excludedDocIds : undefined,
        );
      } else {
        result = await window.api.document.analyzeCoverage(
          window.state.currentDocumentId,
          undefined,
          projectDesc,
        );
      }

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

    const titleText = isProjectMode
      ? `项目级覆盖度${report.source_docs ? `（${report.source_docs.length} 篇文档）` : ''}`
      : '设计覆盖度';

    const overallColor = report.overall_coverage >= 80 ? 'var(--color-success)' :
      report.overall_coverage >= 50 ? 'var(--color-warning)' : 'var(--color-danger)';

    const mustTotal = report.must_answer_completion.total;
    const mustAnswered = report.must_answer_completion.answered;
    const mustColor = mustTotal > 0 && mustAnswered / mustTotal >= 0.8 ? 'var(--color-success)' :
      mustTotal > 0 && mustAnswered / mustTotal >= 0.5 ? 'var(--color-warning)' : 'var(--color-danger)';

    // 项目级模式：排除文档列表
    let excludeHtml = '';
    if (isProjectMode && report.source_docs && report.source_docs.length > 0) {
      const docCheckboxes = report.source_docs.map(d => {
        const excluded = excludedDocIds.includes(d.id);
        return `<label class="cov-doc-toggle">
          <input type="checkbox" data-doc-id="${escapeHtmlAttr(d.id)}" ${excluded ? '' : 'checked'} />
          <span>${escapeHtml(d.title)}</span>
        </label>`;
      }).join('');
      excludeHtml = `
        <div class="coverage-docs-toggle">
          <div class="cov-docs-toggle-header">
            <span class="cov-docs-toggle-label">纳入分析的文档</span>
            <span class="cov-docs-toggle-hint">取消勾选可临时排除</span>
          </div>
          <div class="cov-docs-toggle-list">${docCheckboxes}</div>
        </div>`;
    }

    let html = `
      <div class="coverage-panel-header">
        <span class="coverage-panel-title">
          <i aria-hidden="true" data-lucide="layout-dashboard" class="icon-14"></i>
          ${escapeHtml(titleText)}
          ${report.genre ? `<span class="coverage-genre-tag">${escapeHtml(report.genre)}</span>` : ''}
        </span>
        <button class="btn-ghost-sm" onclick="${isProjectMode ? 'toggleProjectCoveragePanel' : 'toggleCoveragePanel'}()" aria-label="关闭">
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
      ${excludeHtml}
      <div class="coverage-dimensions">`;

    for (const dim of report.dimensions) {
      const barColor = dim.coverage === 100 ? 'var(--color-success)' :
        dim.coverage >= 50 ? 'var(--color-warning)' : 'var(--color-danger)';
      const statusIcon = dim.status === 'complete' ? '✅' :
        dim.status === 'partial' ? '⚠️' : '❌';

      // 项目级模式：来源文档标签
      let sourceLabelHtml = '';
      if (isProjectMode && dim.sections_by_doc && dim.sections_by_doc.length > 0) {
        const sources = dim.sections_by_doc
          .map(s => `${escapeHtml(s.docTitle)}（${s.sections.length}）`)
          .join('、');
        sourceLabelHtml = `<div class="cov-dim-source">来源：${sources}</div>`;
      }

      html += `
        <div class="coverage-dim" data-dim-name="${escapeHtmlAttr(dim.name)}">
          <div class="coverage-dim-header">
            <span class="coverage-dim-name">${statusIcon} ${escapeHtml(dim.name)}</span>
            <span class="coverage-dim-pct" style="color:${barColor}">${dim.coverage}%</span>
          </div>
          ${sourceLabelHtml}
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

    // 绑定维度点击跳转
    const dimEls = panel.querySelectorAll('.coverage-dim[data-dim-name]');
    dimEls.forEach((el) => {
      el.addEventListener('click', () => {
        const dimName = el.getAttribute('data-dim-name') || '';
        window.scrollToCoverageSection(dimName);
      });
      el.style.cursor = 'pointer';
    });

    // 项目级模式：绑定文档排除 checkbox
    if (isProjectMode) {
      const checkboxes = panel.querySelectorAll('.cov-docs-toggle-list input[type="checkbox"]');
      checkboxes.forEach((cb) => {
        cb.addEventListener('change', async () => {
          const docId = cb.getAttribute('data-doc-id');
          if (!docId) return;
          if (cb.checked) {
            // 从排除列表移除
            excludedDocIds = excludedDocIds.filter(id => id !== docId);
          } else {
            // 加入排除列表
            if (!excludedDocIds.includes(docId)) excludedDocIds.push(docId);
          }
          // 重新分析（排除至少 1 篇文档后才检查空集，空集后端会报错）
          if (excludedDocIds.length > 0) {
            // 检查是否所有文档都被排除
            const totalDocs = report.source_docs?.length || 0;
            if (excludedDocIds.length >= totalDocs) {
              window.toast('不能排除所有文档', 'warning');
              cb.checked = true;
              excludedDocIds = excludedDocIds.filter(id => id !== docId);
              return;
            }
          }
          await refreshProjectCoverage();
        });
        // 阻止点击 checkbox 冒泡触发维度跳转
        cb.addEventListener('click', (e) => e.stopPropagation());
      });
    }
  }

  /**
   * 项目级模式：排除文档变更后重新分析
   */
  async function refreshProjectCoverage() {
    if (!isProjectMode || !window.state.currentProjectId) return;
    const project = window.state.projects.find(p => p.id === window.state.currentProjectId);
    const projectDesc = project ? project.description : '';
    try {
      const result = await window.api.document.analyzeProjectCoverage(
        window.state.currentProjectId,
        undefined,
        projectDesc,
        excludedDocIds.length > 0 ? excludedDocIds : undefined,
      );
      if (result.success) {
        lastReport = result.data;
        renderCoverageReport(result.data);
      } else {
        window.toast('重新分析失败：' + (result.error || ''), 'error');
      }
    } catch (err) {
      window.toast('重新分析失败：' + (err.message || err), 'error');
    }
  }

  /**
   * 隐藏覆盖度面板
   */
  function hideCoveragePanel() {
    const panel = document.getElementById('coveragePanel');
    if (panel) panel.remove();
    coverageVisible = false;
    isProjectMode = false;
    excludedDocIds = [];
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
