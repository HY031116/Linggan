/**
 * 技能解析上下文集成测试 — 真实 fs + 真实 sql.js DB（不 mock 解析层）
 *
 * 回归背景（a29d448）：chat-context 曾用无参 resolveForConversation() 当全量技能池，
 * 无参语义 = 只返回「默认挂接集」，导致对话技能对话框手动挂载的技能从未注入
 * system prompt。当时单元测试 mock 掉了解析层，全绿但线上损坏。
 *
 * 本文件用真实 SKILL.md 文件 + 真实数据库复现核心场景：
 * 「对话级挂接但非默认挂接的技能，必须作为挂接组返回」。
 * 覆盖链路：writeSkillFile 落盘 → scanSkills 增量扫描入库 → conversation_skills
 * 挂接 → resolveConversationSkillContext 组合解析（含 DB 兜底路径）。
 *
 * 测试隔离（跨平台铁律）：真实 fs/DB 一律用 os.tmpdir() 下唯一目录（pid + 时间戳），
 * afterAll 中 closeDatabase flush 后清理。
 */
import fs from 'fs';
import path from 'path';
import { tmpdir } from 'os';
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

const dataRoot = path.join(tmpdir(), `linggan-skill-resolution-test-${process.pid}-${Date.now()}`);

// 数据路径指向唯一临时目录（db.ts 的 DB 文件与 skill-loader 的 skills 目录共用）
vi.mock('../src/config/index.js', () => ({
  getDataPath: () => dataRoot,
}));

vi.mock('../src/utils/logger.js', () => {
  const noop = () => {};
  const logger = { info: noop, error: noop, warn: noop, debug: noop };
  return { logger, default: logger };
});

import { initDatabase, closeDatabase, run } from '../src/main/db.js';
import { writeSkillFile } from '../src/agents/skills/skill-loader.js';
import {
  resolveConversationSkillContext,
  setConversationSkills,
  setDefaultAttached,
} from '../src/agents/skills/skill-registry.js';

const CONV_SKILL_ID = 'conv-only-skill';
const DEFAULT_SKILL_ID = 'default-skill';
const CONV_SKILL_MARKER = '对话级挂接技能的独有正文标记';
const DEFAULT_SKILL_MARKER = '默认挂接技能的独有正文标记';

beforeAll(async () => {
  await initDatabase();

  // conversation_skills.conversation_id 有 FK 指向 conversations(id)，先建真实会话行
  for (const convId of ['conv-r1', 'conv-r2', 'conv-r3']) {
    run('INSERT INTO conversations (id, project_id, title) VALUES (?, NULL, ?)', [
      convId,
      '集成测试对话',
    ]);
  }

  // 用户自建技能（无 author）：对话级手动挂载，非默认挂接
  writeSkillFile(CONV_SKILL_ID, '对话挂接技能', '用于集成测试', `# 指引\n\n${CONV_SKILL_MARKER}\n`);
  // 第三方技能（有 author → third-party）+ 设为默认挂接
  writeSkillFile(
    DEFAULT_SKILL_ID,
    '默认挂接技能',
    '用于集成测试',
    `# 指引\n\n${DEFAULT_SKILL_MARKER}\n`,
    '1.0.0',
    'ThirdParty Author',
  );
  setDefaultAttached(DEFAULT_SKILL_ID, true);
});

afterAll(async () => {
  await closeDatabase();
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

describe('resolveConversationSkillContext — 真实文件 + 真实 DB', () => {
  it('K1: 对话级挂接但非默认挂接的技能 → 进入挂接组且正文为真实解析内容', () => {
    setConversationSkills('conv-r1', [CONV_SKILL_ID]);

    const { active, recommendable } = resolveConversationSkillContext('conv-r1', [CONV_SKILL_ID]);

    expect(active.map((s) => s.id)).toEqual([CONV_SKILL_ID]);
    expect(active[0].content).toContain(CONV_SKILL_MARKER);
    // frontmatter 已剥离（正文不含元数据头）
    expect(active[0].content).not.toContain('name: 对话挂接技能');
    // 默认挂接技能未挂到本对话 → 出现在可推荐组，且真实识别为第三方来源
    expect(recommendable.map((s) => s.id)).toContain(DEFAULT_SKILL_ID);
    const defaultMeta = recommendable.find((s) => s.id === DEFAULT_SKILL_ID);
    expect(defaultMeta?.source).toBe('third-party');
    expect(defaultMeta?.content).toContain(DEFAULT_SKILL_MARKER);
  });

  it('K2: 内存挂接集为空时兜底查 conversation_skills 表（跨重启恢复路径）', () => {
    // conv-r1 的挂接仅存在于 DB（模拟应用重启后内存状态丢失）
    const { active } = resolveConversationSkillContext('conv-r1', []);

    expect(active.map((s) => s.id)).toEqual([CONV_SKILL_ID]);
    expect(active[0].content).toContain(CONV_SKILL_MARKER);
  });

  it('K3: 对话无挂接时不回退默认挂接集，全部技能进入可推荐组', () => {
    // 契约：指定 conversationId 后以该对话挂接集为准（空集），
    // 默认挂接集只在新建对话时播种，不得静默注入到未挂接的对话
    const { active, recommendable } = resolveConversationSkillContext('conv-r2', []);

    expect(active).toEqual([]);
    const recIds = recommendable.map((s) => s.id);
    expect(recIds).toContain(CONV_SKILL_ID);
    expect(recIds).toContain(DEFAULT_SKILL_ID);
  });

  it('K4: 挂接技能不出现在可推荐组', () => {
    setConversationSkills('conv-r3', [CONV_SKILL_ID]);

    const { active, recommendable } = resolveConversationSkillContext('conv-r3', [CONV_SKILL_ID]);

    expect(active.map((s) => s.id)).toEqual([CONV_SKILL_ID]);
    expect(recommendable.map((s) => s.id)).not.toContain(CONV_SKILL_ID);
  });
});
