/**
 * Skill Loader 单元测试
 *
 * 核心安全路径回归保护：
 * - validateSkillId 路径遍历防护（4 类非法 id）
 * - SkillFrontmatterSchema 校验（必填字段缺失、tags 数组）
 * - scanSkills 增量扫描（mtime 不变跳过、新增 UPSERT、磁盘删除清 DB）
 * - writeSkillFile / loadSkillContent 往返一致性
 * - deleteSkillDir 手动递归删除（Windows fs.rmSync 不可靠的兜底）
 *
 * 测试隔离策略：
 * - 用 vi.hoisted 共享 tempDir 与 skillRows 内存表
 * - mock db.js 的 query/queryOne/run 操作内存 Map
 * - mock getDataPath 返回每个测试独立的临时目录
 * - 真实 fs 操作（更接近生产行为）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

// ============================================================================
// 共享 mock 状态（vi.hoisted 保证 vi.mock 工厂能引用）
// ============================================================================
const mocks = vi.hoisted(() => ({
  // 临时数据目录，每个 beforeEach 重新赋值
  tempDir: '' as string,
  // 内存 skills 表（id → row）
  skillRows: new Map<
    string,
    {
      id: string;
      name: string;
      description: string;
      contains_scripts: number;
      default_attached: number;
      file_mtime: number;
      updated_at: number;
    }
  >(),
}));

// Mock logger（避免 pino 副作用）
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Mock getDataPath — 返回共享临时目录
vi.mock('../src/config/index.js', () => ({
  getDataPath: () => mocks.tempDir,
}));

// Mock db.js — 内存表模拟 skills 表的 CRUD
//
// SQL 匹配策略（P0 修复）：
// 不依赖字段顺序的 startsWith，改用正则匹配表名 + 关键特征词。
// 这样即使生产代码调整 SELECT 字段顺序或添加新字段，mock 仍能正确分发。
//   - query（全表查询，无 WHERE）：
//     * scanSkills 开头：file_mtime/default_attached 字段 + 无 ORDER BY
//     * scanSkills 末尾：含 `as` 别名 + ORDER BY（返回完整 meta）
//   - queryOne（带 WHERE id = ? 的单行查询）：
//     * 仅 SELECT id：createSkill 冲突检查
//     * 仅 SELECT default_attached：loadSkillContent
//     * 含 updated_at 等全字段：setDefaultAttached/createSkill/updateSkill 返回 meta
vi.mock('../src/main/db.js', () => ({
  query: vi.fn((sql: string, _params?: unknown[]) => {
    // scanSkills 末尾：返回全部 skill meta（含 `as` 别名 + ORDER BY，特征稳定）
    if (/FROM\s+skills\s+ORDER\s+BY/i.test(sql)) {
      return Array.from(mocks.skillRows.values()).map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description,
        containsScripts: r.contains_scripts,
        defaultAttached: r.default_attached,
        fileMtime: r.file_mtime,
        updatedAt: r.updated_at,
      }));
    }
    // scanSkills 开头：读 file_mtime/default_attached（全表扫描，无 WHERE/ORDER BY）
    if (/FROM\s+skills\s*$/i.test(sql.trim()) || /FROM\s+skills\s*;/i.test(sql)) {
      return Array.from(mocks.skillRows.values()).map((r) => ({
        id: r.id,
        file_mtime: r.file_mtime,
        default_attached: r.default_attached,
      }));
    }
    return [];
  }),
  queryOne: vi.fn((sql: string, params?: unknown[]) => {
    // createSkill: 检查 ID 是否已存在（仅 SELECT id）
    if (/SELECT\s+id\s+FROM\s+skills\s+WHERE\s+id\s*=/i.test(sql)) {
      const id = params?.[0] as string;
      return mocks.skillRows.has(id) ? { id } : undefined;
    }
    // loadSkillContent: 仅查 default_attached
    if (/SELECT\s+default_attached\s+FROM\s+skills\s+WHERE\s+id\s*=/i.test(sql)) {
      const id = params?.[0] as string;
      const row = mocks.skillRows.get(id);
      return row ? { default_attached: row.default_attached } : undefined;
    }
    // setDefaultAttached / createSkill / updateSkill: 返回完整 row（含 updated_at 字段）
    if (/FROM\s+skills\s+WHERE\s+id\s*=\s*\?/i.test(sql) && /updated_at/i.test(sql)) {
      const id = params?.[0] as string;
      return mocks.skillRows.get(id);
    }
    return undefined;
  }),
  run: vi.fn((sql: string, params?: unknown[]) => {
    if (/INSERT\s+INTO\s+skills/i.test(sql)) {
      const [id, name, description, contains_scripts, default_attached, file_mtime, updated_at] =
        params as [string, string, string, number, number, number, number];
      mocks.skillRows.set(id, {
        id,
        name,
        description,
        contains_scripts,
        default_attached,
        file_mtime,
        updated_at,
      });
    } else if (/UPDATE\s+skills\s+SET\s+default_attached/i.test(sql)) {
      const [attached, id] = params as [number, string];
      const row = mocks.skillRows.get(id);
      if (row) row.default_attached = attached;
    } else if (/DELETE\s+FROM\s+skills/i.test(sql)) {
      const id = params?.[0] as string;
      mocks.skillRows.delete(id);
    }
  }),
}));

// 被测模块（在 mock 之后导入）
import {
  validateSkillId,
  slugify,
  scanSkills,
  loadSkillContent,
  writeSkillFile,
  deleteSkillDir,
  getSkillsDir,
} from '../src/agents/skills/skill-loader.js';
import { SkillFrontmatterSchema } from '../src/agents/skills/skill-types.js';
import { query as mockedQuery, run as mockedRun } from '../src/main/db.js';

// ============================================================================
// Helpers
// ============================================================================

const writeSkillMd = (skillDir: string, content: string): void => {
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content, 'utf-8');
};

const touchSkillMd = (skillId: string, content: string, mtimeOffsetMs = 0): void => {
  const filePath = path.join(getSkillsDir(), skillId, 'SKILL.md');
  writeSkillMd(path.dirname(filePath), content);
  if (mtimeOffsetMs !== 0) {
    const atime = new Date();
    const mtime = new Date(Date.now() + mtimeOffsetMs);
    fs.utimesSync(filePath, atime, mtime);
  }
};

// ============================================================================
// Setup / Teardown
// ============================================================================

beforeEach(() => {
  mocks.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-skill-test-'));
  mocks.skillRows.clear();
  vi.mocked(mockedQuery).mockClear();
  vi.mocked(mockedRun).mockClear();
});

afterEach(() => {
  // 用手动递归删除（与生产代码同款），避免 Windows fs.rmSync 偶发不可靠
  const dir = mocks.tempDir;
  if (fs.existsSync(dir)) {
    const walk = (d: string) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else fs.unlinkSync(full);
      }
      fs.rmdirSync(d);
    };
    walk(dir);
  }
});

// ============================================================================
// validateSkillId — 路径遍历防护（4 类非法 id）
// ============================================================================

describe('validateSkillId', () => {
  it('合法 id 通过', () => {
    expect(() => validateSkillId('roguelike-pack')).not.toThrow();
    expect(() => validateSkillId('gdd_001')).not.toThrow();
    expect(() => validateSkillId('中文技能')).not.toThrow();
    expect(() => validateSkillId('skill-1')).not.toThrow();
  });

  it('空字符串抛错', () => {
    expect(() => validateSkillId('')).toThrow();
  });

  it('非字符串抛错', () => {
    expect(() => validateSkillId(null as unknown as string)).toThrow();
    expect(() => validateSkillId(undefined as unknown as string)).toThrow();
  });

  it('含 .. 抛错（路径遍历）', () => {
    expect(() => validateSkillId('../etc/passwd')).toThrow();
    expect(() => validateSkillId('a..b')).toThrow();
  });

  it('绝对路径抛错', () => {
    expect(() => validateSkillId('/etc/passwd')).toThrow();
    expect(() => validateSkillId('C:\\Windows\\system32')).toThrow();
  });

  it('含路径分隔符抛出（Windows 与 Unix）', () => {
    expect(() => validateSkillId('a/b')).toThrow();
    expect(() => validateSkillId('a\\b')).toThrow();
  });

  it('含空格等非法字符抛错', () => {
    expect(() => validateSkillId('skill with space')).toThrow();
    expect(() => validateSkillId('skill*name')).toThrow();
    expect(() => validateSkillId('skill@special')).toThrow();
  });
});

// ============================================================================
// slugify — 名称转 URL 安全 id
// ============================================================================

describe('slugify', () => {
  it('转小写', () => {
    expect(slugify('Roguelike Pack')).toBe('roguelike-pack');
  });

  it('替换非安全字符为连字符', () => {
    expect(slugify('GDD: Roguelike')).toBe('gdd-roguelike');
  });

  it('折叠多个连续连字符', () => {
    expect(slugify('a---b')).toBe('a-b');
  });

  it('去除首尾连字符', () => {
    expect(slugify('--hello--')).toBe('hello');
  });

  it('保留中文字符', () => {
    expect(slugify(' Roguelike 品类包 ')).toBe('roguelike-品类包');
  });

  it('空名称返回 skill-{timestamp} 兜底', () => {
    expect(slugify('')).toMatch(/^skill-\d+$/);
    expect(slugify('   ')).toMatch(/^skill-\d+$/);
  });
});

// ============================================================================
// SkillFrontmatterSchema — Zod 校验
// ============================================================================

describe('SkillFrontmatterSchema', () => {
  it('合法完整 frontmatter 通过', () => {
    const r = SkillFrontmatterSchema.safeParse({
      name: 'Roguelike Pack',
      description: '生成 Roguelike GDD',
      version: '1.0.0',
      author: 'HY',
      tags: ['gdd', 'genre'],
    });
    expect(r.success).toBe(true);
  });

  it('最小必填字段通过', () => {
    const r = SkillFrontmatterSchema.safeParse({
      name: 'Test',
      description: 'Test skill',
    });
    expect(r.success).toBe(true);
  });

  it('缺 name 失败', () => {
    const r = SkillFrontmatterSchema.safeParse({ description: 'no name' });
    expect(r.success).toBe(false);
  });

  it('name 为空字符串失败', () => {
    const r = SkillFrontmatterSchema.safeParse({ name: '', description: 'x' });
    expect(r.success).toBe(false);
  });

  it('缺 description 失败', () => {
    const r = SkillFrontmatterSchema.safeParse({ name: 'x' });
    expect(r.success).toBe(false);
  });

  it('tags 为非数组失败', () => {
    const r = SkillFrontmatterSchema.safeParse({
      name: 'x',
      description: 'y',
      tags: 'not-array',
    });
    expect(r.success).toBe(false);
  });

  it('version / author / tags 可选', () => {
    const r = SkillFrontmatterSchema.safeParse({
      name: 'x',
      description: 'y',
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.version).toBeUndefined();
      expect(r.data.author).toBeUndefined();
      expect(r.data.tags).toBeUndefined();
    }
  });

  it('llm_provider / llm_model 可选（专家级模型绑定）', () => {
    const r = SkillFrontmatterSchema.safeParse({ name: 'x', description: 'y' });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.llm_provider).toBeUndefined();
      expect(r.data.llm_model).toBeUndefined();
    }
  });

  it('llm_provider / llm_model 带值解析', () => {
    const r = SkillFrontmatterSchema.safeParse({
      name: 'x',
      description: 'y',
      llm_provider: 'openrouter',
      llm_model: 'openai/gpt-4o-mini',
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.llm_provider).toBe('openrouter');
      expect(r.data.llm_model).toBe('openai/gpt-4o-mini');
    }
  });
});

// ============================================================================
// scanSkills — 惰性增量扫描
// ============================================================================

describe('scanSkills', () => {
  it('skills 目录不存在时自动创建并返回空数组', () => {
    // tempDir 已存在但不含 skills 子目录
    const result = scanSkills();
    expect(result).toEqual([]);
    expect(fs.existsSync(getSkillsDir())).toBe(true);
  });

  it('新增 SKILL.md → 解析并 UPSERT 到 DB', () => {
    touchSkillMd(
      'roguelike-pack',
      '---\nname: Roguelike Pack\ndescription: 生成 Roguelike GDD\n---\n\n正文指令内容',
    );

    const result = scanSkills();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('roguelike-pack');
    expect(result[0].name).toBe('Roguelike Pack');
    expect(result[0].description).toBe('生成 Roguelike GDD');
    expect(result[0].containsScripts).toBe(false);
    expect(result[0].defaultAttached).toBe(false);

    // DB 已 UPSERT
    expect(mocks.skillRows.has('roguelike-pack')).toBe(true);
    expect(mocks.skillRows.get('roguelike-pack')!.name).toBe('Roguelike Pack');
  });

  it('mtime 不变 → 跳过 UPSERT（增量扫描核心）', () => {
    touchSkillMd('stable-skill', '---\nname: Stable\ndescription: v1\n---\n\n内容');

    // 第一次扫描：UPSERT
    scanSkills();
    const firstRunCallCount = vi.mocked(mockedRun).mock.calls.length;

    // 第二次扫描：mtime 未变，跳过 UPSERT（注意：SELECT 查询仍会执行，只跳过写操作）
    scanSkills();

    const secondRunCallCount = vi.mocked(mockedRun).mock.calls.length;
    expect(secondRunCallCount).toBe(firstRunCallCount);
  });

  it('mtime 变化 → 重新解析并 UPSERT', () => {
    touchSkillMd('evolving-skill', '---\nname: v1\ndescription: 初始\n---\n\n初始内容');

    scanSkills();
    expect(mocks.skillRows.get('evolving-skill')!.name).toBe('v1');

    // 修改文件（mtime 改变）
    const filePath = path.join(getSkillsDir(), 'evolving-skill', 'SKILL.md');
    // Windows mtime 分辨率：FAT32 约 2 秒，NTFS 约 100ns。
    // 用 +5000ms 足够规避所有文件系统分辨率问题；切勿改小为 <2000ms 否则会 flaky。
    const future = new Date(Date.now() + 5000);
    fs.writeFileSync(filePath, '---\nname: v2\ndescription: 更新\n---\n\n新内容');
    fs.utimesSync(filePath, future, future);

    scanSkills();
    expect(mocks.skillRows.get('evolving-skill')!.name).toBe('v2');
    expect(mocks.skillRows.get('evolving-skill')!.description).toBe('更新');
  });

  it('磁盘删除 → DB 清理', () => {
    touchSkillMd('to-delete', '---\nname: Del\ndescription: 即将删除\n---\n\n内容');
    scanSkills();
    expect(mocks.skillRows.has('to-delete')).toBe(true);

    // 磁盘删除：用手动递归（Windows fs.rmSync 不可靠，见 project memory）
    const skillDir = path.join(getSkillsDir(), 'to-delete');
    const walk = (d: string) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else fs.unlinkSync(full);
      }
      fs.rmdirSync(d);
    };
    walk(skillDir);

    scanSkills();
    expect(mocks.skillRows.has('to-delete')).toBe(false);
  });

  it('frontmatter 校验失败的文件被跳过，不写入 DB', () => {
    // 缺 description
    touchSkillMd('bad-skill', '---\nname: Bad\n---\n\n内容');

    const result = scanSkills();
    expect(result).toEqual([]);
    expect(mocks.skillRows.has('bad-skill')).toBe(false);
  });

  it('缺 SKILL.md 的目录被跳过', () => {
    fs.mkdirSync(path.join(getSkillsDir(), 'empty-dir'), { recursive: true });

    const result = scanSkills();
    expect(result).toEqual([]);
    expect(mocks.skillRows.has('empty-dir')).toBe(false);
  });

  it('含 scripts/ 子目录 → containsScripts=true', () => {
    touchSkillMd('with-scripts', '---\nname: Scripted\ndescription: 含脚本\n---\n\n内容');
    fs.mkdirSync(path.join(getSkillsDir(), 'with-scripts', 'scripts'), {
      recursive: true,
    });

    const result = scanSkills();
    expect(result[0].containsScripts).toBe(true);
    expect(mocks.skillRows.get('with-scripts')!.contains_scripts).toBe(1);
  });

  it('含可执行扩展名文件 → containsScripts=true', () => {
    touchSkillMd('with-py', '---\nname: Py\ndescription: 含 py\n---\n\n内容');
    fs.writeFileSync(path.join(getSkillsDir(), 'with-py', 'helper.py'), 'print(1)');

    const result = scanSkills();
    expect(result[0].containsScripts).toBe(true);
  });

  it('保留既有 default_attached 偏好（UPSERT 不重置）', () => {
    touchSkillMd('keep-pref', '---\nname: Keep\ndescription: 保留偏好\n---\n\n内容');
    scanSkills();

    // 用户设置 default_attached = 1
    mocks.skillRows.get('keep-pref')!.default_attached = 1;

    // 修改文件触发 UPSERT
    const filePath = path.join(getSkillsDir(), 'keep-pref', 'SKILL.md');
    const future = new Date(Date.now() + 5000);
    fs.writeFileSync(filePath, '---\nname: Keep2\ndescription: 更新\n---\n\n新');
    fs.utimesSync(filePath, future, future);

    scanSkills();
    // default_attached 应保持为 1（UPSERT 时使用 dbRow.default_attached）
    expect(mocks.skillRows.get('keep-pref')!.default_attached).toBe(1);
  });

  it('tags 数组 frontmatter 正确解析', () => {
    touchSkillMd(
      'tagged-skill',
      '---\nname: Tagged\ndescription: 带 tags\ntags: [gdd, genre, roguelike]\n---\n\n内容',
    );

    const result = scanSkills();
    expect(result).toHaveLength(1);
    // tags 字段不存入 DB（DB schema 无 tags 列），但解析阶段应通过 Zod 校验
    // 这里只验证不因 tags 解析失败
  });
});

// ============================================================================
// writeSkillFile / loadSkillContent — 往返一致性
// ============================================================================

describe('writeSkillFile + loadSkillContent', () => {
  it('写入 frontmatter + content，loadSkillContent 读回完整内容', () => {
    writeSkillFile(
      'my-skill',
      'My Skill',
      '描述内容',
      '指令正文第一行\n指令正文第二行',
      '1.0.0',
      'HY',
      ['tag1', 'tag2'],
    );

    const loaded = loadSkillContent('my-skill');
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe('my-skill');
    expect(loaded!.name).toBe('My Skill');
    expect(loaded!.description).toBe('描述内容');
    expect(loaded!.version).toBe('1.0.0');
    expect(loaded!.author).toBe('HY');
    expect(loaded!.tags).toEqual(['tag1', 'tag2']);
    expect(loaded!.content).toContain('指令正文第一行');
    expect(loaded!.content).toContain('指令正文第二行');
    expect(loaded!.source).toBe('third-party'); // author 非空 → third-party
  });

  it('author 为空 → source = user-created', () => {
    writeSkillFile('user-skill', 'User', '描述', '内容', undefined, '', undefined);

    const loaded = loadSkillContent('user-skill');
    expect(loaded!.source).toBe('user-created');
  });

  it('role/icon 写入 frontmatter 并读回（多智能体专家扩展）', () => {
    writeSkillFile(
      'expert-skill',
      'Expert Skill',
      '专家描述',
      '专家正文',
      undefined,
      undefined,
      undefined,
      'agent',
      'swords',
    );

    const loaded = loadSkillContent('expert-skill');
    expect(loaded!.role).toBe('agent');
    expect(loaded!.icon).toBe('swords');
    expect(loaded!.content).toContain('专家正文');
  });

  it('llmProvider/llmModel 写入 frontmatter 并读回（专家级模型绑定）', () => {
    writeSkillFile(
      'bound-expert-skill',
      'Bound Expert',
      '绑定描述',
      '绑定正文',
      undefined,
      undefined,
      undefined,
      'agent',
      undefined,
      'doubao',
      'doubao-pro-32k',
    );

    const loaded = loadSkillContent('bound-expert-skill');
    expect(loaded!.role).toBe('agent');
    expect(loaded!.llmProvider).toBe('doubao');
    expect(loaded!.llmModel).toBe('doubao-pro-32k');
  });

  it('llmProvider/llmModel 未指定 → 读回 undefined（回退主模型）', () => {
    writeSkillFile('plain-skill', 'Plain', '描述', '内容');

    const loaded = loadSkillContent('plain-skill');
    expect(loaded!.llmProvider).toBeUndefined();
    expect(loaded!.llmModel).toBeUndefined();
  });

  it('updateSkill 传空串 role → 取消专家身份', async () => {
    const { createSkill, updateSkill } = await import('../src/agents/skills/skill-registry.js');
    const created = createSkill(
      'Roundtrip Expert',
      '描述',
      '正文',
      undefined,
      undefined,
      undefined,
      'agent',
      'sparkles',
    );
    expect(loadSkillContent(created.id)!.role).toBe('agent');

    updateSkill(created.id, { role: '' });
    const updated = loadSkillContent(created.id);
    expect(updated!.role).toBeUndefined();
  });

  it('DB 不存在该 skill → loadSkillContent 仍可加载（defaultAttached=false）', () => {
    // 用 writeSkillFile 创建（保证格式正确），然后从内存 DB 删除模拟"DB 缺记录"
    writeSkillFile('db-missing', 'Missing', '不在 DB', '内容');
    expect(mocks.skillRows.has('db-missing')).toBe(true);
    mocks.skillRows.delete('db-missing');

    const loaded = loadSkillContent('db-missing');
    expect(loaded).not.toBeNull();
    expect(loaded!.name).toBe('Missing');
    expect(loaded!.defaultAttached).toBe(false);
  });

  it('loadSkillContent 文件不存在返回 null', () => {
    expect(loadSkillContent('non-existent')).toBeNull();
  });

  it('loadSkillContent 非法 id 抛错', () => {
    expect(() => loadSkillContent('../etc/passwd')).toThrow();
    expect(() => loadSkillContent('a/b')).toThrow();
  });

  it('writeSkillFile 自动创建 skill 目录', () => {
    // 目录不存在
    expect(fs.existsSync(path.join(getSkillsDir(), 'auto-created'))).toBe(false);

    writeSkillFile('auto-created', 'Auto', '描述', '内容');

    expect(fs.existsSync(path.join(getSkillsDir(), 'auto-created', 'SKILL.md'))).toBe(true);
  });

  it('writeSkillFile 写入后 DB 同步更新', () => {
    writeSkillFile('db-sync', 'Sync', '描述', '内容');

    expect(mocks.skillRows.has('db-sync')).toBe(true);
    expect(mocks.skillRows.get('db-sync')!.name).toBe('Sync');
  });
});

// ============================================================================
// deleteSkillDir — Windows 手动递归删除验证
// ============================================================================

describe('deleteSkillDir', () => {
  it('删除空目录 + DB 记录', () => {
    writeSkillFile('to-remove', 'Remove', '描述', '内容');
    expect(fs.existsSync(path.join(getSkillsDir(), 'to-remove'))).toBe(true);
    expect(mocks.skillRows.has('to-remove')).toBe(true);

    deleteSkillDir('to-remove');

    expect(fs.existsSync(path.join(getSkillsDir(), 'to-remove'))).toBe(false);
    expect(mocks.skillRows.has('to-remove')).toBe(false);
  });

  it('删除含多文件的目录', () => {
    writeSkillFile('multi-file', 'Multi', '描述', '内容');
    // 写入额外文件
    fs.writeFileSync(path.join(getSkillsDir(), 'multi-file', 'extra1.md'), 'extra1');
    fs.writeFileSync(path.join(getSkillsDir(), 'multi-file', 'extra2.md'), 'extra2');

    deleteSkillDir('multi-file');

    expect(fs.existsSync(path.join(getSkillsDir(), 'multi-file'))).toBe(false);
  });

  it('删除含嵌套子目录的 skill（验证手动递归）', () => {
    writeSkillFile('nested', 'Nested', '描述', '内容');
    // 创建嵌套子目录与文件
    fs.mkdirSync(path.join(getSkillsDir(), 'nested', 'sub1', 'sub2'), { recursive: true });
    fs.writeFileSync(path.join(getSkillsDir(), 'nested', 'sub1', 'deep.md'), 'deep');
    fs.writeFileSync(path.join(getSkillsDir(), 'nested', 'sub1', 'sub2', 'deeper.md'), 'deeper');

    deleteSkillDir('nested');

    expect(fs.existsSync(path.join(getSkillsDir(), 'nested'))).toBe(false);
  });

  it('删除含 scripts/ 子目录的 skill', () => {
    writeSkillFile('with-scripts', 'Scripted', '描述', '内容');
    fs.mkdirSync(path.join(getSkillsDir(), 'with-scripts', 'scripts'), {
      recursive: true,
    });
    fs.writeFileSync(path.join(getSkillsDir(), 'with-scripts', 'scripts', 'run.py'), 'print(1)');

    deleteSkillDir('with-scripts');

    expect(fs.existsSync(path.join(getSkillsDir(), 'with-scripts'))).toBe(false);
  });

  it('目录不存在时不抛错（幂等）', () => {
    expect(() => deleteSkillDir('never-existed')).not.toThrow();
  });

  it('非法 id 抛错', () => {
    expect(() => deleteSkillDir('../etc')).toThrow();
    expect(() => deleteSkillDir('a/b')).toThrow();
  });
});
