import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const styles = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');
const ui = readFileSync(new URL('../src/renderer/ui.js', import.meta.url), 'utf8');
const chat = readFileSync(new URL('../src/renderer/chat.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');

describe('实时会议右侧区', () => {
  it('窄屏下覆盖工作台，不压缩对话区', () => {
    expect(styles).toMatch(
      /@media \(max-width: 900px\)[\s\S]*?\.workspace-meeting\.show\s*\{[\s\S]*?position:\s*fixed;[\s\S]*?inset:\s*var\(--titlebar-height\) 0 0;[\s\S]*?min-width:\s*0;/,
    );
    expect(styles).toMatch(
      /@media \(max-width: 900px\)[\s\S]*?body:has\(\.workspace-meeting\.show\) \.chat-input-area:has\(\.interject-active\)[\s\S]*?position:\s*fixed;[\s\S]*?bottom:\s*0;/,
    );
    expect(styles).toMatch(
      /body:has\(\.workspace-meeting\.show\):has\(\.chat-input-area \.interject-active\)[\s\S]*?\.workspace-meeting\.show\s*\{[\s\S]*?bottom:\s*154px;/,
    );
    expect(styles).not.toContain('body:has(.workspace-meeting.show) .workspace-meeting.show {');
  });

  it('主持发言使用显式可键盘操作的插话/引导分段控制', () => {
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('data-mode="interject"');
    expect(html).toContain('data-mode="guide"');
    expect(html).toContain('handleMeetingModeKeydown(event)');
    expect(chat).toContain('function setMeetingInputMode(mode)');
    expect(chat).toContain('function handleMeetingModeKeydown(event)');
    expect(chat).not.toContain("text.startsWith('>')");
  });

  it('回应对象可跳回原发言并短暂高亮', () => {
    expect(styles).toMatch(
      /\.team-msg-context\s*\{[\s\S]*?flex-wrap:\s*wrap;[\s\S]*?font-size:\s*var\(--text-xs\);/,
    );
    expect(ui).toContain('function focusTeamMessage(button, event)');
    expect(ui).toContain('data-reply-id=');
    expect(ui).toContain("target.classList.add('team-msg--located')");
    expect(styles).toContain('.team-msg--located');
  });

  it('专家状态和主持动作实时显示并进入二级审计', () => {
    for (const status of ['waiting', 'queued', 'thinking', 'researching', 'speaking', 'complete']) {
      expect(ui).toContain(`${status}:`);
    }
    expect(chat).toContain('updateTeamParticipant');
    expect(chat).toContain("data.event === 'host_action'");
    expect(ui).toContain('buildTeamHostStatusHtml');
    expect(ui).toContain('停止重复传播');
    expect(ui).toContain('过程审计');
    expect(ui).toMatch(/team-transcript-shell[\s\S]*buildTeamAuditHtml\(panel\)/);
  });

  it('依据可展开、项目文档可跳转，并区分未声明依据', () => {
    expect(ui).toContain('function openTeamEvidenceSource(button, event)');
    expect(ui).toContain('selectDocument(doc.id)');
    expect(ui).toContain('team-evidence-source--document');
    expect(ui).toContain('未声明依据');
    expect(ui).toContain('<details class="team-msg-evidence"');
    expect(ui).toContain('doc.project_id === state.currentProjectId');
  });

  it('纪要阶段关闭主持输入资格，但会议面板继续展示', () => {
    expect(chat).toContain('function hasInteractiveTeamPanel()');
    expect(chat).toMatch(
      /data\.event === 'minutes_start'[\s\S]*?panel\.acceptingInput = false;[\s\S]*?restoreRoundtableInput\(\);/,
    );
  });

  it('完成态先显示四段结论，再显示默认收起的讨论记录', () => {
    const panelTemplate = ui.slice(
      ui.indexOf('function buildTeamPanelHtml'),
      ui.indexOf('/** 历史回放'),
    );
    expect(panelTemplate.indexOf('team-result-slot')).toBeLessThan(
      panelTemplate.indexOf('team-transcript-shell'),
    );
    expect(ui).toContain("'待验证'");
    expect(ui).toContain("'行动建议'");
    expect(ui).toContain('transcriptShell.open = false');
    expect(styles).toMatch(
      /@media \(max-width: 900px\)[\s\S]*?\.team-minutes-grid\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0, 1fr\);/,
    );
  });
});
