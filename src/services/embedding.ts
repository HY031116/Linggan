/**
 * Embedding 服务 —— Worker Thread 隔离版。
 *
 * 根治方案：将 ONNX Runtime 推理移到独立 Worker Thread，隔离堆外内存（arena allocator）。
 * - 主进程不再加载 onnxruntime-node，nativeExternal 不再膨胀
 * - Worker 闲时自动销毁，arena 随进程释放归还 OS
 * - 对外 API（embed / embedBatch / cosineSimilarity）保持不变，调用方无需修改
 *
 * 闲时销毁策略：
 * - 10 分钟无推理请求 → terminate worker
 * - 下次请求重新创建（冷启动约 2-3 秒）
 * - 应用退出时 disposeEmbeddingWorker 主动销毁
 *
 * 模型缓存目录（models_dir）通过 workerData 显式传给 Worker，避免 Worker 模块
 * 内重新 getStoragePaths() 退化为 process.cwd()/data 而装错模型目录。
 */
import { Worker } from 'worker_threads';
import { logger } from '../utils/logger.js';
import { getStoragePaths } from '../config/index.js';

const IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 分钟无请求则销毁
const IDLE_CHECK_INTERVAL_MS = 60 * 1000; // 每分钟检查一次
const MODEL_NAME = 'Xenova/multilingual-e5-small';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let worker: Worker | null = null;
let workerReady = false;
let readyPromise: Promise<void> | null = null;
let requestId = 0;
let lastActiveTime = 0;
let idleCheckTimer: ReturnType<typeof setInterval> | null = null;

interface PendingRequest {
  resolve: (value: number[] | number[][]) => void;
  reject: (reason: Error) => void;
}

const pending = new Map<number, PendingRequest>();

/**
 * 创建 Worker 并等待模型加载完成。
 */
const createWorker = (): Promise<void> => {
  // 启动阶段 exit（error 事件未触发时）需要显式 reject readyPromise，否则 ensureWorker 永久挂起
  let startupReject: ((err: Error) => void) | null = null;
  readyPromise = new Promise<void>((resolve, reject) => {
    startupReject = reject;
    const onReady = () => {
      workerReady = true;
      lastActiveTime = Date.now();
      logger.info('Embedding worker 已就绪');
      resolve();
    };

    const onError = (err: Error) => {
      logger.error({ err }, 'Embedding worker 启动失败');
      worker = null;
      readyPromise = null;
      reject(err);
    };

    worker = new Worker(new URL('./embedding-worker.js', import.meta.url), {
      workerData: { models_dir: getStoragePaths().models_dir },
    });

    worker.on(
      'message',
      (msg: {
        type: string;
        id?: number;
        data?: unknown;
        message?: string;
        rss?: number;
        heapUsed?: number;
        heapTotal?: number;
        external?: number;
      }) => {
        if (msg.type === 'ready') {
          onReady();
          return;
        }

        if (msg.type === 'memory') {
          logger.info(
            {
              worker_rss: `${(msg.rss! / 1024 / 1024).toFixed(1)}MB`,
              worker_heapUsed: `${(msg.heapUsed! / 1024 / 1024).toFixed(1)}MB`,
              worker_heapTotal: `${(msg.heapTotal! / 1024 / 1024).toFixed(1)}MB`,
              worker_external: `${(msg.external! / 1024 / 1024).toFixed(1)}MB`,
            },
            'Worker 内存上报',
          );
          return;
        }

        if (msg.type === 'result' && msg.id !== undefined) {
          const req = pending.get(msg.id);
          if (req) {
            pending.delete(msg.id);
            req.resolve(msg.data as number[] | number[][]);
          }
          return;
        }

        if (msg.type === 'error' && msg.id !== undefined) {
          const req = pending.get(msg.id);
          if (req) {
            pending.delete(msg.id);
            req.reject(new Error(msg.message || 'Worker 推理失败'));
          }
          return;
        }
      },
    );

    worker.on('error', (err) => {
      logger.error({ err }, 'Embedding worker 异常');
      // 启动阶段错误
      if (!workerReady) {
        onError(err);
        return;
      }
      // 运行阶段错误：reject 所有 pending，销毁 worker
      rejectAllPending(err);
      terminateWorker();
    });

    worker.on('exit', (code) => {
      const wasReady = workerReady;
      logger.info({ code }, 'Embedding worker 已退出');
      // 退出即不再有任何结果返回：无论退出原因，唤醒所有等待者
      //（terminateWorker 路径已先 reject 并清空，此处幂等）
      rejectAllPending(new Error(`Worker 已退出 (code=${code})`));
      worker = null;
      workerReady = false;
      readyPromise = null;
      // 启动阶段退出（如模型加载崩溃且未走 error 事件）：readyPromise 永不结算会导致
      // ensureWorker 的 await 挂死，必须显式 reject
      if (!wasReady) {
        startupReject?.(new Error(`Embedding worker 启动失败（exit code=${code}）`));
      }
    });
  });

  return readyPromise;
};

/**
 * 确保 Worker 就绪（懒创建）。
 * 模型加载（含冷启动下载）必须有时限：加载路径挂在 worker 线程的网络请求上，
 * 没有任何天然超时——不限时会让 search_docs 永久挂起（2026-08-29 卡死 bug 的根因）。
 * 超时后终止 worker 并抛错，调用方（semanticSearch）退化为关键词检索。
 */
const WORKER_READY_TIMEOUT_MS = 120000;
const withReadyTimeout = (p: Promise<void>): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      terminateWorker(); // 终止挂起的加载，下次调用重新尝试（避免复用死 promise）
      reject(new Error('Embedding 模型加载超时（120 秒），本次检索退化为关键词模式'));
    }, WORKER_READY_TIMEOUT_MS);
    p.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (e: Error) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });

const ensureWorker = async (): Promise<void> => {
  if (worker && workerReady) return;
  if (readyPromise) {
    await withReadyTimeout(readyPromise);
    return;
  }
  await withReadyTimeout(createWorker());
};

/**
 * 启动闲时检查定时器。
 */
const startIdleCheck = (): void => {
  if (idleCheckTimer) return;
  idleCheckTimer = setInterval(() => {
    if (worker && workerReady && Date.now() - lastActiveTime > IDLE_TIMEOUT_MS) {
      logger.info(
        { idleMs: Date.now() - lastActiveTime, threshold: IDLE_TIMEOUT_MS },
        'Embedding worker 闲时超时，销毁释放内存',
      );
      terminateWorker();
    }
  }, IDLE_CHECK_INTERVAL_MS);
};

/**
 * 销毁 Worker，清理所有 pending 请求。
 */
const terminateWorker = (): void => {
  if (!worker) return;
  try {
    worker.terminate();
  } catch (err) {
    logger.warn({ err }, 'Worker terminate 失败');
  }
  worker = null;
  workerReady = false;
  readyPromise = null;
  rejectAllPending(new Error('Worker 已销毁'));
};

/**
 * Reject 所有 pending 请求（Worker 崩溃/销毁时调用）。
 */
const rejectAllPending = (error: Error): void => {
  for (const req of pending.values()) {
    req.reject(error);
  }
  pending.clear();
};

/**
 * 单请求超时兜底：worker 消息丢失/推理卡死时，保证调用方不会永久挂起。
 * 单条 30s；批量（大文档索引一次可含上百 chunk）放宽到 120s，
 * worker 真实崩溃/退出仍由 exit 事件即时 reject，不受此上限影响。
 */
const EMBED_REQUEST_TIMEOUT_MS = 30000;
const EMBED_BATCH_REQUEST_TIMEOUT_MS = 120000;
const withRequestTimeout = <T>(id: number, promise: Promise<T>, timeoutMs: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id); // 超时后结果作废，避免悬挂 pending 累积
      reject(new Error(`Embedding 请求超时（${timeoutMs / 1000}秒），请重试`));
    }, timeoutMs);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: Error) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });

/**
 * 单条文本 embedding。
 * API 保持不变，内部转发到 Worker。
 */
export const embed = async (text: string): Promise<number[]> => {
  await ensureWorker();
  lastActiveTime = Date.now();

  const id = ++requestId;
  const result = new Promise<number[]>((resolve, reject) => {
    pending.set(id, {
      resolve: (v) => resolve(v as number[]),
      reject,
    });
  });

  worker!.postMessage({ type: 'embed', id, text });

  return await withRequestTimeout(id, result, EMBED_REQUEST_TIMEOUT_MS);
};

/**
 * 批量文本 embedding。
 * API 保持不变，内部转发到 Worker。
 */
export const embedBatch = async (texts: string[]): Promise<number[][]> => {
  if (texts.length === 0) return [];
  await ensureWorker();
  lastActiveTime = Date.now();

  const id = ++requestId;
  const result = new Promise<number[][]>((resolve, reject) => {
    pending.set(id, {
      resolve: (v) => resolve(v as number[][]),
      reject,
    });
  });

  worker!.postMessage({ type: 'embedBatch', id, texts });

  return await withRequestTimeout(id, result, EMBED_BATCH_REQUEST_TIMEOUT_MS);
};

/**
 * 余弦相似度计算（纯计算，不依赖 Worker）。
 */
export const cosineSimilarity = (a: number[], b: number[]): number => {
  if (a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
  }
  return dot;
};

/**
 * 初始化 embedding 服务（启动闲时检查）。
 * 在 main.ts 应用就绪后调用。
 */
export const initEmbeddingService = (): void => {
  startIdleCheck();
  logger.info(
    { model: MODEL_NAME, idleTimeoutMs: IDLE_TIMEOUT_MS },
    'Embedding 服务已初始化（Worker 隔离模式）',
  );
};

/**
 * 销毁 embedding 服务（应用退出时调用）。
 */
export const disposeEmbeddingWorker = (): void => {
  if (idleCheckTimer) {
    clearInterval(idleCheckTimer);
    idleCheckTimer = null;
  }
  terminateWorker();
  logger.info('Embedding 服务已销毁');
};

export default {
  embed,
  embedBatch,
  cosineSimilarity,
  initEmbeddingService,
  disposeEmbeddingWorker,
};
