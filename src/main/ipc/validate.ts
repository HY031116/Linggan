/**
 * IPC 入参验证工具
 *
 * 所有 IPC handler 必须通过此函数验证入参（AGENTS.md 规范）。
 * 验证失败时返回统一的 VALIDATION_ERROR 响应。
 */
import { ZodSchema } from 'zod';

export type IpcValidationResult<T> =
  { success: true; data: T } | { success: false; error: string; code: string };

export const validateIpcInput = <T>(schema: ZodSchema<T>, raw: unknown): IpcValidationResult<T> => {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      success: false,
      error: firstIssue?.message || '参数验证失败',
      code: 'VALIDATION_ERROR',
    };
  }
  return { success: true, data: parsed.data };
};
