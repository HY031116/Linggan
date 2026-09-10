import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  projectRoot: '',
}));

vi.mock('../src/main/services/project.js', () => ({
  validateProjectRootIsolation: () => ({ ok: true }),
  getProjectById: (projectId: string) =>
    projectId === 'proj_test' ? { id: projectId, docs_dir: mocks.projectRoot } : null,
  getProjectByName: vi.fn(),
  updateProject: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { registerBuiltinTools } from '../src/agents/builtin-tools.js';
import {
  READ_ONLY_TOOLS,
  SUB_AGENT_TOOLS,
  WRITE_TOOLS,
  executeToolCall,
  getTool,
  registerTool,
  resetTools,
  toolsToFunctionSchema,
  type AgentContext,
  type AgentToolCall,
} from '../src/agents/tools.js';

const call = (name: string, args: Record<string, unknown> = {}): AgentToolCall => ({
  id: `call_${name}`,
  name,
  arguments: args,
});

const context = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  permissionMode: 'edit',
  ...overrides,
});

describe('项目结构化文件 Agent 工具', () => {
  beforeEach(() => {
    mocks.projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-project-tools-'));
    resetTools();
    registerBuiltinTools();
  });

  afterEach(() => {
    fs.rmSync(mocks.projectRoot, { recursive: true, force: true });
  });

  it('注册两项读取工具和三项串行写入工具', () => {
    expect(
      [
        'list_project_files',
        'read_project_file',
        'edit_json_file',
        'edit_spreadsheet',
        'edit_docx_file',
      ].map((name) => getTool(name)?.definition.name),
    ).toEqual([
      'list_project_files',
      'read_project_file',
      'edit_json_file',
      'edit_spreadsheet',
      'edit_docx_file',
    ]);
    expect(getTool('list_project_files')?.executionMode ?? 'parallel').toBe('parallel');
    expect(getTool('read_project_file')?.executionMode).toBe('sequential');
    expect(getTool('edit_json_file')?.executionMode).toBe('sequential');
    expect(getTool('edit_spreadsheet')?.executionMode).toBe('sequential');
    expect(getTool('edit_docx_file')?.executionMode).toBe('sequential');
  });

  it('Ask 可发现和读取 NDJSON/JSONL，JSON 编辑工具不会误写这些文件', async () => {
    const text = '{"id":900719925474099312345}\n{"ok":true}\n';
    fs.writeFileSync(path.join(mocks.projectRoot, 'records.ndjson'), text);
    const listed = await executeToolCall(
      call('list_project_files', { extension: 'ndjson' }),
      context({ permissionMode: 'ask' }),
    );
    expect(listed.success).toBe(true);
    expect(listed.content).toContain('records.ndjson');
    const read = await executeToolCall(
      call('read_project_file', { file_path: 'records.ndjson' }),
      context({ permissionMode: 'ask' }),
    );
    expect(read.success).toBe(true);
    expect(read.content).toContain('900719925474099312345');
    const edit = await executeToolCall(
      call('edit_json_file', {
        file_path: 'records.ndjson',
        action: 'set',
        pointer: '',
        value_json: '{}',
        expected_sha256: read.sha256,
      }),
      context(),
    );
    expect(edit.success).toBe(false);
    expect(fs.readFileSync(path.join(mocks.projectRoot, 'records.ndjson'), 'utf8')).toBe(text);
  });

  it('Ask 模式可以列出和读取项目文件，但不能创建或修改文件', async () => {
    fs.writeFileSync(path.join(mocks.projectRoot, 'config.json'), '{"enabled":true}\n');
    const ask = context({ permissionMode: 'ask' });

    const listed = await executeToolCall(call('list_project_files'), ask);
    expect(listed.success).toBe(true);
    expect(listed.content).toContain('config.json');

    const read = await executeToolCall(
      call('read_project_file', { file_path: 'config.json' }),
      ask,
    );
    expect(read.success).toBe(true);
    expect(read.fileType).toBe('json');
    expect(read.sha256).toMatch(/^[a-f0-9]{64}$/);

    const denied = await executeToolCall(
      call('edit_json_file', {
        file_path: 'new.json',
        action: 'create',
        value_json: '{"created":true}',
      }),
      ask,
    );
    expect(denied.success).toBe(false);
    expect(denied.content).toContain('Ask（只读）');
    expect(fs.existsSync(path.join(mocks.projectRoot, 'new.json'))).toBe(false);
  });

  it('Edit 模式允许创建 JSON，并返回文件变更元数据', async () => {
    const result = await executeToolCall(
      call('edit_json_file', {
        file_path: 'generated/config.json',
        action: 'create',
        value_json: '{"created":true}',
      }),
      context(),
    );

    expect(result).toMatchObject({
      success: true,
      filePath: 'generated/config.json',
      fileType: 'json',
      fileChanged: true,
    });
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(
      JSON.parse(fs.readFileSync(path.join(mocks.projectRoot, 'generated', 'config.json'), 'utf8')),
    ).toEqual({ created: true });
  });

  it('通过 Agent 工具真实创建并重新读取 XLSX 与 DOCX', async () => {
    const spreadsheet = await executeToolCall(
      call('edit_spreadsheet', {
        file_path: 'generated/balance.xlsx',
        sheet: '数值表',
        range: 'A1:B2',
        values_json: JSON.stringify([
          ['属性', '数值'],
          ['生命', 100],
        ]),
        create_if_missing: true,
      }),
      context(),
    );
    expect(spreadsheet).toMatchObject({
      success: true,
      filePath: 'generated/balance.xlsx',
      fileType: 'spreadsheet',
      fileChanged: true,
    });
    const spreadsheetRead = await executeToolCall(
      call('read_project_file', {
        file_path: 'generated/balance.xlsx',
        sheet: '数值表',
        range: 'A1:B2',
      }),
      context({ permissionMode: 'ask' }),
    );
    expect(spreadsheetRead.success).toBe(true);
    expect(spreadsheetRead.content).toContain('生命');
    expect(spreadsheetRead.content).toContain('100');

    const document = await executeToolCall(
      call('edit_docx_file', {
        file_path: 'generated/系统说明.docx',
        operation: 'create',
        content_json: JSON.stringify([
          { type: 'paragraph', text: '战斗系统', style: 'heading1' },
          { type: 'paragraph', text: '采用回合制。' },
        ]),
      }),
      context(),
    );
    expect(document).toMatchObject({
      success: true,
      filePath: 'generated/系统说明.docx',
      fileType: 'document',
      fileChanged: true,
    });
    const documentRead = await executeToolCall(
      call('read_project_file', { file_path: 'generated/系统说明.docx' }),
      context({ permissionMode: 'ask' }),
    );
    expect(documentRead.success).toBe(true);
    expect(documentRead.content).toContain('战斗系统');
    expect(documentRead.content).toContain('采用回合制。');
  });

  it('专家子 Agent 可以读项目文件，但即使标记 Edit 也不能写', async () => {
    fs.writeFileSync(path.join(mocks.projectRoot, 'config.json'), '{}\n');
    const expert = context({ permissionMode: 'edit', isSubAgent: true });

    expect((await executeToolCall(call('list_project_files'), expert)).success).toBe(true);
    expect(
      (await executeToolCall(call('read_project_file', { file_path: 'config.json' }), expert))
        .success,
    ).toBe(true);
    const denied = await executeToolCall(
      call('edit_json_file', {
        file_path: 'expert.json',
        action: 'create',
        value_json: '{}',
      }),
      expert,
    );
    expect(denied.success).toBe(false);
    expect(denied.content).toContain('专家（只读）');
    expect(fs.existsSync(path.join(mocks.projectRoot, 'expert.json'))).toBe(false);
  });

  it('权限常量保持读写分层，专家白名单只纳入读取工具', () => {
    expect(READ_ONLY_TOOLS).toEqual(
      expect.arrayContaining(['list_project_files', 'read_project_file']),
    );
    expect(WRITE_TOOLS).toEqual(
      expect.arrayContaining(['edit_json_file', 'edit_spreadsheet', 'edit_docx_file']),
    );
    expect(READ_ONLY_TOOLS).not.toEqual(
      expect.arrayContaining(['edit_json_file', 'edit_spreadsheet', 'edit_docx_file']),
    );
    expect(SUB_AGENT_TOOLS).toEqual(
      expect.arrayContaining(['list_project_files', 'read_project_file']),
    );
    expect(SUB_AGENT_TOOLS).not.toEqual(
      expect.arrayContaining(['edit_json_file', 'edit_spreadsheet', 'edit_docx_file']),
    );
  });

  it('工具 schema 暴露枚举、必填字段并禁止额外参数', () => {
    const [schema] = toolsToFunctionSchema(['edit_docx_file']);
    const parameters = schema.function.parameters as {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, { enum?: string[] }>;
    };
    expect(parameters.required).toEqual(['file_path', 'operation']);
    expect(parameters.additionalProperties).toBe(false);
    expect(parameters.properties.operation.enum).toEqual([
      'create',
      'replace_text',
      'set_paragraph',
      'set_table_cell',
    ]);
  });

  it('扫描达到安全上限时不把未发现目标类型误报为不存在', async () => {
    for (let index = 0; index <= 2000; index += 1) {
      fs.writeFileSync(
        path.join(mocks.projectRoot, `entry-${String(index).padStart(4, '0')}.txt`),
        '',
      );
    }

    const result = await executeToolCall(
      call('list_project_files', { extension: 'json' }),
      context({ permissionMode: 'ask' }),
    );
    expect(result.success).toBe(true);
    expect(result.content).toContain('扫描已达到安全上限');
    expect(result.content).toContain('不能据此断言');
  });

  it('底层文件系统错误不会把项目绝对路径发送给模型', async () => {
    const target = path.join(mocks.projectRoot, 'private.json');
    fs.writeFileSync(target, '{}\n');
    const originalOpen = fs.openSync.bind(fs);
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (path.resolve(String(file)) === path.resolve(target)) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${target}'`), {
          code: 'EACCES',
        });
      }
      return originalOpen(file, flags, mode);
    });

    try {
      const result = await executeToolCall(
        call('read_project_file', { file_path: 'private.json' }),
        context({ permissionMode: 'ask' }),
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('项目文件操作失败');
      expect(result.error).not.toContain(mocks.projectRoot);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('表格工具在 JSON 解析阶段拒绝会丢失精度的数字', async () => {
    for (const [filePath, value] of [
      ['unsafe.xlsx', '9007199254740993'],
      ['unsafe.csv', '1.0000000000000001'],
    ] as const) {
      const result = await executeToolCall(
        call('edit_spreadsheet', {
          file_path: filePath,
          range: 'A1',
          values_json: `[[${value}]]`,
          create_if_missing: true,
        }),
        context(),
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('无法无损表示');
      expect(fs.existsSync(path.join(mocks.projectRoot, filePath))).toBe(false);
    }
  });
});

describe('工具参数递归 JSON Schema', () => {
  beforeEach(() => {
    resetTools();
    registerTool({
      definition: {
        name: 'nested_schema_test',
        description: '递归 schema 测试',
        parameters: [
          {
            name: 'payload',
            type: 'object',
            description: '嵌套对象',
            required: true,
            properties: {
              mode: {
                name: 'mode',
                type: 'string',
                description: '模式',
                enum: ['read', 'write'],
                required: true,
              },
              rows: {
                name: 'rows',
                type: 'array',
                description: '行',
                required: true,
                items: {
                  name: 'row',
                  type: 'object',
                  description: '单行',
                  properties: {
                    value: {
                      name: 'value',
                      type: 'number',
                      description: '数值',
                      required: true,
                    },
                  },
                },
              },
            },
          },
        ],
      },
      handler: async () => ({ success: true, content: 'ok' }),
    });
  });

  it('递归生成 object/array/items/properties/required', () => {
    const [schema] = toolsToFunctionSchema(['nested_schema_test']);
    expect(schema.function.parameters).toEqual({
      type: 'object',
      properties: {
        payload: {
          type: 'object',
          description: '嵌套对象',
          properties: {
            mode: {
              type: 'string',
              description: '模式',
              enum: ['read', 'write'],
            },
            rows: {
              type: 'array',
              description: '行',
              items: {
                type: 'object',
                description: '单行',
                properties: {
                  value: {
                    type: 'number',
                    description: '数值',
                  },
                },
                additionalProperties: false,
                required: ['value'],
              },
            },
          },
          additionalProperties: false,
          required: ['mode', 'rows'],
        },
      },
      required: ['payload'],
      additionalProperties: false,
    });
  });
});
