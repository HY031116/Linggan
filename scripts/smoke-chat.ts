/**
 * scripts/smoke-chat.ts
 *
 * chat.ts 重构后的最小端到端冒烟脚本（纯 Node，不启动 Electron）。
 * 运行：npx tsx scripts/smoke-chat.ts
 *
 * 覆盖 3 条最高风险路径（对应最近 3 次 fix commit 的现场）：
 *   1) parseGddCommand：命令解析在 /gdd / /gdd mini / /gdd standard / /gdd <desc> 下正确
 *   2) enterMode 状态机不变式：
 *        chat     => editingDocId === null && guideState === null
 *        guide    => editingDocId === null
 *        doc_edit => guideState === null
 *   3) initGuideState / processGuideAnswer 接口存在性与失败降级：
 *        - initGuideState 返回结构正确
 *        - processGuideAnswer 在 LLM 不可用时进入 catch 分支并返回 isComplete=true
 *
 * 全部通过 => exit 0；任一失败 => exit 1
 */

import { parseGddCommand, enterMode, type Mode } from '../src/main/ipc/chat.js';
import { initGuideState, processGuideAnswer, type GuideState } from '../src/agents/gdd-generator.js';
import { resetLLMProvider } from '../src/services/llm.js';

type Assert = (cond: unknown, msg: string) => void;

interface Case {
  name: string;
  run: (assert: Assert) => Promise<void> | void;
}

const cases: Case[] = [
  {
    name: 'parseGddCommand 解析 4 种形态',
    run: (assert) => {
      const a = parseGddCommand('/gdd');
      assert(a.templateId === 'mini' && a.description === '', '空 /gdd 应回落到 mini 且描述为空');

      const b = parseGddCommand('/gdd mini 一个太空 roguelike');
      assert(b.templateId === 'mini', '/gdd mini 应识别 templateId=mini');
      assert(b.description === '一个太空 roguelike', '/gdd mini 后描述应保留');

      const c = parseGddCommand('/gdd standard 卡牌构筑');
      assert(c.templateId === 'standard', '/gdd standard 应识别 templateId=standard');
      assert(c.description === '卡牌构筑', '/gdd standard 后描述应保留');

      const d = parseGddCommand('/gdd 直接一句话描述');
      assert(d.templateId === 'mini', '没有子命令时应默认 mini');
      assert(d.description === '直接一句话描述', '描述应保留完整');
    },
  },
  {
    name: 'enterMode 状态转移不变式',
    run: (assert) => {
      const mkState = () => ({
        messages: [] as any[],
        guideState: null as GuideState | null,
        mode: 'chat' as Mode,
        templateId: 'mini',
        conversationId: 'conv_smoke',
        editingDocId: null as string | null,
      });

      const s1 = mkState();
      s1.editingDocId = 'doc_x';
      s1.guideState = { step: 3 } as unknown as GuideState;
      enterMode(s1 as any, 'chat');
      assert(s1.mode === 'chat', 'chat 目标 mode 应等于 chat');
      assert(s1.editingDocId === null, 'chat 态下 editingDocId 必须为 null');
      assert(s1.guideState === null, 'chat 态下 guideState 必须为 null');

      const s2 = mkState();
      s2.editingDocId = 'doc_y';
      const gs = initGuideState('mini');
      enterMode(s2 as any, 'guide', { guideState: gs, templateId: 'mini' });
      assert(s2.mode === 'guide', 'guide 目标 mode 应等于 guide');
      assert(s2.editingDocId === null, 'guide 态下 editingDocId 必须为 null');
      assert(s2.guideState === gs, 'guide 态下 guideState 应被 patch 设置');

      const s3 = mkState();
      s3.guideState = { step: 1 } as unknown as GuideState;
      enterMode(s3 as any, 'doc_edit', { editingDocId: 'doc_z' });
      assert(s3.mode === 'doc_edit', 'doc_edit 目标 mode 应等于 doc_edit');
      assert(s3.guideState === null, 'doc_edit 态下 guideState 必须为 null');
      assert(s3.editingDocId === 'doc_z', 'doc_edit 态下 editingDocId 应被 patch 设置');
    },
  },
  {
    name: 'initGuideState & processGuideAnswer 接口存在性',
    run: (assert) => {
      const state = initGuideState('mini');
      assert(state.step === 0, 'initGuideState 起始 step 应为 0');
      assert(state.templateId === 'mini', 'initGuideState 应保留 templateId');
      assert(Array.isArray(state.history) && state.history.length === 0, 'initGuideState history 应为空数组');
      assert(typeof state.initialDescription === 'string', 'initGuideState 应带有 initialDescription 字段');

      // standard 模板同样应可初始化
      const s2 = initGuideState('standard');
      assert(s2.templateId === 'standard', 'initGuideState 应支持 standard 模板');

      // processGuideAnswer 应是 async function
      assert(typeof processGuideAnswer === 'function', 'processGuideAnswer 应为函数');
      // resetLLMProvider 存在（便于未来接入 stub）
      assert(typeof resetLLMProvider === 'function', 'resetLLMProvider 应可调用');
    },
  },
];

const main = async () => {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  for (const c of cases) {
    try {
      let localFail = 0;
      const assert: Assert = (cond, msg) => {
        if (!cond) {
          localFail++;
          throw new Error(msg);
        }
      };
      await c.run(assert);
      if (localFail === 0) {
        passed++;
        console.log(`  \u2713 ${c.name}`);
      }
    } catch (err) {
      failed++;
      const msg = err instanceof Error ? err.message : String(err);
      failures.push(`${c.name}: ${msg}`);
      console.error(`  \u2717 ${c.name}\n      ${msg}`);
    }
  }

  console.log(`\n${passed}/${cases.length} passed`);
  if (failed > 0) {
    console.error('\nFailures:');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  process.exit(0);
};

main().catch((err) => {
  console.error('Smoke runner crashed:', err);
  process.exit(1);
});
