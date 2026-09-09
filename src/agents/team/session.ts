/**
 * 多智能体协作：Team Session（共享讨论板）管理
 *
 * 设计要点（见 docs/MULTI-AGENT.md）：
 * - 一个 TeamSession = 主 Agent 一次回复流中的一次协作（单点派发或一场圆桌）
 * - 专家之间通过共享讨论板交流：每轮 spawn 专家时把讨论板快照注入其任务简报，
 *   专家用 post_message 工具发言写入讨论板
 * - 生命周期：工具 handler 创建（session_start）→ 协作进行 → chat.ts 流结束时
 *   finalizeTeamSessions（session_end + 返回快照供持久化到 messages.agent_meta）
 * - 事件通过 chat:team-update 广播到渲染进程（内嵌讨论时间线的数据源），
 *   不经 chat.ts 的 onStatus 链路（那是有序单流语义，多路并发会交错）
 * - 持久化只进 agent_meta 列，不进 LLM 上下文（讨论板内容靠快照按需注入）
 */
import { logger } from '../../utils/logger.js';
import { generateId } from '../../main/services/id.js';
import type { TeamMinutes } from './minutes.js';

export type TeamSessionKind = 'spawn' | 'roundtable' | 'playtest';
/** moderator = 主持人（用户本人）的会中插话，优先级高于专家发言 */
export type TeamMessageRole = 'expert' | 'system' | 'moderator';
export type TeamSessionStatus = 'active' | 'done' | 'cancelled';

/** 专家引用（session 内流转的最小身份） */
export interface TeamExpertRef {
  id: string;
  name: string;
  icon?: string;
  /** 专家级模型绑定：指定供应商 id（空 = 主模型；会议级覆盖时同步更新） */
  provider?: string;
  /** 专家级模型绑定：模型名（供应商槽位记忆模型或显式指定） */
  model?: string;
}

/** 讨论板上一条发言 */
export interface TeamMessage {
  id: string;
  /** 专家 skill id 或 'system'（系统提示） */
  agentId: string;
  agentName: string;
  icon?: string;
  role: TeamMessageRole;
  /** 第几轮发言（从 1 开始） */
  round: number;
  content: string;
  createdAt: number;
  /** 专家单次运行的稳定 ID；同一 turn 最多允许一条正式发言。 */
  turnId?: string;
  /** 事件驱动实时会议中，本条发言直接回应的讨论板消息。 */
  replyToMessageId?: string;
  /** 初始观点为 0；每经过一次专家回应递增，用于限制回应链深度。 */
  responseDepth?: number;
  /** 发言为何被触发，供主持调度审计与前端解释。 */
  trigger?: 'initial' | 'expert_message' | 'moderator_interjection' | 'moderator_guidance';
  /** 专家在正式发言中声明的项目证据或外部来源，最多保留 5 条。 */
  evidence?: string[];
}

export interface TeamExpertState {
  /** 专家最近一轮的正式立场（仅保存短文本，不保存完整 ReAct 历史） */
  position: string;
  /** 专家最近一次发言后仍未解决的问题 */
  unresolved: string;
  /** 最近一次已使用的只读工具名，避免后续轮次重复取证 */
  toolsUsed: string[];
  /** 该专家已消费到的讨论板消息数量 */
  messageCursor: number;
}

export interface TeamAuditData {
  messageCount?: number;
  cursor?: number;
  trigger?: string;
  outcome?: 'posted' | 'fallback' | 'failed' | 'skipped';
  error?: string;
  durationMs?: number;
  toolName?: string;
  toolPhase?: 'start' | 'complete';
  toolArguments?: string;
  toolResult?: string;
  success?: boolean;
  action?: 'schedule' | 'start' | 'skip_duplicate' | 'stop_depth' | 'stop_budget';
  replyToMessageId?: string;
  responderIds?: string[];
  reason?: string;
}

export interface TeamAuditEntry extends TeamAuditData {
  event: 'round_snapshot' | 'expert_brief' | 'expert_done' | 'expert_tool' | 'host_action';
  round: number;
  eventAt: number;
  elapsedMs: number;
  agentId?: string;
  agentName?: string;
}

export interface TeamSession {
  id: string;
  conversationId: string;
  /** Live-event ownership. Empty only in isolated legacy/unit-test sessions. */
  projectId: string | null;
  requestId: string;
  kind: TeamSessionKind;
  topic: string;
  experts: TeamExpertRef[];
  /** 计划轮数（spawn 恒为 1） */
  rounds: number;
  responseMode: 'rounds' | 'live';
  /** 当前进行到的轮次 */
  currentRound: number;
  messages: TeamMessage[];
  status: TeamSessionStatus;
  /** 子 Agent 累计 token 消耗（估算），用于成本提示 */
  totalTokens: number;
  startedAt: number;
  /** 圆桌结构化纪要（共识/分歧/行动项），run_roundtable 结束时提取；spawn 无纪要 */
  minutes?: TeamMinutes | null;
  /** 主持人会中插话计数（加时轮判断：插话落在最后一轮时追加一轮回应） */
  interjectionCount: number;
  /** 待处理的主持人引导议题队列（阶段⑥：引导轮 = 围绕新议题追加一轮讨论） */
  pendingGuidance: string[];
  /** 每位参会者的持续会议内工作状态 */
  expertStates: Record<string, TeamExpertState>;
  /** 可持久化的会议调度审计；不包含高频流式草稿。 */
  auditTrail: TeamAuditEntry[];
  /** 仅运行期使用的专家 turn 自增序号，不进入持久化快照。 */
  turnSequence: number;
  /** 讨论调度器仍可消费主持输入；纪要阶段开始前关闭。 */
  acceptingInput: boolean;
}

/** 持久化到 messages.agent_meta 的可序列化快照 */
export interface TeamSessionSnapshot {
  id: string;
  kind: TeamSessionKind;
  topic: string;
  experts: TeamExpertRef[];
  rounds: number;
  responseMode?: 'rounds' | 'live';
  status: TeamSessionStatus;
  totalTokens: number;
  transcript: TeamMessage[];
  expertStates?: Record<string, TeamExpertState>;
  auditTrail?: TeamAuditEntry[];
  minutes?: TeamMinutes | null;
}

/** 推送到渲染进程的事件载荷（chat:team-update 通道） */
export interface TeamUpdateEvent {
  projectId: string | null;
  conversationId: string;
  requestId: string;
  event:
    | 'session_start'
    | 'expert_spawn'
    | 'message'
    | 'round_start'
    | 'round_end'
    | 'round_snapshot'
    | 'expert_brief'
    | 'expert_stream'
    | 'expert_done'
    | 'host_action'
    | 'session_end'
    | 'minutes_start'
    | 'minutes'
    /** 阶段⑤：专家的工具调用活动（占位卡实时状态，不落讨论板） */
    | 'expert_tool';
  sessionId: string;
  kind: TeamSessionKind;
  topic: string;
  /** 完整参会者名单，供右侧会议驾驶舱重建参与者状态。 */
  experts: TeamExpertRef[];
  rounds: number;
  responseMode: 'rounds' | 'live';
  currentRound: number;
  /** 事件发生时间与距会议开始耗时，用于首反馈/首观点性能观测 */
  eventAt: number;
  elapsedMs: number;
  agent?: TeamExpertRef;
  message?: TeamMessage;
  /** minutes 事件携带的结构化纪要 */
  minutes?: TeamMinutes;
  /** session_end 事件的终态：done=正常完成 / cancelled=用户取消或失败 */
  status?: TeamSessionStatus;
  /** 会议审计信息；仅描述调度边界，不携带完整提示词或工具结果 */
  audit?: TeamAuditData;
  /** 正式发言的流式预览增量；只有 post_message.content 会进入该字段。 */
  delta?: string;
}

/** 专家执行异常保护上限；正常会议由计划轮次和调度预算结束。 */
export const MAX_TEAM_MESSAGES = 96;
/** 讨论板快照注入专家简报时的最大字符数（超出从最早开始截断） */
export const TRANSCRIPT_SNAPSHOT_MAX_CHARS = 6000;

/**
 * 每个对话当前流式回合内创建的 sessions（按创建顺序）。
 * 由 chat.ts 在流结束时 finalize（emit session_end + 消费快照持久化），
 * 对话删除/清空时由 conversation-state 清理。
 */
const sessionsByConversation = new Map<string, TeamSession[]>();

type TeamMessageListener = (message: TeamMessage) => void;
/** 运行期消息订阅不进入 session 快照，供事件驱动主持调度器监听正式落板。 */
const messageListeners = new WeakMap<TeamSession, Set<TeamMessageListener>>();

export const subscribeTeamMessages = (
  session: TeamSession,
  listener: TeamMessageListener,
): (() => void) => {
  const listeners = messageListeners.get(session) ?? new Set<TeamMessageListener>();
  listeners.add(listener);
  messageListeners.set(session, listeners);
  return () => listeners.delete(listener);
};

const notifyTeamMessageListeners = (session: TeamSession, message: TeamMessage): void => {
  for (const listener of messageListeners.get(session) ?? []) {
    try {
      listener(message);
    } catch (error) {
      logger.warn({ error, sessionId: session.id }, 'Team message listener 执行失败');
    }
  }
};

/**
 * 推送事件到渲染进程；窗口未就绪时安全跳过。
 * 与 key-settings.ts 的 emitToRenderer 同一模式：非 IPC 上下文的工具 handler
 * 也需要推事件，直接动态 import main 模块 getter 避免循环依赖。
 *
 * 注意：必须缓存 import promise——圆桌场景会在同一 tick 内连续 emit 多条事件
 * （session_start / expert_spawn × N / message），每次重新 import 会导致并发的
 * 模块加载竞态，只有第一条事件能送达。失败时清空缓存以便下次重试。
 */
let mainModulePromise: Promise<typeof import('../../main/main.js')> | null = null;
const emitToRenderer = (channel: string, payload: unknown): void => {
  if (!mainModulePromise) {
    mainModulePromise = import('../../main/main.js');
    mainModulePromise.catch(() => {
      mainModulePromise = null;
    });
  }
  void mainModulePromise
    .then(({ getMainWebContents }) => {
      const wc = getMainWebContents();
      if (!wc || wc.isDestroyed()) return;
      wc.send(channel, payload);
    })
    .catch((e) => logger.warn({ error: e, channel }, '推送事件到渲染进程失败'));
};

export const emitTeamUpdate = (
  session: TeamSession,
  event: TeamUpdateEvent['event'],
  extra?: Pick<TeamUpdateEvent, 'agent' | 'message' | 'minutes' | 'status' | 'audit' | 'delta'> &
    Partial<Pick<TeamUpdateEvent, 'currentRound'>>,
): void => {
  const eventAt = Date.now();
  const payload: TeamUpdateEvent = {
    projectId: session.projectId,
    conversationId: session.conversationId,
    requestId: session.requestId,
    event,
    sessionId: session.id,
    kind: session.kind,
    topic: session.topic,
    experts: session.experts,
    rounds: session.rounds,
    responseMode: session.responseMode,
    currentRound: extra?.currentRound ?? session.currentRound,
    eventAt,
    elapsedMs: Math.max(0, eventAt - session.startedAt),
    ...extra,
  };
  if (
    payload.audit &&
    (event === 'round_snapshot' ||
      event === 'expert_brief' ||
      event === 'expert_done' ||
      event === 'expert_tool' ||
      event === 'host_action')
  ) {
    session.auditTrail.push({
      event,
      round: payload.currentRound,
      eventAt,
      elapsedMs: payload.elapsedMs,
      agentId: payload.agent?.id,
      agentName: payload.agent?.name,
      ...payload.audit,
    });
  }
  emitToRenderer('chat:team-update', payload);
};

export const createTeamSession = (input: {
  conversationId: string;
  projectId?: string | null;
  requestId?: string;
  kind: TeamSessionKind;
  topic: string;
  experts: TeamExpertRef[];
  rounds: number;
  responseMode?: 'rounds' | 'live';
}): TeamSession => {
  const session: TeamSession = {
    id: generateId('team'),
    conversationId: input.conversationId,
    projectId: input.projectId ?? null,
    requestId: input.requestId ?? '',
    kind: input.kind,
    topic: input.topic,
    experts: input.experts,
    rounds: input.rounds,
    responseMode: input.responseMode ?? 'rounds',
    currentRound: 0,
    messages: [],
    status: 'active',
    totalTokens: 0,
    startedAt: Date.now(),
    interjectionCount: 0,
    pendingGuidance: [],
    auditTrail: [],
    turnSequence: 0,
    acceptingInput: true,
    expertStates: Object.fromEntries(
      input.experts.map((expert) => [
        expert.id,
        { position: '', unresolved: '', toolsUsed: [], messageCursor: 0 },
      ]),
    ),
  };
  const arr = sessionsByConversation.get(input.conversationId) ?? [];
  arr.push(session);
  sessionsByConversation.set(input.conversationId, arr);
  emitTeamUpdate(session, 'session_start');
  logger.info(
    { sessionId: session.id, conversationId: input.conversationId, kind: input.kind },
    'Team session 已创建',
  );
  return session;
};

/** 按 ID 定位会话（post_message 从 AgentContext.teamSessionId 调用） */
export const getTeamSession = (
  conversationId: string,
  sessionId: string,
): TeamSession | undefined => {
  return sessionsByConversation.get(conversationId)?.find((s) => s.id === sessionId);
};

/**
 * 定位当前对话中最后一个进行中的多人会议（会中插话的目标）。
 * 圆桌与玩家试玩都算；spawn 单点派发不支持插话（单发无后续轮次）。
 */
export const getActiveRoundtableSession = (conversationId: string): TeamSession | undefined => {
  const sessions = sessionsByConversation.get(conversationId);
  if (!sessions) return undefined;
  for (let i = sessions.length - 1; i >= 0; i--) {
    const s = sessions[i];
    if (s.kind !== 'spawn' && s.status === 'active' && s.acceptingInput) return s;
  }
  return undefined;
};

export const addTeamMessage = (
  session: TeamSession,
  msg: Pick<TeamMessage, 'agentId' | 'agentName' | 'role' | 'round' | 'content'> &
    Partial<
      Pick<
        TeamMessage,
        'icon' | 'turnId' | 'replyToMessageId' | 'responseDepth' | 'trigger' | 'evidence'
      >
    >,
): TeamMessage => {
  const message: TeamMessage = {
    id: generateId('tmsg'),
    icon: msg.icon,
    createdAt: Date.now(),
    ...msg,
  };
  session.messages.push(message);
  emitTeamUpdate(session, 'message', { message });
  notifyTeamMessageListeners(session, message);
  return message;
};

/** 主持人（用户）会中插话：写入讨论板 + 计数，由当前编排模式安排专家回应 */
export const addModeratorInterjection = (session: TeamSession, content: string): TeamMessage => {
  session.interjectionCount++;
  // 主持人输入不消耗专家额度，也不删除已保存的历史。
  return addTeamMessage(session, {
    agentId: 'user',
    agentName: '主持人（你）',
    role: 'moderator',
    round: session.currentRound,
    content: content.slice(0, 2000),
    responseDepth: Math.max(0, session.currentRound - 1),
    trigger: 'moderator_interjection',
  });
};

/**
 * 主持人（用户）会中引导：注入新的讨论方向/议题（区别于插话——引导开启新讨论线）。
 * 入板为 moderator 消息（专家可见）。rounds 模式同时进入 pendingGuidance 队列；
 * live 模式由消息订阅即时消费，不保留轮次队列状态。
 * @returns false = 会议已结束或发言上限已满，无法引导
 */
export const addModeratorGuidance = (session: TeamSession, content: string): boolean => {
  if (session.status !== 'active') return false;
  if (session.messages.filter((m) => m.role === 'expert').length >= MAX_TEAM_MESSAGES) return false;
  if (session.responseMode !== 'live') {
    session.pendingGuidance.push(content.slice(0, 500));
  }
  addTeamMessage(session, {
    agentId: 'user',
    agentName: '主持人（你）',
    role: 'moderator',
    round: session.currentRound,
    content: `【引导新议题】${content.slice(0, 2000)}`,
    responseDepth: Math.max(0, session.currentRound - 1),
    trigger: 'moderator_guidance',
  });
  return true;
};

/**
 * 渲染讨论板快照（注入专家任务简报用）。
 * 超出 maxChars 时保留最近的发言（后轮回应依赖前轮内容），更早的截断并标注。
 */
export const transcriptExcerpt = (message: TeamMessage): string => {
  const content = message.content;
  if (content.length <= 1600) return content;
  return (
    content.slice(0, 1000) +
    '\n（发言中段省略；原始记录 ' +
    message.id +
    '，可用 read_context_history 分页读取全文）\n' +
    content.slice(-600)
  );
};

export const renderTranscriptSnapshot = (
  session: TeamSession,
  maxChars: number = TRANSCRIPT_SNAPSHOT_MAX_CHARS,
): string => {
  // 专家发言 + 主持人插话都进入快照（专家必须在下一轮看到主持人的问题/指示）
  const relevant = session.messages.filter((m) => m.role === 'expert' || m.role === 'moderator');
  if (relevant.length === 0) return '';
  const lines = relevant.map((m) => `[第${m.round}轮·${m.agentName}]\n${transcriptExcerpt(m)}\n`);
  let text = lines.join('\n');
  if (text.length > maxChars) {
    // 从最近往前累加，保留能装下的最后 N 条
    const kept: string[] = [];
    let size = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (size + lines[i].length > maxChars) break;
      kept.unshift(lines[i]);
      size += lines[i].length;
    }
    text = `（更早的发言已省略）\n\n${kept.join('\n')}`;
  }
  return text.trimEnd();
};

export const renderTranscriptDelta = (
  session: TeamSession,
  cursor: number,
  maxChars: number = TRANSCRIPT_SNAPSHOT_MAX_CHARS,
): { text: string; cursor: number } => {
  return renderTranscriptDeltaFromMessages(session.messages, cursor, maxChars);
};

/**
 * 从固定的讨论板消息快照渲染增量。
 * 圆桌同轮专家并发执行时必须使用同一快照，避免先完成的专家发言污染其他专家的简报。
 */
export const renderTranscriptDeltaFromMessages = (
  messages: TeamMessage[],
  cursor: number,
  maxChars: number = TRANSCRIPT_SNAPSHOT_MAX_CHARS,
): { text: string; cursor: number } => {
  const relevant = messages.filter(
    (message) => (message.role === 'expert' || message.role === 'moderator') && message.id,
  );
  const nextCursor = relevant.length;
  const fresh = relevant.slice(Math.max(0, cursor));
  if (fresh.length === 0) return { text: '', cursor: nextCursor };
  const lines = fresh.map(
    (message) =>
      `[第${message.round}轮·${message.agentName}] [消息 ${message.id}${message.replyToMessageId ? ` · 回应 ${message.replyToMessageId}` : ''}]\n${transcriptExcerpt(message)}\n`,
  );
  let text = lines.join('\n');
  if (text.length > maxChars) {
    const kept: string[] = [];
    let size = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (size + lines[i].length > maxChars) break;
      kept.unshift(lines[i]);
      size += lines[i].length;
    }
    text = `（更早的新增发言已省略）\n\n${kept.join('\n')}`;
  }
  return { text: text.trimEnd(), cursor: nextCursor };
};

export const getExpertState = (session: TeamSession, agentId: string): TeamExpertState => {
  return (
    session.expertStates[agentId] ??
    (session.expertStates[agentId] = {
      position: '',
      unresolved: '',
      toolsUsed: [],
      messageCursor: 0,
    })
  );
};

export const updateExpertState = (
  session: TeamSession,
  agentId: string,
  patch: Partial<TeamExpertState>,
): TeamExpertState => {
  const state = getExpertState(session, agentId);
  Object.assign(state, patch);
  state.position = state.position.slice(0, 1200);
  state.unresolved = state.unresolved.slice(0, 600);
  state.toolsUsed = state.toolsUsed.slice(-8);
  return state;
};

export const allocateTeamTurnId = (session: TeamSession, agentId: string): string => {
  session.turnSequence++;
  return `${session.id}:${session.turnSequence}:${agentId}`;
};

/** 某专家在本轮是否已经上过板（post_message 或自动兜底），防止重复发言 */
export const hasExpertPosted = (
  session: TeamSession,
  agentId: string,
  round: number,
  turnId?: string,
): boolean => {
  return session.messages.some((message) =>
    turnId ? message.turnId === turnId : message.agentId === agentId && message.round === round,
  );
};

export const toSessionSnapshot = (session: TeamSession): TeamSessionSnapshot => {
  return {
    id: session.id,
    kind: session.kind,
    topic: session.topic,
    experts: session.experts,
    rounds: session.rounds,
    responseMode: session.responseMode,
    status: session.status,
    totalTokens: session.totalTokens,
    transcript: session.messages,
    expertStates: session.expertStates,
    auditTrail: session.auditTrail,
    minutes: session.minutes ?? null,
  };
};

/**
 * 流结束时收口：对仍在 active 的 session 补发 session_end，返回全部快照供持久化。
 * 正常完成路径（chat.ts 成功分支）调用。
 */
export const finalizeTeamSessions = (conversationId: string): TeamSessionSnapshot[] => {
  const sessions = sessionsByConversation.get(conversationId) ?? [];
  sessionsByConversation.delete(conversationId);
  for (const s of sessions) {
    if (s.status === 'active') {
      s.status = 'done';
      emitTeamUpdate(s, 'session_end', { status: 'done' });
    }
  }
  if (sessions.length > 0) {
    logger.info({ conversationId, count: sessions.length }, 'Team sessions 已收口（正常完成）');
  }
  return sessions.filter((s) => s.messages.length > 0).map(toSessionSnapshot);
};

/**
 * 中断/失败路径收口：标记 cancelled 并补发 session_end（status='cancelled'），
 * 返回快照供 chat.ts 挂到取消消息的 agent_meta——半场讨论保留可回看
 * （UX 重设计裁决：取消不再是"无痕丢弃"，用户能看到讨论进行到哪）。
 * 与成功路径同样做 messages 非空过滤，避免空讨论板入库。
 */
export const cancelTeamSessions = (conversationId: string): TeamSessionSnapshot[] => {
  const sessions = sessionsByConversation.get(conversationId) ?? [];
  sessionsByConversation.delete(conversationId);
  for (const s of sessions) {
    s.status = 'cancelled';
    emitTeamUpdate(s, 'session_end', { status: 'cancelled' });
  }
  if (sessions.length > 0) {
    logger.info(
      { conversationId, count: sessions.length },
      'Team sessions 已收口（取消/失败，快照随取消消息持久化）',
    );
  }
  return sessions.filter((s) => s.messages.length > 0).map(toSessionSnapshot);
};

/** 对话删除/项目删除时清理内存状态（conversation-state.ts 生命周期钩子） */
export const clearTeamSessions = (conversationId: string): void => {
  sessionsByConversation.delete(conversationId);
};
