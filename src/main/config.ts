import { z } from 'zod';
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import { logger } from '../utils/logger.js';

const ConfigSchema = z.object({
  llm: z.object({
    provider: z.string().default('deepseek'),
    api_key: z.string().default(''),
    base_url: z.string().default('https://api.deepseek.com'),
    model: z.string().default('deepseek-chat'),
    temperature: z.number().default(0.7),
    max_tokens: z.number().default(2000),
  }).default({}),
  app: z.object({
    theme: z.string().default('auto'),
    last_project_id: z.string().nullable().default(null),
    window_size: z.object({
      width: z.number().default(1200),
      height: z.number().default(800),
    }).default({ width: 1200, height: 800 }),
  }).default({}),
  feishu: z.object({
    enabled: z.boolean().default(false),
    app_id: z.string().default(''),
    app_secret: z.string().default(''),
  }).default({}),
}).default({});

export type Config = z.infer<typeof ConfigSchema>;

let configInstance: Config | null = null;
let dataPath: string = '';
let configFilePath: string = '';

export const setDataPath = (p: string): void => {
  dataPath = p;
  configFilePath = '';
};

export const getDataPath = (): string => {
  if (!dataPath) {
    dataPath = path.join(process.cwd(), 'data');
  }
  return dataPath;
};

export const getConfigPath = (): string => {
  if (!configFilePath) {
    configFilePath = path.join(getDataPath(), 'config.yaml');
  }
  return configFilePath;
};

const buildStoragePaths = () => {
  const base = getDataPath();
  return {
    docs_dir: path.join(base, 'projects'),
    db_path: path.join(base, 'linggan.db'),
    index_dir: path.join(base, 'indexes'),
    logs_dir: path.join(base, 'logs'),
    models_dir: path.join(base, 'models'),
  };
};

export const getStoragePaths = () => {
  return buildStoragePaths();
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
    } catch (error) {
      logger.warn({ error, dir }, `创建目录失败: ${dir}`);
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
      rawConfig = yaml.load(content) as Record<string, unknown> || {};
    } catch (error) {
      logger.error({ error }, '加载配置文件失败，使用默认配置');
    }
  }

  try {
    configInstance = ConfigSchema.parse(rawConfig);
  } catch (error) {
    logger.error({ error }, '配置验证失败，使用默认配置');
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
  };

  const configPath = getConfigPath();
  try {
    const validated = ConfigSchema.parse(merged);
    fs.writeFileSync(configPath, yaml.dump(validated), 'utf-8');
    configInstance = validated;
    return validated;
  } catch (error) {
    logger.error({ error }, '保存配置失败');
    return current;
  }
};

export const getConfig = (): Config => {
  if (!configInstance) {
    configInstance = loadConfig();
  }
  return configInstance;
};

export const resetConfig = () => {
  configInstance = null;
};

export default getConfig;
