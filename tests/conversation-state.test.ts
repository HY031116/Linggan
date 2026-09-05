import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock 数据库服务：getOrCreateConversationById 透传 id 和 projectId
let autoCounter = 0;
let createCounter = 0;

vi.mock('../src/main/services/conversation.js', () => ({
  getOrCreateConversation: vi.fn((_projectId: string) => ({
    conversation: {
      id: `auto-conv-${++autoCounter}`,
      project_id: _projectId,
    },
    messages: [],
  })),
  getOrCreateConversationById: vi.fn((id: string, projectId: string) => ({
    conversation: { id, project_id: projectId },
    messages: [],
  })),
  createConversation: vi.fn(() => ({
    id: `created-conv-${++createCounter}`,
  })),
}));

// Mock logger 避免 pino 副作用
vi.mock('../src/utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

// Mock skill-registry 避免 DB 查询（句柄导出以便按用例重编程）
const mockGetConversationSkillIds = vi.fn(() => [] as string[]);
const mockGetDefaultAttachedSkillIds = vi.fn(() => [] as string[]);
vi.mock('../src/agents/skills/skill-registry.js', () => ({
  registerConvStateUpdater: vi.fn(),
  getDefaultAttachedSkillIds: () => mockGetDefaultAttachedSkillIds(),
  getConversationSkillIds: (conversationId: string) => mockGetConversationSkillIds(conversationId),
  resolveForConversation: vi.fn(() => []),
}));

import {
  getOrCreateConvState,
  createNewConvState,
  removeConversationState,
  removeProjectConversationStates,
  setConversationPermissionMode,
} from '../src/main/ipc/conversation-state.js';

const SYSTEM_PROMPT = { role: 'system' as const, content: 'You are a helpful assistant.' };

// 每个测试使用唯一 ID 避免状态污染
let idCounter = 0;
const uniqueConvId = () => `test-conv-${++idCounter}`;

beforeEach(() => {
  mockGetConversationSkillIds.mockReturnValue([]);
  mockGetDefaultAttachedSkillIds.mockReturnValue([]);
});

// ============================================================================
// getOrCreateConvState 不变式
// ============================================================================

describe('getOrCreateConvState', () => {
  it('新建对话状态默认 permissionMode = edit', () => {
    const state = getOrCreateConvState(uniqueConvId(), 'proj-1', SYSTEM_PROMPT);
    expect(state.permissionMode).toBe('edit');
  });

  it('新建对话状态 attachedDocIds 为空数组', () => {
    const state = getOrCreateConvState(uniqueConvId(), 'proj-1', SYSTEM_PROMPT);
    expect(state.attachedDocIds).toEqual([]);
    expect(state.attachedFilePaths).toEqual([]);
  });

  it('新建对话状态 guideState = null, guideMode = none', () => {
    const state = getOrCreateConvState(uniqueConvId(), 'proj-1', SYSTEM_PROMPT);
    expect(state.guideState).toBeNull();
    expect(state.guideMode).toBe('none');
  });

  it('新建对话状态 abortController = null', () => {
    const state = getOrCreateConvState(uniqueConvId(), 'proj-1', SYSTEM_PROMPT);
    expect(state.abortController).toBeNull();
  });

  it('新建对话状态 lastCreatedDocId = null, lastUpdatedDocIds 为空', () => {
    const state = getOrCreateConvState(uniqueConvId(), 'proj-1', SYSTEM_PROMPT);
    expect(state.lastCreatedDocId).toBeNull();
    expect(state.lastUpdatedDocIds).toEqual([]);
  });

  it('新建对话状态 messages 包含 system prompt', () => {
    const state = getOrCreateConvState(uniqueConvId(), 'proj-1', SYSTEM_PROMPT);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toEqual(SYSTEM_PROMPT);
  });

  it('重复调用返回同一实例（幂等）', () => {
    const id = uniqueConvId();
    const state1 = getOrCreateConvState(id, 'proj-1', SYSTEM_PROMPT);
    const state2 = getOrCreateConvState(id, 'proj-1', SYSTEM_PROMPT);
    expect(state1).toBe(state2);
  });

  it('projectId 正确传递到状态', () => {
    const state = getOrCreateConvState(uniqueConvId(), 'proj-42', SYSTEM_PROMPT);
    expect(state.projectId).toBe('proj-42');
  });

  it('拒绝把已有对话与另一个项目组合使用', () => {
    const id = uniqueConvId();
    getOrCreateConvState(id, 'proj-A', SYSTEM_PROMPT);
    expect(() => getOrCreateConvState(id, 'proj-B', SYSTEM_PROMPT)).toThrowError(
      expect.objectContaining({ code: 'PROJECT_MISMATCH' }),
    );
  });
});

describe('setConversationPermissionMode', () => {
  it('Edit 切到 Ask 时先取消在途请求并清空可写文档附件', () => {
    const state = getOrCreateConvState(uniqueConvId(), 'proj-1', SYSTEM_PROMPT);
    const controller = new AbortController();
    state.abortController = controller;
    state.attachedDocIds = ['doc-1'];
    state.attachedFilePaths = ['balance.xlsx'];

    setConversationPermissionMode(state, 'ask');

    expect(state.permissionMode).toBe('ask');
    expect(controller.signal.aborted).toBe(true);
    expect(state.abortController).toBeNull();
    expect(state.attachedDocIds).toEqual([]);
    expect(state.attachedFilePaths).toEqual(['balance.xlsx']);
  });
});

// ============================================================================
// createNewConvState 不变式
// ============================================================================

describe('createNewConvState', () => {
  it('新建对话状态默认 permissionMode = edit', () => {
    const state = createNewConvState('proj-1', SYSTEM_PROMPT);
    expect(state.permissionMode).toBe('edit');
  });

  it('新建对话状态包含 system prompt', () => {
    const state = createNewConvState('proj-1', SYSTEM_PROMPT);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toEqual(SYSTEM_PROMPT);
  });

  it('每次创建返回不同 conversationId', () => {
    const state1 = createNewConvState('proj-1', SYSTEM_PROMPT);
    const state2 = createNewConvState('proj-1', SYSTEM_PROMPT);
    expect(state1.conversationId).not.toBe(state2.conversationId);
  });
});

// ============================================================================
// removeConversationState 状态清理
// ============================================================================

describe('removeConversationState', () => {
  it('删除后重新获取会创建新实例', () => {
    const id = uniqueConvId();
    const state1 = getOrCreateConvState(id, 'proj-1', SYSTEM_PROMPT);
    removeConversationState(id);
    const state2 = getOrCreateConvState(id, 'proj-1', SYSTEM_PROMPT);
    expect(state1).not.toBe(state2);
  });

  it('删除不存在的对话状态不报错', () => {
    expect(() => removeConversationState('nonexistent-id')).not.toThrow();
  });

  it('删除时 abort 进行中的请求', () => {
    const id = uniqueConvId();
    const state = getOrCreateConvState(id, 'proj-1', SYSTEM_PROMPT);
    const abortController = new AbortController();
    const abortSpy = vi.spyOn(abortController, 'abort');
    state.abortController = abortController;

    removeConversationState(id);
    expect(abortSpy).toHaveBeenCalled();
  });

  it('删除没有 abortController 的状态不报错', () => {
    const id = uniqueConvId();
    const state = getOrCreateConvState(id, 'proj-1', SYSTEM_PROMPT);
    expect(state.abortController).toBeNull();
    expect(() => removeConversationState(id)).not.toThrow();
  });
});

// ============================================================================
// removeProjectConversationStates 状态清理
// ============================================================================

describe('removeProjectConversationStates', () => {
  it('删除项目下所有对话状态', () => {
    const id1 = uniqueConvId();
    const id2 = uniqueConvId();
    const state1 = getOrCreateConvState(id1, 'proj-A', SYSTEM_PROMPT);
    const state2 = getOrCreateConvState(id2, 'proj-A', SYSTEM_PROMPT);

    removeProjectConversationStates('proj-A');

    const state1New = getOrCreateConvState(id1, 'proj-A', SYSTEM_PROMPT);
    const state2New = getOrCreateConvState(id2, 'proj-A', SYSTEM_PROMPT);
    expect(state1).not.toBe(state1New);
    expect(state2).not.toBe(state2New);
  });

  it('只删除指定项目的状态，不影响其他项目', () => {
    const idA = uniqueConvId();
    const idB = uniqueConvId();
    getOrCreateConvState(idA, 'proj-A', SYSTEM_PROMPT);
    const stateB = getOrCreateConvState(idB, 'proj-B', SYSTEM_PROMPT);

    removeProjectConversationStates('proj-A');

    const stateBagain = getOrCreateConvState(idB, 'proj-B', SYSTEM_PROMPT);
    expect(stateB).toBe(stateBagain); // proj-B 的状态应该还在
  });

  it('删除时 abort 项目下所有进行中的请求', () => {
    const id1 = uniqueConvId();
    const id2 = uniqueConvId();
    const state1 = getOrCreateConvState(id1, 'proj-A', SYSTEM_PROMPT);
    const state2 = getOrCreateConvState(id2, 'proj-A', SYSTEM_PROMPT);

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const spy1 = vi.spyOn(ac1, 'abort');
    const spy2 = vi.spyOn(ac2, 'abort');
    state1.abortController = ac1;
    state2.abortController = ac2;

    removeProjectConversationStates('proj-A');
    expect(spy1).toHaveBeenCalled();
    expect(spy2).toHaveBeenCalled();
  });

  it('删除不存在的项目不报错', () => {
    expect(() => removeProjectConversationStates('nonexistent-proj')).not.toThrow();
  });
});

// ============================================================================
// activeSkillIds 恢复语义
//
// 历史 bug 伴随修复：getOrCreateConvState 原来无条件用默认挂接集初始化，
// 重启后用户手动挂载的技能（conversation_skills 表）会被默认集覆盖丢失。
// ============================================================================

describe('getOrCreateConvState — activeSkillIds 恢复', () => {
  it('恢复已有对话时以 DB conversation_skills 挂接集为准（跨重启保留手动挂接）', () => {
    mockGetConversationSkillIds.mockReturnValue(['user-mounted-skill']);

    const state = getOrCreateConvState(uniqueConvId(), 'proj-1', SYSTEM_PROMPT);

    expect(state.activeSkillIds).toEqual(['user-mounted-skill']);
  });

  it('DB 无挂接记录时播种默认挂接集（新建对话初始挂接语义）', () => {
    mockGetConversationSkillIds.mockReturnValue([]);
    mockGetDefaultAttachedSkillIds.mockReturnValue(['default-skill']);

    const state = getOrCreateConvState(uniqueConvId(), 'proj-1', SYSTEM_PROMPT);

    expect(state.activeSkillIds).toEqual(['default-skill']);
  });

  it('getConversationSkillIds 收到的是会话真实 ID', () => {
    const convId = uniqueConvId();
    getOrCreateConvState(convId, 'proj-1', SYSTEM_PROMPT);

    expect(mockGetConversationSkillIds).toHaveBeenCalledWith(convId);
  });
});

describe('createNewConvState — activeSkillIds 初始化', () => {
  it('新对话播种默认挂接集', () => {
    mockGetDefaultAttachedSkillIds.mockReturnValue(['default-skill']);

    const state = createNewConvState('proj-1', SYSTEM_PROMPT);

    expect(state.activeSkillIds).toEqual(['default-skill']);
  });
});
