import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../src/config/index.js';
import { resolveVisionModel } from '../src/services/vision-model.js';

describe('识图模型能力与备用路由', () => {
  it('默认不声明图片能力，缺少备用时拒绝路由', () => {
    const config = ConfigSchema.parse({});
    expect(config.llm.model_capabilities).toEqual({});
    expect(resolveVisionModel(config)).toBeNull();
  });

  it('旧识图配置兼容为备用，未声明的当前模型不会抢占', () => {
    const config = ConfigSchema.parse({ vision: { provider: 'openai', model: 'gpt-4o' } });
    expect(resolveVisionModel(config)).toEqual({
      provider: 'openai',
      model: 'gpt-4o',
      source: 'fallback',
    });
  });

  it('能力绑定供应商与模型，当前模型支持图片时优先且保留备用', () => {
    const config = ConfigSchema.parse({
      llm: {
        provider: 'qwen',
        model: 'qwen-vl',
        model_capabilities: { 'qwen:qwen-vl': { supports_images: true } },
      },
      vision: { provider: 'openai', model: 'gpt-4o' },
    });
    expect(resolveVisionModel(config)).toEqual({
      provider: 'qwen',
      model: 'qwen-vl',
      source: 'current',
    });
    config.llm.model = 'qwen-text';
    expect(resolveVisionModel(config)?.source).toBe('fallback');
    config.llm.model = 'qwen-vl';
    config.llm.provider = 'custom';
    expect(resolveVisionModel(config)?.source).toBe('fallback');
  });

  it('关闭图片能力后重新使用备用，空备用模型不产生路由', () => {
    const config = ConfigSchema.parse({
      llm: { model_capabilities: { 'deepseek:deepseek-chat': { supports_images: false } } },
      vision: { provider: 'openai', model: '   ' },
    });
    expect(resolveVisionModel(config)).toBeNull();
  });
});
