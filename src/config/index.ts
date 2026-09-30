import { z } from 'zod';
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';

const ConfigSchema = z
  .object({
    llm: z
      .object({
        provider: z
          .enum([
            'deepseek',
            'zhipu',
            'moonshot',
            'qwen',
            'doubao',
            'siliconflow',
            'openai',
            'gemini',
            'xai',
            'openrouter',
            'ollama',
            'custom',
          ])
          .default('deepseek'),
        api_key: z.string().default(''),
        base_url: z.string().default('https://api.deepseek.com'),
        model: z.string().default('deepseek-chat'),
        temperature: z.number().default(0.7),
        max_tokens: z.number().int().positive().default(32000),
        // 上下文窗口大小（token），用于历史消息预算截断。默认 256k，适配主流大窗口模型。
        context_window: z.number().int().positive().default(256000),
        // 预留给输出与动态注入（附件文档/当前文档/工具结果缓存）的比例，输入历史消息预算 = context_window * (1 - ratio)
        context_reserve_ratio: z.number().min(0.1).max(0.8).default(0.25),
        // Per-model capacity/preferences, restored when switching models.
        model_contexts: z
          .record(
            z.object({
              context_window: z.number().int().positive(),
              max_tokens: z.number().int().positive(),
            }),
          )
          .default({}),
        // 按供应商与模型记录用户声明的输入能力，键为 provider:model。
        model_capabilities: z
          .record(z.object({ supports_images: z.boolean().default(false) }))
          .default({}),
        // 每服务商独立凭据 vault：键为 provider id。顶层 api_key/base_url/model 始终镜像"当前生效服务商"的值，
        // llm.ts / testConnection / 环境变量覆盖链路只读顶层字段，不做 vault 解析。
        providers: z
          .record(
            z.object({
              api_key: z.string().default(''),
              base_url: z.string().default(''),
              model: z.string().default(''),
            }),
          )
          .default({}),
      })
      .default({}),
    app: z
      .object({
        theme: z.string().default('auto'),
        last_project_id: z.string().nullable().default(null),
        export_dir: z.string().nullable().default(null),
        window_size: z
          .object({
            width: z.number().default(1200),
            height: z.number().default(800),
          })
          .default({ width: 1200, height: 800 }),
      })
      .default({}),
    feishu: z
      .object({
        enabled: z.boolean().default(false),
        app_id: z.string().default(''),
        app_secret: z.string().default(''),
      })
      .default({}),
    tavily: z
      .object({
        api_key: z.string().default(''),
      })
      .default({}),
    // 备用识图模型：复用所选 Provider 的凭据。当前模型未声明图片能力时使用。
    // 当前与备用均不可用时 fail-closed，绝不静默回退到文本模型。
    vision: z
      .object({
        provider: z.string().max(50).default(''),
        model: z.string().max(200).default(''),
      })
      .default({}),
    // AI 生图：provider 预设见 src/services/image-gen.ts，model 留空用服务商默认
    imageGen: z
      .object({
        provider: z.enum(['zhipu', 'dashscope']).default('zhipu'),
        api_key: z.string().default(''),
        model: z.string().default(''),
      })
      .default({}),
    logging: z
      .object({
        level: z.string().default('info'),
        pretty: z.boolean().default(true),
      })
      .default({}),
  })
  .default({});

export type Config = z.infer<typeof ConfigSchema>;
export { ConfigSchema };

let configInstance: Config | null = null;
let dataPath: string = '';
let configFilePath: string = '';

export const setDataPath = (p: string): void => {
  dataPath = p;
  configFilePath = '';
  configInstance = null;
};

export const getDataPath = (): string => {
  if (!dataPath) {
    dataPath = process.env.LINGGAN_TEST_DATA_DIR?.trim() || path.join(process.cwd(), 'data');
  }
  return dataPath;
};

export const getConfigPath = (): string => {
  if (!configFilePath) {
    configFilePath = path.join(getDataPath(), 'config.yaml');
  }
  return configFilePath;
};

export const getStoragePaths = () => {
  const base = getDataPath();
  return {
    docs_dir: path.join(base, 'projects'),
    db_path: path.join(base, 'linggan.db'),
    index_dir: path.join(base, 'indexes'),
    logs_dir: path.join(base, 'logs'),
    models_dir: path.join(base, 'models'),
  };
};

const ensureDataDirs = () => {
  const paths = getStoragePaths();
  const dirs = [
    getDataPath(),
    paths.docs_dir,
    path.dirname(paths.db_path),
    paths.index_dir,
    paths.logs_dir,
    paths.models_dir,
  ];
  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    } catch {
      // ignore
    }
  }
};

export const loadConfig = (): Config => {
  ensureDataDirs();

  const configPath = getConfigPath();
  let rawConfig: Record<string, unknown> = {};

  if (fs.existsSync(configPath)) {
    try {
      const content = fs.readFileSync(configPath, 'utf-8');
      rawConfig = (yaml.load(content) as Record<string, unknown>) || {};
    } catch {
      // use defaults
    }
  }

  const envApiKey = process.env.LLM_API_KEY;
  if (envApiKey) {
    rawConfig.llm = { ...((rawConfig.llm as object) || {}), api_key: envApiKey };
  }
  const envBaseUrl = process.env.LLM_BASE_URL;
  if (envBaseUrl) {
    rawConfig.llm = { ...((rawConfig.llm as object) || {}), base_url: envBaseUrl };
  }
  const envModel = process.env.LLM_MODEL;
  if (envModel) {
    rawConfig.llm = { ...((rawConfig.llm as object) || {}), model: envModel };
  }

  const envTavilyKey = process.env.TAVILY_API_KEY;
  if (envTavilyKey) {
    rawConfig.tavily = { ...((rawConfig.tavily as object) || {}), api_key: envTavilyKey };
  }

  try {
    configInstance = ConfigSchema.parse(rawConfig);
  } catch {
    configInstance = ConfigSchema.parse({});
  }

  return configInstance;
};

export const saveConfig = (updates: Partial<Config>): Config => {
  const current = getConfig();
  const merged = {
    ...current,
    ...updates,
    llm: { ...current.llm, ...(updates.llm || {}) },
    app: { ...current.app, ...(updates.app || {}) },
    feishu: { ...current.feishu, ...(updates.feishu || {}) },
    tavily: { ...current.tavily, ...(updates.tavily || {}) },
    imageGen: { ...current.imageGen, ...(updates.imageGen || {}) },
    vision: { ...current.vision, ...(updates.vision || {}) },
    logging: { ...current.logging, ...(updates.logging || {}) },
  };

  const configPath = getConfigPath();
  try {
    const validated = ConfigSchema.parse(merged);
    fs.writeFileSync(configPath, yaml.dump(validated), 'utf-8');
    configInstance = validated;
    return validated;
  } catch {
    return current;
  }
};

export const getConfig = (): Config => {
  if (!configInstance) {
    configInstance = loadConfig();
  }
  return configInstance;
};

export default getConfig;
