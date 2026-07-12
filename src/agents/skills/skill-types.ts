/**
 * Skill 类型定义与 Frontmatter Zod Schema
 *
 * v1 设计决策（见 docs/SKILLS.md）：
 * - 无 trigger 字段：是否自动挂接是用户偏好（default_attached），不是 skill 属性
 * - 无 enabled 字段：启用状态属于用户本地状态，由 DB 管理
 * - frontmatter 仅包含 skill 作者写的元数据
 */
import { z } from 'zod';

/** SKILL.md frontmatter Zod schema */
export const SkillFrontmatterSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  version: z.string().optional(),
  author: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

/** 解析后的完整 skill 元数据（frontmatter + 运行时检测字段） */
export interface SkillMeta {
  id: string;
  name: string;
  description: string;
  version?: string;
  author?: string;
  tags?: string[];
  /** 运行时检测：目录是否含 scripts/ 或可执行文件 */
  containsScripts: boolean;
  /** 用户本地偏好：是否在新对话中默认挂接 */
  defaultAttached: boolean;
  /** 文件修改时间戳（惰性扫描增量对比用） */
  fileMtime: number;
  updatedAt: number;
}

/** skill 来源标记（用于注入时区分信任级别） */
export type SkillSource = 'user-created' | 'third-party';

/** 完整 skill（元数据 + 正文内容） */
export interface Skill extends SkillMeta {
  /** markdown 正文（frontmatter 之后的指令内容） */
  content: string;
  /** 来源：用户自建 / 第三方导入 */
  source: SkillSource;
}
