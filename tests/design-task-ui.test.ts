import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { escapeHtml } from '../src/utils/escape.js';

const source = readFileSync(new URL('../src/renderer/design-task.js', import.meta.url), 'utf8');
function panel() {
  const state = {
    currentProjectId: 'proj',
    currentConversationId: 'conv',
    chatHistoryReady: true,
    permissionModeReady: true,
    permissionModeLoading: false,
    permissionModeChangePending: false,
    permissionMode: 'edit',
    isLoading: false,
    hasLLMConfig: true,
    projectSelectionPending: false,
    conversationSelectionPending: false,
  };
  const elements = new Map<
    string,
    {
      innerHTML: string;
      value: string;
      textContent: string;
      hidden: boolean;
      disabled: boolean;
      title: string;
      addEventListener: ReturnType<typeof vi.fn>;
      querySelectorAll: () => never[];
      focus: ReturnType<typeof vi.fn>;
    }
  >();
  const element = (id: string) => {
    if (!elements.has(id))
      elements.set(id, {
        innerHTML: '',
        value: '',
        textContent: '',
        hidden: true,
        disabled: false,
        title: '',
        addEventListener: vi.fn(),
        querySelectorAll: () => [],
        focus: vi.fn(),
      });
    return elements.get(id)!;
  };
  element('dtGoalInput').value = '设计战斗系统';
  element('dtScopeInput').value = 'systems';
  element('chatInput').value = '未发送的文字';
  const api = {
    list: vi.fn().mockResolvedValue({ success: true, data: [] }),
    questions: vi.fn().mockResolvedValue({ success: true, data: [] }),
    create: vi.fn().mockResolvedValue({ success: true }),
    confirm: vi.fn().mockResolvedValue({ success: true }),
  };
  const sendMessage = vi.fn();
  const harness = runInNewContext(
    source +
      '\n({ open: openDesignTaskDrawer, refresh: refreshDesignTaskDrawer, create: createDesignTaskFromPanel, confirm: confirmDesignTaskFromPanel, sync: syncDesignTaskControls, card: renderTaskItem, setup: setupDesignTask })',
    {
      state,
      window: { api: { designTask: api } },
      $: element,
      document: { querySelectorAll: () => [], addEventListener: vi.fn() },
      toast: vi.fn(),
      escapeHtml,
      escapeHtmlAttr: escapeHtml,
      openDrawerPanel: vi.fn(),
      closeDrawerPanel: vi.fn(),
      isChatContextReady: () => state.permissionModeReady && state.hasLLMConfig,
      sendMessage,
    },
  ) as {
    open: () => Promise<void>;
    refresh: () => Promise<void>;
    create: (event: { preventDefault: () => void }) => Promise<void>;
    confirm: (id: string) => Promise<void>;
    sync: () => void;
    card: (task: unknown) => string;
    setup: () => void;
  };
  return { ...harness, state, api, element, sendMessage };
}

describe('设计任务面板', () => {
  it.each(['list', 'questions'] as const)(
    '接口 %s 失败时展示错误与重试，恢复后才显示空列表',
    async (method) => {
      const p = panel();
      p.api[method].mockResolvedValueOnce({ success: false, error: '<读取失败>' });
      await p.open();
      expect(p.element('designTaskDrawerBody').innerHTML).toContain('&lt;读取失败&gt;');
      expect(p.element('designTaskDrawerBody').innerHTML).not.toContain('还没有设计任务');
      expect(p.element('dtOpenQuestionCount').textContent).toBe('—');
      expect(p.element('dtRetryBtn').addEventListener).toHaveBeenCalledWith(
        'click',
        expect.any(Function),
      );
      await p.refresh();
      expect(p.element('designTaskDrawerBody').innerHTML).toContain('还没有设计任务');
    },
  );

  it('Ask 和权限未就绪时禁用入口且拒绝调用写接口', async () => {
    const p = panel();
    p.state.permissionMode = 'ask';
    p.sync();
    expect(p.element('dtNewTaskBtn').disabled).toBe(true);
    expect(p.element('dtModeHint').textContent).toContain('Ask');
    await p.create({ preventDefault: vi.fn() });
    await p.confirm('task');
    expect(p.api.create).not.toHaveBeenCalled();
    expect(p.api.confirm).not.toHaveBeenCalled();
    p.state.permissionMode = 'edit';
    p.state.permissionModeReady = false;
    await p.create({ preventDefault: vi.fn() });
    expect(p.api.create).not.toHaveBeenCalled();
  });

  it('新建入口绑定表单，创建带当前对话和选定范围的草稿', async () => {
    const p = panel();
    p.setup();
    expect(p.element('dtCreateForm').addEventListener).toHaveBeenCalledWith(
      'submit',
      expect.any(Function),
    );
    await p.create({ preventDefault: vi.fn() });
    expect(p.api.create).toHaveBeenCalledWith({
      projectId: 'proj',
      conversationId: 'conv',
      goal: '设计战斗系统',
      primaryDimensionIds: ['systems'],
      relatedDimensionIds: ['economy_numbers'],
    });
    expect(p.element('dtGoalInput').value).toBe('');
  });

  it('确认按钮只提交一次，成功后发送执行请求并保留输入草稿', async () => {
    const p = panel();
    let resolve!: (value: unknown) => void;
    p.api.confirm.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const pending = p.confirm('task-1');
    await p.confirm('task-1');
    expect(p.api.confirm).toHaveBeenCalledTimes(1);
    resolve({ success: true });
    await pending;
    expect(p.api.confirm).toHaveBeenCalledWith({ taskId: 'task-1', conversationId: 'conv' });
    expect(p.sendMessage).toHaveBeenCalledWith(expect.stringContaining('task-1'));
    expect(p.element('chatInput').value).toBe('未发送的文字');
  });

  it('确认失败或者等待中切换对话时不发送执行请求', async () => {
    const p = panel();
    p.api.confirm.mockResolvedValueOnce({ success: false, error: 'Ask' });
    await p.confirm('task');
    expect(p.sendMessage).not.toHaveBeenCalled();
    let resolve!: (value: unknown) => void;
    p.api.confirm.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const pending = p.confirm('task');
    p.state.currentConversationId = 'other';
    resolve({ success: true });
    await pending;
    expect(p.sendMessage).not.toHaveBeenCalled();
  });

  it('旧项目慢请求不能覆盖新项目列表', async () => {
    const p = panel();
    let resolve!: (value: unknown) => void;
    p.api.list.mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const first = p.open();
    p.state.currentProjectId = 'other';
    p.api.list.mockResolvedValueOnce({
      success: true,
      data: [{ id: 'new', goal: '新项目任务', status: 'draft', skeleton: [], targetDocIds: [] }],
    });
    await p.open();
    resolve({
      success: true,
      data: [{ id: 'old', goal: '旧项目任务', status: 'draft', skeleton: [], targetDocIds: [] }],
    });
    await first;
    expect(p.element('designTaskDrawerBody').innerHTML).toContain('新项目任务');
    expect(p.element('designTaskDrawerBody').innerHTML).not.toContain('旧项目任务');
  });

  it('草稿显示真实阶段和确认入口，目标及阶段标题做 HTML 转义', () => {
    const p = panel();
    const html = p.card({
      id: 'task',
      goal: '<img>',
      status: 'draft',
      updatedAt: '2026-09-18',
      skeleton: [{ stage: 2, title: '<搭系统>', questionIds: ['q'] }],
      targetDocIds: [],
    });
    expect(html).toContain('确认骨架并开始');
    expect(html).toContain('&lt;搭系统&gt;');
    expect(html).toContain('&lt;img&gt;');
    expect(html).toContain('2026-09-18');
  });
});
