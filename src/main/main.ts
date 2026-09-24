import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import type { WebContents } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger.js';
import { initDatabase, closeDatabase } from './db.js';
import { recoverDocumentFileTransactions } from './document-file-transaction.js';
import { registerIpcHandlers } from './ipc/index.js';
import { loadConfig, setDataPath } from '../config/index.js';
import { registerBuiltinTools } from '../agents/builtin-tools.js';
import { initSkillRegistry } from '../agents/skills/index.js';
import { createBackupAsync, startScheduledBackup, stopScheduledBackup } from './services/backup.js';
import { startMemorySampling, stopMemorySampling } from '../utils/memory-sampler.js';
import { initEmbeddingService, disposeEmbeddingWorker } from '../services/embedding.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const isDev = /[\\/]node_modules[\\/]electron[\\/]/.test(process.execPath);
// dev 数据目录从主模块位置推导；隔离冒烟测试可显式传入临时目录，避免触碰项目 data/。
const isolatedTestDataRoot = isDev ? process.env.LINGGAN_TEST_DATA_DIR?.trim() : undefined;
const dataRoot = isolatedTestDataRoot
  ? path.resolve(isolatedTestDataRoot)
  : isDev
    ? path.resolve(__dirname, '..', '..', 'data')
    : app.getPath('userData');
if (isDev) {
  app.setPath('userData', dataRoot);
}
setDataPath(dataRoot);

let mainWindow: BrowserWindow | null = null;

/**
 * 获取主窗口的 webContents，供 IPC 模块延迟访问。
 *
 * 背景说明：
 * - registerIpcHandlers() 在 app.whenReady() 内、createWindow() 之前调用，
 *   IPC 注册时 mainWindow 尚未创建，无法直接拿到 webContents。
 * - 但 IPC 处理器是延迟触发的（用户操作时才调用），届时窗口已存在。
 * - 因此 IPC 模块通过此 getter 在事件触发时按需取 webContents，避免在
 *   注册期硬传入一个会变成 null 的引用。
 *
 * @returns 主窗口的 webContents，若窗口尚未创建或已关闭则返回 null
 */
export const getMainWebContents = (): WebContents | null => {
  return mainWindow?.webContents ?? null;
};

process.on('uncaughtException', (error) => {
  logger.error({ err: error }, '主进程未捕获异常');
});

process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, '主进程未处理的 Promise 拒绝');
});

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

const openExternalSafe = (url: string) => {
  try {
    const parsed = new URL(url);
    if (ALLOWED_PROTOCOLS.has(parsed.protocol)) {
      shell.openExternal(url);
      return true;
    }
    logger.warn({ url, protocol: parsed.protocol }, '拒绝打开非 http(s) 链接');
    return false;
  } catch {
    logger.warn({ url }, '无效 URL，拒绝打开');
    return false;
  }
};

const createWindow = () => {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: '灵感 Linggan',
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#0B0E14',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (isDev) {
    mainWindow.loadFile(path.join(__dirname, '../../src/renderer/index.html'));
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    logger.info('主窗口已显示');
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', { isMaximized: true });
  });

  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', { isMaximized: false });
  });

  logger.info('主窗口已创建');
};

app.whenReady().then(async () => {
  logger.info('应用已就绪');
  logger.info({ dataPath: dataRoot, isDev }, '数据路径已设置');

  try {
    loadConfig();
    logger.info('配置加载完成');
  } catch (error) {
    logger.error({ error }, '配置加载失败');
  }

  try {
    await initDatabase();
    const recovery = recoverDocumentFileTransactions();
    logger.info(recovery, '文档文件操作恢复检查完成');
    logger.info('数据库初始化完成');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ error }, '数据库初始化失败');
    await dialog.showMessageBox({
      type: 'error',
      title: '数据库无法打开',
      message: '应用数据尚未修改，灵感将退出以保护数据库。',
      detail: `${message}\n\n请使用支持此数据库版本的较新应用，或先备份数据目录后再处理。`,
      buttons: ['退出'],
      defaultId: 0,
      noLink: true,
    });
    app.quit();
    return;
  }

  // 启动备份 + 定时备份（在 initDatabase 之后，确保可序列化不可变数据库字节）
  try {
    void createBackupAsync('startup')
      .then((startupBackup) => {
        if (startupBackup) {
          const context = {
            backupName: startupBackup.name,
            unavailableProjectCount: startupBackup.unavailableProjectCount,
          };
          if (startupBackup.partial) {
            logger.warn(context, '启动备份仅部分完成，请检查不可用项目目录');
          } else {
            logger.info(context, '启动备份已创建');
          }
        }
      })
      .catch((error: unknown) => {
        logger.error({ error }, '启动备份后台任务失败（不阻塞主流程）');
      });
    startScheduledBackup();
  } catch (error) {
    logger.error({ error }, '启动备份失败（不阻塞主流程）');
  }

  try {
    registerIpcHandlers();
    logger.info('IPC 处理器注册完成');
  } catch (error) {
    logger.error({ error }, 'IPC 处理器注册失败');
  }

  try {
    registerBuiltinTools();
  } catch (error) {
    logger.error({ error }, '内置工具注册失败');
  }

  try {
    initSkillRegistry();
  } catch (error) {
    logger.error({ error }, 'skill registry 初始化失败');
  }

  createWindow();

  // 启动内存周期采样（诊断 4.7G 占用根因，诊断完成后可移除）
  startMemorySampling();

  // 初始化 embedding 服务（Worker 隔离模式，闲时自动销毁释放 arena）
  initEmbeddingService();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    closeDatabase().finally(() => {
      app.quit();
    });
  }
});

let isQuitting = false;
app.on('before-quit', (e) => {
  if (isQuitting) return;
  e.preventDefault();
  isQuitting = true;
  stopScheduledBackup();
  stopMemorySampling();
  disposeEmbeddingWorker();
  closeDatabase().finally(() => {
    app.quit();
  });
});

ipcMain.handle('app:info', async () => {
  return {
    success: true,
    data: {
      name: '灵感 Linggan',
      version: app.getVersion(),
      platform: process.platform,
      dataPath: dataRoot,
    },
  };
});

ipcMain.handle('app:openDataFolder', async () => {
  shell.openPath(dataRoot);
  return { success: true, data: { opened: true } };
});

ipcMain.handle('app:openExternal', async (_event, { url }: { url: string }) => {
  const opened = openExternalSafe(url);
  return { success: opened, data: { opened } };
});

ipcMain.handle('window:minimize', () => {
  if (mainWindow) mainWindow.minimize();
  return { success: true };
});

ipcMain.handle('window:maximize', () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  }
  return { success: true };
});

ipcMain.handle('window:close', () => {
  if (mainWindow) mainWindow.close();
  return { success: true };
});

ipcMain.handle('window:isMaximized', () => {
  return { success: true, data: { isMaximized: mainWindow?.isMaximized() ?? false } };
});
