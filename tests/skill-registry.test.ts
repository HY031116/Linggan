/**
 * Skill Registry 单元测试
 *
 * 核心安全路径回归保护：
 * - resolveForConversation 三级回退（activeSkillIds > conversationId > 默认挂接集）
 * - setConversationSkills 同步 convStateUpdater（避免内存与 DB 漂移）
 * - createSkill ID 冲突自动追加后缀
 * - listSkills 标记 activeInConv（避免对话级挂接状态错乱）
 * - setDefaultAttached 不污染其他字段
 *
 * 测试隔离策略：
 * - mock skill-loader.ts（不触碰 fs，纯单元测试 registry 层逻辑）
 * - mock db.js 的 query/queryOne/run 操作内存 Map
 * - 通过 vi.hoisted 共享 mock 状态
 */
import fs from 'fs';
import path from 'path';
import { tmpdir } from 'os';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ============================================================================
// 共享 mock 状态
// ============================================================================
const mocks = vi.hoisted(() => ({
  // 内存 skills 表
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
  // 内存 conversation_skills 表：conversationId → Set<skillId>
  convSkills: new Map<string, Set<string>>(),
  // skill-loader 的 mock 实现（每个测试可重置返回值）
  loadSkillContentImpl: ((_id: string) => null) as (id: string) => unknown,
  scanSkillsImpl: (() => []) as () => unknown[],
  slugifyImpl: ((name: string) => name.toLowerCase().replace(/\s+/g, '-')) as (
    name: string,
  ) => string,
  validateSkillIdImpl: ((_id: string) => undefined) as (id: string) => void,
  writeSkillFileImpl: ((_id: string) => undefined) as (id: string) => void,
  deleteSkillDirImpl: ((_id: string) => undefined) as (id: string) => void,
  getSkillsDirImpl: (() => '/mock/skills') as () => string,
}));

// Mock logger（P2-6：导出 mock 引用以便断言 warn 调用）
const loggerMocks = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: loggerMocks,
  default: loggerMocks,
}));

// Mock skill-loader（registry 的依赖层）
vi.mock('../src/agents/skills/skill-loader.js', () => ({
  scanSkills: () => mocks.scanSkillsImpl(),
  loadSkillContent: (id: string) => mocks.loadSkillContentImpl(id),
  slugify: (name: string) => mocks.slugifyImpl(name),
  validateSkillId: (id: string) => mocks.validateSkillIdImpl(id),
  writeSkillFile: (id: string) => mocks.writeSkillFileImpl(id),
  deleteSkillDir: (id: string) => mocks.deleteSkillDirImpl(id),
  getSkillsDir: () => mocks.getSkillsDirImpl(),
}));

// Mock db.js — 内存表模拟 skills + conversation_skills 两表
vi.mock('../src/main/db.js', () => ({
  query: vi.fn((sql: string, params?: unknown[]) => {
    // conversation_skills: 查对话挂接集
    if (sql.startsWith('SELECT skill_id FROM conversation_skills WHERE conversation_id')) {
      const convId = params?.[0] as string;
      const set = mocks.convSkills.get(convId);
      return set ? Array.from(set).map((skill_id) => ({ skill_id })) : [];
    }
    // 默认挂接集
    if (sql.startsWith('SELECT id FROM skills WHERE default_attached = 1')) {
      return Array.from(mocks.skillRows.values())
        .filter((r) => r.default_attached === 1)
        .map((r) => ({ id: r.id }));
    }
    // registry 列表查询（DB 行直接返回，由 listSkills 端映射）
    if (sql.startsWith('SELECT id, name, description, contains_scripts')) {
      return Array.from(mocks.skillRows.values());
    }
    return [];
  }),
  queryOne: vi.fn((sql: string, params?: unknown[]) => {
    // createSkill: ID 是否存在
    if (sql.startsWith('SELECT id FROM skills WHERE id =')) {
      const id = params?.[0] as string;
      return mocks.skillRows.has(id) ? { id } : undefined;
    }
    // setDefaultAttached / createSkill / updateSkill 返回完整 row
    if (
      sql.startsWith(
        'SELECT id, name, description, contains_scripts, default_attached, file_mtime, updated_at',
      )
    ) {
      const id = params?.[0] as string;
      return mocks.skillRows.get(id);
    }
    return undefined;
  }),
  run: vi.fn((sql: string, params?: unknown[]) => {
    if (sql.startsWith('INSERT INTO skills')) {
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
    } else if (sql.startsWith('UPDATE skills SET default_attached')) {
      const [attached, id] = params as [number, string];
      const row = mocks.skillRows.get(id);
      if (row) row.default_attached = attached;
    } else if (sql.startsWith('DELETE FROM skills')) {
      const id = params?.[0] as string;
      mocks.skillRows.delete(id);
    } else if (sql.startsWith('DELETE FROM conversation_skills WHERE conversation_id')) {
      const convId = params?.[0] as string;
      mocks.convSkills.delete(convId);
    } else if (sql.startsWith('INSERT OR IGNORE INTO conversation_skills')) {
      const [convId, skillId] = params as [string, string];
      if (!mocks.convSkills.has(convId)) {
        mocks.convSkills.set(convId, new Set());
      }
      mocks.convSkills.get(convId)!.add(skillId);
    }
  }),
}));

// 被测模块
import {
  listSkills,
  getSkillContent,
  createSkill,
  updateSkill,
  deleteSkill,
  setDefaultAttached,
  setConversationSkills,
  getConversationSkillIds,
  getDefaultAttachedSkillIds,
  resolveForConversation,
  resolveConversationSkillContext,
  registerConvStateUpdater,
  initSkillRegistry,
} from '../src/agents/skills/skill-registry.js';

// ============================================================================
// Helpers
// ============================================================================

beforeEach(() => {
  mocks.skillRows.clear();
  mocks.convSkills.clear();
  // 清理 logger mock 调用记录（P2-6）
  loggerMocks.warn.mockClear();
  loggerMocks.info.mockClear();
  loggerMocks.error.mockClear();
  loggerMocks.debug.mockClear();
  // 重置 mock 实现为合理默认值
  mocks.loadSkillContentImpl = () => null;
  mocks.scanSkillsImpl = () =>
    Array.from(mocks.skillRows.values()).map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      containsScripts: !!r.contains_scripts,
      defaultAttached: !!r.default_attached,
      fileMtime: r.file_mtime,
      updatedAt: r.updated_at,
    }));
  mocks.slugifyImpl = (name: string) => name.toLowerCase().replace(/\s+/g, '-');
  mocks.validateSkillIdImpl = () => undefined;
  mocks.writeSkillFileImpl = () => undefined;
  mocks.deleteSkillDirImpl = () => undefined;
  mocks.getSkillsDirImpl = () => '/mock/skills';
});

/** 在内存 skills 表中放一条记录 */
const seedSkill = (
  overrides: Partial<{
    id: string;
    name: string;
    description: string;
    contains_scripts: number;
    default_attached: number;
    file_mtime: number;
    updated_at: number;
  }> = {},
): void => {
  const id = overrides.id ?? `skill-${mocks.skillRows.size + 1}`;
  mocks.skillRows.set(id, {
    id,
    name: overrides.name ?? `Skill ${id}`,
    description: overrides.description ?? `${id} 描述`,
    contains_scripts: overrides.contains_scripts ?? 0,
    default_attached: overrides.default_attached ?? 0,
    file_mtime: overrides.file_mtime ?? 0,
    updated_at: overrides.updated_at ?? Date.now(),
  });
};

/** 配置 loadSkillContent mock 返回完整 Skill 对象 */
const stubLoadSkillContent = (
  skills: Array<{
    id: string;
    name: string;
    description: string;
    content?: string;
    source?: 'user-created' | 'third-party';
  }>,
): void => {
  mocks.loadSkillContentImpl = (id: string) => {
    const found = skills.find((s) => s.id === id);
    if (!found) return null;
    return {
      id: found.id,
      name: found.name,
      description: found.description,
      content: found.content ?? `${found.id} 正文`,
      source: found.source ?? 'user-created',
      containsScripts: false,
      defaultAttached: false,
      fileMtime: 0,
      updatedAt: Date.now(),
    };
  };
};

// ============================================================================
// setDefaultAttached — 默认挂接集管理
// ============================================================================

describe('setDefaultAttached', () => {
  it('设置 default_attached=true 并返回更新后的 meta', () => {
    seedSkill({ id: 'a', default_attached: 0 });

    const meta = setDefaultAttached('a', true);

    expect(meta).not.toBeNull();
    expect(meta!.id).toBe('a');
    expect(meta!.defaultAttached).toBe(true);
    expect(mocks.skillRows.get('a')!.default_attached).toBe(1);
  });

  it('取消 default_attached=false 并返回更新后的 meta', () => {
    seedSkill({ id: 'b', default_attached: 1 });

    const meta = setDefaultAttached('b', false);

    expect(meta).not.toBeNull();
    expect(meta!.defaultAttached).toBe(false);
    expect(mocks.skillRows.get('b')!.default_attached).toBe(0);
  });

  it('skill 不存在 → 返回 null', () => {
    const meta = setDefaultAttached('never-exists', true);
    expect(meta).toBeNull();
  });

  it('不污染其他字段（仅 default_attached 改变）', () => {
    seedSkill({ id: 'c', name: 'Original', description: 'Desc', contains_scripts: 1 });

    setDefaultAttached('c', true);
    const row = mocks.skillRows.get('c')!;

    expect(row.name).toBe('Original');
    expect(row.description).toBe('Desc');
    expect(row.contains_scripts).toBe(1);
    expect(row.default_attached).toBe(1);
  });
});

// ============================================================================
// getDefaultAttachedSkillIds — 默认挂接集查询
// ============================================================================

describe('getDefaultAttachedSkillIds', () => {
  it('返回所有 default_attached=1 的 skill id', () => {
    seedSkill({ id: 'a', default_attached: 1 });
    seedSkill({ id: 'b', default_attached: 0 });
    seedSkill({ id: 'c', default_attached: 1 });

    const result = getDefaultAttachedSkillIds();

    expect(result.sort()).toEqual(['a', 'c']);
  });

  it('无默认挂接时返回空数组', () => {
    seedSkill({ id: 'a', default_attached: 0 });
    expect(getDefaultAttachedSkillIds()).toEqual([]);
  });

  it('表为空时返回空数组', () => {
    expect(getDefaultAttachedSkillIds()).toEqual([]);
  });
});

// ============================================================================
// setConversationSkills — 对话级挂接管理
// ============================================================================

describe('setConversationSkills', () => {
  it('写入 conversation_skills 表', () => {
    seedSkill({ id: 's1' });
    seedSkill({ id: 's2' });

    setConversationSkills('conv-1', ['s1', 's2']);

    expect(mocks.convSkills.get('conv-1')!.has('s1')).toBe(true);
    expect(mocks.convSkills.get('conv-1')!.has('s2')).toBe(true);
  });

  it('先清空再写入（覆盖式更新）', () => {
    // 预置旧数据
    mocks.convSkills.set('conv-1', new Set(['old-skill']));

    setConversationSkills('conv-1', ['new-skill']);

    expect(mocks.convSkills.get('conv-1')!.has('old-skill')).toBe(false);
    expect(mocks.convSkills.get('conv-1')!.has('new-skill')).toBe(true);
  });

  it('空数组 = 清空对话挂接', () => {
    mocks.convSkills.set('conv-1', new Set(['s1', 's2']));

    setConversationSkills('conv-1', []);

    // DELETE 已执行，新 Set 不再写入
    expect(mocks.convSkills.has('conv-1')).toBe(false);
  });

  it('调用 convStateUpdater 同步内存 ConversationState.activeSkillIds', () => {
    const updater = vi.fn();
    registerConvStateUpdater(updater);

    seedSkill({ id: 's1' });
    setConversationSkills('conv-1', ['s1']);

    expect(updater).toHaveBeenCalledWith('conv-1', ['s1']);
  });

  it('validateSkillId 抛错时整体抛出（防御路径遍历）', () => {
    mocks.validateSkillIdImpl = () => {
      throw new Error('skill id 非法');
    };

    expect(() => setConversationSkills('conv-1', ['../etc'])).toThrow('skill id 非法');
  });
});

// ============================================================================
// getConversationSkillIds — 对话挂接集查询
// ============================================================================

describe('getConversationSkillIds', () => {
  it('返回对话已挂接的 skill id 列表', () => {
    mocks.convSkills.set('conv-1', new Set(['s1', 's2']));

    const result = getConversationSkillIds('conv-1');
    expect(result.sort()).toEqual(['s1', 's2']);
  });

  it('对话无挂接返回空数组', () => {
    expect(getConversationSkillIds('empty-conv')).toEqual([]);
  });
});

// ============================================================================
// resolveForConversation — 三级回退（核心）
// ============================================================================

describe('resolveForConversation — 三级回退', () => {
  beforeEach(() => {
    stubLoadSkillContent([
      { id: 'active-skill', name: 'Active', description: '对话挂接', content: 'A 内容' },
      { id: 'default-skill', name: 'Default', description: '默认挂接', content: 'D 内容' },
      { id: 'conv-only-skill', name: 'Conv', description: '对话级', content: 'C 内容' },
    ]);
  });

  it('优先级 1：activeSkillIds 非空 → 使用 activeSkillIds', () => {
    const result = resolveForConversation('conv-1', ['active-skill']);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('active-skill');
    expect(result[0].content).toBe('A 内容');
  });

  it('优先级 1：activeSkillIds 含多个 → 全部加载', () => {
    const result = resolveForConversation('conv-1', ['active-skill', 'default-skill']);

    expect(result).toHaveLength(2);
    expect(result.map((s) => s.id).sort()).toEqual(['active-skill', 'default-skill']);
  });

  it('优先级 2：activeSkillIds 为空数组 + 传 conversationId → 使用 conversation_skills 表', () => {
    mocks.convSkills.set('conv-1', new Set(['conv-only-skill']));

    const result = resolveForConversation('conv-1', []);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('conv-only-skill');
  });

  it('优先级 2：activeSkillIds 为 undefined + 传 conversationId → 使用 conversation_skills 表', () => {
    mocks.convSkills.set('conv-1', new Set(['conv-only-skill']));

    const result = resolveForConversation('conv-1');

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('conv-only-skill');
  });

  it('优先级 3：activeSkillIds 为空 + 不传 conversationId → 使用默认挂接集', () => {
    seedSkill({ id: 'default-skill', default_attached: 1 });
    seedSkill({ id: 'non-default', default_attached: 0 });

    const result = resolveForConversation();

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('default-skill');
  });

  it('传 conversationId 时即使无挂接也不回退到默认集（避免清空挂接后被默认集覆盖）', () => {
    // conversation_skills 表无 conv-1 的记录
    seedSkill({ id: 'default-skill', default_attached: 1 });

    const result = resolveForConversation('conv-1', []);

    // 指定 conversationId 后以该对话挂接集为准（空集），不再兜底默认集
    expect(result).toEqual([]);
  });

  it('所有来源都为空 → 返回空数组', () => {
    expect(resolveForConversation()).toEqual([]);
    expect(resolveForConversation('conv-1')).toEqual([]);
    expect(resolveForConversation('conv-1', [])).toEqual([]);
  });

  it('activeSkillIds 优先级高于 conversationId 与默认集（不会回退）', () => {
    // 三层都有数据，应只用 activeSkillIds
    mocks.convSkills.set('conv-1', new Set(['conv-only-skill']));
    seedSkill({ id: 'default-skill', default_attached: 1 });

    const result = resolveForConversation('conv-1', ['active-skill']);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('active-skill');
  });

  it('loadSkillContent 返回 null（文件已删）→ 跳过该 skill 并 warn 日志', () => {
    mocks.loadSkillContentImpl = (id: string) =>
      id === 'missing'
        ? null
        : {
            id,
            name: 'N',
            description: 'D',
            content: 'C',
            source: 'user-created' as const,
            containsScripts: false,
            defaultAttached: false,
            fileMtime: 0,
            updatedAt: 0,
          };

    const result = resolveForConversation('conv-1', ['alive', 'missing']);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('alive');
    // P2-6：验证可观测性 — 文件缺失时应 warn 日志便于排查
    expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ skillId: 'missing' }),
      expect.any(String),
    );
  });
});

// ============================================================================
// listSkills — 列表 + activeInConv 标记
// ============================================================================

describe('listSkills', () => {
  it('不传 conversationId → 返回全部 skill（无 activeInConv 标记）', () => {
    seedSkill({ id: 'a' });
    seedSkill({ id: 'b' });

    const result = listSkills();

    expect(result).toHaveLength(2);
    expect(result.every((s) => s.activeInConv === undefined)).toBe(true);
  });

  it('传 conversationId → 标记当前对话已挂接的 skill', () => {
    seedSkill({ id: 'a' });
    seedSkill({ id: 'b' });
    seedSkill({ id: 'c' });
    mocks.convSkills.set('conv-1', new Set(['a', 'c']));

    const result = listSkills('conv-1');

    const aRow = result.find((s) => s.id === 'a');
    const bRow = result.find((s) => s.id === 'b');
    const cRow = result.find((s) => s.id === 'c');
    expect(aRow?.activeInConv).toBe(true);
    expect(bRow?.activeInConv).toBe(false);
    expect(cRow?.activeInConv).toBe(true);
  });

  it('无 skill 时返回空数组', () => {
    expect(listSkills()).toEqual([]);
    expect(listSkills('conv-1')).toEqual([]);
  });

  it('触发惰性扫描（调用 scanSkills）', () => {
    // P2-7：验证 listSkills 内部确实调用了 scanSkills（惰性扫描触发点）
    const scanSpy = vi.fn(() => []);
    mocks.scanSkillsImpl = scanSpy;

    listSkills();

    expect(scanSpy).toHaveBeenCalledTimes(1);
  });

  it('传 conversationId 也触发 scanSkills', () => {
    const scanSpy = vi.fn(() => []);
    mocks.scanSkillsImpl = scanSpy;

    listSkills('conv-1');

    expect(scanSpy).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// getSkillContent — 透传 loadSkillContent
// ============================================================================

describe('getSkillContent', () => {
  it('透传 loadSkillContent 的返回值', () => {
    stubLoadSkillContent([{ id: 'x', name: 'X', description: 'Desc', content: 'C' }]);

    const result = getSkillContent('x');
    expect(result).not.toBeNull();
    expect(result!.id).toBe('x');
    expect(result!.content).toBe('C');
  });

  it('loadSkillContent 返回 null → 透传 null', () => {
    mocks.loadSkillContentImpl = () => null;
    expect(getSkillContent('non-existent')).toBeNull();
  });
});

// ============================================================================
// createSkill — 新建 + ID 冲突处理
//
// 重要假设（P0-2 注释）：
// 由于 skill-loader 整体被 mock，writeSkillFile 不会真正执行 DB UPSERT。
// 生产代码中 writeSkillFile 内部会调用 run('INSERT INTO skills', [...])，
// createSkill 之后再 queryOne 取回 meta。
// 这里通过 writeSkillFileImpl 副作用手动 seed skillRows 来模拟该 DB 写入。
//
// 风险：如果未来 writeSkillFile 不再调用 DB UPSERT（如改为只写文件），
// 这些测试仍会通过但实际未验证真实行为。修改 writeSkillFile 时需同步检查此处。
// ============================================================================

describe('createSkill', () => {
  it('slugify name 生成 id', () => {
    mocks.slugifyImpl = (name: string) => `slug-${name.toLowerCase()}`;
    // writeSkillFile mock：模拟生产中 writeSkillFile 内部的 DB UPSERT 副作用
    mocks.writeSkillFileImpl = (id: string) => {
      mocks.skillRows.set(id, {
        id,
        name: 'My Skill',
        description: '描述',
        contains_scripts: 0,
        default_attached: 0,
        file_mtime: 0,
        updated_at: Date.now(),
      });
    };

    const { id, meta } = createSkill('My Skill', '描述', '内容');

    expect(id).toBe('slug-my skill');
    expect(meta.id).toBe('slug-my skill');
    expect(meta.name).toBe('My Skill');
  });

  it('ID 冲突时追加时间戳后缀', () => {
    seedSkill({ id: 'taken-id' });
    mocks.slugifyImpl = () => 'taken-id';
    mocks.writeSkillFileImpl = (id: string) => {
      mocks.skillRows.set(id, {
        id,
        name: 'X',
        description: 'D',
        contains_scripts: 0,
        default_attached: 0,
        file_mtime: 0,
        updated_at: Date.now(),
      });
    };

    const { id } = createSkill('X', 'D', 'C');

    expect(id).not.toBe('taken-id');
    expect(id.startsWith('taken-id-')).toBe(true);
  });

  it('ID 不冲突时不追加后缀', () => {
    mocks.slugifyImpl = () => 'fresh-id';
    mocks.writeSkillFileImpl = (id: string) => {
      mocks.skillRows.set(id, {
        id,
        name: 'X',
        description: 'D',
        contains_scripts: 0,
        default_attached: 0,
        file_mtime: 0,
        updated_at: Date.now(),
      });
    };

    const { id } = createSkill('X', 'D', 'C');
    expect(id).toBe('fresh-id');
  });
});

// ============================================================================
// updateSkill — 部分字段更新
// ============================================================================

describe('updateSkill', () => {
  beforeEach(() => {
    // getSkillContent mock：返回已有 skill（updateSkill 内部先 getSkillContent 取旧值）
    mocks.loadSkillContentImpl = (id: string) => {
      const row = mocks.skillRows.get(id);
      if (!row) return null;
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        content: 'old content',
        version: '1.0.0',
        author: row.id === 'authored' ? 'HY' : undefined,
        tags: ['t1'],
        containsScripts: false,
        defaultAttached: false,
        fileMtime: 0,
        updatedAt: 0,
        source: 'user-created' as const,
      };
    };
    // 注意：writeSkillFileImpl 在每个 it 内按需设置（不同用例需模拟不同字段更新）
  });

  it('skill 不存在 → 返回 null', () => {
    expect(updateSkill('never', { content: 'new' })).toBeNull();
  });

  it('更新 content 字段（保留其他字段）', () => {
    seedSkill({ id: 'a', name: 'Name', description: 'Desc' });
    // writeSkillFile mock：模拟生产中 writeSkillFile 内部 DB UPSERT，保留 name/description
    mocks.writeSkillFileImpl = (_id: string) => {
      const row = mocks.skillRows.get('a')!;
      row.name = 'Name'; // 保留
      row.description = 'Desc'; // 保留
    };

    const meta = updateSkill('a', { content: 'new content' });

    expect(meta).not.toBeNull();
    expect(meta!.id).toBe('a');
    expect(meta!.name).toBe('Name');
  });

  it('更新 name 字段', () => {
    seedSkill({ id: 'a', name: 'Old', description: 'D' });
    mocks.writeSkillFileImpl = () => {
      const row = mocks.skillRows.get('a')!;
      row.name = 'New';
    };

    const meta = updateSkill('a', { name: 'New' });

    expect(meta!.name).toBe('New');
  });

  it('同时更新多个字段', () => {
    seedSkill({ id: 'a', name: 'Old', description: 'OldDesc' });
    mocks.writeSkillFileImpl = () => {
      const row = mocks.skillRows.get('a')!;
      row.name = 'New';
      row.description = 'NewDesc';
    };

    const meta = updateSkill('a', {
      name: 'New',
      description: 'NewDesc',
      content: 'new content',
    });

    expect(meta!.name).toBe('New');
    expect(meta!.description).toBe('NewDesc');
  });
});

// ============================================================================
// deleteSkill — 透传 deleteSkillDir
// ============================================================================

describe('deleteSkill', () => {
  it('调用 deleteSkillDir（透传）', () => {
    const spy = vi.fn();
    mocks.deleteSkillDirImpl = spy;

    deleteSkill('to-delete');

    expect(spy).toHaveBeenCalledWith('to-delete');
  });
});

// ============================================================================
// initSkillRegistry — 初始化
// ============================================================================

describe('initSkillRegistry', () => {
  it('调用 getSkillsDir 创建目录（不抛错）', () => {
    // initSkillRegistry 内部直接调用 fs.existsSync + fs.mkdirSync（不走 skill-loader 的 mock），
    // 因此必须指向真实可写目录：指向 '/mock/skills' 时 Windows 会在当前盘符根下静默建目录，
    // Linux CI 则因根目录无写权限 EACCES 直接失败
    const tempDir = path.join(
      tmpdir(),
      `linggan-skills-registry-test-${process.pid}-${Date.now()}`,
    );
    mocks.getSkillsDirImpl = () => tempDir;
    try {
      expect(fs.existsSync(tempDir)).toBe(false);
      expect(() => initSkillRegistry()).not.toThrow();
      expect(fs.existsSync(tempDir)).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('seedBuiltinSkills：把 src/builtin-skills/ 的内置专家播种到数据目录（mtime 对齐）', () => {
    const tempDir = path.join(tmpdir(), `linggan-skills-seed-test-${process.pid}-${Date.now()}`);
    mocks.getSkillsDirImpl = () => tempDir;
    try {
      initSkillRegistry();
      // 仓库内置的 4 个专家应全部播种（真实 fs：src/builtin-skills/ → tempDir）
      for (const id of [
        'devils-advocate',
        'idea-divergence',
        'playtest-analyst',
        'system-five-questions',
      ]) {
        const dest = path.join(tempDir, id, 'SKILL.md');
        expect(fs.existsSync(dest)).toBe(true);
        const content = fs.readFileSync(dest, 'utf-8');
        expect(content).toContain('role: agent');
        expect(content).toContain('author: 灵感 GDD');
        // mtime 与源文件对齐（增量对比的依据）
        const src = path.resolve(process.cwd(), 'src', 'builtin-skills', id, 'SKILL.md');
        expect(Math.abs(fs.statSync(dest).mtimeMs - fs.statSync(src).mtimeMs)).toBeLessThanOrEqual(
          2,
        );
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('seedBuiltinSkills：内容一致时跳过（不重复写数据目录）', () => {
    const tempDir = path.join(tmpdir(), `linggan-skills-seed2-test-${process.pid}-${Date.now()}`);
    mocks.getSkillsDirImpl = () => tempDir;
    try {
      initSkillRegistry(); // 第一次播种
      const dest = path.join(tempDir, 'devils-advocate', 'SKILL.md');
      const firstMtime = fs.statSync(dest).mtimeMs;
      // 第二次初始化：内容一致 → 不重写（mtime 不变即证明跳过）
      initSkillRegistry();
      expect(Math.floor(fs.statSync(dest).mtimeMs)).toBe(Math.floor(firstMtime));
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('seedBuiltinSkills：内容被修改但 mtime 相同仍恢复内置版本', () => {
    const tempDir = path.join(tmpdir(), `linggan-skills-seed-content-${process.pid}-${Date.now()}`);
    mocks.getSkillsDirImpl = () => tempDir;
    try {
      initSkillRegistry();
      const src = path.resolve(
        process.cwd(),
        'src',
        'builtin-skills',
        'devils-advocate',
        'SKILL.md',
      );
      const dest = path.join(tempDir, 'devils-advocate', 'SKILL.md');
      fs.writeFileSync(dest, 'modified');
      const srcStat = fs.statSync(src);
      fs.utimesSync(dest, srcStat.atime, srcStat.mtime);
      initSkillRegistry();
      expect(fs.readFileSync(dest)).toEqual(fs.readFileSync(src));
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
  it('seedBuiltinSkills：内置文件更新后重新覆盖（mtime 变化触发）', () => {
    const tempDir = path.join(tmpdir(), `linggan-skills-seed3-test-${process.pid}-${Date.now()}`);
    mocks.getSkillsDirImpl = () => tempDir;
    const builtinDir = path.resolve(process.cwd(), 'src', 'builtin-skills');
    try {
      initSkillRegistry();
      const dest = path.join(tempDir, 'devils-advocate', 'SKILL.md');
      // 模拟用户数据目录落后：删除后重建为旧内容
      fs.rmSync(dest);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(
        dest,
        ['---', 'name: 旧版', 'description: x', '---', 'old'].join('\n'),
        'utf-8',
      );
      // 再次初始化：源 mtime 不同 → 重新覆盖
      initSkillRegistry();
      expect(fs.readFileSync(dest, 'utf-8')).toContain('恶魔代言人评审');
      // 与内置源目录对照（解析路径存在性）
      expect(fs.existsSync(builtinDir)).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// resolveConversationSkillContext — 挂接组 + 可推荐组组合解析
//
// 历史 bug（a29d448）：chat-context 用无参 resolveForConversation() 当「全量技能池」，
// 无参语义 = 只返回默认挂接集 → 对话级挂接的技能从未注入。本组锁定组合语义：
// 挂接与否由对话挂接集决定，与是否默认挂接无关。
// ============================================================================

describe('resolveConversationSkillContext', () => {
  /** 构造 scanSkills 返回的 meta（仅需 id 参与组合逻辑） */
  const meta = (id: string) => ({
    id,
    name: `Skill ${id}`,
    description: `${id} 描述`,
    containsScripts: false,
    defaultAttached: false,
    fileMtime: 0,
    updatedAt: 0,
  });

  it('对话级挂接但非默认挂接的技能 → 进入 active 组（核心回归场景）', () => {
    stubLoadSkillContent([
      { id: 'conv-skill', name: 'Conv', description: '对话挂接', content: '对话挂接的正文' },
    ]);
    mocks.scanSkillsImpl = () => [meta('conv-skill')];

    const { active, recommendable } = resolveConversationSkillContext('conv-1', ['conv-skill']);

    expect(active.map((s) => s.id)).toEqual(['conv-skill']);
    expect(active[0].content).toBe('对话挂接的正文');
    expect(recommendable).toEqual([]);
  });

  it('未挂接技能 → 进入 recommendable 组（完整正文，供目录行取 source 标注）', () => {
    stubLoadSkillContent([
      { id: 'other', name: 'Other', description: '未挂接', content: 'other 正文' },
    ]);
    mocks.scanSkillsImpl = () => [meta('other')];

    const { active, recommendable } = resolveConversationSkillContext('conv-1', []);

    expect(active).toEqual([]);
    expect(recommendable.map((s) => s.id)).toEqual(['other']);
  });

  it('activeSkillIds 为空数组时挂接组兜底查 conversation_skills 表', () => {
    stubLoadSkillContent([{ id: 'db-mounted', name: 'DB', description: 'D', content: 'db 正文' }]);
    mocks.convSkills.set('conv-1', new Set(['db-mounted']));
    mocks.scanSkillsImpl = () => [];

    const { active, recommendable } = resolveConversationSkillContext('conv-1', []);

    expect(active.map((s) => s.id)).toEqual(['db-mounted']);
    expect(recommendable).toEqual([]);
  });

  it('挂接集中文件已删除的 id 也不出现在 recommendable（排除集取并集）', () => {
    // 'deleted' 磁盘上已不存在：loadSkillContent 返回 null、scanSkills 也不返回它，
    // 但仍需从挂接集排除，防止其残留在可推荐目录
    stubLoadSkillContent([{ id: 'kept', name: 'K', description: 'D', content: 'kept 正文' }]);
    mocks.scanSkillsImpl = () => [meta('kept')];

    const { active, recommendable } = resolveConversationSkillContext('conv-1', ['deleted']);

    expect(active).toEqual([]);
    expect(recommendable.map((s) => s.id)).toEqual(['kept']);
  });

  it('recommendable 中内容加载失败（扫描后文件被删）→ 跳过该 skill', () => {
    mocks.scanSkillsImpl = () => [meta('ghost')];
    mocks.loadSkillContentImpl = () => null;

    const { recommendable } = resolveConversationSkillContext('conv-1', []);

    expect(recommendable).toEqual([]);
  });
});
