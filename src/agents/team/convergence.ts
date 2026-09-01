/**
 * 多智能体协作：圆桌收敛检测（阶段⑤）
 *
 * 问题：确定性编排保证"多轮互相回应"，但专家吵透后仍走完固定轮数——
 * 全员复读浪费 token（一场 4 专家 × 3 轮 ≈ 数万 token，空转一轮白烧数千）。
 *
 * 方案：纯函数判定"是否所有专家在最新一轮都只是复读"（无新增实质观点），
 * runMeetingRounds 在每轮结束调用；全员复读且已跑完 1 轮 → 提前结束。
 * 保守策略（宁可多谈一轮也不误杀）：
 * - 只判"全员复读"，任何一位专家有新观点就继续
 * - 系统失败占位不算复读（不算入信号，也不算入继续）
 * - 最后一轮固定不再检测（反正要结束）
 * - 加时轮专门回应主持人，不适用收敛检测
 */
import { logger } from '../../utils/logger.js';
import type { TeamSession } from './session.js';

/** 判定为复读的单条发言最小相似度阈值（0-1，越高越宽松） */
const REPEAT_SIMILARITY_THRESHOLD = 0.82;

/** 归一化：小写、去空白与标点，供中英混合粗略比较 */
const normalizeForCompare = (text: string): string => {
  return (text || '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：""''（）,.!?;:()'"…—\-·]/g, '');
};

/** 字符 bigram 集合（中文友好，无需分词） */
const bigrams = (text: string): Set<string> => {
  const set = new Set<string>();
  for (let i = 0; i < text.length - 1; i++) {
    set.add(text.slice(i, i + 2));
  }
  return set;
};

/** Dice 系数：2|A∩B| / (|A| + |B|)，空串对空串=1，对非空=0 */
export const bigramSimilarity = (a: string, b: string): number => {
  const na = normalizeForCompare(a);
  const nb = normalizeForCompare(b);
  if (!na && !nb) return 1;
  if (!na || !nb) return 0;
  const ga = bigrams(na);
  const gb = bigrams(nb);
  if (ga.size === 0 && gb.size === 0) return 1;
  let inter = 0;
  for (const g of ga) {
    if (gb.has(g)) inter++;
  }
  return (2 * inter) / (ga.size + gb.size);
};

/**
 * 检测 round 轮是否"全员复读"：与该专家此前所有发言的最高相似度
 * 都达到阈值，才算这一位在复读。任何系统占位发言都使结果为 false（保守）。
 */
export const isRoundAllRepeat = (session: TeamSession, round: number): boolean => {
  const roundMsgs = session.messages.filter((m) => m.round === round && m.role === 'expert');
  if (roundMsgs.length === 0) return false;

  // 系统占位 = 有专家这轮没发言成功，信息不完整，保守继续
  const systemMsgs = session.messages.filter((m) => m.round === round && m.role === 'system');
  if (systemMsgs.length > 0) return false;

  return roundMsgs.every((msg) => {
    const previous = session.messages.filter(
      (m) => m.role === 'expert' && m.agentId === msg.agentId && m.round < round,
    );
    // 首次发言（历史中无本人发言）不可能复读
    if (previous.length === 0) return false;
    return previous.some(
      (p) => bigramSimilarity(msg.content, p.content) >= REPEAT_SIMILARITY_THRESHOLD,
    );
  });
};

/**
 * 轮次结束后的收敛决策。
 * @returns 'converged' 提前结束（全员复读）| 'continue' 继续下一轮
 */
export const detectRoundConvergence = (
  session: TeamSession,
  finishedRound: number,
): 'converged' | 'continue' => {
  // 至少跑完 1 轮才允许提前结束（R1 后只判 R1 自身无意义，永不触发——R1 全是首次发言）
  if (finishedRound < 1) return 'continue';
  const converged = isRoundAllRepeat(session, finishedRound);
  if (converged) {
    logger.info(
      { sessionId: session.id, round: finishedRound },
      '圆桌收敛检测：全员复读，提前结束讨论',
    );
  }
  return converged ? 'converged' : 'continue';
};
