/**
 * Skill 系统初始化入口
 *
 * 在 main.ts 启动时调用 initSkillRegistry()。
 * 仅创建空目录，不预扫描（惰性扫描模式）。
 */
export { initSkillRegistry } from './skill-registry.js';
export {
  resolveForConversation,
  resolveConversationSkillContext,
  listSkills,
  getSkillContent,
} from './skill-registry.js';
export type { Skill, SkillMeta, SkillSource } from './skill-types.js';
