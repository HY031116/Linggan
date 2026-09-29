/**
 * Skill Registry — 内存注册表 + 默认挂接集管理
 *
 * 职责：
 * - 管理默认挂接集（新对话自动挂接的 skill）
 * - resolveForConversation：返回对话级 active skill 的完整内容
 * - resolveConversationSkillContext：返回挂接组 + 可推荐组（上下文注入用）
 * - getContent：获取单个 skill 正文用于注入
 */
import path from 'path';
import type { Skill, SkillMeta } from './skill-types.js';
import {
  scanSkills,
  loadSkillContent,
  writeSkillFile,
  deleteSkillDir,
  slugify,
  getSkillsDir,
  validateSkillId,
} from './skill-loader.js';
import { query, queryOne, run } from '../../main/db.js';
import { logger } from '../../utils/logger.js';
import fs from 'fs';

/** 对话级 activeSkillIds 更新回调（解耦 agents 层与 main/ipc 层） */
type ConvStateUpdater = (conversationId: string, skillIds: string[]) => void;
let convStateUpdater: ConvStateUpdater | null = null;

/** 注册对话状态更新回调（由 conversation-state 层调用） */
export const registerConvStateUpdater = (updater: ConvStateUpdater): void => {
  convStateUpdater = updater;
};

/** 扩展 SkillMeta 类型，添加对话级标记 */
export interface SkillMetaWithConv extends SkillMeta {
  activeInConv?: boolean;
}

/** DB 查询原始行类型（snake_case 列名） */
interface SkillDbRow {
  id: string;
  name: string;
  description: string;
  contains_scripts: number;
  default_attached: number;
  file_mtime: number | null;
  updated_at: number;
}

/** 将 DB 行映射为 SkillMeta */
const dbRowToMeta = (row: SkillDbRow): SkillMeta => ({
  id: row.id,
  name: row.name,
  description: row.description,
  containsScripts: !!row.contains_scripts,
  defaultAttached: !!row.default_attached,
  fileMtime: row.file_mtime ?? 0,
  updatedAt: row.updated_at,
});

/** 获取全部 skill 列表（触发惰性增量扫描） */
export const listSkills = (conversationId?: string): SkillMetaWithConv[] => {
  const skills = scanSkills();
  if (!conversationId) return skills;

  // 标记当前对话已挂接的 skill
  const activeIds = getConversationSkillIds(conversationId);
  return skills.map((s) => ({ ...s, activeInConv: activeIds.includes(s.id) }));
};

/** 获取对话级挂接的 skill ID 列表 */
export const getConversationSkillIds = (conversationId: string): string[] => {
  const rows = query<{ skill_id: string }>(
    'SELECT skill_id FROM conversation_skills WHERE conversation_id = ?',
    [conversationId],
  );
  return rows.map((r) => r.skill_id);
};

/** 设置对话级挂接集 */
export const setConversationSkills = (conversationId: string, skillIds: string[]): void => {
  for (const id of skillIds) validateSkillId(id);
  run('DELETE FROM conversation_skills WHERE conversation_id = ?', [conversationId]);
  for (const skillId of skillIds) {
    run('INSERT OR IGNORE INTO conversation_skills (conversation_id, skill_id) VALUES (?, ?)', [
      conversationId,
      skillId,
    ]);
  }
  // 同步更新内存中的 ConversationState.activeSkillIds
  if (convStateUpdater) {
    convStateUpdater(conversationId, skillIds);
  }
  logger.info({ conversationId, skillIds }, '对话 skill 挂接已更新');
};

/** 获取默认挂接集 */
export const getDefaultAttachedSkillIds = (): string[] => {
  const rows = query<{ id: string }>('SELECT id FROM skills WHERE default_attached = 1');
  return rows.map((r) => r.id);
};

/** 设置/取消默认挂接 */
export const setDefaultAttached = (skillId: string, attached: boolean): SkillMeta | null => {
  validateSkillId(skillId);
  run('UPDATE skills SET default_attached = ? WHERE id = ?', [attached ? 1 : 0, skillId]);
  const row = queryOne<SkillDbRow>(
    `SELECT id, name, description, contains_scripts, default_attached, file_mtime, updated_at
     FROM skills WHERE id = ?`,
    [skillId],
  );
  if (!row) return null;
  return dbRowToMeta(row);
};

/**
 * 获取对话的 active skill 完整内容列表
 *
 * 用于 agent.ts 注入 system prompt。
 * 优先使用对话级挂接（activeSkillIds），若传入则为空则使用默认挂接集。
 */
export const resolveForConversation = (
  conversationId?: string,
  activeSkillIds?: string[],
): Skill[] => {
  let skillIds: string[];
  if (activeSkillIds && activeSkillIds.length > 0) {
    skillIds = activeSkillIds;
  } else if (conversationId) {
    skillIds = getConversationSkillIds(conversationId);
  } else {
    skillIds = getDefaultAttachedSkillIds();
  }

  const skills: Skill[] = [];
  for (const skillId of skillIds) {
    const skill = loadSkillContent(skillId);
    if (skill) {
      skills.push(skill);
    } else {
      logger.warn({ skillId }, 'skill 内容加载失败，可能文件已删除');
    }
  }
  return skills;
};

/** 获取单个 skill 完整内容 */
export const getSkillContent = (skillId: string): Skill | null => {
  return loadSkillContent(skillId);
};

/**
 * 解析对话技能上下文：挂接组（active）+ 可推荐组（recommendable）
 *
 * 挂接组必须按对话挂接集解析（activeSkillIds 优先，兜底查 conversation_skills 表），
 * 不能退化为无参 resolveForConversation()——那只返回默认挂接集，对话级挂接会全部丢失。
 * 可推荐组 = 全量技能减去挂接集，加载完整正文（目录行需要 source 标注，SkillMeta 上没有）。
 */
export const resolveConversationSkillContext = (
  conversationId: string,
  activeSkillIds: string[],
): { active: Skill[]; recommendable: Skill[] } => {
  const active = resolveForConversation(conversationId, activeSkillIds);
  // 排除集取并集：activeSkillIds 中文件已删除的 id 虽解析不出正文，也不应出现在可推荐目录
  const activeIds = new Set([...activeSkillIds, ...active.map((s) => s.id)]);
  const recommendable: Skill[] = [];
  for (const meta of scanSkills()) {
    if (activeIds.has(meta.id)) continue;
    const skill = loadSkillContent(meta.id);
    if (skill) recommendable.push(skill);
  }
  return { active, recommendable };
};

/** 创建新 skill（role/icon 为多智能体扩展：role: agent = 可派发专家；llmProvider/llmModel 为专家级模型绑定） */
export const createSkill = (
  name: string,
  description: string,
  content: string,
  version?: string,
  author?: string,
  tags?: string[],
  role?: string,
  icon?: string,
  llmProvider?: string,
  llmModel?: string,
): { id: string; meta: SkillMeta } => {
  let skillId = slugify(name);
  // ID 冲突时追加后缀
  const existing = queryOne<{ id: string }>('SELECT id FROM skills WHERE id = ?', [skillId]);
  if (existing) {
    skillId = `${skillId}-${Date.now().toString(36)}`;
  }

  writeSkillFile(
    skillId,
    name,
    description,
    content,
    version,
    author,
    tags,
    role,
    icon,
    llmProvider,
    llmModel,
  );

  // 重新加载获取完整 meta
  const meta = queryOne<SkillDbRow>(
    `SELECT id, name, description, contains_scripts, default_attached, file_mtime, updated_at
     FROM skills WHERE id = ?`,
    [skillId],
  );

  return {
    id: skillId,
    meta: meta
      ? dbRowToMeta(meta)
      : {
          id: skillId,
          name,
          description,
          containsScripts: false,
          defaultAttached: false,
          fileMtime: 0,
          updatedAt: Date.now(),
        },
  };
};

/** 更新 skill（role/icon/llmProvider/llmModel 传空串表示清除该字段；不传保持原值） */
export const updateSkill = (
  skillId: string,
  updates: {
    name?: string;
    description?: string;
    content?: string;
    role?: string;
    icon?: string;
    llmProvider?: string;
    llmModel?: string;
  },
): SkillMeta | null => {
  const existing = getSkillContent(skillId);
  if (!existing) return null;

  writeSkillFile(
    skillId,
    updates.name ?? existing.name,
    updates.description ?? existing.description,
    updates.content ?? existing.content,
    existing.version,
    existing.author,
    existing.tags,
    updates.role !== undefined ? updates.role || undefined : existing.role,
    updates.icon !== undefined ? updates.icon || undefined : existing.icon,
    updates.llmProvider !== undefined ? updates.llmProvider || undefined : existing.llmProvider,
    updates.llmModel !== undefined ? updates.llmModel || undefined : existing.llmModel,
  );

  const meta = queryOne<SkillDbRow>(
    `SELECT id, name, description, contains_scripts, default_attached, file_mtime, updated_at
     FROM skills WHERE id = ?`,
    [skillId],
  );
  return meta ? dbRowToMeta(meta) : null;
};

/** 删除 skill */
export const deleteSkill = (skillId: string): void => {
  deleteSkillDir(skillId);
  logger.info({ skillId }, 'skill 已删除');
};

/** 初始化（仅创建空目录，不预扫描） */
/**
 * 解析内置专家源目录（双路径，与 loadPrompt 同模式）：
 * 开发环境 src/builtin-skills/；构建后 dist/builtin-skills/（copy-builtin-skills 复制）
 */
const resolveBuiltinSkillsDir = (): string => {
  const fromCwd = path.resolve(process.cwd(), 'src', 'builtin-skills');
  if (fs.existsSync(fromCwd)) return fromCwd;
  return path.resolve(__dirname, '..', '..', 'builtin-skills');
};

/**
 * 把内置专家（src/builtin-skills/）播种/同步到 data/skills/。
 * 内置语义 = 随应用分发：按内容差异覆盖（内置文件更新后用户数据目录随之更新）；
 * 用户删除的内置专家会在下次启动恢复。用户自建技能（不同 id）不受影响。
 */
const seedBuiltinSkills = (): void => {
  const builtinDir = resolveBuiltinSkillsDir();
  if (!fs.existsSync(builtinDir)) return;
  const skillsDir = getSkillsDir();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(builtinDir, { withFileTypes: true });
  } catch (error) {
    logger.warn({ error, builtinDir }, '读取内置专家目录失败，跳过播种');
    return;
  }
  let seeded = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const srcFile = path.join(builtinDir, entry.name, 'SKILL.md');
    if (!fs.existsSync(srcFile)) continue;
    const destDir = path.join(skillsDir, entry.name);
    const destFile = path.join(destDir, 'SKILL.md');
    try {
      const srcStat = fs.statSync(srcFile);
      // 文件系统对 mtime 的精度不同；按内容判断可避免 1ms 舍入差异导致每次启动重写，
      // 也能在目标文件被修改但 mtime 恰好相同时恢复内置版本。
      if (
        fs.existsSync(destFile) &&
        fs.statSync(destFile).size === srcStat.size &&
        fs.readFileSync(destFile).equals(fs.readFileSync(srcFile))
      ) {
        continue;
      }
      fs.mkdirSync(destDir, { recursive: true });
      fs.copyFileSync(srcFile, destFile);
      // 与源文件对齐，供 skill-loader 的惰性扫描使用。
      fs.utimesSync(destFile, srcStat.atime, srcStat.mtime);
      seeded++;
    } catch (error) {
      logger.warn({ error, skillId: entry.name }, '内置专家播种失败，跳过');
    }
  }
  if (seeded > 0) {
    logger.info({ count: seeded, builtinDir }, '内置专家已播种到数据目录');
  }
};

export const initSkillRegistry = (): void => {
  const skillsDir = getSkillsDir();
  if (!fs.existsSync(skillsDir)) {
    fs.mkdirSync(skillsDir, { recursive: true });
  }
  seedBuiltinSkills();
  logger.info('skill registry 已初始化（惰性扫描模式）');
};
