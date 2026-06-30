import { getFeishuClient } from './feishu.js';
import { logger } from '../utils/logger.js';

// 文档内容块类型
export interface DocBlock {
  tag: string;
  content?: string;
  elements?: DocBlock[];
  attrs?: Record<string, any>;
}

// 创建飞书文档
export const createDocument = async (
  title: string,
  parentToken?: string
): Promise<{ docToken: string; url: string } | null> => {
  const client = getFeishuClient();

  try {
    const response: any = await client.docx.v1.document.create({
      data: {
        title,
        folder_token: parentToken,
      },
    });

    const docToken = response?.data?.document?.document_id || '';
    const url = `https://feishu.cn/docx/${docToken}`;

    logger.info({ title, docToken, url }, '飞书文档已创建');
    return { docToken, url };
  } catch (error) {
    logger.error({ error, title }, '创建飞书文档失败');
    return null;
  }
};

// 获取文档内容（Markdown 格式）
export const getDocumentContent = async (docToken: string): Promise<string | null> => {
  const client = getFeishuClient();

  try {
    // 获取文档块内容
    const blocksResponse: any = await client.docx.v1.documentBlock.list({
      params: { document_id: docToken },
    });

    const blocks = blocksResponse?.data?.items || [];

    // 转换为 Markdown
    const markdown = blocksToMarkdown(blocks);

    return markdown;
  } catch (error) {
    logger.error({ error, docToken }, '获取飞书文档内容失败');
    return null;
  }
};

// 块内容转换为 Markdown
const blocksToMarkdown = (blocks: any[]): string => {
  let markdown = '';

  for (const block of blocks) {
    markdown += blockToMarkdown(block) + '\n';
  }

  return markdown.trim();
};

// 单个块转换为 Markdown
const blockToMarkdown = (block: any): string => {
  const blockType = block.block_type;

  switch (blockType) {
    case 2: // 文本段落
      return paragraphToMarkdown(block);

    case 3: // H1
      return `# ${getTextContent(block)}`;

    case 4: // H2
      return `## ${getTextContent(block)}`;

    case 5: // H3
      return `### ${getTextContent(block)}`;

    case 6: // 引用
      return `> ${getTextContent(block)}`;

    case 7: // 有序列表
      return `1. ${getTextContent(block)}`;

    case 8: // 无序列表
      return `- ${getTextContent(block)}`;

    case 9: // 代码块
      return `\`\`\`\n${getTextContent(block)}\n\`\`\``;

    case 10: // 分割线
      return '---';

    case 11: // 图片
      return `![图片](${block.image_token || ''})`;

    case 12: // 表格
      return '| 表格 |\n| --- |';

    default:
      return getTextContent(block);
  }
};

// 获取文本内容
const getTextContent = (block: any): string => {
  const elements = block.elements || [];
  let text = '';

  for (const element of elements) {
    const textElement = element.text_element;
    if (textElement) {
      text += textElement.content || '';
    }
  }

  return text.trim();
};

// 段落转换为 Markdown
const paragraphToMarkdown = (block: any): string => {
  const elements = block.elements || [];
  let text = '';

  for (const element of elements) {
    const textElement = element.text_element;
    if (textElement) {
      let content = textElement.content || '';

      // 处理文本样式
      const textStyle = textElement.text_style || {};
      if (textStyle.bold) content = `**${content}**`;
      if (textStyle.italic) content = `*${content}*`;
      if (textStyle.code) content = `\`${content}\``;
      if (textStyle.strike) content = `~~${content}~~`;

      // 处理链接
      if (textElement.text_link) {
        content = `[${content}](${textElement.text_link.url})`;
      }

      text += content;
    }
  }

  return text.trim();
};

// 简单创建文档
export const createDocumentSimple = async (title: string): Promise<{ docToken: string; url: string } | null> => {
  return createDocument(title);
};

export default {
  createDocument,
  createDocumentSimple,
  getDocumentContent,
};
