/*
 * shared helper for builtin tools
 */
import { logger } from '../../utils/logger.js';
import { toErrorMessage } from '../../utils/error.js';

/** 统一工具错误处理：记录日志并返回标准错误结果 */
export const handleToolError = (error: unknown, toolName: string) => {
  logger.error({ error }, `${toolName} 工具执行失败`);
  return {
    success: false,
    content: '',
    error: toErrorMessage(error),
  };
};
