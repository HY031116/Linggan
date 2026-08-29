/*
 * web tools via Tavily: web_search / fetch_url (READ_ONLY)
 */
import { registerTool } from '../tools.js';
import { tavilySearch, tavilyExtract, isTavilyConfigured } from '../../services/tavily.js';
import { z } from 'zod';
import { handleToolError } from './shared.js';

/**
 * web_search：通过 Tavily API 搜索网络信息。
 *
 * 用于突破 LLM 知识截止日期限制，获取任意游戏的最新信息。
 * 典型场景：游戏拆解时搜索游戏 wiki/评测/攻略，补充 LLM 不知道的事实。
 *
 * 权限：归入 READ_ONLY_TOOLS，Ask/Edit 模式均可用（只读搜索，不修改文档）
 * executionMode: 'parallel'（无副作用，可与其他读工具并行）
 *
 * 参数：query（必填）+ max_results（可选，默认 5，上限 10）
 */
export const registerWebSearchTool = (): void => {
  registerTool({
    definition: {
      name: 'web_search',
      description:
        '通过网络搜索获取最新信息（基于 Tavily API）。用于补充知识截止日期之后的信息、验证不确定的事实、获取游戏 wiki/评测/攻略等。每次搜索返回多个结果（标题+URL+摘要+相关性评分）。需要先在设置中配置 Tavily API Key。Ask/Edit模式均可用（只读）。',
      parameters: [
        {
          name: 'query',
          type: 'string',
          description: '搜索关键词，建议包含游戏名和具体查询内容（如"原神 元素反应系统 机制"）',
          required: true,
        },
        {
          name: 'max_results',
          type: 'number',
          description: '最大返回结果数（默认5，上限10）',
          required: false,
        },
      ],
    },
    paramSchema: z.object({
      query: z.string().min(1),
      max_results: z.number().int().min(1).max(10).optional(),
    }),
    executionMode: 'parallel',
    handler: async (args) => {
      const query = args.query as string;
      const maxResults = args.max_results as number | undefined;

      if (!isTavilyConfigured()) {
        return {
          success: false,
          content: '',
          error: 'Tavily API Key 未配置。请在设置中填写 Tavily API Key 后使用联网搜索功能。',
        };
      }

      try {
        const response = await tavilySearch(query, { maxResults });

        // 格式化搜索结果为 Markdown
        let output = `## 搜索结果：${query}\n\n`;

        if (response.answer) {
          output += `**AI 摘要**：${response.answer}\n\n`;
        }

        if (response.results.length === 0) {
          output += '未找到相关结果。\n';
        } else {
          for (let i = 0; i < response.results.length; i++) {
            const r = response.results[i];
            output += `### ${i + 1}. ${r.title}\n`;
            output += `- **URL**：${r.url}\n`;
            output += `- **相关性**：${(r.score * 100).toFixed(0)}%\n`;
            output += `- **内容**：${r.content}\n\n`;
          }
        }

        output += `_搜索耗时 ${response.responseTime.toFixed(1)}s，共 ${response.results.length} 条结果_\n`;

        return {
          success: true,
          content: output,
        };
      } catch (error) {
        return handleToolError(error, 'web_search');
      }
    },
  });
};

/**
 * fetch_url：通过 Tavily Extract API 提取指定网页正文。
 *
 * 用于深入阅读某个搜索结果的完整内容。
 * 典型工作流：web_search 找到相关 URL → fetch_url 提取正文 → 基于内容分析。
 *
 * 权限：归入 READ_ONLY_TOOLS，Ask/Edit 模式均可用
 * executionMode: 'parallel'（无副作用）
 *
 * 参数：url（必填）
 */
export const registerFetchUrlTool = (): void => {
  registerTool({
    definition: {
      name: 'fetch_url',
      description:
        '提取指定网页的正文内容（基于 Tavily Extract API）。用于深入阅读搜索结果的完整内容。返回清洁文本（已去除 HTML 标签、广告等噪音）。需要先在设置中配置 Tavily API Key。Ask/Edit模式均可用（只读）。',
      parameters: [
        {
          name: 'url',
          type: 'string',
          description: '要提取内容的网页 URL（必须是 http:// 或 https:// 开头的完整 URL）',
          required: true,
        },
      ],
    },
    paramSchema: z.object({
      url: z
        .string()
        .url()
        .refine((u) => u.startsWith('http://') || u.startsWith('https://'), {
          message: '仅支持 http:// 和 https:// 协议',
        }),
    }),
    executionMode: 'parallel',
    handler: async (args) => {
      const url = args.url as string;

      if (!isTavilyConfigured()) {
        return {
          success: false,
          content: '',
          error: 'Tavily API Key 未配置。请在设置中填写 Tavily API Key 后使用网页提取功能。',
        };
      }

      try {
        const results = await tavilyExtract(url);

        if (results.length === 0) {
          return {
            success: false,
            content: '',
            error: '无法提取该 URL 的内容（可能网页不可访问或内容为空）',
          };
        }

        const content = results[0].rawContent;

        // 截断超长内容，避免占用过多上下文
        const MAX_CONTENT_CHARS = 8000;
        const truncated =
          content.length > MAX_CONTENT_CHARS
            ? content.substring(0, MAX_CONTENT_CHARS) + '\n\n[内容已截断，完整内容请直接访问 URL]'
            : content;

        let output = `## 网页内容：${results[0].url}\n\n`;
        output += truncated;
        output += `\n\n_内容长度：${content.length} 字${content.length > MAX_CONTENT_CHARS ? `（已截断至 ${MAX_CONTENT_CHARS} 字）` : ''}_\n`;

        return {
          success: true,
          content: output,
        };
      } catch (error) {
        return handleToolError(error, 'fetch_url');
      }
    },
  });
};
