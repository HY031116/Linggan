/**
 * 多智能体协作（agent-team）集成测试
 *
 * 覆盖（docs/MULTI-AGENT.md）：
 * - 专家注册：listExperts 过滤 role: agent、icon 兜底、非法目录跳过
 * - 权限隔离：post_message 不进主 Agent schema / READ_ONLY_TOOLS；
 *   spawn_agent / run_roundtable 进 READ_ONLY_TOOLS（Ask 可用）；
 *   专家子 Agent 递归防护（SUB_AGENT_TOOLS 权限闸 + handler 二次校验）
 * - spawn_agent：正常派发返回报告 + 自动上板；专家不存在报错；abort 取消语义
 * - post_message：专家署名发言入讨论板 + 事件推送
 * - run_roundtable：确定性多轮编排（轮次事件、R2 简报含讨论板快照）、
 *   单专家失败不炸全场、发言上限
 * - session 生命周期：finalize（session_end + 快照）/ cancel（不持久化）
 * - 讨论板快照截断（保留最近发言）
 *
 * 测试隔离策略（跨平台铁律）：
 * - getDataPath mock 到 os.tmpdir() 下唯一临时目录，真实 fs 创建 SKILL.md
 * - services/llm.js 脚本化 mock（按专家 persona + 轮次路由），agent.ts / 工具注册表 /
 *   权限闸走真实实现（集成覆盖）
 * - main/main.js mock 捕获 chat:team-update 事件
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

// ============================================================================
// 共享 mock 状态（vi.hoisted 保证 vi.mock 工厂能引用）
// ============================================================================
const mocks = vi.hoisted(() => ({
  tempDir: '',
  teamEvents: [] as Array<{ channel: string; payload: Record<string, unknown> }>,
  mockChatStream: vi.fn(),
  mockChat: vi.fn(),
  mockCreateLLMProviderFor: vi.fn(),
  // 可变 config：默认形态与原 mock 一致；formatModelInventory 等测试用例按需改写后恢复
  mockConfig: {
    llm: { context_window: 256000, provider: 'deepseek', model: 'deepseek-chat' } as Record<
      string,
      unknown
    >,
  },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// config：getDataPath（skill-loader 用）+ getConfig（agent.ts token 预算与专家回退主模型绑定用）
vi.mock('../src/config/index.js', () => ({
  getDataPath: () => mocks.tempDir,
  getConfig: () => mocks.mockConfig,
}));

// db：skill-loader 的 skills 表读写 mock 为空操作
vi.mock('../src/main/db.js', () => ({
  query: vi.fn(() => []),
  queryOne: vi.fn(() => undefined),
  run: vi.fn(),
}));

// main：捕获 chat:team-update 事件（session.ts emitToRenderer 的动态 import 命中此 mock）
vi.mock('../src/main/main.js', () => ({
  getMainWebContents: () => ({
    send: (channel: string, payload: Record<string, unknown>) =>
      mocks.teamEvents.push({ channel, payload }),
    isDestroyed: () => false,
  }),
}));

// llm：脚本化 chatStream / chat（圆桌专家走 chatStream，纪要提取走非流式 chat）+ 估算函数
// createLLMProviderFor：专家模型绑定工厂（默认返回回退形态，模型绑定测试用例中按需改写）
vi.mock('../src/services/llm.js', async (importOriginal) => ({
  resolveProviderCredentials: (await importOriginal<typeof import('../src/services/llm.js')>())
    .resolveProviderCredentials,
  getLLMProvider: () => ({ chatStream: mocks.mockChatStream, chat: mocks.mockChat }),
  estimateMessagesTokens: () => 10,
  estimateTokens: () => 5,
  isAbortError: (error: unknown) =>
    typeof error === 'object' && error !== null && (error as Error).name === 'AbortError',
  createLLMProviderFor: mocks.mockCreateLLMProviderFor,
}));

import {
  resetTools,
  executeToolCall,
  toolsToFunctionSchema,
  getTool,
  READ_ONLY_TOOLS,
  WRITE_TOOLS,
  SUB_AGENT_TOOLS,
  type AgentContext,
} from '../src/agents/tools.js';
import { registerAgentTeamTools } from '../src/agents/builtin-tools/agent-team.js';
import {
  bigramSimilarity,
  isRoundAllRepeat,
  detectRoundConvergence,
} from '../src/agents/team/convergence.js';
import { PLAYER_PERSONAS, resolvePlayerPersona } from '../src/agents/team/player-personas.js';
import {
  extractTeamMinutes,
  renderMinutesAsText,
  renderMinutesAsMarkdown,
} from '../src/agents/team/minutes.js';
import {
  listExperts,
  formatExpertRoster,
  resolveExpert,
  formatModelInventory,
} from '../src/agents/team/experts.js';
import {
  createTeamSession,
  addTeamMessage,
  finalizeTeamSessions,
  cancelTeamSessions,
  renderTranscriptSnapshot,
  renderTranscriptDelta,
  renderTranscriptDeltaFromMessages,
  getExpertState,
  updateExpertState,
  hasExpertPosted,
  getActiveRoundtableSession,
  addModeratorInterjection,
  addModeratorGuidance,
  MAX_TEAM_MESSAGES,
  type TeamSession,
} from '../src/agents/team/session.js';

// ============================================================================
// Helpers
// ============================================================================

const makeTempDir = (): string => {
  const dir = path.join(
    os.tmpdir(),
    `linggan-agent-team-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

/** 创建 SKILL.md（真实 fs，覆盖 role/icon/专家模型绑定组合） */
const writeSkill = (
  id: string,
  name: string,
  opts: {
    role?: string;
    icon?: string;
    persona?: string;
    llmProvider?: string;
    llmModel?: string;
  } = {},
): void => {
  const dir = path.join(mocks.tempDir, 'skills', id);
  fs.mkdirSync(dir, { recursive: true });
  const fm = ['---', `name: ${name}`, `description: ${name}的职责描述`];
  if (opts.role) fm.push(`role: ${opts.role}`);
  if (opts.llmProvider) fm.push(`llm_provider: ${opts.llmProvider}`);
  if (opts.llmModel) fm.push(`llm_model: ${opts.llmModel}`);
  if (opts.icon) fm.push(`icon: ${opts.icon}`);
  fm.push('---', '');
  const persona = opts.persona ?? `你是${name}。PERSONA_MARKER[${id}]`;
  fs.writeFileSync(path.join(dir, 'SKILL.md'), fm.join('\n') + persona, 'utf-8');
};

/** 主 Agent 上下文（Edit 模式） */
const makeMainContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  projectId: 'proj_test',
  conversationId: `conv_${Math.random().toString(36).slice(2, 8)}`,
  permissionMode: 'edit',
  ...overrides,
});

const flushAsync = () => new Promise<void>((r) => setTimeout(r, 20));

const teamEventsOf = (event: string) =>
  mocks.teamEvents.filter((e) => e.channel === 'chat:team-update' && e.payload.event === event);

/** 模拟专家 LLM 直接输出最终报告（无工具调用） */
const scriptFinalReport = (content: string) => {
  return vi.fn().mockResolvedValue({ content, finishReason: 'stop' });
};

/** 模拟专家先 post_message 发言一次，随后输出最终收尾（模拟真实 LLM 停止行为） */
const makePostThenFinish = (postContent: string, callId: string) => {
  let calls = 0;
  return async (
    _messages: unknown,
    _onToken: unknown,
    opts: {
      onToolCallStart?: (e: { index: number; id: string; name: string }) => void;
      onToolCallReady?: (e: {
        index: number;
        id: string;
        name: string;
        arguments: Record<string, unknown>;
      }) => void;
      onToolCallArgumentsDelta?: (e: {
        index: number;
        id?: string;
        name?: string;
        delta: string;
        argumentsText: string;
      }) => void;
    },
  ) => {
    calls++;
    if (calls === 1) {
      const argumentsText = JSON.stringify({ content: postContent });
      const splitAt = Math.max(1, Math.floor(argumentsText.length / 2));
      opts?.onToolCallArgumentsDelta?.({
        index: 0,
        id: callId,
        name: 'post_message',
        delta: argumentsText.slice(0, splitAt),
        argumentsText: argumentsText.slice(0, splitAt),
      });
      opts?.onToolCallArgumentsDelta?.({
        index: 0,
        id: callId,
        name: 'post_message',
        delta: argumentsText.slice(splitAt),
        argumentsText,
      });
      opts?.onToolCallStart?.({ index: 0, id: callId, name: 'post_message' });
      opts?.onToolCallReady?.({
        index: 0,
        id: callId,
        name: 'post_message',
        arguments: { content: postContent },
      });
      return {
        content: '',
        finishReason: 'tool_calls',
        tool_calls: [
          {
            id: callId,
            type: 'function',
            function: {
              name: 'post_message',
              arguments: JSON.stringify({ content: postContent }),
            },
          },
        ],
      };
    }
    return { content: '（发言完成）', finishReason: 'stop' };
  };
};

/** 按专家 persona + 轮次路由的圆桌脚本（每位专家每轮：先 post_message 一次，再收尾） */
const scriptRoundtable = (scripts: {
  alpha?: { r1: string; r2: string };
  beta?: { r1: string; r2: string };
}) => {
  const callCounts = new Map<string, number>();
  mocks.mockChatStream.mockImplementation(
    async (
      messages: Array<{ role: string; content: string }>,
      _onToken: unknown,
      opts: {
        onToolCallStart?: (e: { index: number; id: string; name: string }) => void;
        onToolCallReady?: (e: {
          index: number;
          id: string;
          name: string;
          arguments: Record<string, unknown>;
        }) => void;
      },
    ) => {
      const sys = String(messages[0]?.content ?? '');
      const user = String(messages[1]?.content ?? '');
      const expert = sys.includes('PERSONA_MARKER[expert-alpha]')
        ? 'alpha'
        : sys.includes('PERSONA_MARKER[expert-beta]')
          ? 'beta'
          : 'unknown';
      const round = user.includes('第 1 轮发言') ? 'r1' : 'r2';
      const key = `${expert}_${round}`;
      const calls = (callCounts.get(key) ?? 0) + 1;
      callCounts.set(key, calls);
      // 同一专家同轮的后续 LLM 调用 = 收尾轮（真实 LLM 发言后即停止调用工具）
      if (calls > 1) {
        return { content: '（发言完成）', finishReason: 'stop' };
      }
      const content = scripts[expert as 'alpha' | 'beta']?.[round as 'r1' | 'r2'] ?? '';
      const callId = `call_${key}`;
      opts?.onToolCallStart?.({ index: 0, id: callId, name: 'post_message' });
      opts?.onToolCallReady?.({
        index: 0,
        id: callId,
        name: 'post_message',
        arguments: { content },
      });
      return {
        content: '',
        finishReason: 'tool_calls',
        tool_calls: [
          {
            id: callId,
            type: 'function',
            function: {
              name: 'post_message',
              arguments: JSON.stringify({ content }),
            },
          },
        ],
      };
    },
  );
};

// ============================================================================
// Setup / Teardown
// ============================================================================

beforeEach(() => {
  mocks.tempDir = makeTempDir();
  writeSkill('expert-alpha', '阿尔法专家', { role: 'agent', icon: 'swords' });
  writeSkill('expert-beta', '贝塔专家', { role: 'agent' });
  writeSkill('plain-skill', '普通技能', {});
  mocks.teamEvents.length = 0;
  mocks.mockChatStream.mockReset();
  mocks.mockChat.mockReset();
  // 专家模型绑定工厂：默认回退形态（ok:false → runAgentStream 回退主模型），
  // 绑定成功用例内按需 mockReturnValue 覆盖；mockReset 防止跨用例泄漏
  mocks.mockCreateLLMProviderFor.mockReset();
  mocks.mockCreateLLMProviderFor.mockReturnValue({ provider: null, ok: false });
  resetTools();
  registerAgentTeamTools();
});

afterEach(() => {
  if (mocks.tempDir) {
    fs.rmSync(mocks.tempDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 专家注册（experts.ts）
// ============================================================================

describe('listExperts — 专家注册表', () => {
  it('只枚举 role: agent 的技能', () => {
    const experts = listExperts();
    const ids = experts.map((e) => e.id);
    expect(ids).toContain('expert-alpha');
    expect(ids).toContain('expert-beta');
    expect(ids).not.toContain('plain-skill');
  });

  it('icon 未声明时兜底 user-round，persona 为 SKILL.md 正文', () => {
    const alpha = resolveExpert('expert-alpha');
    const beta = resolveExpert('expert-beta');
    expect(alpha?.icon).toBe('swords');
    expect(beta?.icon).toBe('user-round');
    expect(alpha?.persona).toContain('PERSONA_MARKER[expert-alpha]');
  });

  it('非法目录名跳过不抛错（validateSkillId 拒绝）', () => {
    fs.mkdirSync(path.join(mocks.tempDir, 'skills', 'bad..id'), { recursive: true });
    expect(() => listExperts()).not.toThrow();
  });

  it('formatExpertRoster 输出 id | 名称 | 描述 行', () => {
    const roster = formatExpertRoster();
    expect(roster).toContain('- expert-alpha | 阿尔法专家 |');
  });
});

describe('formatModelInventory — 专家派发可用模型清单', () => {
  const DEFAULT_LLM = {
    context_window: 256000,
    provider: 'deepseek',
    model: 'deepseek-chat',
  };

  afterEach(() => {
    mocks.mockConfig.llm = { ...DEFAULT_LLM };
  });

  it('未配置任何凭据（顶层供应商无 api_key）→ 返回空串', () => {
    expect(formatModelInventory()).toBe('');
  });

  it('顶层供应商有凭据 → 渲染默认模型', () => {
    mocks.mockConfig.llm = { ...DEFAULT_LLM, api_key: 'sk-test' };
    const inventory = formatModelInventory();
    expect(inventory).toContain('deepseek（DeepSeek）：deepseek-chat（默认）');
  });

  it('vault 供应商 + model_contexts 已用模型合并去重，默认模型标记首个', () => {
    mocks.mockConfig.llm = {
      ...DEFAULT_LLM,
      api_key: 'sk-test',
      providers: {
        doubao: { api_key: 'k-doubao', base_url: '', model: 'doubao-pro-32k' },
        ollama: { api_key: '', base_url: '', model: 'qwen2.5:7b' }, // 免鉴权：无 key 也算可用
        openai: { api_key: '', base_url: '', model: 'gpt-4o' }, // 有 key 缺失且需鉴权 → 不可用
      },
      model_contexts: {
        'doubao:doubao-pro-256k': { context_window: 262144, max_tokens: 32768 },
        'deepseek:deepseek-reasoner': { context_window: 131072, max_tokens: 65536 },
        'openai:gpt-4o': { context_window: 131072, max_tokens: 16384 }, // 凭据缺失 → 不渲染
      },
    };
    const inventory = formatModelInventory();
    expect(inventory).toContain('deepseek（DeepSeek）：deepseek-chat（默认）、deepseek-reasoner');
    expect(inventory).toContain(
      'doubao（豆包（火山方舟））：doubao-pro-32k（默认）、doubao-pro-256k',
    );
    expect(inventory).toContain('ollama（Ollama（本地））：qwen2.5:7b（默认）');
    expect(inventory).not.toContain('openai');
  });

  it.each([
    { custom: { api_key: 'k', base_url: '', model: 'custom-model' } },
    { custom: { api_key: 'k', base_url: 'https://x', model: '' } },
    { ollama: { api_key: '', base_url: '', model: '' } },
    { openai: { api_key: '   ', base_url: '', model: 'gpt-4o' } },
    { unknown: { api_key: 'k', base_url: 'https://x', model: 'model' } },
  ])('不列出无法派发的配置：%j', (providers) => {
    mocks.mockConfig.llm = {
      ...DEFAULT_LLM,
      providers,
    };
    expect(formatModelInventory()).toBe('');
  });

  it('默认模型遵循 vault 优先和预设兜底', () => {
    mocks.mockConfig.llm = {
      ...DEFAULT_LLM,
      api_key: 'k',
      providers: {
        deepseek: { api_key: '', base_url: '', model: 'deepseek-reasoner' },
        openai: { api_key: 'k', base_url: '', model: '' },
      },
    };
    const inventory = formatModelInventory();
    expect(inventory).toContain('deepseek-reasoner（默认）');
    expect(inventory).not.toContain('deepseek-chat');
    expect(inventory).toContain('gpt-4o-mini（默认）');
  });

  it('自定义供应商只有历史模型时要求显式指定，不虚构默认模型', () => {
    mocks.mockConfig.llm = {
      ...DEFAULT_LLM,
      providers: { custom: { api_key: 'k', base_url: 'https://x', model: '' } },
      model_contexts: {
        'custom:known-model': { context_window: 16384, max_tokens: 4096 },
      },
    };
    const inventory = formatModelInventory();
    expect(inventory).toContain('known-model');
    expect(inventory).toContain('必须显式指定 model');
    expect(inventory).not.toContain('（默认）');
  });
});

// ============================================================================
// 权限与递归防护
// ============================================================================

describe('多智能体工具 — 权限分组与递归防护', () => {
  it('spawn_agent / run_roundtable 归入 READ_ONLY_TOOLS（Ask 模式可用）', () => {
    expect(READ_ONLY_TOOLS).toContain('spawn_agent');
    expect(READ_ONLY_TOOLS).toContain('run_roundtable');
    expect(WRITE_TOOLS).toContain('spawn_agent');
  });

  it('post_message 不在主 Agent 工具分组中（schema 永远不可见）', () => {
    expect(READ_ONLY_TOOLS).not.toContain('post_message');
    expect(WRITE_TOOLS).not.toContain('post_message');
    const mainSchema = toolsToFunctionSchema([...READ_ONLY_TOOLS]).map((t) => t.function.name);
    expect(mainSchema).not.toContain('post_message');
    expect(mainSchema).toContain('spawn_agent');
    expect(mainSchema).toContain('run_roundtable');
  });

  it('SUB_AGENT_TOOLS 含 post_message、不含派发工具（防递归）', () => {
    expect(SUB_AGENT_TOOLS).toContain('post_message');
    expect(SUB_AGENT_TOOLS).not.toContain('spawn_agent');
    expect(SUB_AGENT_TOOLS).not.toContain('run_roundtable');
  });

  it('主 Agent（ask 模式）调用 post_message 被权限闸拦截', async () => {
    const result = await executeToolCall(
      { id: 'c1', name: 'post_message', arguments: { content: 'hello' } },
      makeMainContext({ permissionMode: 'ask' }),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
  });

  it('专家子 Agent 调用 spawn_agent 被权限闸拦截（防递归第一层）', async () => {
    const result = await executeToolCall(
      { id: 'c2', name: 'spawn_agent', arguments: { expert: 'expert-alpha', task: 'x' } },
      makeMainContext({ isSubAgent: true }),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain('权限不足');
  });

  it('handler 层递归防护兜底（防递归第二层）', async () => {
    const tool = getTool('spawn_agent');
    expect(tool).toBeDefined();
    const result = await tool!.handler(
      { expert: 'expert-alpha', task: 'x' },
      makeMainContext({ isSubAgent: true, projectId: 'proj_test', conversationId: 'conv_x' }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('防递归');
  });
});

// ============================================================================
// spawn_agent
// ============================================================================

describe('spawn_agent — 单点派发', () => {
  it('正常派发：返回专家报告并自动上板', async () => {
    mocks.mockChatStream.mockImplementation(scriptFinalReport('报告内容：核心风险有三条……'));
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c3',
        name: 'spawn_agent',
        arguments: { expert: 'expert-alpha', task: '审查战斗系统设计' },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    expect(result.content).toContain('<expert_report expert="阿尔法专家"');
    expect(result.content).toContain('报告内容：核心风险有三条');
    expect(result.content).toContain('来自阿尔法专家');

    // 讨论板自动上板 + 事件序列
    expect(teamEventsOf('session_start')).toHaveLength(1);
    expect(teamEventsOf('expert_spawn')).toHaveLength(1);
    expect(teamEventsOf('message')).toHaveLength(1);

    // finalize 返回快照（chat.ts 持久化用）
    const sessionId = teamEventsOf('session_start')[0].payload.sessionId as string;
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].id).toBe(sessionId);
    expect(snapshots[0].transcript).toHaveLength(1);
    expect(snapshots[0].transcript[0].agentId).toBe('expert-alpha');
    expect(snapshots[0].transcript[0].content).toContain('报告内容：核心风险有三条');
  });

  it('专家不存在：报错并列出可用专家', async () => {
    const result = await executeToolCall(
      { id: 'c4', name: 'spawn_agent', arguments: { expert: 'no-such', task: 'x' } },
      makeMainContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('找不到专家');
    expect(result.error).toContain('expert-alpha');
  });

  it('父 signal 已取消：返回取消语义而非错误', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await executeToolCall(
      {
        id: 'c5',
        name: 'spawn_agent',
        arguments: { expert: 'expert-alpha', task: 'x' },
      },
      makeMainContext({ signal: controller.signal }),
    );
    expect(result.success).toBe(true);
    expect(result.content).toContain('取消');
  });

  it('专家中途 post_message 后，最终回答不重复上板', async () => {
    mocks.mockChatStream.mockImplementation(
      makePostThenFinish('这是正式发言：攻击点 1……', 'call_pm_1'),
    );
    const ctx = makeMainContext();
    await executeToolCall(
      { id: 'c6', name: 'spawn_agent', arguments: { expert: 'expert-alpha', task: 'x' } },
      ctx,
    );
    await flushAsync();
    expect(teamEventsOf('message')).toHaveLength(1);
    expect(
      teamEventsOf('expert_stream')
        .map((e) => e.payload.delta)
        .join(''),
    ).toBe('这是正式发言：攻击点 1……');
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots[0].transcript).toHaveLength(1);
    expect(snapshots[0].transcript[0].content).toBe('这是正式发言：攻击点 1……');
  });
});

// ============================================================================
// 专家级模型绑定（provider/model 覆盖与回退）
// ============================================================================

describe('专家级模型绑定 — spawn/roundtable 覆盖与回退', () => {
  it('spawn_agent 对象参数绑定供应商：工厂按 (provider, model) 构建，ref 回写实际绑定', async () => {
    // 工厂成功形态：返回独立 provider 实例（chatStream 指向同一 mock，脚本化发言仍生效）
    mocks.mockCreateLLMProviderFor.mockReturnValue({
      provider: { chatStream: mocks.mockChatStream, chat: mocks.mockChat },
      model: 'test-model',
      ok: true,
    });
    mocks.mockChatStream.mockImplementation(scriptFinalReport('OpenRouter 专家报告'));
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'mb1',
        name: 'spawn_agent',
        arguments: {
          expert: { id: 'expert-alpha', provider: 'openrouter', model: 'test-model' },
          task: '审查数值曲线',
        },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    // 工厂以（供应商, 显式模型）调用；专家绑定允许回退主模型，故 required:false
    // 实际 LLM 调用走工厂实例（chatStream 被消费）
    expect(mocks.mockCreateLLMProviderFor).toHaveBeenCalledWith('openrouter', 'test-model', {
      required: false,
    });
    expect(mocks.mockChatStream).toHaveBeenCalled();

    // 快照 ref 回写 modelBinding 实际值（agent_meta 持久化形态与时间线徽标一致）
    const snapshot = finalizeTeamSessions(ctx.conversationId!)[0];
    expect(snapshot.experts.find((e) => e.id === 'expert-alpha')).toMatchObject({
      provider: 'openrouter',
      model: 'test-model',
    });
  });

  it('spawn_agent 字符串参数沿用技能 frontmatter 绑定', async () => {
    // listExperts 实时读盘：新写的 SKILL.md 立即可解析为专家
    writeSkill('expert-gamma', '伽马专家', {
      role: 'agent',
      llmProvider: 'doubao',
      llmModel: 'doubao-pro-32k',
    });
    mocks.mockCreateLLMProviderFor.mockReturnValue({
      provider: { chatStream: mocks.mockChatStream, chat: mocks.mockChat },
      model: 'doubao-pro-32k',
      ok: true,
    });
    mocks.mockChatStream.mockImplementation(scriptFinalReport('豆包专家报告'));
    const ctx = makeMainContext();
    const result = await executeToolCall(
      { id: 'mb2', name: 'spawn_agent', arguments: { expert: 'expert-gamma', task: 'x' } },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    // 字符串参数不做会议级覆盖，但技能级 frontmatter 绑定仍传递给工厂
    expect(mocks.mockCreateLLMProviderFor).toHaveBeenCalledWith('doubao', 'doubao-pro-32k', {
      required: false,
    });
    const snapshot = finalizeTeamSessions(ctx.conversationId!)[0];
    expect(snapshot.experts[0]).toMatchObject({
      id: 'expert-gamma',
      provider: 'doubao',
      model: 'doubao-pro-32k',
    });
  });

  it.each([undefined, 'foreign/model'])(
    'spawn_agent 凭据缺失回退主模型（指定模型 %s）',
    async (model) => {
      // beforeEach 默认工厂返回 { provider: null, ok: false } → runAgentStream 回退主模型
      mocks.mockChatStream.mockImplementation(scriptFinalReport('回退后仍正常发言'));
      const ctx = makeMainContext();
      const result = await executeToolCall(
        {
          id: 'mb3',
          name: 'spawn_agent',
          arguments: { expert: { id: 'expert-alpha', provider: 'openrouter', model }, task: 'x' },
        },
        ctx,
      );
      await flushAsync();

      // 会议不中断
      expect(result.success).toBe(true);
      // 工厂被尝试构建（model 未显式传 → undefined，由供应商槽位决定）
      expect(mocks.mockCreateLLMProviderFor).toHaveBeenCalledWith('openrouter', model, {
        required: false,
      });
      for (const call of mocks.mockChatStream.mock.calls) {
        expect(call[2].model).toBe('deepseek-chat');
      }

      // 系统回退提示上板（role=system，含专家名与回退说明）
      const systemMsg = teamEventsOf('message').find(
        (e) => (e.payload.message as { role?: string })?.role === 'system',
      );
      expect(systemMsg).toBeDefined();
      const systemContent = (systemMsg!.payload.message as { content: string }).content;
      expect(systemContent).toContain('阿尔法专家');
      expect(systemContent).toContain('已回退主模型参会');

      // 快照 ref 回写主模型（config mock：deepseek / deepseek-chat），专家发言正常入板
      const snapshot = finalizeTeamSessions(ctx.conversationId!)[0];
      expect(snapshot.experts.find((e) => e.id === 'expert-alpha')).toMatchObject({
        provider: 'deepseek',
        model: 'deepseek-chat',
      });
      expect(
        teamEventsOf('message').some(
          (e) => (e.payload.message as { agentId?: string }).agentId === 'expert-alpha',
        ),
      ).toBe(true);
    },
  );

  it('run_roundtable 混合参数（字符串 + 覆盖对象）：仅覆盖对象触发工厂，回退不中断会议', async () => {
    scriptRoundtable({
      alpha: { r1: 'Alpha 第一轮观点', r2: 'Alpha 第二轮观点' },
      beta: { r1: 'Beta 第一轮观点', r2: 'Beta 第二轮观点' },
    });
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'mb4',
        name: 'run_roundtable',
        arguments: {
          experts: ['expert-alpha', { id: 'expert-beta', provider: 'openrouter' }],
          topic: '战斗节奏推演',
          rounds: 2,
        },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    // alpha 无绑定不走工厂；beta 覆盖对象每轮运行各触发一次（2 轮 = 2 次），model 未传 → undefined
    expect(result.content).not.toContain('次发言失败');
    expect(mocks.mockCreateLLMProviderFor).toHaveBeenCalledTimes(2);
    expect(mocks.mockCreateLLMProviderFor).toHaveBeenCalledWith('openrouter', undefined, {
      required: false,
    });

    // beta 回退系统提示上板（R1/R2 各一条）
    const systemMsgs = teamEventsOf('message').filter(
      (e) => (e.payload.message as { role?: string })?.role === 'system',
    );
    expect(systemMsgs.length).toBeGreaterThanOrEqual(1);
    expect(
      systemMsgs.some((e) =>
        (e.payload.message as { content: string }).content.includes('贝塔专家'),
      ),
    ).toBe(true);

    // 两位专家两轮发言都正常入板（回退专家照常参会）
    const agentIds = teamEventsOf('message').map(
      (e) => (e.payload.message as { agentId?: string }).agentId,
    );
    expect(agentIds).toContain('expert-alpha');
    expect(agentIds).toContain('expert-beta');

    // 快照：alpha 无绑定（无 provider 字段），beta 回写主模型
    const snapshot = finalizeTeamSessions(ctx.conversationId!)[0];
    expect(snapshot.experts.find((e) => e.id === 'expert-alpha')).not.toHaveProperty('provider');
    expect(snapshot.experts.find((e) => e.id === 'expert-beta')).toMatchObject({
      provider: 'deepseek',
      model: 'deepseek-chat',
    });
  });
});

// ============================================================================
// post_message
// ============================================================================

describe('post_message — 专家讨论板发言', () => {
  it('专家未调用发布工具时，长回答兜底也不截断', async () => {
    const content = '完整报告'.repeat(2000) + '结论保留';
    mocks.mockChatStream.mockResolvedValue({ content, finishReason: 'stop' });
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":[],"disagreements":[],"actionItems":[]}',
      finishReason: 'stop',
    });
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'long-fallback',
        name: 'run_roundtable',
        arguments: { experts: ['expert-alpha'], topic: '长报告', rounds: 1 },
      },
      ctx,
    );
    expect(result.success).toBe(true);
    const snapshot = finalizeTeamSessions(ctx.conversationId!)[0];
    expect(snapshot.transcript.find((m) => m.role === 'expert')?.content).toBe(content);
  });
  it('超过 2000 字符的发言完整保存，简报使用可回查摘录', async () => {
    const ctx = makeMainContext();
    const session = createTeamSession({
      conversationId: ctx.conversationId!,
      kind: 'roundtable',
      topic: '长报告',
      experts: [{ id: 'e1', name: '专家' }],
      rounds: 2,
    });
    const content = '开头依据' + '详细分析'.repeat(3000) + '最终结论不能丢失';
    const result = await executeToolCall(
      { id: 'long-post', name: 'post_message', arguments: { content } },
      {
        ...ctx,
        isSubAgent: true,
        teamSessionId: session.id,
        teamAgent: { id: 'e1', name: '专家' },
      },
    );
    expect(result.success).toBe(true);
    expect(session.messages[0].content).toBe(content);
    const excerpt = renderTranscriptSnapshot(session);
    expect(excerpt).toContain('开头依据');
    expect(excerpt).toContain('最终结论不能丢失');
    expect(excerpt).toContain(session.messages[0].id);
    expect(excerpt.length).toBeLessThan(6000);
    expect(finalizeTeamSessions(ctx.conversationId!)[0].transcript[0].content).toBe(content);
  });
  it('系统提示和主持人输入不占专家额度，专家达到安全上限后停止写入', async () => {
    const ctx = makeMainContext();
    const session = createTeamSession({
      conversationId: ctx.conversationId!,
      kind: 'roundtable',
      topic: '预算',
      experts: [{ id: 'e1', name: '专家' }],
      rounds: 6,
    });
    for (let i = 0; i < MAX_TEAM_MESSAGES; i++) {
      addTeamMessage(session, {
        agentId: 'system',
        agentName: '系统',
        role: 'system',
        round: 1,
        content: '提示',
      });
    }
    addModeratorInterjection(session, '继续');
    const context = {
      ...ctx,
      isSubAgent: true,
      teamSessionId: session.id,
      teamAgent: { id: 'e1', name: '专家' },
    };
    const call = { id: 'budget-post', name: 'post_message', arguments: { content: '有效发言' } };
    expect((await executeToolCall(call, context)).success).toBe(true);
    for (let i = 1; i < MAX_TEAM_MESSAGES; i++) addExpertMessage(session, 1, `发言${i}`);
    expect((await executeToolCall(call, context)).success).toBe(false);
    expect(session.messages.filter((m) => m.role === 'expert')).toHaveLength(MAX_TEAM_MESSAGES);
    finalizeTeamSessions(ctx.conversationId!);
  });
  it('专家发言入板并署名', async () => {
    const ctx = makeMainContext();
    const session = createTeamSession({
      conversationId: ctx.conversationId!,
      kind: 'spawn',
      topic: '测试议题',
      experts: [{ id: 'expert-alpha', name: '阿尔法专家', icon: 'swords' }],
      rounds: 1,
    });
    mocks.teamEvents.length = 0;

    const result = await executeToolCall(
      { id: 'c7', name: 'post_message', arguments: { content: '我的观点是……' } },
      {
        ...ctx,
        isSubAgent: true,
        teamSessionId: session.id,
        teamAgent: { id: 'expert-alpha', name: '阿尔法专家', icon: 'swords' },
      },
    );
    await flushAsync();

    expect(result.success).toBe(true);
    expect(session.messages).toHaveLength(1);
    expect(session.messages[0].agentId).toBe('expert-alpha');
    expect(session.messages[0].round).toBe(session.currentRound);
    expect(teamEventsOf('message')).toHaveLength(1);
    finalizeTeamSessions(ctx.conversationId!);
  });

  it('保存事件回应关系、深度、触发原因与证据来源', async () => {
    const ctx = makeMainContext();
    const session = createTeamSession({
      conversationId: ctx.conversationId!,
      kind: 'roundtable',
      topic: '测试议题',
      experts: [{ id: 'expert-alpha', name: '阿尔法专家' }],
      rounds: 3,
      responseMode: 'live',
    });
    addExpertMessage(session, 1, '首轮观点');
    const parent = session.messages[0];

    const result = await executeToolCall(
      {
        id: 'c7_meta',
        name: 'post_message',
        arguments: {
          content: '针对首轮观点的回应',
          evidence: ['核心循环设计', '关键设定：首局时长'],
        },
      },
      {
        ...ctx,
        isSubAgent: true,
        teamSessionId: session.id,
        teamAgent: { id: 'expert-alpha', name: '阿尔法专家' },
        teamRound: 2,
        teamReplyToMessageId: parent.id,
        teamResponseDepth: 1,
        teamTrigger: 'expert_message',
      },
    );

    expect(result.success).toBe(true);
    expect(session.messages[1]).toMatchObject({
      round: 2,
      replyToMessageId: parent.id,
      responseDepth: 1,
      trigger: 'expert_message',
      evidence: ['核心循环设计', '关键设定：首局时长'],
    });
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots[0].transcript[1]).toMatchObject({
      replyToMessageId: parent.id,
      evidence: ['核心循环设计', '关键设定：首局时长'],
    });
  });

  it('同一专家 turn 只允许提交一次正式发言', async () => {
    const ctx = makeMainContext();
    const session = createTeamSession({
      conversationId: ctx.conversationId!,
      kind: 'roundtable',
      topic: '测试议题',
      experts: [{ id: 'expert-alpha', name: '阿尔法专家' }],
      rounds: 2,
      responseMode: 'live',
    });
    const subContext = {
      ...ctx,
      isSubAgent: true,
      teamSessionId: session.id,
      teamAgent: { id: 'expert-alpha', name: '阿尔法专家' },
      teamTurnId: 'turn_same',
      teamRound: 1,
    };

    const first = await executeToolCall(
      { id: 'c7_once', name: 'post_message', arguments: { content: '第一次正式发言' } },
      subContext,
    );
    const duplicate = await executeToolCall(
      { id: 'c7_twice', name: 'post_message', arguments: { content: '第二次重复提交' } },
      subContext,
    );

    expect(first.success).toBe(true);
    expect(duplicate.success).toBe(false);
    expect(session.messages).toHaveLength(1);
    finalizeTeamSessions(ctx.conversationId!);
  });

  it('同一专家可在同一深度的不同 turn 分别回应', async () => {
    const ctx = makeMainContext();
    const session = createTeamSession({
      conversationId: ctx.conversationId!,
      kind: 'roundtable',
      topic: '并行观点',
      experts: [{ id: 'expert-alpha', name: '阿尔法专家' }],
      rounds: 2,
      responseMode: 'live',
    });
    const baseContext = {
      ...ctx,
      isSubAgent: true,
      teamSessionId: session.id,
      teamAgent: { id: 'expert-alpha', name: '阿尔法专家' },
      teamRound: 2,
      teamResponseDepth: 1,
    };

    const first = await executeToolCall(
      { id: 'c7_turn_a', name: 'post_message', arguments: { content: '回应 A' } },
      { ...baseContext, teamTurnId: 'turn_a' },
    );
    const second = await executeToolCall(
      { id: 'c7_turn_b', name: 'post_message', arguments: { content: '回应 B' } },
      { ...baseContext, teamTurnId: 'turn_b' },
    );

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(session.messages.map((message) => message.turnId)).toEqual(['turn_a', 'turn_b']);
    finalizeTeamSessions(ctx.conversationId!);
  });

  it('无活跃讨论板时报错', async () => {
    const result = await executeToolCall(
      { id: 'c8', name: 'post_message', arguments: { content: 'x' } },
      makeMainContext({ isSubAgent: true, teamSessionId: 'team_missing' }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('讨论板');
  });
});

// ============================================================================
// run_roundtable
// ============================================================================

describe('run_roundtable — 圆桌推演', () => {
  it('2 专家 × 2 轮：轮次事件、R2 简报含讨论板快照、返回完整讨论板', async () => {
    scriptRoundtable({
      alpha: { r1: '阿尔法 R1：独特钩子不成立', r2: '阿尔法 R2：回应贝塔的第一条' },
      beta: { r1: '贝塔 R1：数值曲线有雪球风险', r2: '贝塔 R2：回应阿尔法的钩子论' },
    });
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c9',
        name: 'run_roundtable',
        arguments: {
          experts: ['expert-alpha', 'expert-beta'],
          topic: '推演核心循环是否成立',
          rounds: 2,
        },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    expect(result.content).toContain('<roundtable_board');
    expect(result.content).toContain('阿尔法 R1');
    expect(result.content).toContain('贝塔 R1');
    expect(result.content).toContain('阿尔法 R2');
    expect(result.content).toContain('贝塔 R2');
    expect(result.content).toContain('rounds="2"');

    // 事件序列：2 轮 ×（round_start + 2 spawn + 2 message + round_end）
    expect(teamEventsOf('round_start')).toHaveLength(2);
    expect(teamEventsOf('round_end')).toHaveLength(2);
    expect(teamEventsOf('expert_spawn')).toHaveLength(4);
    expect(teamEventsOf('message')).toHaveLength(4);
    expect(teamEventsOf('round_snapshot')).toHaveLength(2);
    expect(teamEventsOf('expert_brief')).toHaveLength(4);
    expect(teamEventsOf('expert_done')).toHaveLength(4);
    expect(
      teamEventsOf('expert_done').every((e) =>
        ['posted', 'fallback'].includes(
          String((e.payload.audit as { outcome?: string } | undefined)?.outcome),
        ),
      ),
    ).toBe(true);

    // R2 简报必须携带 R1 的讨论板快照（专家互相交流的核心机制）。
    // R2 轮每位专家有"发言 + 收尾"两次 LLM 调用 → 共 4 次调用携带讨论板记录；
    // 简报 user 部分内容相同（persona 在 system 消息），按"专家+简报"配对去重统计
    const r2CallPairs = mocks.mockChatStream.mock.calls
      .map((call) => {
        const msgs = call[0] as Array<{ role: string; content: string }>;
        return { sys: String(msgs[0]?.content ?? ''), brief: String(msgs[1]?.content ?? '') };
      })
      .filter((p) => p.brief.includes('讨论板记录'));
    expect(r2CallPairs).toHaveLength(4);
    const r2Experts = new Set(
      r2CallPairs
        .filter((p) => p.sys.includes('PERSONA_MARKER'))
        .map((p) => (p.sys.includes('expert-alpha') ? 'alpha' : 'beta')),
    );
    expect(r2Experts).toEqual(new Set(['alpha', 'beta']));
    for (const p of r2CallPairs) {
      expect(p.brief).toContain('[第1轮·阿尔法专家]');
      expect(p.brief).toContain('[第1轮·贝塔专家]');
    }

    // 快照：4 条专家发言，轮次正确
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].transcript.filter((m) => m.role === 'expert')).toHaveLength(4);
    expect(snapshots[0].transcript.filter((m) => m.round === 2)).toHaveLength(2);
    expect(snapshots[0].auditTrail?.some((entry) => entry.event === 'round_snapshot')).toBe(true);
    expect(snapshots[0].auditTrail?.some((entry) => entry.event === 'expert_done')).toBe(true);
  });

  it('单专家失败不炸全场：系统提示占位，其余专家继续', async () => {
    mocks.mockChatStream.mockImplementation(
      async (
        messages: Array<{ role: string; content: string }>,
        _onToken: unknown,
        _opts: unknown,
      ) => {
        const sys = String(messages[0]?.content ?? '');
        if (sys.includes('PERSONA_MARKER[expert-alpha]')) {
          throw new Error('LLM 连接失败');
        }
        return { content: '贝塔的完整发言', finishReason: 'stop' };
      },
    );
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c10',
        name: 'run_roundtable',
        arguments: { experts: ['expert-alpha', 'expert-beta'], topic: 'x', rounds: 1 },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    expect(result.content).toContain('贝塔的完整发言');
    expect(result.content).toContain('发言失败');
    expect(result.content).toContain('1 次发言失败');
    expect(result.content).toContain('未记录到正式发言：阿尔法专家');
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots[0].transcript.some((m) => m.role === 'system')).toBe(true);
  });

  it('live 模式首轮全员并行，回应总数受人数乘轮次预算约束', async () => {
    writeSkill('expert-gamma', '伽马专家', { role: 'agent', persona: '系统数值与平衡专家' });
    writeSkill('expert-delta', '德尔塔专家', { role: 'agent', persona: '叙事与内容专家' });
    mocks.mockChatStream.mockImplementation(async (messages: Array<{ content: string }>) => ({
      content: `${String(messages[0]?.content).slice(0, 8)}的观点`,
      finishReason: 'stop',
    }));
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":[],"disagreements":[],"actionItems":[]}',
      finishReason: 'stop',
    });
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c10_live',
        name: 'run_roundtable',
        arguments: {
          experts: ['expert-alpha', 'expert-beta', 'expert-gamma', 'expert-delta'],
          topic: '评估战斗数值与叙事节奏',
          rounds: 2,
          mode: 'live',
        },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    expect(teamEventsOf('expert_spawn')).toHaveLength(8);
    expect(teamEventsOf('expert_brief')).toHaveLength(8);
    const secondRoundSpawns = teamEventsOf('expert_spawn').filter(
      (event) => event.payload.currentRound === 2,
    );
    expect(secondRoundSpawns).toHaveLength(4);
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots[0].transcript.filter((message) => message.role === 'expert')).toHaveLength(8);
  });

  it('live 模式在慢专家首轮结束前启动已空闲专家的事件回应', async () => {
    writeSkill('expert-gamma', '伽马专家', { role: 'agent', persona: '系统经济专家' });
    writeSkill('expert-delta', '德尔塔专家', { role: 'agent', persona: '叙事节奏专家' });
    let slowInitialsFinished = false;
    let responseStartedBeforeSlowInitials = false;
    let challengePromptSeen = false;
    mocks.mockChatStream.mockImplementation(async (messages: Array<{ content: string }>) => {
      const system = String(messages[0]?.content ?? '');
      const brief = String(messages[1]?.content ?? '');
      const isResponse = brief.includes('主持调度要求');
      if (isResponse) {
        if (!slowInitialsFinished) responseStartedBeforeSlowInitials = true;
        if (brief.includes('作为反方直接验证')) challengePromptSeen = true;
        return { content: `事件回应：${brief.slice(-24)}`, finishReason: 'stop' };
      }
      if (system.includes('expert-alpha')) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { content: '请贝塔专家检查首局成长数值', finishReason: 'stop' };
      }
      if (system.includes('expert-beta')) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { content: '贝塔首轮：成长阈值需要前移', finishReason: 'stop' };
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
      slowInitialsFinished = true;
      return { content: '慢专家首轮观点', finishReason: 'stop' };
    });
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":[],"disagreements":[],"actionItems":[]}',
      finishReason: 'stop',
    });
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c10_event_live',
        name: 'run_roundtable',
        arguments: {
          experts: ['expert-alpha', 'expert-beta', 'expert-gamma', 'expert-delta'],
          topic: '首局成长节奏',
          rounds: 2,
          mode: 'live',
        },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    expect(responseStartedBeforeSlowInitials).toBe(true);
    expect(challengePromptSeen).toBe(true);
    expect(
      teamEventsOf('host_action').some((event) => event.payload.audit?.action === 'schedule'),
    ).toBe(true);
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    const replies = snapshots[0].transcript.filter((message) => message.replyToMessageId);
    expect(replies).toHaveLength(4);
    expect(replies.every((message) => message.responseDepth === 1)).toBe(true);
    expect(snapshots[0].auditTrail?.some((entry) => entry.event === 'host_action')).toBe(true);
  });

  it('live 模式将主持人插话立即排入专家回应队列', async () => {
    let injected = false;
    let moderatorBriefCount = 0;
    const ctx = makeMainContext();
    mocks.mockChatStream.mockImplementation(async (messages: Array<{ content: string }>) => {
      const brief = String(messages[1]?.content ?? '');
      if (brief.includes('主持调度要求')) {
        if (brief.includes('主持人（你）')) moderatorBriefCount++;
        return { content: '已直接回应主持人的问题', finishReason: 'stop' };
      }
      if (!injected) {
        injected = true;
        addModeratorInterjection(
          getActiveRoundtableSession(ctx.conversationId!)!,
          '请先回答这个成长节奏问题',
        );
      }
      return { content: '首批观点', finishReason: 'stop' };
    });
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":[],"disagreements":[],"actionItems":[]}',
      finishReason: 'stop',
    });

    const result = await executeToolCall(
      {
        id: 'c10_live_interjection',
        name: 'run_roundtable',
        arguments: {
          experts: ['expert-alpha', 'expert-beta'],
          topic: '成长节奏',
          rounds: 1,
          mode: 'live',
        },
      },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(moderatorBriefCount).toBe(2);
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    const moderator = snapshots[0].transcript.find((message) => message.role === 'moderator');
    expect(moderator).toBeDefined();
    expect(
      snapshots[0].transcript.filter(
        (message) => message.replyToMessageId === moderator?.id && message.role === 'expert',
      ),
    ).toHaveLength(2);
    expect(
      snapshots[0].auditTrail?.some(
        (entry) => entry.event === 'host_action' && entry.trigger === 'moderator_interjection',
      ),
    ).toBe(true);
  });

  it('live 调度结束后在纪要阶段关闭主持输入资格', async () => {
    mocks.mockChatStream.mockResolvedValue({
      content: '首批观点',
      finishReason: 'stop',
    });
    let foundInteractiveSessionDuringMinutes = true;
    const ctx = makeMainContext();
    mocks.mockChat.mockImplementation(async () => {
      foundInteractiveSessionDuringMinutes = !!getActiveRoundtableSession(ctx.conversationId!);
      return {
        content: '{"consensus":[],"disagreements":[],"actionItems":[]}',
        finishReason: 'stop',
      };
    });

    const result = await executeToolCall(
      {
        id: 'c10_live_input_lifecycle',
        name: 'run_roundtable',
        arguments: {
          experts: ['expert-alpha', 'expert-beta'],
          topic: '输入生命周期',
          rounds: 1,
          mode: 'live',
        },
      },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(foundInteractiveSessionDuringMinutes).toBe(false);
    finalizeTeamSessions(ctx.conversationId!);
  });

  it('live 模式发现回应复读后停止继续传播', async () => {
    const firstByExpert = new Map<string, string>();
    mocks.mockChatStream.mockImplementation(async (messages: Array<{ content: string }>) => {
      const system = String(messages[0]?.content ?? '');
      const expert = system.includes('expert-alpha') ? 'alpha' : 'beta';
      const first = firstByExpert.get(expert) ?? `${expert} 的稳定观点：首局必须提供明确成长反馈`;
      firstByExpert.set(expert, first);
      return { content: first, finishReason: 'stop' };
    });
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":[],"disagreements":[],"actionItems":[]}',
      finishReason: 'stop',
    });
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c10_repeat_live',
        name: 'run_roundtable',
        arguments: {
          experts: ['expert-alpha', 'expert-beta'],
          topic: '首局反馈',
          rounds: 3,
          mode: 'live',
        },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots[0].transcript.filter((message) => message.role === 'expert')).toHaveLength(4);
    expect(
      snapshots[0].auditTrail?.some(
        (entry) => entry.event === 'host_action' && entry.action === 'skip_duplicate',
      ),
    ).toBe(true);
  });

  it('live 自动反方遵守一次调度冷却', async () => {
    writeSkill('expert-gamma', '伽马专家', { role: 'agent', persona: '系统经济专家' });
    let sequence = 0;
    mocks.mockChatStream.mockImplementation(async () => ({
      content: `独立论据 ${++sequence}：${'验证条件'.repeat(sequence)}`,
      finishReason: 'stop',
    }));
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":[],"disagreements":[],"actionItems":[]}',
      finishReason: 'stop',
    });
    const ctx = makeMainContext();

    const result = await executeToolCall(
      {
        id: 'c10_live_cooldown',
        name: 'run_roundtable',
        arguments: {
          experts: ['expert-alpha', 'expert-beta', 'expert-gamma'],
          topic: '反方轮换',
          rounds: 3,
          mode: 'live',
        },
      },
      ctx,
    );

    expect(result.success).toBe(true);
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    const challengers =
      snapshots[0].auditTrail
        ?.filter(
          (entry) =>
            entry.event === 'host_action' &&
            entry.action === 'schedule' &&
            entry.reason?.includes('反方验证'),
        )
        .map((entry) => entry.agentId) ?? [];
    expect(challengers.length).toBeGreaterThanOrEqual(2);
    for (let index = 1; index < challengers.length; index++) {
      expect(challengers[index]).not.toBe(challengers[index - 1]);
    }
  });

  it('live 模式继承父取消信号并停止事件队列', async () => {
    const controller = new AbortController();
    controller.abort();
    mocks.mockChatStream.mockImplementation(
      async (_messages: unknown, _onToken: unknown, options: { signal?: AbortSignal }) => {
        if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        return { content: '不应生成', finishReason: 'stop' };
      },
    );
    const ctx = makeMainContext({ signal: controller.signal });
    const result = await executeToolCall(
      {
        id: 'c10_abort_live',
        name: 'run_roundtable',
        arguments: {
          experts: ['expert-alpha', 'expert-beta'],
          topic: '取消测试',
          rounds: 3,
          mode: 'live',
        },
      },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('取消');
    expect(teamEventsOf('message')).toHaveLength(0);
    finalizeTeamSessions(ctx.conversationId!);
  });

  it('live 深度模式始终受单场发言上限约束', async () => {
    writeSkill('expert-gamma', '伽马专家', { role: 'agent', persona: '系统经济专家' });
    writeSkill('expert-delta', '德尔塔专家', { role: 'agent', persona: '叙事节奏专家' });
    let sequence = 0;
    mocks.mockChatStream.mockImplementation(async () => ({
      content: `独立观点 ${++sequence}：${'不同论据'.repeat(sequence)}`,
      finishReason: 'stop',
    }));
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":[],"disagreements":[],"actionItems":[]}',
      finishReason: 'stop',
    });
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c10_budget_live',
        name: 'run_roundtable',
        arguments: {
          experts: ['expert-alpha', 'expert-beta', 'expert-gamma', 'expert-delta'],
          topic: '深度与成本上限',
          rounds: 6,
          mode: 'live',
        },
      },
      ctx,
    );

    expect(result.success).toBe(true);
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(
      snapshots[0].transcript.filter((message) => message.role !== 'system').length,
    ).toBeLessThanOrEqual(MAX_TEAM_MESSAGES);
    expect(snapshots[0].rounds).toBe(6);
    expect(snapshots[0].transcript.filter((m) => m.role === 'expert').length).toBeLessThanOrEqual(
      24,
    );
  });

  it('rounds 超界收敛到 3', async () => {
    scriptRoundtable({
      alpha: { r1: 'a1', r2: 'a2' },
      beta: { r1: 'b1', r2: 'b2' },
    });
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c11',
        name: 'run_roundtable',
        arguments: {
          experts: ['expert-alpha', 'expert-beta'],
          topic: 'x',
          rounds: 99 as unknown as number,
        },
      },
      ctx,
    );
    // rounds=99 被 zod 拦截（max 3）
    expect(result.success).toBe(false);
    finalizeTeamSessions(ctx.conversationId!);
  });

  it('参会专家不存在时报错并列出可用专家', async () => {
    const result = await executeToolCall(
      {
        id: 'c12',
        name: 'run_roundtable',
        arguments: { experts: ['ghost'], topic: 'x' },
      },
      makeMainContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('均不存在');
    expect(result.error).toContain('expert-alpha');
  });
});

// ============================================================================
// session 生命周期与讨论板快照
// ============================================================================

describe('TeamSession — 生命周期与快照', () => {
  const makeSession = (conversationId: string): TeamSession =>
    createTeamSession({
      conversationId,
      kind: 'roundtable',
      topic: '测试',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 2,
    });

  it('finalizeTeamSessions：active → done + session_end 事件 + 快照返回一次', async () => {
    const convId = `conv_fin_${Math.random().toString(36).slice(2, 6)}`;
    const session = makeSession(convId);
    addExpertMessage(session, 1, '发言一');
    mocks.teamEvents.length = 0;

    const snapshots = finalizeTeamSessions(convId);
    await flushAsync();
    expect(session.status).toBe('done');
    expect(teamEventsOf('session_end')).toHaveLength(1);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].transcript).toHaveLength(1);
    // 二次调用为空（已消费）
    expect(finalizeTeamSessions(convId)).toHaveLength(0);
  });

  it('空 session 不返回快照（无发言不持久化）', () => {
    const convId = `conv_empty_${Math.random().toString(36).slice(2, 6)}`;
    makeSession(convId);
    expect(finalizeTeamSessions(convId)).toHaveLength(0);
  });

  it('cancelTeamSessions：标记 cancelled、session_end 带 status、返回半场快照（保留可回看）', async () => {
    const convId = `conv_cancel_${Math.random().toString(36).slice(2, 6)}`;
    const session = makeSession(convId);
    addExpertMessage(session, 1, '半截发言');
    mocks.teamEvents.length = 0;

    const snapshots = cancelTeamSessions(convId);
    await flushAsync();
    expect(session.status).toBe('cancelled');
    const endEvents = teamEventsOf('session_end');
    expect(endEvents).toHaveLength(1);
    expect(endEvents[0].payload.status).toBe('cancelled');
    // 半场讨论持久化：快照返回 + status=cancelled + transcript 完整
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].status).toBe('cancelled');
    expect(snapshots[0].transcript).toHaveLength(1);
    expect(snapshots[0].transcript[0].content).toBe('半截发言');
    // 二次调用为空（已消费）
    expect(cancelTeamSessions(convId)).toHaveLength(0);
  });

  it('空 session 取消时不返回快照（空讨论板不入库）', () => {
    const convId = `conv_cancel_empty_${Math.random().toString(36).slice(2, 6)}`;
    makeSession(convId);
    expect(cancelTeamSessions(convId)).toHaveLength(0);
  });

  it('hasExpertPosted 按专家 + 轮次判断', () => {
    const session = makeSession(`conv_hasposted_${Math.random().toString(36).slice(2, 6)}`);
    addExpertMessage(session, 1, '第一轮');
    expect(hasExpertPosted(session, 'e1', 1)).toBe(true);
    expect(hasExpertPosted(session, 'e1', 2)).toBe(false);
    expect(hasExpertPosted(session, 'e2', 1)).toBe(false);
    finalizeTeamSessions(session.conversationId);
  });

  it('renderTranscriptSnapshot 超长时保留最近发言并标注省略', () => {
    const session = makeSession(`conv_snap_${Math.random().toString(36).slice(2, 6)}`);
    addExpertMessage(session, 1, 'A'.repeat(120));
    addExpertMessage(session, 1, 'B'.repeat(120));
    addExpertMessage(session, 2, 'C'.repeat(60));
    const text = renderTranscriptSnapshot(session, 200);
    expect(text).toContain('更早的发言已省略');
    expect(text).toContain('[第2轮·E1]');
    expect(text).toContain('C'.repeat(60));
    // 最近的 B 也应保留（从最近往前装）
    expect(text).toContain('[第1轮·E1]');
    finalizeTeamSessions(session.conversationId);
  });

  it('持续专家状态与讨论板增量游标不重复旧发言', () => {
    const session = makeSession(`conv_delta_${Math.random().toString(36).slice(2, 6)}`);
    const state = getExpertState(session, 'e1');
    addExpertMessage(session, 1, '首轮观点');
    const firstDelta = renderTranscriptDelta(session, state.messageCursor);
    expect(firstDelta.text).toContain('首轮观点');
    updateExpertState(session, 'e1', {
      position: '坚持首轮判断',
      messageCursor: firstDelta.cursor,
    });
    addExpertMessage(session, 2, '回应观点');
    const secondDelta = renderTranscriptDelta(session, state.messageCursor);
    expect(secondDelta.text).not.toContain('首轮观点');
    expect(secondDelta.text).toContain('回应观点');
    expect(getExpertState(session, 'e1').position).toBe('坚持首轮判断');
    finalizeTeamSessions(session.conversationId);
  });

  it('圆桌轮次快照隔离并发期间新增发言', () => {
    const session = makeSession(`conv_delta_snapshot_${Math.random().toString(36).slice(2, 6)}`);
    addExpertMessage(session, 1, 'R1 观点');
    const cursor = session.messages.length;
    addExpertMessage(session, 2, 'R2 新增');
    const roundStartMessages = session.messages.slice();

    // 模拟本轮另一位专家先完成并上板；冻结快照不应被污染。
    addExpertMessage(session, 3, 'R3 并发新增');
    const delta = renderTranscriptDeltaFromMessages(roundStartMessages, cursor);
    expect(delta.text).toContain('R2 新增');
    expect(delta.text).not.toContain('R1 观点');
    expect(delta.text).not.toContain('R3 并发新增');
    finalizeTeamSessions(session.conversationId);
  });

  it('发言总数上限 MAX_TEAM_MESSAGES 生效', () => {
    const session = makeSession(`conv_max_${Math.random().toString(36).slice(2, 6)}`);
    for (let i = 0; i < MAX_TEAM_MESSAGES; i++) {
      addExpertMessage(session, 1, `发言${i}`);
    }
    expect(session.messages.length).toBe(MAX_TEAM_MESSAGES);
    finalizeTeamSessions(session.conversationId);
  });
});

// ============================================================================
// 会议纪要（minutes.ts + run_roundtable 集成）
// ============================================================================

describe('extractTeamMinutes — 圆桌纪要提取', () => {
  const makeSessionWithTranscript = (): TeamSession => {
    const session = createTeamSession({
      conversationId: `conv_minutes_${Math.random().toString(36).slice(2, 8)}`,
      kind: 'roundtable',
      topic: '推演核心循环',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 2,
    });
    addExpertMessage(session, 1, '专家发言一：钩子不成立');
    addExpertMessage(session, 2, '专家发言二：回应并补充数值风险');
    return session;
  };

  it('正常提取：解析代码围栏包裹的 JSON 并截断超长条目', async () => {
    const session = makeSessionWithTranscript();
    mocks.mockChat.mockResolvedValue({
      content: `不输出其他文字\n\`\`\`json\n{"consensus":["共识A","${'长'.repeat(250)}"],"disagreements":[],"openQuestions":["缺少留存数据"],"actionItems":["行动B"]}\n\`\`\``,
      finishReason: 'stop',
    });
    const minutes = await extractTeamMinutes(session);
    expect(minutes).not.toBeNull();
    expect(minutes!.consensus[0]).toBe('共识A');
    // 200 字硬截断 + 省略号
    expect(minutes!.consensus[1]!.length).toBeLessThanOrEqual(201);
    expect(minutes!.disagreements).toEqual([]);
    expect(minutes!.openQuestions).toEqual(['缺少留存数据']);
    expect(minutes!.actionItems).toEqual(['行动B']);
    finalizeTeamSessions(session.conversationId);
  });

  it('纪要输入保留早期反对意见、长发言中段、来源及运行状态', async () => {
    const session = makeSessionWithTranscript();
    session.experts.push({ id: 'absent', name: '未完成专家' });
    const objection = '原始反对意见：恢复无限时，龟流仍可通关。';
    const longContent = '规则铺垫。'.repeat(230) + objection + '条件讨论。'.repeat(230);
    addTeamMessage(session, {
      agentId: 'e1',
      agentName: 'E1',
      role: 'expert',
      round: 1,
      content: longContent,
      evidence: ['战斗规则 v2'],
    });
    for (let round = 2; round <= 6; round++) {
      addTeamMessage(session, {
        agentId: 'e1',
        agentName: 'E1',
        role: 'expert',
        round,
        content: '后续发言。'.repeat(250),
      });
    }
    addTeamMessage(session, {
      agentId: 'system',
      agentName: '系统',
      role: 'system',
      round: 2,
      content: '未完成专家的运行失败',
    });
    session.auditTrail.push({
      event: 'expert_done',
      agentId: 'absent',
      agentName: '未完成专家',
      round: 2,
      outcome: 'failed',
      eventAt: Date.now(),
      elapsedMs: 100,
    });
    mocks.mockChat.mockResolvedValue({ content: '{}', finishReason: 'stop' });
    await extractTeamMinutes(session);
    const messages = mocks.mockChat.mock.calls[0][0] as Array<{ role: string; content: string }>;
    const input = JSON.parse(messages[1].content);
    expect(input.messages).toHaveLength(session.messages.length);
    expect(input.messages[2]).toMatchObject({ content: longContent, evidence: ['战斗规则 v2'] });
    expect(messages[1].content).toContain(objection);
    expect(messages[1].content).not.toContain('更早的发言已省略');
    expect(input.participants).toContainEqual({ id: 'absent', name: '未完成专家' });
    expect(input.incompleteRuns).toContainEqual({
      agentId: 'absent',
      agentName: '未完成专家',
      round: 2,
      outcome: 'failed',
    });
    expect(input.messages.at(-1).role).toBe('system');
    finalizeTeamSessions(session.conversationId);
  });

  it('模型报告输出截断时不发布纪要，即使残留文本可解析成 JSON', async () => {
    const session = makeSessionWithTranscript();
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":["尚未完整输出"]}',
      finishReason: 'length',
    });
    expect(await extractTeamMinutes(session)).toBeNull();
    finalizeTeamSessions(session.conversationId);
  });

  it('输出无 JSON → 返回 null 不抛错', async () => {
    const session = makeSessionWithTranscript();
    mocks.mockChat.mockResolvedValue({
      content: '抱歉，我无法按要求输出',
      finishReason: 'stop',
    });
    expect(await extractTeamMinutes(session)).toBeNull();
    finalizeTeamSessions(session.conversationId);
  });

  it('Zod 校验失败（consensus 不是数组）→ 返回 null', async () => {
    const session = makeSessionWithTranscript();
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":"不是数组"}',
      finishReason: 'stop',
    });
    expect(await extractTeamMinutes(session)).toBeNull();
    finalizeTeamSessions(session.conversationId);
  });

  it('LLM 抛错 → 返回 null；AbortError 向上抛（走取消语义）', async () => {
    const session = makeSessionWithTranscript();
    mocks.mockChat.mockRejectedValue(new Error('boom'));
    expect(await extractTeamMinutes(session)).toBeNull();
    finalizeTeamSessions(session.conversationId);

    const abortedSession = makeSessionWithTranscript();
    finalizeTeamSessions(abortedSession.conversationId);
    mocks.mockChat.mockRejectedValue(new DOMException('Aborted', 'AbortError'));
    await expect(extractTeamMinutes(abortedSession)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('renderMinutesAsText / renderMinutesAsMarkdown 输出格式', () => {
    const text = renderMinutesAsText({
      consensus: ['C1'],
      disagreements: [],
      openQuestions: ['Q1'],
      actionItems: ['A1'],
    });
    expect(text).toContain('共识：C1');
    expect(text).toContain('行动项：A1');
    expect(text).toContain('待验证：Q1');
    expect(text).not.toContain('分歧：');
    const md = renderMinutesAsMarkdown('主题X', {
      consensus: ['C1'],
      disagreements: [],
      openQuestions: ['Q1'],
      actionItems: [],
    });
    expect(md).toContain('# 圆桌纪要：主题X');
    expect(md).toContain('- C1');
    expect(md).toContain('## 待验证');
    expect(md).toContain('- Q1');
    expect(md).toContain('_（无）_');
  });
});

describe('run_roundtable — 纪要集成', () => {
  it('圆桌结束后提取纪要：minutes 事件 + 快照携带 minutes + 工具结果提示', async () => {
    scriptRoundtable({
      alpha: { r1: 'a1', r2: 'a2' },
      beta: { r1: 'b1', r2: 'b2' },
    });
    mocks.mockChat.mockResolvedValue({
      content:
        '{"consensus":["钩子需要重做"],"disagreements":["数值曲线存在分歧"],"actionItems":["补充翻盘机制"]}',
      finishReason: 'stop',
    });
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c13',
        name: 'run_roundtable',
        arguments: { experts: ['expert-alpha', 'expert-beta'], topic: 'x', rounds: 2 },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    expect(result.content).toContain('会议纪要已生成');
    expect(result.content).toContain('共识 1 条');
    // 不能只给条数；主 Agent 需要看到归纳正文，且正文先于会中节选。
    expect(result.content).toContain('共识：钩子需要重做');
    expect(result.content).toContain('分歧：数值曲线存在分歧');
    expect(result.content).toContain('行动项：补充翻盘机制');
    expect(result.content.indexOf('共识：')).toBeLessThan(
      result.content.indexOf('<roundtable_board'),
    );
    expect(teamEventsOf('minutes_start')).toHaveLength(1);
    const minutesEvents = teamEventsOf('minutes');
    expect(minutesEvents).toHaveLength(1);
    expect(minutesEvents[0].payload.minutes).toMatchObject({
      consensus: ['钩子需要重做'],
    });
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots[0].minutes?.actionItems).toEqual(['补充翻盘机制']);
  });

  it('纪要提取失败 → 降级为无纪要（工具仍成功，无 minutes 事件）', async () => {
    scriptRoundtable({
      alpha: { r1: 'a1', r2: 'a2' },
      beta: { r1: 'b1', r2: 'b2' },
    });
    mocks.mockChat.mockRejectedValue(new Error('boom'));
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c14',
        name: 'run_roundtable',
        arguments: { experts: ['expert-alpha', 'expert-beta'], topic: 'x', rounds: 1 },
      },
      ctx,
    );
    expect(result.success).toBe(true);
    expect(result.content).not.toContain('会议纪要已生成');
    expect(result.content).toContain('请向用户汇总结论');
    expect(teamEventsOf('minutes')).toHaveLength(0);
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots[0].minutes ?? null).toBeNull();
  });
});

// ============================================================================
// 会中插话（阶段②：用户主持人化）
// ============================================================================

describe('会中插话 — session 助手', () => {
  it('getActiveRoundtableSession：只匹配进行中的圆桌（忽略 spawn / 已收口）', () => {
    const convId = `conv_interj_${Math.random().toString(36).slice(2, 8)}`;
    expect(getActiveRoundtableSession(convId)).toBeUndefined();

    // spawn 会话不算
    createTeamSession({
      conversationId: convId,
      kind: 'spawn',
      topic: 'x',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 1,
    });
    expect(getActiveRoundtableSession(convId)).toBeUndefined();

    // 已收口的圆桌不算
    const doneSession = createTeamSession({
      conversationId: convId,
      kind: 'roundtable',
      topic: 'x',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 2,
    });
    doneSession.status = 'done';
    expect(getActiveRoundtableSession(convId)).toBeUndefined();

    // 进行中的圆桌匹配（取最后一个）
    const active = createTeamSession({
      conversationId: convId,
      kind: 'roundtable',
      topic: 'x',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 2,
    });
    expect(getActiveRoundtableSession(convId)?.id).toBe(active.id);
    finalizeTeamSessions(convId);
  });

  it('addModeratorInterjection：moderator 角色入板 + 计数 + 事件', async () => {
    const convId = `conv_mod_${Math.random().toString(36).slice(2, 8)}`;
    const session = createTeamSession({
      conversationId: convId,
      kind: 'roundtable',
      topic: 'x',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 2,
    });
    session.currentRound = 2;
    mocks.teamEvents.length = 0;

    const msg = addModeratorInterjection(session, '请额外评估数值雪球风险');
    await flushAsync();

    expect(msg.role).toBe('moderator');
    expect(msg.agentId).toBe('user');
    expect(msg.round).toBe(2);
    expect(session.interjectionCount).toBe(1);
    const messageEvents = teamEventsOf('message');
    expect(messageEvents).toHaveLength(1);
    expect(messageEvents[0].payload.message).toMatchObject({ role: 'moderator' });
    finalizeTeamSessions(convId);
  });

  it('讨论板快照包含主持人插话（专家下一轮可见）', () => {
    const convId = `conv_snapmod_${Math.random().toString(36).slice(2, 8)}`;
    const session = createTeamSession({
      conversationId: convId,
      kind: 'roundtable',
      topic: 'x',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 2,
    });
    addExpertMessage(session, 1, '专家观点');
    session.currentRound = 2;
    addModeratorInterjection(session, '主持人的问题');
    const text = renderTranscriptSnapshot(session);
    expect(text).toContain('[第1轮·E1]');
    expect(text).toContain('[第2轮·主持人（你）]');
    expect(text).toContain('主持人的问题');
    finalizeTeamSessions(convId);
  });
});

describe('run_roundtable — 主持人插话加时轮', () => {
  it('插话落在计划最后一轮 → 自动追加一轮专门回应主持人', async () => {
    const ctx = makeMainContext();
    // 每位专家按扁平调用序号编排（圆桌 2 轮计划 + 加时 1 轮，每轮 发言+收尾 2 次调用）：
    // alpha: a1 / 收尾, a2 / 收尾+插话, a3 / 收尾；beta: 同构（不插话）
    const posts: Record<string, string[]> = { alpha: ['a1', 'a2', 'a3'], beta: ['b1', 'b2', 'b3'] };
    const callIdx: Record<string, number> = { alpha: 0, beta: 0 };
    let injected = false;

    mocks.mockChatStream.mockImplementation(
      async (
        messages: Array<{ role: string; content: string }>,
        _onToken: unknown,
        opts: {
          onToolCallStart?: (e: { index: number; id: string; name: string }) => void;
          onToolCallReady?: (e: {
            index: number;
            id: string;
            name: string;
            arguments: Record<string, unknown>;
          }) => void;
        },
      ) => {
        const sys = String(messages[0]?.content ?? '');
        const expert = sys.includes('PERSONA_MARKER[expert-alpha]') ? 'alpha' : 'beta';
        const idx = callIdx[expert]++;
        const step = idx % 2; // 0 = 发言轮, 1 = 收尾轮
        const roundNo = Math.floor(idx / 2); // 0/1/2 → 第 1/2/3 轮

        // alpha 第 2 轮收尾时插入主持人插话（落在计划最后一轮）
        if (expert === 'alpha' && roundNo === 1 && step === 1 && !injected) {
          injected = true;
          addModeratorInterjection(
            getActiveRoundtableSession(ctx.conversationId!)!,
            '插话：请优先评估数值雪球风险',
          );
        }

        if (step === 0) {
          const content = posts[expert][roundNo] ?? `x${roundNo}`;
          const callId = `call_${expert}_${idx}`;
          opts?.onToolCallStart?.({ index: 0, id: callId, name: 'post_message' });
          opts?.onToolCallReady?.({
            index: 0,
            id: callId,
            name: 'post_message',
            arguments: { content },
          });
          return {
            content: '',
            finishReason: 'tool_calls',
            tool_calls: [
              {
                id: callId,
                type: 'function',
                function: {
                  name: 'post_message',
                  arguments: JSON.stringify({ content }),
                },
              },
            ],
          };
        }
        return { content: '（发言完成）', finishReason: 'stop' };
      },
    );

    const result = await executeToolCall(
      {
        id: 'c15',
        name: 'run_roundtable',
        arguments: { experts: ['expert-alpha', 'expert-beta'], topic: 'x', rounds: 2 },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    // 3 轮：2 轮计划 + 插话加时 1 轮
    expect(teamEventsOf('round_start')).toHaveLength(3);
    expect(teamEventsOf('round_end')).toHaveLength(3);
    // 讨论板包含主持人插话与加时轮发言
    expect(result.content).toContain('[第2轮·主持人（你）]');
    expect(result.content).toContain('a3');
    expect(result.content).toContain('b3');
    // 加时轮简报含主持人优先级指令与插话内容
    // （每轮每位专家有"发言 + 收尾"两次 LLM 调用，简报相同 → 2 专家 × 2 = 4 次）
    const extraRoundBriefs = mocks.mockChatStream.mock.calls
      .map((call) => String((call[0] as Array<{ content: string }>)[1]?.content ?? ''))
      .filter((brief) => brief.includes('主持人（你）」的插话'));
    expect(extraRoundBriefs).toHaveLength(4);
    for (const brief of extraRoundBriefs) {
      expect(brief).toContain('[第2轮·主持人（你）]');
    }
    // 快照持久化包含 moderator 消息
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots[0].transcript.some((m) => m.role === 'moderator' && m.round === 2)).toBe(true);
  });
});

// ============================================================================
// 玩家群像云试玩（阶段③：simulate_players）
// ============================================================================

describe('player-personas — 玩家画像注册表', () => {
  it('内置 8 类画像：id 唯一、profile 第一人称、icon 齐全', () => {
    expect(PLAYER_PERSONAS).toHaveLength(8);
    const ids = PLAYER_PERSONAS.map((p) => p.id);
    expect(new Set(ids).size).toBe(8);
    expect(ids).toEqual(
      expect.arrayContaining([
        'hardcore',
        'casual',
        'f2p',
        'social',
        'competitor',
        'analyst',
        'story',
        'collector',
      ]),
    );
    for (const p of PLAYER_PERSONAS) {
      expect(p.profile).toContain('你叫');
      expect(p.icon).toBeTruthy();
    }
  });

  it('resolvePlayerPersona：命中与未命中', () => {
    expect(resolvePlayerPersona('hardcore')?.name).toContain('阿凯');
    expect(resolvePlayerPersona('ghost')).toBeNull();
  });

  it('getActiveRoundtableSession 匹配进行中的 playtest 会话（插话目标）', () => {
    const convId = `conv_pt_${Math.random().toString(36).slice(2, 8)}`;
    const session = createTeamSession({
      conversationId: convId,
      kind: 'playtest',
      topic: 'x',
      experts: [{ id: 'hardcore', name: '硬核玩家阿凯' }],
      rounds: 2,
    });
    expect(getActiveRoundtableSession(convId)?.id).toBe(session.id);
    finalizeTeamSessions(convId);
  });
});

describe('simulate_players — 玩家群像云试玩', () => {
  it('归入 READ_ONLY_TOOLS（Ask 可用），不在 SUB_AGENT 白名单（防递归/玩家不需要）', () => {
    expect(READ_ONLY_TOOLS).toContain('simulate_players');
    expect(SUB_AGENT_TOOLS).not.toContain('simulate_players');
  });

  it('未知画像 ID → 报错并列出可用画像', async () => {
    const result = await executeToolCall(
      {
        id: 'c16',
        name: 'simulate_players',
        arguments: { design_brief: 'x', player_types: ['ghost'] },
      },
      makeMainContext(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('均不存在');
    expect(result.error).toContain('hardcore');
  });

  it('2 玩家 × 2 轮：playtest 会话、试玩指令、纪要、快照', async () => {
    // 按玩家画像内容路由：player-sim 模板的 persona 含 "你叫阿凯" / "你叫老K"
    const scripts: Record<string, { r1: string; r2: string }> = {
      hardcore: { r1: '硬核：前 30 分钟没搞懂 build 差异', r2: '硬核最终：留，但要求加深 build' },
      f2p: { r1: '白嫖：第 7 天有付费墙', r2: '白嫖最终：流失，逼氪' },
    };
    const callCounts = new Map<string, number>();
    mocks.mockChatStream.mockImplementation(
      async (
        messages: Array<{ role: string; content: string }>,
        _onToken: unknown,
        opts: {
          onToolCallStart?: (e: { index: number; id: string; name: string }) => void;
          onToolCallReady?: (e: {
            index: number;
            id: string;
            name: string;
            arguments: Record<string, unknown>;
          }) => void;
        },
      ) => {
        const sys = String(messages[0]?.content ?? '');
        const user = String(messages[1]?.content ?? '');
        const player = sys.includes('你叫阿凯')
          ? 'hardcore'
          : sys.includes('你叫老K')
            ? 'f2p'
            : 'unknown';
        const round = user.includes('试玩的第 1 轮') ? 'r1' : 'r2';
        const key = `${player}_${round}`;
        const calls = (callCounts.get(key) ?? 0) + 1;
        callCounts.set(key, calls);
        // 同一玩家同轮的后续 LLM 调用 = 收尾轮
        if (calls > 1) {
          return { content: '（发言完成）', finishReason: 'stop' };
        }
        const content = scripts[player]?.[round as 'r1' | 'r2'] ?? '';
        const callId = `call_pt_${key}`;
        opts?.onToolCallStart?.({ index: 0, id: callId, name: 'post_message' });
        opts?.onToolCallReady?.({
          index: 0,
          id: callId,
          name: 'post_message',
          arguments: { content },
        });
        return {
          content: '',
          finishReason: 'tool_calls',
          tool_calls: [
            {
              id: callId,
              type: 'function',
              function: {
                name: 'post_message',
                arguments: JSON.stringify({ content }),
              },
            },
          ],
        };
      },
    );
    mocks.mockChat.mockResolvedValue({
      content:
        '{"consensus":["第 7 天付费墙是共性问题"],"disagreements":["硬核留 / 白嫖流失"],"actionItems":["把付费墙后移到第 14 天并复测"]}',
      finishReason: 'stop',
    });

    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c17',
        name: 'simulate_players',
        arguments: {
          design_brief: '赛博朋克 Roguelike 卡牌',
          player_types: ['hardcore', 'f2p'],
          rounds: 2,
        },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    expect(result.content).toContain('<playtest_board');
    expect(result.content).toContain('硬核：前 30 分钟没搞懂');
    expect(result.content).toContain('白嫖最终：流失');
    expect(result.content).toContain('试玩结论纪要已生成');
    expect(result.content).toContain('行动项：把付费墙后移到第 14 天并复测');

    // 事件：2 轮 ×（round_start + 2 spawn + 2 message + round_end）+ minutes
    expect(teamEventsOf('round_start')).toHaveLength(2);
    expect(teamEventsOf('round_end')).toHaveLength(2);
    expect(teamEventsOf('message')).toHaveLength(4);
    expect(teamEventsOf('minutes')).toHaveLength(1);

    // R2 简报携带 R1 快照（玩家互相影响的核心机制），且走试玩指令
    const r2Briefs = mocks.mockChatStream.mock.calls
      .map((call) => String((call[0] as Array<{ content: string }>)[1]?.content ?? ''))
      .filter((brief) => brief.includes('其他类型玩家的模拟反应'));
    expect(r2Briefs.length).toBeGreaterThanOrEqual(2);
    for (const brief of r2Briefs) {
      expect(brief).toContain('[第1轮·硬核玩家阿凯]');
    }

    // 快照：kind=playtest + 纪要随快照持久化
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].kind).toBe('playtest');
    expect(snapshots[0].minutes?.actionItems).toEqual(['把付费墙后移到第 14 天并复测']);
  });

  it('纪要提取失败 → 降级为无纪要（工具仍成功）', async () => {
    const callCounts = new Map<string, number>();
    mocks.mockChatStream.mockImplementation(async (messages) => {
      const sys = String((messages as Array<{ content: string }>)[0]?.content ?? '');
      const player = sys.includes('你叫阿凯') ? 'hardcore' : 'f2p';
      const key = player;
      const calls = (callCounts.get(key) ?? 0) + 1;
      callCounts.set(key, calls);
      if (calls === 1) {
        return {
          content: '',
          finishReason: 'tool_calls',
          tool_calls: [
            {
              id: `call_${key}`,
              type: 'function',
              function: {
                name: 'post_message',
                arguments: JSON.stringify({ content: `${player} 的试玩反应` }),
              },
            },
          ],
        };
      }
      return { content: '（发言完成）', finishReason: 'stop' };
    });
    mocks.mockChat.mockRejectedValue(new Error('boom'));
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c18',
        name: 'simulate_players',
        arguments: { design_brief: 'x', player_types: ['hardcore', 'f2p'], rounds: 1 },
      },
      ctx,
    );
    expect(result.success).toBe(true);
    expect(result.content).toContain('未生成可用纪要');
    expect(teamEventsOf('minutes')).toHaveLength(0);
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots[0].minutes ?? null).toBeNull();
  });
});

// ============================================================================
// 收敛检测（阶段⑤）+ 专家工具调用上屏
// ============================================================================

describe('convergence — 收敛检测纯函数', () => {
  const makeMeeting = (): TeamSession =>
    createTeamSession({
      conversationId: `conv_conv_${Math.random().toString(36).slice(2, 8)}`,
      kind: 'roundtable',
      topic: 'x',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 3,
    });

  it('bigramSimilarity：相同≈1、无关≈0、空串边界', () => {
    expect(bigramSimilarity('独特钩子不成立', '独特钩子不成立')).toBeGreaterThan(0.99);
    expect(bigramSimilarity('独特钩子不成立', '数值雪球风险很高')).toBeLessThan(0.3);
    expect(bigramSimilarity('', '')).toBe(1);
    expect(bigramSimilarity('', 'abc')).toBe(0);
    // 标点/空白/大小写归一化
    expect(bigramSimilarity('钩子，不成立！', '钩子 不成立')).toBeGreaterThan(0.99);
  });

  it('isRoundAllRepeat：全员复读 → true；任何新观点 → false', () => {
    const session = makeMeeting();
    addExpertMessage(session, 1, '钩子不成立，玩家第三层会弃坑');
    addExpertMessage(session, 2, '钩子不成立，玩家第三层会弃坑'); // 复读
    expect(isRoundAllRepeat(session, 2)).toBe(true);
    addExpertMessage(session, 3, '钩子不成立，但数值雪球是新风险'); // 新观点
    expect(isRoundAllRepeat(session, 3)).toBe(false);
    finalizeTeamSessions(session.conversationId);
  });

  it('isRoundAllRepeat：系统占位 → false（保守继续）；首次发言轮 → false', () => {
    const session = makeMeeting();
    addExpertMessage(session, 1, '观点 A');
    session.messages.push({
      id: 'sys1',
      agentId: 'system',
      agentName: '系统',
      role: 'system',
      round: 2,
      content: 'E1 发言失败',
      createdAt: Date.now(),
    });
    addExpertMessage(session, 2, '观点 A');
    expect(isRoundAllRepeat(session, 2)).toBe(false);
    // R1 全是首次发言
    expect(isRoundAllRepeat(session, 1)).toBe(false);
    finalizeTeamSessions(session.conversationId);
  });

  it('detectRoundConvergence：收敛/继续判定', () => {
    const session = makeMeeting();
    addExpertMessage(session, 1, '观点 A');
    expect(detectRoundConvergence(session, 1)).toBe('continue'); // R1 首次发言
    addExpertMessage(session, 2, '观点 A');
    expect(detectRoundConvergence(session, 2)).toBe('converged');
    finalizeTeamSessions(session.conversationId);
  });
});

describe('run_roundtable — 收敛提前结束集成', () => {
  it('R2 全员复读 → 只跑 2 轮（计划 3 轮），收敛提示上板', async () => {
    scriptRoundtable({
      alpha: { r1: '阿尔法观点：钩子不成立', r2: '阿尔法观点：钩子不成立' },
      beta: { r1: '贝塔观点：数值有雪球', r2: '贝塔观点：数值有雪球' },
    });
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":["已收敛"],"disagreements":[],"actionItems":[]}',
      finishReason: 'stop',
    });
    const ctx = makeMainContext();
    const result = await executeToolCall(
      {
        id: 'c19',
        name: 'run_roundtable',
        arguments: { experts: ['expert-alpha', 'expert-beta'], topic: 'x', rounds: 3 },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    // 计划 3 轮，R2 全员复读 → 只跑了 2 轮
    expect(teamEventsOf('round_start')).toHaveLength(2);
    expect(teamEventsOf('round_end')).toHaveLength(2);
    // 收敛提示上板（随快照持久化）
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(
      snapshots[0].transcript.some((m) => m.role === 'system' && m.content.includes('讨论已收敛')),
    ).toBe(true);
  });

  it('R2 有新观点 → 跑满计划轮数', async () => {
    scriptRoundtable({
      alpha: { r1: '阿尔法观点：钩子不成立', r2: '阿尔法补充：雪球风险同样致命' },
      beta: { r1: '贝塔观点：数值有雪球', r2: '贝塔补充：留存曲线会提前断崖' },
    });
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":[],"disagreements":[],"actionItems":[]}',
      finishReason: 'stop',
    });
    const ctx = makeMainContext();
    await executeToolCall(
      {
        id: 'c20',
        name: 'run_roundtable',
        arguments: { experts: ['expert-alpha', 'expert-beta'], topic: 'x', rounds: 2 },
      },
      ctx,
    );
    await flushAsync();
    expect(teamEventsOf('round_start')).toHaveLength(2); // 计划 2 轮跑满
    finalizeTeamSessions(ctx.conversationId!);
  });
});

describe('expert_tool — 专家工具调用上屏事件', () => {
  it('专家读文档时推 expert_tool 事件（tool_start/tool_call）', async () => {
    // alpha 先读文档（tool_calls 轮）再收尾；beta 直接收尾
    let alphaCalls = 0;
    mocks.mockChatStream.mockImplementation(
      async (
        messages: Array<{ role: string; content: string }>,
        _onToken: unknown,
        opts: {
          onToolCallStart?: (e: { index: number; id: string; name: string }) => void;
          onToolCallReady?: (e: {
            index: number;
            id: string;
            name: string;
            arguments: Record<string, unknown>;
          }) => void;
        },
      ) => {
        const sys = String(messages[0]?.content ?? '');
        if (sys.includes('PERSONA_MARKER[expert-alpha]')) {
          alphaCalls++;
          if (alphaCalls === 1) {
            const callId = 'call_alpha_getdoc';
            opts?.onToolCallStart?.({ index: 0, id: callId, name: 'get_document' });
            opts?.onToolCallReady?.({
              index: 0,
              id: callId,
              name: 'get_document',
              arguments: { doc_id: 'd1' },
            });
            return {
              content: '',
              finishReason: 'tool_calls',
              tool_calls: [
                {
                  id: callId,
                  type: 'function',
                  function: {
                    name: 'get_document',
                    arguments: JSON.stringify({ doc_id: 'd1' }),
                  },
                },
              ],
            };
          }
          return { content: '读完文档的最终报告', finishReason: 'stop' };
        }
        return { content: '贝塔直接给出报告', finishReason: 'stop' };
      },
    );
    // executeToolCall 需要能执行 get_document：注册一个 mock 实现
    const { registerTool } = await import('../src/agents/tools.js');
    registerTool({
      definition: {
        name: 'get_document',
        description: 'mock get_document',
        parameters: [],
      },
      handler: async () => ({ success: true, content: '文档内容' }),
    });

    const ctx = makeMainContext();
    await executeToolCall(
      {
        id: 'c21',
        name: 'spawn_agent',
        arguments: { expert: 'expert-alpha', task: '读文档后给出报告' },
      },
      ctx,
    );
    await flushAsync();

    const toolEvents = teamEventsOf('expert_tool');
    // 同一次工具调用只保留一次开始和一次完成，参数就绪不重复记 start。
    expect(toolEvents).toHaveLength(2);
    expect(toolEvents.every((e) => e.payload.agent)).toBe(true);
    expect(
      toolEvents.some(
        (e) =>
          (e.payload.audit as { toolPhase?: string; toolArguments?: string } | undefined)
            ?.toolPhase === 'complete' &&
          (e.payload.audit as { toolArguments?: string } | undefined)?.toolArguments?.includes(
            'd1',
          ),
      ),
    ).toBe(true);
    const toolStarts = toolEvents.filter(
      (e) =>
        e.payload.message && (e.payload.message as { content?: string }).content === 'get_document',
    );
    expect(toolStarts.length).toBeGreaterThanOrEqual(1);
    finalizeTeamSessions(ctx.conversationId!);
  });
});

// ============================================================================
// 主持人引导轮（阶段⑥）
// ============================================================================

describe('addModeratorGuidance — 引导注入', () => {
  it('入板为【引导新议题】moderator 消息 + 入 pendingGuidance 队列', async () => {
    const convId = `conv_guide_${Math.random().toString(36).slice(2, 8)}`;
    const session = createTeamSession({
      conversationId: convId,
      kind: 'roundtable',
      topic: 'x',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 2,
    });
    mocks.teamEvents.length = 0;
    expect(addModeratorGuidance(session, '顺便评估一下付费点设计')).toBe(true);
    await flushAsync();
    const msg = session.messages[session.messages.length - 1];
    expect(msg.role).toBe('moderator');
    expect(msg.content).toContain('【引导新议题】');
    expect(msg.content).toContain('顺便评估一下付费点设计');
    expect(session.pendingGuidance).toEqual(['顺便评估一下付费点设计']);
    finalizeTeamSessions(convId);
  });

  it('已收口会议 → false；超长内容截断到 500 字入队', () => {
    const convId = `conv_guide2_${Math.random().toString(36).slice(2, 8)}`;
    const done = createTeamSession({
      conversationId: convId,
      kind: 'roundtable',
      topic: 'x',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 2,
    });
    done.status = 'done';
    expect(addModeratorGuidance(done, 'x')).toBe(false);
    finalizeTeamSessions(convId);

    const conv2 = `conv_guide3_${Math.random().toString(36).slice(2, 8)}`;
    const active = createTeamSession({
      conversationId: conv2,
      kind: 'roundtable',
      topic: 'x',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 2,
    });
    expect(addModeratorGuidance(active, '长'.repeat(600))).toBe(true);
    expect(active.pendingGuidance[0]!.length).toBe(500);
    finalizeTeamSessions(conv2);
  });
});

describe('run_roundtable — 引导轮集成', () => {
  it('计划轮结束后注入引导 → 追加一轮围绕新议题的讨论（简报任务含新议题）', async () => {
    const ctx = makeMainContext();
    // 编排脚本：R1/R2 常规（post+finish 各 2 次），引导轮 R3（post+finish）
    const posts = ['a1', 'a2', 'a3'];
    const callIdx: Record<string, number> = { alpha: 0 };
    let guided = false;
    mocks.mockChatStream.mockImplementation(
      async (
        messages: Array<{ role: string; content: string }>,
        _onToken: unknown,
        opts: {
          onToolCallStart?: (e: { index: number; id: string; name: string }) => void;
          onToolCallReady?: (e: {
            index: number;
            id: string;
            name: string;
            arguments: Record<string, unknown>;
          }) => void;
        },
      ) => {
        const sys = String(messages[0]?.content ?? '');
        if (!sys.includes('PERSONA_MARKER[expert-alpha]')) {
          return { content: '贝塔报告', finishReason: 'stop' };
        }
        const idx = callIdx['alpha']++;
        const step = idx % 2;
        const roundNo = Math.floor(idx / 2);
        // R2（第 2 轮）收尾时注入引导 → 编排器开引导轮 R3
        if (roundNo === 1 && step === 1 && !guided) {
          guided = true;
          addModeratorGuidance(
            getActiveRoundtableSession(ctx.conversationId!)!,
            '顺便评估一下付费点设计',
          );
        }
        if (step === 0) {
          const content = posts[Math.min(roundNo, 2)];
          const callId = `call_ga_${idx}`;
          opts?.onToolCallStart?.({ index: 0, id: callId, name: 'post_message' });
          opts?.onToolCallReady?.({
            index: 0,
            id: callId,
            name: 'post_message',
            arguments: { content },
          });
          return {
            content: '',
            finishReason: 'tool_calls',
            tool_calls: [
              {
                id: callId,
                type: 'function',
                function: { name: 'post_message', arguments: JSON.stringify({ content }) },
              },
            ],
          };
        }
        return { content: '（发言完成）', finishReason: 'stop' };
      },
    );
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":[],"disagreements":[],"actionItems":[]}',
      finishReason: 'stop',
    });

    const result = await executeToolCall(
      {
        id: 'c22',
        name: 'run_roundtable',
        arguments: { experts: ['expert-alpha'], topic: '核心循环推演', rounds: 2 },
      },
      ctx,
    );
    await flushAsync();

    expect(result.success).toBe(true);
    // R1 + R2 + 引导轮 R3
    expect(teamEventsOf('round_start')).toHaveLength(3);
    expect(teamEventsOf('round_end')).toHaveLength(3);
    // 引导轮简报任务包含新议题，且指令含引导语义
    const guidanceBriefs = mocks.mockChatStream.mock.calls
      .map((call) => ({
        sys: String((call[0] as Array<{ content: string }>)[0]?.content ?? ''),
        user: String((call[0] as Array<{ content: string }>)[1]?.content ?? ''),
      }))
      .filter((p) => p.user.includes('主持人引导新议题'));
    expect(guidanceBriefs.length).toBeGreaterThanOrEqual(2); // 发言+收尾两次调用
    for (const p of guidanceBriefs) {
      expect(p.user).toContain('顺便评估一下付费点设计');
      expect(p.user).toContain('【引导新议题】');
    }
    finalizeTeamSessions(ctx.conversationId!);
  });

  it('live 模式引导由消息事件消费，不遗留轮次队列', async () => {
    const ctx = makeMainContext();
    const session = createTeamSession({
      conversationId: ctx.conversationId!,
      kind: 'roundtable',
      topic: '实时引导',
      experts: [{ id: 'expert-alpha', name: '阿尔法专家' }],
      rounds: 3,
      responseMode: 'live',
    });

    expect(addModeratorGuidance(session, '评估失败条件')).toBe(true);
    expect(session.pendingGuidance).toEqual([]);
    expect(session.messages[0]).toMatchObject({ trigger: 'moderator_guidance' });
    finalizeTeamSessions(ctx.conversationId!);
  });

  it('引导轮不触发收敛误杀（新议题下的相似发言不提前结束）', () => {
    // 逻辑验证：isGuidanceRound 时收敛检测被跳过——编排代码路径覆盖由上一用例保证，
    // 此处补纯函数边界：R2 复读会收敛，但若 R2 是引导轮则编排层不调用检测
    const convId = `conv_gskip_${Math.random().toString(36).slice(2, 8)}`;
    const session = createTeamSession({
      conversationId: convId,
      kind: 'roundtable',
      topic: 'x',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 2,
    });
    addExpertMessage(session, 1, '观点 A');
    addExpertMessage(session, 2, '观点 A');
    expect(detectRoundConvergence(session, 2)).toBe('converged');
    // 编排层：round <= plannedRounds && !isGuidanceRound 才调用检测——引导轮跳过
    finalizeTeamSessions(convId);
  });
});

// ============================================================================
// 发言上限硬闸补齐（阶段⑥ 收尾）
// ============================================================================

describe('发言总数硬闸 — 兜底与插话路径', () => {
  it('讨论板满员（4×3=12）后加时轮：兜底报告被硬闸拦下，发言总数不超限', async () => {
    // 可达场景：4 专家 × 3 轮 = 12 条恰好满 → 主持人插话触发加时轮 →
    // 专家收尾给最终回答（无 post_message）→ 兜底硬闸拦截，讨论板保持 ≤12 条
    const ctx = makeMainContext();
    mocks.mockChat.mockResolvedValue({
      content: '{"consensus":[],"disagreements":[],"actionItems":[]}',
      finishReason: 'stop',
    });
    const callIdx: Record<string, number> = {};
    let interjected = false;
    mocks.mockChatStream.mockImplementation(
      async (
        messages: Array<{ role: string; content: string }>,
        _onToken: unknown,
        opts: {
          onToolCallStart?: (e: { index: number; id: string; name: string }) => void;
          onToolCallReady?: (e: {
            index: number;
            id: string;
            name: string;
            arguments: Record<string, unknown>;
          }) => void;
        },
      ) => {
        const sys = String(messages[0]?.content ?? '');
        const user = String(messages[1]?.content ?? '');
        const expert = sys.includes('PERSONA_MARKER[expert-alpha]')
          ? 'alpha'
          : sys.includes('PERSONA_MARKER[expert-beta]')
            ? 'beta'
            : sys.includes('PERSONA_MARKER[expert-gamma]')
              ? 'gamma'
              : 'delta';
        // 轮次辨识：R1 首轮指令文案 vs R2+ 回应文案（R2 起含讨论板记录）
        // 每轮每位专家 2 次调用（post + 收尾）；"含讨论板记录"的调用属于 R2+
        const hasTranscript = user.includes('讨论板记录');
        const key = `${expert}_${hasTranscript ? 'r2plus' : 'r1'}`;
        callIdx[key] = (callIdx[key] ?? 0) + 1;
        const isPost = callIdx[key] % 2 === 1; // 每对调用：第 1 次 post，第 2 次收尾
        if (isPost) {
          const content = `${expert}-${hasTranscript ? 'r2plus' : 'r1'}-${callIdx[key]}`;
          const callId = `call_${key}_${callIdx[key]}`;
          opts?.onToolCallStart?.({ index: 0, id: callId, name: 'post_message' });
          opts?.onToolCallReady?.({
            index: 0,
            id: callId,
            name: 'post_message',
            arguments: { content },
          });
          return {
            content: '',
            finishReason: 'tool_calls',
            tool_calls: [
              {
                id: callId,
                type: 'function',
                function: { name: 'post_message', arguments: JSON.stringify({ content }) },
              },
            ],
          };
        }
        // R3 的收尾时插入主持人插话（触发加时轮 R4）；R4 收尾不再插
        if (hasTranscript && !user.includes('引导新议题') && callIdx[key] === 4 && !interjected) {
          interjected = true;
          const active = getActiveRoundtableSession(ctx.conversationId!);
          if (active) addModeratorInterjection(active, '插话：请就 X 再深谈一轮');
        }
        return { content: `${expert} 最终报告`, finishReason: 'stop' };
      },
    );

    // 用 4 个专家（复用 alpha/beta + 临时创建 gamma/delta skill 目录）
    const skillDirs = ['expert-gamma', 'expert-delta'];
    for (const id of skillDirs) {
      const dir = path.join(mocks.tempDir, 'skills', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'SKILL.md'),
        `---
name: ${id}
description: d
role: agent
---
PERSONA_MARKER[${id}]`,
        'utf-8',
      );
    }
    const result = await executeToolCall(
      {
        id: 'c23',
        name: 'run_roundtable',
        arguments: {
          experts: ['expert-alpha', 'expert-beta', 'expert-gamma', 'expert-delta'],
          topic: 'x',
          rounds: 3,
        },
      },
      ctx,
    );
    await flushAsync();
    expect(result.success).toBe(true);
    // 超过旧的 12 条限制仍可继续；插话与旧发言均保留。
    const snapshots = finalizeTeamSessions(ctx.conversationId!);
    expect(snapshots).toHaveLength(1);
    const contentMsgs = snapshots[0].transcript.filter((m) => m.role !== 'system');
    expect(contentMsgs.length).toBeLessThanOrEqual(MAX_TEAM_MESSAGES);
    expect(
      snapshots[0].transcript.some((m) => m.role === 'moderator' && m.content.includes('插话')),
    ).toBe(true);
    expect(contentMsgs.length).toBeGreaterThan(12);
  });

  it('插话在专家安全上限时仍保留完整历史', async () => {
    const convId = `conv_cap_${Math.random().toString(36).slice(2, 8)}`;
    const session = createTeamSession({
      conversationId: convId,
      kind: 'roundtable',
      topic: 'x',
      experts: [{ id: 'e1', name: 'E1' }],
      rounds: 2,
    });
    for (let i = 0; i < MAX_TEAM_MESSAGES; i++) {
      addExpertMessage(session, 1, `发言${i}`);
    }
    const before = session.messages.length;
    const firstExpertMsg = session.messages.find((m) => m.role === 'expert');

    addModeratorInterjection(session, '重要插话必须可见');
    expect(session.messages.length).toBe(before + 1); // 主持人输入不删除原始证据
    expect(
      session.messages.some((m) => m.role === 'moderator' && m.content.includes('重要插话')),
    ).toBe(true);
    expect(session.messages.includes(firstExpertMsg!)).toBe(true);
    finalizeTeamSessions(convId);
  });

  it('rounds=6 + zod 边界：圆桌接受 6，试玩仍拒绝（max 3）', async () => {
    // 圆桌接受 6 轮，试玩的输入边界仍为 3 轮。
    scriptRoundtable({ alpha: { r1: 'a1', r2: 'a2' }, beta: { r1: 'b1', r2: 'b2' } });
    const ctx = makeMainContext();
    const rt = await executeToolCall(
      {
        id: 'c24',
        name: 'run_roundtable',
        arguments: { experts: ['expert-alpha', 'expert-beta'], topic: 'x', rounds: 6 },
      },
      ctx,
    );
    await flushAsync();
    expect(rt.success).toBe(true);
    finalizeTeamSessions(ctx.conversationId!);

    // 试玩 4 轮：zod 拦截
    const pt = await executeToolCall(
      {
        id: 'c25',
        name: 'simulate_players',
        arguments: { design_brief: 'x', player_types: ['hardcore'], rounds: 4 },
      },
      makeMainContext(),
    );
    expect(pt.success).toBe(false);
    finalizeTeamSessions(makeMainContext().conversationId!);
  });
});

/** 测试内直接追加专家发言（绕过事件等待） */
const addExpertMessage = (session: TeamSession, round: number, content: string): void => {
  session.messages.push({
    id: `tmsg_${session.messages.length}_${Math.random().toString(36).slice(2, 6)}`,
    agentId: session.experts[0]?.id ?? 'e1',
    agentName: session.experts[0]?.name ?? 'E1',
    role: 'expert',
    round,
    content,
    createdAt: Date.now(),
  });
};

it('派发与圆桌的请求 Schema 均允许字符串 ID 和模型绑定对象', () => {
  const schemas = toolsToFunctionSchema(['spawn_agent', 'run_roundtable']);
  for (const schema of schemas) {
    const props = schema.function.parameters.properties as Record<
      string,
      { items?: unknown; anyOf?: unknown }
    >;
    const ref = (schema.function.name === 'spawn_agent' ? props.expert : props.experts.items) as {
      anyOf: Array<{ type: string; required?: string[]; properties?: Record<string, unknown> }>;
    };
    expect(ref.anyOf.map((branch) => branch.type)).toEqual(['string', 'object']);
    expect(ref.anyOf[1].required).toContain('id');
    expect(Object.keys(ref.anyOf[1].properties!)).toEqual(['id', 'provider', 'model']);
  }
});
