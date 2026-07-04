export interface ToolParameter {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  required?: boolean;
  items?: ToolParameter;
  properties?: Record<string, ToolParameter>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: ToolParameter[];
}

export interface ToolCall {
  name: string;
  arguments: Record<string, any>;
}

export interface ToolResult {
  success: boolean;
  content: string;
  error?: string;
}

export type ToolHandler = (args: Record<string, any>, context: AgentContext) => Promise<ToolResult>;

export interface Tool {
  definition: ToolDefinition;
  handler: ToolHandler;
}

export interface AgentContext {
  projectId: string | null;
  userId: string;
  conversationId: string;
  extra?: Record<string, any>;
}

// 工具注册表
const tools: Map<string, Tool> = new Map();

// 注册工具
export const registerTool = (tool: Tool): void => {
  tools.set(tool.definition.name, tool);
};

// 获取工具
export const getTool = (name: string): Tool | undefined => {
  return tools.get(name);
};

// 获取所有工具
export const getAllTools = (): Tool[] => {
  return Array.from(tools.values());
};

// 生成工具的 JSON Schema（用于 function calling）
export const toolsToFunctionSchema = (): any[] => {
  return getAllTools().map((tool) => ({
    type: 'function',
    function: {
      name: tool.definition.name,
      description: tool.definition.description,
      parameters: parametersToJsonSchema(tool.definition.parameters),
    },
  }));
};

// 参数转 JSON Schema
const parametersToJsonSchema = (params: ToolParameter[]): Record<string, any> => {
  const properties: Record<string, any> = {};
  const required: string[] = [];

  for (const param of params) {
    properties[param.name] = {
      type: param.type,
      description: param.description,
    };

    if (param.type === 'array' && param.items) {
      properties[param.name].items = {
        type: param.items.type,
        description: param.items.description,
      };
    }

    if (param.type === 'object' && param.properties) {
      properties[param.name].properties = {};
      for (const [key, value] of Object.entries(param.properties)) {
        properties[param.name].properties[key] = {
          type: value.type,
          description: value.description,
        };
      }
    }

    if (param.required) {
      required.push(param.name);
    }
  }

  return {
    type: 'object',
    properties,
    required,
  };
};

// 调用工具
export const callTool = async (
  name: string,
  args: Record<string, any>,
  context: AgentContext
): Promise<ToolResult> => {
  const tool = tools.get(name);

  if (!tool) {
    return {
      success: false,
      content: '',
      error: `未知工具: ${name}`,
    };
  }

  try {
    const result = await tool.handler(args, context);
    return result;
  } catch (error) {
    return {
      success: false,
      content: '',
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

// 解析 function calling 响应
export const parseFunctionCall = (message: any): ToolCall[] => {
  const toolCalls: ToolCall[] = [];

  // OpenAI 格式
  if (message.tool_calls && Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      try {
        const args = tc.function.arguments
          ? JSON.parse(tc.function.arguments)
          : {};
        toolCalls.push({
          name: tc.function.name,
          arguments: args,
        });
      } catch {
        // 解析失败跳过
      }
    }
  }

  return toolCalls;
};

export default {
  registerTool,
  getTool,
  getAllTools,
  toolsToFunctionSchema,
  callTool,
  parseFunctionCall,
};
