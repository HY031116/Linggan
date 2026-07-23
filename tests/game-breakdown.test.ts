/**
 * 游戏拆解服务单元测试
 *
 * 覆盖点：
 * - 框架加载与 Zod 验证（双层结构：6 描述 + 4 推断）
 * - 空拆解报告生成（初始三态标注）
 * - 完整度计算（confirmed/total）
 * - Markdown 渲染（信息源标注、双层分区）
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  loadBreakdownFramework,
  createEmptyBreakdownReport,
  recalcBreakdownCompletion,
  renderBreakdownMarkdown,
  _resetBreakdownFrameworkCache,
  type BreakdownReport,
  type InfoSource,
  type BreakdownQuestionStatus,
} from '../src/services/game-breakdown.js';

describe('游戏拆解服务', () => {
  describe('框架加载', () => {
    beforeEach(() => {
      _resetBreakdownFrameworkCache();
    });

    it('F1: loadBreakdownFramework 返回有效双层框架', () => {
      const framework = loadBreakdownFramework();
      // 6 描述维度
      expect(framework.descriptive_dimensions.length).toBe(6);
      // 4 推断维度
      expect(framework.inference_dimensions.length).toBe(4);
    });

    it('F2: 描述维度含必要的必答问题', () => {
      const framework = loadBreakdownFramework();
      const coreGameplay = framework.descriptive_dimensions.find(
        (d) => d.id === 'core_gameplay',
      )!;
      expect(coreGameplay).toBeDefined();
      const mustAnswer = coreGameplay.key_questions.filter((q) => q.must_answer);
      expect(mustAnswer.length).toBeGreaterThan(0);
      // 核心循环应为必答
      expect(mustAnswer.some((q) => q.id === 'actual_core_loop')).toBe(true);
    });

    it('F3: 推断维度含设计意图/权衡/创新/风险', () => {
      const framework = loadBreakdownFramework();
      const ids = framework.inference_dimensions.map((d) => d.id);
      expect(ids).toContain('design_intent');
      expect(ids).toContain('tradeoffs');
      expect(ids).toContain('innovations');
      expect(ids).toContain('risks');
    });

    it('F4: 缓存生效（第二次调用返回同一引用）', () => {
      const f1 = loadBreakdownFramework();
      const f2 = loadBreakdownFramework();
      expect(f1).toBe(f2);
    });
  });

  describe('空拆解报告生成', () => {
    it('E1: createEmptyBreakdownReport 初始状态全为 unknown', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      expect(report.game_name).toBe('测试游戏');
      // 所有问题初始为 unknown
      for (const dim of report.dimensions) {
        for (const q of dim.questions) {
          expect(q.status).toBe('unknown');
          expect(q.source).toBe('unknown');
          expect(q.content).toBeUndefined();
        }
        expect(dim.confirmed_count).toBe(0);
      }
      expect(report.overall_completion).toBe(0);
    });

    it('E2: 含双层维度（descriptive + inference）', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      const descriptive = report.dimensions.filter((d) => d.layer === 'descriptive');
      const inference = report.dimensions.filter((d) => d.layer === 'inference');
      expect(descriptive.length).toBe(6);
      expect(inference.length).toBe(4);
    });

    it('E3: must_answer_completion.total 正确统计必答总数', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      expect(report.must_answer_completion.total).toBeGreaterThan(0);
      expect(report.must_answer_completion.confirmed).toBe(0);
    });
  });

  describe('完整度计算', () => {
    it('C1: 全 unknown 时完整度为 0', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      const recalced = recalcBreakdownCompletion(report);
      expect(recalced.overall_completion).toBe(0);
    });

    it('C2: 部分问题标记 confirmed 后完整度正确计算', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      const totalBefore = report.dimensions.reduce((s, d) => s + d.total_count, 0);
      // 标记前 2 个问题为 confirmed
      let marked = 0;
      for (const dim of report.dimensions) {
        for (const q of dim.questions) {
          if (marked < 2) {
            q.status = 'confirmed' as BreakdownQuestionStatus;
            q.source = 'fact' as InfoSource;
            q.content = '测试内容';
            marked++;
          }
        }
      }
      const recalced = recalcBreakdownCompletion(report);
      const expected = Math.round((2 / totalBefore) * 100);
      expect(recalced.overall_completion).toBe(expected);
    });

    it('C3: confirmed_count 按维度正确统计', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      const firstDim = report.dimensions[0];
      // 标记第一个维度的前 2 个问题为 confirmed
      firstDim.questions[0].status = 'confirmed' as BreakdownQuestionStatus;
      firstDim.questions[0].source = 'fact' as InfoSource;
      firstDim.questions[1].status = 'confirmed' as BreakdownQuestionStatus;
      firstDim.questions[1].source = 'fact' as InfoSource;
      const recalced = recalcBreakdownCompletion(report);
      const recalcedFirstDim = recalced.dimensions[0];
      expect(recalcedFirstDim.confirmed_count).toBe(2);
    });

    it('C4: must_answer_completion 只统计必答问题', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      // 标记一个必答问题为 confirmed
      for (const dim of report.dimensions) {
        for (const q of dim.questions) {
          if (q.must_answer) {
            q.status = 'confirmed' as BreakdownQuestionStatus;
            q.source = 'fact' as InfoSource;
            break;
          }
        }
        break;
      }
      const recalced = recalcBreakdownCompletion(report);
      expect(recalced.must_answer_completion.confirmed).toBe(1);
    });
  });

  describe('Markdown 渲染', () => {
    it('R1: 渲染含游戏名标题', () => {
      const report = createEmptyBreakdownReport('旷野之息');
      const md = renderBreakdownMarkdown(report);
      expect(md).toContain('《旷野之息》游戏拆解');
    });

    it('R2: 渲染含信息源说明', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      const md = renderBreakdownMarkdown(report);
      expect(md).toContain('[事实]');
      expect(md).toContain('[推断]');
      expect(md).toContain('[未知]');
    });

    it('R3: 渲染含双层分区标题', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      const md = renderBreakdownMarkdown(report);
      expect(md).toContain('第一层：描述');
      expect(md).toContain('第二层：推断');
    });

    it('R4: 空骨架渲染完整度为"待评估"（D 修复：避免 0% 失真）', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      const recalced = recalcBreakdownCompletion(report);
      const md = renderBreakdownMarkdown(recalced);
      // 空骨架 overall_completion === 0，显示"待评估"而非"0%"
      expect(md).toContain('待 Agent 填充并经用户校准后评估');
      expect(md).not.toContain('拆解完整度：0%');
      // 必答总数仍显示
      expect(md).toContain('必答共');
    });

    it('R4b: 非空骨架渲染完整度数字', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      // 标记一个问题为 confirmed
      report.dimensions[0].questions[0].status = 'confirmed' as BreakdownQuestionStatus;
      report.dimensions[0].questions[0].source = 'fact' as InfoSource;
      report.dimensions[0].questions[0].content = '测试内容';
      const recalced = recalcBreakdownCompletion(report);
      const md = renderBreakdownMarkdown(recalced);
      // 非空骨架 overall_completion > 0，显示数字
      expect(md).toContain('拆解完整度：');
      expect(md).toContain('%');
      expect(md).toContain('必答已确认：');
    });

    it('R5: unknown 状态渲染为待补全', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      const md = renderBreakdownMarkdown(report);
      expect(md).toContain('待补全');
    });

    it('R6: confirmed 状态渲染为已确认标记', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      // 标记一个问题为 confirmed
      report.dimensions[0].questions[0].status = 'confirmed' as BreakdownQuestionStatus;
      report.dimensions[0].questions[0].source = 'fact' as InfoSource;
      report.dimensions[0].questions[0].content = '测试内容';
      const recalced = recalcBreakdownCompletion(report);
      const md = renderBreakdownMarkdown(recalced);
      expect(md).toContain('✓ 已确认');
      expect(md).toContain('测试内容');
    });

    it('R7: 校准建议含 inferred/unknown 计数', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      // 标记一个问题为 inferred
      report.dimensions[0].questions[0].status = 'inferred' as BreakdownQuestionStatus;
      report.dimensions[0].questions[0].source = 'inferred' as InfoSource;
      report.dimensions[0].questions[0].content = '推断内容';
      const recalced = recalcBreakdownCompletion(report);
      const md = renderBreakdownMarkdown(recalced);
      expect(md).toContain('校准建议');
      expect(md).toContain('[推断]');
      expect(md).toContain('[未知]');
    });
  });

  describe('边界情况', () => {
    it('B1: 所有问题 confirmed 时校准建议显示完成', () => {
      const report = createEmptyBreakdownReport('测试游戏');
      for (const dim of report.dimensions) {
        for (const q of dim.questions) {
          q.status = 'confirmed' as BreakdownQuestionStatus;
          q.source = 'fact' as InfoSource;
          q.content = '已确认内容';
        }
      }
      const recalced = recalcBreakdownCompletion(report);
      expect(recalced.overall_completion).toBe(100);
      const md = renderBreakdownMarkdown(recalced);
      expect(md).toContain('所有问题已确认，拆解完成');
    });
  });
});
