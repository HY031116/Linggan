import type { ContextNotebook } from '../services/context-notebook.js';
import type { ToolDefinition } from '../services/llm.js';
import { type ZodSchema } from 'zod';

// Internal context notes never modify user documents or long-term memory.
export const CONTEXT_TOOLS = [
  'search_context_history',
  'read_context_history',
  'record_context_note',
];
export const READ_ONLY_TOOLS = [
  ...CONTEXT_TOOLS,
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
  'list_project_files',
  'read_project_file',
  // 项目图片（主 Agent 只读识图；不进 SUB_AGENT_TOOLS，避免专家并发触发视觉 API）
  'list_project_images',
  'view_image',
  // 多智能体协作（Ask/Edit 模式均可用，专家只读所以派发链路安全）
  'spawn_agent',
  'run_roundtable',
  'simulate_players',
  // 主 Agent 向用户提问的交互工具（不进 SUB_AGENT_TOOLS：专家只读，问题统一由主 Agent 汇聚）
  'ask_user',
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
  'edit_json_file',
  'edit_spreadsheet',
  'edit_docx_file',
  // 危险删除：工具内二次确认卡片，仅主 Agent，不进 SUB_AGENT_TOOLS
  'delete_document',
  // 设计任务系统（docs/DESIGN-TASK.md M3/M4）：任务创建/确认/推进/续作/未决问题记录均为写操作
  'start_design_task',
  'confirm_design_task',
  'advance_design_stage',
  'resume_task',
  'record_design_question',
];
/**
 * 专家子 Agent（spawn_agent / run_roundtable 派发的只读专家）可用工具白名单。
 * - 不含 spawn_agent / run_roundtable：专家不能再派发专家（防递归）
 * - 不含 use_skill：专家 persona 即 skill 正文，无需再读其他技能
 * - 不含任何写工具：专家只读（见 docs/MULTI-AGENT.md）
 * - 含 post_message：专家向讨论板发言的唯一通道
 *
 * 该清单同时用于两处硬闸：
 * 1. agent.ts 的 effectiveAllowedTools（isSubAgent 时不与 READ_ONLY/WRITE 交集）
 * 2. executeToolCall 的权限闸（isSubAgent 分支）
 * post_message 不在 READ_ONLY_TOOLS / WRITE_TOOLS 中，因此主 Agent 的工具 schema 永远看不到它。
 */
export const SUB_AGENT_TOOLS = [
  ...CONTEXT_TOOLS,
  'search_docs',
  'get_document',
  'list_documents',
  'get_current_project',
  'check_consistency',
  'check_terminology',
  'analyze_coverage',
  'recall_memory',
  'web_search',
  'fetch_url',
  'list_project_files',
  'read_project_file',
  'post_message',
];

export interface ToolParameter {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  required?: boolean;
  enum?: Array<string | number | boolean>;
  items?: ToolParameter;
  properties?: Record<string, ToolParameter>;
  anyOf?: ToolParameter[];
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
  code?: string;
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
  /** 结构化项目文件工具返回的项目内相对路径 */
  filePath?: string;
  /** 结构化项目文件类型 */
  fileType?: 'json' | 'spreadsheet' | 'document';
  /** 是否实际修改了结构化项目文件 */
  fileChanged?: boolean;
  /** 文件修改后的 SHA-256，用于下一次并发保护 */
  sha256?: string;
  /**
   * 写后验证警告（docs/DESIGN-TASK.md M1）：写工具落盘成功后本地校验（KeySettings 硬冲突 +
   * 覆盖度缺口）的紧凑回喂文本。由调用方追加进 tool result content（Agent 必读通道）。
   */
  warnings?: string;
  /** delete_document 删除成功标记（调用方据此推送 document:deleted 事件）。 */
  documentDeleted?: boolean;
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
  contextNotebook?: ContextNotebook;
  projectId: string | null;
  documentId?: string;
  conversationId?: string;
  /** Renderer-generated identity for isolating one chat generation's live events. */
  requestId?: string;
  permissionMode?: 'ask' | 'edit';
  /** 在工具真正执行前读取最新权限，防止运行中的 Edit -> Ask 切换沿用旧快照。 */
  getPermissionMode?: () => 'ask' | 'edit';
  attachedDocIds?: string[];
  /**
   * 主 Agent 的取消信号（chat.ts 构造 context 时传入）。
   * 多智能体工具（spawn_agent / run_roundtable）用它派生子 Agent 的 AbortSignal（AbortSignal.any 级联取消）。
   */
  signal?: AbortSignal;
  /**
   * 删除文档后的清理回调（delete_document 工具在删除成功后调用）：
   * 调用方（chat.ts）据此从对话 attachedDocIds 移除并广播 document:deleted 事件。
   */
  onDocumentDeleted?: (docId: string) => void;
  /** 标记当前执行流是专家子 Agent（权限闸据此切换到 SUB_AGENT_TOOLS 白名单） */
  isSubAgent?: boolean;
  /** 专家所属讨论板 session ID（post_message 定位目标讨论板） */
  teamSessionId?: string;
  /** 专家身份（post_message 发言署名） */
  teamAgent?: { id: string; name: string; icon?: string };
  /** 事件驱动会议中当前专家运行的稳定轮次与回应关系。 */
  teamTurnId?: string;
  teamRound?: number;
  teamReplyToMessageId?: string;
  teamResponseDepth?: number;
  teamTrigger?: 'initial' | 'expert_message' | 'moderator_interjection' | 'moderator_guidance';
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
    properties[param.name] = parameterToJsonSchema(param);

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

const parameterToJsonSchema = (param: ToolParameter): Record<string, unknown> => {
  if (param.anyOf) {
    return { description: param.description, anyOf: param.anyOf.map(parameterToJsonSchema) };
  }
  const schema: Record<string, unknown> = {
    type: param.type,
    description: param.description,
  };
  if (param.enum) schema.enum = param.enum;

  if (param.type === 'array' && param.items) {
    schema.items = parameterToJsonSchema(param.items);
  }
  if (param.type === 'object' && param.properties) {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, child] of Object.entries(param.properties)) {
      properties[key] = parameterToJsonSchema(child);
      if (child.required) required.push(key);
    }
    schema.properties = properties;
    schema.additionalProperties = false;
    if (required.length > 0) schema.required = required;
  }
  return schema;
};

export const executeToolCall = async (
  toolCall: AgentToolCall,
  context: AgentContext,
  runAllowedTools?: string[],
): Promise<ToolResult> => {
  const tool = tools.get(toolCall.name);

  if (!tool) {
    return {
      success: false,
      content: `未知工具: ${toolCall.name}`,
    };
  }

  // 专家子 Agent 走独立白名单（含 post_message、不含派发工具，防递归 + 专家只读）；
  // 主 Agent 按权限模式分流。ask 模式含 spawn_agent / run_roundtable（派发链路只读安全）。
  let currentPermissionMode: 'ask' | 'edit' = 'ask';
  try {
    currentPermissionMode = context.getPermissionMode?.() ?? context.permissionMode ?? 'ask';
  } catch {
    // Permission lookup failures are fail-closed.
  }
  const allowedTools = context.isSubAgent
    ? SUB_AGENT_TOOLS
    : currentPermissionMode === 'edit'
      ? WRITE_TOOLS
      : READ_ONLY_TOOLS;
  if (!allowedTools.includes(toolCall.name)) {
    const isSubAgent = context.isSubAgent === true;
    const isAskMode = !context.isSubAgent && currentPermissionMode !== 'edit';
    const modeLabel = isSubAgent ? '专家（只读）' : isAskMode ? 'Ask（只读）' : 'Edit（可写）';
    return {
      success: false,
      content: `权限不足：当前处于${modeLabel}模式，工具"${toolCall.name}"不可用。${isAskMode ? '请切换到Edit模式后再执行修改操作。' : ''}`,
      error: `工具${toolCall.name}在当前模式下被禁止`,
    };
  }

  // This per-run ceiling must only narrow the permission-mode ceiling above. It is
  // supplied by runAgentStream from the same list used to build the model schema.
  if (runAllowedTools && !runAllowedTools.includes(toolCall.name)) {
    return {
      success: false,
      content: `工具"${toolCall.name}"不在本次运行白名单中，已拒绝执行。`,
      error: `工具${toolCall.name}不在本次运行白名单中`,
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
