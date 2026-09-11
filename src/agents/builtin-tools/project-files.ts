/*
 * Structured project file tools: discovery/read (Ask + Edit) and targeted writes (Edit only).
 */
import { readNdjsonFile } from '../../services/structured-files/ndjson-file.js';
import { z } from 'zod';
import { registerTool } from '../tools.js';
import {
  ProjectFileError,
  resolveProjectFilePath,
  scanProjectFiles,
} from '../../main/services/project-file.js';
import {
  editJsonFile,
  parseLosslessJson,
  readJsonFile,
} from '../../services/structured-files/json-file.js';
import {
  editSpreadsheetFile,
  readSpreadsheetFile,
  type SpreadsheetCellInput,
} from '../../services/structured-files/spreadsheet-file.js';
import {
  editDocxFile,
  readDocxFile,
  type DocxCreateBlock,
  type DocxEditInput,
} from '../../services/structured-files/docx-file.js';
import { handleToolError } from './shared.js';
import { logger } from '../../utils/logger.js';

const hashSchema = z.string().regex(/^[a-fA-F0-9]{64}$/, 'SHA-256 必须是 64 位十六进制字符串');
const filePathSchema = z.string().min(1, '文件路径不能为空').max(500, '文件路径过长');
const spreadsheetScalarSchema = z.union([
  z.string().max(20_000, '单元格文本过长'),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
const spreadsheetCellSchema = z.union([
  spreadsheetScalarSchema,
  z
    .object({
      formula: z.string().min(1, '公式不能为空').max(2000, '公式过长'),
      result: spreadsheetScalarSchema.optional(),
    })
    .strict(),
]);
const spreadsheetMatrixSchema = z
  .array(z.array(spreadsheetCellSchema).min(1).max(50))
  .min(1)
  .max(200);

const docxParagraphSchema = z
  .object({
    type: z.literal('paragraph'),
    text: z.string().max(100_000),
    style: z.enum(['title', 'heading1', 'heading2', 'heading3', 'body']).optional(),
  })
  .strict();
const docxTableSchema = z
  .object({
    type: z.literal('table'),
    rows: z
      .array(z.array(z.string().max(20_000)).min(1).max(50))
      .min(1)
      .max(500),
  })
  .strict();
const docxBlocksSchema = z.array(
  z.discriminatedUnion('type', [docxParagraphSchema, docxTableSchema]),
);

const ensureProject = (projectId: string | null): string => {
  if (!projectId) {
    throw new ProjectFileError('没有选择项目，请先选择一个项目', 'PROJECT_REQUIRED');
  }
  return projectId;
};

const parseJsonArgument = (value: string, label: string): unknown => {
  try {
    return parseLosslessJson(value);
  } catch (error) {
    if (error instanceof ProjectFileError) throw error;
    throw new ProjectFileError(`${label} 必须是有效 JSON`, 'INVALID_TOOL_ARGUMENT');
  }
};

const handleProjectFileToolError = (error: unknown, toolName: string) => {
  if (error instanceof ProjectFileError || error instanceof z.ZodError) {
    return handleToolError(error, toolName);
  }
  logger.error({ error }, `${toolName} 项目文件工具执行失败`);
  return {
    success: false,
    content: '',
    error: '项目文件操作失败，请检查文件是否可访问或被其他程序占用后重试。',
  };
};

export const registerListProjectFilesTool = (): void => {
  registerTool({
    definition: {
      name: 'list_project_files',
      description:
        '列出当前项目目录中的 JSON、NDJSON/JSONL、Excel/CSV/TSV 和 DOCX 文件。只返回项目内相对路径和元数据；不确定文件位置时先调用本工具。',
      parameters: [
        {
          name: 'extension',
          type: 'string',
          description: '可选扩展名过滤：json、ndjson、jsonl、xlsx、xls、csv、tsv 或 docx',
          enum: ['json', 'ndjson', 'jsonl', 'xlsx', 'xls', 'csv', 'tsv', 'docx'],
        },
      ],
    },
    paramSchema: z.object({
      extension: z
        .enum(['json', 'ndjson', 'jsonl', 'xlsx', 'xls', 'csv', 'tsv', 'docx'])
        .optional(),
    }),
    handler: async (args, context) => {
      try {
        const projectId = ensureProject(context.projectId);
        const extension = args.extension as string | undefined;
        const scan = scanProjectFiles(projectId);
        const files = scan.files.filter((file) => !extension || file.extension === `.${extension}`);
        if (files.length === 0) {
          return {
            success: true,
            content: scan.truncated
              ? '扫描已达到安全上限，当前已扫描范围内没有匹配文件；不能据此断言项目中不存在该类型，请缩小项目目录后重试。'
              : '当前项目中没有匹配的结构化文件。',
          };
        }
        const visible = files.slice(0, 200);
        const lines = visible.map(
          (file, index) =>
            `${index + 1}. ${JSON.stringify(file.path)} | ${file.kind} | ${file.size} bytes | ${file.readable ? '可读取' : file.reason}`,
        );
        if (visible.length < files.length) {
          lines.push(
            `...另有 ${files.length - visible.length} 个文件未显示，请使用 extension 缩小范围。`,
          );
        }
        if (scan.truncated) {
          lines.push('目录内容较多，扫描已达到安全上限；请缩小项目目录后重试。');
        }
        return {
          success: true,
          content: `当前项目共有 ${files.length} 个匹配文件：\n\n${lines.join('\n')}`,
        };
      } catch (error) {
        return handleProjectFileToolError(error, 'list_project_files');
      }
    },
  });
};

export const registerReadProjectFileTool = (): void => {
  registerTool({
    definition: {
      name: 'read_project_file',
      description:
        '按格式安全读取当前项目内的结构化文件。JSON 可用 json_pointer；NDJSON/JSONL 逐行校验、按字符分页读取原文（不支持 json_pointer）；Excel/CSV 可用 sheet、range 和行分页；DOCX 用 offset/limit 按段落或表格行分页。返回的 SHA-256 是后续修改文件的必需并发凭据。',
      parameters: [
        {
          name: 'file_path',
          type: 'string',
          description: 'list_project_files 返回的项目内相对路径',
          required: true,
        },
        {
          name: 'json_pointer',
          type: 'string',
          description: 'JSON Pointer，例如 /combat/damage；空字符串表示根节点',
        },
        { name: 'sheet', type: 'string', description: '表格工作表名称；不填读取第一张表' },
        { name: 'range', type: 'string', description: '表格范围，例如 A1:F50；不填读取使用范围' },
        {
          name: 'offset',
          type: 'number',
          description: 'JSON/NDJSON/JSONL 字符偏移、表格行偏移或 DOCX 内容块偏移，默认 0',
        },
        {
          name: 'limit',
          type: 'number',
          description: '表格最多返回行数或 DOCX 最多返回块数，默认 50，最大 200',
        },
        {
          name: 'max_length',
          type: 'number',
          description: 'JSON/NDJSON/JSONL 最多返回字符数，默认 8000，最大 20000',
        },
      ],
    },
    paramSchema: z.object({
      file_path: filePathSchema,
      json_pointer: z.string().max(2000).optional(),
      sheet: z.string().min(1).max(31).optional(),
      range: z
        .string()
        .regex(/^[A-Za-z]{1,3}[1-9]\d*(?::[A-Za-z]{1,3}[1-9]\d*)?$/)
        .optional(),
      offset: z.number().int().min(0).optional().default(0),
      limit: z.number().int().min(1).max(200).optional().default(50),
      max_length: z.number().int().min(100).max(20_000).optional().default(8000),
    }),
    executionMode: 'sequential',
    handler: async (args, context) => {
      try {
        const projectId = ensureProject(context.projectId);
        const filePath = args.file_path as string;
        const resolved = resolveProjectFilePath(projectId, filePath, { mustExist: true });
        const offset = args.offset as number;
        const limit = args.limit as number;

        if (resolved.extension === '.ndjson' || resolved.extension === '.jsonl') {
          if (args.json_pointer)
            throw new Error('NDJSON/JSONL 不支持 JSON Pointer，请用 offset 和 max_length 分页读取');
          const result = readNdjsonFile(
            projectId,
            resolved.relativePath,
            offset,
            args.max_length as number,
          );
          return {
            success: true,
            content: 'NDJSON 文件原文（分页可能从行中间开始）：\n' + JSON.stringify(result),
            filePath: result.path,
            fileType: 'json' as const,
            sha256: result.sha256,
          };
        }
        if (resolved.extension === '.json') {
          const result = readJsonFile(
            projectId,
            resolved.relativePath,
            (args.json_pointer as string | undefined) || '',
            offset,
            args.max_length as number,
          );
          return {
            success: true,
            content: `JSON 文件读取结果：\n${JSON.stringify(result, null, 2)}`,
            filePath: result.path,
            fileType: 'json' as const,
            sha256: result.sha256,
          };
        }
        if (
          resolved.extension === '.xlsx' ||
          resolved.extension === '.xls' ||
          resolved.extension === '.csv' ||
          resolved.extension === '.tsv'
        ) {
          const result = await readSpreadsheetFile(projectId, resolved.relativePath, {
            sheet: args.sheet as string | undefined,
            range: args.range as string | undefined,
            rowOffset: offset,
            rowLimit: limit,
          });
          return {
            success: true,
            content: `表格文件读取结果：\n${JSON.stringify(result, null, 2)}`,
            filePath: result.path,
            fileType: 'spreadsheet' as const,
            sha256: result.sha256,
          };
        }
        const result = await readDocxFile(projectId, resolved.relativePath, offset, limit);
        return {
          success: true,
          content: `DOCX 文件读取结果：\n${JSON.stringify(result, null, 2)}`,
          filePath: result.path,
          fileType: 'document' as const,
          sha256: result.sha256,
        };
      } catch (error) {
        return handleProjectFileToolError(error, 'read_project_file');
      }
    },
  });
};

export const registerEditJsonFileTool = (): void => {
  registerTool({
    definition: {
      name: 'edit_json_file',
      description:
        '创建或按 JSON Pointer 精准修改项目内 JSON 文件。修改现有文件前必须先用 read_project_file 读取，并传入其 SHA-256；不会整文件重排未修改区域。',
      parameters: [
        { name: 'file_path', type: 'string', description: '项目内 .json 相对路径', required: true },
        {
          name: 'action',
          type: 'string',
          description: 'create 新建、set 设置值、delete 删除值',
          enum: ['create', 'set', 'delete'],
          required: true,
        },
        { name: 'pointer', type: 'string', description: 'JSON Pointer；根节点使用空字符串' },
        {
          name: 'value_json',
          type: 'string',
          description: 'create/set 的 JSON 编码值，例如 12、"hard"、{"hp":100}',
        },
        {
          name: 'expected_sha256',
          type: 'string',
          description: '修改现有文件时，read_project_file 返回的 SHA-256',
        },
      ],
    },
    paramSchema: z
      .object({
        file_path: filePathSchema,
        action: z.enum(['create', 'set', 'delete']),
        pointer: z.string().max(2000).optional(),
        value_json: z
          .string()
          .max(2 * 1024 * 1024)
          .optional(),
        expected_sha256: hashSchema.optional(),
      })
      .superRefine((value, ctx) => {
        if (
          (value.action === 'create' || value.action === 'set') &&
          value.value_json === undefined
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['value_json'],
            message: '该操作需要 value_json',
          });
        }
        if (value.action !== 'create' && !value.expected_sha256) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['expected_sha256'],
            message: '修改现有文件前必须传入 SHA-256',
          });
        }
      }),
    executionMode: 'sequential',
    handler: async (args, context) => {
      try {
        const projectId = ensureProject(context.projectId);
        const result = await editJsonFile(
          projectId,
          args.file_path as string,
          {
            action: args.action as 'create' | 'set' | 'delete',
            pointer: args.pointer as string | undefined,
            valueJson: args.value_json as string | undefined,
            expectedSha256: args.expected_sha256 as string | undefined,
          },
          context.signal,
        );
        return {
          success: true,
          content: `JSON 文件已${args.action === 'create' ? '创建' : '修改'}：${result.path}\nSHA-256：${result.sha256}`,
          filePath: result.path,
          fileType: 'json' as const,
          fileChanged: true,
          sha256: result.sha256,
        };
      } catch (error) {
        return handleProjectFileToolError(error, 'edit_json_file');
      }
    },
  });
};

export const registerEditSpreadsheetTool = (): void => {
  registerTool({
    definition: {
      name: 'edit_spreadsheet',
      description:
        '精准写入项目内 XLSX、CSV 或 TSV 的目标单元格区域，可新建文件。XLS 仅可读取，不能安全写回。修改现有文件前必须先读取并传入 SHA-256；XLSX 公式用 {"formula":"A1+B1","result":3}。',
      parameters: [
        {
          name: 'file_path',
          type: 'string',
          description: '项目内 .xlsx/.csv/.tsv 相对路径',
          required: true,
        },
        { name: 'sheet', type: 'string', description: 'XLSX 工作表名称；新建默认 Sheet1' },
        {
          name: 'range',
          type: 'string',
          description: '写入范围或左上角锚点，例如 B2 或 B2:D5',
          required: true,
        },
        {
          name: 'values_json',
          type: 'string',
          description:
            '等宽二维 JSON 数组。支持字符串、数字、布尔、null；XLSX 公式可用对象，例如 [["名称",1],["合计",{"formula":"SUM(B1:B1)","result":1}]]',
          required: true,
        },
        {
          name: 'expected_sha256',
          type: 'string',
          description: '修改现有文件时，read_project_file 返回的 SHA-256',
        },
        {
          name: 'create_if_missing',
          type: 'boolean',
          description: '目标不存在时是否新建，默认 false',
        },
      ],
    },
    paramSchema: z.object({
      file_path: filePathSchema,
      sheet: z.string().min(1).max(31).optional(),
      range: z.string().regex(/^[A-Za-z]{1,3}[1-9]\d*(?::[A-Za-z]{1,3}[1-9]\d*)?$/),
      values_json: z
        .string()
        .min(2)
        .max(2 * 1024 * 1024),
      expected_sha256: hashSchema.optional(),
      create_if_missing: z.boolean().optional().default(false),
    }),
    executionMode: 'sequential',
    handler: async (args, context) => {
      try {
        const projectId = ensureProject(context.projectId);
        const parsed = spreadsheetMatrixSchema.parse(
          parseJsonArgument(args.values_json as string, 'values_json'),
        ) as SpreadsheetCellInput[][];
        const result = await editSpreadsheetFile(
          projectId,
          args.file_path as string,
          {
            sheet: args.sheet as string | undefined,
            range: args.range as string,
            values: parsed,
            expectedSha256: args.expected_sha256 as string | undefined,
            createIfMissing: args.create_if_missing as boolean,
          },
          context.signal,
        );
        return {
          success: true,
          content: `表格文件已写入：${result.path}\nSHA-256：${result.sha256}`,
          filePath: result.path,
          fileType: 'spreadsheet' as const,
          fileChanged: true,
          sha256: result.sha256,
        };
      } catch (error) {
        return handleProjectFileToolError(error, 'edit_spreadsheet');
      }
    },
  });
};

export const registerEditDocxFileTool = (): void => {
  registerTool({
    definition: {
      name: 'edit_docx_file',
      description:
        '创建或精准修改项目内 DOCX。支持唯一文本替换、按 read_project_file 返回的段落 block_index 覆盖段落、按 table_index/row_index/column_index 覆盖表格单元格；不会用纯文本重建整篇文档。',
      parameters: [
        { name: 'file_path', type: 'string', description: '项目内 .docx 相对路径', required: true },
        {
          name: 'operation',
          type: 'string',
          description: '要执行的 DOCX 操作',
          enum: ['create', 'replace_text', 'set_paragraph', 'set_table_cell'],
          required: true,
        },
        {
          name: 'content_json',
          type: 'string',
          description:
            'create 时的内容块数组，例如 [{"type":"paragraph","text":"标题","style":"title"},{"type":"table","rows":[["列1","列2"],["值1","值2"]]}]',
        },
        { name: 'old_text', type: 'string', description: 'replace_text 要替换的精确原文' },
        { name: 'new_text', type: 'string', description: '替换后或覆盖后的文本' },
        { name: 'replace_all', type: 'boolean', description: '是否替换所有匹配，默认 false' },
        { name: 'block_index', type: 'number', description: 'set_paragraph 的段落块索引' },
        { name: 'table_index', type: 'number', description: 'set_table_cell 的表格索引' },
        { name: 'row_index', type: 'number', description: 'set_table_cell 的行索引' },
        { name: 'column_index', type: 'number', description: 'set_table_cell 的列索引' },
        {
          name: 'expected_sha256',
          type: 'string',
          description: '修改现有文件时，read_project_file 返回的 SHA-256',
        },
      ],
    },
    paramSchema: z
      .object({
        file_path: filePathSchema,
        operation: z.enum(['create', 'replace_text', 'set_paragraph', 'set_table_cell']),
        content_json: z
          .string()
          .max(4 * 1024 * 1024)
          .optional(),
        old_text: z.string().max(100_000).optional(),
        new_text: z.string().max(100_000).optional(),
        replace_all: z.boolean().optional(),
        block_index: z.number().int().min(0).optional(),
        table_index: z.number().int().min(0).optional(),
        row_index: z.number().int().min(0).optional(),
        column_index: z.number().int().min(0).optional(),
        expected_sha256: hashSchema.optional(),
      })
      .superRefine((value, ctx) => {
        if (value.operation !== 'create' && !value.expected_sha256) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['expected_sha256'],
            message: '修改现有 DOCX 前必须传入 SHA-256',
          });
        }
        if (value.operation === 'create' && !value.content_json) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['content_json'],
            message: 'create 需要 content_json',
          });
        }
        if (
          value.operation === 'replace_text' &&
          (!value.old_text || value.new_text === undefined)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['old_text'],
            message: 'replace_text 需要 old_text 和 new_text',
          });
        }
        if (
          value.operation === 'set_paragraph' &&
          (value.block_index === undefined || value.new_text === undefined)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['block_index'],
            message: 'set_paragraph 需要 block_index 和 new_text',
          });
        }
        if (
          value.operation === 'set_table_cell' &&
          (value.table_index === undefined ||
            value.row_index === undefined ||
            value.column_index === undefined ||
            value.new_text === undefined)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['table_index'],
            message: 'set_table_cell 需要 table_index、row_index、column_index 和 new_text',
          });
        }
      }),
    executionMode: 'sequential',
    handler: async (args, context) => {
      try {
        const projectId = ensureProject(context.projectId);
        const operation = args.operation as DocxEditInput['operation'];
        let input: DocxEditInput;
        if (operation === 'create') {
          const blocks = docxBlocksSchema.parse(
            parseJsonArgument(args.content_json as string, 'content_json'),
          ) as DocxCreateBlock[];
          input = { operation, blocks };
        } else if (operation === 'replace_text') {
          input = {
            operation,
            expectedSha256: args.expected_sha256 as string,
            oldText: args.old_text as string,
            newText: args.new_text as string,
            replaceAll: args.replace_all as boolean | undefined,
          };
        } else if (operation === 'set_paragraph') {
          input = {
            operation,
            expectedSha256: args.expected_sha256 as string,
            blockIndex: args.block_index as number,
            newText: args.new_text as string,
          };
        } else {
          input = {
            operation,
            expectedSha256: args.expected_sha256 as string,
            tableIndex: args.table_index as number,
            rowIndex: args.row_index as number,
            columnIndex: args.column_index as number,
            newText: args.new_text as string,
          };
        }
        const result = await editDocxFile(
          projectId,
          args.file_path as string,
          input,
          context.signal,
        );
        return {
          success: true,
          content: `DOCX 文件已${operation === 'create' ? '创建' : '修改'}：${result.path}${result.replacements === undefined ? '' : `\n替换 ${result.replacements} 处`}\nSHA-256：${result.sha256}`,
          filePath: result.path,
          fileType: 'document' as const,
          fileChanged: true,
          sha256: result.sha256,
        };
      } catch (error) {
        return handleProjectFileToolError(error, 'edit_docx_file');
      }
    },
  });
};

export const registerProjectFileTools = (): void => {
  registerListProjectFilesTool();
  registerReadProjectFileTool();
  registerEditJsonFileTool();
  registerEditSpreadsheetTool();
  registerEditDocxFileTool();
};
