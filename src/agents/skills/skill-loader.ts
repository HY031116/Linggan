/**
 * Skill Loader — 惰性扫描 data/skills/ 目录
 *
 * 设计决策（见 docs/SKILLS.md §1.3 惰性加载）：
 * - 不在启动时预扫描，不做文件系统监听
 * - skill:list 调用时增量扫描（对比文件 mtime 与 DB file_mtime）
 * - containsScripts 主动检测：scripts/ 目录或可执行扩展名文件
 */
import fs from 'fs';
import path from 'path';
import {
  SkillFrontmatterSchema,
  type Skill,
  type SkillMeta,
  type SkillSource,
} from './skill-types.js';
import { getDataPath } from '../../config/index.js';
import { query, queryOne, run } from '../../main/db.js';
import { logger } from '../../utils/logger.js';

const EXECUTABLE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.py',
  '.sh',
  '.bat',
  '.cmd',
  '.ps1',
  '.exe',
]);

/**
 * 校验 skillId 的安全性（防止路径遍历）
 *
 * 禁止包含 ..、绝对路径、路径分隔符。仅允许字母、数字、下划线、连字符、中文字符。
 * 非法 id 抛 Error，由调用方捕获处理。
 */
export const validateSkillId = (skillId: string): void => {
  if (!skillId || typeof skillId !== 'string') {
    throw new Error('skill id 不能为空');
  }
  if (skillId.includes('..') || path.isAbsolute(skillId)) {
    throw new Error('skill id 非法：包含路径遍历');
  }
  if (/[\\/]/.test(skillId)) {
    throw new Error('skill id 非法：包含路径分隔符');
  }
  if (!/^[\w\u4e00-\u9fa5-]+$/.test(skillId)) {
    throw new Error('skill id 非法：包含不安全字符');
  }
};

/** 获取 skills 根目录路径 */
export const getSkillsDir = (): string => {
  return path.join(getDataPath(), 'skills');
};

/** 将名称转为 URL 安全的 skill id */
export const slugify = (name: string): string => {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || `skill-${Date.now()}`
  );
};

/** 检测 skill 目录是否含可执行脚本 */
const detectContainsScripts = (skillDir: string): boolean => {
  const scriptsDir = path.join(skillDir, 'scripts');
  if (fs.existsSync(scriptsDir) && fs.statSync(scriptsDir).isDirectory()) {
    return true;
  }
  // 检测目录下是否有可执行扩展名文件
  try {
    const entries = fs.readdirSync(skillDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (EXECUTABLE_EXTENSIONS.has(ext)) return true;
      }
    }
  } catch {
    // 目录读取失败，保守标记为含脚本
    return true;
  }
  return false;
};

/** 判断 skill 来源：frontmatter 含 author 字段且非空 = 第三方，否则 = 用户自建 */
const detectSource = (frontmatter: { author?: string }): SkillSource => {
  return frontmatter.author && frontmatter.author.trim() ? 'third-party' : 'user-created';
};

/** 解析 SKILL.md 文件（frontmatter + 正文） */
const parseSkillFile = (
  filePath: string,
): { frontmatter: Record<string, unknown>; content: string } | null => {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const fmMatch = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    if (!fmMatch) {
      logger.warn({ filePath }, 'SKILL.md 缺少 frontmatter');
      return null;
    }
    const fmText = fmMatch[1];
    const content = fmMatch[2];
    const frontmatter: Record<string, unknown> = {};
    for (const line of fmText.split('\n')) {
      const match = line.match(/^(\w+):\s*(.*)$/);
      if (match) {
        const key = match[1];
        let val: unknown = match[2].trim();
        // 处理 tags: [a, b, c] 格式
        if (typeof val === 'string' && val.startsWith('[') && val.endsWith(']')) {
          val = val
            .slice(1, -1)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        }
        frontmatter[key] = val;
      }
    }
    return { frontmatter, content };
  } catch (error) {
    logger.warn({ filePath, error }, '解析 SKILL.md 失败');
    return null;
  }
};

/** 扫描单个 skill 目录并返回解析结果 */
const scanSkillDir = (skillId: string, skillDir: string): Skill | null => {
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  if (!fs.existsSync(skillMdPath)) {
    return null;
  }

  const parsed = parseSkillFile(skillMdPath);
  if (!parsed) return null;

  const fmResult = SkillFrontmatterSchema.safeParse(parsed.frontmatter);
  if (!fmResult.success) {
    logger.warn({ skillId, issues: fmResult.error.issues }, 'SKILL.md frontmatter 校验失败');
    return null;
  }

  const stat = fs.statSync(skillMdPath);
  const containsScripts = detectContainsScripts(skillDir);
  const source = detectSource(fmResult.data);

  return {
    id: skillId,
    name: fmResult.data.name,
    description: fmResult.data.description,
    version: fmResult.data.version,
    author: fmResult.data.author,
    tags: fmResult.data.tags,
    role: fmResult.data.role,
    icon: fmResult.data.icon,
    llmProvider: fmResult.data.llm_provider,
    llmModel: fmResult.data.llm_model,
    containsScripts,
    source,
    content: parsed.content,
    fileMtime: Math.floor(stat.mtimeMs),
    updatedAt: Date.now(),
    defaultAttached: false, // 由 DB 管理，稍后合并
  };
};

/**
 * 增量扫描 data/skills/ 目录
 *
 * 对比文件 mtime 与 DB file_mtime，仅解析新增/修改的 SKILL.md。
 * 已删除的目录从 DB 清理。
 *
 * @returns 扫描到的全部 skill 元数据列表
 */
export const scanSkills = (): SkillMeta[] => {
  const skillsDir = getSkillsDir();
  if (!fs.existsSync(skillsDir)) {
    fs.mkdirSync(skillsDir, { recursive: true });
    return [];
  }

  // 读取磁盘上的 skill 目录
  const diskSkillIds = new Set<string>();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch (error) {
    logger.error({ error, skillsDir }, '读取 skills 目录失败');
    return [];
  }

  for (const entry of entries) {
    if (entry.isDirectory()) {
      diskSkillIds.add(entry.name);
    }
  }

  // 读取 DB 中已有的 skill 记录（id → file_mtime 映射）
  const dbRows = query<{ id: string; file_mtime: number; default_attached: number }>(
    'SELECT id, file_mtime, default_attached FROM skills',
  );
  const dbMap = new Map(dbRows.map((r) => [r.id, r]));

  // 增量解析：只处理新增或 mtime 变化的 skill
  for (const skillId of diskSkillIds) {
    const skillDir = path.join(skillsDir, skillId);
    const dbRow = dbMap.get(skillId);

    // 快速检测 mtime：若 DB 记录的 file_mtime 与磁盘一致，跳过解析
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillMdPath)) continue;

    const diskMtime = Math.floor(fs.statSync(skillMdPath).mtimeMs);
    if (dbRow && dbRow.file_mtime === diskMtime) {
      continue; // 无变化，跳过
    }

    // 解析 skill 文件
    const skill = scanSkillDir(skillId, skillDir);
    if (!skill) continue;

    // UPSERT 到 DB
    run(
      `INSERT INTO skills (id, name, description, contains_scripts, default_attached, file_mtime, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         contains_scripts = excluded.contains_scripts,
         file_mtime = excluded.file_mtime,
         updated_at = excluded.updated_at`,
      [
        skill.id,
        skill.name,
        skill.description,
        skill.containsScripts ? 1 : 0,
        dbRow?.default_attached ?? 0,
        skill.fileMtime,
        skill.updatedAt,
      ],
    );
    logger.debug({ skillId, skillName: skill.name }, 'skill 已扫描并更新');
  }

  // 清理 DB 中已从磁盘删除的 skill
  for (const dbId of dbMap.keys()) {
    if (!diskSkillIds.has(dbId)) {
      run('DELETE FROM skills WHERE id = ?', [dbId]);
      logger.info({ skillId: dbId }, '已清理磁盘上不存在的 skill 记录');
    }
  }

  // 返回 DB 中全部 skill（保持 default_attached 等用户偏好）
  return query<SkillMeta>(
    `SELECT id, name, description, contains_scripts as containsScripts,
            default_attached as defaultAttached, file_mtime as fileMtime, updated_at as updatedAt
     FROM skills ORDER BY updated_at DESC`,
  ).map((r) => ({
    ...r,
    containsScripts: !!r.containsScripts,
    defaultAttached: !!r.defaultAttached,
  }));
};

/** 获取单个 skill 的完整内容（含正文） */
export const loadSkillContent = (skillId: string): Skill | null => {
  validateSkillId(skillId);
  const skillMdPath = path.join(getSkillsDir(), skillId, 'SKILL.md');
  if (!fs.existsSync(skillMdPath)) return null;

  const parsed = parseSkillFile(skillMdPath);
  if (!parsed) return null;

  const fmResult = SkillFrontmatterSchema.safeParse(parsed.frontmatter);
  if (!fmResult.success) return null;

  const stat = fs.statSync(skillMdPath);
  const skillDir = path.join(getSkillsDir(), skillId);

  // 从 DB 读取用户偏好
  const dbRow = queryOne<{ default_attached: number }>(
    'SELECT default_attached FROM skills WHERE id = ?',
    [skillId],
  );

  return {
    id: skillId,
    name: fmResult.data.name,
    description: fmResult.data.description,
    version: fmResult.data.version,
    author: fmResult.data.author,
    tags: fmResult.data.tags,
    role: fmResult.data.role,
    icon: fmResult.data.icon,
    llmProvider: fmResult.data.llm_provider,
    llmModel: fmResult.data.llm_model,
    containsScripts: detectContainsScripts(skillDir),
    source: detectSource(fmResult.data),
    content: parsed.content,
    fileMtime: Math.floor(stat.mtimeMs),
    updatedAt: Date.now(),
    defaultAttached: !!dbRow?.default_attached,
  };
};

/** 创建 SKILL.md 文件（role/icon 为多智能体扩展：role: agent = 可派发专家；llm_provider/llm_model 为专家级模型绑定） */
export const writeSkillFile = (
  skillId: string,
  name: string,
  description: string,
  content: string,
  version?: string,
  author?: string,
  tags?: string[],
  role?: string,
  icon?: string,
  llmProvider?: string,
  llmModel?: string,
): void => {
  validateSkillId(skillId);
  const skillDir = path.join(getSkillsDir(), skillId);
  if (!fs.existsSync(skillDir)) {
    fs.mkdirSync(skillDir, { recursive: true });
  }

  const fmLines = ['---', `name: ${name}`, `description: ${description}`];
  if (version) fmLines.push(`version: ${version}`);
  if (author) fmLines.push(`author: ${author}`);
  if (tags && tags.length > 0) fmLines.push(`tags: [${tags.join(', ')}]`);
  if (role) fmLines.push(`role: ${role}`);
  if (icon) fmLines.push(`icon: ${icon}`);
  if (llmProvider) fmLines.push(`llm_provider: ${llmProvider}`);
  if (llmModel) fmLines.push(`llm_model: ${llmModel}`);
  fmLines.push('---');
  fmLines.push('');

  const fullContent = fmLines.join('\n') + content;
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), fullContent, 'utf-8');

  // 更新 DB
  const stat = fs.statSync(path.join(skillDir, 'SKILL.md'));
  const containsScripts = detectContainsScripts(skillDir);
  run(
    `INSERT INTO skills (id, name, description, contains_scripts, default_attached, file_mtime, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       description = excluded.description,
       contains_scripts = excluded.contains_scripts,
       file_mtime = excluded.file_mtime,
       updated_at = excluded.updated_at`,
    [skillId, name, description, containsScripts ? 1 : 0, Math.floor(stat.mtimeMs), Date.now()],
  );
};

/**
 * 递归删除目录
 *
 * Windows 上 fs.rmSync(recursive) 可能"成功"返回但目录实际未删除
 * （RemoveDirectoryW 延迟或反病毒占用）。改用手动递归：
 * 先删所有文件，再删目录本身，确保可靠。
 */
const removeDirRecursive = (dir: string): void => {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      removeDirRecursive(fullPath);
    } else {
      fs.unlinkSync(fullPath);
    }
  }
  fs.rmdirSync(dir);
};

/** 删除 skill 目录 + DB 记录 */
export const deleteSkillDir = (skillId: string): void => {
  validateSkillId(skillId);
  const skillDir = path.join(getSkillsDir(), skillId);
  if (fs.existsSync(skillDir)) {
    removeDirRecursive(skillDir);
    // 验证删除成功；若仍存在（极端占用情况），记录但不阻塞 DB 清理
    if (fs.existsSync(skillDir)) {
      logger.warn({ skillDir }, 'skill 目录删除后仍存在，可能被占用');
    }
  }
  run('DELETE FROM skills WHERE id = ?', [skillId]);
};
