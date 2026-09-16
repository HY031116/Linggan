import { ipcMain } from 'electron';
import { registerProjectIpc } from './project.js';
import { registerDocumentIpc } from './document.js';
import { registerChatIpc } from './chat.js';
import { registerConversationIpc } from './conversation.js';
import { registerConfigIpc } from './config.js';
import { registerTemplateIpc } from './template.js';
import { registerSkillIpc } from './skill.js';
import { registerKeySettingsIpc } from './key-settings.js';
import { registerMemoryIpc } from './memory.js';
import { registerDesignTaskIpc } from './design-task.js';
import { registerBackupIpc } from './backup.js';
import { registerProjectFileIpc } from './project-file.js';
import { registerAskUserIpc } from './ask-user.js';
import { logger } from '../../utils/logger.js';

export const registerIpcHandlers = () => {
  registerProjectIpc(ipcMain);
  registerDocumentIpc(ipcMain);
  registerChatIpc(ipcMain);
  registerConversationIpc(ipcMain);
  registerConfigIpc(ipcMain);
  registerTemplateIpc(ipcMain);
  registerSkillIpc(ipcMain);
  registerKeySettingsIpc(ipcMain);
  registerMemoryIpc(ipcMain);
  registerDesignTaskIpc(ipcMain);
  registerBackupIpc(ipcMain);
  registerProjectFileIpc(ipcMain);
  registerAskUserIpc(ipcMain);
  logger.info('IPC 处理器已注册');
};

export default registerIpcHandlers;
