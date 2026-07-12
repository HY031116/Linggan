import { BrowserWindow, dialog, OpenDialogOptions } from 'electron';

/**
 * 弹出目录选择对话框。封装 project:pickDocsDir 与 config:pickExportDir 共用的逻辑。
 *
 * 设计原则：单一职责--只负责"让用户选一个目录"，返回选中路径或 CANCELLED。
 * 调用方负责后续业务校验（如可写性、冲突检查）。
 */
export type PickDirectoryResult =
  | { success: true; data: { path: string } }
  | { success: false; code: 'CANCELLED'; error?: string }
  | { success: false; code: string; error: string };

export const pickDirectory = async (
  senderWebContents: Electron.WebContents,
  options: {
    title: string;
    current?: string;
  },
): Promise<PickDirectoryResult> => {
  try {
    const win = BrowserWindow.fromWebContents(senderWebContents);
    const openOptions: OpenDialogOptions = {
      title: options.title,
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: options.current && options.current.trim() ? options.current : undefined,
    };
    const { canceled, filePaths } = win
      ? await dialog.showOpenDialog(win, openOptions)
      : await dialog.showOpenDialog(openOptions);
    if (canceled || filePaths.length === 0) {
      return { success: false, code: 'CANCELLED' };
    }
    return { success: true, data: { path: filePaths[0] } };
  } catch (error) {
    return {
      success: false,
      code: 'DIALOG_ERROR',
      error: error instanceof Error ? error.message : String(error),
    };
  }
};
