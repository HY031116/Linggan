/**
 * 将 unknown 类型的错误转换为安全的字符串消息。
 *
 * 替代不安全的 `(error as Error).message` 写法——后者在 error 为 string/null/undefined
 * 时会返回 undefined 或抛异常。统一使用 instanceof 检查确保类型安全。
 */
export const toErrorMessage = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  if (error === null || error === undefined) {
    return '未知错误';
  }
  return String(error);
};

export default toErrorMessage;
