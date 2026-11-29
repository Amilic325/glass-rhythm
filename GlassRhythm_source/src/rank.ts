/**
 * Rank 模块：只读结算统计与连击状态，不触碰判定核心、谱面生成或长条模式。
 * 两层逻辑：特殊 Rank（PC / FC）优先，其余按准确率分档；阈值全部集中在 RANK_CONFIG。
 */
import type { HoldMode } from './types';

export type Rank = 'SSS' | 'SS' | 'S' | 'A' | 'B' | 'C' | 'D' | 'NONE';

export interface RankCounts {
  perfect: number;
  great: number;
  good: number;
  miss: number;
}

/** 集中配置：改这里即可调权重、分档阈值、特殊标签与最佳成绩优先级。 */
export const RANK_CONFIG = {
  accuracyWeights: { perfect: 1, great: 0.8, good: 0.5, miss: 0 },
  tiers: { S: 0.95, A: 0.9, B: 0.8, C: 0.7 },
  labels: { perfectCombo: 'Perfect Combo', fullCombo: 'Full Combo', noNotes: '无有效 note' },
  priority: ['SSS', 'SS', 'S', 'A', 'B', 'C', 'D', 'NONE'] as readonly Rank[],
} as const;

export interface RankInput {
  /** 总 note 数（Chord 成员按独立 note 计） */
  total: number;
  counts: RankCounts;
  /** 来自 ResultTracker 的现有准确率（0..1）；缺省时按权重与 total 现算 */
  accuracy?: number;
  maxCombo?: number;
  /** ComboTracker 是否发生过断连；结算层只订阅事件，不改状态机 */
  comboBroke?: boolean;
  tailMisses?: number;
  tailHoldMisses?: number;
  holdBreakMisses?: number;
  /** 有尾判模式下成功的尾判数 / 命中头判的长条数 */
  tailHits?: number;
  holdHeads?: number;
  holdMode?: HoldMode;
}

export interface RankResult {
  rank: Rank;
  accuracy: number;
  /** 形如 "SS: Full Combo" / "A: accuracy 91.2%"，供调试与结算显示 */
  reason: string;
  perfectCombo: boolean;
  fullCombo: boolean;
  empty: boolean;
  counts: RankCounts;
  total: number;
}

function cleanCount(value: number | undefined): number {
  return Number.isFinite(value) && value! > 0 ? Math.floor(value!) : 0;
}

/** 最佳成绩比较用的数值：SSS > SS > S > A > B > C > D > NONE */
export function rankPriority(rank: string): number {
  const index = RANK_CONFIG.priority.indexOf(rank as Rank);
  return index < 0 ? 0 : RANK_CONFIG.priority.length - index;
}

/**
 * 计算顺序固定：无有效 note → PC → FC → 准确率分档。
 * 有尾判模式要求所有 Hold 的尾判成功，才允许 PC / FC。
 */
export function calculateRank(input: RankInput, config = RANK_CONFIG): RankResult {
  const counts: RankCounts = {
    perfect: cleanCount(input.counts?.perfect),
    great: cleanCount(input.counts?.great),
    good: cleanCount(input.counts?.good),
    miss: cleanCount(input.counts?.miss),
  };
  const total = cleanCount(input.total);
  const weights = config.accuracyWeights;
  const weighted =
    counts.perfect * weights.perfect +
    counts.great * weights.great +
    counts.good * weights.good +
    counts.miss * weights.miss;
  const accuracy = Math.min(
    1,
    Math.max(0, Number.isFinite(input.accuracy) ? input.accuracy! : total > 0 ? weighted / total : 0),
  );
  const empty = total === 0;
  const tailRequired = input.holdMode === 'with-tail' || input.holdMode === 'allow-release';
  const tailHits = cleanCount(input.tailHits);
  const holdHeads = cleanCount(input.holdHeads);
  const tailsComplete = !tailRequired || tailHits >= holdHeads;
  const noTailFailure =
    cleanCount(input.tailMisses) === 0 &&
    cleanCount(input.tailHoldMisses) === 0 &&
    cleanCount(input.holdBreakMisses) === 0;
  const noBreak = input.comboBroke !== true;

  const perfectCombo =
    !empty &&
    noBreak &&
    noTailFailure &&
    tailsComplete &&
    counts.miss === 0 &&
    counts.great === 0 &&
    counts.good === 0 &&
    counts.perfect === total;
  const fullCombo =
    !empty && noBreak && noTailFailure && tailsComplete && counts.miss === 0;

  let rank: Rank;
  let reason: string;
  if (empty) {
    rank = 'NONE';
    reason = config.labels.noNotes;
  } else if (perfectCombo) {
    rank = 'SSS';
    reason = `SSS: ${config.labels.perfectCombo}`;
  } else if (fullCombo) {
    rank = 'SS';
    reason = `SS: ${config.labels.fullCombo}`;
  } else {
    const pct = `${(accuracy * 100).toFixed(1)}%`;
    if (accuracy >= config.tiers.S) rank = 'S';
    else if (accuracy >= config.tiers.A) rank = 'A';
    else if (accuracy >= config.tiers.B) rank = 'B';
    else if (accuracy >= config.tiers.C) rank = 'C';
    else rank = 'D';
    reason = `${rank}: accuracy ${pct}`;
  }

  return {
    rank,
    accuracy,
    reason,
    perfectCombo,
    fullCombo,
    empty,
    counts,
    total,
  };
}

/** 与准确率分档共用同一套阈值，便于结算脚注说明当前档位。 */
export function accuracyTier(accuracy: number, config = RANK_CONFIG): Exclude<Rank, 'SSS' | 'SS' | 'NONE'> {
  if (accuracy >= config.tiers.S) return 'S';
  if (accuracy >= config.tiers.A) return 'A';
  if (accuracy >= config.tiers.B) return 'B';
  if (accuracy >= config.tiers.C) return 'C';
  return 'D';
}
