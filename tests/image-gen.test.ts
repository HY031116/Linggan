/**
 * image-gen 服务层单元测试
 *
 * 覆盖点：
 * - 未配置 API Key 时 isImageGenConfigured=false 且 generateImage 报友好错误
 * - 智谱：同步接口请求形状（端点/Bearer/默认模型/size 映射）+ 响应解析 + 下载落盘
 * - 通义万相：异步任务创建（X-DashScope-Async header + size 星号格式 + n:1）+ 轮询 + 下载落盘
 * - 万相任务失败（FAILED）与轮询超时
 * - 非法 projectId（路径穿越防御）
 * - 响应无图片 URL / 下载失败 / 下载内容为空
 * - 跨平台铁律：真实 fs 写入用 os.tmpdir() 唯一临时目录，afterAll 清理
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { mockGetConfig, mockGetStoragePaths } = vi.hoisted(() => ({
  mockGetConfig: vi.fn(),
  mockGetStoragePaths: vi.fn(),
}));

vi.mock('../src/config/index.js', () => ({
  getConfig: mockGetConfig,
  getStoragePaths: mockGetStoragePaths,
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  generateImage,
  isImageGenConfigured,
  IMAGE_GEN_PROVIDER_DEFAULTS,
} from '../src/services/image-gen.js';

// 服务层读取 getConfig().imageGen —— mock 需包一层完整 config 形状
const imgCfg = (provider: string, api_key: string, model = '') => ({
  imageGen: { provider, api_key, model },
});

// ============ 临时目录（真实 fs 落盘验证） ============

const tmpRoot = path.join(os.tmpdir(), `linggan-image-gen-test-${process.pid}-${Date.now()}`);
const docsDir = path.join(tmpRoot, 'projects');

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ============ Mock fetch ============

const fetchMock = vi.fn();

const jsonResponse = (body: unknown, ok = true, status = 200) => ({
  ok,
  status,
  statusText: ok ? 'OK' : 'Error',
  headers: new Headers({ 'content-type': 'application/json' }),
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const imageResponse = (contentType = 'image/png', size = 2048) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: new Headers({ 'content-type': contentType }),
  arrayBuffer: async () => new Uint8Array(size).buffer,
});

// ============ Tests ============

describe('image-gen 服务层', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    fs.mkdirSync(path.join(docsDir, 'proj_test'), { recursive: true });
    mockGetStoragePaths.mockReturnValue({ docs_dir: docsDir });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('配置检查', () => {
    it('API Key 为空时 isImageGenConfigured 返回 false', () => {
      mockGetConfig.mockReturnValue(imgCfg('zhipu', ''));
      expect(isImageGenConfigured()).toBe(false);
    });

    it('API Key 非空时 isImageGenConfigured 返回 true', () => {
      mockGetConfig.mockReturnValue(imgCfg('zhipu', 'test-key'));
      expect(isImageGenConfigured()).toBe(true);
    });

    it('未配置 Key 时 generateImage 报友好错误且不发起请求', async () => {
      mockGetConfig.mockReturnValue(imgCfg('zhipu', ''));
      await expect(generateImage({ prompt: '一张图', projectId: 'proj_test' })).rejects.toThrow(
        '图像生成 API Key 未配置',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('projectId 校验', () => {
    it('非法 projectId（路径穿越）被拒绝且不发起请求', async () => {
      mockGetConfig.mockReturnValue(imgCfg('zhipu', 'k'));
      await expect(
        generateImage({ prompt: '一张图', projectId: 'proj_../../../etc' }),
      ).rejects.toThrow('非法的项目 ID');
      await expect(generateImage({ prompt: '一张图', projectId: 'abc' })).rejects.toThrow(
        '非法的项目 ID',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('智谱 CogView', () => {
    it('同步生成成功：请求形状正确 + 图片落盘 + 返回相对引用', async () => {
      mockGetConfig.mockReturnValue(imgCfg('zhipu', 'zp-key'));

      fetchMock
        .mockResolvedValueOnce(
          jsonResponse({ created: 1, data: [{ url: 'https://img.example.com/a.png' }] }),
        )
        .mockResolvedValueOnce(imageResponse());

      const result = await generateImage({
        prompt: '赛博朋克风格酒馆',
        projectId: 'proj_test',
      });

      // 请求形状：端点 + Bearer + 默认模型 + 默认 size
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://open.bigmodel.cn/api/paas/v4/images/generations');
      expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer zp-key' });
      const body = JSON.parse((init as RequestInit).body as string);
      expect(body).toEqual({
        model: 'cogview-3-flash',
        prompt: '赛博朋克风格酒馆',
        size: '1024x1024',
      });

      // 落盘：docs_dir/proj_test/assets/img_*.png
      expect(fs.existsSync(result.filePath)).toBe(true);
      expect(path.dirname(result.filePath)).toBe(path.join(docsDir, 'proj_test', 'assets'));
      expect(path.basename(result.filePath)).toMatch(/^img_\d{8}_\d{6}_[0-9a-f]{6}\.png$/);
      expect(result.relativeRef).toMatch(/^assets\/img_\d{8}_\d{6}_[0-9a-f]{6}\.png$/);
      expect(result.provider).toBe('zhipu');
      expect(result.model).toBe('cogview-3-flash');
    });

    it('landscape 映射为智谱横向尺寸', async () => {
      mockGetConfig.mockReturnValue(imgCfg('zhipu', 'k', 'cogview-4'));

      fetchMock
        .mockResolvedValueOnce(jsonResponse({ data: [{ url: 'https://img.example.com/b.png' }] }))
        .mockResolvedValueOnce(imageResponse());

      await generateImage({ prompt: '横版场景', projectId: 'proj_test', orientation: 'landscape' });

      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.size).toBe('1344x768');
      expect(body.model).toBe('cogview-4');
    });

    it('响应中没有图片 URL 时报错', async () => {
      mockGetConfig.mockReturnValue(imgCfg('zhipu', 'k'));
      fetchMock.mockResolvedValueOnce(jsonResponse({ data: [{}] }));

      await expect(generateImage({ prompt: 'x', projectId: 'proj_test' })).rejects.toThrow(
        '响应中没有图片 URL',
      );
    });

    it('API 返回错误状态时报错', async () => {
      mockGetConfig.mockReturnValue(imgCfg('zhipu', 'k'));
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'quota' }, false, 429));

      await expect(generateImage({ prompt: 'x', projectId: 'proj_test' })).rejects.toThrow(
        '智谱生图失败: 429',
      );
    });
  });

  describe('通义万相 DashScope', () => {
    it('异步任务成功：请求形状正确 + 轮询到 SUCCEEDED + 图片落盘', async () => {
      mockGetConfig.mockReturnValue(imgCfg('dashscope', 'ds-key', 'wanx2.1-t2i-turbo'));

      fetchMock
        .mockResolvedValueOnce(jsonResponse({ output: { task_id: 'task_1' } }))
        .mockResolvedValueOnce(jsonResponse({ output: { task_status: 'PENDING' } }))
        .mockResolvedValueOnce(
          jsonResponse({
            output: {
              task_status: 'SUCCEEDED',
              results: [{ url: 'https://img.example.com/c.png' }],
            },
          }),
        )
        .mockResolvedValueOnce(imageResponse());

      const result = await generateImage({
        prompt: '水墨风格山水',
        projectId: 'proj_test',
        pollIntervalMs: 10,
      });

      expect(fetchMock).toHaveBeenCalledTimes(4);

      // 创建任务请求：端点 + 异步 header + size 星号格式 + n:1
      const [createUrl, createInit] = fetchMock.mock.calls[0];
      expect(createUrl).toBe(
        'https://dashscope.aliyuncs.com/api/v1/services/aigc/text2image/image-synthesis',
      );
      expect((createInit as RequestInit).headers).toMatchObject({
        Authorization: 'Bearer ds-key',
        'X-DashScope-Async': 'enable',
      });
      const createBody = JSON.parse((createInit as RequestInit).body as string);
      expect(createBody).toEqual({
        model: 'wanx2.1-t2i-turbo',
        input: { prompt: '水墨风格山水' },
        parameters: { size: '1024*1024', n: 1 },
      });

      // 轮询请求命中任务查询端点
      expect(fetchMock.mock.calls[1][0]).toBe('https://dashscope.aliyuncs.com/api/v1/tasks/task_1');
      expect(fetchMock.mock.calls[2][0]).toBe('https://dashscope.aliyuncs.com/api/v1/tasks/task_1');

      // 落盘
      expect(fs.existsSync(result.filePath)).toBe(true);
      expect(result.provider).toBe('dashscope');
      expect(result.relativeRef).toMatch(/^assets\/img_.*\.png$/);
    });

    it('任务失败（FAILED）时报错并带状态', async () => {
      mockGetConfig.mockReturnValue(imgCfg('dashscope', 'k'));

      fetchMock
        .mockResolvedValueOnce(jsonResponse({ output: { task_id: 'task_2' } }))
        .mockResolvedValueOnce(
          jsonResponse({ output: { task_status: 'FAILED', message: '内容审核未通过' } }),
        );

      await expect(
        generateImage({ prompt: 'x', projectId: 'proj_test', pollIntervalMs: 10 }),
      ).rejects.toThrow('通义万相生成失败（FAILED）：内容审核未通过');
    });

    it('轮询超时报错', async () => {
      mockGetConfig.mockReturnValue(imgCfg('dashscope', 'k'));

      fetchMock
        .mockResolvedValueOnce(jsonResponse({ output: { task_id: 'task_3' } }))
        .mockResolvedValue(jsonResponse({ output: { task_status: 'PENDING' } }));

      await expect(
        generateImage({ prompt: 'x', projectId: 'proj_test', pollIntervalMs: 10 }),
      ).rejects.toThrow('通义万相生成超时');
      // 创建 1 次 + 轮询 POLL_MAX_ATTEMPTS 次
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(60);
    });
  });

  describe('图片下载', () => {
    it('下载失败（非 200）时报错', async () => {
      mockGetConfig.mockReturnValue(imgCfg('zhipu', 'k'));

      fetchMock
        .mockResolvedValueOnce(jsonResponse({ data: [{ url: 'https://img.example.com/d.png' }] }))
        .mockResolvedValueOnce({ ok: false, status: 403, statusText: 'Forbidden' });

      await expect(generateImage({ prompt: 'x', projectId: 'proj_test' })).rejects.toThrow(
        '图片下载失败: 403',
      );
    });

    it('下载内容为空时报错', async () => {
      mockGetConfig.mockReturnValue(imgCfg('zhipu', 'k'));

      fetchMock
        .mockResolvedValueOnce(jsonResponse({ data: [{ url: 'https://img.example.com/e.png' }] }))
        .mockResolvedValueOnce(imageResponse('image/png', 10));

      await expect(generateImage({ prompt: 'x', projectId: 'proj_test' })).rejects.toThrow(
        '返回内容为空或过小',
      );
    });

    it('jpeg 内容类型映射为 .jpg 扩展名', async () => {
      mockGetConfig.mockReturnValue(imgCfg('zhipu', 'k'));

      fetchMock
        .mockResolvedValueOnce(jsonResponse({ data: [{ url: 'https://img.example.com/f' }] }))
        .mockResolvedValueOnce(imageResponse('image/jpeg'));

      const result = await generateImage({ prompt: 'x', projectId: 'proj_test' });
      expect(result.fileName.endsWith('.jpg')).toBe(true);
    });
  });

  describe('预设导出', () => {
    it('服务商默认模型注册表内容正确', () => {
      expect(IMAGE_GEN_PROVIDER_DEFAULTS.zhipu).toBe('cogview-3-flash');
      expect(IMAGE_GEN_PROVIDER_DEFAULTS.dashscope).toBe('wanx2.1-t2i-turbo');
    });
  });
});
