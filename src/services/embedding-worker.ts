/**
 * Embedding Worker 入口脚本。
 *
 * 在独立 Worker Thread 中运行 ONNX Runtime，隔离堆外内存（arena allocator）。
 * Worker 销毁时，arena 随进程释放归还 OS，根治主进程 4.7G 内存占用问题。
 *
 * 通信协议：
 * - 主 → Worker：{ type: 'embed'|'embedBatch', id, text|texts }
 * - Worker → 主：{ type: 'ready' } | { type: 'result', id, data } | { type: 'error', id, message } | { type: 'memory', rss, heapUsed }
 */
import { parentPort, workerData } from 'worker_threads';
import pino from 'pino';

/**
 * Worker 内独立 logger（不使用 pino-pretty transport，避免 worker 中再创建 worker 的递归问题）。
 * 输出格式为 JSON，由主进程的日志系统统一收集。
 */
const logger = pino({ level: 'info' });

// 模型缓存目录由主进程通过 workerData 显式传入（worker 自身无法访问 setDataPath 的状态，
// 若在本模块内重新 getStoragePaths() 会退化为 process.cwd()/data，生产环境会装错模型目录）。
// 注意：JS 版 @xenova/transformers 不读 TRANSFORMERS_CACHE 环境变量，
// 缓存目录必须在 import 后通过 env.cacheDir 设置（见 ensurePipeline）。
const modelsDir = (workerData as { models_dir?: string } | undefined)?.models_dir;
if (!modelsDir) {
  logger.warn('未从主进程收到 models_dir，模型缓存目录可能不正确');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pipeline: any = null;
let loadingPromise: Promise<void> | null = null;

const MODEL_NAME = 'Xenova/multilingual-e5-small';
const EMBEDDING_DIM = 384;
const MEMORY_REPORT_INTERVAL_MS = 5 * 60 * 1000;

/**
 * 懒加载 embedding pipeline。
 * 通过动态 import 确保 @xenova/transformers 只在 Worker 中加载，主进程不受影响。
 */
const ensurePipeline = async (): Promise<void> => {
  if (pipeline) return;
  if (loadingPromise) {
    await loadingPromise;
    return;
  }

  loadingPromise = (async () => {
    const { pipeline: hfPipeline, env } = await import('@xenova/transformers');
    // 国内直连 huggingface.co 会长时间挂起（下载无超时），改用镜像站。
    // 模型已全部缓存时不会触发远程请求，此设置无副作用。
    env.remoteHost = 'https://hf-mirror.com';
    if (modelsDir) {
      env.cacheDir = modelsDir;
    }
    pipeline = await hfPipeline('feature-extraction', MODEL_NAME, {
      quantized: true,
    });
    logger.info({ model: MODEL_NAME, pid: process.pid }, 'Worker: Embedding 模型已加载');
    parentPort?.postMessage({ type: 'ready' });
  })();

  try {
    await loadingPromise;
  } finally {
    loadingPromise = null;
  }
};

/**
 * 处理单条文本 embedding 请求。
 */
const handleEmbed = async (id: number, text: string): Promise<void> => {
  const output = await pipeline(text, { pooling: 'mean', normalize: true });
  const data = output.data as Float32Array | number[];
  parentPort?.postMessage({ type: 'result', id, data: Array.from(data) });
};

/**
 * 处理批量 embedding 请求。
 * batch 模式返回扁平数组或二维数组，统一处理。
 */
const handleEmbedBatch = async (id: number, texts: string[]): Promise<void> => {
  const output = await pipeline(texts, { pooling: 'mean', normalize: true });
  const data = output.data as Float32Array | number[] | number[][];

  const results: number[][] = [];
  if (Array.isArray(data[0])) {
    for (const row of data as number[][]) {
      results.push(Array.from(row));
    }
  } else {
    const flatData = data as Float32Array | number[];
    for (let i = 0; i < texts.length; i++) {
      results.push(Array.from(flatData.slice(i * EMBEDDING_DIM, (i + 1) * EMBEDDING_DIM)));
    }
  }
  parentPort?.postMessage({ type: 'result', id, data: results });
};

/**
 * 周期性上报 Worker 内存，供主线程监控 arena 膨胀趋势。
 */
const startMemoryReporting = (): void => {
  setInterval(() => {
    const m = process.memoryUsage();
    parentPort?.postMessage({
      type: 'memory',
      rss: m.rss,
      heapUsed: m.heapUsed,
      heapTotal: m.heapTotal,
      external: m.external,
    });
  }, MEMORY_REPORT_INTERVAL_MS);
};

// 消息处理
parentPort?.on(
  'message',
  async (req: { type: string; id: number; text?: string; texts?: string[] }) => {
    try {
      await ensurePipeline();

      if (req.type === 'embed' && req.text !== undefined) {
        await handleEmbed(req.id, req.text);
      } else if (req.type === 'embedBatch' && req.texts !== undefined) {
        if (req.texts.length === 0) {
          parentPort?.postMessage({ type: 'result', id: req.id, data: [] });
        } else {
          await handleEmbedBatch(req.id, req.texts);
        }
      }
    } catch (error) {
      logger.error({ error, reqType: req.type, id: req.id }, 'Worker: embedding 推理失败');
      parentPort?.postMessage({
        type: 'error',
        id: req.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
);

// 启动内存上报
startMemoryReporting();
logger.info({ pid: process.pid }, 'Worker: embedding worker 已启动');
