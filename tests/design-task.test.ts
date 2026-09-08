/**
 * Design Task 服务层单元测试（docs/DESIGN-TASK.md）
 *
 * 覆盖点：
 * - buildTaskSkeleton：全量骨架 / 增量裁剪 / 品类扩展 / 未知维度过滤 / 空骨架抛错
 * - 任务 CRUD：createDesignTask（draft 入库）/ getDesignTask（JSON 容错）/ listDesignTasks
 * - 状态机：confirm（draft→running，首阶段 in_progress）/ advance（阶段推进 + 收尾 done）
 *           / pause / resume / abort / 非法状态迁移拒绝
 * - validateStageByCoverage：must_answer 未答检出 / 全答通过 / 框架漂移不阻塞
 * - openQuestions：add / listTask / listProject 聚合 / resolve / dismiss / supersede / count
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DesignFramework, CoverageReport } from '../src/services/design-coverage.js';

// ============ Mock ============

const { mockQuery, mockQueryOne, mockRun } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockQueryOne: vi.fn(),
  mockRun: vi.fn(),
}));
vi.mock('../src/main/db.js', () => ({
  query: mockQuery,
  queryOne: mockQueryOne,
  run: mockRun,
}));

vi.mock('../src/main/services/id.js', () => ({
  generateId: (prefix: string) => `${prefix}_fixed`,
  default: (prefix: string) => `${prefix}_fixed`,
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

/** 迷你框架：2 基线维度 + 数值维度，roguelike 扩展（createDesignTask 经 mock loadFramework 使用） */
const mockFramework: DesignFramework = {
  dimensions: [
    {
      id: 'core_gameplay',
      name: '核心玩法',
      required: true,
      doc_sections: ['核心玩法'],
      key_questions: [
        { id: 'core_loop', question: '核心循环？', must_answer: true },
        { id: 'unique_hook', question: '独特卖点？', must_answer: true },
        { id: 'session_length', question: '单局时长？', must_answer: false },
      ],
      genre_extensions: {
        roguelike: [{ id: 'permadeath', question: '永久死亡？', must_answer: true }],
      },
    },
    {
      id: 'systems',
      name: '系统设计',
      required: true,
      doc_sections: ['系统设计'],
      key_questions: [{ id: 'core_systems', question: '核心系统？', must_answer: true }],
    },
    {
      id: 'economy_numbers',
      name: '数值系统',
      required: true,
      doc_sections: ['数值'],
      key_questions: [
        { id: 'core_numbers', question: '核心数值？', must_answer: true },
        { id: 'growth_curve', question: '成长曲线？', must_answer: false },
      ],
    },
  ],
  genre_keywords: { roguelike: ['roguelike', '肉鸽'] },
};

vi.mock('../src/services/design-coverage.js', () => ({
  loadFramework: () => mockFramework,
}));

import {
  buildTaskSkeleton,
  createDesignTask,
  getDesignTask,
  listDesignTasks,
  confirmDesignTask,
  advanceDesignTaskStage,
  pauseDesignTask,
  resumeDesignTask,
  abortDesignTask,
  updateTaskSkeleton,
  updateTaskTargetDocs,
  addDesignQuestion,
  listTaskQuestions,
  listProjectQuestions,
  getDesignQuestion,
  resolveDesignQuestion,
  dismissDesignQuestion,
  supersedeQuestions,
  countOpenQuestions,
  validateStageByCoverage,
  type DesignTask,
  type SkeletonStage,
} from '../src/services/design-task.js';

// ============ Helpers ============

/** DB 行形状（snake_case，JSON 字段为字符串） */
interface TaskRow {
  id: string;
  project_id: string;
  goal: string;
  genre: string | null;
  status: string;
  skeleton: string;
  current_stage: number;
  target_doc_ids: string;
  last_conversation_id: string | null;
  created_at: string;
  updated_at: string;
}

const makeStage = (overrides: Partial<SkeletonStage> = {}): SkeletonStage => ({
  stage: 1,
  title: '定核心',
  dimensionIds: ['core_gameplay'],
  questionIds: ['core_loop'],
  status: 'pending',
  ...overrides,
});

const makeTask = (overrides: Partial<DesignTask> = {}): DesignTask => ({
  id: 'task_fixed',
  projectId: 'proj_1',
  goal: '设计战斗系统',
  genre: null,
  status: 'draft',
  skeleton: [
    makeStage(),
    makeStage({ stage: 5, title: '交叉验证', dimensionIds: [], questionIds: [] }),
  ],
  currentStageIndex: 0,
  targetDocIds: [],
  lastConversationId: null,
  createdAt: '2026-09-08 10:00:00',
  updatedAt: '2026-09-08 10:00:00',
  ...overrides,
});

const taskRowFromTask = (task: DesignTask): TaskRow => ({
  id: task.id,
  project_id: task.projectId,
  goal: task.goal,
  genre: task.genre,
  status: task.status,
  skeleton: JSON.stringify(task.skeleton),
  current_stage: task.currentStageIndex,
  target_doc_ids: JSON.stringify(task.targetDocIds),
  last_conversation_id: task.lastConversationId,
  created_at: task.createdAt,
  updated_at: task.updatedAt,
});

const makeQuestionRow = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'q_fixed',
  task_id: 'task_fixed',
  project_id: 'proj_1',
  question: '基础血量取 100 还是 150？',
  context: 'S3 填数值时发现核心玩法未定义基础血量',
  options: JSON.stringify(['100（低 TTK 走位流）', '150（高 TTK 对轰流）']),
  status: 'open',
  resolution: null,
  resolution_target: null,
  source_stage: 3,
  created_at: '2026-09-08 10:00:00',
  resolved_at: null,
  ...overrides,
});

/** 构造覆盖度报告（dimensions 全量呈现，未命中维度 empty） */
const makeReport = (
  dims: Array<{
    id: string;
    questions: Array<{ id: string; must_answer: boolean; status: 'answered' | 'unanswered' }>;
  }>,
): CoverageReport => ({
  dimensions: dims.map((d) => ({
    id: d.id,
    name: d.id,
    status: 'partial',
    coverage: 50,
    questions: d.questions.map((q) => ({
      id: q.id,
      question: q.id,
      must_answer: q.must_answer,
      status: q.status,
      adequacy: q.status === 'answered' ? ('sufficient' as const) : ('missing' as const),
    })),
  })),
  uncategorized_sections: [],
  overall_coverage: 50,
  must_answer_completion: { answered: 1, total: 2 },
});

beforeEach(() => {
  mockQuery.mockReset();
  mockQueryOne.mockReset();
  mockRun.mockReset();
});

// ============ 骨架生成（纯函数） ============

describe('buildTaskSkeleton', () => {
  it('全量任务：S1-S5 全阶段，S4 含三个外围维度，S5 无维度恒保留', () => {
    const skeleton = buildTaskSkeleton(mockFramework);
    const stageNums = skeleton.map((s) => s.stage);
    // 迷你框架无 content_narrative/monetization/technical，S4 被裁掉，S1/S2/S3/S5 保留
    expect(stageNums).toEqual([1, 2, 3, 5]);
    expect(skeleton[skeleton.length - 1]).toMatchObject({
      stage: 5,
      dimensionIds: [],
      questionIds: [],
      status: 'pending',
    });
  });

  it('增量任务：主维度 systems + 牵连 economy_numbers → 仅 S2/S3 + S5', () => {
    const skeleton = buildTaskSkeleton(mockFramework, {
      primaryDimensionIds: ['systems'],
      relatedDimensionIds: ['economy_numbers'],
    });
    expect(skeleton.map((s) => s.stage)).toEqual([2, 3, 5]);
    expect(skeleton[0].dimensionIds).toEqual(['systems']);
    expect(skeleton[0].questionIds).toEqual(['core_systems']);
    expect(skeleton[1].dimensionIds).toEqual(['economy_numbers']);
  });

  it('增量任务保持框架阶段序（牵连维度排前也不乱序）', () => {
    const skeleton = buildTaskSkeleton(mockFramework, {
      primaryDimensionIds: ['economy_numbers'],
      relatedDimensionIds: ['core_gameplay'],
    });
    // core_gameplay 属 S1，economy_numbers 属 S3，顺序仍按框架阶段序
    expect(skeleton.map((s) => s.stage)).toEqual([1, 3, 5]);
  });

  it('genre 激活时骨架包含品类扩展问题 id', () => {
    const skeleton = buildTaskSkeleton(mockFramework, { genre: 'roguelike' });
    const s1 = skeleton.find((s) => s.stage === 1);
    expect(s1?.questionIds).toContain('permadeath');
    // 无 genre 时不包含
    const plain = buildTaskSkeleton(mockFramework);
    expect(plain.find((s) => s.stage === 1)?.questionIds).not.toContain('permadeath');
  });

  it('未知维度 id 被过滤（框架漂移/LLM 幻觉容忍）', () => {
    const skeleton = buildTaskSkeleton(mockFramework, {
      primaryDimensionIds: ['systems'],
      relatedDimensionIds: ['nonexistent_dim'],
    });
    expect(skeleton.map((s) => s.stage)).toEqual([2, 5]);
  });

  it('选中维度全部无效时抛错（骨架必须至少一个内容阶段）', () => {
    expect(() => buildTaskSkeleton(mockFramework, { primaryDimensionIds: ['fake_dim'] })).toThrow();
  });
});

// ============ 任务 CRUD ============

describe('任务 CRUD', () => {
  it('createDesignTask：draft 状态入库，骨架 JSON 序列化', () => {
    mockQueryOne.mockReturnValue(
      taskRowFromTask(
        makeTask({
          skeleton: buildTaskSkeleton(mockFramework, { primaryDimensionIds: ['systems'] }),
        }),
      ),
    );

    const task = createDesignTask({
      projectId: 'proj_1',
      goal: '设计战斗系统',
      primaryDimensionIds: ['systems'],
      conversationId: 'conv_1',
    });

    expect(task.status).toBe('draft');
    expect(task.currentStageIndex).toBe(0);
    const sql = mockRun.mock.calls[0][0] as string;
    expect(sql).toContain('INSERT INTO design_tasks');
    expect(sql).toContain("'draft'");
  });

  it('createDesignTask 支持直接传入骨架（用户编辑后重建）', () => {
    const custom: SkeletonStage[] = [makeStage({ dimensionIds: ['systems'] })];
    mockQueryOne.mockReturnValue(taskRowFromTask(makeTask({ skeleton: custom })));

    const task = createDesignTask({ projectId: 'proj_1', goal: 'g', skeleton: custom });
    expect(task.skeleton).toEqual(custom);
  });

  it('getDesignTask：skeleton/target_doc_ids JSON 容错解析', () => {
    const row = taskRowFromTask(makeTask({ targetDocIds: ['doc_1', 'doc_2'] }));
    mockQueryOne.mockReturnValue(row);
    const task = getDesignTask('task_fixed');
    expect(task?.targetDocIds).toEqual(['doc_1', 'doc_2']);
    expect(task?.skeleton).toHaveLength(2);

    // 脏 JSON 降级为空骨架/空数组
    mockQueryOne.mockReturnValue({ ...row, skeleton: '{bad json', target_doc_ids: '{bad' });
    const broken = getDesignTask('task_fixed');
    expect(broken?.skeleton).toEqual([]);
    expect(broken?.targetDocIds).toEqual([]);
  });

  it('listDesignTasks：状态过滤走 IN 子句，默认全量', () => {
    mockQuery.mockReturnValue([taskRowFromTask(makeTask())]);
    listDesignTasks('proj_1');
    expect(mockQuery.mock.calls[0][0]).not.toContain('status IN');

    mockQuery.mockClear();
    listDesignTasks('proj_1', ['running', 'paused']);
    expect(mockQuery.mock.calls[0][0]).toContain('status IN (?,?)');
  });
});

// ============ 任务状态机 ============

describe('任务状态机', () => {
  it('confirmDesignTask：draft→running，首阶段置 in_progress', () => {
    const before = makeTask({ status: 'draft' });
    const after = makeTask({ status: 'running' });
    after.skeleton[0] = { ...after.skeleton[0], status: 'in_progress' };
    mockQueryOne
      .mockReturnValueOnce(taskRowFromTask(before))
      .mockReturnValueOnce(taskRowFromTask(after));

    const task = confirmDesignTask('task_fixed');
    expect(task.status).toBe('running');
    expect(task.skeleton[0].status).toBe('in_progress');
    const sql = mockRun.mock.calls.find((c) => String(c[0]).includes('running'))?.[0] as string;
    expect(sql).toContain("status = 'running'");
  });

  it('confirmDesignTask：非 draft 状态拒绝确认', () => {
    mockQueryOne.mockReturnValue(taskRowFromTask(makeTask({ status: 'running' })));
    expect(() => confirmDesignTask('task_fixed')).toThrow('仅 draft 状态可确认骨架');
  });

  it('confirmDesignTask：骨架覆盖（用户编辑后确认）', () => {
    const edited = [
      makeStage({ dimensionIds: ['systems'] }),
      makeStage({ stage: 5, title: '交叉验证', dimensionIds: [], questionIds: [] }),
    ];
    mockQueryOne
      .mockReturnValueOnce(taskRowFromTask(makeTask({ status: 'draft' }))) // confirm 初读
      .mockReturnValueOnce(taskRowFromTask(makeTask({ status: 'draft', skeleton: edited }))) // updateTaskSkeleton 内读
      .mockReturnValueOnce(taskRowFromTask(makeTask({ status: 'running', skeleton: edited }))); // confirm 终读

    const task = confirmDesignTask('task_fixed', edited);
    expect(task.status).toBe('running');
  });

  it('advanceDesignTaskStage：中间阶段 done + 下一阶段 in_progress', () => {
    const before = makeTask({
      status: 'running',
      skeleton: [
        makeStage({ status: 'in_progress' }),
        makeStage({ stage: 2, title: '搭系统', dimensionIds: ['systems'] }),
        makeStage({ stage: 5, title: '交叉验证', dimensionIds: [], questionIds: [] }),
      ],
    });
    const after = makeTask({
      status: 'running',
      currentStageIndex: 1,
      skeleton: [
        makeStage({ status: 'done' }),
        makeStage({ stage: 2, title: '搭系统', dimensionIds: ['systems'], status: 'in_progress' }),
        makeStage({ stage: 5, title: '交叉验证', dimensionIds: [], questionIds: [] }),
      ],
    });
    mockQueryOnceTwice(before, after);

    const task = advanceDesignTaskStage('task_fixed');
    expect(task.currentStageIndex).toBe(1);
    expect(task.skeleton[0].status).toBe('done');
    expect(task.skeleton[1].status).toBe('in_progress');
  });

  it('advanceDesignTaskStage：最后阶段推进后任务整体 done', () => {
    const before = makeTask({
      status: 'running',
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
    });
    const after = makeTask({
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
    });
    mockQueryOnceTwice(before, after);

    const task = advanceDesignTaskStage('task_fixed');
    expect(task.status).toBe('done');
    expect(task.skeleton[1].status).toBe('done');
  });

  it('advanceDesignTaskStage：非 running 状态拒绝推进', () => {
    mockQueryOne.mockReturnValue(taskRowFromTask(makeTask({ status: 'paused' })));
    expect(() => advanceDesignTaskStage('task_fixed')).toThrow('仅 running 状态可推进');
  });

  it('pause / resume / abort 状态迁移与非法迁移拒绝', () => {
    // pause: running → paused
    mockQueryOnceTwice(makeTask({ status: 'running' }), makeTask({ status: 'paused' }));
    expect(pauseDesignTask('task_fixed').status).toBe('paused');

    // resume: paused → running
    mockQueryOnceTwice(makeTask({ status: 'paused' }), makeTask({ status: 'running' }));
    expect(resumeDesignTask('task_fixed').status).toBe('running');

    // abort: running → aborted
    mockQueryOnceTwice(makeTask({ status: 'running' }), makeTask({ status: 'aborted' }));
    expect(abortDesignTask('task_fixed').status).toBe('aborted');

    // done 不能 abort
    mockQueryOne.mockReturnValue(taskRowFromTask(makeTask({ status: 'done' })));
    expect(() => abortDesignTask('task_fixed')).toThrow('仅 running/paused 状态可中止');
  });

  it('resumeDesignTask：带 conversationId 时更新跨会话续作锚点（M4）', () => {
    const paused = makeTask({ status: 'paused', lastConversationId: 'conv_old' });
    const resumed = makeTask({ status: 'running', lastConversationId: 'conv_new' });
    mockQueryOnceTwice(paused, resumed);

    const task = resumeDesignTask('task_fixed', 'conv_new');
    expect(task.status).toBe('running');
    expect(task.lastConversationId).toBe('conv_new');

    // SQL 用 COALESCE 保留旧锚点（未传 conversationId 时不覆盖）
    const sql = mockRun.mock.calls.find((c) =>
      String(c[0]).includes("status = 'running'"),
    )?.[0] as string;
    expect(sql).toContain('COALESCE(?, last_conversation_id)');
    expect(sql).toContain("status = 'running'");
  });

  it('updateTaskSkeleton：空骨架拒绝，正常更新序列化', () => {
    mockQueryOne.mockReturnValue(taskRowFromTask(makeTask()));
    expect(() => updateTaskSkeleton('task_fixed', [])).toThrow('骨架不能为空');

    const edited = [makeStage({ dimensionIds: ['systems'] })];
    updateTaskSkeleton('task_fixed', edited);
    const call = mockRun.mock.calls.find((c) =>
      String(c[0]).includes('UPDATE design_tasks SET skeleton'),
    );
    expect(call).toBeTruthy();
  });

  it('updateTaskTargetDocs：docIds 去重后入库', () => {
    mockQueryOne.mockReturnValue(taskRowFromTask(makeTask({ targetDocIds: ['doc_1', 'doc_2'] })));
    const task = updateTaskTargetDocs('task_fixed', ['doc_1', 'doc_2', 'doc_1']);
    expect(task.targetDocIds).toEqual(['doc_1', 'doc_2']);
  });
});

/** 连续两次 getDesignTask 返回不同状态（before → after） */
const mockQueryOnceTwice = (before: DesignTask, after: DesignTask): void => {
  mockQueryOne
    .mockReturnValueOnce(taskRowFromTask(before))
    .mockReturnValueOnce(taskRowFromTask(after));
};

// ============ 阶段完成校验（纯函数） ============

describe('validateStageByCoverage', () => {
  it('must_answer 未答检出', () => {
    const stage = makeStage({ questionIds: ['core_loop', 'unique_hook'] });
    const report = makeReport([
      {
        id: 'core_gameplay',
        questions: [
          { id: 'core_loop', must_answer: true, status: 'answered' },
          { id: 'unique_hook', must_answer: true, status: 'unanswered' },
        ],
      },
    ]);
    const result = validateStageByCoverage(stage, report);
    expect(result.pass).toBe(false);
    expect(result.unansweredQuestionIds).toEqual(['unique_hook']);
  });

  it('全部 must_answer 已答则通过（非必答未答不阻塞）', () => {
    const stage = makeStage({ questionIds: ['core_loop', 'session_length'] });
    const report = makeReport([
      {
        id: 'core_gameplay',
        questions: [
          { id: 'core_loop', must_answer: true, status: 'answered' },
          { id: 'session_length', must_answer: false, status: 'unanswered' },
        ],
      },
    ]);
    expect(validateStageByCoverage(stage, report).pass).toBe(true);
  });

  it('框架漂移：阶段维度不在报告中不阻塞', () => {
    const stage = makeStage({ dimensionIds: ['ghost_dim'], questionIds: ['ghost_q'] });
    const report = makeReport([{ id: 'core_gameplay', questions: [] }]);
    expect(validateStageByCoverage(stage, report).pass).toBe(true);
  });

  it('S5 交叉验证阶段（无维度）恒通过', () => {
    const stage = makeStage({ stage: 5, dimensionIds: [], questionIds: [] });
    expect(validateStageByCoverage(stage, makeReport([])).pass).toBe(true);
  });
});

// ============ 未决问题（openQuestions） ============

describe('openQuestions', () => {
  it('addDesignQuestion：open 状态入库，含背景/选项/来源阶段', () => {
    mockQueryOne.mockReturnValue(makeQuestionRow());
    const q = addDesignQuestion({
      taskId: 'task_fixed',
      projectId: 'proj_1',
      question: '基础血量取 100 还是 150？',
      context: 'S3 填数值时发现核心玩法未定义基础血量',
      options: ['100（低 TTK 走位流）', '150（高 TTK 对轰流）'],
      sourceStage: 3,
    });
    expect(q.status).toBe('open');
    expect(q.options).toHaveLength(2);
    expect(mockRun.mock.calls[0][0]).toContain('INSERT INTO design_questions');
  });

  it('listTaskQuestions / listProjectQuestions：状态过滤 + 排序', () => {
    mockQuery.mockReturnValue([makeQuestionRow()]);
    listTaskQuestions('task_fixed', ['open']);
    expect(mockQuery.mock.calls[0][0]).toContain('task_id = ?');
    expect(mockQuery.mock.calls[0][0]).toContain('status IN (?)');

    mockQuery.mockClear();
    listProjectQuestions('proj_1');
    expect(mockQuery.mock.calls[0][0]).toContain('project_id = ?');
    expect(mockQuery.mock.calls[0][0]).not.toContain('status IN');
  });

  it('resolveDesignQuestion：写入决议 + 沉淀去向 + resolved_at', () => {
    mockQueryOne.mockReturnValueOnce(makeQuestionRow()).mockReturnValueOnce(
      makeQuestionRow({
        status: 'resolved',
        resolution: '取 150，高 TTK 对轰流',
        resolution_target: 'key_setting',
        resolved_at: '2026-09-08 12:00:00',
      }),
    );
    const q = resolveDesignQuestion('q_fixed', '取 150，高 TTK 对轰流', 'key_setting');
    expect(q.status).toBe('resolved');
    expect(q.resolutionTarget).toBe('key_setting');
  });

  it('getDesignQuestion：按 ID 读取单条（IPC 裁决前置校验用，M4）', () => {
    mockQueryOne.mockReturnValueOnce(makeQuestionRow());
    const q = getDesignQuestion('q_fixed');
    expect(q?.taskId).toBe('task_fixed');
    expect(q?.projectId).toBe('proj_1');
    expect(q?.status).toBe('open');

    // 不存在返回 null
    mockQueryOne.mockReturnValueOnce(null);
    expect(getDesignQuestion('q_missing')).toBeNull();
  });

  it('resolveDesignQuestion：非 open 状态拒绝', () => {
    mockQueryOne.mockReturnValue(makeQuestionRow({ status: 'dismissed' }));
    expect(() => resolveDesignQuestion('q_fixed', 'r', 'none')).toThrow('仅 open 状态可裁决');
  });

  it('dismissDesignQuestion：open → dismissed', () => {
    mockQueryOne
      .mockReturnValueOnce(makeQuestionRow())
      .mockReturnValueOnce(makeQuestionRow({ status: 'dismissed' }));
    expect(dismissDesignQuestion('q_fixed').status).toBe('dismissed');
  });

  it('supersedeQuestions：批量覆盖仅作用于 open 状态', () => {
    supersedeQuestions(['q_1', 'q_2']);
    const call = mockRun.mock.calls[0];
    expect(call[0]).toContain("status = 'superseded'");
    expect(call[0]).toContain("AND status = 'open'");

    // 空数组不产生 SQL
    mockRun.mockClear();
    supersedeQuestions([]);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('countOpenQuestions：统计 open 数量', () => {
    mockQueryOne.mockReturnValue({ cnt: 3 });
    expect(countOpenQuestions('task_fixed')).toBe(3);
  });
});
