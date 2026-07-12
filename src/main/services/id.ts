import crypto from 'crypto';

/**
 * 生成带前缀的 UUID 主键
 * 格式：{prefix}_{uuidWithoutDashes.slice(0,16)}（AGENTS.md 规范）
 */
export const generateId = (prefix: string): string => {
  return prefix + '_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
};

export default generateId;
