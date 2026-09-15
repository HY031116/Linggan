/**
 * 多智能体协作：圆桌会议纪要提取
 *
 * 圆桌结束后把讨论板提炼为结构化纪要（共识 / 分歧 / 待验证 / 行动项），
 * 供前端渲染纪要卡片并一键沉淀（保存为文档 / 存入长期记忆）。
 *
 * 实现模式与 key-settings / project-summary 的后台提取一致：
 * getLLMProvider().chat() 非流式、低 temperature、Zod 校验、失败返回 null 不抛错。
 *
 * 同步语义：run_roundtable 在工具 handler 内 await 本提取（几秒级），
 * 纪要随 session 快照一起持久化到 messages.agent_meta，避免流结束后异步补写消息行的竞态。
 */
import { z } from 'zod';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getLLMProvider, isAbortError } from '../../services/llm.js';
import { logger } from '../../utils/logger.js';
import type { TeamSession } from './session.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const loadPrompt = (fileName: string): string => {
  let filePath = path.resolve(process.cwd(), 'src', 'prompts', fileName);
  if (!fs.existsSync(filePath)) {
    filePath = path.resolve(__dirname, '..', '..', 'prompts', fileName);
  }
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    logger.error({ error, fileName }, '加载提示词失败');
    return '';
  }
};

/** 单条纪要条目长度上限（提取服务硬约束，防 LLM 超长输出） */
const MINUTES_ITEM_MAX_CHARS = 200;
const MINUTES_ITEMS_MAX = 6;

export const TeamMinutesSchema = z.object({
  /** 与会专家达成一致的判断 */
  consensus: z.array(z.string().min(1)).max(MINUTES_ITEMS_MAX).default([]),
  /** 专家之间的观点分歧（如实呈现，不裁决） */
  disagreements: z.array(z.string().min(1)).max(MINUTES_ITEMS_MAX).default([]),
  /** 讨论尚未解决、需要数据或试玩继续验证的问题 */
  openQuestions: z.array(z.string().min(1)).max(MINUTES_ITEMS_MAX).default([]),
  /** 建议的行动项（可执行、可验证） */
  actionItems: z.array(z.string().min(1)).max(MINUTES_ITEMS_MAX).default([]),
});

type ParsedTeamMinutes = z.infer<typeof TeamMinutesSchema>;
/** openQuestions 可选以兼容升级前已经持久化的旧版历史纪要。 */
export type TeamMinutes = Omit<ParsedTeamMinutes, 'openQuestions'> & {
  openQuestions?: string[];
};

const clampItems = (items: string[]): string[] =>
  items
    .map((s) => {
      const clean = s.trim();
      return clean.length <= MINUTES_ITEM_MAX_CHARS
        ? clean
        : clean.slice(0, MINUTES_ITEM_MAX_CHARS) + '…';
    })
    .filter(Boolean)
    .slice(0, MINUTES_ITEMS_MAX);

/** 从 LLM 输出中剥离 markdown 代码围栏后提取 JSON 对象文本 */
const extractJsonText = (raw: string): string | null => {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const text = (fenced ? fenced[1] : raw).trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  return text.slice(start, end + 1);
};

/**
 * 提取圆桌会议纪要。失败（LLM 错误 / 解析失败 / 校验失败）返回 null，
 * 调用方降级为"无纪要"——纪要缺失不影响讨论板本身的展示与持久化。
 * AbortError 原样向上抛出（由调用方统一走取消语义）。
 */
export const extractTeamMinutes = async (session: TeamSession): Promise<TeamMinutes | null> => {
  if (!session.messages.some((message) => message.role !== 'system')) return null;
  // 会中快照会省略早期发言和长发言中段，不能用它判断最终共识。
  // 将已保存记录完整交给容量检查；超出模型窗口时返回无纪要，不静默删证据。
  const record = {
    topic: session.topic,
    kind: session.kind,
    participants: session.experts.map(({ id, name }) => ({ id, name })),
    messages: session.messages.map((message) => ({
      id: message.id,
      agentId: message.agentId,
      agentName: message.agentName,
      role: message.role,
      round: message.round,
      content: message.content,
      evidence: message.evidence ?? [],
      replyToMessageId: message.replyToMessageId,
    })),
    incompleteRuns: session.auditTrail
      .filter(
        (entry) =>
          entry.event === 'expert_done' &&
          (entry.outcome === 'failed' || entry.outcome === 'skipped'),
      )
      .map(({ agentId, agentName, round, outcome }) => ({ agentId, agentName, round, outcome })),
  };
  try {
    const llm = getLLMProvider();
    const response = await llm.chat(
      [
        { role: 'system', content: loadPrompt('team-minutes-prompt.md') },
        {
          role: 'user',
          content: JSON.stringify(record),
        },
      ],
      { temperature: 0.2, max_tokens: 1500 },
    );
    if (response.finishReason === 'length') {
      logger.warn({ sessionId: session.id }, '圆桌纪要提取失败：模型输出未完成');
      return null;
    }
    const jsonText = extractJsonText(response.content || '');
    if (!jsonText) {
      logger.warn({ sessionId: session.id }, '圆桌纪要提取失败：输出中未找到 JSON');
      return null;
    }
    const parsed = TeamMinutesSchema.safeParse(JSON.parse(jsonText));
    if (!parsed.success) {
      logger.warn({ sessionId: session.id, issues: parsed.error.issues }, '圆桌纪要 Zod 校验失败');
      return null;
    }
    return {
      consensus: clampItems(parsed.data.consensus),
      disagreements: clampItems(parsed.data.disagreements),
      openQuestions: clampItems(parsed.data.openQuestions),
      actionItems: clampItems(parsed.data.actionItems),
    };
  } catch (error) {
    if (isAbortError(error)) throw error;
    logger.warn({ error, sessionId: session.id }, '圆桌纪要提取失败');
    return null;
  }
};

/** 纪要 → 纯文本压缩（存入长期记忆用） */
export const renderMinutesAsText = (minutes: TeamMinutes): string => {
  const section = (label: string, items: string[]): string =>
    items.length > 0 ? `${label}：${items.join('；')}` : '';
  return [
    section('共识', minutes.consensus),
    section('分歧', minutes.disagreements),
    section('待验证', minutes.openQuestions ?? []),
    section('行动项', minutes.actionItems),
  ]
    .filter(Boolean)
    .join('\n');
};

/** 纪要 → Markdown（保存为文档用，含完整结论结构） */
export const renderMinutesAsMarkdown = (topic: string, minutes: TeamMinutes): string => {
  const lines: string[] = [`# 圆桌纪要：${topic}`, ''];
  const section = (title: string, items: string[]): void => {
    lines.push(`## ${title}`, '');
    if (items.length === 0) {
      lines.push('_（无）_', '');
      return;
    }
    for (const item of items) lines.push(`- ${item}`);
    lines.push('');
  };
  section('共识', minutes.consensus);
  section('分歧', minutes.disagreements);
  section('待验证', minutes.openQuestions ?? []);
  section('行动项', minutes.actionItems);
  return lines.join('\n');
};
