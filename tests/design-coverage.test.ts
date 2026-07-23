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
  parseMultiDocCoverage,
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

  describe('跨维度子章节归集', () => {
    it('X1: ### 子章节命中其他维度时跨维度归集', () => {
      // 场景：## 系统设计（systems 维度）下有 ### economy_balance 子章节
      // economy 维度的 doc_sections 含"经济系统"，子章节标题含"经济系统"应跨维度归集
      // 用问题 id 确保匹配（规则1），聚焦验证跨维度归集逻辑本身
      const doc = `## 系统设计

### core_systems 核心系统
游戏包含角色、战斗、经济三大核心系统。

### economy_balance 经济系统
金币产出来源：战斗掉落、任务奖励。消耗：装备升级、商店购买。金币 sink 为稀有道具拍卖。

### 社交系统
好友系统、公会系统。`;

      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'systems',
            name: '系统设计',
            required: true,
            doc_sections: ['系统设计', '角色系统'],
            key_questions: [
              { id: 'core_systems', question: '游戏包含哪些核心系统？', must_answer: true },
            ],
          },
          {
            id: 'economy',
            name: '经济系统',
            required: true,
            doc_sections: ['经济系统', '数值', '难度曲线'],
            key_questions: [
              { id: 'economy_balance', question: '经济平衡如何设计？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };
      const report = parseDesignCoverage(doc, framework);

      // systems 维度通过 ## 系统设计 命中，core_systems 子章节匹配问题
      const systems = report.dimensions.find((d) => d.id === 'systems')!;
      expect(systems.coverage).toBeGreaterThan(0);

      // economy 维度无 ## 父章节匹配，但 ### economy_balance 经济系统 跨维度归集后应命中
      const economy = report.dimensions.find((d) => d.id === 'economy')!;
      expect(economy.coverage).toBeGreaterThan(0);
      // economy_balance 问题应被跨维度归集的子章节匹配
      const eq = economy.questions.find((q) => q.id === 'economy_balance')!;
      expect(eq.status).toBe('answered');
    });

    it('X2: 跨维度归集不影响父维度命中', () => {
      // 场景：## 系统设计 下有 ### core_systems 和 ### economy_balance
      // systems 通过 ## 命中，core_systems 子章节归 systems（父维度）
      // economy_balance 子章节跨维度归 economy（非父维度）
      // 验证：两个维度都命中，且 systems 不因跨维度归集丢失 core_systems
      const doc = `## 系统设计

### core_systems 核心系统
角色系统、战斗系统、经济系统是三大支柱。

### economy_balance 经济平衡
产出消耗 sink 设计完善。`;

      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'systems',
            name: '系统设计',
            required: true,
            doc_sections: ['系统设计'],
            key_questions: [
              { id: 'core_systems', question: '游戏包含哪些核心系统？', must_answer: true },
            ],
          },
          {
            id: 'economy',
            name: '经济',
            required: true,
            doc_sections: ['经济平衡', '经济系统'],
            key_questions: [
              { id: 'economy_balance', question: '经济平衡如何设计？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };
      const report = parseDesignCoverage(doc, framework);

      // systems 通过 ## 命中，core_systems 子章节归父维度
      const systems = report.dimensions.find((d) => d.id === 'systems')!;
      expect(systems.coverage).toBe(100);
      const sysQ = systems.questions.find((q) => q.id === 'core_systems')!;
      expect(sysQ.status).toBe('answered');

      // economy 通过 ### economy_balance 经济平衡 跨维度归集命中
      const economy = report.dimensions.find((d) => d.id === 'economy')!;
      expect(economy.coverage).toBe(100);
      const ecoQ = economy.questions.find((q) => q.id === 'economy_balance')!;
      expect(ecoQ.status).toBe('answered');
    });

    it('X3: 跨维度归集端到端验证（2-gram 友好标题）', () => {
      // 验证目标：跨维度归集逻辑本身正确（### 命中非父维度 → 内容追加到对应维度）
      // 注意：本测试用 2-gram 友好标题（"经济平衡设计"/"难度曲线设计"）以隔离 2-gram 失配问题
      // 真实模板标题的 2-gram 失配场景见 X4
      const doc = `## 系统设计

### 3.1 角色系统
角色属性、等级、技能树。

### 3.2 经济平衡设计
金币产出：战斗掉落、任务奖励、商店出售。消耗：装备升级、消耗品购买。通胀控制通过稀有道具 sink。

### 3.3 社交系统
好友、公会、组队。

## 关卡与内容设计

### 4.1 关卡结构
主线 50 关，支线 20 关。

### 4.2 难度曲线设计
前 10 关线性，10-30 关指数，30 关后阶梯式。`;

      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'systems',
            name: '系统设计',
            required: true,
            doc_sections: ['系统设计', '角色系统', '社交系统'],
            key_questions: [
              { id: 'core_systems', question: '游戏包含哪些核心系统？', must_answer: true },
            ],
          },
          {
            id: 'economy_numbers',
            name: '数值系统',
            required: true,
            doc_sections: ['经济平衡', '经济系统', '难度曲线', '数值'],
            key_questions: [
              { id: 'economy_balance', question: '经济平衡如何设计？', must_answer: true },
              { id: 'difficulty_curve', question: '难度曲线如何设计？', must_answer: false },
            ],
          },
          {
            id: 'content_narrative',
            name: '内容与叙事',
            required: true,
            doc_sections: ['关卡', '内容'],
            key_questions: [
              { id: 'content_scope', question: '内容规模和结构？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };

      const report = parseDesignCoverage(doc, framework);

      // economy_numbers 维度在 ## 级无匹配，但 ### 经济平衡设计 + ### 难度曲线设计 应跨维度归集
      const economy = report.dimensions.find((d) => d.id === 'economy_numbers')!;
      expect(economy.coverage).toBeGreaterThan(0);

      // economy_balance 问题应被 ### 3.2 经济平衡设计 匹配（2-gram 4/5=80%>=50%）
      const ecoQ = economy.questions.find((q) => q.id === 'economy_balance')!;
      expect(ecoQ.status).toBe('answered');

      // difficulty_curve 问题应被 ### 4.2 难度曲线设计 匹配（2-gram 4/5=80%>=50%）
      const diffQ = economy.questions.find((q) => q.id === 'difficulty_curve')!;
      expect(diffQ.status).toBe('answered');

      // systems 和 content_narrative 的 ## 章节被识别（不进未分类）
      expect(report.uncategorized_sections).not.toContain('系统设计');
      expect(report.uncategorized_sections).not.toContain('关卡与内容设计');
    });

    it('X4: 真实 standard-gdd 标题的跨维度归集（锁定 2-gram 已知限制）', () => {
      // 用真实 standard-gdd 模板标题验证实际行为
      // 已知限制：economy_balance 问题因 2-gram 匹配率 33%<50% 而失配
      //   - subTitle="经济系统" 2-gram=[经济,济系,系统]，问题"经济平衡如何设计？"仅含"经济"→1/3=33%
      //   - difficulty_curve 问题因 2-gram 100% 命中而 answered
      // 本测试锁定当前实际行为，待 2-gram 算法优化后需更新断言
      const doc = `## 系统设计

### 3.1 角色系统
角色属性、等级、技能树。

### 3.2 成长系统
经验值、等级提升、属性成长。

### 3.3 战斗系统
回合制战斗，伤害公式基于攻防差。

### 3.4 经济系统
金币产出：战斗掉落、任务奖励、商店出售。消耗：装备升级、消耗品购买。通胀控制通过稀有道具 sink。

### 3.5 社交系统
好友、公会、组队。

## 关卡与内容设计

### 4.1 关卡结构
主线 50 关，支线 20 关。

### 4.2 难度曲线
前 10 关线性，10-30 关指数，30 关后阶梯式。

### 4.3 内容规划
主线剧情 20 小时，支线 10 小时。`;

      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'systems',
            name: '系统设计',
            required: true,
            doc_sections: ['系统设计', '角色系统', '成长系统', '战斗系统', '社交系统'],
            key_questions: [
              { id: 'core_systems', question: '游戏包含哪些核心系统？', must_answer: true },
            ],
          },
          {
            id: 'economy_numbers',
            name: '数值系统',
            required: true,
            doc_sections: ['经济平衡', '经济系统', '难度曲线', '数值'],
            key_questions: [
              { id: 'economy_balance', question: '经济平衡如何设计？', must_answer: true },
              { id: 'difficulty_curve', question: '难度曲线如何设计？', must_answer: false },
            ],
          },
          {
            id: 'content_narrative',
            name: '内容与叙事',
            required: true,
            doc_sections: ['关卡', '内容'],
            key_questions: [
              { id: 'content_scope', question: '内容规模和结构？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };

      const report = parseDesignCoverage(doc, framework);

      // economy_numbers 维度在 ## 级无匹配，跨维度归集后应命中
      const economy = report.dimensions.find((d) => d.id === 'economy_numbers')!;
      // 2 个问题中仅 difficulty_curve 命中 → coverage=50%
      expect(economy.coverage).toBe(50);

      // economy_balance 因 2-gram 失配为已知限制（待 2-gram 算法优化后更新此断言）
      const ecoQ = economy.questions.find((q) => q.id === 'economy_balance')!;
      expect(ecoQ.status).toBe('unanswered');

      // difficulty_curve 命中（2-gram 100%）
      const diffQ = economy.questions.find((q) => q.id === 'difficulty_curve')!;
      expect(diffQ.status).toBe('answered');
    });

    it('X5: 多跨维度命中时归第一个维度（顺序依赖）', () => {
      // 场景：### 子标题同时命中两个跨维度（economy 和 monetization）
      // 规则：归 framework.dimensions 数组顺序中的第一个
      // 用 id 匹配（规则1）确保问题命中，聚焦验证归集顺序而非 2-gram
      const doc = `## 系统设计

### economy_q 经济付费交织
经济系统与付费系统交织，金币可购买，人民币可兑换。`;

      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'systems',
            name: '系统设计',
            required: true,
            doc_sections: ['系统设计'],
            key_questions: [
              { id: 'core_systems', question: '核心系统？', must_answer: true },
            ],
          },
          {
            id: 'economy',
            name: '经济',
            required: true,
            doc_sections: ['经济', '付费'],
            key_questions: [
              { id: 'economy_q', question: '经济设计？', must_answer: true },
            ],
          },
          {
            id: 'monetization',
            name: '商业化',
            required: true,
            doc_sections: ['经济', '付费'],
            key_questions: [
              { id: 'monetization_q', question: '付费设计？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };

      const report = parseDesignCoverage(doc, framework);

      // 子标题"economy_q 经济付费交织"同时命中 economy 和 monetization 的 doc_sections
      // 归第一个（economy），monetization 不应跨维度归集此子章节
      const economy = report.dimensions.find((d) => d.id === 'economy')!;
      expect(economy.coverage).toBe(100);

      // monetization 无 ## 命中，也无跨维度归集（因子章节已被 economy 抢走）
      const monetization = report.dimensions.find((d) => d.id === 'monetization')!;
      expect(monetization.coverage).toBe(0);
    });
  });

  describe('跨文档设计拆解', () => {
    it('M1: parseMultiDocCoverage 聚合多文档内容', () => {
      // 场景：主 GDD 简略 + 子系统文档详细
      // 主文档只有核心玩法简述，子文档有详细系统设计
      const mainDoc = {
        id: 'doc_main',
        title: '主GDD',
        content: `## 核心玩法

### core_loop 核心循环
玩家击败敌人获取经验，升级解锁新技能，挑战更强敌人。`,
      };

      const systemsDoc = {
        id: 'doc_systems',
        title: '系统设计文档',
        content: `## 系统设计

### core_systems 核心系统
角色系统、战斗系统、成长系统是三大支柱。

### character_growth 成长系统
经验值、等级提升、属性成长。`,
      };

      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'core_gameplay',
            name: '核心玩法',
            required: true,
            doc_sections: ['核心玩法'],
            key_questions: [
              { id: 'core_loop', question: '核心循环是什么？', must_answer: true },
            ],
          },
          {
            id: 'systems',
            name: '系统设计',
            required: true,
            doc_sections: ['系统设计'],
            key_questions: [
              { id: 'core_systems', question: '游戏包含哪些核心系统？', must_answer: true },
              { id: 'character_growth', question: '角色成长系统如何？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };

      const report = parseMultiDocCoverage([mainDoc, systemsDoc], framework);

      // source_docs 标注参与分析的文档
      expect(report.source_docs).toHaveLength(2);
      expect(report.source_docs?.map((d) => d.id)).toEqual(['doc_main', 'doc_systems']);

      // core_gameplay 维度从主文档命中
      const coreGameplay = report.dimensions.find((d) => d.id === 'core_gameplay')!;
      expect(coreGameplay.coverage).toBe(100);

      // systems 维度从子文档命中
      const systems = report.dimensions.find((d) => d.id === 'systems')!;
      expect(systems.coverage).toBe(100);

      // 总覆盖度 100%（所有问题都回答）
      expect(report.overall_coverage).toBe(100);
    });

    it('M2: sections_by_doc 标注维度来源文档', () => {
      const mainDoc = {
        id: 'doc_main',
        title: '主GDD',
        content: `## 核心玩法\n### core_loop 核心循环\n玩家击败敌人获取经验升级。`,
      };
      const systemsDoc = {
        id: 'doc_systems',
        title: '系统设计',
        content: `## 系统设计\n### core_systems 核心系统\n角色系统、战斗系统。`,
      };

      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'core_gameplay',
            name: '核心玩法',
            required: true,
            doc_sections: ['核心玩法'],
            key_questions: [
              { id: 'core_loop', question: '核心循环？', must_answer: true },
            ],
          },
          {
            id: 'systems',
            name: '系统设计',
            required: true,
            doc_sections: ['系统设计'],
            key_questions: [
              { id: 'core_systems', question: '核心系统？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };

      const report = parseMultiDocCoverage([mainDoc, systemsDoc], framework);

      // core_gameplay 来源是主文档
      const coreGameplay = report.dimensions.find((d) => d.id === 'core_gameplay')!;
      expect(coreGameplay.sections_by_doc).toBeDefined();
      expect(coreGameplay.sections_by_doc?.[0].docId).toBe('doc_main');
      expect(coreGameplay.sections_by_doc?.[0].docTitle).toBe('主GDD');

      // systems 来源是系统文档
      const systems = report.dimensions.find((d) => d.id === 'systems')!;
      expect(systems.sections_by_doc?.[0].docId).toBe('doc_systems');
    });

    it('M3: 同一维度多文档都有内容时合并来源', () => {
      // 场景：主文档和子文档都写了系统设计
      const mainDoc = {
        id: 'doc_main',
        title: '主GDD',
        content: `## 系统设计\n### core_systems 核心系统\n简述：角色和战斗。`,
      };
      const subDoc = {
        id: 'doc_sub',
        title: '系统详设',
        content: `## 系统设计\n### character_growth 成长系统\n详细成长曲线。`,
      };

      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'systems',
            name: '系统设计',
            required: true,
            doc_sections: ['系统设计'],
            key_questions: [
              { id: 'core_systems', question: '核心系统？', must_answer: true },
              { id: 'character_growth', question: '成长系统？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };

      const report = parseMultiDocCoverage([mainDoc, subDoc], framework);
      const systems = report.dimensions.find((d) => d.id === 'systems')!;

      // 两文档都贡献了系统设计章节
      expect(systems.sections_by_doc).toHaveLength(2);
      const docIds = systems.sections_by_doc?.map((s) => s.docId);
      expect(docIds).toContain('doc_main');
      expect(docIds).toContain('doc_sub');

      // 两个问题分别来自不同文档，都应回答
      expect(systems.coverage).toBe(100);
    });

    it('M4: 空文档列表不崩溃', () => {
      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'core_gameplay',
            name: '核心玩法',
            required: true,
            doc_sections: ['核心玩法'],
            key_questions: [
              { id: 'core_loop', question: '核心循环？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };

      const report = parseMultiDocCoverage([], framework);
      expect(report.source_docs).toHaveLength(0);
      expect(report.overall_coverage).toBe(0);
      // 维度存在但 empty
      expect(report.dimensions[0].status).toBe('empty');
    });

    it('M5: 单文档调用不返回 source_docs（向后兼容）', () => {
      // parseDesignCoverage（单文档）不应有 source_docs / sections_by_doc
      const doc = `## 核心玩法\n### core_loop 核心循环\n玩家升级。`;
      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'core_gameplay',
            name: '核心玩法',
            required: true,
            doc_sections: ['核心玩法'],
            key_questions: [
              { id: 'core_loop', question: '核心循环？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };

      const report = parseDesignCoverage(doc, framework);
      // 单文档调用不返回 source_docs（向后兼容）
      expect(report.source_docs).toBeUndefined();
      expect(report.dimensions[0].sections_by_doc).toBeUndefined();
    });

    it('M6: 真实场景——主GDD简略+子系统文档详拆', () => {
      // 模拟真实项目：主 GDD 只提了系统设计章节但内容简略
      // 子文档《经济系统》有详细数值设计
      const mainGdd = {
        id: 'doc_main',
        title: '主GDD',
        content: `## 系统设计\n简述：包含角色、战斗、经济三大系统。\n\n## 关卡设计\n主线 50 关。`,
      };
      const economyDoc = {
        id: 'doc_economy',
        title: '经济系统',
        content: `## 经济平衡\n### economy_balance 经济平衡设计\n产出：战斗掉落、任务奖励。消耗：装备升级。sink：稀有道具。\n\n### difficulty_curve 难度曲线\n前 10 关线性，后期指数增长。`,
      };

      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'systems',
            name: '系统设计',
            required: true,
            doc_sections: ['系统设计'],
            key_questions: [
              { id: 'core_systems', question: '核心系统？', must_answer: true },
            ],
          },
          {
            id: 'economy_numbers',
            name: '数值系统',
            required: true,
            doc_sections: ['经济平衡', '难度曲线', '数值'],
            key_questions: [
              { id: 'economy_balance', question: '经济平衡设计？', must_answer: true },
              { id: 'difficulty_curve', question: '难度曲线？', must_answer: false },
            ],
          },
          {
            id: 'content_narrative',
            name: '内容与叙事',
            required: true,
            doc_sections: ['关卡'],
            key_questions: [
              { id: 'content_scope', question: '内容规模？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };

      const report = parseMultiDocCoverage([mainGdd, economyDoc], framework);

      // economy_numbers 维度从子文档命中（主文档无经济内容）
      const economy = report.dimensions.find((d) => d.id === 'economy_numbers')!;
      expect(economy.coverage).toBe(100);
      expect(economy.sections_by_doc?.[0].docId).toBe('doc_economy');

      // systems 从主文档命中（内容简略但有问题匹配）
      const systems = report.dimensions.find((d) => d.id === 'systems')!;
      expect(systems.sections_by_doc?.[0].docId).toBe('doc_main');

      // content_narrative 从主文档命中（## 关卡设计）
      const content = report.dimensions.find((d) => d.id === 'content_narrative')!;
      expect(content.sections_by_doc?.[0].docId).toBe('doc_main');
    });

    it('M7: 跨维度归集的 ### 子章节来源标注（S1 修复）', () => {
      // 场景：主文档 ## 系统设计（systems 维度）下有 ### economy_balance 经济平衡 子章节
      // economy 维度无 ## 父章节命中，但 ### economy_balance 经济平衡 跨维度归集到 economy
      // 验证：economy 维度的 sections_by_doc 应包含主文档来源（跨维度 ### 子章节来源）
      const mainDoc = {
        id: 'doc_main',
        title: '主GDD',
        content: `## 系统设计\n### core_systems 核心系统\n角色、战斗、经济。\n\n### economy_balance 经济平衡\n产出：战斗掉落。消耗：装备升级。`,
      };
      const otherDoc = {
        id: 'doc_other',
        title: '其他文档',
        content: `## 关卡设计\n主线 50 关。`,
      };

      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'systems',
            name: '系统设计',
            required: true,
            doc_sections: ['系统设计'],
            key_questions: [
              { id: 'core_systems', question: '核心系统？', must_answer: true },
            ],
          },
          {
            id: 'economy',
            name: '经济系统',
            required: true,
            doc_sections: ['经济平衡', '经济系统'],
            key_questions: [
              { id: 'economy_balance', question: '经济平衡？', must_answer: true },
            ],
          },
          {
            id: 'content_narrative',
            name: '内容与叙事',
            required: true,
            doc_sections: ['关卡'],
            key_questions: [
              { id: 'content_scope', question: '内容规模？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };

      const report = parseMultiDocCoverage([mainDoc, otherDoc], framework);

      // economy 维度：无 ## 父章节命中，仅通过跨维度 ### economy_balance 归集
      const economy = report.dimensions.find((d) => d.id === 'economy')!;
      expect(economy.sections_by_doc).toBeDefined();
      // S1 修复前：sections_by_doc 为空数组（跨维度子章节来源丢失）
      // S1 修复后：sections_by_doc 应包含 doc_main（跨维度 ### 子章节来源）
      const economySources = economy.sections_by_doc || [];
      const mainSource = economySources.find((s) => s.docId === 'doc_main');
      expect(mainSource).toBeDefined();
      expect(mainSource?.sections).toContain('economy_balance 经济平衡');

      // systems 维度：通过 ## 系统设计 命中，来源仍为 doc_main
      const systems = report.dimensions.find((d) => d.id === 'systems')!;
      expect(systems.sections_by_doc?.[0].docId).toBe('doc_main');
      expect(systems.sections_by_doc?.[0].sections).toContain('系统设计');

      // content_narrative 维度：通过 ## 关卡设计 命中，来源为 doc_other
      const content = report.dimensions.find((d) => d.id === 'content_narrative')!;
      expect(content.sections_by_doc?.[0].docId).toBe('doc_other');
    });

    it('M8: 同维度混合来源（## 命中 + 跨维度 ### 命中）合并到同一 docId 条目（T1 补充）', () => {
      // 场景：economy 维度同时从两类来源命中
      //   (1) doc_economy 的 ## 经济平衡（## 级命中）
      //   (2) doc_main 的 ### economy_balance 经济平衡（跨维度 ### 归集，因 doc_main 的父章节是 ## 系统设计）
      // 验证：economy 维度的 sections_by_doc 中 doc_economy 条目含 ## 章节标题，
      //       doc_main 条目含跨维度 ### 子章节标题（两类来源分别记录，不混入同一 docId）
      const mainDoc = {
        id: 'doc_main',
        title: '主GDD',
        content: `## 系统设计\n### core_systems 核心系统\n角色、战斗。\n\n### economy_balance 经济平衡\n简述：产出与消耗。`,
      };
      const economyDoc = {
        id: 'doc_economy',
        title: '经济系统',
        content: `## 经济平衡\n### economy_balance 经济平衡\n详细：产出战斗掉落，消耗装备升级。`,
      };

      const framework: DesignFramework = {
        dimensions: [
          {
            id: 'systems',
            name: '系统设计',
            required: true,
            doc_sections: ['系统设计'],
            key_questions: [
              { id: 'core_systems', question: '核心系统？', must_answer: true },
            ],
          },
          {
            id: 'economy',
            name: '经济系统',
            required: true,
            doc_sections: ['经济平衡', '经济系统'],
            key_questions: [
              { id: 'economy_balance', question: '经济平衡？', must_answer: true },
            ],
          },
        ],
        genre_keywords: {},
      };

      const report = parseMultiDocCoverage([mainDoc, economyDoc], framework);

      const economy = report.dimensions.find((d) => d.id === 'economy')!;
      expect(economy.sections_by_doc).toBeDefined();
      const sources = economy.sections_by_doc || [];

      // (1) doc_economy 通过 ## 经济平衡 命中，sections 含 "经济平衡"
      const econSource = sources.find((s) => s.docId === 'doc_economy');
      expect(econSource).toBeDefined();
      expect(econSource?.docTitle).toBe('经济系统');
      expect(econSource?.sections).toContain('经济平衡');
      // doc_economy 不应混入 doc_main 的跨维度 ### 来源
      expect(econSource?.sections).not.toContain('economy_balance 经济平衡');

      // (2) doc_main 通过跨维度 ### economy_balance 经济平衡 归集，sections 含子章节标题
      const mainSource = sources.find((s) => s.docId === 'doc_main');
      expect(mainSource).toBeDefined();
      expect(mainSource?.docTitle).toBe('主GDD');
      expect(mainSource?.sections).toContain('economy_balance 经济平衡');
      // doc_main 不应混入 doc_economy 的 ## 来源
      expect(mainSource?.sections).not.toContain('经济平衡');

      // 来源文档总数 = 2（两类来源分别记录，不合并）
      expect(sources).toHaveLength(2);
    });
  });
});
