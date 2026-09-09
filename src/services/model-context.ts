import type { Config } from '../config/index.js';
import { resolveModelSpec } from './providers.js';
import { makeContextLimits } from './context-budget.js';

export const modelContextKey = (provider: string, model: string): string => `${provider}:${model}`;

/** Settings forms often submit the old numeric fields when changing model identity. */
export const normalizeContextSwitch = (
  current: Config['llm'],
  next: Config['llm'],
): Config['llm'] => {
  if (current.provider === next.provider && current.model === next.model) return next;
  const profiles = {
    ...current.model_contexts,
    ...next.model_contexts,
    [modelContextKey(current.provider, current.model)]: {
      context_window: current.context_window,
      max_tokens: current.max_tokens,
    },
  };
  const saved = profiles[modelContextKey(next.provider, next.model)];
  const spec = resolveModelSpec(next.provider, next.model);
  const window =
    next.context_window !== current.context_window
      ? next.context_window
      : (saved?.context_window ?? spec?.contextWindow ?? 16384);
  const output =
    next.max_tokens !== current.max_tokens
      ? next.max_tokens
      : (saved?.max_tokens ?? Math.min(current.max_tokens, spec?.maxOutputTokens ?? 4096));
  const limits = makeContextLimits(
    Math.min(window, spec?.contextWindow ?? window),
    Math.min(output, spec?.maxOutputTokens ?? output),
  );
  return {
    ...next,
    model_contexts: profiles,
    context_window: limits.contextWindow,
    max_tokens: limits.outputTokens,
  };
};

/** Model-specific values; unknown experts never inherit the coordinator's window. */
export const resolveContextLimits = (config: Config, provider: string, model: string) => {
  const active = config.llm.provider === provider && config.llm.model === model;
  const saved = config.llm.model_contexts?.[modelContextKey(provider, model)];
  const spec = resolveModelSpec(provider || '', model || '');
  const window = active
    ? config.llm.context_window
    : (saved?.context_window ?? spec?.contextWindow ?? 16384);
  const requestedOutput = active ? config.llm.max_tokens : (saved?.max_tokens ?? 4096);
  return makeContextLimits(
    Math.min(window || 16384, spec?.contextWindow ?? window ?? 16384),
    Math.min(requestedOutput || 4096, spec?.maxOutputTokens ?? requestedOutput ?? 4096),
  );
};
