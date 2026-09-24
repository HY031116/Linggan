// @ts-check
/**
 * 统一错误上报工具
 * 当前：console.error 输出（开发调试）
 * 未来扩展点：可通过 IPC 上报到主进程 pino 记录
 */

/**
 * 上报错误到统一出口
 * @param {Error|unknown} error - 错误对象或任意值
 * @param {string} [context] - 错误发生的上下文描述（如函数名/操作名）
 */
/* exported reportError */
function reportError(error, context) {
  const errStr = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const prefix = context ? `[${context}] ` : '';
  console.error(`${prefix}${errStr}`, error);
}
