/**
 * scripts/smoke-chat.ts
 *
 * 新架构（Ask/Edit双模式+统一Agent）的最小端到端冒烟脚本（纯 Node，不启动 Electron）。
 * 运行：npx tsx scripts/smoke-chat.ts
 *
 * 覆盖 6 条最高风险路径：
 *   1) parseGddCommand：/gdd 命令解析正确
 *   2) 工具系统：内置工具正确注册，read/write工具集正确
 *   3) 工具Schema过滤：allowedTools参数正确过滤工具
 *   4) 数据库初始化：可以正常初始化并创建项目
 *   5) 文档CRUD：createDocument/getDocumentById/updateDocument/readDocumentContent工作正常
 *   6) 版本快照：createDocument创建初始版本，updateDocument保留版本历史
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

import { parseGddCommand } from '../src/main/ipc/chat-gdd.js';
import { registerBuiltinTools } from '../src/agents/builtin-tools.js';
import { getAllTools, toolsToFunctionSchema, resetTools, READ_ONLY_TOOLS, WRITE_TOOLS } from '../src/agents/tools.js';
import { initDatabase, closeDatabase, query } from '../src/main/db.js';
import { setDataPath } from '../src/config/index.js';
import { createProject } from '../src/main/services/project.js';
import { createConversation } from '../src/main/services/conversation.js';
import { createDocument, getDocumentById, updateDocument, readDocumentContent, getDocumentVersions } from '../src/main/services/document.js';
import { initSkillRegistry, listSkills, createSkill, getSkillContent, deleteSkill, setDefaultAttached, setConversationSkills, getConversationSkillIds, resolveForConversation } from '../src/agents/skills/skill-registry.js';

type Assert = (cond: unknown, msg: string) => void;

interface Case {
  name: string;
  run: (assert: Assert) => Promise<void> | void;
}

const makeTempDataDir = () => {
  const tmpDir = path.join(os.tmpdir(), `linggan-smoke-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  return tmpDir;
};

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
    name: '内置工具注册：只读工具 + 写工具完整',
    run: (assert) => {
      resetTools();
      registerBuiltinTools();

      const allTools = getAllTools();
      assert(allTools.length >= 5, `应注册至少5个内置工具，实际${allTools.length}个`);

      const toolNames = new Set(allTools.map(t => t.definition.name));
      for (const name of READ_ONLY_TOOLS) {
        assert(toolNames.has(name), `只读工具 ${name} 应已注册`);
      }
      for (const name of WRITE_TOOLS) {
        assert(toolNames.has(name), `写工具 ${name} 应已注册`);
      }

      assert(toolNames.has('search_docs'), 'search_docs 是核心只读工具');
      assert(toolNames.has('get_document'), 'get_document 是核心只读工具');
      assert(toolNames.has('create_document'), 'create_document 是核心写工具');
      assert(toolNames.has('update_document'), 'update_document 是核心写工具');
    },
  },
  {
    name: '工具Schema过滤：allowedTools正确控制可见工具',
    run: (assert) => {
      resetTools();
      registerBuiltinTools();

      const askSchema = toolsToFunctionSchema(READ_ONLY_TOOLS);
      const askToolNames = new Set(askSchema.map(s => s.function.name));
      assert(askToolNames.has('search_docs'), 'Ask模式应有search_docs');
      assert(askToolNames.has('get_document'), 'Ask模式应有get_document');
      assert(!askToolNames.has('create_document'), 'Ask模式不应有create_document写工具');
      assert(!askToolNames.has('update_document'), 'Ask模式不应有update_document写工具');

      const editSchema = toolsToFunctionSchema(WRITE_TOOLS);
      const editToolNames = new Set(editSchema.map(s => s.function.name));
      assert(editToolNames.has('search_docs'), 'Edit模式应有search_docs');
      assert(editToolNames.has('get_document'), 'Edit模式应有get_document');
      assert(editToolNames.has('create_document'), 'Edit模式应有create_document');
      assert(editToolNames.has('update_document'), 'Edit模式应有update_document');
    },
  },
  {
    name: '数据库初始化 + 项目创建',
    run: async (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      await initDatabase();

      const project = createProject('冒烟测试项目');
      assert(project && project.id, 'createProject应返回项目对象和ID');
      assert(project.name === '冒烟测试项目', '项目名称应正确');
      assert(project.id.startsWith('proj_'), '项目ID应以proj_前缀开头');

      closeDatabase();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  },
  {
    name: '文档CRUD + 版本快照验证',
    run: async (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      await initDatabase();

      const project = createProject('文档CRUD测试');
      assert(project, 'createProject应成功');

      const doc = createDocument(project.id, '测试文档', '# 初始内容\n\n这是第一版。', '', false, false);
      assert(doc && doc.id, 'createDocument应返回文档');
      assert(doc.id.startsWith('doc_'), '文档ID应以doc_前缀开头');
      assert(doc.word_count > 0, '新文档应有字数统计');

      const versions1 = getDocumentVersions(doc.id);
      assert(versions1.length >= 1, 'createDocument应创建初始版本快照（至少1个版本）');
      assert(versions1[0].reason === 'create', '初始版本reason应为create');

      const content1 = readDocumentContent(doc.id);
      assert(content1 && content1.includes('初始内容'), '应能读取到初始内容');

      const updated = updateDocument(doc.id, '测试文档（修改后）', '# 修改后的内容\n\n这是第二版内容，更多文字。', false, 'ai_edit');
      assert(updated !== null, 'updateDocument应返回非null（versionId或\"no_change\"）表示成功');

      const docAfter = getDocumentById(doc.id);
      assert(docAfter && docAfter.title === '测试文档（修改后）', '标题应被更新');

      const versions2 = getDocumentVersions(doc.id);
      assert(versions2.length >= 2, `updateDocument应新增版本快照，应有>=2个版本，实际${versions2.length}个`);
      assert(versions2[0].reason === 'ai_edit', `新版本reason应为ai_edit，实际是${versions2[0].reason}`);

      const content2 = readDocumentContent(doc.id);
      assert(content2 && content2.includes('修改后的内容'), '应能读取到修改后的内容');

      closeDatabase();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  },
  {
    name: 'create_document skipSnapshot=false 验证（初始版本必须存在）',
    run: async (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      await initDatabase();

      const project = createProject('快照测试');
      assert(project, 'createProject应成功');
      const doc = createDocument(project.id, '快照验证文档', '# 内容', '', false, false);

      const versions = getDocumentVersions(doc.id);
      assert(versions.length >= 1, 'skipSnapshot=false时必须有初始版本');
      assert(versions[0].reason === 'create', '初始版本reason=create');

      closeDatabase();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  },
  {
    name: 'update_document 只改标题不改内容（重命名）',
    run: async (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      await initDatabase();

      const project = createProject('重命名测试');
      assert(project, 'createProject应成功');
      const doc = createDocument(project.id, '原标题', '# 文档内容', '', false, false);
      assert(doc, 'createDocument应成功');

      const originalContent = readDocumentContent(doc.id);
      const versionsBefore = getDocumentVersions(doc.id);
      assert(versionsBefore.length === 1, `初始应有1个版本，实际${versionsBefore.length}`);

      const ok = updateDocument(doc.id, '新标题', undefined, false, 'ai_edit');
      assert(ok !== null, 'updateDocument不传content应成功（返回非null）');

      const renamedDoc = getDocumentById(doc.id);
      assert(renamedDoc && renamedDoc.title === '新标题', '标题应被更新为"新标题"');

      const contentAfter = readDocumentContent(doc.id);
      assert(contentAfter === originalContent, '内容应保持不变');

      const versionsAfter = getDocumentVersions(doc.id);
      assert(versionsAfter.length === 2, `重命名后应新增版本快照（共2个），实际${versionsAfter.length}`);
      assert(versionsAfter[0].reason === 'ai_edit', '新版本reason应为ai_edit');

      closeDatabase();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  },
  {
    name: 'Skill 系统：创建 + 列表 + 内容加载',
    run: async (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      await initDatabase();
      initSkillRegistry();

      // 初始无 skill
      let skills = listSkills();
      assert(skills.length === 0, `初始应无 skill，实际 ${skills.length} 个`);

      // 创建 skill
      const created = createSkill(
        'Roguelike 品类包',
        '生成/迭代 Roguelike 游戏的 GDD',
        '# 指令\n当用户在生成 Roguelike GDD 时遵循以下约束：\n1. 房间循环包含探索—战斗—资源—回溯四阶段',
      );
      assert(created.id, 'createSkill 应返回 id');
      assert(created.meta.name === 'Roguelike 品类包', 'skill 名称应正确');

      // 列表应有 1 个
      skills = listSkills();
      assert(skills.length === 1, `创建后应有 1 个 skill，实际 ${skills.length}`);
      assert(skills[0].id === created.id, '列表中的 skill id 应匹配');
      assert(skills[0].containsScripts === false, '无脚本的 skill containsScripts 应为 false');

      // 内容加载
      const skill = getSkillContent(created.id);
      assert(skill !== null, 'getSkillContent 应返回非 null');
      assert(skill!.content.includes('房间循环'), '内容应包含指令正文');
      assert(skill!.source === 'user-created', '无 author 的 skill 应标记为 user-created');

      closeDatabase();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  },
  {
    name: 'Skill 系统：默认挂接 + 对话级挂接不变式',
    run: async (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      await initDatabase();
      initSkillRegistry();

      // 创建两个 skill
      const skillA = createSkill('技能A', '描述A', '# 指令A');
      const skillB = createSkill('技能B', '描述B', '# 指令B');

      // 设置 skillA 为默认挂接
      const updated = setDefaultAttached(skillA.id, true);
      assert(updated !== null, 'setDefaultAttached 应返回 meta');
      assert(updated!.defaultAttached === true, 'skillA 的 defaultAttached 应为 true');

      // 验证 DB 记录
      const defaultIds = query<{ id: string }>('SELECT id FROM skills WHERE default_attached = 1');
      assert(defaultIds.length === 1, `应有 1 个默认挂接 skill，实际 ${defaultIds.length}`);
      assert(defaultIds[0].id === skillA.id, '默认挂接的 skill id 应为 skillA');

      // 创建真实 conversation 以满足 conversation_skills 外键约束
      const project = createProject('skill挂接测试');
      const conv = createConversation(project.id, '测试对话');

      // 对话级挂接
      setConversationSkills(conv.id, [skillA.id, skillB.id]);
      const convSkills = getConversationSkillIds(conv.id);
      assert(convSkills.length === 2, `对话应挂接 2 个 skill，实际 ${convSkills.length}`);

      // resolveForConversation 应返回正确内容
      const resolved = resolveForConversation(conv.id, [skillA.id, skillB.id]);
      assert(resolved.length === 2, `resolveForConversation 应返回 2 个 skill，实际 ${resolved.length}`);
      assert(resolved[0].content.includes('指令A') || resolved[1].content.includes('指令A'), '应包含技能A内容');

      // 无对话级挂接时使用默认挂接集
      const defaultResolved = resolveForConversation(undefined, undefined);
      assert(defaultResolved.length === 1, `无挂接时应返回默认挂接集（1个），实际 ${defaultResolved.length}`);
      assert(defaultResolved[0].id === skillA.id, '默认挂接应为 skillA');

      closeDatabase();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  },
  {
    name: 'Skill 系统：删除 + 惰性扫描一致性',
    run: async (assert) => {
      const tmpDir = makeTempDataDir();
      setDataPath(tmpDir);
      await initDatabase();
      initSkillRegistry();

      const created = createSkill('待删除技能', '描述', '# 内容');
      assert(listSkills().length === 1, '创建后应有 1 个 skill');

      deleteSkill(created.id);
      const skills = listSkills();
      assert(skills.length === 0, `删除后应有 0 个 skill，实际 ${skills.length}`);

      // 验证 DB 中也已删除
      const dbRows = query<{ id: string }>('SELECT id FROM skills');
      assert(dbRows.length === 0, `DB 中应无 skill 记录，实际 ${dbRows.length} 条`);

      closeDatabase();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  },
];

const main = async () => {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  console.log('Running smoke tests for Linggan (Ask/Edit unified agent architecture)...\n');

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
