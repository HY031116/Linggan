import type { ToolDefinition } from '../services/llm.js';
import { type ZodSchema } from 'zod';

export const READ_ONLY_TOOLS = [
  'search_docs',
  'get_document',
  'list_documents',
  'get_current_project',
  'use_skill',
  'check_consistency',
  'check_terminology',
  'analyze_coverage',
  'recall_memory',
  'web_search',
  'fetch_url',
];
export const WRITE_TOOLS = [
  ...READ_ONLY_TOOLS,
  'create_document',
  'edit_document',
  'update_document',
  'update_project',
  'breakdown_game',
  'save_memory',
  'generate_image',
];

export interface ToolParameter {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  required?: boolean;
  items?: ToolParameter;
  properties?: Record<string, ToolParameter>;
}

export interface AgentToolDefinition {
  name: string;
  description: string;
  parameters: ToolParameter[];
}

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  context: AgentContext,
) => Promise<ToolResult>;

export interface ToolResult {
  success: boolean;
  content: string;
  error?: string;
  documentId?: string;
  documentTitle?: string;
  projectId?: string;
  versionId?: string | null;
  oldWordCount?: number;
  newWordCount?: number;
  wordDelta?: number;
  isOnlyRename?: boolean;
  newContent?: string;
  /** use_skill 工具激活的 skill ID（供前端识别并更新挂接列表） */
  activatedSkillId?: string;
  /** use_skill 工具激活的 skill 名称（供前端展示） */
  activatedSkillName?: string;
}

export interface Tool {
  definition: AgentToolDefinition;
  handler: ToolHandler;
  paramSchema?: ZodSchema;
  /**
   * 工具执行模式（B5 借鉴 Pi 设计）：
   * - 'parallel'（默认）：与其他工具并行执行，适合无副作用的读工具
   * - 'sequential'：按 LLM 输出顺序串行执行，适合有副作用的写工具（如多个 edit_document 编辑同一文档）
   *
   * 注意：当前实现下，若一轮内所有工具都是 parallel 则整体并行；若有任一工具声明 sequential，
   * 则整轮工具按顺序串行执行（简化实现，避免混合并行的复杂调度）。
   */
  executionMode?: 'sequential' | 'parallel';
}

export interface AgentContext {
  projectId: string | null;
  documentId?: string;
  conversationId?: string;
  permissionMode?: 'ask' | 'edit';
  attachedDocIds?: string[];
}

const tools: Map<string, Tool> = new Map();

export const registerTool = (tool: Tool): void => {
  tools.set(tool.definition.name, tool);
};

export const getAllTools = (): Tool[] => {
  return Array.from(tools.values());
};

/**
 * 获取单个工具（B5：用于查询 executionMode 等元信息）
 */
export const getTool = (name: string): Tool | undefined => {
  return tools.get(name);
};

export const resetTools = (): void => {
  tools.clear();
};

export const toolsToFunctionSchema = (allowedTools?: string[]): ToolDefinition[] => {
  return getAllTools()
    .filter((tool) => !allowedTools || allowedTools.includes(tool.definition.name))
    .map((tool) => ({
      type: 'function',
      function: {
        name: tool.definition.name,
        description: tool.definition.description,
        parameters: parametersToJsonSchema(tool.definition.parameters),
      },
    }));
};

const parametersToJsonSchema = (params: ToolParameter[]): Record<string, unknown> => {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const param of params) {
    const prop: Record<string, unknown> = {
      type: param.type,
      description: param.description,
    };

    if (param.type === 'array' && param.items) {
      prop.items = {
        type: param.items.type,
        description: param.items.description,
      };
    }

    if (param.type === 'object' && param.properties) {
      prop.properties = {};
      for (const [key, value] of Object.entries(param.properties)) {
        (prop.properties as Record<string, unknown>)[key] = {
          type: value.type,
          description: value.description,
        };
      }
    }

    properties[param.name] = prop;

    if (param.required) {
      required.push(param.name);
    }
  }

  return {
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  };
};

export const executeToolCall = async (
  toolCall: AgentToolCall,
  context: AgentContext,
): Promise<ToolResult> => {
  const tool = tools.get(toolCall.name);

  if (!tool) {
    return {
      success: false,
      content: `未知工具: ${toolCall.name}`,
    };
  }

  const allowedTools = context.permissionMode === 'edit' ? WRITE_TOOLS : READ_ONLY_TOOLS;
  if (!allowedTools.includes(toolCall.name)) {
    const isAskMode = context.permissionMode !== 'edit';
    const modeLabel = isAskMode ? 'Ask（只读）' : 'Edit（可写）';
    return {
      success: false,
      content: `权限不足：当前处于${modeLabel}模式，工具"${toolCall.name}"不可用。${isAskMode ? '请切换到Edit模式后再执行修改操作。' : ''}`,
      error: `工具${toolCall.name}在当前模式下被禁止`,
    };
  }

  try {
    let validatedArgs = toolCall.arguments;
    if (tool.paramSchema) {
      const parsed = tool.paramSchema.safeParse(toolCall.arguments);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ');
        return {
          success: false,
          content: `参数错误: ${issues}`,
          error: `参数验证失败: ${issues}`,
        };
      }
      validatedArgs = parsed.data;
    }
    const result = await tool.handler(validatedArgs, context);
    if (!result.success) {
      return { ...result, content: `错误: ${result.error || result.content}` };
    }
    return result;
  } catch (error) {
    return {
      success: false,
      content: `工具执行错误: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

export default {
  registerTool,
  getAllTools,
  toolsToFunctionSchema,
  executeToolCall,
};
