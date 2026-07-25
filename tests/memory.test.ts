/**
 * Memory 服务层单元测试
 *
 * 覆盖点：
 * - CRUD：createMemory / getMemoryById / updateMemory / verifyMemory / deleteMemory
 * - 召回：recallMemories（项目级 + 跨项目 preference 优先级）
 * - buildMemoryContext：三层优先级注入（design_decision + project_arc > preference > lesson）
 * - extractMemoriesFromConversation：LLM 提取 + JSON 解析容错
 * - 边界：preference 强制 project_id=NULL、内容截断、importance 边界
 * - 统计：getMemoryStats
 * - 防滥用：countMemoriesByConversation
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ============ Mock ============

const { mockQuery, mockQueryOne, mockRun } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockQueryOne: vi.fn(),
  mockRun: vi.fn(),
}));
vi.mock('../src/main/db.js', () => ({
  query: mockQuery,
  queryOne: mockQueryOne,
  run: mockRun,
}));

vi.mock('../src/main/services/id.js', () => ({
  generateId: (prefix: string) => `${prefix}_test_id_${Math.random().toString(36).slice(2, 8)}`,
  default: (prefix: string) => `${prefix}_test_id`,
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const { mockLlmChat } = vi.hoisted(() => ({ mockLlmChat: vi.fn() }));
vi.mock('../src/services/llm.js', () => ({
  getLLMProvider: () => ({ chat: mockLlmChat }),
  isAbortError: (e: unknown) => (e as { name?: string })?.name === 'AbortError',
}));

import {
  createMemory,
  getMemoryById,
  updateMemory,
  verifyMemory,
  deleteMemory,
  listMemories,
  recallMemories,
  buildMemoryContext,
  extractMemoriesFromConversation,
  getMemoryStats,
  countMemoriesByConversation,
  MAX_SAVE_PER_CONVERSATION,
  type AgentMemory,
} from '../src/services/memory.js';

// ============ Helpers ============

const makeMemory = (overrides: Partial<AgentMemory> = {}): AgentMemory => ({
  id: 'mem_1',
  project_id: 'proj_1',
  type: 'design_decision',
  content: '战斗系统采用回合制',
  source_conversation_id: 'conv_1',
  importance: 3,
  verified_by_user: 0,
  last_used_at: null,
  use_count: 0,
  tags: ['战斗系统'],
  created_at: '2026-07-25 10:00:00',
  updated_at: '2026-07-25 10:00:00',
  ...overrides,
});

const rowFromMemory = (m: AgentMemory) => ({ ...m, tags: JSON.stringify(m.tags) });

beforeEach(() => {
  mockQuery.mockReset();
  mockQueryOne.mockReset();
  mockRun.mockReset();
  mockLlmChat.mockReset();
});

// ============ CRUD 测试 ============

describe('Memory 服务层', () => {
  describe('createMemory', () => {
    it('正常创建项目级 design_decision 记忆', () => {
      mockQueryOne.mockReturnValue(rowFromMemory(makeMemory()));

      const mem = createMemory({
        projectId: 'proj_1',
        type: 'design_decision',
        content: '战斗系统采用回合制',
        importance: 4,
        verifiedByUser: false,
        tags: ['战斗'],
      });

      expect(mem).not.toBeNull();
      expect(mockRun).toHaveBeenCalled();
      const sql = mockRun.mock.calls[0][0] as string;
      expect(sql).toContain('INSERT INTO agent_memories');
    });

    it('preference 类型强制 project_id=NULL（跨项目）', () => {
      mockQueryOne.mockReturnValue(
        rowFromMemory(makeMemory({ type: 'preference', project_id: null })),
      );

      createMemory({
        projectId: 'proj_1', // 即使传了项目，preference 也要强制为 null
        type: 'preference',
        content: '用户偏好简洁文档',
        verifiedByUser: false,
      });

      const params = mockRun.mock.calls[0][1] as unknown[];
      // 第 2 个参数是 project_id（INSERT 字段顺序：id, project_id, type, content, ...）
      expect(params[1]).toBeNull();
    });

    it('无效类型返回 null', () => {
      const mem = createMemory({
        projectId: 'proj_1',
        type: 'invalid_type' as never,
        content: 'xxx',
        verifiedByUser: false,
      });
      expect(mem).toBeNull();
      expect(mockRun).not.toHaveBeenCalled();
    });

    it('空内容返回 null', () => {
      const mem = createMemory({
        projectId: 'proj_1',
        type: 'preference',
        content: '   ',
        verifiedByUser: false,
      });
      expect(mem).toBeNull();
    });

    it('importance 超过 5 被截断为 5', () => {
      mockQueryOne.mockReturnValue(rowFromMemory(makeMemory({ importance: 5 })));
      createMemory({
        projectId: 'proj_1',
        type: 'design_decision',
        content: 'test',
        importance: 99,
        verifiedByUser: false,
      });
      const params = mockRun.mock.calls[0][1] as unknown[];
      // INSERT 参数顺序：id, project_id, type, content, sourceConv, importance, verified, tags
      expect(params[5]).toBe(5);
    });

    it('用户手动新增 verifiedByUser=true，importance 默认 4', () => {
      mockQueryOne.mockReturnValue(
        rowFromMemory(makeMemory({ verified_by_user: 1, importance: 4 })),
      );
      createMemory({
        projectId: 'proj_1',
        type: 'design_decision',
        content: 'test',
        verifiedByUser: true,
      });
      const params = mockRun.mock.calls[0][1] as unknown[];
      expect(params[5]).toBe(4); // importance
      expect(params[6]).toBe(1); // verified_by_user
    });
  });

  describe('getMemoryById', () => {
    it('存在时返回记忆', () => {
      mockQueryOne.mockReturnValue(rowFromMemory(makeMemory()));
      const mem = getMemoryById('mem_1');
      expect(mem).not.toBeNull();
      expect(mem?.id).toBe('mem_1');
      expect(mem?.tags).toEqual(['战斗系统']); // JSON 解析
    });

    it('不存在时返回 null', () => {
      mockQueryOne.mockReturnValue(null);
      const mem = getMemoryById('not_exist');
      expect(mem).toBeNull();
    });
  });

  describe('updateMemory', () => {
    it('编辑后自动标记 verified_by_user=1', () => {
      mockQueryOne
        .mockReturnValueOnce(rowFromMemory(makeMemory({ verified_by_user: 0 })))
        .mockReturnValueOnce(rowFromMemory(makeMemory({ verified_by_user: 1, content: 'updated' })));

      const updated = updateMemory('mem_1', { content: 'updated' });
      expect(updated?.verified_by_user).toBe(1);
      const sql = mockRun.mock.calls[0][0] as string;
      expect(sql).toContain('verified_by_user = 1');
    });

    it('记忆不存在返回 null', () => {
      mockQueryOne.mockReturnValue(null);
      const updated = updateMemory('not_exist', { content: 'x' });
      expect(updated).toBeNull();
      expect(mockRun).not.toHaveBeenCalled();
    });
  });

  describe('verifyMemory / deleteMemory', () => {
    it('verifyMemory 调用 UPDATE', () => {
      mockQueryOne.mockReturnValue(rowFromMemory(makeMemory({ verified_by_user: 1 })));
      verifyMemory('mem_1');
      const sql = mockRun.mock.calls[0][0] as string;
      expect(sql).toContain('UPDATE agent_memories');
      expect(sql).toContain('verified_by_user = 1');
    });

    it('deleteMemory 不存在返回 false', () => {
      mockQueryOne.mockReturnValue(null);
      const ok = deleteMemory('not_exist');
      expect(ok).toBe(false);
      expect(mockRun).not.toHaveBeenCalled();
    });

    it('deleteMemory 存在时调用 DELETE', () => {
      mockQueryOne.mockReturnValue(rowFromMemory(makeMemory()));
      const ok = deleteMemory('mem_1');
      expect(ok).toBe(true);
      const sql = mockRun.mock.calls[0][0] as string;
      expect(sql).toContain('DELETE FROM agent_memories');
    });
  });

  // ============ 召回测试 ============

  describe('recallMemories', () => {
    it('无 type 时召回项目级 + 跨项目 preference', () => {
      const projectMem = makeMemory({ id: 'mem_proj', project_id: 'proj_1', type: 'design_decision' });
      const prefMem = makeMemory({
        id: 'mem_pref',
        project_id: null,
        type: 'preference',
      });
      mockQuery.mockReturnValue([rowFromMemory(projectMem), rowFromMemory(prefMem)]);

      const result = recallMemories({ projectId: 'proj_1' });
      expect(result.memories).toHaveLength(2);
      // 验证 SQL 包含项目级 OR 跨项目 preference 条件
      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain('project_id = ?');
      expect(sql).toContain('project_id IS NULL AND type = \'preference\'');
    });

    it('type=preference 只召回跨项目偏好', () => {
      mockQuery.mockReturnValue([
        rowFromMemory(makeMemory({ type: 'preference', project_id: null })),
      ]);
      recallMemories({ projectId: 'proj_1', type: 'preference' });
      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain('project_id IS NULL');
    });

    it('默认只召回已确认（includeUnverified=false）', () => {
      mockQuery.mockReturnValue([]);
      recallMemories({ projectId: 'proj_1' });
      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain('verified_by_user = 1');
    });

    it('召回后更新 use_count 和 last_used_at', () => {
      mockQuery.mockReturnValue([rowFromMemory(makeMemory())]);
      recallMemories({ projectId: 'proj_1' });
      // 应该有一次 UPDATE（更新 use_count）
      const updateCalls = mockRun.mock.calls.filter(
        (c) => (c[0] as string).includes('use_count = use_count + 1'),
      );
      expect(updateCalls.length).toBe(1);
    });

    it('keyword 过滤匹配 content 或 tags', () => {
      mockQuery.mockReturnValue([]);
      recallMemories({ projectId: 'proj_1', keyword: '战斗' });
      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain('content LIKE ? OR tags LIKE ?');
    });
  });

  describe('buildMemoryContext', () => {
    it('projectId 为 null 返回空字符串', () => {
      const ctx = buildMemoryContext(null);
      expect(ctx).toBe('');
    });

    it('三层召回后拼接成 markdown 列表（按优先级排序）', () => {
      // listMemories 调用顺序：
      //   第 1 次：项目级 verified memories（design_decision + project_arc + lesson 混合）
      //   第 2 次：跨项目 verified preference
      const decisionMem = makeMemory({
        id: 'mem_d',
        type: 'design_decision',
        content: '战斗采用回合制',
        project_id: 'proj_1',
        importance: 4,
      });
      const arcMem = makeMemory({
        id: 'mem_a',
        type: 'project_arc',
        content: '项目从 MOCA 转向 RPG',
        project_id: 'proj_1',
        importance: 3,
      });
      const lessonMem = makeMemory({
        id: 'mem_l',
        type: 'lesson',
        content: '避免冗长对话',
        project_id: 'proj_1',
        importance: 2,
      });
      const prefMem = makeMemory({
        id: 'mem_p',
        type: 'preference',
        content: '偏好简洁文档',
        project_id: null,
        importance: 5,
      });

      // 第 1 次 query：项目级（含 design_decision / project_arc / lesson）
      mockQuery.mockReturnValueOnce([
        rowFromMemory(lessonMem),
        rowFromMemory(arcMem),
        rowFromMemory(decisionMem),
      ]);
      // 第 2 次 query：跨项目 preference
      mockQuery.mockReturnValueOnce([rowFromMemory(prefMem)]);

      const ctx = buildMemoryContext('proj_1');
      expect(ctx).toContain('用户记忆与项目背景');
      expect(ctx).toContain('参考背景，非硬约束');
      expect(ctx).toContain('战斗采用回合制');
      expect(ctx).toContain('项目从 MOCA 转向 RPG');
      expect(ctx).toContain('偏好简洁文档');
      expect(ctx).toContain('避免冗长对话');
      expect(ctx).toContain('[设计决策]');
      expect(ctx).toContain('[项目脉络]');
      expect(ctx).toContain('[用户偏好]');
      expect(ctx).toContain('[历史教训]');

      // 顺序校验：design_decision → project_arc → preference → lesson
      const idxD = ctx.indexOf('战斗采用回合制');
      const idxA = ctx.indexOf('项目从 MOCA 转向 RPG');
      const idxP = ctx.indexOf('偏好简洁文档');
      const idxL = ctx.indexOf('避免冗长对话');
      expect(idxD).toBeLessThan(idxA);
      expect(idxA).toBeLessThan(idxP);
      expect(idxP).toBeLessThan(idxL);
    });

    it('所有记忆为空时返回空字符串', () => {
      mockQuery.mockReturnValue([]);
      mockQuery.mockReturnValue([]);
      const ctx = buildMemoryContext('proj_1');
      expect(ctx).toBe('');
    });

    it('使用 listMemories 而非 recallMemories（避免 use_count 双倍增加）', () => {
      // 验证：buildMemoryContext 不再走 recallMemories 的 use_count++ 路径
      // 而是 1 次批量 UPDATE 入选记忆
      const mem = makeMemory({ id: 'mem_one', type: 'design_decision', project_id: 'proj_1' });
      mockQuery.mockReturnValueOnce([rowFromMemory(mem)]);
      mockQuery.mockReturnValueOnce([]);

      buildMemoryContext('proj_1');

      // SQL 校验：query 应被调用 2 次（项目级 + 跨项目 preference），不含 recallMemories 的 LIMIT 10/5
      const sqlCalls = mockQuery.mock.calls.map((c) => c[0] as string);
      expect(sqlCalls.length).toBe(2);
      // listMemories 排序键：importance DESC, updated_at DESC
      expect(sqlCalls[0]).toContain('ORDER BY importance DESC, updated_at DESC');
      // 第 2 次查询：preference 跨项目
      expect(sqlCalls[1]).toContain('project_id IS NULL');
      expect(sqlCalls[1]).toContain("type = ?");

      // run 校验：应有 1 次 UPDATE use_count（批量更新入选记忆）
      const updateCalls = mockRun.mock.calls.filter(
        (c) => (c[0] as string).includes('use_count = use_count + 1'),
      );
      expect(updateCalls.length).toBe(1);
      const updateSql = updateCalls[0][0] as string;
      expect(updateSql).toContain('WHERE id IN');
      // 参数：[now, ...ids]，ids 应包含入选记忆 id
      const params = updateCalls[0][1] as unknown[];
      expect(params[1]).toBe('mem_one');
    });

    it('未入选的记忆不更新 use_count（截断场景）', () => {
      // 制造截断：maxChars 设得很小，只能容纳第 1 条
      const mem1 = makeMemory({
        id: 'mem_in',
        type: 'design_decision',
        content: '短记忆',
        project_id: 'proj_1',
        importance: 5,
      });
      const mem2 = makeMemory({
        id: 'mem_out',
        type: 'design_decision',
        content: '这是一段非常长的记忆内容'.repeat(50), // 远超 maxChars
        project_id: 'proj_1',
        importance: 1,
      });
      mockQuery.mockReturnValueOnce([rowFromMemory(mem1), rowFromMemory(mem2)]);
      mockQuery.mockReturnValueOnce([]);

      buildMemoryContext('proj_1', 200); // maxChars=200 强制截断

      // UPDATE 只更新入选的 mem_in，不更新 mem_out
      const updateCalls = mockRun.mock.calls.filter(
        (c) => (c[0] as string).includes('use_count = use_count + 1'),
      );
      expect(updateCalls.length).toBe(1);
      const params = updateCalls[0][1] as unknown[];
      expect(params).toContain('mem_in');
      expect(params).not.toContain('mem_out');
    });

    it('总字数不超过 maxChars', () => {
      const mem = makeMemory({
        id: 'mem_long',
        type: 'design_decision',
        content: 'A'.repeat(800),
        project_id: 'proj_1',
        importance: 3,
      });
      mockQuery.mockReturnValueOnce([rowFromMemory(mem)]);
      mockQuery.mockReturnValueOnce([]);

      const ctx = buildMemoryContext('proj_1', 500);
      // ctx 长度有上限（含固定头部 + 截断提示）
      expect(ctx.length).toBeLessThan(700);
    });
  });

  // ============ LLM 提取测试 ============

  describe('extractMemoriesFromConversation', () => {
    it('LLM 返回有效 JSON 时入库', async () => {
      mockLlmChat.mockResolvedValue({
        content: JSON.stringify({
          memories: [
            {
              type: 'design_decision',
              content: '战斗用回合制',
              importance: 5,
              tags: ['战斗'],
            },
            {
              type: 'preference',
              content: '偏好简洁',
              importance: 4,
            },
          ],
        }),
      });
      mockQueryOne.mockReturnValue(rowFromMemory(makeMemory()));

      const result = await extractMemoriesFromConversation(
        'proj_1',
        'conv_1',
        '用户：我希望战斗用回合制\n助手：好的',
      );

      expect(result).toHaveLength(2);
      expect(mockLlmChat).toHaveBeenCalled();
    });

    it('对话内容为空时直接返回空数组（不调 LLM）', async () => {
      const result = await extractMemoriesFromConversation('proj_1', 'conv_1', '   ');
      expect(result).toEqual([]);
      expect(mockLlmChat).not.toHaveBeenCalled();
    });

    it('LLM 返回非法 JSON 时返回空数组', async () => {
      mockLlmChat.mockResolvedValue({ content: 'not a json' });
      const result = await extractMemoriesFromConversation(
        'proj_1',
        'conv_1',
        '对话内容',
      );
      expect(result).toEqual([]);
    });

    it('LLM 返回的无效 type 被过滤', async () => {
      mockLlmChat.mockResolvedValue({
        content: JSON.stringify({
          memories: [
            { type: 'invalid_type', content: '应被过滤', importance: 3 },
            { type: 'lesson', content: '应保留', importance: 3 },
          ],
        }),
      });
      mockQueryOne.mockReturnValue(rowFromMemory(makeMemory({ type: 'lesson' })));

      const result = await extractMemoriesFromConversation(
        'proj_1',
        'conv_1',
        '对话内容',
      );
      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('lesson');
    });

    it('LLM 中断时返回空数组（不抛错）', async () => {
      const abortError = new Error('aborted');
      abortError.name = 'AbortError';
      mockLlmChat.mockRejectedValue(abortError);

      const result = await extractMemoriesFromConversation(
        'proj_1',
        'conv_1',
        '对话内容',
      );
      expect(result).toEqual([]);
    });
  });

  // ============ 统计与防滥用测试 ============

  describe('countMemoriesByConversation', () => {
    it('返回指定对话已保存的记忆数', () => {
      mockQueryOne.mockReturnValue({ cnt: 3 });
      const count = countMemoriesByConversation('conv_1');
      expect(count).toBe(3);
    });

    it('查询返回 null 时返回 0', () => {
      mockQueryOne.mockReturnValue(null);
      const count = countMemoriesByConversation('conv_1');
      expect(count).toBe(0);
    });
  });

  describe('MAX_SAVE_PER_CONVERSATION', () => {
    it('常量值为 5', () => {
      expect(MAX_SAVE_PER_CONVERSATION).toBe(5);
    });
  });

  describe('getMemoryStats', () => {
    it('正确统计各类型数量与未审核数', () => {
      const memories = [
        makeMemory({ id: '1', type: 'preference', verified_by_user: 1 }),
        makeMemory({ id: '2', type: 'design_decision', verified_by_user: 1 }),
        makeMemory({ id: '3', type: 'design_decision', verified_by_user: 0 }),
        makeMemory({ id: '4', type: 'lesson', verified_by_user: 1 }),
      ];
      mockQuery.mockReturnValue(memories.map(rowFromMemory));

      const stats = getMemoryStats('proj_1');
      expect(stats.total).toBe(4);
      expect(stats.byType.preference).toBe(1);
      expect(stats.byType.design_decision).toBe(2);
      expect(stats.byType.lesson).toBe(1);
      expect(stats.byType.project_arc).toBe(0);
      expect(stats.unverified).toBe(1);
    });

    it('无记忆时返回全 0', () => {
      mockQuery.mockReturnValue([]);
      const stats = getMemoryStats('proj_1');
      expect(stats.total).toBe(0);
      expect(stats.unverified).toBe(0);
    });
  });

  // ============ listMemories 测试 ============

  describe('listMemories', () => {
    it('projectId=null 只查跨项目记忆', () => {
      mockQuery.mockReturnValue([]);
      listMemories({ projectId: null });
      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain('project_id IS NULL');
    });

    it('verifiedOnly=true 添加过滤条件', () => {
      mockQuery.mockReturnValue([]);
      listMemories({ projectId: 'proj_1', verifiedOnly: true });
      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain('verified_by_user = 1');
    });

    it('keyword 同时匹配 content 和 tags', () => {
      mockQuery.mockReturnValue([]);
      listMemories({ keyword: '战斗' });
      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain('content LIKE ? OR tags LIKE ?');
    });
  });
});
