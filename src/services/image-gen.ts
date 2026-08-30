/**
 * AI 生图服务层。
 *
 * 支持智谱 CogView（同步返回）与通义万相 DashScope（异步任务轮询）两家服务商，
 * Agent 通过 generate_image 工具调用本服务。图片统一下载保存到
 * `projects/<projectId>/assets/`，以相对路径 `assets/<file>` 供 Markdown 引用——
 * 远端 URL 是临时链接（智谱 30 天 / 万相 24 小时失效），必须转存本地。
 *
 * API 文档：
 * - 智谱：https://docs.bigmodel.cn（CogView 系列，同步）
 * - 通义万相：https://help.aliyun.com/zh/model-studio/text-to-image-api-reference（DashScope 原生异步）
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { getConfig, getStoragePaths } from '../config/index.js';
import { logger } from '../utils/logger.js';

const REQUEST_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 2_000;
const POLL_MAX_ATTEMPTS = 60; // 60 × 2s = 最长等待 2 分钟

export type ImageGenProvider = 'zhipu' | 'dashscope';
export type ImageOrientation = 'square' | 'landscape' | 'portrait';

/** 服务商默认模型（config.imageGen.model 留空时使用） */
export const IMAGE_GEN_PROVIDER_DEFAULTS: Record<ImageGenProvider, string> = {
  zhipu: 'cogview-3-flash',
  dashscope: 'wanx2.1-t2i-turbo',
};

// 各服务商尺寸预设：同一 orientation 映射为各家支持的取值（万相 size 用 `*` 分隔）
const SIZE_PRESETS: Record<ImageGenProvider, Record<ImageOrientation, string>> = {
  zhipu: { square: '1024x1024', landscape: '1344x768', portrait: '768x1344' },
  dashscope: { square: '1024*1024', landscape: '1280*720', portrait: '720*1280' },
};

export interface GeneratedImage {
  fileName: string;
  /** 本地绝对路径 */
  filePath: string;
  /** 相对引用（相对文档所在目录），可直接用于 Markdown：assets/<file> */
  relativeRef: string;
  provider: ImageGenProvider;
  model: string;
}

const getImageGenConfig = () => {
  return getConfig().imageGen;
};

export const isImageGenConfigured = (): boolean => {
  return !!getImageGenConfig().api_key.trim();
};

/** projectId 由服务端生成（proj_ + hex 切片），白名单校验防路径穿越 */
const assertValidProjectId = (projectId: string): void => {
  if (!/^proj_[A-Za-z0-9]+$/.test(projectId)) {
    throw new Error(`非法的项目 ID：${projectId}`);
  }
};

interface DownloadedImage {
  buffer: Buffer;
  contentType: string | null;
}

const downloadImage = async (url: string): Promise<DownloadedImage> => {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`不支持的图片地址协议：${parsed.protocol}，仅支持 http:// 和 https://`);
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`图片下载失败: ${response.status} ${response.statusText}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length < 100) {
    throw new Error('图片下载失败：返回内容为空或过小');
  }
  return { buffer, contentType: response.headers.get('content-type') };
};

const extFromContentType = (contentType: string | null): string => {
  if (contentType?.includes('jpeg')) return 'jpg';
  if (contentType?.includes('webp')) return 'webp';
  return 'png';
};

/** 智谱 CogView：同步接口，直接返回图片 URL */
const callZhipu = async (
  apiKey: string,
  model: string,
  prompt: string,
  size: string,
): Promise<string> => {
  const response = await fetch('https://open.bigmodel.cn/api/paas/v4/images/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, prompt, size }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`智谱生图失败: ${response.status} ${response.statusText} - ${errorText}`);
  }

  const data = (await response.json()) as { data?: Array<{ url?: string }> };
  const url = data.data?.[0]?.url;
  if (!url) {
    throw new Error('智谱生图失败：响应中没有图片 URL');
  }

  logger.debug({ model, size }, '智谱生图成功，开始下载');
  return url;
};

/** 通义万相：DashScope 原生异步接口，创建任务后轮询结果 */
const callDashscope = async (
  apiKey: string,
  model: string,
  prompt: string,
  size: string,
  pollIntervalMs: number,
): Promise<string> => {
  const createResponse = await fetch(
    'https://dashscope.aliyuncs.com/api/v1/services/aigc/text2image/image-synthesis',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        // DashScope HTTP 异步调用必选 header，缺失会报"不支持同步调用"
        'X-DashScope-Async': 'enable',
      },
      body: JSON.stringify({ model, input: { prompt }, parameters: { size, n: 1 } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );

  if (!createResponse.ok) {
    const errorText = await createResponse.text();
    throw new Error(
      `通义万相任务创建失败: ${createResponse.status} ${createResponse.statusText} - ${errorText}`,
    );
  }

  const created = (await createResponse.json()) as { output?: { task_id?: string } };
  const taskId = created.output?.task_id;
  if (!taskId) {
    throw new Error('通义万相任务创建失败：响应中没有 task_id');
  }

  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));

    const taskResponse = await fetch(`https://dashscope.aliyuncs.com/api/v1/tasks/${taskId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!taskResponse.ok) {
      const errorText = await taskResponse.text();
      throw new Error(
        `通义万相任务查询失败: ${taskResponse.status} ${taskResponse.statusText} - ${errorText}`,
      );
    }

    const task = (await taskResponse.json()) as {
      output?: { task_status?: string; results?: Array<{ url?: string }>; message?: string };
    };
    const status = task.output?.task_status;

    if (status === 'SUCCEEDED') {
      const url = task.output?.results?.[0]?.url;
      if (!url) {
        throw new Error('通义万相任务成功但响应中没有图片 URL');
      }
      logger.debug({ taskId, model, size }, '通义万相生图成功，开始下载');
      return url;
    }
    if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
      throw new Error(
        `通义万相生成失败（${status}）${task.output?.message ? `：${task.output.message}` : ''}`,
      );
    }
    // PENDING / RUNNING 继续轮询
  }

  throw new Error('通义万相生成超时：任务长时间未完成，请稍后重试');
};

/**
 * 生成一张图片并保存到项目 assets 目录。
 *
 * @param options.prompt 图片描述
 * @param options.projectId 当前项目 ID（决定 assets 落盘位置）
 * @param options.orientation 画面方向，默认正方形
 * @param options.pollIntervalMs 万相轮询间隔（毫秒），仅测试注入用
 */
export const generateImage = async (options: {
  prompt: string;
  projectId: string;
  orientation?: ImageOrientation;
  pollIntervalMs?: number;
}): Promise<GeneratedImage> => {
  const { prompt, projectId, orientation = 'square', pollIntervalMs = POLL_INTERVAL_MS } = options;

  if (!prompt.trim()) {
    throw new Error('生图 prompt 不能为空');
  }
  assertValidProjectId(projectId);

  const cfg = getImageGenConfig();
  if (!cfg.api_key.trim()) {
    throw new Error('图像生成 API Key 未配置，请在设置 → 图像生成 中填写');
  }

  const provider = cfg.provider;
  const model = cfg.model.trim() || IMAGE_GEN_PROVIDER_DEFAULTS[provider];
  const size = SIZE_PRESETS[provider][orientation];

  const remoteUrl =
    provider === 'zhipu'
      ? await callZhipu(cfg.api_key.trim(), model, prompt, size)
      : await callDashscope(cfg.api_key.trim(), model, prompt, size, Math.max(50, pollIntervalMs));

  const { buffer, contentType } = await downloadImage(remoteUrl);

  const assetsDir = path.join(getStoragePaths().docs_dir, projectId, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });

  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const fileName = `img_${stamp}_${randomUUID().replace(/-/g, '').slice(0, 6)}.${extFromContentType(contentType)}`;
  const filePath = path.join(assetsDir, fileName);
  fs.writeFileSync(filePath, buffer);

  logger.info({ provider, model, filePath }, '生图已保存到本地');

  return {
    fileName,
    filePath,
    relativeRef: `assets/${fileName}`,
    provider,
    model,
  };
};
