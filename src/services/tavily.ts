/**
 * Tavily API 服务层。
 *
 * 提供 AI 优化的搜索和网页内容提取能力，用于突破 LLM 知识截止日期限制。
 * Agent 通过 web_search / fetch_url 工具调用本服务。
 *
 * API 文档：https://docs.tavily.com/docs/rest-api/api-reference
 * 免费额度：1000 次/月
 */

import { getConfig } from '../config/index.js';
import { logger } from '../utils/logger.js';

const TAVILY_BASE_URL = 'https://api.tavily.com';
const REQUEST_TIMEOUT_MS = 30000;

export interface TavilySearchResult {
  title: string;
  url: string;
  content: string;
  score: number;
}

export interface TavilySearchResponse {
  query: string;
  answer: string | null;
  results: TavilySearchResult[];
  responseTime: number;
}

export interface TavilyExtractResult {
  url: string;
  rawContent: string;
}

/**
 * 获取 Tavily API Key。优先环境变量，其次配置文件。
 */
const getApiKey = (): string => {
  return process.env.TAVILY_API_KEY || getConfig().tavily.api_key;
};

/**
 * 搜索游戏相关信息。
 *
 * @param query 搜索关键词
 * @param options 可选参数
 *   - maxResults: 最大结果数（默认 5，上限 10）
 *   - searchDepth: 搜索深度 "basic" | "advanced"（默认 "basic"）
 *   - includeAnswer: 是否包含 AI 生成的答案（默认 true）
 */
export const tavilySearch = async (
  query: string,
  options: {
    maxResults?: number;
    searchDepth?: 'basic' | 'advanced';
    includeAnswer?: boolean;
  } = {},
): Promise<TavilySearchResponse> => {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error('Tavily API Key 未配置，请在设置中填写或设置 TAVILY_API_KEY 环境变量');
  }

  const { maxResults = 5, searchDepth = 'basic', includeAnswer = true } = options;

  const body = {
    api_key: apiKey,
    query,
    search_depth: searchDepth,
    max_results: Math.min(maxResults, 10),
    include_answer: includeAnswer,
    include_raw_content: false,
  };

  logger.debug({ query, maxResults, searchDepth }, 'Tavily 搜索请求');

  const response = await fetch(`${TAVILY_BASE_URL}/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Tavily 搜索失败: ${response.status} ${response.statusText} - ${errorText}`);
  }

  const data = (await response.json()) as {
    query?: string;
    answer?: string | null;
    results?: Array<{
      title?: string;
      url?: string;
      content?: string;
      score?: number;
    }>;
    response_time?: number;
  };

  const results: TavilySearchResult[] = (data.results || []).map((r) => ({
    title: r.title || '',
    url: r.url || '',
    content: r.content || '',
    score: r.score || 0,
  }));

  logger.info(
    { query, resultCount: results.length, responseTime: data.response_time },
    'Tavily 搜索成功',
  );

  return {
    query: data.query || query,
    answer: data.answer || null,
    results,
    responseTime: data.response_time || 0,
  };
};

/**
 * 提取指定 URL 的网页正文内容。
 *
 * @param urls 要提取的 URL（单个或多个）
 * @returns 每个 URL 的正文内容
 */
export const tavilyExtract = async (urls: string | string[]): Promise<TavilyExtractResult[]> => {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error('Tavily API Key 未配置，请在设置中填写或设置 TAVILY_API_KEY 环境变量');
  }

  const urlList = Array.isArray(urls) ? urls : [urls];
  if (urlList.length === 0) {
    return [];
  }

  for (const u of urlList) {
    if (!u.startsWith('http://') && !u.startsWith('https://')) {
      throw new Error(`不支持的 URL 协议：${u}，仅支持 http:// 和 https://`);
    }
  }

  const body = {
    api_key: apiKey,
    urls: urlList,
  };

  logger.debug({ urlCount: urlList.length }, 'Tavily 提取请求');

  const response = await fetch(`${TAVILY_BASE_URL}/extract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Tavily 提取失败: ${response.status} ${response.statusText} - ${errorText}`);
  }

  const data = (await response.json()) as {
    results?: Array<{
      url?: string;
      raw_content?: string;
    }>;
    failed?: Array<{
      url?: string;
      error?: string;
    }>;
  };

  const results: TavilyExtractResult[] = (data.results || []).map((r) => ({
    url: r.url || '',
    rawContent: r.raw_content || '',
  }));

  logger.info(
    {
      urlCount: urlList.length,
      successCount: results.length,
      failedCount: data.failed?.length || 0,
    },
    'Tavily 提取成功',
  );

  return results;
};

/**
 * 判断 Tavily 是否已配置（API Key 非空）。
 */
export const isTavilyConfigured = (): boolean => {
  return !!getApiKey().trim();
};
