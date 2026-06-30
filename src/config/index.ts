import { z } from 'zod';
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import dotenv from 'dotenv';

// 配置 Schema 定义
const ConfigSchema = z.object({
  server: z.object({
    port: z.number().default(3000),
    host: z.string().default('0.0.0.0'),
  }),
  feishu: z.object({
    app_id: z.string(),
    app_secret: z.string(),
    webhook_verify_token: z.string().optional(),
    webhook_encrypt_key: z.string().optional(),
  }),
  llm: z.object({
    provider: z.string().default('deepseek'),
    api_key: z.string(),
    base_url: z.string().default('https://api.deepseek.com'),
    model: z.string().default('deepseek-chat'),
    temperature: z.number().default(0.7),
    max_tokens: z.number().default(2000),
  }),
  admin: z.object({
    username: z.string().default('admin'),
    password: z.string().default('change_me_in_production'),
  }),
  data: z.object({
    dir: z.string().default('./data'),
    backup_dir: z.string().default('./backups'),
  }),
  logging: z.object({
    level: z.string().default('info'),
    pretty: z.boolean().default(true),
  }),
  storage: z.object({
    docs_dir: z.string(),
    db_path: z.string(),
    index_dir: z.string(),
  }),
});

export type Config = z.infer<typeof ConfigSchema>;

// 全局配置实例
let configInstance: Config | null = null;

// 加载 env 文件
const loadEnv = () => {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
  }
};

// 加载 YAML 配置
const loadYamlConfig = (): Record<string, unknown> => {
  const configPath = path.resolve(process.cwd(), 'config.yaml');
  if (fs.existsSync(configPath)) {
    const content = fs.readFileSync(configPath, 'utf-8');
    return yaml.load(content) as Record<string, unknown>;
  }
  return {};
};

// 环境变量覆盖
const applyEnvOverrides = (config: Record<string, unknown>): Record<string, unknown> => {
  // 服务器配置
  if (process.env.PORT) {
    config.server = { ...(config.server as object || {}), port: parseInt(process.env.PORT, 10) };
  }
  if (process.env.HOST) {
    config.server = { ...(config.server as object || {}), host: process.env.HOST };
  }

  // 飞书配置
  if (process.env.FEISHU_APP_ID) {
    config.feishu = { ...(config.feishu as object || {}), app_id: process.env.FEISHU_APP_ID };
  }
  if (process.env.FEISHU_APP_SECRET) {
    config.feishu = { ...(config.feishu as object || {}), app_secret: process.env.FEISHU_APP_SECRET };
  }

  // LLM 配置
  if (process.env.LLM_PROVIDER) {
    config.llm = { ...(config.llm as object || {}), provider: process.env.LLM_PROVIDER };
  }
  if (process.env.LLM_API_KEY) {
    config.llm = { ...(config.llm as object || {}), api_key: process.env.LLM_API_KEY };
  }
  if (process.env.LLM_BASE_URL) {
    config.llm = { ...(config.llm as object || {}), base_url: process.env.LLM_BASE_URL };
  }
  if (process.env.LLM_MODEL) {
    config.llm = { ...(config.llm as object || {}), model: process.env.LLM_MODEL };
  }

  // 管理后台配置
  if (process.env.ADMIN_USERNAME) {
    config.admin = { ...(config.admin as object || {}), username: process.env.ADMIN_USERNAME };
  }
  if (process.env.ADMIN_PASSWORD) {
    config.admin = { ...(config.admin as object || {}), password: process.env.ADMIN_PASSWORD };
  }

  // 数据目录
  if (process.env.DATA_DIR) {
    config.data = { ...(config.data as object || {}), dir: process.env.DATA_DIR };
  }
  if (process.env.BACKUP_DIR) {
    config.data = { ...(config.data as object || {}), backup_dir: process.env.BACKUP_DIR };
  }

  // 日志级别
  if (process.env.LOG_LEVEL) {
    config.logging = { ...(config.logging as object || {}), level: process.env.LOG_LEVEL };
  }

  return config;
};

// 解析并验证配置
const parseConfig = (rawConfig: Record<string, unknown>): Config => {
  try {
    return ConfigSchema.parse(rawConfig);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const issues = error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', ');
      throw new Error(`配置验证失败: ${issues}`);
    }
    throw error;
  }
};

// 初始化存储目录
const initStorageDirs = (config: Config) => {
  const dirs = [
    config.data.dir,
    config.data.backup_dir,
    config.storage.docs_dir,
    config.storage.index_dir,
  ];

  for (const dir of dirs) {
    const absolutePath = path.resolve(process.cwd(), dir);
    if (!fs.existsSync(absolutePath)) {
      fs.mkdirSync(absolutePath, { recursive: true });
    }
  }
};

// 加载配置
export const loadConfig = (): Config => {
  // 加载环境变量
  loadEnv();

  // 加载 YAML 配置
  const yamlConfig = loadYamlConfig();

  // 应用环境变量覆盖
  const mergedConfig = applyEnvOverrides(yamlConfig);

  // 补充 storage 默认值
  mergedConfig.storage = {
    docs_dir: path.resolve(process.cwd(), `${(mergedConfig.data as Record<string, string>).dir}/projects`),
    db_path: path.resolve(process.cwd(), `${(mergedConfig.data as Record<string, string>).dir}/gdd-agent.db`),
    index_dir: path.resolve(process.cwd(), `${(mergedConfig.data as Record<string, string>).dir}/indexes`),
  };

  // 解析并验证
  const config = parseConfig(mergedConfig);

  // 初始化存储目录
  initStorageDirs(config);

  return config;
};

// 获取配置（单例）
export const getConfig = (): Config => {
  if (!configInstance) {
    configInstance = loadConfig();
  }
  return configInstance;
};

// 重置配置（用于测试）
export const resetConfig = () => {
  configInstance = null;
};

export default getConfig;
