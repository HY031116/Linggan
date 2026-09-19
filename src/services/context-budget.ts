import type { LLMMessage, ToolDefinition } from './llm.js';

/**
 * 单张图片的保守 token 预算（OpenAI 高清图量级的保守取值）。
 * 不按 base64 字符串长度估算——那会把传输编码误算成模型输入，严重高估数十倍。
 */
export const IMAGE_TOKEN_ESTIMATE = 1000;

/**
 * 单条消息按几张图计预算。同一条消息在视觉运行中会同时带 attachments 与
 * activeImageDataUrls（同一批图），实际发送像素的以 activeImageDataUrls 为准，避免重复计费；
 * 普通文本运行只按附件元数据估预算。
 */
export const countMessageImages = (msg: LLMMessage): number =>
  msg.activeImageDataUrls?.length || msg.attachments?.length || 0;

/** Conservative local estimate, not a provider tokenizer. Count non-ASCII individually. */
export const countContextTokens = (text: string): number => {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if (char.codePointAt(0)! < 128) ascii++;
    else other++;
  }
  return other + Math.ceil(ascii / 3);
};

export const countRequestTokens = (messages: LLMMessage[], tools: ToolDefinition[] = []): number =>
  messages.reduce(
    (sum, msg) =>
      sum +
      8 +
      countContextTokens(msg.content || '') +
      // 多模态 content 仅文本参与字符估算；图片按固定预算计费，不按 base64 长度估算。
      countMessageImages(msg) * IMAGE_TOKEN_ESTIMATE +
      (msg.tool_calls ? countContextTokens(JSON.stringify(msg.tool_calls)) : 0),
    0,
  ) + (tools.length ? countContextTokens(JSON.stringify(tools)) + 16 : 0);

export interface ContextLimits {
  contextWindow: number;
  outputTokens: number;
  safetyTokens: number;
  estimateScale?: number;
}

export const makeContextLimits = (window: number, output: number): ContextLimits => {
  if (!Number.isFinite(window) || window <= 0 || !Number.isFinite(output) || output <= 0)
    throw new ContextCapacityError();
  const contextWindow = Math.floor(window);
  const safetyTokens = Math.max(256, Math.ceil(contextWindow * 0.05));
  const outputTokens = Math.max(1, Math.min(Math.floor(output), Math.floor(contextWindow / 4)));
  return { contextWindow, outputTokens, safetyTokens };
};

export const inputBudget = (limits: ContextLimits): number =>
  Math.floor(
    (limits.contextWindow - limits.outputTokens - limits.safetyTokens) /
      Math.max(1, limits.estimateScale || 1),
  );

/** OpenAI 兼容多模态 content part（仅在发往供应商时生成）。 */
export interface WireTextPart {
  type: 'text';
  text: string;
}
export interface WireImagePart {
  type: 'image_url';
  image_url: { url: string };
}
export type WireContentPart = WireTextPart | WireImagePart;

export interface WireLLMMessage extends Omit<
  LLMMessage,
  'content' | 'attachments' | 'activeImageDataUrls'
> {
  content: string | null | WireContentPart[];
}

/**
 * 剥离本地协议元数据并在发往供应商前转换多模态内容。
 * - sourceId/contextType/attachments 等本地字段绝不离开应用；
 * - 仅当消息显式携带 activeImageDataUrls（本次视觉运行）时才生成 image_url part；
 * - 普通文本运行中历史消息只保留文本和路径提示，绝不重发像素。
 */
export const wireMessages = (messages: LLMMessage[]): WireLLMMessage[] =>
  messages.map(
    ({
      sourceId: _sourceId,
      contextType: _contextType,
      attachments: _attachments,
      activeImageDataUrls,
      ...message
    }) => {
      const dataUrls = activeImageDataUrls?.filter(Boolean) ?? [];
      if (dataUrls.length === 0) return message;
      const text = message.content?.trim()
        ? message.content
        : '（用户发送了图片，请结合图片理解并回答。）';
      return {
        ...message,
        content: [
          { type: 'text', text },
          ...dataUrls.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
        ],
      };
    },
  );

export class ContextCapacityError extends Error {
  constructor() {
    super(
      '当前请求的重要内容超过模型容量。请减少附件或缩短本次输入，或切换更大上下文的模型；原始历史已保留。',
    );
    this.name = 'ContextCapacityError';
  }
}

export const assertContextFits = (
  messages: LLMMessage[],
  tools: ToolDefinition[],
  limits: ContextLimits,
): void => {
  if (countRequestTokens(messages, tools) > inputBudget(limits)) throw new ContextCapacityError();
};

/** Keep assistant/tool exchanges indivisible; discard pre-existing orphan exchanges. */
export const contextGroups = (messages: LLMMessage[]): LLMMessage[][] => {
  const groups: LLMMessage[][] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === 'tool') continue;
    if (msg.tool_calls?.length) {
      const group = [msg];
      while (messages[i + 1]?.role === 'tool') group.push(messages[++i]);
      const expected = new Set(msg.tool_calls.map((c) => c.id));
      const actual = group.slice(1).map((m) => m.tool_call_id);
      if (
        actual.length === expected.size &&
        new Set(actual).size === expected.size &&
        actual.every((id) => id && expected.has(id))
      )
        groups.push(group);
    } else groups.push([msg]);
  }
  return groups;
};

export interface ContextSelection {
  messages: LLMMessage[];
  archived: LLMMessage[];
  inputTokens: number;
}

export const selectContext = (
  all: LLMMessage[],
  tools: ToolDefinition[],
  limits: ContextLimits,
  notes?: LLMMessage,
): ContextSelection => {
  const groups = contextGroups(all);
  const latestUser = [...all].reverse().find((m) => m.role === 'user' && !m.contextType);
  const keep = new Set<number>();
  groups.forEach((group, index) => {
    if (
      group.some((m) => m.role === 'system' || m.contextType === 'reference' || m === latestUser) ||
      index === groups.length - 1
    )
      keep.add(index);
  });
  const assemble = () => {
    const result = groups.flatMap((g, i) => (keep.has(i) ? g : []));
    if (notes) {
      const firstHistory = result.findIndex((m) => m.role !== 'system');
      result.splice(firstHistory < 0 ? result.length : firstHistory, 0, notes);
    }
    return result;
  };
  // Never shorten the current user request, instructions, or unfinished tool parameters.
  assertContextFits(assemble(), tools, limits);
  for (let i = groups.length - 1; i >= 0; i--) {
    if (keep.has(i)) continue;
    keep.add(i);
    if (countRequestTokens(assemble(), tools) > inputBudget(limits)) {
      keep.delete(i);
      break;
    }
  }
  const messages = assemble();
  return {
    messages,
    archived: groups.flatMap((g, i) => (keep.has(i) ? [] : g)),
    inputTokens: Math.ceil(
      countRequestTokens(messages, tools) * Math.max(1, limits.estimateScale || 1),
    ),
  };
};
