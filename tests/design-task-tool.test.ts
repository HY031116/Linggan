/**
 * 设计任务工具（start/confirm/advance/record_design_question）单元测试
 *
 * 覆盖点：
 * - 注册：四工具注册成功、归入 WRITE_TOOLS（Ask 模式不可用）、executionMode sequential
 * - start：无项目报错；正常创建含骨架预览与确认指引（裁决点 1）
 * - confirm：服务层 confirm 调用 + 阶段简报返回
 * - advance：
 *   - 任务不存在 / 非 running / 产出文档清单为空 → 报错
 *   - 内容阶段验收未过 → 返回缺口清单且不推进（反馈回路）
 *   - 内容阶段验收通过 → 推进 + 下一阶段简报
 *   - S5 数值硬冲突 → 阻塞报告（唯一阻塞点，裁决点 2）
 *   - S5 通过 → 任务 done + openQuestions 交付清单（裁决点 3）
 *   - doc_ids 声明合并入产出清单
 * - record_design_question：登记 + source_stage 取自当前阶段
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  resetTools,
  executeToolCall,
  getTool,
  WRITE_TOOLS,
  READ_ONLY_TOOLS,
  toolsToFunctionSchema,
} from '../src/agents/tools.js';
import type { AgentToolCall, AgentContext } from '../src/agents/tools.js';

// ============ Mock ============
vi.mock('../src/main/db.js', () => ({ withTransaction: (fn: () => unknown) => fn() }));

/** 迷你框架（注册期枚举派生 + 渲染层维度名/问题文本解析） */
const miniFramework = {
  dimensions: [
    {
      id: 'core_gameplay',
      name: '核心玩法',
      required: true,
      doc_sections: ['核心玩法'],
      key_questions: [{ id: 'core_loop', question: '核心循环是什么？', must_answer: true }],
      genre_extensions: {
        roguelike: [{ id: 'permadeath', question: '永久死亡机制？', must_answer: true }],
      },
    },
    {
      id: 'systems',
      name: '系统设计',
      required: true,
      doc_sections: ['系统设计'],
      key_questions: [
        { id: 'core_systems', question: '游戏包含哪些核心系统？', must_answer: true },
      ],
    },
  ],
  genre_keywords: { roguelike: ['roguelike', '肉鸽'] },
};

vi.mock('../src/services/design-coverage.js', () => ({
  loadFramework: () => miniFramework,
  parseMultiDocCoverage: vi.fn(),
}));

const {
  mockCreateDesignTask,
  mockGetDesignTask,
  mockConfirmDesignTask,
  mockAttachTaskConversation,
  mockGetActiveTask,
  mockAdvanceDesignTaskStage,
  mockResumeDesignTask,
  mockUpdateTaskTargetDocs,
  mockAddDesignQuestion,
  mockListTaskQuestions,
  mockValidateStageByCoverage,
} = vi.hoisted(() => ({
  mockCreateDesignTask: vi.fn(),
  mockGetDesignTask: vi.fn(),
  mockConfirmDesignTask: vi.fn(),
  mockAttachTaskConversation: vi.fn(),
  mockGetActiveTask: vi.fn(),
  mockAdvanceDesignTaskStage: vi.fn(),
  mockResumeDesignTask: vi.fn(),
  mockUpdateTaskTargetDocs: vi.fn(),
  mockAddDesignQuestion: vi.fn(),
  mockListTaskQuestions: vi.fn(),
  mockValidateStageByCoverage: vi.fn(),
}));
vi.mock('../src/services/design-task.js', () => ({
  createDesignTask: mockCreateDesignTask,
  getDesignTask: mockGetDesignTask,
  confirmDesignTask: mockConfirmDesignTask,
  attachTaskConversation: mockAttachTaskConversation,
  getActiveTaskForConversation: mockGetActiveTask,
  advanceDesignTaskStage: mockAdvanceDesignTaskStage,
  resumeDesignTask: mockResumeDesignTask,
  updateTaskTargetDocs: mockUpdateTaskTargetDocs,
  addDesignQuestion: mockAddDesignQuestion,
  listTaskQuestions: mockListTaskQuestions,
  validateStageByCoverage: mockValidateStageByCoverage,
}));

const { mockScanExactConflicts } = vi.hoisted(() => ({ mockScanExactConflicts: vi.fn() }));
vi.mock('../src/services/key-settings.js', () => ({
  scanExactConflicts: mockScanExactConflicts,
}));

const { mockGetDocumentById, mockReadDocumentContent } = vi.hoisted(() => ({
  mockGetDocumentById: vi.fn(),
  mockReadDocumentContent: vi.fn(),
}));
vi.mock('../src/main/services/document.js', () => ({
  getDocumentById: mockGetDocumentById,
  readDocumentContent: mockReadDocumentContent,
}));

const { mockPublishAppEvent } = vi.hoisted(() => ({ mockPublishAppEvent: vi.fn() }));
vi.mock('../src/services/app-events.js', () => ({
  publishAppEvent: mockPublishAppEvent,
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/utils/error.js', () => ({
  toErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

import { registerDesignTaskTools } from '../src/agents/builtin-tools/design-task-tools.js';

// ============ Helpers ============

const makeStage = (overrides: Record<string, unknown> = {}) => ({
  stage: 2,
  title: '搭系统',
  dimensionIds: ['systems'],
  questionIds: ['core_systems'],
  status: 'in_progress',
  ...overrides,
});

const makeTask = (overrides: Record<string, unknown> = {}) => ({
  id: 'task_1',
  projectId: 'proj_test',
  goal: '设计战斗系统',
  genre: null,
  status: 'running',
  skeleton: [
    makeStage(),
    makeStage({
      stage: 5,
      title: '交叉验证',
      dimensionIds: [],
      questionIds: [],
      status: 'pending',
    }),
  ],
  currentStageIndex: 0,
  targetDocIds: ['doc_1'],
  lastConversationId: 'conv_1',
  createdAt: '2026-09-08 10:00:00',
  updatedAt: '2026-09-08 10:00:00',
  ...overrides,
});

const makeToolCall = (name: string, args: Record<string, unknown>): AgentToolCall => ({
  id: `call_${name}`,
  name,
  arguments: args,
});

const makeContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  conversationId: 'conv_1',
  permissionMode: 'edit',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  resetTools();
  registerDesignTaskTools();

  mockGetActiveTask.mockReturnValue(null);
  mockGetDesignTask.mockReturnValue(makeTask());

  // 默认文档读取桩
  mockGetDocumentById.mockReturnValue({
    id: 'doc_1',
    project_id: 'proj_test',
    title: '战斗系统设计',
  });
  mockReadDocumentContent.mockReturnValue('# 战斗系统\n内容……');
});

// ============ 测试 ============

describe('设计任务工具：注册与权限', () => {
  it('五工具注册成功', () => {
    for (const name of [
      'start_design_task',
      'confirm_design_task',
      'advance_design_stage',
      'resume_task',
      'record_design_question',
    ]) {
      expect(getTool(name)).toBeDefined();
    }
  });

  it('全部归入 WRITE_TOOLS 且不在 READ_ONLY_TOOLS（Ask 模式不可用）', () => {
    for (const name of [
      'start_design_task',
      'confirm_design_task',
      'advance_design_stage',
      'resume_task',
      'record_design_question',
    ]) {
      expect(WRITE_TOOLS).toContain(name);
      expect(READ_ONLY_TOOLS).not.toContain(name);
    }
  });

  it('executionMode 均为 sequential（有状态写操作）', () => {
    for (const name of [
      'start_design_task',
      'confirm_design_task',
      'advance_design_stage',
      'resume_task',
    ]) {
      expect(getTool(name)?.executionMode).toBe('sequential');
    }
  });

  it('Ask 模式下调用 start_design_task 被权限闸拦截', async () => {
    const result = await executeToolCall(
      makeToolCall('start_design_task', { goal: '设计战斗系统' }),
      makeContext({ permissionMode: 'ask' }),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
  });
});

describe('start_design_task', () => {
  it('无项目时报错', async () => {
    const result = await executeToolCall(
      makeToolCall('start_design_task', { goal: '设计战斗系统' }),
      makeContext({ projectId: null }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('项目');
  });

  it('正常创建：含任务ID、骨架预览与确认指引（裁决点 1）', async () => {
    mockCreateDesignTask.mockReturnValue(makeTask({ status: 'draft', targetDocIds: [] }));

    const result = await executeToolCall(
      makeToolCall('start_design_task', {
        goal: '设计战斗系统',
        primary_dimension_ids: ['systems'],
      }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(mockCreateDesignTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj_test',
        goal: '设计战斗系统',
        primaryDimensionIds: ['systems'],
        conversationId: 'conv_1',
      }),
    );
    expect(result.content).toContain('task_1');
    expect(result.content).toContain('任务骨架');
    expect(result.content).toContain('S2 搭系统');
    expect(result.content).toContain('confirm_design_task');
    expect(result.content).toContain('未经用户确认不要调用');
    expect(mockPublishAppEvent).toHaveBeenCalledWith('design-task:changed', {
      action: 'create',
      taskId: 'task_1',
    });
  });
});

describe('confirm_design_task', () => {
  it('正常启动：返回当前阶段简报与产出文档提示', async () => {
    mockConfirmDesignTask.mockReturnValue(makeTask());

    const result = await executeToolCall(
      makeToolCall('confirm_design_task', { task_id: 'task_1' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(mockConfirmDesignTask).toHaveBeenCalledWith('task_1', undefined);
    expect(mockAttachTaskConversation).toHaveBeenCalledWith('task_1', 'conv_1');
    expect(result.content).toContain('当前阶段：S2 搭系统');
    expect(result.content).toContain('游戏包含哪些核心系统？');
    expect(result.content).toContain('advance_design_stage');
  });

  it('服务层拒绝（非 draft）时错误透传', async () => {
    mockConfirmDesignTask.mockImplementation(() => {
      throw new Error('任务状态为 running，仅 draft 状态可确认骨架');
    });
    const result = await executeToolCall(
      makeToolCall('confirm_design_task', { task_id: 'task_1' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('仅 draft 状态可确认');
  });
});

describe('resume_task（M4 跨会话续作）', () => {
  it('正常续作：锚定当前对话 + 返回当前阶段简报', async () => {
    mockResumeDesignTask.mockReturnValue(makeTask());

    const result = await executeToolCall(
      makeToolCall('resume_task', { task_id: 'task_1' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    // 锚点更新为当前对话（跨会话续作恢复上下文注入）
    expect(mockResumeDesignTask).toHaveBeenCalledWith('task_1', 'conv_1');
    expect(result.content).toContain('任务已续作');
    expect(result.content).toContain('当前阶段：S2 搭系统');
    // 既有产出文档提示
    expect(result.content).toContain('doc_1');
  });

  it('产出文档清单为空时提示在 advance 时声明', async () => {
    mockResumeDesignTask.mockReturnValue(makeTask({ targetDocIds: [] }));

    const result = await executeToolCall(
      makeToolCall('resume_task', { task_id: 'task_1' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('产出文档清单为空');
    expect(result.content).toContain('advance_design_stage');
  });

  it('服务层拒绝（非 paused）时错误透传', async () => {
    mockResumeDesignTask.mockImplementation(() => {
      throw new Error('任务状态为 running，仅 paused 状态可续作');
    });
    const result = await executeToolCall(
      makeToolCall('resume_task', { task_id: 'task_1' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('仅 paused 状态可续作');
  });

  it('Ask 模式下被权限闸拦截', async () => {
    const result = await executeToolCall(
      makeToolCall('resume_task', { task_id: 'task_1' }),
      makeContext({ permissionMode: 'ask' }),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
  });
});

describe('advance_design_stage', () => {
  it('任务不存在报错', async () => {
    mockGetDesignTask.mockReturnValue(null);
    const result = await executeToolCall(
      makeToolCall('advance_design_stage', { task_id: 'task_x' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('不存在');
  });

  it('非 running 状态拒绝推进', async () => {
    mockGetDesignTask.mockReturnValue(makeTask({ status: 'paused' }));
    const result = await executeToolCall(
      makeToolCall('advance_design_stage', { task_id: 'task_1' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('仅 running 状态可推进');
  });

  it('内容阶段产出文档清单为空时报错（指引声明 doc_ids）', async () => {
    mockGetDesignTask.mockReturnValue(makeTask({ targetDocIds: [] }));
    const result = await executeToolCall(
      makeToolCall('advance_design_stage', { task_id: 'task_1' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('产出文档清单为空');
  });

  it('内容阶段验收未过：返回缺口清单且不推进（反馈回路）', async () => {
    mockGetDesignTask.mockReturnValue(makeTask());
    mockValidateStageByCoverage.mockReturnValue({
      pass: false,
      unansweredQuestionIds: ['core_systems'],
    });

    const result = await executeToolCall(
      makeToolCall('advance_design_stage', { task_id: 'task_1' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('尚未达标');
    expect(result.content).toContain('游戏包含哪些核心系统？');
    expect(mockAdvanceDesignTaskStage).not.toHaveBeenCalled();
  });

  it('内容阶段验收通过：推进并返回下一阶段简报', async () => {
    const before = makeTask();
    mockGetDesignTask.mockReturnValue(before);
    mockValidateStageByCoverage.mockReturnValue({ pass: true, unansweredQuestionIds: [] });
    mockAdvanceDesignTaskStage.mockReturnValue(
      makeTask({
        currentStageIndex: 1,
        skeleton: [
          makeStage({ status: 'done' }),
          makeStage({
            stage: 5,
            title: '交叉验证',
            dimensionIds: [],
            questionIds: [],
            status: 'in_progress',
          }),
        ],
      }),
    );

    const result = await executeToolCall(
      makeToolCall('advance_design_stage', { task_id: 'task_1' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(mockAdvanceDesignTaskStage).toHaveBeenCalledWith('task_1');
    expect(result.content).toContain('已完成，进入 S5 交叉验证');
    expect(result.content).toContain('check_consistency');
  });

  it('doc_ids 声明合并入产出清单后参与验收', async () => {
    mockGetDesignTask.mockReturnValue(makeTask({ targetDocIds: [] }));
    mockUpdateTaskTargetDocs.mockReturnValue(makeTask({ targetDocIds: ['doc_new'] }));
    mockGetDocumentById.mockReturnValue({
      id: 'doc_new',
      project_id: 'proj_test',
      title: '新产出',
    });
    mockValidateStageByCoverage.mockReturnValue({ pass: true, unansweredQuestionIds: [] });
    mockAdvanceDesignTaskStage.mockReturnValue(makeTask({ status: 'done', currentStageIndex: 0 }));

    await executeToolCall(
      makeToolCall('advance_design_stage', { task_id: 'task_1', doc_ids: ['doc_new'] }),
      makeContext(),
    );

    expect(mockUpdateTaskTargetDocs).toHaveBeenCalledWith('task_1', ['doc_new']);
  });

  it('S5 数值硬冲突：阻塞报告不推进（裁决点 2，唯一阻塞点）', async () => {
    mockGetDesignTask.mockReturnValue(
      makeTask({
        currentStageIndex: 1,
        skeleton: [
          makeStage({ status: 'done' }),
          makeStage({
            stage: 5,
            title: '交叉验证',
            dimensionIds: [],
            questionIds: [],
            status: 'in_progress',
          }),
        ],
      }),
    );
    mockScanExactConflicts.mockReturnValue([
      {
        concept: '基础血量',
        key: '血量',
        expected_value: '100',
        found_in_new_content: '120',
        context_snippet: '基础血量为120',
        source_doc_id: 'doc_0',
      },
    ]);

    const result = await executeToolCall(
      makeToolCall('advance_design_stage', { task_id: 'task_1' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('交叉验证未通过');
    expect(result.content).toContain('基础血量');
    expect(result.content).toContain('120');
    expect(mockAdvanceDesignTaskStage).not.toHaveBeenCalled();
  });

  it('S5 通过：任务完成 + openQuestions 交付清单（裁决点 3）', async () => {
    mockGetDesignTask.mockReturnValue(
      makeTask({
        currentStageIndex: 1,
        skeleton: [
          makeStage({ status: 'done' }),
          makeStage({
            stage: 5,
            title: '交叉验证',
            dimensionIds: [],
            questionIds: [],
            status: 'in_progress',
          }),
        ],
      }),
    );
    mockScanExactConflicts.mockReturnValue([]);
    mockAdvanceDesignTaskStage.mockReturnValue(
      makeTask({
        status: 'done',
        currentStageIndex: 1,
        skeleton: [
          makeStage({ status: 'done' }),
          makeStage({
            stage: 5,
            title: '交叉验证',
            dimensionIds: [],
            questionIds: [],
            status: 'done',
          }),
        ],
      }),
    );
    mockListTaskQuestions.mockReturnValue([
      {
        id: 'q_1',
        taskId: 'task_1',
        projectId: 'proj_test',
        question: '基础血量取 100 还是 150？',
        context: null,
        options: [],
        status: 'open',
        resolution: null,
        resolutionTarget: null,
        sourceStage: 2,
        createdAt: '2026-09-08 10:00:00',
        resolvedAt: null,
      },
    ]);

    const result = await executeToolCall(
      makeToolCall('advance_design_stage', { task_id: 'task_1' }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('任务已完成');
    expect(result.content).toContain('未决设计问题');
    expect(result.content).toContain('基础血量取 100 还是 150？');
  });
});

describe('record_design_question', () => {
  it('正常登记：source_stage 取自当前阶段', async () => {
    mockGetDesignTask.mockReturnValue(makeTask());
    mockAddDesignQuestion.mockReturnValue({
      id: 'q_1',
      taskId: 'task_1',
      projectId: 'proj_test',
      question: '基础血量取 100 还是 150？',
      context: 'S3 发现未定义',
      options: [],
      status: 'open',
      resolution: null,
      resolutionTarget: null,
      sourceStage: 2,
      createdAt: '2026-09-08 10:00:00',
      resolvedAt: null,
    });

    const result = await executeToolCall(
      makeToolCall('record_design_question', {
        task_id: 'task_1',
        question: '基础血量取 100 还是 150？',
        context: 'S3 发现未定义',
      }),
      makeContext(),
    );

    expect(result.success).toBe(true);
    expect(mockAddDesignQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task_1',
        projectId: 'proj_test',
        question: '基础血量取 100 还是 150？',
        sourceStage: 2,
      }),
    );
    expect(result.content).toContain('未决问题已登记');
    expect(result.content).toContain('[待定]');
  });

  it('任务不存在报错', async () => {
    mockGetDesignTask.mockReturnValue(null);
    const result = await executeToolCall(
      makeToolCall('record_design_question', { task_id: 'task_x', question: 'q' }),
      makeContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('不存在');
  });
});

describe('设计任务项目隔离与请求 Schema', () => {
  it.each(['confirm_design_task', 'advance_design_stage', 'resume_task', 'record_design_question'])(
    '%s 拒绝外项目任务且不写入',
    async (name) => {
      mockGetDesignTask.mockReturnValue(makeTask({ projectId: 'other_project' }));
      const result = await executeToolCall(
        makeToolCall(name, { task_id: 'task_1', question: '问题', doc_ids: ['doc_2'] }),
        makeContext(),
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('其他项目');
      for (const write of [
        mockConfirmDesignTask,
        mockAdvanceDesignTaskStage,
        mockResumeDesignTask,
        mockUpdateTaskTargetDocs,
        mockAddDesignQuestion,
      ])
        expect(write).not.toHaveBeenCalled();
    },
  );
  it('发送给模型的所有数组都声明元素类型，包括骨架内部数组', () => {
    const visit = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      const node = value as Record<string, unknown>;
      if (node.type === 'array') expect(node.items).toBeDefined();
      Object.values(node).forEach(visit);
    };
    toolsToFunctionSchema(WRITE_TOOLS).forEach(visit);
  });
});

it('Agent 确认未绑定草稿时锚定当前对话，已有其他运行任务时拒绝覆盖', async () => {
  mockGetDesignTask.mockReturnValue(makeTask({ lastConversationId: null, status: 'draft' }));
  mockConfirmDesignTask.mockReturnValue(makeTask());
  expect(
    (
      await executeToolCall(
        makeToolCall('confirm_design_task', { task_id: 'task_1' }),
        makeContext(),
      )
    ).success,
  ).toBe(true);
  expect(mockAttachTaskConversation).toHaveBeenCalledWith('task_1', 'conv_1');
  mockConfirmDesignTask.mockClear();
  mockGetActiveTask.mockReturnValue(makeTask({ id: 'other-task' }));
  expect(
    (
      await executeToolCall(
        makeToolCall('confirm_design_task', { task_id: 'task_1' }),
        makeContext(),
      )
    ).success,
  ).toBe(false);
  expect(mockConfirmDesignTask).not.toHaveBeenCalled();
});
