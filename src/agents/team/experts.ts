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
import { getConfig } from '../../config/index.js';
import { getProviderPreset } from '../../services/providers.js';
import type { TeamExpertRef } from './session.js';

export interface ExpertAgent {
  id: string;
  name: string;
  description: string;
  icon: string;
  /** SKILL.md 正文（角色剧本，作为专家 system prompt 的 persona） */
  persona: string;
  /** 专家级模型绑定：运行供应商 id（frontmatter llm_provider，空 = 主模型） */
  llmProvider?: string;
  /** 专家级模型绑定：模型名（frontmatter llm_model，空 = 该供应商槽位记忆模型） */
  llmModel?: string;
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
          llmProvider: skill.llmProvider?.trim() || undefined,
          llmModel: skill.llmModel?.trim() || undefined,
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
  return {
    id: expert.id,
    name: expert.name,
    icon: expert.icon,
    ...(expert.llmProvider ? { provider: expert.llmProvider } : {}),
    ...(expert.llmModel ? { model: expert.llmModel } : {}),
  };
};

/**
 * 会议级模型覆盖合并：spawn/roundtable 参数元素 → ExpertAgent。
 * 字符串按 ID 解析（沿用技能 frontmatter 绑定）；对象 {id, provider?, model?} 解析后接管本次绑定——
 * provider 传入时以对象为准并清掉技能级 model（旧模型名不属于新供应商，为空走供应商槽位记忆模型）；
 * provider 缺省时 model 单独传不生效（保持技能绑定原样，避免模型名与供应商错配）。
 */
export const resolveExpertWithOverride = (
  ref: string | { id: string; provider?: string; model?: string },
): ExpertAgent | null => {
  const expert = resolveExpert(typeof ref === 'string' ? ref : (ref?.id ?? ''));
  if (!expert || typeof ref === 'string' || !ref.provider) return expert;
  return {
    ...expert,
    llmProvider: ref.provider.trim(),
    llmModel: ref.model?.trim() || undefined,
  };
};

/** 渲染可用专家清单（主 Agent system prompt 注入 + 错误提示兜底）；含模型绑定信息供主 Agent 感知 */
export const formatExpertRoster = (): string => {
  const experts = listExperts();
  if (experts.length === 0) return '';
  return experts
    .map((e) => {
      const binding = e.llmProvider
        ? ` | 模型: ${e.llmProvider}${e.llmModel ? '/' + e.llmModel : ''}`
        : '';
      return `- ${e.id} | ${e.name} | ${e.description}${binding}`;
    })
    .join('\n');
};

/**
 * 渲染已配置凭据的供应商与可用模型清单（主 Agent system prompt 注入）。
 * 数据源：顶层当前生效供应商 + providers vault（api_key 非空）+ model_contexts 里实际用过的模型。
 * 供主 Agent 为 spawn_agent / run_roundtable 智能选择 {id, provider, model}；无可用项返回空串。
 */
export const formatModelInventory = (): string => {
  const llm = getConfig().llm;
  // providerId -> 模型集合（首元素为默认/槽位模型）
  const entries = new Map<string, { models: string[]; defaultModel: string }>();

  const addProvider = (providerId: string): void => {
    const id = providerId.trim();
    if (!id) return;
    if (!entries.has(id)) entries.set(id, { models: [], defaultModel: '' });
  };
  const addModel = (providerId: string, model: string, asDefault = false): void => {
    const id = providerId.trim();
    const m = model.trim();
    if (!id || !m || !entries.has(id)) return;
    const entry = entries.get(id)!;
    if (!entry.models.includes(m)) entry.models.push(m);
    if (asDefault && !entry.defaultModel) entry.defaultModel = m;
  };

  // 顶层当前生效供应商（api_key 为空的免鉴权供应商如 ollama 也算可用）
  const topProvider = llm.provider?.trim() ?? '';
  if (topProvider && (llm.api_key || !getProviderPreset(topProvider).requiresAuth)) {
    addProvider(topProvider);
    addModel(topProvider, llm.model, true);
  }
  // providers vault：有凭据的供应商
  for (const [id, entry] of Object.entries(llm.providers ?? {})) {
    if (!entry?.api_key && getProviderPreset(id).requiresAuth) continue;
    addProvider(id);
    addModel(id, entry.model, true);
  }
  // model_contexts（键为 provider:model）：用户实际切换使用过的模型
  for (const key of Object.keys(llm.model_contexts ?? {})) {
    const idx = key.indexOf(':');
    if (idx <= 0) continue;
    addModel(key.slice(0, idx), key.slice(idx + 1));
  }

  if (entries.size === 0) return '';
  return Array.from(entries.entries())
    .map(([id, { models, defaultModel }]) => {
      const label = getProviderPreset(id).label;
      if (models.length === 0) return `- ${id}（${label}）：未记录具体模型，调用时用供应商默认`;
      const rendered = models
        .map((m) => (m === defaultModel ? `${m}（默认）` : m))
        .join('、');
      return `- ${id}（${label}）：${rendered}`;
    })
    .join('\n');
};
