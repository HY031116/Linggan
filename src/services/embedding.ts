import { logger } from '../utils/logger.js';
import { getStoragePaths } from '../config/index.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pipeline: any = null;
let loadingPromise: Promise<void> | null = null;

const MODEL_NAME = 'Xenova/multilingual-e5-small';
const EMBEDDING_DIM = 384;

const getModelCacheDir = (): string => {
  return getStoragePaths().models_dir;
};

const ensurePipeline = async (): Promise<void> => {
  if (pipeline) return;

  if (loadingPromise) {
    await loadingPromise;
    return;
  }

  loadingPromise = (async () => {
    const cacheDir = getModelCacheDir();
    process.env.TRANSFORMERS_CACHE = cacheDir;

    const { pipeline: hfPipeline } = await import('@xenova/transformers');
    pipeline = await hfPipeline('feature-extraction', MODEL_NAME, {
      quantized: true,
    });

    logger.info({ model: MODEL_NAME, cacheDir }, 'Embedding 模型已加载');
  })();

  try {
    await loadingPromise;
  } finally {
    loadingPromise = null;
  }
};

export const embed = async (text: string): Promise<number[]> => {
  await ensurePipeline();
  const output = await pipeline(text, { pooling: 'mean', normalize: true });
  const data = output.data as Float32Array | number[];
  return Array.from(data);
};

export const embedBatch = async (texts: string[]): Promise<number[][]> => {
  if (texts.length === 0) return [];
  await ensurePipeline();
  const output = await pipeline(texts, { pooling: 'mean', normalize: true });
  const data = output.data as Float32Array | number[] | number[][];

  // batch 模式返回扁平数组或二维数组，统一处理
  if (Array.isArray(data[0])) {
    return data as number[][];
  }

  const flatData = data as Float32Array | number[];
  const results: number[][] = [];
  for (let i = 0; i < texts.length; i++) {
    results.push(Array.from(flatData.slice(i * EMBEDDING_DIM, (i + 1) * EMBEDDING_DIM)));
  }
  return results;
};

export const cosineSimilarity = (a: number[], b: number[]): number => {
  if (a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
  }
  return dot;
};

export const isModelLoaded = (): boolean => pipeline !== null;

export default {
  embed,
  embedBatch,
  cosineSimilarity,
  isModelLoaded,
};
