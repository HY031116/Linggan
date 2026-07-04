import { app, BrowserWindow, ipcMain, shell } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger.js';
import { initDatabase, closeDatabase } from './db.js';
import { registerIpcHandlers } from './ipc/index.js';
import { loadConfig, setDataPath } from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const dataRoot = path.join(process.cwd(), 'data');
app.setPath('userData', dataRoot);
setDataPath(dataRoot);

let mainWindow: BrowserWindow | null = null;

process.on('uncaughtException', (error) => {
  logger.error({ err: error }, '主进程未捕获异常');
});

process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, '主进程未处理的 Promise 拒绝');
});

const createWindow = () => {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: '灵感 Linggan',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const isDev = !app.isPackaged;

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
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  logger.info('主窗口已创建');
};

const sleep = (ms: number): Promise<void> => {
  return new Promise((resolve) => setTimeout(resolve, ms));
};

app.whenReady().then(async () => {
  logger.info('应用已就绪');
  logger.info({ dataPath: dataRoot }, '数据路径已设置');

  createWindow();

  await sleep(500);

  try {
    loadConfig();
    logger.info('配置加载完成');
  } catch (error) {
    logger.error({ error }, '配置加载失败');
  }

  try {
    await initDatabase();
    logger.info('数据库初始化完成');
  } catch (error) {
    logger.error({ error }, '数据库初始化失败');
  }

  try {
    registerIpcHandlers();
    logger.info('IPC 处理器注册完成');
  } catch (error) {
    logger.error({ error }, 'IPC 处理器注册失败');
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  closeDatabase();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  closeDatabase();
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

ipcMain.handle('app:openExternal', async (_event, { url }) => {
  shell.openExternal(url);
  return { success: true, data: { opened: true } };
});
