import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';

const dataRoot = path.join(tmpdir(), `linggan-builtin-design-${process.pid}-${Date.now()}`);

vi.mock('../src/config/index.js', () => ({ getDataPath: () => dataRoot }));
vi.mock('../src/utils/logger.js', () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger, default: logger };
});

import { initDatabase, closeDatabase, run } from '../src/main/db.js';
import { loadSkillContent, scanSkills } from '../src/agents/skills/skill-loader.js';
import {
  initSkillRegistry,
  getConversationSkillIds,
  resolveConversationSkillContext,
} from '../src/agents/skills/skill-registry.js';
import { listExperts } from '../src/agents/team/experts.js';
import { registerUseSkillTool } from '../src/agents/builtin-tools/skill-tool.js';
import { executeToolCall, resetTools } from '../src/agents/tools.js';

const designSkills = [
  'gdd-author',
  'gameplay-rules',
  'economy-balance',
  'level-encounter',
  'design-change-handoff',
];

beforeAll(async () => {
  await initDatabase();
  initSkillRegistry();
  scanSkills();
  run('INSERT INTO conversations (id, project_id, title) VALUES (?, NULL, ?)', [
    'design-task',
    '策划技能集成测试',
  ]);
  resetTools();
  registerUseSkillTool();
});

afterAll(async () => {
  resetTools();
  await closeDatabase();
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

describe('内置策划技能的真实分发与调用', () => {
  it('启动播种后进入可用目录，不强制挂接；正文可被本项目解析器完整读取', () => {
    const { active, recommendable } = resolveConversationSkillContext('design-task', []);
    expect(active).toEqual([]);
    for (const id of designSkills) {
      expect(recommendable.map((skill) => skill.id)).toContain(id);
      const skill = loadSkillContent(id);
      expect(skill?.containsScripts).toBe(false);
      expect(skill?.defaultAttached).toBe(false);
      expect(skill?.content.length).toBeGreaterThan(100);
      expect(fs.readFileSync(path.join(dataRoot, 'skills', id, 'SKILL.md'), 'utf8')).toBe(
        fs.readFileSync(new URL(`../src/builtin-skills/${id}/SKILL.md`, import.meta.url), 'utf8'),
      );
    }
  });

  it('仅三个领域专家加入专家库，两个交付技能由主 Agent 使用', () => {
    const expertIds = listExperts().map((expert) => expert.id);
    expect(expertIds).toEqual(
      expect.arrayContaining([
        'gameplay-rules',
        'economy-balance',
        'level-encounter',
        'devils-advocate',
        'idea-divergence',
        'playtest-analyst',
        'system-five-questions',
      ]),
    );
    expect(expertIds).not.toContain('gdd-author');
    expect(expertIds).not.toContain('design-change-handoff');
  });

  it('Ask 模式能按需读取每个新技能，真实挂接可供后续对话恢复', async () => {
    for (const id of designSkills) {
      const result = await executeToolCall(
        { id: `call-${id}`, name: 'use_skill', arguments: { id } },
        { projectId: 'project-test', conversationId: 'design-task', permissionMode: 'ask' },
      );
      expect(result.success).toBe(true);
      expect(result.content).toContain(loadSkillContent(id)?.content);
    }
    expect(getConversationSkillIds('design-task').sort()).toEqual([...designSkills].sort());
    const { active, recommendable } = resolveConversationSkillContext('design-task', []);
    expect(active.map((skill) => skill.id).sort()).toEqual([...designSkills].sort());
    expect(recommendable.every((skill) => !designSkills.includes(skill.id))).toBe(true);
  });
});
