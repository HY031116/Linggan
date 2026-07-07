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

import { parseGddCommand } from '../src/main/ipc/chat.js';
import { registerBuiltinTools, READ_ONLY_TOOLS, WRITE_TOOLS } from '../src/agents/builtin-tools.js';
import { getAllTools, toolsToFunctionSchema, resetTools } from '../src/agents/tools.js';
import { initDatabase, closeDatabase } from '../src/main/db.js';
import { setDataPath } from '../src/config/index.js';
import { createProject } from '../src/main/services/project.js';
import { createDocument, getDocumentById, updateDocument, readDocumentContent, getDocumentVersions } from '../src/main/services/document.js';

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
