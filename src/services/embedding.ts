import { logger } from '../utils/logger.js';

type FeatureExtractionPipeline = any;

let embeddingPipeline: FeatureExtractionPipeline | null = null;
let isModelLoading = false;
let modelLoadPromise: Promise<FeatureExtractionPipeline> | null = null;
let transformersModule: any = null;
let moduleLoadError: Error | null = null;

const loadTransformersModule = async (): Promise<any> => {
  if (transformersModule) return transformersModule;
  if (moduleLoadError) throw moduleLoadError;

  try {
    const mod = await import('@xenova/transformers');
    mod.env.allowLocalModels = false;
    mod.env.useBrowserCache = false;
    transformersModule = mod;
    return transformersModule;
  } catch (error) {
    moduleLoadError = error as Error;
    logger.error({ error }, '加载 transformers 模块失败');
    throw error;
  }
};

const loadEmbeddingModel = async (): Promise<FeatureExtractionPipeline> => {
  if (embeddingPipeline) return embeddingPipeline;

  if (isModelLoading && modelLoadPromise) {
    return modelLoadPromise;
  }

  isModelLoading = true;

  modelLoadPromise = (async () => {
    try {
      const mod = await loadTransformersModule();
      const pipe = await mod.pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
      embeddingPipeline = pipe;
      logger.info('Embedding 模型已加载');
      return embeddingPipeline;
    } catch (error) {
      isModelLoading = false;
      modelLoadPromise = null;
      logger.error({ error }, 'Embedding 模型加载失败');
      throw error;
    }
  })();

  return modelLoadPromise;
};

export const generateEmbedding = async (text: string): Promise<number[]> => {
  const model = await loadEmbeddingModel();

  const result = await model(text, {
    pooling: 'mean',
    normalize: true,
  });

  const embedding = Array.from(result.data) as number[];
  return embedding;
};

export const cosineSimilarity = (a: number[], b: number[]): number => {
  if (a.length !== b.length) return 0;

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
};

export const isModelReady = (): boolean => {
  return embeddingPipeline !== null;
};

export const isEmbeddingAvailable = async (): Promise<boolean> => {
  try {
    await loadTransformersModule();
    return true;
  } catch {
    return false;
  }
};

export default {
  generateEmbedding,
  cosineSimilarity,
  isModelReady,
  loadEmbeddingModel,
  isEmbeddingAvailable,
};
