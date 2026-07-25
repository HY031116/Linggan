/**
 * scripts/smoke-memory.ts
 *
 * 长期记忆系统端到端冒烟脚本（纯 Node + 真实 SQLite，不启动 Electron）。
 * 运行：npx tsx scripts/smoke-memory.ts
 *
 * 覆盖 13 条端到端路径（真实 DB，非 mock）：
 *   1) createMemory 项目级 design_decision
 *   2) createMemory preference 强制 project_id=NULL（服务层领域规则）
 *   3) createMemory 候选（verified_by_user=0）vs 已确认（=1）
 *   4) recallMemories 默认不召回候选（includeUnverified=false）
 *   5) recallMemories 召回后 use_count +1（反馈信号）
 *   6) buildMemoryContext 三层优先级注入（项目决策 > 跨项目偏好 > 项目教训）
 *   7) countMemoriesByConversation 防滥用计数
 *   8) save_memory 工具 Ask 模式被拦截（权限隔离）
 *   9) save_memory 工具 preference 强制跨项目（工具层领域规则）
 *  10) save_memory 工具单对话上限 5 次（防滥用）
 *  11) recall_memory 工具格式化输出（含类型标签、重要度）
 *  12) updateMemory 编辑后自动 verified_by_user=1
 *  13) buildContextMessages 端到端注入记忆到 system prompt
 *
 * 全部通过 => exit 0；任一失败 => exit 1
 */

import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import os from 'os';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.join(__dirname, '..');

process.chdir(projectRoot);

import { initDatabase, closeDatabase, query } from '../src/main/db.js';
import { setDataPath } from '../src/config/index.js';
import { createProject } from '../src/main/services/project.js';
import { createConversation } from '../src/main/services/conversation.js';
import {
  createMemory,
  getMemoryById,
  updateMemory,
  verifyMemory,
  deleteMemory,
  recallMemories,
  buildMemoryContext,
  countMemoriesByConversation,
  MAX_SAVE_PER_CONVERSATION,
  type AgentMemory,
} from '../src/services/memory.js';
import {
  registerBuiltinTools,
} from '../src/agents/builtin-tools.js';
import {
  resetTools,
  executeToolCall,
  getTool,
  READ_ONLY_TOOLS,
  WRITE_TOOLS,
  type AgentToolCall,
  type AgentContext,
} from '../src/agents/tools.js';
import { buildContextMessages } from '../src/main/ipc/chat-context.js';
import { getOrCreateConvState } from '../src/main/ipc/conversation-state.js';

type Assert = (cond: unknown, msg: string) => void;

interface Case {
  name: string;
  run: (assert: Assert) => Promise<void> | void;
}

const makeTempDataDir = () => {
  const tmpDir = path.join(os.tmpdir(), `linggan-mem-smoke-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  return tmpDir;
};

const makeToolCall = (name: string, args: Record<string, unknown>): AgentToolCall => ({
  id: `call_${name}_${Math.random().toString(36).slice(2, 8)}`,
  name,
  arguments: args,
});

const makeContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  permissionMode: 'edit',
  conversationId: 'conv_test',
  ...overrides,
});

const cases: Case[] = [
  {
    name: '1) createMemory 项目级 design_decision',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('测试项目');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;

        const mem = createMemory({
          projectId: project.id,
          type: 'design_decision',
          content: '战斗系统采用回合制',
          importance: 4,
          verifiedByUser: false,
          tags: ['战斗'],
        });
        assert(mem !== null, 'createMemory 应返回非 null');
        assert(mem?.id.startsWith('mem_'), `id 应以 mem_ 开头，实际 ${mem?.id}`);
        assert(mem?.project_id === project.id, 'project_id 应为传入的项目 id');
        assert(mem?.type === 'design_decision', 'type 应为 design_decision');
        assert(mem?.verified_by_user === 0, 'Agent 保存应为候选（verified_by_user=0）');
        assert(mem?.importance === 4, 'importance 应为 4');
        assert(mem?.tags.length === 1 && mem.tags[0] === '战斗', 'tags 应为 ["战斗"]');

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
  {
    name: '2) createMemory preference 强制 project_id=NULL（服务层领域规则）',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('偏好测试项目');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;

        // 即使传了 projectId，preference 也应强制为 null
        const mem = createMemory({
          projectId: project.id,
          type: 'preference',
          content: '用户偏好简洁文档',
          verifiedByUser: true,
        });
        assert(mem !== null, 'createMemory preference 应成功');
        assert(mem?.project_id === null, `preference project_id 应强制为 null，实际 ${mem?.project_id}`);

        // 验证 DB 中也是 NULL
        const row = query<{ project_id: string | null }>(
          'SELECT project_id FROM agent_memories WHERE id = ?',
          [mem!.id],
        );
        assert(row.length === 1, 'DB 应能查到记录');
        assert(row[0].project_id === null, `DB 中 project_id 应为 NULL，实际 ${row[0].project_id}`);

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
  {
    name: '3) createMemory 候选 vs 已确认（verified_by_user 双态）',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('双态测试项目');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;

        // Agent 保存：候选
        const candidate = createMemory({
          projectId: project.id,
          type: 'design_decision',
          content: '候选决策',
          verifiedByUser: false,
        });
        assert(candidate?.verified_by_user === 0, 'Agent 保存应为候选（0）');

        // 用户手动新增：已确认
        const confirmed = createMemory({
          projectId: project.id,
          type: 'design_decision',
          content: '已确认决策',
          verifiedByUser: true,
        });
        assert(confirmed?.verified_by_user === 1, '用户手动新增应已确认（1）');

        // importance 默认值：Agent=3，用户=4
        assert(candidate?.importance === 3, 'Agent 保存默认 importance 应为 3');
        assert(confirmed?.importance === 4, '用户手动新增默认 importance 应为 4');

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
  {
    name: '4) recallMemories 默认不召回候选（includeUnverified=false）',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('召回过滤测试');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;

        // 1 候选 + 1 已确认
        createMemory({
          projectId: project.id,
          type: 'design_decision',
          content: '候选决策',
          verifiedByUser: false,
        });
        createMemory({
          projectId: project.id,
          type: 'design_decision',
          content: '已确认决策',
          verifiedByUser: true,
        });

        // 默认只召回已确认
        const result = recallMemories({ projectId: project.id });
        assert(
          result.memories.length === 1,
          `默认应只召回 1 条已确认，实际 ${result.memories.length}`,
        );
        assert(result.memories[0].content === '已确认决策', '召回的应是已确认的那条');

        // includeUnverified=true 召回全部
        const all = recallMemories({ projectId: project.id, includeUnverified: true });
        assert(all.memories.length === 2, `includeUnverified=true 应召回 2 条，实际 ${all.memories.length}`);

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
  {
    name: '5) recallMemories 召回后 use_count +1（反馈信号）',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('反馈信号测试');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;

        const mem = createMemory({
          projectId: project.id,
          type: 'design_decision',
          content: '待召回的决策',
          verifiedByUser: true,
        });
        assert(mem?.use_count === 0, '初始 use_count 应为 0');

        // 召回一次
        recallMemories({ projectId: project.id });
        const after1 = getMemoryById(mem!.id);
        assert(after1?.use_count === 1, `召回后 use_count 应为 1，实际 ${after1?.use_count}`);
        assert(after1?.last_used_at !== null, 'last_used_at 应被更新为非 null');

        // 召回第二次
        recallMemories({ projectId: project.id });
        const after2 = getMemoryById(mem!.id);
        assert(after2?.use_count === 2, `二次召回后 use_count 应为 2，实际 ${after2?.use_count}`);

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
  {
    name: '6) buildMemoryContext 三层优先级注入',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('三层注入测试');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;

        // 三层各 1 条
        createMemory({
          projectId: project.id,
          type: 'design_decision',
          content: '战斗采用回合制',
          verifiedByUser: true,
        });
        createMemory({
          projectId: null,
          type: 'preference',
          content: '偏好简洁文档',
          verifiedByUser: true,
        });
        createMemory({
          projectId: project.id,
          type: 'lesson',
          content: '避免实时战斗平衡崩盘',
          verifiedByUser: true,
        });

        const ctx = buildMemoryContext(project.id);
        assert(ctx !== '', 'buildMemoryContext 应返回非空字符串');
        assert(ctx.includes('用户记忆与项目背景'), '应包含标题"用户记忆与项目背景"');
        assert(ctx.includes('参考背景，非硬约束'), '应标注"参考背景，非硬约束"');
        assert(ctx.includes('战斗采用回合制'), '应包含项目决策');
        assert(ctx.includes('偏好简洁文档'), '应包含跨项目偏好');
        assert(ctx.includes('避免实时战斗平衡崩盘'), '应包含项目教训');
        assert(ctx.includes('[设计决策]'), '应含类型标签[设计决策]');
        assert(ctx.includes('[用户偏好]'), '应含类型标签[用户偏好]');
        assert(ctx.includes('[历史教训]'), '应含类型标签[历史教训]');

        // projectId=null 应返回空字符串（无项目级记忆）
        const emptyCtx = buildMemoryContext(null);
        assert(emptyCtx === '', 'projectId=null 应返回空字符串');

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
  {
    name: '7) countMemoriesByConversation 防滥用计数',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('防滥用计数测试');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;

        const convId = 'conv_anti_abuse_test';
        assert(countMemoriesByConversation(convId) === 0, '初始应为 0');

        // 保存 3 条
        for (let i = 0; i < 3; i++) {
          createMemory({
            projectId: project.id,
            type: 'design_decision',
            content: `决策 ${i}`,
            sourceConversationId: convId,
            verifiedByUser: false,
          });
        }
        assert(
          countMemoriesByConversation(convId) === 3,
          `保存 3 条后应计数 3，实际 ${countMemoriesByConversation(convId)}`,
        );
        assert(MAX_SAVE_PER_CONVERSATION === 5, '常量应为 5');

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
  {
    name: '8) save_memory 工具 Ask 模式被拦截（权限隔离）',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('权限隔离测试');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;

        resetTools();
        registerBuiltinTools();

        // 确认工具注册
        assert(getTool('save_memory') !== undefined, 'save_memory 工具应已注册');
        assert(WRITE_TOOLS.includes('save_memory'), '应归入 WRITE_TOOLS');
        assert(!READ_ONLY_TOOLS.includes('save_memory'), '不应归入 READ_ONLY_TOOLS');

        // Ask 模式应被拦截
        const askResult = await executeToolCall(
          makeToolCall('save_memory', { type: 'design_decision', content: 'test' }),
          makeContext({ projectId: project.id, permissionMode: 'ask' }),
        );
        assert(askResult.success === false, 'Ask 模式应返回 success=false');
        assert(
          (askResult.content || '').includes('权限不足'),
          `content 应含"权限不足"，实际：${askResult.content}`,
        );

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
  {
    name: '9) save_memory 工具 preference 强制跨项目（工具层领域规则）',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('preference 跨项目测试');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;

        resetTools();
        registerBuiltinTools();

        // 即使 context.projectId 存在，preference 也应强制 project_id=NULL
        const result = await executeToolCall(
          makeToolCall('save_memory', { type: 'preference', content: '偏好简洁文档' }),
          makeContext({ projectId: project.id, permissionMode: 'edit' }),
        );
        assert(result.success === true, `save_memory preference 应成功，error：${result.error}`);

        // 验证 DB 中 project_id 为 NULL
        const rows = query<{ project_id: string | null }>(
          "SELECT project_id FROM agent_memories WHERE type = 'preference'",
        );
        assert(rows.length === 1, `应有 1 条 preference 记录，实际 ${rows.length}`);
        assert(
          rows[0].project_id === null,
          `preference project_id 应为 NULL，实际 ${rows[0].project_id}`,
        );

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
  {
    name: '10) save_memory 工具单对话上限 5 次（防滥用）',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('防滥用上限测试');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;
        const convId = 'conv_limit_test';

        resetTools();
        registerBuiltinTools();

        // 保存 5 条（应全部成功）
        for (let i = 0; i < 5; i++) {
          const r = await executeToolCall(
            makeToolCall('save_memory', { type: 'design_decision', content: `决策 ${i}` }),
            makeContext({ projectId: project.id, permissionMode: 'edit', conversationId: convId }),
          );
          assert(r.success === true, `第 ${i + 1} 次保存应成功，error：${r.error}`);
        }

        // 第 6 次应被拦截
        const r6 = await executeToolCall(
          makeToolCall('save_memory', { type: 'design_decision', content: '第 6 次' }),
          makeContext({ projectId: project.id, permissionMode: 'edit', conversationId: convId }),
        );
        assert(r6.success === false, '第 6 次保存应被拦截');
        assert(
          (r6.error || '').includes('上限'),
          `error 应含"上限"，实际：${r6.error}`,
        );

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
  {
    name: '11) recall_memory 工具格式化输出（含类型标签、重要度）',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('recall 工具测试');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;

        // 准备数据
        createMemory({
          projectId: project.id,
          type: 'design_decision',
          content: '战斗采用回合制',
          importance: 5,
          verifiedByUser: true,
          tags: ['战斗'],
        });
        createMemory({
          projectId: null,
          type: 'preference',
          content: '偏好简洁文档',
          importance: 4,
          verifiedByUser: true,
        });

        resetTools();
        registerBuiltinTools();

        // Ask 模式也能调用 recall_memory（READ_ONLY）
        const askResult = await executeToolCall(
          makeToolCall('recall_memory', {}),
          makeContext({ projectId: project.id, permissionMode: 'ask' }),
        );
        assert(askResult.success === true, `Ask 模式应能调用 recall_memory，error：${askResult.error}`);
        assert(
          (askResult.content || '').includes('战斗采用回合制'),
          `输出应含项目决策，实际：${askResult.content?.substring(0, 200)}`,
        );
        assert(
          (askResult.content || '').includes('偏好简洁文档'),
          '输出应含跨项目偏好',
        );

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
  {
    name: '12) updateMemory 编辑后自动 verified_by_user=1',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('编辑自动确认测试');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;

        // Agent 保存候选
        const mem = createMemory({
          projectId: project.id,
          type: 'design_decision',
          content: '原始决策',
          verifiedByUser: false,
        });
        assert(mem?.verified_by_user === 0, '初始应为候选（0）');

        // 用户编辑
        const updated = updateMemory(mem!.id, { content: '编辑后的决策', importance: 5 });
        assert(updated !== null, 'updateMemory 应返回非 null');
        assert(updated?.verified_by_user === 1, '编辑后应自动标记已确认（1）');
        assert(updated?.content === '编辑后的决策', '内容应已更新');
        assert(updated?.importance === 5, 'importance 应已更新为 5');

        // verifyMemory / deleteMemory
        const candidate2 = createMemory({
          projectId: project.id,
          type: 'lesson',
          content: '待审核的教训',
          verifiedByUser: false,
        });
        const verified = verifyMemory(candidate2!.id);
        assert(verified?.verified_by_user === 1, 'verifyMemory 后应为 1');

        const ok = deleteMemory(candidate2!.id);
        assert(ok === true, 'deleteMemory 应返回 true');
        assert(getMemoryById(candidate2!.id) === null, '删除后应查不到');

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
  {
    name: '13) buildContextMessages 端到端注入记忆到 system prompt',
    run: (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      return initDatabase().then(async () => {
        const _r = createProject('系统 prompt 注入测试');
        assert(_r.ok, `createProject 应成功: ${_r.error || ''}`);
        const project = _r.project;

        // 准备记忆
        createMemory({
          projectId: project.id,
          type: 'design_decision',
          content: '战斗采用回合制',
          verifiedByUser: true,
        });
        createMemory({
          projectId: null,
          type: 'preference',
          content: '偏好简洁文档',
          verifiedByUser: true,
        });

        // 创建对话状态
        const conv = createConversation(project.id, '注入测试对话');
        getOrCreateConvState(conv.id, project.id, { role: 'system', content: 'test' });

        // 构建 system prompt
        const messages = buildContextMessages(
          {
            id: conv.id,
            project_id: project.id,
            permissionMode: 'edit',
            messages: [],
            guideState: null,
            guideMode: null,
            templateId: null,
            attachedDocIds: [],
            abortController: null,
            lastCreatedDocId: null,
            lastUpdatedDocIds: [],
            recentToolResults: [],
          },
          project.id,
          undefined,
        );

        assert(messages.length > 0, '应返回非空 messages');
        const systemContent = String(messages[0].content);
        assert(
          systemContent.includes('用户记忆与项目背景'),
          `system prompt 应含"用户记忆与项目背景"，实际前 500 字：${systemContent.substring(0, 500)}`,
        );
        assert(
          systemContent.includes('战斗采用回合制'),
          'system prompt 应含项目决策内容',
        );
        assert(
          systemContent.includes('偏好简洁文档'),
          'system prompt 应含跨项目偏好内容',
        );
        assert(
          systemContent.includes('参考背景，非硬约束'),
          'system prompt 应标注"参考背景，非硬约束"',
        );

        closeDatabase();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
    },
  },
];

// ============ 运行器 ============

const run = async () => {
  console.log(`\n🧪 长期记忆系统端到端冒烟测试（${cases.length} 条）\n`);

  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  for (const c of cases) {
    const assert: Assert = (cond, msg) => {
      if (!cond) {
        throw new Error(msg);
      }
    };

    try {
      await c.run(assert);
      passed++;
      console.log(`  ✓ ${c.name}`);
    } catch (e) {
      failed++;
      const errMsg = e instanceof Error ? e.message : String(e);
      failures.push(`${c.name}: ${errMsg}`);
      console.log(`  ✗ ${c.name}`);
      console.log(`      → ${errMsg}`);
    }
  }

  console.log(`\n${'='.repeat(60)}`);
  console.log(`结果：${passed} 通过 / ${failed} 失败 / ${cases.length} 总计`);

  if (failed > 0) {
    console.log(`\n失败详情：`);
    for (const f of failures) {
      console.log(`  - ${f}`);
    }
    process.exit(1);
  } else {
    console.log(`\n✅ 全部通过`);
    process.exit(0);
  }
};

run().catch((e) => {
  console.error('运行器异常：', e);
  process.exit(1);
});
