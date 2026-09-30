import type { Config } from '../config/index.js';

export interface VisionModelBinding {
  provider: string;
  model: string;
  source: 'current' | 'fallback';
}

/** 当前模型声明支持图片时优先使用它；旧 vision 配置继续作为备用。 */
export const resolveVisionModel = (
  config: Pick<Config, 'llm' | 'vision'>,
): VisionModelBinding | null => {
  const llm = config.llm;
  const model = llm?.model?.trim();
  if (
    llm?.provider &&
    model &&
    llm.model_capabilities?.[`${llm.provider}:${model}`]?.supports_images === true
  ) {
    return { provider: llm.provider, model, source: 'current' };
  }
  const vision = config.vision;
  if (vision?.provider && vision.model?.trim()) {
    return { provider: vision.provider, model: vision.model.trim(), source: 'fallback' };
  }
  return null;
};
