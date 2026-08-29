import { describe, it, expect, vi, beforeEach } from 'vitest';

// ============ Mock ============

// Mock db（捕获 SQL 与参数）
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

// Mock document service
const { mockGetDocumentById, mockGetProjectDocuments, mockReadDocumentContent } = vi.hoisted(
  () => ({
    mockGetDocumentById: vi.fn(),
    mockGetProjectDocuments: vi.fn(),
    mockReadDocumentContent: vi.fn(),
  }),
);
vi.mock('../src/main/services/document.js', () => ({
  getDocumentById: mockGetDocumentById,
  getProjectDocuments: mockGetProjectDocuments,
  readDocumentContent: mockReadDocumentContent,
}));

// Mock id generator（可预测 ID）
vi.mock('../src/main/services/id.js', () => ({
  generateId: (prefix: string) => `${prefix}_test_id_${Math.random().toString(36).slice(2, 8)}`,
  default: (prefix: string) => `${prefix}_test_id`,
}));

// Mock logger
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// Mock LLM provider（用于 extractKeySettings 测试）
const { mockLlmChat } = vi.hoisted(() => ({ mockLlmChat: vi.fn() }));
vi.mock('../src/services/llm.js', () => ({
  getLLMProvider: () => ({ chat: mockLlmChat }),
  isAbortError: (e: unknown) => (e as { name?: string })?.name === 'AbortError',
}));

// fs/path 仍用真实模块，loadPrompt 读真实文件

import {
  upsertKeySetting,
  verifyKeySetting,
  rejectKeySetting,
  updateAndVerifyKeySetting,
  getKeySettingById,
  getProjectKeySettings,
  getKeySettingByConcept,
  removeKeySettingsByDoc,
  buildHardKeySettingsContext,
  diffKeySettingsOnDocumentUpdate,
  upsertSyncStatus,
  getSyncStatus,
  getProjectSyncStatuses,
  clearSyncStatus,
  scanExactConflicts,
  extractKeySettings,
} from '../src/services/key-settings.js';

// ============ Helpers ============

const makeSetting = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'ks_1',
  project_id: 'proj_1',
  key: '战斗类型',
  concept: 'combat_type',
  value: '实时动作',
  value_type: 'enum',
  unit: '',
  source_doc_id: 'doc_1',
  source_section: '3.1 战斗',
  source_quote: '战斗类型采用实时动作',
  verified_by_user: 0,
  verified_at: null,
  created_at: '2026-07-20 10:00:00',
  updated_at: '2026-07-20 10:00:00',
  ...overrides,
});

const makeDoc = (id: string, projectId = 'proj_1', title = `Doc ${id}`) => ({
  id,
  project_id: projectId,
  title,
  template_id: 'mini',
  file_path: `/p/${id}.md`,
  created_at: '2026-07-20 10:00:00',
  updated_at: '2026-07-20 10:00:00',
  word_count: 100,
});

beforeEach(() => {
  vi.clearAllMocks();
});

// ============ Tests ============

describe('upsertKeySetting', () => {
  it('新建候选：concept 不存在时执行 INSERT，verified_by_user=0', () => {
    // 调用顺序：getKeySettingByConcept → (INSERT) → getKeySettingById
    mockQueryOne.mockReturnValueOnce(null); // getKeySettingByConcept 返回不存在
    const inserted = makeSetting({ id: 'ks_new' });
    mockQueryOne.mockReturnValueOnce(inserted); // getKeySettingById

    const result = upsertKeySetting('proj_1', 'doc_1', {
      key: '战斗类型',
      concept: 'combat_type',
      value: '实时动作',
      value_type: 'enum',
      unit: '',
      source_section: '3.1',
      source_quote: '战斗类型采用实时动作',
    });

    expect(result).not.toBeNull();
    expect(result?.id).toBe('ks_new');
    // 验证 INSERT 调用
    const insertCall = mockRun.mock.calls.find(
      (call) => typeof call[0] === 'string' && call[0].includes('INSERT INTO key_settings'),
    );
    expect(insertCall).toBeDefined();
    // verified_by_user=0 是 SQL 字面量（非参数），检查 SQL 字符串
    expect(insertCall?.[0]).toContain(', 0, NULL');
  });

  it('更新候选：值变化时 UPDATE 并重置 verified 为 0', () => {
    const existing = makeSetting({
      id: 'ks_1',
      value: '回合制',
      verified_by_user: 1,
      verified_at: '2026-07-01 10:00:00',
    });
    const updated = makeSetting({ id: 'ks_1', value: '实时动作', verified_by_user: 0 });
    // 调用顺序：getKeySettingByConcept → (UPDATE) → getKeySettingById
    mockQueryOne.mockReturnValueOnce(existing);
    mockQueryOne.mockReturnValueOnce(updated);

    const result = upsertKeySetting('proj_1', 'doc_1', {
      key: '战斗类型',
      concept: 'combat_type',
      value: '实时动作',
      value_type: 'enum',
      unit: '',
      source_section: '3.1',
      source_quote: '战斗类型采用实时动作',
    });

    expect(result?.value).toBe('实时动作');
    const updateCall = mockRun.mock.calls.find(
      (call) => typeof call[0] === 'string' && call[0].includes('UPDATE key_settings'),
    );
    expect(updateCall).toBeDefined();
    // UPDATE SQL 应包含 verified_by_user = 0
    expect(updateCall?.[0]).toContain('verified_by_user = 0');
  });

  it('值未变化时保持原状（不重置 verified）', () => {
    const existing = makeSetting({
      id: 'ks_1',
      value: '实时动作',
      source_doc_id: 'doc_1',
      verified_by_user: 1,
      verified_at: '2026-07-01 10:00:00',
    });
    mockQueryOne.mockReturnValueOnce(existing); // getKeySettingByConcept

    const result = upsertKeySetting('proj_1', 'doc_1', {
      key: '战斗类型',
      concept: 'combat_type',
      value: '实时动作',
      value_type: 'enum',
      unit: '',
      source_section: '3.1',
      source_quote: '战斗类型采用实时动作',
    });

    expect(result?.id).toBe('ks_1');
    expect(result?.verified_by_user).toBe(1);
    // 不应触发任何 run 调用（无 INSERT/UPDATE）
    expect(mockRun).not.toHaveBeenCalled();
  });
});

describe('verifyKeySetting / rejectKeySetting / updateAndVerifyKeySetting', () => {
  it('verifyKeySetting：UPDATE verified_by_user=1', () => {
    mockQueryOne.mockReturnValueOnce(makeSetting({ verified_by_user: 1 }));
    verifyKeySetting('ks_1');
    const call = mockRun.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('verified_by_user = 1'),
    );
    expect(call).toBeDefined();
  });

  it('rejectKeySetting：删除候选，返回 true', () => {
    mockQueryOne.mockReturnValueOnce(makeSetting());
    const ok = rejectKeySetting('ks_1');
    expect(ok).toBe(true);
    const call = mockRun.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('DELETE FROM key_settings'),
    );
    expect(call).toBeDefined();
  });

  it('rejectKeySetting：候选不存在返回 false', () => {
    mockQueryOne.mockReturnValueOnce(null);
    expect(rejectKeySetting('missing')).toBe(false);
  });

  it('updateAndVerifyKeySetting：可修改 value 并 verify', () => {
    // 调用顺序：getKeySettingById → (UPDATE) → getKeySettingById
    mockQueryOne.mockReturnValueOnce(makeSetting({ value: 'old' }));
    mockQueryOne.mockReturnValueOnce(
      makeSetting({ value: 'new', value_type: 'formula', verified_by_user: 1 }),
    );
    const result = updateAndVerifyKeySetting('ks_1', {
      value: 'new',
      value_type: 'formula',
    });
    expect(result?.value).toBe('new');
    expect(result?.value_type).toBe('formula');
    const call = mockRun.mock.calls[0];
    expect(call[0]).toContain('value = ?');
    expect(call[0]).toContain('value_type = ?');
    expect(call[0]).toContain('verified_by_user = 1');
  });
});

describe('getProjectKeySettings', () => {
  it('verifiedOnly=true 时拼接 verified_by_user = 1 条件', () => {
    mockQuery.mockReturnValueOnce([]);
    getProjectKeySettings('proj_1', { verifiedOnly: true });
    const sql = String(mockQuery.mock.calls[0][0]);
    expect(sql).toContain('verified_by_user = 1');
  });

  it('sourceDocId 过滤时拼接 source_doc_id = ?', () => {
    mockQuery.mockReturnValueOnce([]);
    getProjectKeySettings('proj_1', { sourceDocId: 'doc_1' });
    const sql = String(mockQuery.mock.calls[0][0]);
    expect(sql).toContain('source_doc_id = ?');
  });

  it('无过滤时仅 project_id 条件', () => {
    mockQuery.mockReturnValueOnce([]);
    getProjectKeySettings('proj_1');
    const sql = String(mockQuery.mock.calls[0][0]);
    expect(sql).toContain('project_id = ?');
    expect(sql).not.toContain('verified_by_user');
    expect(sql).not.toContain('source_doc_id');
  });
});

describe('removeKeySettingsByDoc', () => {
  it('文档有关联候选时执行 DELETE 并返回数量', () => {
    mockQuery.mockReturnValueOnce([{ id: 'ks_1' }, { id: 'ks_2' }]);
    const n = removeKeySettingsByDoc('doc_1');
    expect(n).toBe(2);
    const call = mockRun.mock.calls[0];
    expect(call[0]).toContain('DELETE FROM key_settings WHERE source_doc_id = ?');
  });

  it('文档无关联候选时返回 0，不触发 DELETE', () => {
    mockQuery.mockReturnValueOnce([]);
    const n = removeKeySettingsByDoc('doc_1');
    expect(n).toBe(0);
    expect(mockRun).not.toHaveBeenCalled();
  });
});

describe('buildHardKeySettingsContext', () => {
  it('无 verified 设定时返回空字符串', () => {
    mockQuery.mockReturnValueOnce([]); // getProjectKeySettings(verifiedOnly:true)
    const result = buildHardKeySettingsContext('proj_1');
    expect(result).toBe('');
  });

  it('排除 source_doc_id 在 excludeDocIds 中的设定', () => {
    // 调用顺序：getProjectKeySettings(verifiedOnly:true) → getProjectDocuments
    mockQuery.mockReturnValueOnce([
      makeSetting({ id: 'ks_1', concept: 'a', source_doc_id: 'doc_1', verified_by_user: 1 }),
      makeSetting({ id: 'ks_2', concept: 'b', source_doc_id: 'doc_2', verified_by_user: 1 }),
    ]);
    mockGetProjectDocuments.mockReturnValueOnce([makeDoc('doc_1'), makeDoc('doc_2')]);

    const result = buildHardKeySettingsContext('proj_1', ['doc_1']);
    expect(result).toContain('## 项目硬性数值约束');
    expect(result).not.toContain('[a]');
    expect(result).toContain('[b]');
  });

  it('包含来源文档标题', () => {
    mockQuery.mockReturnValueOnce([
      makeSetting({
        id: 'ks_1',
        concept: 'combat_type',
        key: '战斗类型',
        value: '实时动作',
        source_doc_id: 'doc_1',
        verified_by_user: 1,
      }),
    ]);
    mockGetProjectDocuments.mockReturnValueOnce([makeDoc('doc_1', 'proj_1', '主战斗 GDD')]);

    const result = buildHardKeySettingsContext('proj_1');
    expect(result).toContain('战斗类型 [combat_type] = 实时动作');
    expect(result).toContain('主战斗 GDD');
  });

  it('包含"必须原样使用"硬约束措辞', () => {
    mockQuery.mockReturnValueOnce([
      makeSetting({ id: 'ks_1', verified_by_user: 1, source_doc_id: 'doc_1' }),
    ]);
    mockGetProjectDocuments.mockReturnValueOnce([makeDoc('doc_1')]);

    const result = buildHardKeySettingsContext('proj_1');
    expect(result).toContain('必须原样使用');
  });

  it('长度超限时截断并列出 skipped concepts', () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      makeSetting({
        id: `ks_${i}`,
        concept: `concept_${i}`,
        key: `设定_${i}`,
        value: `value_${i}_with_some_padding_text`,
        source_doc_id: 'doc_1',
        verified_by_user: 1,
      }),
    );
    mockQuery.mockReturnValueOnce(many);
    mockGetProjectDocuments.mockReturnValueOnce([makeDoc('doc_1')]);

    const result = buildHardKeySettingsContext('proj_1', [], 500);
    expect(result.length).toBeLessThanOrEqual(800);
    expect(result).toContain('另有');
    expect(result).toContain('未列出');
  });
});

describe('diffKeySettingsOnDocumentUpdate', () => {
  it('旧值存在新值消失 → 标记变化并打子文档 sync 标记', () => {
    mockGetDocumentById.mockReturnValueOnce(makeDoc('doc_main', 'proj_1', '主文档'));
    // 调用顺序：getProjectKeySettings(sourceDocId=doc_main) → getProjectDocuments → upsertSyncStatus 内 getSyncStatus
    mockQuery.mockReturnValueOnce([
      makeSetting({
        id: 'ks_1',
        concept: 'damage_formula',
        value: 'atk * 1.5',
        source_doc_id: 'doc_main',
      }),
    ]);
    mockGetProjectDocuments.mockReturnValueOnce([makeDoc('doc_main'), makeDoc('doc_sub')]);
    // upsertSyncStatus 内 getSyncStatus（queryOne 返回 null = 不存在）
    mockQueryOne.mockReturnValueOnce(null);

    const oldContent = '伤害公式采用 atk * 1.5';
    const newContent = '伤害公式采用 atk * 2.0';

    const changes = diffKeySettingsOnDocumentUpdate('doc_main', oldContent, newContent);

    expect(changes).toHaveLength(1);
    expect(changes[0].concept).toBe('damage_formula');
    expect(changes[0].old_value).toBe('atk * 1.5');
    expect(changes[0].new_value).toBe(''); // 待下次提取填充
    // 应为 doc_sub 写 sync status（INSERT）
    const insertCall = mockRun.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('INSERT INTO document_sync_status'),
    );
    expect(insertCall).toBeDefined();
    expect(insertCall?.[1]).toContain('doc_sub');
  });

  it('值未变化时返回空数组且不写 sync_status', () => {
    mockGetDocumentById.mockReturnValueOnce(makeDoc('doc_main'));
    mockQuery.mockReturnValueOnce([makeSetting({ value: 'atk * 1.5', source_doc_id: 'doc_main' })]);
    mockGetProjectDocuments.mockReturnValueOnce([makeDoc('doc_main'), makeDoc('doc_sub')]);

    const changes = diffKeySettingsOnDocumentUpdate(
      'doc_main',
      '公式 atk * 1.5',
      '公式 atk * 1.5（未变）',
    );

    expect(changes).toEqual([]);
    const insertCall = mockRun.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('document_sync_status'),
    );
    expect(insertCall).toBeUndefined();
  });

  it('文档无 key_settings 时直接返回空数组', () => {
    mockGetDocumentById.mockReturnValueOnce(makeDoc('doc_main'));
    mockQuery.mockReturnValueOnce([]); // 无 key_settings

    const changes = diffKeySettingsOnDocumentUpdate('doc_main', 'old', 'new');
    expect(changes).toEqual([]);
  });
});

describe('upsertSyncStatus', () => {
  it('已有 pending_changes 时合并去重（按 concept）', () => {
    // 调用顺序：getSyncStatus → (UPDATE) → getSyncStatus
    mockQueryOne.mockReturnValueOnce({
      doc_id: 'doc_sub',
      project_id: 'proj_1',
      pending_changes: JSON.stringify([
        {
          concept: 'damage_formula',
          key: '伤害公式',
          old_value: 'atk * 1.5',
          new_value: '',
          source_doc_id: 'doc_main',
          source_doc_title: '主文档',
        },
        {
          concept: 'max_hp',
          key: '最大生命',
          old_value: '1000',
          new_value: '',
          source_doc_id: 'doc_main',
          source_doc_title: '主文档',
        },
      ]),
      pending_since: '2026-07-01 10:00:00',
    });
    // 第二次 getSyncStatus 返回合并后状态（内容不重要，仅用于返回值）
    mockQueryOne.mockReturnValueOnce({
      doc_id: 'doc_sub',
      project_id: 'proj_1',
      pending_changes: '[]',
      pending_since: '2026-07-01 10:00:00',
    });

    upsertSyncStatus('doc_sub', 'proj_1', [
      {
        concept: 'damage_formula',
        key: '伤害公式',
        old_value: 'atk * 1.5',
        new_value: 'atk * 2.0',
        source_doc_id: 'doc_main',
        source_doc_title: '主文档',
      },
    ]);

    // 应执行 UPDATE（已存在）
    const updateCall = mockRun.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('UPDATE document_sync_status'),
    );
    expect(updateCall).toBeDefined();
    // 合并后应包含 2 项（damage_formula 被覆盖，max_hp 保留）
    const saved = JSON.parse(String(updateCall?.[1][0]));
    expect(saved).toHaveLength(2);
    const concepts = saved.map((c: { concept: string }) => c.concept);
    expect(concepts).toContain('damage_formula');
    expect(concepts).toContain('max_hp');
    const damageChange = saved.find((c: { concept: string }) => c.concept === 'damage_formula');
    expect(damageChange.new_value).toBe('atk * 2.0');
  });

  it('changes 为空时返回 null 不写库', () => {
    const result = upsertSyncStatus('doc_sub', 'proj_1', []);
    expect(result).toBeNull();
    expect(mockRun).not.toHaveBeenCalled();
  });
});

describe('getSyncStatus / clearSyncStatus / getProjectSyncStatuses', () => {
  it('getSyncStatus：解析 JSON 返回 PendingChange 数组', () => {
    mockQueryOne.mockReturnValueOnce({
      doc_id: 'doc_sub',
      project_id: 'proj_1',
      pending_changes: JSON.stringify([
        {
          concept: 'c1',
          key: 'k1',
          old_value: 'a',
          new_value: 'b',
          source_doc_id: 'd1',
          source_doc_title: 'D1',
        },
      ]),
      pending_since: '2026-07-01 10:00:00',
    });
    const result = getSyncStatus('doc_sub');
    expect(result?.pending_changes).toHaveLength(1);
    expect(result?.pending_changes[0].concept).toBe('c1');
  });

  it('getSyncStatus：损坏的 JSON 降级为空数组', () => {
    mockQueryOne.mockReturnValueOnce({
      doc_id: 'doc_sub',
      project_id: 'proj_1',
      pending_changes: 'not-json',
      pending_since: '2026-07-01 10:00:00',
    });
    const result = getSyncStatus('doc_sub');
    expect(result?.pending_changes).toEqual([]);
  });

  it('clearSyncStatus：不存在时返回 false', () => {
    mockQueryOne.mockReturnValueOnce(null);
    expect(clearSyncStatus('doc_missing')).toBe(false);
  });

  it('clearSyncStatus：存在时执行 DELETE 返回 true', () => {
    mockQueryOne.mockReturnValueOnce({ doc_id: 'doc_sub' });
    expect(clearSyncStatus('doc_sub')).toBe(true);
    expect(mockRun).toHaveBeenCalledWith('DELETE FROM document_sync_status WHERE doc_id = ?', [
      'doc_sub',
    ]);
  });

  it('getProjectSyncStatuses：返回数组', () => {
    mockQuery.mockReturnValueOnce([
      {
        doc_id: 'doc_a',
        project_id: 'proj_1',
        pending_changes: '[]',
        pending_since: '2026-07-01 10:00:00',
      },
    ]);
    const result = getProjectSyncStatuses('proj_1');
    expect(result).toHaveLength(1);
    expect(result[0].doc_id).toBe('doc_a');
  });
});

describe('scanExactConflicts', () => {
  it('新文档精确包含 value 时无冲突', () => {
    mockQuery.mockReturnValueOnce([
      makeSetting({
        concept: 'damage_formula',
        value: 'atk * 1.5',
        value_type: 'formula',
        source_doc_id: 'doc_main',
        verified_by_user: 1,
      }),
    ]);
    const newContent = '子文档沿用 atk * 1.5 公式';
    const conflicts = scanExactConflicts('proj_1', newContent);
    expect(conflicts).toEqual([]);
  });

  it('数字/公式漂移时检出冲突（如 1.5 → 1.3）', () => {
    mockQuery.mockReturnValueOnce([
      makeSetting({
        concept: 'damage_multiplier',
        value: 'atk * 1.5',
        value_type: 'formula',
        source_doc_id: 'doc_main',
        verified_by_user: 1,
      }),
    ]);
    const newContent = '子文档中 atk * 1.3 的伤害公式';
    const conflicts = scanExactConflicts('proj_1', newContent);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].expected_value).toBe('atk * 1.5');
    expect(conflicts[0].found_in_new_content).toBe('atk * 1.3');
    expect(conflicts[0].context_snippet).toContain('atk * 1.3');
  });

  it('排除 excludeDocIds 中的设定来源', () => {
    mockQuery.mockReturnValueOnce([
      makeSetting({
        concept: 'c1',
        value: 'atk * 1.5',
        value_type: 'formula',
        source_doc_id: 'doc_main',
        verified_by_user: 1,
      }),
    ]);
    const conflicts = scanExactConflicts('proj_1', 'atk * 1.3', ['doc_main']);
    expect(conflicts).toEqual([]);
  });

  it('仅未 verified 的设定不参与扫描', () => {
    // verifiedOnly=true 时 SQL 过滤 verified_by_user=1，未审核的设定不应被返回
    // 因此 mock 返回空数组模拟"未审核设定被过滤掉"
    mockQuery.mockReturnValueOnce([]);
    const conflicts = scanExactConflicts('proj_1', 'atk * 1.3');
    expect(conflicts).toEqual([]);
  });

  it('enum/string 类型的 value 不做形状正则扫描（仅 include 检测）', () => {
    mockQuery.mockReturnValueOnce([
      makeSetting({
        concept: 'combat_type',
        value: '实时动作',
        value_type: 'enum',
        source_doc_id: 'doc_main',
        verified_by_user: 1,
      }),
    ]);
    // 不包含"实时动作"但也不应触发近似检测
    const conflicts = scanExactConflicts('proj_1', '回合制战斗');
    expect(conflicts).toEqual([]);
  });
});

describe('extractKeySettings', () => {
  it('LLM 返回合法 JSON 时 UPSERT 入库并返回候选列表', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc('doc_1'));
    mockReadDocumentContent.mockReturnValue('文档内容：战斗类型=实时动作');
    mockLlmChat.mockResolvedValue({
      content: JSON.stringify({
        settings: [
          {
            key: '战斗类型',
            concept: 'combat_type',
            value: '实时动作',
            value_type: 'enum',
            unit: '',
            source_section: '3.1',
            source_quote: '战斗类型采用实时动作',
          },
        ],
      }),
    });
    // upsertKeySetting 调用顺序：getKeySettingByConcept → (INSERT) → getKeySettingById
    mockQueryOne.mockReturnValueOnce(null); // getKeySettingByConcept 不存在
    mockQueryOne.mockReturnValueOnce(makeSetting({ id: 'ks_new', verified_by_user: 0 })); // getKeySettingById

    const result = await extractKeySettings('doc_1');
    expect(result).toHaveLength(1);
    // 应触发 INSERT
    const insertCall = mockRun.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('INSERT INTO key_settings'),
    );
    expect(insertCall).toBeDefined();
  });

  it('文档不存在时返回空数组', async () => {
    mockGetDocumentById.mockReturnValue(null);
    const result = await extractKeySettings('missing');
    expect(result).toEqual([]);
  });

  it('文档内容为空时跳过提取', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc('doc_1'));
    mockReadDocumentContent.mockReturnValue('');
    const result = await extractKeySettings('doc_1');
    expect(result).toEqual([]);
    expect(mockLlmChat).not.toHaveBeenCalled();
  });

  it('LLM 返回损坏 JSON 时返回空数组', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc('doc_1'));
    mockReadDocumentContent.mockReturnValue('内容');
    mockLlmChat.mockResolvedValue({ content: 'not-json' });

    const result = await extractKeySettings('doc_1');
    expect(result).toEqual([]);
  });

  it('过滤缺关键字段的候选项（key/concept/value 任一为空）', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc('doc_1'));
    mockReadDocumentContent.mockReturnValue('内容');
    mockLlmChat.mockResolvedValue({
      content: JSON.stringify({
        settings: [
          {
            key: '',
            concept: 'c1',
            value: 'v1',
            value_type: 'string',
            unit: '',
            source_section: '',
            source_quote: '',
          },
          {
            key: 'k2',
            concept: '',
            value: 'v2',
            value_type: 'string',
            unit: '',
            source_section: '',
            source_quote: '',
          },
          {
            key: 'k3',
            concept: 'c3',
            value: '',
            value_type: 'string',
            unit: '',
            source_section: '',
            source_quote: '',
          },
          {
            key: 'k4',
            concept: 'c4',
            value: 'v4',
            value_type: 'string',
            unit: '',
            source_section: '',
            source_quote: '',
          },
        ],
      }),
    });
    // 仅 k4 合法 → UPSERT 一次：getKeySettingByConcept(null) → getKeySettingById
    mockQueryOne.mockReturnValueOnce(null);
    mockQueryOne.mockReturnValueOnce(makeSetting({ id: 'ks_4', concept: 'c4' }));

    const result = await extractKeySettings('doc_1');
    expect(result).toHaveLength(1);
    expect(result[0].concept).toBe('c4');
  });

  it('无效 value_type 降级为 string', async () => {
    mockGetDocumentById.mockReturnValue(makeDoc('doc_1'));
    mockReadDocumentContent.mockReturnValue('内容');
    mockLlmChat.mockResolvedValue({
      content: JSON.stringify({
        settings: [
          {
            key: 'k',
            concept: 'c',
            value: 'v',
            value_type: 'invalid_type',
            unit: '',
            source_section: '',
            source_quote: '',
          },
        ],
      }),
    });
    mockQueryOne.mockReturnValueOnce(null);
    mockQueryOne.mockReturnValueOnce(makeSetting({ value_type: 'string' as const }));

    const result = await extractKeySettings('doc_1');
    expect(result[0].value_type).toBe('string');
  });
});

describe('getKeySettingByConcept / getKeySettingById', () => {
  it('getKeySettingByConcept：用 project_id + concept 查询', () => {
    mockQueryOne.mockReturnValueOnce(makeSetting({ concept: 'combat_type' }));
    const result = getKeySettingByConcept('proj_1', 'combat_type');
    expect(result?.concept).toBe('combat_type');
    const [sql, params] = mockQueryOne.mock.calls[0];
    expect(sql).toContain('project_id = ?');
    expect(sql).toContain('concept = ?');
    expect(params).toEqual(['proj_1', 'combat_type']);
  });

  it('getKeySettingById：不存在时返回 null', () => {
    mockQueryOne.mockReturnValueOnce(null);
    expect(getKeySettingById('missing')).toBeNull();
  });
});
