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
  /**
   * 多智能体扩展（见 docs/MULTI-AGENT.md）：
   * role: agent 表示此技能可作为专家子 Agent 被主 Agent 派发（spawn_agent / run_roundtable）
   */
  role: z.string().optional(),
  /** 专家头像 lucide 图标名（仅 role: agent 时有意义） */
  icon: z.string().optional(),
  /**
   * 专家级模型绑定（仅 role: agent 时有意义）：指定该专家运行使用的 LLM 供应商 id
   * （须为 providers 注册表中的合法 id，如 openrouter / doubao / deepseek）。
   * 凭据不完整时回退主模型，会议不中断。
   */
  llm_provider: z.string().optional(),
  /** 专家级模型绑定的模型名（为空时用该供应商槽位记忆的模型） */
  llm_model: z.string().optional(),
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
  /** 多智能体扩展：'agent' = 可作为专家子 Agent 被派发 */
  role?: string;
  /** 专家头像 lucide 图标名 */
  icon?: string;
  /** 专家级模型绑定：运行供应商 id（frontmatter llm_provider） */
  llmProvider?: string;
  /** 专家级模型绑定：模型名（frontmatter llm_model） */
  llmModel?: string;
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
