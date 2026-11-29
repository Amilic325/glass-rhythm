/**
 * 结算模块：只订阅判定结果事件与尾判事件，不参与判定核心。
 * - ResultTracker 统计四档数量、准确率、综合分与评级，配置全部集中可覆盖；
 * - ResultDisplay 负责 DOM 动画，数字滚动约 600ms，评级最后出现，可跳过。
 */
import type { Judgement, TailResultEvent } from './renderer';
import { calculateRank, RANK_CONFIG, type Rank, type RankCounts } from './rank';
import type { HoldMode, JudgePreset, JudgeWindows } from './types';

export type { Rank } from './rank';

/** 四档权重 / 综合分权重 / 旧综合分阈值（秒无关，全部为 0..1 比例） */
export interface ResultConfig {
  weights: Record<Judgement, number>;
  scoreWeights: { accuracy: number; combo: number };
  thresholds: { S: number; A: number; B: number; C: number };
}

/** 准确率权重与 Rank 配置同源，避免结算显示与评级口径不一致。 */
export const DEFAULT_RESULT_CONFIG: ResultConfig = {
  weights: { ...RANK_CONFIG.accuracyWeights },
  scoreWeights: { accuracy: 0.8, combo: 0.2 },
  thresholds: { S: 0.95, A: 0.85, B: 0.7, C: 0.55 },
};

export interface ResultCounts extends Record<Judgement, number> {}

export interface ResultSnapshot {
  counts: ResultCounts;
  /** note 总数（Chord 成员按独立 note 计） */
  total: number;
  maxCombo: number;
  accuracy: number;
  score: number;
  rank: Rank;
  /** 判定依据，如 "SS: Full Combo" / "A: accuracy 91.2%" */
  rankReason: string;
  perfectCombo: boolean;
  fullCombo: boolean;
  /** 有尾判模式下成功收尾的长条数 */
  tailHits: number;
  /** 命中头判的长条数，用于校验有尾判是否全部完成 */
  holdHeads: number;
  /** 有尾判模式下失败的长条尾部数量，已并入 counts.miss */
  tailMisses: number;
  /** allow-release 模式下 tailTime 未按住造成的 Miss 数量，已并入 counts.miss */
  tailHoldMisses: number;
  /** 无尾判模式下中途松手造成的 Miss 数量，已并入 counts.miss */
  holdBreakMisses: number;
  /** 已产生四档判定的 note 数量（含 Miss） */
  judged: number;
}

/** 按综合分映射评级；阈值来自配置，默认 S≥0.95 A≥0.85 B≥0.70 C≥0.55 D<0.55 */
export function rankFromScore(score: number, config: ResultConfig = DEFAULT_RESULT_CONFIG): Rank {
  const { S, A, B, C } = config.thresholds;
  if (score >= S) return 'S';
  if (score >= A) return 'A';
  if (score >= B) return 'B';
  if (score >= C) return 'C';
  return 'D';
}

export class ResultTracker {
  private heads: ResultCounts = { perfect: 0, great: 0, good: 0, miss: 0 };
  private tailMisses = 0;
  private tailHoldMisses = 0;
  private holdBreakMisses = 0;
  private tailHits = 0;
  private holdHeads = 0;
  private comboBroke = false;
  private holdMode: HoldMode = 'no-tail';

  constructor(readonly config: ResultConfig = DEFAULT_RESULT_CONFIG) {}

  /** 订阅 renderer.onResult；每个 note 只到一次，因此不额外做去重 */
  handleResult(result: { result: Judgement; note?: { type?: string } }): void {
    if (result.result in this.heads) this.heads[result.result]++;
    if (result.note?.type === 'hold' && result.result !== 'miss') this.holdHeads++;
  }

  /** 两种模式的失败都并入 Miss，但分开记录，便于结算界面说明来源。 */
  handleTail(event: TailResultEvent): void {
    if (event.outcome === 'HIT' && event.mode !== 'no-tail') {
      this.tailHits++;
      return;
    }
    if (event.outcome !== 'MISS') return;
    if (event.mode === 'no-tail') this.holdBreakMisses++;
    else if (event.mode === 'allow-release') this.tailHoldMisses++;
    else this.tailMisses++;
  }

  /** 只接收 ComboTracker 的 break 事件，不改连击状态机。 */
  noteComboBreak(): void {
    this.comboBroke = true;
  }

  /** 与设置面板 / 谱面 meta 的长条模式同源，决定 PC / FC 是否要求尾判全成功。 */
  setHoldMode(mode: HoldMode): void {
    this.holdMode = mode === 'with-tail' || mode === 'allow-release' ? mode : 'no-tail';
  }

  snapshot(totalNotes: number, maxCombo: number): ResultSnapshot {
    const total = Math.max(0, Math.floor(Number.isFinite(totalNotes) ? totalNotes : 0));
    const extraMisses = this.tailMisses + this.tailHoldMisses + this.holdBreakMisses;
    const counts: ResultCounts = {
      ...this.heads,
      miss: this.heads.miss + extraMisses,
    };
    const { weights, scoreWeights } = this.config;
    const weighted =
      counts.perfect * weights.perfect +
      counts.great * weights.great +
      counts.good * weights.good +
      counts.miss * weights.miss;
    // tail 失败 / 中途松手是额外判定单元，需同时扩大分母，否则无法体现在准确率里。
    const effectiveTotal = total + extraMisses;
    const accuracy =
      effectiveTotal > 0 ? Math.min(1, Math.max(0, weighted / effectiveTotal)) : 0;
    const comboRatio =
      total > 0 ? Math.min(1, Math.max(0, Number.isFinite(maxCombo) ? maxCombo : 0) / total) : 0;
    const score = Math.min(
      1,
      Math.max(0, accuracy * scoreWeights.accuracy + comboRatio * scoreWeights.combo),
    );
    const rankInfo = calculateRank({
      total,
      counts: counts as RankCounts,
      accuracy,
      maxCombo,
      comboBroke: this.comboBroke,
      tailMisses: this.tailMisses,
      tailHoldMisses: this.tailHoldMisses,
      holdBreakMisses: this.holdBreakMisses,
      tailHits: this.tailHits,
      holdHeads: this.holdHeads,
      holdMode: this.holdMode,
    });
    return {
      counts,
      total,
      maxCombo: Math.max(0, Math.round(maxCombo)),
      accuracy,
      score,
      rank: rankInfo.rank,
      rankReason: rankInfo.reason,
      perfectCombo: rankInfo.perfectCombo,
      fullCombo: rankInfo.fullCombo,
      tailHits: this.tailHits,
      holdHeads: this.holdHeads,
      tailMisses: this.tailMisses,
      tailHoldMisses: this.tailHoldMisses,
      holdBreakMisses: this.holdBreakMisses,
      judged: counts.perfect + counts.great + counts.good + counts.miss,
    };
  }

  reset(): void {
    this.heads = { perfect: 0, great: 0, good: 0, miss: 0 };
    this.tailMisses = 0;
    this.tailHoldMisses = 0;
    this.holdBreakMisses = 0;
    this.tailHits = 0;
    this.holdHeads = 0;
    this.comboBroke = false;
  }
}

export interface ResultMeta {
  title: string;
  difficulty: string;
  bpm: number;
  coverUrl: string | null;
  /** 结算时的最终判定；只记录，不参与评级计算 */
  judgePreset?: JudgePreset;
  judgeWindows?: JudgeWindows;
}

const ANIMATION_MS = 600;

/** 结算面板：复用玻璃样式与背景封面，动画只写 DOM，不回写任何判定状态。 */
export class ResultDisplay {
  onSkip?: () => void;

  private readonly root: HTMLElement;
  private readonly skipBtn: HTMLElement | null;
  private readonly cover: HTMLImageElement | null;
  private readonly coverFallback: HTMLElement | null;
  private readonly song: HTMLElement;
  private readonly difficulty: HTMLElement;
  private readonly bpm: HTMLElement;
  private readonly grade: HTMLElement;
  private readonly rankLine: HTMLElement;
  private readonly rankCounts: HTMLElement;
  private readonly rankTags: HTMLElement;
  private readonly rankReason: HTMLElement;
  private readonly maxCombo: HTMLElement;
  private readonly accuracy: HTMLElement;
  private readonly scoreLine: HTMLElement;
  private readonly countEls: Record<Judgement, HTMLElement>;
  private raf = 0;
  private snapshot: ResultSnapshot | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    const q = <T extends HTMLElement>(id: string): T | null =>
      root.querySelector<T>(`#${id}`);
    this.skipBtn = q('resultSkipBtn');
    this.cover = q<HTMLImageElement>('resultCover');
    this.coverFallback = q('resultCoverFallback');
    this.song = q('resultSong') ?? root;
    this.difficulty = q('resultDifficulty') ?? root;
    this.bpm = q('resultBpm') ?? root;
    this.grade = q('resultGrade') ?? root;
    this.rankLine = q('resultRankLine') ?? root;
    this.rankCounts = q('resultRankCounts') ?? root;
    this.rankTags = q('resultRankTags') ?? root;
    this.rankReason = q('resultRankReason') ?? root;
    this.maxCombo = q('resultMaxCombo') ?? root;
    this.accuracy = q('resultAccuracy') ?? root;
    this.scoreLine = q('resultScoreLine') ?? root;
    this.countEls = {
      perfect: q('resultPerfect') ?? root,
      great: q('resultGreat') ?? root,
      good: q('resultGood') ?? root,
      miss: q('resultMiss') ?? root,
    };
    this.skipBtn?.addEventListener('click', () => {
      this.finish();
      this.onSkip?.();
    });
  }

  show(snapshot: ResultSnapshot, meta: ResultMeta, animate = true): void {
    this.cancel();
    this.snapshot = snapshot;
    this.root.hidden = false;
    this.root.classList.remove('is-revealed');
    this.song.textContent = meta.title || '未命名曲目';
    this.difficulty.textContent = meta.difficulty;
    this.bpm.textContent = `${Math.round(meta.bpm)} BPM`;
    if (this.cover) {
      if (meta.coverUrl) {
        this.cover.src = meta.coverUrl;
        this.cover.hidden = false;
      } else {
        this.cover.removeAttribute('src');
        this.cover.hidden = true;
      }
    }
    if (this.coverFallback) this.coverFallback.hidden = !!meta.coverUrl;
    if (this.skipBtn) this.skipBtn.hidden = !animate;
    this.scoreLine.textContent =
      `SCORE ${snapshot.score.toFixed(3)} · 权重 ${DEFAULT_RESULT_CONFIG.scoreWeights.accuracy}/` +
      `${DEFAULT_RESULT_CONFIG.scoreWeights.combo} · ${snapshot.judged}/${snapshot.total} note`;
    this.grade.textContent = '';
    this.renderRankMeta();
    this.renderNumbers(0);
    if (!animate) {
      this.finish();
      return;
    }
    const start = performance.now();
    const step = (time: number): void => {
      const ratio = Math.min(1, (time - start) / ANIMATION_MS);
      const eased = 1 - Math.pow(1 - ratio, 3);
      this.renderNumbers(eased);
      if (ratio < 1) this.raf = requestAnimationFrame(step);
      else this.finish();
    };
    this.raf = requestAnimationFrame(step);
  }

  hide(): void {
    this.cancel();
    this.root.hidden = true;
    this.root.classList.remove('is-revealed');
  }

  /** 立即显示最终值并让评级出现；点击可跳过动画时调用 */
  finish(): void {
    this.cancel();
    if (!this.snapshot) return;
    this.renderNumbers(1);
    this.grade.textContent =
      this.snapshot.rank === 'NONE' ? RANK_CONFIG.labels.noNotes : this.snapshot.rank;
    this.root.classList.add('is-revealed');
    if (this.skipBtn) this.skipBtn.hidden = true;
  }

  /** Rank 下方的静态摘要：与 snapshot 同源，不参与数字滚动动画。 */
  private renderRankMeta(): void {
    const s = this.snapshot;
    if (!s) return;
    this.grade.classList.toggle('is-empty', s.rank === 'NONE');
    this.rankLine.textContent =
      `准确率 ${(s.accuracy * 100).toFixed(1)}% · 最大连击 ${s.maxCombo}/${s.total}`;
    this.rankCounts.textContent =
      `P ${s.counts.perfect} · GR ${s.counts.great} · G ${s.counts.good} · M ${s.counts.miss}`;
    const tag = s.perfectCombo
      ? RANK_CONFIG.labels.perfectCombo
      : s.fullCombo
        ? RANK_CONFIG.labels.fullCombo
        : '';
    this.rankTags.textContent = tag;
    this.rankTags.hidden = !tag;
    this.rankReason.textContent = s.rankReason;
  }

  private renderNumbers(progress: number): void {
    const s = this.snapshot;
    if (!s) return;
    this.maxCombo.textContent = String(Math.round(s.maxCombo * progress));
    this.accuracy.textContent = `${(s.accuracy * progress * 100).toFixed(2)}%`;
    for (const key of Object.keys(this.countEls) as Judgement[]) {
      this.countEls[key].textContent = String(Math.round(s.counts[key] * progress));
    }
  }

  private cancel(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }
}
