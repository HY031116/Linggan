document.addEventListener('DOMContentLoaded', async () => {
  lucide.createIcons();
  setupSettingsEvents();
  await checkLLMConfig();
  try {
    const info = await window.api.app.info();
    if (info?.success && info.data) {
      const verEl = document.getElementById('appVersion');
      if (verEl && info.data.version) verEl.textContent = 'v' + info.data.version;
      // 数据根目录：renderMarkdown 解析生图相对引用（assets/...）时需要
      window.__dataPath = info.data.dataPath || '';
    }
  } catch (_) {}
  setupCommandSuggestions();
  setupDocumentStreaming();
  setupDocumentEvents();
  setupGlobalKeyboard();
  setupGlobalClick();
  setupSelectionEdit();
  setupKeySettings();
  setupMemory();
  setupDesignTask();
  setupProjectSummary();
  setupModelSwitcher();
  setupRoundtablePanel();
  setupProjectFiles();
  if (window.api.chat.onModeChanged) {
    window.api.chat.onModeChanged((data) => {
      handlePermissionModeChanged(data);
    });
  }
  setupModalBackdropClose();
  document.addEventListener('click', (e) => {
    const wrapper = $('chatInputWrapper');
    if (wrapper && !wrapper.contains(e.target)) hideCommandSuggestions();
    const switcher = $('projectSwitcher');
    const dropdown = $('projectDropdown');
    if (switcher && dropdown && !switcher.contains(e.target)) dropdown.classList.remove('show');
    const modelSwitcher = $('modelSwitcher');
    if (modelSwitcher && !modelSwitcher.contains(e.target)) closeModelSwitcher();
  });
  const projectSwitcher = $('projectSwitcher');
  if (projectSwitcher) {
    projectSwitcher.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleProjectDropdown();
      }
    });
  }
  try {
    const result = await window.api.window.isMaximized();
    if (result && result.success && result.data) state.isMaximized = !!result.data.isMaximized;
    updateMaximizeIcon();
  } catch (_) {}
  if (window.api.window.onMaximizedChange) {
    window.api.window.onMaximizedChange((maxed) => {
      state.isMaximized = maxed;
      updateMaximizeIcon();
    });
  }
  await loadProjects();
  syncContextControls();
  syncSidebarLayout(true);
  syncPreviewPanelLayout();
  window.addEventListener('resize', () => {
    syncSidebarLayout(false);
    syncPreviewPanelLayout();
  });
});
