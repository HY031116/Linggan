import { initDatabase } from './db/index.js';
import { getTemplateById, renderTemplate, getAllTemplates } from './services/template.js';
import { createProject, getAllProjects, getProjectByName, deleteProject } from './services/project.js';
import { createDocument, getProjectDocuments, readDocumentContent, getDocumentById } from './services/document.js';
import { getConfig } from './config/index.js';

const TEST_PROJECT_NAME = 'Demo测试项目-星际卡牌';

const section = (title: string) => {
  console.log('\n' + '='.repeat(60));
  console.log(`  ${title}`);
  console.log('='.repeat(60));
};

const pass = (msg: string) => console.log(`  ✅ ${msg}`);
const fail = (msg: string) => console.log(`  ❌ ${msg}`);
const info = (msg: string) => console.log(`  ℹ️  ${msg}`);

const runTests = async () => {
  console.log('\n🧪 灵感 Linggan Demo 测试套件');
  console.log('='.repeat(60));

  let passed = 0;
  let failed = 0;

  // ============== 1. 数据库 ==============
  section('1. 数据库初始化');

  try {
    await initDatabase();
    pass('数据库初始化成功');
    passed++;
  } catch (e: any) {
    fail(`数据库初始化失败: ${e.message}`);
    failed++;
    return;
  }

  // ============== 2. 模板系统 ==============
  section('2. GDD 模板系统');

  try {
    const templates = getAllTemplates();
    pass(`加载了 ${templates.length} 个模板`);
    passed++;

    for (const t of templates) {
      info(`  - ${t.id}: ${t.name}`);
    }

    const miniTemplate = getTemplateById('mini');
    if (miniTemplate) {
      pass('迷你版模板加载成功');
      passed++;
    } else {
      fail('迷你版模板未找到');
      failed++;
    }

    const standardTemplate = getTemplateById('standard');
    if (standardTemplate) {
      pass('标准版模板加载成功');
      passed++;
    } else {
      fail('标准版模板未找到');
      failed++;
    }

    const testData = {
      game_name: '星际远征',
      code_name: 'StarVoyage',
      one_liner: '一款太空探索卡牌Roguelike游戏',
      selling_point_1: '1000+ 卡牌自由组合',
      selling_point_2: '程序化生成星系探索',
      selling_point_3: '深度剧情分支系统',
      game_type: '卡牌 Roguelike',
      target_platform: 'PC / iOS / Android',
      target_users: '25-35岁核心玩家',
      competitors: '杀戮尖塔、月圆之夜',
      core_loop: '探索星系 -> 收集卡牌 -> 构筑卡组 -> 战斗 -> 升级',
      game_flow: '主菜单 -> 星图选择 -> 星球探索 -> 战斗/事件 -> 结算 -> 返回星图',
      key_mechanics: '能量系统、阵营系统、遗物系统',
      character_system: '3个可选职业，每个职业有独特技能树',
      progression_system: '账号等级、卡牌解锁、成就系统',
      combat_system: '回合制卡牌战斗，能量-费用体系',
      economy_system: '星币、暗物质、声望三种货币',
      social_system: '好友系统、排行榜、公会',
      art_style: '科幻像素风格，霓虹色调',
      music_style: '电子合成器配乐，营造太空氛围',
      business_model: '买断制 + DLC',
      payment_points: '本体售价、皮肤DLC、原声音乐集',
      engine_choice: 'Unity',
    };

    const rendered = renderTemplate('mini', testData);
    if (rendered && rendered.length > 500) {
      pass(`模板渲染成功 (${rendered.length} 字符)`);
      passed++;

      if (rendered.includes('星际远征')) {
        pass('渲染内容包含游戏名称');
        passed++;
      }
      if (rendered.includes('卡牌 Roguelike')) {
        pass('渲染内容包含游戏类型');
        passed++;
      }

      info('渲染内容预览（前300字）:');
      console.log('  ' + rendered.substring(0, 300).replace(/\n/g, '\n  ') + '...');
    } else {
      fail('模板渲染失败或内容过短');
      failed++;
    }
  } catch (e: any) {
    fail(`模板系统测试失败: ${e.message}`);
    failed++;
  }

  // ============== 3. 项目管理 ==============
  section('3. 项目管理');

  let testProjectId: string | null = null;

  try {
    const existing = getProjectByName(TEST_PROJECT_NAME);
    if (existing) {
      deleteProject(existing.id);
      info('已清理旧测试项目');
    }

    const project = createProject(TEST_PROJECT_NAME, 'Demo测试用项目，用于验证系统功能');
    if (project) {
      testProjectId = project.id;
      pass(`项目创建成功: ${project.name} (ID: ${project.id})`);
      passed++;
    } else {
      fail('项目创建失败');
      failed++;
    }

    const found = getProjectByName(TEST_PROJECT_NAME);
    if (found && found.id === testProjectId) {
      pass('项目查询成功');
      passed++;
    } else {
      fail('项目查询失败');
      failed++;
    }

    const projects = getAllProjects();
    if (projects.length > 0) {
      pass(`项目列表查询成功 (共 ${projects.length} 个项目)`);
      passed++;
    } else {
      fail('项目列表为空');
      failed++;
    }
  } catch (e: any) {
    fail(`项目管理测试失败: ${e.message}`);
    failed++;
  }

  // ============== 4. 文档管理 ==============
  section('4. 文档管理');

  let testDocId: string | null = null;

  try {
    if (!testProjectId) {
      fail('无测试项目，跳过文档测试');
      failed++;
    } else {
      const testContent = `# 测试文档

## 概述
这是一个测试文档，用于验证文档管理功能。

## 核心玩法
- 玩法1：探索
- 玩法2：战斗
- 玩法3：收集

## 系统设计
### 角色系统
角色分为战士、法师、刺客三种职业。

### 成长系统
通过经验值升级，解锁新技能。`;

      const doc = createDocument(testProjectId, '测试GDD文档', testContent);
      if (doc) {
        testDocId = doc.id;
        pass(`文档创建成功: ${doc.title} (v${doc.version})`);
        passed++;
      } else {
        fail('文档创建失败');
        failed++;
      }

      const content = readDocumentContent(testDocId!);
      if (content && content.includes('测试文档')) {
        pass('文档内容读取成功');
        passed++;
      } else {
        fail('文档内容读取失败');
        failed++;
      }

      const docs = getProjectDocuments(testProjectId);
      if (docs.length > 0) {
        pass(`项目文档列表查询成功 (${docs.length} 篇文档)`);
        passed++;
      } else {
        fail('项目文档列表为空');
        failed++;
      }

      const docById = getDocumentById(testDocId!);
      if (docById && docById.id === testDocId) {
        pass('按ID查询文档成功');
        passed++;
      } else {
        fail('按ID查询文档失败');
        failed++;
      }
    }
  } catch (e: any) {
    fail(`文档管理测试失败: ${e.message}`);
    failed++;
  }

  // ============== 5. 会话管理 ==============
  section('5. 会话管理');

  try {
    const { getOrCreateConversation, addMessage, getConversationMessages, clearConversation } = await import('./services/conversation.js');

    const testUserId = 'test_user_demo_' + Date.now();
    const conv = getOrCreateConversation(testUserId, null);
    if (conv) {
      pass(`会话创建成功 (ID: ${conv.id})`);
      passed++;
    } else {
      fail('会话创建失败');
      failed++;
    }

    addMessage(conv.id, 'user', '你好，请帮我生成一个GDD');
    addMessage(conv.id, 'assistant', '好的，请描述你的游戏想法');
    pass('消息添加成功');
    passed++;

    const messages = getConversationMessages(conv.id, 10);
    if (messages.length === 2) {
      pass(`消息查询成功 (${messages.length} 条消息)`);
      passed++;
    } else {
      fail(`消息数量不对 (期望2，实际${messages.length})`);
      failed++;
    }

    clearConversation(conv.id);
    const clearedMessages = getConversationMessages(conv.id, 10);
    if (clearedMessages.length === 0) {
      pass('会话清空成功');
      passed++;
    } else {
      fail('会话清空失败');
      failed++;
    }
  } catch (e: any) {
    fail(`会话管理测试失败: ${e.message}`);
    failed++;
  }

  // ============== 6. 配置系统 ==============
  section('6. 配置系统');

  try {
    const config = getConfig();
    if (config) {
      pass('配置加载成功');
      passed++;
      info(`  服务端口: ${config.server.port}`);
      info(`  LLM Provider: ${config.llm.provider}`);
      info(`  LLM Model: ${config.llm.model}`);
      info(`  数据目录: ${config.data.dir}`);
      info(`  管理员: ${config.admin.username}`);
    } else {
      fail('配置加载失败');
      failed++;
    }
  } catch (e: any) {
    fail(`配置系统测试失败: ${e.message}`);
    failed++;
  }

  // ============== 7. LLM 服务 ==============
  section('7. LLM 服务');

  try {
    const { getLLMProvider } = await import('./services/llm.js');
    const config = getConfig();

    if (config.llm.api_key && config.llm.api_key.length > 5) {
      pass('LLM 已配置 API Key');
      passed++;

      info(`  Provider: ${config.llm.provider}`);
      info(`  Base URL: ${config.llm.base_url}`);
      info(`  Model: ${config.llm.model}`);

      try {
        const llm = getLLMProvider();
        const response = await llm.chat([
          { role: 'system', content: '你是一个测试助手，只返回"PONG"' },
          { role: 'user', content: 'PING' },
        ], { max_tokens: 20, temperature: 0 });

        if (response.content && response.content.length > 0) {
          pass(`LLM 连通性测试成功 (响应: ${response.content.substring(0, 30).replace(/\n/g, ' ')})`);
          passed++;
        } else {
          fail('LLM 响应为空');
          failed++;
        }
      } catch (e: any) {
        fail(`LLM 调用失败: ${e.message.substring(0, 80)}`);
        failed++;
      }
    } else {
      info('LLM API Key 未配置，跳过连通性测试');
      info('提示：在 config.yaml 或 .env 中配置 LLM_API_KEY 后可启用');
    }
  } catch (e: any) {
    fail(`LLM 服务测试失败: ${e.message}`);
    failed++;
  }

  // ============== 8. Agent 工具系统 ==============
  section('8. Agent 工具系统');

  try {
    const { registerBuiltinTools } = await import('./agents/builtin-tools.js');
    const { getAllTools, toolsToFunctionSchema } = await import('./agents/tools.js');

    registerBuiltinTools();

    const tools = getAllTools();
    if (tools.length > 0) {
      pass(`工具系统运行正常 (${tools.length} 个已注册工具)`);
      passed++;

      for (const tool of tools) {
        info(`  - ${tool.definition.name}`);
      }

      const schema = toolsToFunctionSchema();
      if (schema && schema.length === tools.length) {
        pass('Function Calling Schema 生成成功');
        passed++;
      } else {
        fail('Function Calling Schema 生成失败');
        failed++;
      }
    } else {
      fail('没有注册任何工具');
      failed++;
    }
  } catch (e: any) {
    fail(`Agent 工具系统测试失败: ${e.message}`);
    failed++;
  }

  // ============== 9. GDD 生成器 ==============
  section('9. GDD 生成器');

  try {
    const { initGuideState, processGuideAnswer } = await import('./agents/gdd-generator.js');

    const guideState = initGuideState('mini');
    if (guideState && guideState.questions.length > 0) {
      pass(`引导模式初始化成功 (${guideState.questions.length} 个问题)`);
      passed++;
      info(`  第一个问题: ${guideState.questions[0]}`);
    } else {
      fail('引导模式初始化失败');
      failed++;
    }

    // 测试问答流程
    const result1 = processGuideAnswer(guideState, '测试游戏');
    if (!result1.isComplete && result1.question) {
      pass('引导问答处理成功');
      passed++;
    } else {
      fail('引导问答处理失败');
      failed++;
    }
  } catch (e: any) {
    fail(`GDD 生成器测试失败: ${e.message}`);
    failed++;
  }

  // ============== 10. 清理测试数据 ==============
  section('10. 清理测试数据');

  try {
    if (testProjectId) {
      deleteProject(testProjectId);
      pass('测试项目已清理');
      passed++;
    }
  } catch (e: any) {
    fail(`清理失败: ${e.message}`);
    failed++;
  }

  // ============== 总结 ==============
  section('测试总结');

  const total = passed + failed;
  console.log(`\n  总计: ${total} 项测试`);
  console.log(`  通过: ${passed} 项 ✅`);
  console.log(`  失败: ${failed} 项 ❌`);
  console.log(`  通过率: ${total > 0 ? ((passed / total) * 100).toFixed(1) : 0}%\n`);

  if (failed === 0) {
    console.log('🎉 所有测试通过！系统运行正常。');
    console.log('\n📋 已验证的功能模块:');
    console.log('   1. 数据库初始化与连接');
    console.log('   2. GDD 模板系统（迷你版+标准版）');
    console.log('   3. 项目管理（创建/查询/列表/删除）');
    console.log('   4. 文档管理（创建/读取/列表/查询）');
    console.log('   5. 会话管理（创建/消息/清空）');
    console.log('   6. 配置系统（加载/读取）');
    console.log('   7. LLM 服务（连通性测试）');
    console.log('   8. Agent 工具系统（注册/Schema生成）');
    console.log('   9. GDD 生成器（引导模式）');
    console.log('');
  } else {
    console.log('⚠️  有部分测试失败，请检查相关模块。\n');
  }

  process.exit(failed > 0 ? 1 : 0);
};

runTests().catch(e => {
  console.error('测试运行失败:', e);
  process.exit(1);
});
