import type { FinishReason } from '../../src/services/llm.js';

export type DeliveryStatus = 'complete' | 'empty' | 'truncated' | 'error';

/** Classify answer delivery separately from whether the harness recorded a task result. */
export const classifyDeliveryStatus = (
  content: string | undefined,
  finishReason: FinishReason | undefined,
): DeliveryStatus => {
  if (!content?.trim()) return 'empty';
  if (finishReason === 'length') return 'truncated';
  if (finishReason === 'tool_calls') return 'error';
  return 'complete';
};
