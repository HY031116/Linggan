/**
 * 设计任务工具：start_design_task / confirm_design_task / advance_design_stage /
 * record_design_question（docs/DESIGN-TASK.md M3d）
 *
 * 执行模型 = C 分层编排（决策 1）：
 * - 框架强制阶段顺序：advance_design_stage 校验必答问题覆盖度，未达标返回缺口清单不推进
 *   （圆桌模式的镜像：确定性闸门在 handler 内，LLM 只做"内容填充"最小决策单元）
 * - 阶段内 Agent 自主：用既有读/写工具拉取上下文、产出文档，写后验证 warnings（M1）驱动修复
 * - 任务骨架经 buildTaskContext 注入稳定 system（chat-context），Agent 跨轮保有任务自觉
 *
 * 生命周期（§4）：
 *   start（draft + 骨架）→ [用户过目/编辑，裁决点 1] → confirm（running）→
 *   阶段循环（Agent 工作 → advance 校验推进）→ S5 交叉验证 → done + openQuestions 交付
 *
 * 权限：全部 WRITE_TOOLS（创建/推进任务是写操作；Ask 模式无任务能力，与文档写一致）。
 */
import { z } from 'zod';
import { withTransaction } from '../../main/db.js';
import { registerTool, type AgentContext } from '../tools.js';
import {
  createDesignTask,
  getDesignTask,
  confirmDesignTask,
  attachTaskConversation,
  getActiveTaskForConversation,
  advanceDesignTaskStage,
  resumeDesignTask,
  updateTaskTargetDocs,
  addDesignQuestion,
  listTaskQuestions,
  validateStageByCoverage,
  type DesignTask,
  type SkeletonStage,
} from '../../services/design-task.js';
import { loadFramework, parseMultiDocCoverage } from '../../services/design-coverage.js';
import { scanExactConflicts } from '../../services/key-settings.js';
import { getDocumentById, readDocumentContent } from '../../main/services/document.js';
import { handleToolError } from './shared.js';
import { logger } from '../../utils/logger.js';

/**
 * 推送事件到渲染进程；窗口未就绪时安全跳过。
 * 与 team/session.ts 的 emitToRenderer 同一模式（缓存 import promise 防模块加载竞态），
 * 任务面板（design-task:changed）与未决问题面板（design-question:changed）据此实时刷新。
 */
let mainModulePromise: Promise<typeof import('../../main/main.js')> | null = null;
const emitToRenderer = (channel: string, payload: unknown): void => {
  if (!mainModulePromise) {
    mainModulePromise = import('../../main/main.js');
    mainModulePromise.catch(() => {
      mainModulePromise = null;
    });
  }
  void mainModulePromise
    .then(({ getMainWebContents }) => {
      const wc = getMainWebContents();
      if (!wc || wc.isDestroyed()) return;
      wc.send(channel, payload);
    })
    .catch((e) => logger.warn({ error: e, channel }, '推送设计任务事件到渲染进程失败'));
};

/** 广播任务变化（UI 面板刷新信号） */
const emitTaskChanged = (action: string, taskId: string): void => {
  emitToRenderer('design-task:changed', { action, taskId });
};

// ===================== 渲染辅助 =====================

/**
 * 渲染骨架预览（start_design_task 结果，供用户过目/编辑，裁决点 1）。
 */
const renderSkeletonPreview = (task: DesignTask): string => {
  const framework = loadFramework();
  const dimName = new Map(framework.dimensions.map((d) => [d.id, d.name]));
  const lines: string[] = [];
  for (const stage of task.skeleton) {
    const dims =
      stage.dimensionIds.length > 0
        ? stage.dimensionIds.map((id) => dimName.get(id) || id).join('、')
        : '纯验证（不产内容）';
    lines.push(`- S${stage.stage} ${stage.title}：${dims}（${stage.questionIds.length} 个问题）`);
  }
  return lines.join('\n');
};

/**
 * 渲染阶段执行简报（confirm / advance 结果，驱动 Agent 开始当前阶段工作）。
 */
const renderStageBrief = (task: DesignTask): string => {
  const framework = loadFramework();
  const dimName = new Map(framework.dimensions.map((d) => [d.id, d.name]));
  const questionText = new Map<string, { question: string; must_answer: boolean }>();
  for (const dim of framework.dimensions) {
    for (const q of dim.key_questions) {
      questionText.set(q.id, { question: q.question, must_answer: q.must_answer });
    }
    if (task.genre) {
      for (const q of dim.genre_extensions?.[task.genre] || []) {
        questionText.set(q.id, { question: q.question, must_answer: q.must_answer });
      }
    }
  }

  const current = task.skeleton[task.currentStageIndex];
  if (!current) return '';
  const lines: string[] = [];
  lines.push(`当前阶段：S${current.stage} ${current.title}`);
  if (current.dimensionIds.length > 0) {
    lines.push(`维度：${current.dimensionIds.map((id) => dimName.get(id) || id).join('、')}`);
    lines.push('必答问题（advance_design_stage 的验收标准）：');
    for (const qid of current.questionIds) {
      const q = questionText.get(qid);
      if (!q) continue;
      lines.push(`- ${q.must_answer ? '[必答]' : '[可选]'} ${q.question}`);
    }
    lines.push('');
    lines.push(
      '执行方式：按需 get_document 拉取上下文（文档目录见系统提示）→ 产出写入文档 → ' +
        '修复写工具结果中的验证警告 → 软分叉用 [待定] 标注继续并 record_design_question 记录 → ' +
        '完成后 advance_design_stage 推进。',
    );
  } else {
    lines.push('交叉验证阶段（不产内容）：');
    lines.push(
      '1. 对产出文档逐篇 check_consistency（数值硬冲突）与 check_terminology（术语一致性）；\n' +
        '2. analyze_coverage 核对覆盖度；\n' +
        '3. 汇总本任务 openQuestions（record_design_question 记录的未决问题）；\n' +
        '4. 全部通过后 advance_design_stage 完成任务并生成交付总结。',
    );
  }
  return lines.join('\n');
};

/**
 * 校验任务可推进的前置条件（存在 + running + 当前阶段未完成）。
 * 返回 null 表示可推进，否则返回错误文本。
 */
const checkAdvancePrecondition = (task: DesignTask): string | null => {
  if (task.status !== 'running') {
    return `任务状态为 ${task.status}，仅 running 状态可推进阶段。`;
  }
  const current = task.skeleton[task.currentStageIndex];
  if (!current) return '阶段游标越界，任务可能已完成。';
  if (current.status === 'done') return '当前阶段已完成，任务可能已到终态。';
  return null;
};

/**
 * 注册设计任务工具（start / confirm / advance / record_question）
 */
export const registerDesignTaskTools = (): void => {
  // 框架派生枚举（注册期读取，schema 与 design-framework.yaml 单一来源）。
  // 注册期防御性降级：框架加载失败/不完整（如测试环境部分 mock）时枚举为空，
  // 仅影响 description 文案完整性，工具仍可注册；handler 期始终真实加载。
  let dimensionIds: string[] = [];
  let genreIds: string[] = [];
  try {
    const framework = loadFramework();
    dimensionIds = (framework?.dimensions ?? []).map((d) => d.id);
    genreIds = Object.keys(framework?.genre_keywords ?? {});
  } catch (error) {
    logger.warn({ error }, '设计任务工具注册期框架加载失败，枚举降级为空');
  }

  // ===================== start_design_task =====================

  registerTool({
    definition: {
      name: 'start_design_task',
      description:
        '启动一个结构化设计任务（深任务的承接容器）：按设计维度骨架分阶段（S1定核心→S2搭系统→S3填数值→S4外围收束→S5交叉验证）推进，' +
        '每阶段有必答问题作为验收标准，写后自动验证数值冲突与覆盖缺口。' +
        '适用场景：用户要求"设计XX系统"、"写XX的GDD"、"帮我完整设计这个游戏"等需要多阶段产出的深度设计任务。' +
        '不适用：单点问答、小修小补（直接回答或 edit_document 即可）。' +
        '调用后任务为草稿态，必须把骨架呈现给用户确认（裁决点），确认后再调 confirm_design_task 启动执行。' +
        '仅Edit模式可用。',
      parameters: [
        {
          name: 'goal',
          type: 'string',
          description:
            '任务目标原文（用户想要什么，一句话），例如"为这个 roguelike 设计完整的战斗系统"',
          required: true,
        },
        {
          name: 'genre',
          type: 'string',
          description: '游戏品类，激活对应的品类扩展问题（不确定时留空）',
          enum: genreIds,
        },
        {
          name: 'primary_dimension_ids',
          type: 'array',
          items: { name: 'item', type: 'string', description: '条目' },
          description:
            '增量任务的主维度 id 列表（任务直接要设计的维度）。留空 = 整本 GDD 全维度任务。' +
            `可选值：${dimensionIds.join(' / ')}`,
        },
        {
          name: 'related_dimension_ids',
          type: 'array',
          items: { name: 'item', type: 'string', description: '条目' },
          description:
            '牵连维度 id 列表（主维度改动会波及的维度，你根据任务目标判断，如战斗系统通常牵连数值系统）。整本任务留空。',
        },
      ],
    },
    paramSchema: z.object({
      goal: z.string().min(1).max(2000),
      genre: z.string().optional(),
      primary_dimension_ids: z.array(z.string()).optional(),
      related_dimension_ids: z.array(z.string()).optional(),
    }),
    executionMode: 'sequential',
    handler: async (args, context: AgentContext) => {
      if (!context.projectId) {
        return { success: false, content: '', error: '没有选择项目，请先选择一个项目' };
      }
      try {
        const task = createDesignTask({
          projectId: context.projectId,
          goal: args.goal as string,
          genre: (args.genre as string | undefined) ?? null,
          primaryDimensionIds: (args.primary_dimension_ids as string[] | undefined) ?? null,
          relatedDimensionIds: (args.related_dimension_ids as string[] | undefined) ?? [],
          conversationId: context.conversationId ?? null,
        });
        emitTaskChanged('create', task.id);

        const content = [
          `设计任务已创建（草稿态，任务ID：${task.id}）`,
          '',
          `目标：${task.goal}`,
          task.genre ? `品类：${task.genre}` : null,
          '',
          '## 任务骨架（分阶段推进）',
          renderSkeletonPreview(task),
          '',
          '## 下一步（骨架确认，重要）',
          '请把上面的骨架呈现给用户过目（阶段、维度、问题数），说明用户可以：',
          '- 确认按此执行 → 调用 confirm_design_task（task_id=' + task.id + '）启动',
          '- 增删维度/调整范围 → 把调整意图体现到 confirm_design_task 的 skeleton 参数',
          '- 放弃 → 不调用 confirm，任务保持草稿态',
          '',
          '未经用户确认不要调用 confirm_design_task。',
        ]
          .filter((l): l is string => l !== null)
          .join('\n');
        return { success: true, content };
      } catch (error) {
        return handleToolError(error, 'start_design_task');
      }
    },
  });

  // ===================== confirm_design_task =====================

  registerTool({
    definition: {
      name: 'confirm_design_task',
      description:
        '确认设计任务骨架并启动执行（用户过目/编辑骨架后调用，裁决点 1）。' +
        '启动后进入第一阶段，任务骨架与当前阶段任务会持续注入上下文，按阶段工作并用 advance_design_stage 推进。' +
        '仅Edit模式可用。',
      parameters: [
        {
          name: 'task_id',
          type: 'string',
          description: '任务ID（start_design_task 返回）',
          required: true,
        },
        {
          name: 'skeleton',
          type: 'array',
          items: {
            name: 'stage',
            type: 'object',
            description: '骨架阶段',
            properties: {
              stage: { name: 'stage', type: 'number', description: '阶段编号', required: true },
              title: { name: 'title', type: 'string', description: '阶段名称', required: true },
              dimensionIds: {
                name: 'dimensionIds',
                type: 'array',
                description: '维度 ID',
                required: true,
                items: { name: 'id', type: 'string', description: '维度 ID' },
              },
              questionIds: {
                name: 'questionIds',
                type: 'array',
                description: '问题 ID',
                required: true,
                items: { name: 'id', type: 'string', description: '问题 ID' },
              },
              status: {
                name: 'status',
                type: 'string',
                description: '阶段状态',
                required: true,
                enum: ['pending', 'in_progress', 'done'],
              },
            },
          },
          description:
            '用户编辑后的骨架（可选）。仅当用户明确要求增删维度时传入调整后的完整骨架数组（从 start 结果的骨架基础上修改），否则留空。',
        },
      ],
    },
    paramSchema: z.object({
      task_id: z.string().min(1),
      skeleton: z
        .array(
          z.object({
            stage: z.number().int().min(1).max(5),
            title: z.string().min(1),
            dimensionIds: z.array(z.string()),
            questionIds: z.array(z.string()),
            status: z.enum(['pending', 'in_progress', 'done']),
          }),
        )
        .optional(),
    }),
    executionMode: 'sequential',
    handler: async (args, context: AgentContext) => {
      try {
        const ownedTask = getDesignTask(args.task_id as string);
        if (!ownedTask) return { success: false, content: '', error: '设计任务不存在' };
        if (!context.projectId || ownedTask.projectId !== context.projectId) {
          return { success: false, content: '', error: '不能操作其他项目的设计任务' };
        }
        const conversationId = context.conversationId;
        if (!conversationId) return { success: false, content: '', error: '请先选择一个对话' };
        const active = getActiveTaskForConversation(conversationId);
        if (active && active.id !== ownedTask.id) {
          return {
            success: false,
            content: '',
            error: '当前对话已有进行中的设计任务，请先暂停它或新建对话',
          };
        }
        const task = withTransaction(() => {
          const confirmed = confirmDesignTask(
            args.task_id as string,
            args.skeleton as SkeletonStage[] | undefined,
          );
          attachTaskConversation(confirmed.id, conversationId);
          return { ...confirmed, lastConversationId: conversationId };
        });
        emitTaskChanged('confirm', task.id);

        const content = [
          `任务已启动：${task.goal}`,
          '',
          renderStageBrief(task),
          '',
          task.targetDocIds.length > 0
            ? `产出文档（既有）：${task.targetDocIds.join('、')}`
            : '提示：产出文档清单为空。设计过程中新建的文档请在 advance_design_stage 的 doc_ids 参数中声明，作为阶段验收的核对对象。',
        ].join('\n');
        return { success: true, content };
      } catch (error) {
        return handleToolError(error, 'confirm_design_task');
      }
    },
  });

  // ===================== advance_design_stage =====================

  registerTool({
    definition: {
      name: 'advance_design_stage',
      description:
        '声明当前阶段完成并推进到下一阶段（框架强制验收，未被通过会返回缺口清单）。' +
        '验收规则：内容阶段（S1-S4）按产出文档的覆盖度报告核对必答问题；交叉验证阶段（S5）按产出文档的数值硬冲突归零核对。' +
        '全部阶段完成后任务结束并返回未决问题清单用于交付。仅Edit模式可用。',
      parameters: [
        {
          name: 'task_id',
          type: 'string',
          description: '任务ID',
          required: true,
        },
        {
          name: 'doc_ids',
          type: 'array',
          items: { name: 'item', type: 'string', description: '条目' },
          description:
            '产出/更新的文档ID数组（可选）。任务产出清单以此为准（合并去重），阶段验收与交叉验证都核对这些文档。',
        },
      ],
    },
    paramSchema: z.object({
      task_id: z.string().min(1),
      doc_ids: z.array(z.string()).optional(),
    }),
    executionMode: 'sequential',
    handler: async (args, context: AgentContext) => {
      try {
        const ownedTask = getDesignTask(args.task_id as string);
        if (!ownedTask) return { success: false, content: '', error: '设计任务不存在' };
        if (!context.projectId || ownedTask.projectId !== context.projectId) {
          return { success: false, content: '', error: '不能操作其他项目的设计任务' };
        }
        let task = ownedTask;
        if (!task) {
          return { success: false, content: '', error: '设计任务不存在' };
        }
        const preconditionError = checkAdvancePrecondition(task);
        if (preconditionError) {
          return { success: false, content: '', error: preconditionError };
        }

        // 声明的产出文档合并入任务清单（验收核对对象）
        const declaredDocIds = (args.doc_ids as string[] | undefined) ?? [];
        if (declaredDocIds.length > 0) {
          task = updateTaskTargetDocs(task.id, [...task.targetDocIds, ...declaredDocIds]);
        }

        const current = task.skeleton[task.currentStageIndex];
        const projectId = task.projectId;

        // handler 期真实加载框架（注册期可能降级，此处保证验收用完整框架）
        const framework = loadFramework();

        // ---- 内容阶段（S1-S4）：覆盖度验收（必答问题全答才可推进） ----
        if (current.dimensionIds.length > 0) {
          if (task.targetDocIds.length === 0) {
            return {
              success: false,
              content: '',
              error:
                '产出文档清单为空：请先创建/编写产出文档，或通过 doc_ids 参数声明既有产出文档，再推进阶段。',
            };
          }
          // 读取产出文档内容（缺失文档跳过并提示，不阻塞）
          const docs: { id: string; title: string; content: string }[] = [];
          const missingDocs: string[] = [];
          for (const docId of task.targetDocIds) {
            const doc = getDocumentById(docId);
            if (!doc || doc.project_id !== projectId) {
              missingDocs.push(docId);
              continue;
            }
            const content = readDocumentContent(docId) || '';
            if (content.trim()) docs.push({ id: docId, title: doc.title, content });
          }
          if (docs.length === 0) {
            return {
              success: false,
              content: '',
              error: `产出文档全部不可读（${missingDocs.join('、')}），请检查文档是否存在或有内容。`,
            };
          }

          const report = parseMultiDocCoverage(docs, framework, {
            genre: task.genre ?? undefined,
          });
          const validation = validateStageByCoverage(current, report);
          if (!validation.pass) {
            // 验收未过：返回缺口清单驱动 Agent 继续完善（反馈回路，不推进）
            const questionText = new Map<string, string>();
            for (const dim of framework.dimensions) {
              for (const q of dim.key_questions) questionText.set(q.id, q.question);
              if (task.genre) {
                for (const q of dim.genre_extensions?.[task.genre] || []) {
                  questionText.set(q.id, q.question);
                }
              }
            }
            const gaps = validation.unansweredQuestionIds
              .map((qid) => `- ${questionText.get(qid) || qid}`)
              .join('\n');
            return {
              success: true,
              content:
                `阶段 S${current.stage} ${current.title} 尚未达标，以下必答问题未在产出文档中找到回答：\n` +
                `${gaps}\n\n请继续完善产出文档（${task.targetDocIds.join('、')}）后再次推进。` +
                `${missingDocs.length > 0 ? `\n注意：文档 ${missingDocs.join('、')} 不存在或为空，未参与核对。` : ''}`,
            };
          }
        } else {
          // ---- S5 交叉验证：数值硬冲突归零验收（软分叉已由 openQuestions 非阻塞承接） ----
          const conflicts: string[] = [];
          for (const docId of task.targetDocIds) {
            const doc = getDocumentById(docId);
            if (!doc || doc.project_id !== projectId) continue;
            const content = readDocumentContent(docId) || '';
            if (!content.trim()) continue;
            for (const c of scanExactConflicts(projectId, content, [docId])) {
              conflicts.push(
                `「${c.concept}」应为 ${c.expected_value}，「${doc.title}」中出现 ${c.found_in_new_content}`,
              );
            }
          }
          if (conflicts.length > 0) {
            return {
              success: true,
              content:
                `交叉验证未通过：产出文档与已确认的关键设定（KeySettings）存在硬冲突，这是错误不是待决策，必须修复：\n` +
                conflicts.map((c) => `- ${c}`).join('\n') +
                '\n\n请修正文档数值后再次推进。',
            };
          }
        }

        // ---- 验收通过：推进阶段 ----
        const advanced = advanceDesignTaskStage(task.id);
        emitTaskChanged('advance', advanced.id);

        if (advanced.status === 'done') {
          // 任务完成：交付总结（文档 + 未决问题清单，裁决点 3 的呈现材料）
          const openQuestions = listTaskQuestions(advanced.id, ['open']);
          const questionLines = openQuestions.map((q) => `- ${q.question}`).join('\n');
          return {
            success: true,
            content:
              `任务已完成：${advanced.goal}\n` +
              `产出文档：${advanced.targetDocIds.join('、') || '（无）'}\n\n` +
              `## 未决设计问题（${openQuestions.length} 条，请呈现给用户逐项裁决）\n` +
              (questionLines || '（无未决问题）') +
              '\n\n请生成交付总结：各阶段产出概览 + 覆盖度结论 + 未决问题清单（用户可在设计任务面板中逐项裁决，数值类决议可沉淀为关键设定，方向类决议可沉淀为长期记忆）。',
          };
        }

        const next = advanced.skeleton[advanced.currentStageIndex];
        return {
          success: true,
          content: `阶段 S${current.stage} ${current.title} 已完成，进入 S${next.stage} ${next.title}。\n\n${renderStageBrief(advanced)}`,
        };
      } catch (error) {
        return handleToolError(error, 'advance_design_stage');
      }
    },
  });

  // ===================== resume_task =====================

  registerTool({
    definition: {
      name: 'resume_task',
      description:
        '续作一个暂停中的设计任务（跨会话续作主路径）：任务进度持久化在表中，' +
        '续作会把任务锚定到当前对话并恢复骨架注入，从当前阶段继续推进。' +
        '适用场景：用户在新对话中说"继续上次的设计任务"或给出任务ID时。' +
        '仅Edit模式可用。',
      parameters: [
        {
          name: 'task_id',
          type: 'string',
          description: '任务ID（系统提示的暂停任务清单或用户提供的 ID）',
          required: true,
        },
      ],
    },
    paramSchema: z.object({
      task_id: z.string().min(1),
    }),
    executionMode: 'sequential',
    handler: async (args, context: AgentContext) => {
      try {
        const ownedTask = getDesignTask(args.task_id as string);
        if (!ownedTask) return { success: false, content: '', error: '设计任务不存在' };
        if (!context.projectId || ownedTask.projectId !== context.projectId) {
          return { success: false, content: '', error: '不能操作其他项目的设计任务' };
        }
        const task = resumeDesignTask(args.task_id as string, context.conversationId ?? undefined);
        emitTaskChanged('resume', task.id);

        const content = [
          `任务已续作：${task.goal}`,
          '',
          renderStageBrief(task),
          '',
          task.targetDocIds.length > 0
            ? `产出文档（既有）：${task.targetDocIds.join('、')}`
            : '提示：产出文档清单为空，过程中新建的文档请在 advance_design_stage 的 doc_ids 参数中声明。',
        ].join('\n');
        return { success: true, content };
      } catch (error) {
        return handleToolError(error, 'resume_task');
      }
    },
  });

  // ===================== record_design_question =====================

  registerTool({
    definition: {
      name: 'record_design_question',
      description:
        '记录一个未决设计问题（软分叉非阻塞）：当设计决策依赖用户裁决但不阻塞当前推进时，' +
        '产出带 [待定] 标注的方案继续执行，同时用本工具登记问题；任务收尾时汇总为清单交用户逐项裁决。' +
        '仅Edit模式可用。',
      parameters: [
        {
          name: 'task_id',
          type: 'string',
          description: '任务ID',
          required: true,
        },
        {
          name: 'question',
          type: 'string',
          description: '问题一句话描述（决策点本身），例如"基础血量取 100 还是 150？"',
          required: true,
        },
        {
          name: 'context',
          type: 'string',
          description: '产生背景与各选项的影响分析（帮助用户裁决）',
        },
        {
          name: 'options',
          type: 'array',
          items: { name: 'item', type: 'string', description: '条目' },
          description: '可选项列表（如有明确选项）',
        },
      ],
    },
    paramSchema: z.object({
      task_id: z.string().min(1),
      question: z.string().min(1).max(500),
      context: z.string().max(2000).optional(),
      options: z.array(z.string()).optional(),
    }),
    executionMode: 'sequential',
    handler: async (args, context: AgentContext) => {
      try {
        const ownedTask = getDesignTask(args.task_id as string);
        if (!ownedTask) return { success: false, content: '', error: '设计任务不存在' };
        if (!context.projectId || ownedTask.projectId !== context.projectId) {
          return { success: false, content: '', error: '不能操作其他项目的设计任务' };
        }
        const taskId = args.task_id as string;
        const task = ownedTask;
        if (!task) {
          return { success: false, content: '', error: '设计任务不存在' };
        }
        const current = task.skeleton[task.currentStageIndex];
        const question = addDesignQuestion({
          taskId,
          projectId: task.projectId,
          question: args.question as string,
          context: (args.context as string | undefined) ?? undefined,
          options: (args.options as string[] | undefined) ?? [],
          sourceStage: current?.stage ?? null,
        });
        emitToRenderer('design-question:changed', { action: 'create', questionId: question.id });
        return {
          success: true,
          content: `未决问题已登记（${question.id}）：${question.question}\n当前方案继续按 [待定] 标注推进，收尾时统一交用户裁决。`,
        };
      } catch (error) {
        return handleToolError(error, 'record_design_question');
      }
    },
  });
};
