import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const projectFiles = readFileSync(
  new URL('../src/renderer/project-files.js', import.meta.url),
  'utf8',
);
const projectFileIpc = readFileSync(
  new URL('../src/main/ipc/project-file.ts', import.meta.url),
  'utf8',
);
const preload = readFileSync(new URL('../src/main/preload.ts', import.meta.url), 'utf8');
const rendererState = readFileSync(new URL('../src/renderer/state.js', import.meta.url), 'utf8');
const chat = readFileSync(new URL('../src/renderer/chat.js', import.meta.url), 'utf8');
const main = readFileSync(new URL('../src/renderer/main.js', import.meta.url), 'utf8');
const ui = readFileSync(new URL('../src/renderer/ui.js', import.meta.url), 'utf8');
const selectionEdit = readFileSync(
  new URL('../src/renderer/selection-edit.js', import.meta.url),
  'utf8',
);
const skills = readFileSync(new URL('../src/renderer/skills.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');

describe('项目文件工作区 UI 契约', () => {
  it('在现有工作台内提供项目文件列表、导入和附件入口', () => {
    expect(html).toContain('sidebar-section sidebar-section--files');
    expect(html).toContain('id="projectFileList"');
    expect(html).toContain('onclick="importProjectFiles()"');
    expect(projectFiles).toContain('window.api.project.listFiles(projectId)');
    expect(projectFiles).toContain('window.api.chat.attachFile');
    expect(projectFiles).toContain('if (!result?.success)');
    expect(projectFiles).toContain("importButton.className = 'project-file-empty-action'");
    expect(projectFiles).toContain('void importProjectFiles();');
  });

  it('长文件名不会把右侧预览操作按钮挤出可视区', () => {
    expect(styles).toContain('.project-file-preview .doc-preview-title');
    expect(styles).toContain('flex: 1 1 auto;');
    expect(styles).toContain('.project-file-preview .doc-preview-title > div');
    expect(styles).toContain('.project-file-preview .doc-preview-actions');
    expect(styles).toContain('text-overflow: ellipsis;');
    expect(styles).toContain('white-space: nowrap;');
  });

  it('文件行和附件按钮是并列交互目标，键盘事件不会从子控件误触发打开', () => {
    expect(projectFiles).toContain('if (event.target !== item) return;');
    expect(projectFiles).toContain('row.append(item, attach);');
    expect(projectFiles).toContain("item.setAttribute('role', 'button');");
    expect(projectFiles).not.toContain('item.append(icon, name, extension, attach);');
    expect(styles).toContain('.project-file-row:focus-within .project-file-attach-btn');
  });

  it('多工作表预览透传工作表、切换后重置分页并拒绝迟到响应', () => {
    expect(preload).toContain(
      'previewFile: (projectId: string, path: string, cursor = 0, sheet?: string)',
    );
    expect(preload).toContain('...(sheet ? { sheet } : {})');
    expect(projectFileIpc).toContain('sheet: z.string().min(1).max(31).optional()');
    expect(projectFileIpc).toMatch(/readSpreadsheetFile[\s\S]*\{\s*sheet,\s*rowLimit: 80/);
    expect(rendererState).toContain('projectFilePreviewSheet: null');
    expect(projectFiles).toContain('class="project-file-sheet-switcher"');
    expect(projectFiles).toContain('function renderSpreadsheetSheetSwitcher(container, data)');
    expect(projectFiles).toContain('state.projectFilePreviewBackStack = [];');
    expect(projectFiles).toContain('const requestToken = ++projectFilePreviewRequestToken;');
    expect(projectFiles).toContain('requestToken === projectFilePreviewRequestToken');
    expect(projectFiles).toContain('requestedSheet || undefined');
  });

  it('Word 超宽表格预览明确显示未渲染的单元格数量', () => {
    expect(projectFiles).toContain('block.omittedCells');
    expect(projectFiles).toContain('project-file-word-omitted');
    expect(projectFiles).toContain('个单元格未显示');
    expect(styles).toContain('.project-file-word-omitted');
  });

  it('权限模式只在主进程确认成功后更新，并处理失败与异常', () => {
    expect(chat).toContain('const result = await window.api.chat.setMode(');
    expect(chat).toContain('if (!result?.success)');
    expect(chat).toContain("toast(result?.error || '切换模式失败，当前权限保持不变', 'error')");
    expect(chat).toMatch(
      /async function toggleReadOnlyMode\(\)[\s\S]*await setPermissionMode\(newMode\)/,
    );
    expect(chat).toContain('permissionModeChangePending');
  });

  it('权限模式异步响应和事件只更新发起时对应的项目与对话', () => {
    expect(chat).toContain('function isCurrentPermissionModeContext(context)');
    expect(chat).toContain('const requestContext = capturePermissionModeContext(');
    expect(chat).toContain('const requestToken = ++permissionModeReadRequestToken;');
    expect(chat).toContain('requestToken !== permissionModeReadRequestToken');
    expect(chat).toContain('(payload.conversationId ?? null) !== context.conversationId');
    expect(chat).toContain("Object.prototype.hasOwnProperty.call(payload, 'projectId')");
    expect(chat).toMatch(
      /catch \(error\)[\s\S]*requestToken === permissionModeChangeRequestToken[\s\S]*isCurrentPermissionModeContext\(requestContext\)[\s\S]*切换模式失败/,
    );
    expect(main).toContain('await loadProjects();');
    expect(main).toContain('handlePermissionModeChanged(data);');
    expect(main).not.toContain('state.attachedDocs = data?.attachedDocIds');
  });

  it('历史消息在写入 DOM 前同时校验对话选择序号与身份', () => {
    expect(chat).toContain('loadChatHistory(conversationId, selectionToken)');
    expect(chat).toContain('loadChatHistory(result.data.id, selectionToken)');
    expect(chat).toMatch(
      /const result = await window\.api\.chat\.history\(projectId, cid\);[\s\S]*selectionToken !== conversationSelectionRequestToken[\s\S]*const messages = \$\('chatMessages'\)/,
    );
  });

  it('历史与权限未双重确认前阻止发送并禁用模式入口', () => {
    expect(rendererState).toContain('chatHistoryReady: false');
    expect(rendererState).toContain('permissionMode: null');
    expect(rendererState).toContain('permissionModeReady: false');
    expect(rendererState).toContain('permissionModeLoading: true');
    expect(html).toMatch(/id="modeLockBtn"[\s\S]*onclick="toggleReadOnlyMode\(\)"[\s\S]*disabled/);
    expect(ui).toMatch(
      /function isChatContextReady\(\)[\s\S]*state\.chatHistoryReady[\s\S]*state\.permissionModeReady[\s\S]*!state\.permissionModeLoading/,
    );
    expect(ui).toMatch(
      /modeLockBtn\.disabled =[\s\S]*!state\.chatHistoryReady[\s\S]*!state\.permissionModeReady/,
    );
    expect(chat).toContain('state.permissionMode = null;');
    expect(chat).toContain('toast(\n      state.permissionModeError');
    expect(chat).toContain('await selectConversation(state.currentConversationId);');
    expect(selectionEdit).toContain(
      "const isAskMode = !isChatContextReady() || state.permissionMode !== 'edit';",
    );
  });

  it('Markdown 与项目文件附件只采纳当前上下文的服务端快照', () => {
    expect(chat).toMatch(
      /async function updateDocumentAttachment[\s\S]*const requestContext = captureChatContext\(\)[\s\S]*responseMatchesChatContext\(result\.data, requestContext\)/,
    );
    expect(chat).toContain('state.attachedDocs = [...new Set(result.data.attachedDocIds)];');
    expect(chat).not.toContain('state.attachedDocs.push(docId)');
    expect(projectFiles).toMatch(
      /async function updateProjectFileAttachment[\s\S]*const requestContext = captureChatContext\(\)[\s\S]*responseMatchesChatContext\(result\.data, requestContext\)/,
    );
    expect(projectFiles).toContain(
      'state.attachedProjectFiles = [...new Set(result.data.attachedFilePaths)];',
    );
    expect(projectFiles).toContain('pendingProjectFileAttachmentRequests.has(requestKey)');
  });

  it('项目文件刷新和变更事件拒绝旧项目与旧请求的迟到结果', () => {
    expect(projectFiles).toContain('const requestToken = ++projectFileRefreshRequestToken;');
    expect(projectFiles).toContain('requestToken === projectFileRefreshRequestToken');
    expect(projectFiles).toMatch(
      /catch \(error\) \{[\s\S]*if \(!isCurrentRequest\(\)\) return false;[\s\S]*state\.projectFiles = \[\]/,
    );
    expect(projectFiles).toContain('const eventToken = ++projectFileChangedEventToken;');
    expect(projectFiles).toContain('if (!isCurrentEvent() || !refreshed) return;');
    expect(projectFiles).toMatch(
      /await doSelectProjectFile\(filePath\);[\s\S]*if \(!isCurrentEvent\(\)\) return;/,
    );
  });

  it('项目选择有请求序号，生成期间所有项目入口同步锁定', () => {
    expect(chat).toContain('const requestToken = ++projectSelectionRequestToken;');
    expect(chat).toMatch(
      /async function selectProject\(projectId\)[\s\S]*if \(state\.isLoading\)[\s\S]*return false;/,
    );
    expect(ui).toMatch(
      /const projectSwitchBlocked =\s*state\.isLoading \|\| state\.projectSelectionPending \|\| state\.conversationSelectionPending;/,
    );
    expect(ui).toContain("projectSwitcher.classList.toggle('is-disabled', projectSwitchBlocked)");
    expect(ui).toContain("document.querySelectorAll('[data-project-open]')");
    expect(ui).toContain('onclick="chooseProject(\'${p.id}\')"');
    expect(styles).toContain('.project-switcher.is-disabled');
    expect(chat).toContain('const requestToken = ++projectListRequestToken;');
    expect(chat).toMatch(
      /async function loadAllDocuments[\s\S]*const documents = \[\][\s\S]*if \(!isCurrentRequest\(\)\) return false;[\s\S]*state\.documents = documents/,
    );
  });

  it('流式和文档事件绑定发起上下文，取消也使用发起身份', () => {
    expect(chat).toContain('activeGenerationContext = generationContext;');
    expect(chat).toContain('generationEventMatchesContext(data, generationContext)');
    expect(chat).toContain('generationContext.projectId,');
    expect(chat).toContain('generationContext.conversationId,');
    expect(chat).toMatch(
      /async function cancelGeneration\(\)[\s\S]*const generationContext = activeGenerationContext[\s\S]*chat\.cancel\(generationContext\.projectId, generationContext\.conversationId\)/,
    );
    expect(chat).toMatch(
      /finally \{[\s\S]*activeGenerationContext\?\.requestToken === generationContext\.requestToken[\s\S]*state\.isLoading = false/,
    );
    expect(
      (
        chat.match(/if \(!generationEventMatchesContext\(data, generationContext\)\) return;/g) ||
        []
      ).length,
    ).toBeGreaterThanOrEqual(7);
    expect(readFileSync(new URL('../src/renderer/document.js', import.meta.url), 'utf8')).toMatch(
      /onAiUpdating[\s\S]*captureGenerationEventContext\(data\)[\s\S]*onUpdated[\s\S]*captureGenerationEventContext\(data\)/,
    );
    expect(skills).toMatch(
      /async function refreshSkillBadgeForConversation[\s\S]*projectId === state\.currentProjectId[\s\S]*conversationId === state\.currentConversationId[\s\S]*await window\.api\.skill\.list[\s\S]*if \(!isCurrentRequest\(\)\) return;/,
    );
  });

  it('完整项目导出按文件统计，而不是只按 Markdown 文档统计', () => {
    expect(ui).toContain(
      "toast(`已导出 ${result.data.count} 个文件到：${result.data.dir}`, 'success')",
    );
    expect(ui).not.toContain('篇文档到：${result.data.dir}');
  });
});
