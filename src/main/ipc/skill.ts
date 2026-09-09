/**
 * Skill IPC 处理器
 *
 * 通道命名遵循 domain:action 规范（AGENTS.md）。
 * 所有入参经 Zod 校验，返回统一 { success, data?, error?, code? }。
 */
import type { IpcMain } from 'electron';
import { z } from 'zod';
import { validateIpcInput } from './validate.js';
import {
  listSkills,
  getSkillContent,
  createSkill,
  updateSkill,
  deleteSkill,
  setDefaultAttached,
  setConversationSkills,
} from '../../agents/skills/skill-registry.js';
import { logger } from '../../utils/logger.js';
import { listExperts } from '../../agents/team/experts.js';

export const registerSkillIpc = (ipcMain: IpcMain): void => {
  // skill:list — 列出全部 skill（触发惰性增量扫描）
  ipcMain.handle('skill:list', async (_event, raw) => {
    const result = validateIpcInput(z.object({ conversationId: z.string().optional() }), raw);
    if (!result.success) return result;
    try {
      const skills = listSkills(result.data.conversationId);
      return { success: true, data: skills };
    } catch (error) {
      logger.error({ error }, 'skill:list 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // skill:listExperts — 列出可派发专家（frontmatter role: agent 的技能，多智能体协作入口用）。
  // 无参通道，模式照抄 config:listSwitchable；persona 正文不返回（面板只需要元数据）。
  ipcMain.handle('skill:listExperts', async () => {
    try {
      const experts = listExperts().map(({ persona: _persona, ...rest }) => rest);
      return { success: true, data: experts };
    } catch (error) {
      logger.error({ error }, 'skill:listExperts 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // skill:get — 取完整内容
  ipcMain.handle('skill:get', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      const skill = getSkillContent(result.data.id);
      if (!skill) {
        return { success: false, error: '技能不存在', code: 'NOT_FOUND' };
      }
      return { success: true, data: { meta: skill, content: skill.content } };
    } catch (error) {
      logger.error({ error }, 'skill:get 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // skill:create — 新建 SKILL.md 文件
  ipcMain.handle('skill:create', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        id: z.string().optional(),
        name: z.string().min(1).max(200),
        description: z.string().min(1).max(500),
        content: z.string().min(1),
        version: z.string().optional(),
        author: z.string().optional(),
        tags: z.array(z.string()).optional(),
        // 多智能体扩展：role: agent = 创建即可派发专家；icon 为 lucide 图标名；
        // llmProvider/llmModel 为专家级模型绑定（供应商 id + 模型名，可留空回退主模型）
        role: z.string().max(30).optional(),
        icon: z.string().max(40).optional(),
        llmProvider: z.string().max(40).optional(),
        llmModel: z.string().max(120).optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const {
        name,
        description,
        content,
        version,
        author,
        tags,
        role,
        icon,
        llmProvider,
        llmModel,
      } = result.data;
      const created = createSkill(
        name,
        description,
        content,
        version,
        author,
        tags,
        role,
        icon,
        llmProvider,
        llmModel,
      );
      return { success: true, data: created.meta };
    } catch (error) {
      logger.error({ error }, 'skill:create 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // skill:update — 写回 SKILL.md
  ipcMain.handle('skill:update', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1).max(200).optional(),
        description: z.string().min(1).max(500).optional(),
        content: z.string().optional(),
        role: z.string().max(30).optional(),
        icon: z.string().max(40).optional(),
        llmProvider: z.string().max(40).optional(),
        llmModel: z.string().max(120).optional(),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      const meta = updateSkill(result.data.id, {
        name: result.data.name,
        description: result.data.description,
        content: result.data.content,
        role: result.data.role,
        icon: result.data.icon,
        llmProvider: result.data.llmProvider,
        llmModel: result.data.llmModel,
      });
      if (!meta) {
        return { success: false, error: '技能不存在', code: 'NOT_FOUND' };
      }
      return { success: true, data: meta };
    } catch (error) {
      logger.error({ error }, 'skill:update 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // skill:delete — 删目录 + 清 DB
  ipcMain.handle('skill:delete', async (_event, raw) => {
    const result = validateIpcInput(z.object({ id: z.string().min(1) }), raw);
    if (!result.success) return result;
    try {
      deleteSkill(result.data.id);
      return { success: true, data: { deleted: true } };
    } catch (error) {
      logger.error({ error }, 'skill:delete 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // skill:setDefaultAttached — 设置/取消默认挂接
  ipcMain.handle('skill:setDefaultAttached', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({ id: z.string().min(1), attached: z.boolean() }),
      raw,
    );
    if (!result.success) return result;
    try {
      const meta = setDefaultAttached(result.data.id, result.data.attached);
      if (!meta) {
        return { success: false, error: '技能不存在', code: 'NOT_FOUND' };
      }
      return { success: true, data: meta };
    } catch (error) {
      logger.error({ error }, 'skill:setDefaultAttached 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // skill:setConversationSkills — 设当前对话挂接集
  ipcMain.handle('skill:setConversationSkills', async (_event, raw) => {
    const result = validateIpcInput(
      z.object({
        conversationId: z.string().min(1),
        skillIds: z.array(z.string()),
      }),
      raw,
    );
    if (!result.success) return result;
    try {
      setConversationSkills(result.data.conversationId, result.data.skillIds);
      return { success: true, data: { set: true } };
    } catch (error) {
      logger.error({ error }, 'skill:setConversationSkills 失败');
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
};

export default registerSkillIpc;
