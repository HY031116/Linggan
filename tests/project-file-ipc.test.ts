import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMain } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  showOpenDialog: vi.fn(),
  fromWebContents: vi.fn(() => null),
  validateJsonBuffer: vi.fn(),
  validateSpreadsheetBuffer: vi.fn(),
  validateDocxBuffer: vi.fn(),
  resolveProjectFilePath: vi.fn(),
  normalizeProjectRelativePath: vi.fn(),
  readProjectFileBuffer: vi.fn(),
  writeProjectFileAtomic: vi.fn(),
  scanProjectFiles: vi.fn(),
  conversationState: {
    conversationId: 'conv_ipc_test',
    projectId: 'proj_ipc_test',
    attachedDocIds: [] as string[],
    attachedFilePaths: [] as string[],
  },
}));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: mocks.fromWebContents },
  dialog: { showOpenDialog: mocks.showOpenDialog },
}));

vi.mock('../src/main/services/project-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/services/project-file.js')>();
  return {
    ...actual,
    resolveProjectFilePath: mocks.resolveProjectFilePath,
    normalizeProjectRelativePath: mocks.normalizeProjectRelativePath,
    readProjectFileBuffer: mocks.readProjectFileBuffer,
    writeProjectFileAtomic: mocks.writeProjectFileAtomic,
    scanProjectFiles: mocks.scanProjectFiles,
  };
});

vi.mock('../src/services/structured-files/json-file.js', () => ({
  readJsonFile: vi.fn(),
  validateJsonBuffer: mocks.validateJsonBuffer,
}));

vi.mock('../src/services/structured-files/spreadsheet-file.js', () => ({
  readSpreadsheetFile: vi.fn(),
  validateSpreadsheetBuffer: mocks.validateSpreadsheetBuffer,
}));

vi.mock('../src/services/structured-files/docx-file.js', () => ({
  readDocxFile: vi.fn(),
  validateDocxBuffer: mocks.validateDocxBuffer,
}));

vi.mock('../src/main/ipc/project.js', () => ({
  getCurrentProjectId: vi.fn(() => null),
}));

vi.mock('../src/main/ipc/conversation-state.js', () => {
  class ConversationProjectMismatchError extends Error {
    readonly code = 'PROJECT_MISMATCH';
  }
  return {
    ConversationProjectMismatchError,
    getOrCreateConvState: vi.fn(() => mocks.conversationState),
    createNewConvState: vi.fn(() => mocks.conversationState),
    setConversationPermissionMode: vi.fn(),
  };
});

vi.mock('../src/main/ipc/chat-context.js', () => ({
  SYSTEM_PROMPT: { role: 'system', content: 'test' },
  buildContextMessages: vi.fn(() => []),
}));

vi.mock('../src/main/ipc/chat-gdd.js', () => ({
  handleGddCommandStream: vi.fn(),
  handleGuideModeStream: vi.fn(),
}));

import { registerChatIpc } from '../src/main/ipc/chat.js';
import {
  assertProjectFileImportBatch,
  MAX_PROJECT_FILE_IMPORT_BYTES,
  MAX_PROJECT_FILE_IMPORT_COUNT,
  registerProjectFileIpc,
} from '../src/main/ipc/project-file.js';
import { ProjectFileError } from '../src/main/services/project-file.js';

type IpcHandler = (event: { sender: object }, raw: unknown) => Promise<unknown>;

interface IpcResponse {
  success: boolean;
  error?: string;
  code?: string;
}

const handlers = new Map<string, IpcHandler>();
const ipcMain = {
  handle: vi.fn((channel: string, handler: IpcHandler) => {
    handlers.set(channel, handler);
  }),
} as unknown as IpcMain;

it.each(['ndjson', 'jsonl'])('预览 %s 走逐行 JSON 读取且保留分页位置', async (extension) => {
  mocks.readProjectFileBuffer.mockReturnValue({
    buffer: Buffer.from('{"a":1}\n{"b":2}\n'),
    sha256: 'test-sha',
  });
  const response = await invoke('project-file:preview', {
    projectId: 'proj_ipc_test',
    path: `records.${extension}`,
    cursor: 8,
  });
  expect(response).toMatchObject({
    success: true,
    data: { kind: 'json', content: '{"b":2}\n', offset: 8, nextOffset: null },
  });
});
const tempDirectories: string[] = [];

const createOversizedBatch = (): string[] => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-project-import-ipc-'));
  tempDirectories.push(directory);
  const selectedPaths: string[] = [];
  for (let index = 0; index < 6; index += 1) {
    const filePath = path.join(directory, `${index}.json`);
    const handle = fs.openSync(filePath, 'w');
    try {
      fs.ftruncateSync(handle, Math.floor(MAX_PROJECT_FILE_IMPORT_BYTES / 5));
    } finally {
      fs.closeSync(handle);
    }
    selectedPaths.push(filePath);
  }
  return selectedPaths;
};

const expectImportLimit = (action: () => void): void => {
  try {
    action();
    throw new Error('预期导入批次被拒绝');
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectFileError);
    expect((error as ProjectFileError).code).toBe('IMPORT_BATCH_LIMIT');
  }
};

const invoke = async (channel: string, raw: unknown): Promise<IpcResponse> => {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`IPC handler 未注册：${channel}`);
  return (await handler({ sender: {} }, raw)) as IpcResponse;
};

const expectNoImportWork = (openSpy: ReturnType<typeof vi.spyOn>): void => {
  expect(openSpy).not.toHaveBeenCalled();
  expect(mocks.resolveProjectFilePath).not.toHaveBeenCalled();
  expect(mocks.validateJsonBuffer).not.toHaveBeenCalled();
  expect(mocks.validateSpreadsheetBuffer).not.toHaveBeenCalled();
  expect(mocks.validateDocxBuffer).not.toHaveBeenCalled();
  expect(mocks.writeProjectFileAtomic).not.toHaveBeenCalled();
  expect(mocks.scanProjectFiles).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.showOpenDialog.mockReset();
  mocks.fromWebContents.mockReset().mockReturnValue(null);
  mocks.validateJsonBuffer.mockReset();
  mocks.validateSpreadsheetBuffer.mockReset();
  mocks.validateDocxBuffer.mockReset();
  mocks.resolveProjectFilePath.mockReset();
  mocks.normalizeProjectRelativePath.mockReset();
  mocks.readProjectFileBuffer.mockReset();
  mocks.writeProjectFileAtomic.mockReset();
  mocks.scanProjectFiles.mockReset();
  handlers.clear();
  mocks.conversationState.attachedDocIds = [];
  mocks.conversationState.attachedFilePaths = [];
  registerProjectFileIpc(ipcMain);
  registerChatIpc(ipcMain);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('项目文件导入批次断言', () => {
  it('在读取和解析文件前拒绝超过数量上限的选择', () => {
    expectImportLimit(() =>
      assertProjectFileImportBatch(
        Array.from({ length: MAX_PROJECT_FILE_IMPORT_COUNT + 1 }, (_, index) =>
          path.join('missing', `${index}.json`),
        ),
      ),
    );
  });

  it('按文件元数据累计并拒绝超过总容量上限的选择', () => {
    expectImportLimit(() => assertProjectFileImportBatch(createOversizedBatch()));
  });
});

describe('project-file:import IPC 批次边界', () => {
  it('真实 handler 在任何读取、解析或写入前拒绝超过 20 个文件', async () => {
    const selectedPaths = Array.from({ length: MAX_PROJECT_FILE_IMPORT_COUNT + 1 }, (_, index) =>
      path.join('missing', `${index}.json`),
    );
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: selectedPaths });
    const lstatSpy = vi.spyOn(fs, 'lstatSync');
    const openSpy = vi.spyOn(fs, 'openSync');

    await expect(
      invoke('project-file:import', { projectId: 'proj_ipc_test' }),
    ).resolves.toMatchObject({
      success: false,
      code: 'IMPORT_BATCH_LIMIT',
    });

    expect(lstatSpy).not.toHaveBeenCalled();
    expectNoImportWork(openSpy);
  });

  it('真实 handler 只读取元数据，并在任何内容读取、解析或写入前拒绝超过 100 MB', async () => {
    const selectedPaths = createOversizedBatch();
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: selectedPaths });
    const openSpy = vi.spyOn(fs, 'openSync');
    const readSpy = vi.spyOn(fs, 'readSync');

    await expect(
      invoke('project-file:import', { projectId: 'proj_ipc_test' }),
    ).resolves.toMatchObject({
      success: false,
      code: 'IMPORT_BATCH_LIMIT',
    });

    expect(readSpy).not.toHaveBeenCalled();
    expectNoImportWork(openSpy);
  });
});

describe('结构化文件附件 IPC 错误码', () => {
  it('chat:attach-file 保留 ProjectFileError.code', async () => {
    mocks.resolveProjectFilePath.mockImplementation(() => {
      throw new ProjectFileError('文件超过读取上限', 'FILE_TOO_LARGE');
    });

    await expect(
      invoke('chat:attach-file', {
        projectId: 'proj_ipc_test',
        conversationId: 'conv_ipc_test',
        path: 'oversized.json',
      }),
    ).resolves.toMatchObject({
      success: false,
      error: '文件超过读取上限',
      code: 'FILE_TOO_LARGE',
    });
  });

  it('chat:detach-file 保留 ProjectFileError.code', async () => {
    mocks.normalizeProjectRelativePath.mockImplementation(() => {
      throw new ProjectFileError('文件路径越界', 'PATH_TRAVERSAL_REJECTED');
    });

    await expect(
      invoke('chat:detach-file', {
        projectId: 'proj_ipc_test',
        conversationId: 'conv_ipc_test',
        path: '../outside.json',
      }),
    ).resolves.toMatchObject({
      success: false,
      error: '文件路径越界',
      code: 'PATH_TRAVERSAL_REJECTED',
    });
  });
});
