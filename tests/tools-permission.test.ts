import { describe, it, expect, beforeEach } from 'vitest';
import {
  registerTool,
  resetTools,
  executeToolCall,
  toolsToFunctionSchema,
  READ_ONLY_TOOLS,
  WRITE_TOOLS,
} from '../src/agents/tools.js';
import type { Tool, AgentToolCall, AgentContext } from '../src/agents/tools.js';

// --- 测试用 mock 工具 ---

const makeMockTool = (name: string): Tool => ({
  definition: {
    name,
    description: `Mock tool: ${name}`,
    parameters: [],
  },
  handler: async () => ({ success: true, content: `${name} executed` }),
});

// 注册全部测试用工具（覆盖 READ_ONLY + WRITE 分组）
const registerAllMockTools = () => {
  // READ_ONLY_TOOLS
  for (const name of READ_ONLY_TOOLS) {
    registerTool(makeMockTool(name));
  }
  // WRITE_TOOLS 中多出的写工具
  for (const name of WRITE_TOOLS) {
    if (!READ_ONLY_TOOLS.includes(name)) {
      registerTool(makeMockTool(name));
    }
  }
};

const makeToolCall = (name: string): AgentToolCall => ({
  id: `call_${name}`,
  name,
  arguments: {},
});

const makeContext = (permissionMode: 'ask' | 'edit'): AgentContext => ({
  projectId: 'proj_test',
  permissionMode,
});

beforeEach(() => {
  resetTools();
  registerAllMockTools();
});

// ============================================================================
// executeToolCall — ask 模式权限隔离
// ============================================================================

describe('executeToolCall — ask 模式（只读）', () => {
  const askCtx = makeContext('ask');

  it('ask 模式允许执行只读工具（search_docs）', async () => {
    const result = await executeToolCall(makeToolCall('search_docs'), askCtx);
    expect(result.success).toBe(true);
    expect(result.content).toContain('search_docs executed');
  });

  it('ask 模式允许执行只读工具（get_document）', async () => {
    const result = await executeToolCall(makeToolCall('get_document'), askCtx);
    expect(result.success).toBe(true);
  });

  it('ask 模式允许执行只读工具（list_documents）', async () => {
    const result = await executeToolCall(makeToolCall('list_documents'), askCtx);
    expect(result.success).toBe(true);
  });

  it('ask 模式允许执行只读工具（get_current_project）', async () => {
    const result = await executeToolCall(makeToolCall('get_current_project'), askCtx);
    expect(result.success).toBe(true);
  });

  it('ask 模式允许执行只读工具（use_skill）', async () => {
    // use_skill 归入 READ_ONLY_TOOLS，Ask/Edit 模式均可用
    // 因为 skill 内容是参考建议，不修改文档
    const result = await executeToolCall(makeToolCall('use_skill'), askCtx);
    expect(result.success).toBe(true);
  });

  it('ask 模式允许执行只读工具（check_consistency）', async () => {
    // check_consistency 归入 READ_ONLY_TOOLS，Ask/Edit 模式均可用（只读检查，不修改文档）
    const result = await executeToolCall(makeToolCall('check_consistency'), askCtx);
    expect(result.success).toBe(true);
  });

  it('ask 模式允许执行只读工具（analyze_coverage）', async () => {
    // analyze_coverage 归入 READ_ONLY_TOOLS，Ask/Edit 模式均可用（只读分析，不修改文档）
    const result = await executeToolCall(makeToolCall('analyze_coverage'), askCtx);
    expect(result.success).toBe(true);
  });

  it('ask 模式允许执行只读工具（check_terminology）', async () => {
    // check_terminology 归入 READ_ONLY_TOOLS，Ask/Edit 模式均可用（只读术语分析，不修改文档）
    const result = await executeToolCall(makeToolCall('check_terminology'), askCtx);
    expect(result.success).toBe(true);
  });

  it('ask 模式允许读取项目结构化文件', async () => {
    expect((await executeToolCall(makeToolCall('list_project_files'), askCtx)).success).toBe(true);
    expect((await executeToolCall(makeToolCall('read_project_file'), askCtx)).success).toBe(true);
  });

  it('ask 模式禁止改写 JSON、表格和 DOCX', async () => {
    for (const name of ['edit_json_file', 'edit_spreadsheet', 'edit_docx_file']) {
      const result = await executeToolCall(makeToolCall(name), askCtx);
      expect(result.success).toBe(false);
      expect(result.content).toContain('权限不足');
    }
  });

  it('ask 模式禁止执行写工具（create_document）', async () => {
    const result = await executeToolCall(makeToolCall('create_document'), askCtx);
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
    expect(result.content).toContain('Ask');
    expect(result.error).toContain('create_document');
  });

  it('ask 模式禁止执行写工具（edit_document）', async () => {
    const result = await executeToolCall(makeToolCall('edit_document'), askCtx);
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
  });

  it('ask 模式禁止执行写工具（update_document）', async () => {
    const result = await executeToolCall(makeToolCall('update_document'), askCtx);
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
  });

  it('ask 模式禁止执行写工具（update_project）', async () => {
    const result = await executeToolCall(makeToolCall('update_project'), askCtx);
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
  });

  it('ask 模式禁止执行写工具（breakdown_game）', async () => {
    // breakdown_game 归 WRITE_TOOLS（拆解工作流最终要创建文档），Ask 模式不可用
    const result = await executeToolCall(makeToolCall('breakdown_game'), askCtx);
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
    expect(result.error).toContain('breakdown_game');
  });

  it('ask 模式禁止消息中提示用户切换到 Edit 模式', async () => {
    const result = await executeToolCall(makeToolCall('create_document'), askCtx);
    expect(result.content).toContain('切换到Edit模式');
  });
});

// ============================================================================
// executeToolCall — edit 模式权限放通
// ============================================================================

describe('executeToolCall — edit 模式（可写）', () => {
  const editCtx = makeContext('edit');

  it('edit 模式允许执行只读工具', async () => {
    const result = await executeToolCall(makeToolCall('search_docs'), editCtx);
    expect(result.success).toBe(true);
  });

  it('edit 模式允许执行只读工具（use_skill）', async () => {
    const result = await executeToolCall(makeToolCall('use_skill'), editCtx);
    expect(result.success).toBe(true);
  });

  it('edit 模式允许执行写工具（create_document）', async () => {
    const result = await executeToolCall(makeToolCall('create_document'), editCtx);
    expect(result.success).toBe(true);
  });

  it('edit 模式允许执行写工具（edit_document）', async () => {
    const result = await executeToolCall(makeToolCall('edit_document'), editCtx);
    expect(result.success).toBe(true);
  });

  it('edit 模式允许执行写工具（update_document）', async () => {
    const result = await executeToolCall(makeToolCall('update_document'), editCtx);
    expect(result.success).toBe(true);
  });

  it('edit 模式允许执行写工具（update_project）', async () => {
    const result = await executeToolCall(makeToolCall('update_project'), editCtx);
    expect(result.success).toBe(true);
  });

  it('edit 模式允许执行写工具（breakdown_game）', async () => {
    const result = await executeToolCall(makeToolCall('breakdown_game'), editCtx);
    expect(result.success).toBe(true);
  });

  it('edit 模式允许改写 JSON、表格和 DOCX', async () => {
    for (const name of ['edit_json_file', 'edit_spreadsheet', 'edit_docx_file']) {
      expect((await executeToolCall(makeToolCall(name), editCtx)).success).toBe(true);
    }
  });

  it('工具执行前重新读取权限，Edit 请求切到 Ask 后不再执行写工具', async () => {
    let currentMode: 'ask' | 'edit' = 'edit';
    const context: AgentContext = {
      projectId: 'proj_test',
      permissionMode: 'edit',
      getPermissionMode: () => currentMode,
    };
    currentMode = 'ask';

    const result = await executeToolCall(makeToolCall('edit_json_file'), context);

    expect(result.success).toBe(false);
    expect(result.content).toContain('Ask');
  });
});

describe('executeToolCall — 本次运行工具白名单', () => {
  it('编辑权限不允许执行未列入本次白名单的联网只读工具', async () => {
    const handler = vi.fn(async () => ({ success: true, content: 'web request sent' }));
    registerTool({ ...makeMockTool('web_search'), handler });

    const result = await executeToolCall(makeToolCall('web_search'), makeContext('edit'), [
      'get_document',
    ]);

    expect(result.success).toBe(false);
    expect(result.error).toContain('白名单');
    expect(handler).not.toHaveBeenCalled();
  });

  it('白名单不能扩大 Ask 模式权限', async () => {
    const handler = vi.fn(async () => ({ success: true, content: 'document created' }));
    registerTool({ ...makeMockTool('create_document'), handler });

    const result = await executeToolCall(makeToolCall('create_document'), makeContext('ask'), [
      'create_document',
    ]);

    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
    expect(handler).not.toHaveBeenCalled();
  });
});

// ============================================================================
// executeToolCall — 边界情况
// ============================================================================

describe('executeToolCall — 边界情况', () => {
  it('调用未注册的工具返回错误', async () => {
    const result = await executeToolCall(makeToolCall('nonexistent_tool'), makeContext('edit'));
    expect(result.success).toBe(false);
    expect(result.content).toContain('未知工具');
  });

  it('permissionMode 为 undefined 时默认按 edit 模式处理', async () => {
    const ctx: AgentContext = { projectId: 'proj_test' }; // 无 permissionMode
    const result = await executeToolCall(makeToolCall('create_document'), ctx);
    // permissionMode !== 'edit' → ask 模式 → 应被拒绝
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
  });
});

// ============================================================================
// toolsToFunctionSchema — allowedTools 过滤
// ============================================================================

describe('toolsToFunctionSchema — allowedTools 过滤', () => {
  it('无 allowedTools 时返回全部注册工具', () => {
    const schemas = toolsToFunctionSchema();
    const names = schemas.map((s) => s.function.name);
    expect(names).toHaveLength(WRITE_TOOLS.length);
    for (const tool of WRITE_TOOLS) {
      expect(names).toContain(tool);
    }
  });

  it('传入 READ_ONLY_TOOLS 时只返回只读工具', () => {
    const schemas = toolsToFunctionSchema(READ_ONLY_TOOLS);
    const names = schemas.map((s) => s.function.name);
    expect(names).toHaveLength(READ_ONLY_TOOLS.length);
    for (const tool of READ_ONLY_TOOLS) {
      expect(names).toContain(tool);
    }
    // 不应包含写工具
    expect(names).not.toContain('create_document');
    expect(names).not.toContain('edit_document');
    expect(names).not.toContain('update_document');
  });

  it('传入 WRITE_TOOLS 时返回全部工具', () => {
    const schemas = toolsToFunctionSchema(WRITE_TOOLS);
    const names = schemas.map((s) => s.function.name);
    expect(names).toHaveLength(WRITE_TOOLS.length);
  });

  it('传入空数组时返回空列表', () => {
    const schemas = toolsToFunctionSchema([]);
    expect(schemas).toHaveLength(0);
  });

  it('生成的 schema 结构正确（type=function）', () => {
    const schemas = toolsToFunctionSchema(['search_docs']);
    expect(schemas).toHaveLength(1);
    expect(schemas[0].type).toBe('function');
    expect(schemas[0].function.name).toBe('search_docs');
    expect(schemas[0].function.parameters).toBeDefined();
  });
});

// ============================================================================
// READ_ONLY_TOOLS / WRITE_TOOLS 常量不变式
// ============================================================================

describe('READ_ONLY_TOOLS / WRITE_TOOLS 常量不变式', () => {
  it('WRITE_TOOLS 包含所有 READ_ONLY_TOOLS', () => {
    for (const tool of READ_ONLY_TOOLS) {
      expect(WRITE_TOOLS).toContain(tool);
    }
  });

  it('WRITE_TOOLS 额外包含写工具', () => {
    const writeOnly = WRITE_TOOLS.filter((t) => !READ_ONLY_TOOLS.includes(t));
    expect(writeOnly).toContain('create_document');
    expect(writeOnly).toContain('edit_document');
    expect(writeOnly).toContain('update_document');
    expect(writeOnly).toContain('update_project');
    expect(writeOnly).toContain('breakdown_game');
    expect(writeOnly).toContain('edit_json_file');
    expect(writeOnly).toContain('edit_spreadsheet');
    expect(writeOnly).toContain('edit_docx_file');
  });

  it('READ_ONLY_TOOLS 不包含任何写工具', () => {
    expect(READ_ONLY_TOOLS).not.toContain('create_document');
    expect(READ_ONLY_TOOLS).not.toContain('edit_document');
    expect(READ_ONLY_TOOLS).not.toContain('update_document');
    expect(READ_ONLY_TOOLS).not.toContain('update_project');
    expect(READ_ONLY_TOOLS).not.toContain('breakdown_game');
    expect(READ_ONLY_TOOLS).not.toContain('edit_json_file');
    expect(READ_ONLY_TOOLS).not.toContain('edit_spreadsheet');
    expect(READ_ONLY_TOOLS).not.toContain('edit_docx_file');
  });

  it('READ_ONLY_TOOLS 包含 use_skill（自主激活归只读）', () => {
    expect(READ_ONLY_TOOLS).toContain('use_skill');
  });

  it('READ_ONLY_TOOLS 包含 check_consistency（一致性自检归只读）', () => {
    expect(READ_ONLY_TOOLS).toContain('check_consistency');
  });

  it('READ_ONLY_TOOLS 包含 analyze_coverage（设计覆盖度分析归只读）', () => {
    expect(READ_ONLY_TOOLS).toContain('analyze_coverage');
  });

  it('READ_ONLY_TOOLS 包含 check_terminology（术语一致性校验归只读）', () => {
    expect(READ_ONLY_TOOLS).toContain('check_terminology');
  });

  it('READ_ONLY_TOOLS 包含项目文件列表和结构化读取工具', () => {
    expect(READ_ONLY_TOOLS).toContain('list_project_files');
    expect(READ_ONLY_TOOLS).toContain('read_project_file');
  });
});
