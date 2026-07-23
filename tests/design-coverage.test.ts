/**
 * 设计覆盖度解析服务单元测试
 *
 * 覆盖点：
 * - 框架加载与 Zod 验证
 * - 品类识别（detectGenre）
 * - 文档章节解析（标准模板 / 非结构化 / 章节标题变体）
 * - 维度覆盖度计算（complete/partial/empty）
 * - 问题级匹配（子章节标题匹配）
 * - 充分性初判（字数粗筛）
 * - skippedQuestions 过滤
 * - 品类扩展激活
 * - 未分类章节检测
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import {
  parseDesignCoverage,
  detectGenre,
  loadFramework,
  _resetFrameworkCache,
  type DesignFramework,
} from '../src/services/design-coverage.js';

// ============ 测试用框架（独立于 YAML 文件，避免文件依赖） ============

const testFramework: DesignFramework = {
  dimensions: [
    {
      id: 'core_gameplay',
      name: '核心玩法',
      required: true,
      doc_sections: ['核心玩法', '游戏流程'],
      key_questions: [
        {
          id: 'core_loop',
          question: '核心循环是什么？',
          must_answer: true,
        },
        {
          id: 'win_loss',
          question: '胜利和失败条件分别是什么？',
          must_answer: true,
        },
        {
          id: 'controls',
          question: '操作方式是什么？',
          must_answer: false,
        },
      ],
      genre_extensions: {
        roguelike: [
          {
            id: 'permadeath',
            question: '永久死亡机制如何设计？',
            must_answer: true,
          },
        ],
      },
    },
    {
      id: 'systems',
      name: '系统设计',
      required: true,
      doc_sections: ['系统设计', '角色系统'],
      key_questions: [
        {
          id: 'core_systems',
          question: '游戏包含哪些核心系统？',
          must_answer: true,
        },
      ],
      genre_extensions: {
        roguelike: [
          {
            id: 'meta_progression',
            question: 'Meta 成长线有哪些？',
            must_answer: true,
          },
        ],
      },
    },
    {
      id: 'narrative',
      name: '叙事',
      required: true,
      doc_sections: ['叙事', '剧情'],
      key_questions: [
        {
          id: 'narrative_structure',
          question: '叙事结构是什么？',
          must_answer: false,
        },
      ],
    },
  ],
  genre_keywords: {
    roguelike: ['roguelike', '肉鸽', '永久死亡'],
    mmo: ['mmo', 'mmorpg', '大型多人'],
  },
};

// ============ 标准测试文档 ============

const standardDoc = `# 游戏设计文档

## 1. 项目概述
这是一个关于游戏项目的概述。

## 2. 核心玩法

### 2.1 核心循环
玩家进入地牢，探索房间，击败敌人，收集掉落，返回城镇升级装备，再次进入更深的地牢。这是游戏的核心循环。

### 2.2 胜利和失败条件
胜利条件：击败最终 Boss。失败条件：角色血量归零时死亡。

### 2.3 操作方式
键盘 WASD 移动，鼠标左键攻击，右键使用技能，空格键闪避。

## 3. 系统设计

### 3.1 核心系统
游戏包含角色系统、战斗系统、装备系统、技能系统四大核心系统。各系统之间通过角色属性关联。

## 4. 数值平衡
这里有一些数值设计内容，但本测试框架不映射此章节。

## 5. 叙事
本游戏采用线性叙事结构，玩家通过推进关卡解锁剧情片段。
`;

// ============ 测试 ============

describe('设计覆盖度解析', () => {
  describe('框架加载', () => {
    beforeEach(() => {
      _resetFrameworkCache();
    });

    it('F1: loadFramework 返回有效框架', () => {
      const framework = loadFramework();
      expect(framework.dimensions.length).toBeGreaterThan(0);
      expect(framework.genre_keywords).toBeDefined();
      // 至少 6 个基线维度
      expect(framework.dimensions.length).toBeGreaterThanOrEqual(6);
    });

    it('F2: loadFramework 缓存生效（第二次调用返回同一引用）', () => {
      const f1 = loadFramework();
      const f2 = loadFramework();
      expect(f1).toBe(f2);
    });
  });

  describe('品类识别', () => {
    it('G1: 识别 roguelike（关键词匹配）', () => {
      expect(detectGenre('这是一个 roguelike 地牢游戏', testFramework)).toBe(
        'roguelike',
      );
    });

    it('G2: 识别中文关键词（肉鸽）', () => {
      expect(detectGenre('这是一款肉鸽游戏', testFramework)).toBe('roguelike');
    });

    it('G3: 识别 MMO', () => {
      expect(detectGenre('大型多人在线角色扮演', testFramework)).toBe('mmo');
    });

    it('G4: 未识别品类返回 undefined', () => {
      expect(detectGenre('这是一个三消游戏', testFramework)).toBeUndefined();
    });

    it('G5: 多品类匹配时取第一个', () => {
      // roguelike 和 mmo 关键词都出现，取 framework 中第一个匹配的
      const desc = '这是一个 roguelike MMO 游戏';
      const result = detectGenre(desc, testFramework);
      expect(result).toBeDefined();
      // roguelike 在 genre_keywords 中排在 mmo 前面
      expect(result).toBe('roguelike');
    });

    it('G6: 英文关键词加词边界，避免 "ammo" 误判为 mmo', () => {
      // "ammo" 包含子串 "mmo"，但加词边界后不应命中 mmo 关键词
      expect(detectGenre('游戏中有 ammo 弹药系统', testFramework)).toBeUndefined();
    });

    it('G7: 英文关键词大写不影响词边界匹配', () => {
      expect(detectGenre('This is an MMO game', testFramework)).toBe('mmo');
    });
  });

  describe('文档章节解析', () => {
    it('D1: 标准模板文档全维度命中', () => {
      const report = parseDesignCoverage(standardDoc, testFramework);

      const coreGameplay = report.dimensions.find((d) => d.id === 'core_gameplay')!;
      expect(coreGameplay).toBeDefined();
      expect(coreGameplay.coverage).toBe(100);
      expect(coreGameplay.status).toBe('complete');
    });

    it('D2: 章节标题带编号能匹配（## 2. 核心玩法 → core_gameplay）', () => {
      const doc = `## 2. 核心玩法\n\n核心循环是探索战斗掉落回城。`;
      const report = parseDesignCoverage(doc, testFramework);
      const dim = report.dimensions.find((d) => d.id === 'core_gameplay')!;
      expect(dim.coverage).toBeGreaterThan(0);
    });

    it('D3: 章节标题不带编号也能匹配（## 核心玩法）', () => {
      const doc = `## 核心玩法\n\n核心循环是探索战斗掉落回城。`;
      const report = parseDesignCoverage(doc, testFramework);
      const dim = report.dimensions.find((d) => d.id === 'core_gameplay')!;
      expect(dim.coverage).toBeGreaterThan(0);
    });

    it('D4: 非结构化文档降级为未分类', () => {
      const doc = `# 文档\n\n这是一段没有章节标题的纯文本内容，无法映射到任何维度。`;
      const report = parseDesignCoverage(doc, testFramework);
      // 未分类章节应为空（因为没有 ## 标题）
      expect(report.uncategorized_sections).toEqual([]);
      // 所有维度都是 empty
      expect(report.dimensions.every((d) => d.status === 'empty')).toBe(true);
      expect(report.overall_coverage).toBe(0);
    });

    it('D5: 未映射的章节标题进入 uncategorized_sections', () => {
      const doc = `## 核心玩法\n\n内容。\n\n## 某个奇怪的自定义章节\n\n自定义内容。`;
      const report = parseDesignCoverage(doc, testFramework);
      expect(report.uncategorized_sections).toContain('某个奇怪的自定义章节');
    });
  });

  describe('维度覆盖度计算', () => {
    it('C1: 所有问题已答 → complete 100%', () => {
      const report = parseDesignCoverage(standardDoc, testFramework);
      const dim = report.dimensions.find((d) => d.id === 'core_gameplay')!;
      expect(dim.status).toBe('complete');
      expect(dim.coverage).toBe(100);
    });

    it('C2: 部分问题已答 → partial', () => {
      const doc = `## 核心玩法\n\n### 核心循环\n玩家探索地牢战斗掉落回城循环。\n\n### 胜利和失败条件\n胜利击败Boss，失败角色死亡。`;
      // 只答了 2/3（controls 未答）
      const report = parseDesignCoverage(doc, testFramework);
      const dim = report.dimensions.find((d) => d.id === 'core_gameplay')!;
      expect(dim.status).toBe('partial');
      expect(dim.coverage).toBe(67); // 2/3 ≈ 67%
    });

    it('C3: 无内容 → empty 0%', () => {
      const report = parseDesignCoverage('', testFramework);
      expect(report.dimensions.every((d) => d.status === 'empty')).toBe(true);
      expect(report.overall_coverage).toBe(0);
    });

    it('C4: overall_coverage 正确汇总', () => {
      const report = parseDesignCoverage(standardDoc, testFramework);
      // core_gameplay: 3/3=100%, systems: 1/1=100%, narrative: 1/1=100%
      // 总计 5/5=100%
      expect(report.overall_coverage).toBe(100);
    });
  });

  describe('问题级匹配', () => {
    it('Q1: 子章节标题匹配 question id', () => {
      const doc = `## 核心玩法\n\n### core_loop\n玩家探索地牢战斗掉落回城循环，这是核心循环。`;
      const report = parseDesignCoverage(doc, testFramework);
      const q = report.dimensions
        .find((d) => d.id === 'core_gameplay')!
        .questions.find((q) => q.id === 'core_loop')!;
      expect(q.status).toBe('answered');
    });

    it('Q2: 无子章节但有维度内容时，用维度内容兜底', () => {
      const doc = `## 核心玩法\n\n玩家探索地牢战斗掉落回城循环，这是核心循环。胜利击败Boss失败角色死亡。操作方式是键盘鼠标。`;
      const report = parseDesignCoverage(doc, testFramework);
      const dim = report.dimensions.find((d) => d.id === 'core_gameplay')!;
      // 维度内容兜底，所有问题都应被标记为 answered
      expect(dim.coverage).toBe(100);
    });

    it('Q3: 充分性初判：≥30 字为 sufficient', () => {
      const longContent = '玩家进入地牢，探索房间，击败敌人，收集掉落，返回城镇升级装备，再次进入更深的地牢。这是核心循环。';
      const doc = `## 核心玩法\n\n### 核心循环\n${longContent}`;
      const report = parseDesignCoverage(doc, testFramework);
      const q = report.dimensions
        .find((d) => d.id === 'core_gameplay')!
        .questions.find((q) => q.id === 'core_loop')!;
      expect(q.adequacy).toBe('sufficient');
    });

    it('Q4: 充分性初判：<30 字为 vague', () => {
      const shortContent = '探索战斗回城。'; // 6 字
      const doc = `## 核心玩法\n\n### 核心循环\n${shortContent}`;
      const report = parseDesignCoverage(doc, testFramework);
      const q = report.dimensions
        .find((d) => d.id === 'core_gameplay')!
        .questions.find((q) => q.id === 'core_loop')!;
      expect(q.adequacy).toBe('vague');
    });

    it('Q3b: 充分性阈值边界：29 字 → vague', () => {
      const content29 = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九'; // 29 字
      expect(content29.length).toBe(29);
      const doc = `## 核心玩法\n\n### 核心循环\n${content29}`;
      const report = parseDesignCoverage(doc, testFramework);
      const q = report.dimensions
        .find((d) => d.id === 'core_gameplay')!
        .questions.find((q) => q.id === 'core_loop')!;
      expect(q.adequacy).toBe('vague');
    });

    it('Q3c: 充分性阈值边界：30 字 → sufficient', () => {
      const content30 = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'; // 30 字
      expect(content30.length).toBe(30);
      const doc = `## 核心玩法\n\n### 核心循环\n${content30}`;
      const report = parseDesignCoverage(doc, testFramework);
      const q = report.dimensions
        .find((d) => d.id === 'core_gameplay')!
        .questions.find((q) => q.id === 'core_loop')!;
      expect(q.adequacy).toBe('sufficient');
    });

    it('Q5: must_answer 完成率正确统计', () => {
      const report = parseDesignCoverage(standardDoc, testFramework);
      // core_gameplay: 2 must_answer (core_loop, win_loss), systems: 1 must_answer
      // 总 3 must_answer, 3 已答
      expect(report.must_answer_completion).toEqual({ answered: 3, total: 3 });
    });
  });

  describe('品类扩展', () => {
    it('E1: 激活 roguelike 扩展后增加扩展问题', () => {
      const report = parseDesignCoverage(
        standardDoc,
        testFramework,
        { genre: 'roguelike' },
      );
      const coreGameplay = report.dimensions.find((d) => d.id === 'core_gameplay')!;
      // 基线 3 + 扩展 1 = 4 个问题
      expect(coreGameplay.questions.length).toBe(4);
      expect(coreGameplay.questions.some((q) => q.id === 'permadeath')).toBe(true);
    });

    it('E2: 未激活品类时无扩展问题', () => {
      const report = parseDesignCoverage(standardDoc, testFramework);
      const coreGameplay = report.dimensions.find((d) => d.id === 'core_gameplay')!;
      expect(coreGameplay.questions.length).toBe(3);
      expect(coreGameplay.questions.some((q) => q.id === 'permadeath')).toBe(false);
    });

    it('E3: 品类扩展的 must_answer 也计入完成率', () => {
      const doc = `## 核心玩法\n\n### 核心循环\n玩家探索地牢战斗掉落回城循环。\n\n### 胜利和失败条件\n胜利击败Boss失败角色死亡。\n\n### 永久死亡机制如何设计\n角色死亡后失去所有局内进度，但保留 Meta 经验。`;
      const report = parseDesignCoverage(doc, testFramework, { genre: 'roguelike' });
      // roguelike 扩展了 core_gameplay(permadeath) 和 systems(meta_progression)
      // doc 中只有 core_gameplay 的 permadeath 被答了，systems 未答
      expect(report.must_answer_completion.total).toBe(5); // 2+1+1+1
      expect(report.must_answer_completion.answered).toBe(3); // core_loop + win_loss + permadeath
    });
  });

  describe('skippedQuestions', () => {
    it('S1: 跳过的问题标记为 skipped，不催问', () => {
      const report = parseDesignCoverage(standardDoc, testFramework, {
        skippedQuestions: ['controls'],
      });
      const q = report.dimensions
        .find((d) => d.id === 'core_gameplay')!
        .questions.find((q) => q.id === 'controls')!;
      expect(q.status).toBe('skipped');
      expect(q.adequacy).toBe('missing');
    });

    it('S2: 跳过的 must_answer 不计入完成率', () => {
      const report = parseDesignCoverage(standardDoc, testFramework, {
        skippedQuestions: ['core_loop'],
      });
      // core_loop 是 must_answer，被跳过后不计入 answered
      expect(report.must_answer_completion.answered).toBe(2); // win_loss + core_systems
      expect(report.must_answer_completion.total).toBe(3);
    });
  });

  describe('边界情况', () => {
    it('B1: 空文档不崩溃', () => {
      const report = parseDesignCoverage('', testFramework);
      expect(report.dimensions.length).toBe(3);
      expect(report.overall_coverage).toBe(0);
      expect(report.uncategorized_sections).toEqual([]);
    });

    it('B2: 只有标题无内容不崩溃', () => {
      const doc = `## 核心玩法\n## 系统设计\n## 叙事`;
      const report = parseDesignCoverage(doc, testFramework);
      expect(report.overall_coverage).toBe(0);
      expect(report.dimensions.every((d) => d.status === 'empty')).toBe(true);
    });

    it('B3: 深层嵌套标题（####）不干扰章节解析', () => {
      const doc = `## 核心玩法\n\n#### 这是四级标题\n内容内容内容内容内容内容内容内容内容内容内容内容内容内容内容内容内容内容内容内容内容内容内容内容内容内容。`;
      const report = parseDesignCoverage(doc, testFramework);
      const dim = report.dimensions.find((d) => d.id === 'core_gameplay')!;
      // 四级标题不作为章节分隔，内容归入核心玩法维度兜底
      expect(dim.coverage).toBeGreaterThan(0);
    });

    it('B4: 大文档性能不超时', () => {
      // 构造 10K 行文档
      const lines: string[] = ['## 核心玩法'];
      for (let i = 0; i < 10000; i++) {
        lines.push(`内容行 ${i}，这是一段足够长的内容用于性能测试。`);
      }
      const doc = lines.join('\n');
      const start = Date.now();
      const report = parseDesignCoverage(doc, testFramework);
      const elapsed = Date.now() - start;
      expect(report).toBeDefined();
      expect(elapsed).toBeLessThan(500); // 500ms 内完成
    });

    it('B5: 纯 ### 文档（无 ## 父章节）降级为伪章节，不丢失内容', () => {
      // 文档只有 ### 三级标题，无任何 ## 二级标题
      const doc = `### 核心循环\n玩家探索地牢战斗掉落回城。\n\n### 某个自定义章节\n自定义内容。`;
      const report = parseDesignCoverage(doc, testFramework);
      // ### 应被当作伪章节；未匹配维度的进入 uncategorized_sections
      // "核心循环" 不在 testFramework 的 doc_sections 关键词中（关键词是"核心玩法"），所以归入未分类
      expect(report.uncategorized_sections.length).toBeGreaterThan(0);
      // 不应崩溃，维度仍为 empty
      expect(report.dimensions.every((d) => d.status === 'empty')).toBe(true);
    });

    it('B6: loadFramework 文件缺失时抛错（供 IPC 层 try/catch 兜底）', () => {
      _resetFrameworkCache();
      // mock fs.existsSync 让两个候选路径都返回 false，模拟打包后文件缺失
      const existsSyncSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      try {
        expect(() => loadFramework()).toThrow(/找不到 design-framework\.yaml/);
      } finally {
        existsSyncSpy.mockRestore();
        _resetFrameworkCache();
      }
    });
  });
});
