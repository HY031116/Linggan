import { logger } from './logger.js';

/**
 * 主进程内存采样器（诊断工具，定位 4.7G 内存占用根因）。
 *
 * 设计原理（第一性原则）：
 * - process.memoryUsage() 返回 rss / heapTotal / heapUsed / external / arrayBuffers
 * - V8 堆 = heapUsed（JS 对象，受 GC 管理）
 * - V8 管理的堆外 = external（TypedArray 等）+ arrayBuffers（Buffer）
 * - 原生模块堆外 = rss - heapTotal - external（ONNX arena、sql.js WASM 堆等 C++ malloc）
 *   → 这部分 V8 GC 管不到，是 4.7G 主因的最可疑来源
 *
 * 采样策略：
 * 1. 周期采样（5 分钟）—— 看缓慢累积趋势
 * 2. embed/embedBatch 前后 —— 看 ONNX 推理瞬时增量是否回收
 * 3. startup —— 建立基线
 *
 * 诊断完成后可整体移除本文件 + 三处调用点。
 */

interface Sample {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
  /** 推断的原生模块堆外内存 = rss - heapTotal - external（ONNX arena 等） */
  nativeExternal: number;
}

let lastSample: Sample | null = null;
let periodicTimer: ReturnType<typeof setInterval> | null = null;

const PERIODIC_INTERVAL_MS = 5 * 60 * 1000; // 5 分钟

const takeSample = (): Sample => {
  const m = process.memoryUsage();
  const nativeExternal = m.rss - m.heapTotal - m.external;
  return {
    rss: m.rss,
    heapTotal: m.heapTotal,
    heapUsed: m.heapUsed,
    external: m.external,
    arrayBuffers: m.arrayBuffers,
    nativeExternal: nativeExternal > 0 ? nativeExternal : 0,
  };
};

const formatMB = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)}MB`;

const logSample = (sample: Sample, trigger: string): void => {
  const delta = lastSample
    ? {
        rss: sample.rss - lastSample.rss,
        nativeExternal: sample.nativeExternal - lastSample.nativeExternal,
        heapUsed: sample.heapUsed - lastSample.heapUsed,
      }
    : null;

  logger.info(
    {
      trigger,
      rss: formatMB(sample.rss),
      heapTotal: formatMB(sample.heapTotal),
      heapUsed: formatMB(sample.heapUsed),
      external: formatMB(sample.external),
      arrayBuffers: formatMB(sample.arrayBuffers),
      nativeExternal: formatMB(sample.nativeExternal),
      delta_rss: delta ? formatMB(delta.rss) : null,
      delta_native: delta ? formatMB(delta.nativeExternal) : null,
      delta_heapUsed: delta ? formatMB(delta.heapUsed) : null,
    },
    '内存采样',
  );

  lastSample = sample;
};

/** 事件触发采样（如 embed 前后） */
export const sampleMemory = (trigger: string): void => {
  logSample(takeSample(), trigger);
};

/** 启动周期采样（主进程就绪后调用） */
export const startMemorySampling = (): void => {
  if (periodicTimer) return;
  sampleMemory('startup');
  periodicTimer = setInterval(() => {
    sampleMemory('periodic');
  }, PERIODIC_INTERVAL_MS);
  logger.info({ intervalMs: PERIODIC_INTERVAL_MS }, '内存周期采样已启动');
};

/** 停止周期采样（应用退出前调用） */
export const stopMemorySampling = (): void => {
  if (periodicTimer) {
    clearInterval(periodicTimer);
    periodicTimer = null;
    sampleMemory('shutdown');
  }
};
