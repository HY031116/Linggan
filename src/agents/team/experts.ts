/**
 * 多智能体协作：专家注册表
 *
 * 专家 = frontmatter 带 role: agent 的技能（文件即专家，复用 Skills 体系）：
 * - persona 就是 SKILL.md 正文（角色剧本）
 * - icon 是 lucide 图标名，供前端讨论时间线渲染头像
 * - 工具白名单在 tools.ts 的 SUB_AGENT_TOOLS（只读 + post_message）
 *
 * 不走 skills 表缓存：专家枚举直接读文件（目录通常 <10 个，开销可忽略），
 * 避免为 role/icon 扩 DB schema 和迁移。
 */
import fs from 'fs';
import { getSkillsDir, loadSkillContent } from '../skills/skill-loader.js';
import { logger } from '../../utils/logger.js';
import type { TeamExpertRef } from './session.js';

export interface ExpertAgent {
  id: string;
  name: string;
  description: string;
  icon: string;
  /** SKILL.md 正文（角色剧本，作为专家 system prompt 的 persona） */
  persona: string;
}

/** 未声明 icon 时的兜底头像 */
export const DEFAULT_EXPERT_ICON = 'user-round';

export const listExperts = (): ExpertAgent[] => {
  const skillsDir = getSkillsDir();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const experts: ExpertAgent[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const skill = loadSkillContent(entry.name);
      if (skill && skill.role === 'agent') {
        experts.push({
          id: skill.id,
          name: skill.name,
          description: skill.description,
          icon: skill.icon?.trim() || DEFAULT_EXPERT_ICON,
          persona: skill.content,
        });
      }
    } catch (error) {
      // validateSkillId 对非常规目录名抛错，跳过即可（不阻塞其他专家）
      logger.warn({ error, dirName: entry.name }, '枚举专家时跳过非法技能目录');
    }
  }
  return experts;
};

export const resolveExpert = (expertId: string): ExpertAgent | null => {
  if (!expertId) return null;
  return listExperts().find((e) => e.id === expertId.trim()) ?? null;
};

export const toExpertRef = (expert: ExpertAgent): TeamExpertRef => {
  return { id: expert.id, name: expert.name, icon: expert.icon };
};

/** 渲染可用专家清单（主 Agent system prompt 注入 + 错误提示兜底） */
export const formatExpertRoster = (): string => {
  const experts = listExperts();
  if (experts.length === 0) return '';
  return experts.map((e) => `- ${e.id} | ${e.name} | ${e.description}`).join('\n');
};
