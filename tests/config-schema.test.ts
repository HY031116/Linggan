/**
 * ConfigSchema — llm.providers 每服务商凭据 vault
 *
 * 核心回归保护：
 * - providers record 正常解析（键为 provider id，值 {api_key, base_url, model}）
 * - 缺省时 providers 为空对象（旧配置向后兼容）
 * - 条目字段缺省补空字符串
 * - 未知 provider 键照常存储（未来新增服务商无需改 schema）
 * - 形状非法时抛错（loadConfig 捕获后回退默认值，不会写坏配置）
 */
import { describe, it, expect } from 'vitest';
import { ConfigSchema } from '../src/config/index.js';

describe('ConfigSchema llm.providers 每服务商凭据 vault', () => {
  it('providers 记录正常解析', () => {
    const parsed = ConfigSchema.parse({
      llm: {
        providers: {
          zhipu: {
            api_key: 'k1',
            base_url: 'https://open.bigmodel.cn/api/paas/v4',
            model: 'glm-4.6',
          },
          deepseek: { api_key: 'k2', base_url: 'https://api.deepseek.com', model: 'deepseek-chat' },
        },
      },
    });
    expect(parsed.llm.providers.zhipu.api_key).toBe('k1');
    expect(parsed.llm.providers.deepseek.model).toBe('deepseek-chat');
  });

  it('缺省时 providers 为空对象（旧配置向后兼容）', () => {
    const parsed = ConfigSchema.parse({});
    expect(parsed.llm.providers).toEqual({});
  });

  it('条目字段缺省补空字符串', () => {
    const parsed = ConfigSchema.parse({
      llm: { providers: { deepseek: { api_key: 'k' } } },
    });
    expect(parsed.llm.providers.deepseek).toEqual({ api_key: 'k', base_url: '', model: '' });
  });

  it('未知 provider 键照常存储（schema 不锁枚举，将来新增服务商无需迁移）', () => {
    const parsed = ConfigSchema.parse({
      llm: { providers: { some_new_provider: { api_key: 'k' } } },
    });
    expect(parsed.llm.providers.some_new_provider.api_key).toBe('k');
  });

  it('旧格式（无 providers）顶层 api_key 保留', () => {
    const parsed = ConfigSchema.parse({
      llm: { provider: 'deepseek', api_key: 'legacy-key', base_url: 'https://api.deepseek.com' },
    });
    expect(parsed.llm.api_key).toBe('legacy-key');
    expect(parsed.llm.providers).toEqual({});
  });

  it('providers 形状非法时解析抛错（loadConfig 捕获后回退默认值）', () => {
    expect(() => ConfigSchema.parse({ llm: { providers: 'oops' } })).toThrow();
    expect(() => ConfigSchema.parse({ llm: { providers: { zhipu: { api_key: 123 } } } })).toThrow();
  });
});
