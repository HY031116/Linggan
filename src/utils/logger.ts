import pino from 'pino';
import { getConfig } from '../config/index.js';

// 获取日志配置
const getLogConfig = () => {
  try {
    const config = getConfig();
    return {
      level: config.logging?.level || 'info',
    };
  } catch {
    return {
      level: 'info',
    };
  }
};

// 创建日志实例
export const logger = pino({
  ...getLogConfig(),
  transport: {
    target: 'pino-pretty',
    options: {
      colorize: true,
      translateTime: 'SYS:standard',
      ignore: 'pid,hostname',
    },
  },
});

// 创建带上下文的子日志
export const createLogger = (context: Record<string, unknown>) => {
  return logger.child(context);
};

export default logger;
