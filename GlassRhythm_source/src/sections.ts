/**
 * 分析后、生成前的谱面前置处理：静音/空白段检测 → 歌曲段落识别 → 按段落密度包络分配候选。
 *
 * 约束：
 * - 不改写音频分析模块，也不触碰判定 / 渲染；只把 AnalysisData 过滤成更适合生成的候选集合。
 * - 段落识别使用规则与滑窗统计，不引入黑箱聚类或重型 DSP。
 * - 四档难度共享同一份静音检测与段落切分，只按 maxPerBar 缩放目标密度。
 */
import { clamp } from './random';
import { NPM_CONFIG, SECTION_DENSITY_PRESETS, npmDebugEnabled } from './difficulty';
import type {
  AnalysisData,
  BarDensityInfo,
  ChartConfig,
  ChartNote,
  DetailedSectionLabel,
  DensityValidation,
  NpmStats,
  SectionBreakdown,
  SectionStats,
  SilenceAnalysis,
  SilenceRegion,
  SongSection,
} from './types';

export const SECTION_CONFIG = {
  /** 静音：RMS 低于全局中位数 8% */
  silenceEnergyRatio: 0.08,
  /** 连续低能量 ≥500ms 才标记 */
  silenceMinMs: 500,
  /** 淡入需连续 300ms 高于阈值才结束 */
  fadeConfirmMs: 300,
  /** 静音结束后第一个 note 至少等 200ms */
  silenceAfterMs: 200,
  /** 静音开始前最后一个 note 至少提前 100ms */
  silenceBeforeMs: 100,
  /** 段落滑窗 / 最短 / 最长（小节） */
  sectionWindowBars: 4,
  sectionMinBars: 4,
  sectionMaxBars: 16,
  /** 段落基础密度（notes/bar，Normal 基准）；实际按 maxPerBar/10 缩放 */
  densityBase: {
    intro: [1, 2],
    verse: [3, 5],
    build: [3, 8],
    chorus: [6, 10],
    bridge: [2, 4],
    outro: [1, 2],
    gap: [0, 1],
  } as const,
  /** 段落边界突变判定阈值 */
  boundaryScore: 0.19,
  /** 段落首 / 尾微调小节数 */
  edgeBars: 2,
} as const;

/**
 * 局部强度分权重：全部为可解释的加权特征，不引入模型。
 * 每项先归一化到 0~1（RMS / 低频 / 通量取全曲分位数，onset 取置信度与数量），再加权求和。
 */
export const STRENGTH_WEIGHTS = {
  rmsPercentile: 0.30,
  lowBand: 0.25,
  flux: 0.20,
  onset: 0.15,
  beatStability: 0.10,
} as const;

/** 需求给定的段落基准区间（Normal 参考）。难度区间仍以 SECTION_DENSITY_PRESETS 为准。 */
export const DENSITY_BASE_RANGES: Readonly<
  Record<DetailedSectionLabel, readonly [number, number]>
> = {
  intro: [1, 3], verse: [3, 6], build: [4, 8], chorus: [6, 12],
  bridge: [2, 5], outro: [1, 3], gap: [0, 1],
};

/** 可调幅度：strength=0 / 1 时相对区间中点偏移 ±swing（区间宽度不足时自动收窄）。 */
export const DENSITY_SWING: Readonly<Record<DetailedSectionLabel, number>> = {
  intro: 1, verse: 2, build: 2, chorus: 3, bridge: 1.5, outro: 1, gap: 0.5,
};

export const STRENGTH_CONFIG = {
  /** 3~5 小节滑动平均窗口 */
  smoothBars: 4,
  /** 平滑后保留原始峰值的比例，避免弱峰被抹平 */
  peakPreserve: 0.35,
  strongThreshold: 0.7,
  weakThreshold: 0.3,
  /** 强开头判定：前 N 小节平均 strength 阈值 */
  introBoostBars: 8,
  introBoostAvgStrength: 0.65,
  /** 主歌临时上探到副歌下限的连续小节上限 */
  verseUpreachMaxBars: 2,
  /** 弱副歌最多下探 note 数 */
  chorusDipMax: 2,
  /** 相邻小节密度差上限 */
  maxAdjacentDelta: 3,
  /** 强小节高分候选保留率（其余段落维持 85%） */
  strongHighScoreKeepRate: 0.9,
  defaultHighScoreKeepRate: 0.85,
  /** strength > 0.7 的段落候选 score 加权，避免被全局归一化低估 */
  strongSectionBoost: 1.2,
  /** 调试开关：localStorage 设为 '0' 时只按段落基准生成 */
  storageKey: 'rhythm.densityStrengthEnabled',
} as const;

/**
 * 人声倾向权重配置：只影响“采哪些”，不改变段落目标密度 / NPM 总量。
 * dominantMix / nonDominantMix 对应需求的 0.7+0.3 与 0.9+0.1。
 */
export const VOCAL_CONFIG = {
  /** 低于该 vocalScore 的中频候选按普通候选处理，不参与人声加权 */
  vocalScoreMin: 0.4,
  /** 高 vocalScore 候选阈值；丢弃率统计对象 */
  highVocalMin: 0.6,
  /** 小节人声主导度达到该值即套用主导权重（器乐旋律段通常低于该值） */
  barDominanceMin: 0.62,
  /** 段落人声候选统计口径 */
  vocalCandidateMin: 0.5,
  dominantMix: { base: 0.7, vocal: 0.3 },
  nonDominantMix: { base: 0.9, vocal: 0.1 },
  /** 小节人声候选数低于本段平均的该比例时触发弱候选补采 */
  backfillRatio: 0.6,
  /** 补采候选的最低 vocalScore */
  backfillVocalMin: 0.5,
  /** 补采候选的分数上限（保留低置信度语义） */
  backfillScoreMax: 0.34,
  /** 人声乐句起音 / 持续重音的排序附加分 */
  phraseBonus: 0.22,
  sustainBonus: 0.12,
  /** 网格附近视为“乐句起音”的误差上限（ms） */
  phraseGridMs: 40,
  /** 段落标签的人声主导度偏置（器乐间奏 / solo 段降权） */
  labelBias: {
    intro: 0, verse: 0.05, build: -0.05,
    chorus: 0.05, bridge: -0.08, outro: 0, gap: -0.12,
  } as const,
} as const;

/** 无 localStorage 环境（Node 探针）下的内存开关 */
let correctionOverride: boolean | null = null;

/** 诊断 / 探针用：临时关闭或恢复强度修正，不影响判定与音效。 */
export function setStrengthCorrection(enabled: boolean): void {
  correctionOverride = enabled;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STRENGTH_CONFIG.storageKey, enabled ? '1' : '0');
    }
  } catch {
    // 隐私模式下 localStorage 不可用时仍保留内存开关
  }
}

function strengthCorrectionEnabled(): boolean {
  if (correctionOverride != null) return correctionOverride;
  try {
    if (typeof localStorage === 'undefined') return true;
    return localStorage.getItem(STRENGTH_CONFIG.storageKey) !== '0';
  } catch {
    return true;
  }
}

interface BarFeature {
  index: number;
  start: number;
  end: number;
  energy: number;
  flux: number;
  lowHigh: number;
  density: number;
}

interface InternalSegment {
  startBar: number;
  endBar: number;
  label: DetailedSectionLabel;
  energy: number;
  flux: number;
  lowHigh: number;
  density: number;
}

/** 每小节分层保留统计；downgraded / deleted 由生成端约束阶段回填 */
export interface SectionCandidateStat {
  candidates: number;
  kept: number;
  highScoreCandidates: number;
  highScoreKept: number;
  downgraded: number;
  deleted: number;
  droppedBySilence: number;
  droppedByBudget: number;
  /** 加权区间调度：高分优先占位后实际保留 / 因间隔舍弃的候选 */
  scheduledKept: number;
  scheduledDropped: number;
  scheduledDroppedLow: number;
  scheduledDroppedHigh: number;
  /** 因间隔冲突舍弃（低分 / 高分）与因预算舍弃的数量 */
  scheduledGapDroppedLow: number;
  scheduledGapDroppedHigh: number;
  scheduledBudgetDropped: number;
  /** 候选平均 score、预期补点数、低置信度补点保留数 */
  scoreSum: number;
  expectedCandidates: number;
  expectedKept: number;
  /** 可用候选数 < 目标保留数 N 的小节计数 */
  candidateInsufficientBars: number;
  /** 强段落高分候选预算舍弃数（用于 ≤10% 丢弃上限自检） */
  highScoreBudgetDropped: number;
  /** 超出小节预算的高分候选数（属于正常取舍，不计入吞音率分母） */
  highScoreExcess: number;
  /** 人声候选统计：vocalScore>=0.5 / >=0.6 的候选数、保留数、弱候选补采数 */
  vocalCandidates: number;
  vocalKept: number;
  highVocalCandidates: number;
  highVocalKept: number;
  highVocalDropped: number;
  /** 高 vocalScore 候选因间隔 / 预算舍弃的拆分（调试用） */
  highVocalGapDropped: number;
  highVocalBudgetDropped: number;
  vocalBackfilled: number;
}

export interface SectionPlan {
  sections: SongSection[];
  barLabels: DetailedSectionLabel[];
  barTargets: number[];
  /** 实际可用预算：目标密度与高分候选 85% 取大，封顶仍为 maxPerBar */
  barCaps: number[];
  /** 允许进入 buildNotes 的候选时间（毫秒取整） */
  allowedOnsetTimes: Set<number>;
  /** 强小节高分候选的局部时间微调：原始时间(ms) → 实际落点(秒) */
  candidateTimeOverride: Map<number, number>;
  /** 每小节被静音 / 预算丢弃的候选数 */
  droppedByBar: number[];
  /** 每小节候选分层保留明细（供生成端回填降级/删除并输出统计） */
  candidateStats: SectionCandidateStat[];
  /** 调度舍弃候选的分数分布（5 档：<0.35 / 0.35~0.5 / 0.5~0.6 / 0.6~0.75 / ≥0.75） */
  droppedScoreHistogram: number[];
  globalEnergy: number;
  /** 逐小节局部强度（平滑 / 原始） */
  barStrength: number[];
  barStrengthRaw: number[];
  /** 逐小节人声主导度 0~1（中频占比 + 谐波性 + 峰稳定性 + 段落标签偏置） */
  barVocalDominance: number[];
  /** 每小节 [start,end) 秒，用于把最终 note 映射回小节 */
  barRanges: { start: number; end: number }[];
  /** 逐小节密度决策明细 */
  barDensity: BarDensityInfo[];
  /** 强度修正是否开启 */
  strengthCorrectionEnabled: boolean;
  /** NPM 总量约束分配到每小节的目标数 */
  npmBarTargets: number[];
  /** 全曲目标总 note 数 = NPM × 时长（分钟） */
  npmTargetNotes: number;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function frameTimesOf(data: AnalysisData): Float32Array {
  if (data.frameTimes && data.frameTimes.length > 1) return data.frameTimes;
  const length = data.rms?.length ?? data.envelope?.length ?? 0;
  const times = new Float32Array(length);
  const step = 0.02;
  for (let i = 0; i < length; i++) times[i] = i * step;
  return times;
}

function frameStep(times: Float32Array): number {
  if (times.length > 1 && times[1] > times[0]) return times[1] - times[0];
  return 0.02;
}

/** 在 [start,end) 内等距取样求均值，避免逐帧扫描每段造成 O(bars×frames) 开销 */
function windowMean(
  series: Float32Array | undefined,
  times: Float32Array,
  start: number,
  end: number,
  fallback: number,
): number {
  if (!series || series.length === 0) return fallback;
  const samples: number[] = [];
  for (let k = 0; k < 8; k++) {
    const t = start + ((k + 0.5) * (end - start)) / 8;
    let lo = 0;
    let hi = times.length - 1;
    if (t <= times[0]) { samples.push(series[0]); continue; }
    if (t >= times[hi]) { samples.push(series[hi]); continue; }
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= t) lo = mid;
      else hi = mid;
    }
    const span = times[hi] - times[lo] || 1;
    const a = (t - times[lo]) / span;
    samples.push(series[lo] * (1 - a) + series[hi] * a);
  }
  return mean(samples);
}

/** 合并重叠或相接的区间，保留先出现的 reason */
function mergeRegions(input: SilenceRegion[]): SilenceRegion[] {
  const sorted = [...input].filter((r) => r.end > r.start).sort((a, b) => a.start - b.start);
  const merged: SilenceRegion[] = [];
  for (const region of sorted) {
    const last = merged[merged.length - 1];
    if (last && region.start <= last.end + 0.01) {
      last.end = Math.max(last.end, region.end);
      continue;
    }
    merged.push({ ...region });
  }
  return merged;
}

/** 静音 / 低能量区检测：帧 RMS + 首尾 onset + 淡入确认 */
export function analyzeSilence(
  data: AnalysisData,
  config: ChartConfig,
): SilenceAnalysis {
  const afterSec = config.silenceAfterMs / 1000;
  const beforeSec = config.silenceBeforeMs / 1000;
  const onsets = data.onsets ?? [];
  const firstOnset = onsets.length ? onsets[0].time : 0;
  const lastOnset = onsets.length ? onsets[onsets.length - 1].time : 0;
  const empty: SilenceAnalysis = {
    regions: [], threshold: 0, medianEnergy: 0, firstOnset, lastOnset,
    droppedCandidates: 0, afterMs: config.silenceAfterMs, beforeMs: config.silenceBeforeMs,
  };
  const series = data.rms && data.rms.length ? data.rms : data.envelope;
  const times = frameTimesOf(data);
  if (!series || series.length < 2 || times.length < 2) return empty;

  const medianEnergy = median(Array.from(series).filter((v) => Number.isFinite(v)));
  if (medianEnergy <= 1e-6) return { ...empty, medianEnergy };
  const threshold = medianEnergy * config.silenceEnergyRatio;
  const step = frameStep(times);
  const minFrames = Math.max(1, Math.ceil(config.silenceMinMs / 1000 / step) - 1);
  const regions: SilenceRegion[] = [];

  let runStart = -1;
  for (let i = 0; i < series.length; i++) {
    const low = series[i] < threshold;
    if (low && runStart < 0) runStart = i;
    if ((!low || i === series.length - 1) && runStart >= 0) {
      const endIndex = low && i === series.length - 1 ? i : i - 1;
      if (endIndex - runStart >= minFrames) {
        regions.push({
          start: times[runStart],
          end: Math.min(data.duration, times[endIndex] + step),
          reason: 'low_energy',
        });
      }
      runStart = -1;
    }
  }

  // 淡入：从 0 缓慢上升时，直到连续 fadeConfirmMs 高于阈值才结束
  const confirmFrames = Math.max(1, Math.ceil(config.fadeConfirmMs / 1000 / step));
  if (series[0] < threshold || (regions[0] && regions[0].start <= times[0] + step)) {
    for (let i = 0; i + confirmFrames < series.length; i++) {
      let ok = true;
      for (let k = 0; k < confirmFrames; k++) {
        if (series[i + k] < threshold) { ok = false; break; }
      }
      if (ok) {
        regions.push({ start: times[0], end: times[i], reason: 'fade_in' });
        break;
      }
    }
  }

  if (onsets.length > 0 && firstOnset > times[0] + 1e-3) {
    regions.push({ start: times[0], end: firstOnset, reason: 'lead_in' });
  }
  if (onsets.length > 0 && lastOnset < data.duration - 1e-3) {
    regions.push({ start: lastOnset, end: data.duration, reason: 'tail' });
  }

  return {
    regions: mergeRegions(regions),
    threshold,
    medianEnergy,
    firstOnset,
    lastOnset,
    droppedCandidates: 0,
    afterMs: config.silenceAfterMs,
    beforeMs: config.silenceBeforeMs,
  };
}

/** 严格落在静音区内（不含边界留白），用于生成后自检 */
export function isInSilenceRegion(time: number, silence: SilenceAnalysis): boolean {
  return silence.regions.some((r) => time >= r.start - 1e-6 && time <= r.end + 1e-6);
}

/** 生成期判定：静音区 + 前后留白内都不允许放 note */
export function isTimeAllowed(time: number, silence: SilenceAnalysis): boolean {
  const after = silence.afterMs / 1000;
  const before = silence.beforeMs / 1000;
  for (const region of silence.regions) {
    if (time > region.start - before + 1e-6 && time < region.end + after - 1e-6) return false;
  }
  return true;
}

/** Hold 可延伸到的最远时间：不能越过下一处静音区的边界提前量 */
export function maxDurationBeforeSilence(time: number, silence: SilenceAnalysis): number {
  const before = silence.beforeMs / 1000;
  let limit = Infinity;
  for (const region of silence.regions) {
    if (region.start > time + 1e-6) {
      limit = Math.min(limit, region.start - before - time);
    }
  }
  return Math.max(0, limit);
}

function buildBarFeatures(
  data: AnalysisData,
  period: number,
  phase: number,
  onsets: readonly { time: number }[],
): BarFeature[] {
  const barLength = period * 4;
  const bars = Math.max(1, Math.ceil(data.duration / barLength));
  const times = frameTimesOf(data);
  const rms = data.rms ?? data.envelope;
  const flux = data.flux ?? data.envelope;
  const lowHigh = data.lowHighRatio ?? data.bandLow ?? new Float32Array(0);
  const features: BarFeature[] = [];
  for (let bar = 0; bar < bars; bar++) {
    const start = phase + bar * barLength;
    const end = start + barLength;
    const density = onsets.reduce(
      (count, onset) => count + (onset.time >= start && onset.time < end ? 1 : 0),
      0,
    );
    features.push({
      index: bar,
      start,
      end,
      energy: windowMean(rms, times, start, end, 0),
      flux: windowMean(flux, times, start, end, 0),
      lowHigh: windowMean(lowHigh, times, start, end, 0.5),
      density,
    });
  }
  return features;
}

function detectBoundaries(
  features: readonly BarFeature[],
  config: ChartConfig,
): number[] {
  if (features.length < 2) return [];
  const window = clamp(Math.round(config.sectionWindowBars), 2, 16);
  const energyAvg = Math.max(mean(features.map((f) => f.energy)), 1e-4);
  const fluxAvg = Math.max(mean(features.map((f) => f.flux)), 1e-4);
  const densityAvg = Math.max(mean(features.map((f) => f.density)), 1);

  const windowMeanOf = (values: readonly number[], start: number, end: number): number => {
    let sum = 0;
    let count = 0;
    for (let i = Math.max(0, start); i < Math.min(values.length, end); i++) {
      sum += values[i];
      count++;
    }
    return count ? sum / count : values[Math.max(0, Math.min(values.length - 1, start))];
  };
  const energy = features.map((f) => f.energy);
  const flux = features.map((f) => f.flux);
  const lowHigh = features.map((f) => f.lowHigh);
  const density = features.map((f) => f.density);

  const scored: { bar: number; score: number }[] = [];
  for (let i = 1; i < features.length; i++) {
    const beforeEnergy = windowMeanOf(energy, i - window, i);
    const afterEnergy = windowMeanOf(energy, i, i + window);
    const beforeFlux = windowMeanOf(flux, i - window, i);
    const afterFlux = windowMeanOf(flux, i, i + window);
    const beforeLowHigh = windowMeanOf(lowHigh, i - window, i);
    const afterLowHigh = windowMeanOf(lowHigh, i, i + window);
    const beforeDensity = windowMeanOf(density, i - window, i);
    const afterDensity = windowMeanOf(density, i, i + window);
    const score =
      (Math.abs(afterEnergy - beforeEnergy) / energyAvg) * 0.45 +
      (Math.abs(afterFlux - beforeFlux) / fluxAvg) * 0.2 +
      (Math.abs(afterDensity - beforeDensity) / densityAvg) * 0.25 +
      Math.abs(afterLowHigh - beforeLowHigh) * 0.15;
    if (score > SECTION_CONFIG.boundaryScore) scored.push({ bar: i, score });
  }
  // 同一突变会在相邻小节连续触发；按分数做非极大抑制，至少间隔 minBars
  const minGap = clamp(Math.round(config.sectionMinBars), 2, 16);
  const accepted: { bar: number; score: number }[] = [];
  for (const candidate of scored.sort((a, b) => b.score - a.score)) {
    if (accepted.every((item) => Math.abs(item.bar - candidate.bar) >= minGap)) {
      accepted.push(candidate);
    }
  }
  return accepted.map((item) => item.bar).sort((a, b) => a - b);
}

/** 由突变点生成段落，并把过短段合并到相邻段、过长段拆到上限 */
function segmentBars(boundaries: readonly number[], barCount: number, config: ChartConfig): [number, number][] {
  const minBars = clamp(Math.round(config.sectionMinBars), 1, 16);
  const maxBars = clamp(Math.round(config.sectionMaxBars), minBars, 64);
  const cuts = [0, ...boundaries.filter((b) => b > 0 && b < barCount), barCount];
  let segments: [number, number][] = [];
  for (let i = 0; i < cuts.length - 1; i++) segments.push([cuts[i], cuts[i + 1]]);

  // 过短段优先并入前一段；首段过短则并入后一段
  let changed = true;
  while (changed && segments.length > 1) {
    changed = false;
    for (let i = 0; i < segments.length; i++) {
      if (segments[i][1] - segments[i][0] >= minBars) continue;
      if (i > 0) segments[i - 1][1] = segments[i][1];
      else segments[1][0] = segments[i][1];
      segments.splice(i, 1);
      changed = true;
      break;
    }
  }

  const split: [number, number][] = [];
  for (const [start, end] of segments) {
    let cursor = start;
    while (end - cursor > maxBars) {
      split.push([cursor, cursor + maxBars]);
      cursor += maxBars;
    }
    if (cursor < end) split.push([cursor, end]);
  }
  return split.length ? split : [[0, Math.max(1, barCount)]];
}

function silenceOverlap(start: number, end: number, silence: SilenceAnalysis): number {
  let covered = 0;
  for (const region of silence.regions) {
    const from = Math.max(start, region.start);
    const to = Math.min(end, region.end);
    if (to > from) covered += to - from;
  }
  return (covered / Math.max(0.001, end - start)) || 0;
}

/** 规则标签判定：全部基于能量 / 通量 / 频段比 / 位置 / 重复度，不做聚类 */
function labelSegments(
  segments: [number, number][],
  features: readonly BarFeature[],
  silence: SilenceAnalysis,
  barCount: number,
): InternalSegment[] {
  const globalEnergy = Math.max(mean(features.map((f) => f.energy)), 1e-4);
  const globalDensity = Math.max(mean(features.map((f) => f.density)), 1e-4);
  return segments.map(([startBar, endBar], index) => {
    const bars = features.slice(startBar, endBar);
    const energy = mean(bars.map((b) => b.energy));
    const flux = mean(bars.map((b) => b.flux));
    const lowHigh = mean(bars.map((b) => b.lowHigh));
    const density = mean(bars.map((b) => b.density));
    const energyRatio = energy / globalEnergy;
    const densityRatio = density / globalDensity;
    const startRatio = startBar / Math.max(1, barCount);
    const endRatio = endBar / Math.max(1, barCount);
    const firstHalf = mean(bars.slice(0, Math.max(1, Math.floor(bars.length / 2))).map((b) => b.energy));
    const secondHalf = mean(bars.slice(Math.floor(bars.length / 2)).map((b) => b.energy));
    const slope = (secondHalf - firstHalf) / globalEnergy;
    const lowHighShift = Math.abs(bars[0]?.lowHigh ?? lowHigh) -
      Math.abs(bars[bars.length - 1]?.lowHigh ?? lowHigh);
    const repeated = bars.length > 1
      ? bars.slice(1).filter((b, i) => Math.abs(b.energy - bars[i].energy) <= globalEnergy * 0.12).length / (bars.length - 1)
      : 0;
    const covered = silenceOverlap(
      features[startBar]?.start ?? 0,
      features[endBar - 1]?.end ?? 0,
      silence,
    );

    let label: DetailedSectionLabel;
    if (covered > 0.5 || energyRatio < 0.45) label = 'gap';
    else if (index === 0 && endRatio <= 0.3 && (energyRatio < 0.9 || densityRatio < 0.8)) label = 'intro';
    else if (index === segments.length - 1 && startRatio >= 0.7 && energyRatio < 0.95) label = 'outro';
    else if (slope > 0.1 && densityRatio >= 0.85) label = 'build';
    else if (energyRatio > 1.08 && densityRatio > 1.05 && (lowHigh > 0.35 || repeated > 0.5)) label = 'chorus';
    else if (startRatio > 0.3 && endRatio < 0.98 && (energyRatio < 0.9 || Math.abs(lowHighShift) > 0.12)) label = 'bridge';
    else label = 'verse';

    return { startBar, endBar, label, energy, flux, lowHigh, density };
  });
}

function rangeFor(label: DetailedSectionLabel): readonly [number, number] {
  return SECTION_CONFIG.densityBase[label];
}

/**
 * 段落目标密度直接取难度表区间中值（不再用全局 boost 缩放），
 * 保证 verse / chorus 严格落在需求给定的密度区间内；6 轨只做轻微补偿且仍受 maxPerBar 封顶。
 */
function targetForLabel(label: DetailedSectionLabel, config: ChartConfig): number {
  const table = SECTION_DENSITY_PRESETS[config.difficulty];
  const range = table[label] ?? rangeFor(label);
  const mid = (range[0] + range[1]) / 2;
  const laneAdjust = config.laneCount === 6
    ? (config.difficulty === 'hard' ? 1.08 : config.difficulty === 'expert' ? 1.05 : 1)
    : 1;
  const floor = label === 'gap' ? 0 : 1;
  return clamp(Math.round(mid * laneAdjust), floor, config.maxPerBar);
}

/** 段落目标密度：构建段线性爬升，副歌进入前预爬升，桥段进入时突降 */
function buildBarTargets(
  segments: readonly InternalSegment[],
  barCount: number,
  config: ChartConfig,
): { labels: DetailedSectionLabel[]; targets: number[] } {
  const labels: DetailedSectionLabel[] = new Array(barCount).fill('verse');
  const targets: number[] = new Array(barCount).fill(0);
  const maxPerBar = config.maxPerBar;
  const verse = targetForLabel('verse', config);
  const chorus = targetForLabel('chorus', config);
  const edge = SECTION_CONFIG.edgeBars;

  for (const segment of segments) {
    const length = Math.max(1, segment.endBar - segment.startBar);
    const base = targetForLabel(segment.label, config);
    for (let local = 0; local < length; local++) {
      const bar = segment.startBar + local;
      labels[bar] = segment.label;
      let target = base;
      if (segment.label === 'build') {
        const t = length === 1 ? 1 : local / (length - 1);
        target = Math.round(verse + (chorus - verse) * t);
      }
      if (local < edge && segment.label !== 'gap') target -= 1;
      if (length - local <= edge && segment.label !== 'gap') target += 1;
      targets[bar] = clamp(target, segment.label === 'gap' ? 0 : 1, maxPerBar);
    }
    if (segment.label === 'chorus' && segment.startBar > 0) {
      const prev = targets[segment.startBar - 1];
      targets[segment.startBar - 1] = clamp(
        Math.max(prev, Math.round((prev + targets[segment.startBar]) / 2)),
        1,
        maxPerBar,
      );
    }
    if (segment.label === 'bridge' && segment.startBar > 0) {
      // 桥段进入时骤降到 verse 的约 70%，主动留空
      const prev = targets[segment.startBar - 1];
      const drop = Math.max(1, Math.round(verse * 0.7));
      targets[segment.startBar] = clamp(Math.min(targets[segment.startBar], prev - 2, drop), 0, maxPerBar);
    }
  }
  // 副歌结束后 1 小节突然下降，形成释放感；紧邻下一段仍是 chorus 时不触发
  for (const segment of segments) {
    if (segment.label !== 'chorus' || segment.endBar >= barCount) continue;
    if (labels[segment.endBar] === 'chorus') continue;
    const release = Math.max(1, Math.round(verse * 0.7));
    targets[segment.endBar] = clamp(Math.min(targets[segment.endBar], release), 0, maxPerBar);
  }
  return { labels, targets };
}

/**
 * 段落人声主导度：中频能量占比 + 频谱平坦度的反面（谐波性）+ 谐波峰稳定性，
 * 叠加段落标签偏置（verse/chorus 略升，build/bridge/gap 降权），全部可解释、无模型。
 */
function computeBarVocalDominance(
  data: AnalysisData,
  barRanges: readonly { start: number; end: number }[],
  labels: readonly DetailedSectionLabel[],
): number[] {
  const times = data.frameTimes;
  const low = data.bandLow;
  const mid = data.bandMid;
  const high = data.bandHigh;
  const flat = data.flatness;
  if (!times || !low || !mid || !high || !flat) return labels.map(() => 0);
  return labels.map((label, bar) => {
    const range = barRanges[bar];
    if (!range) return 0;
    let midShare = 0;
    let flatHarm = 0;
    let harmPeaks = 0;
    let n = 0;
    for (let i = 0; i < times.length; i++) {
      const t = times[i];
      if (t < range.start || t >= range.end) continue;
      const total = low[i] + mid[i] + high[i];
      if (total <= 1e-6) continue;
      midShare += mid[i] / total;
      flatHarm += 1 - flat[i];
      harmPeaks += data.harmonicity?.[i] ?? (1 - flat[i]);
      n++;
    }
    if (!n) return 0;
    const midNorm = clamp((midShare / n) / 0.55, 0, 1);
    // 谐波峰稳定性做锐化：简单器乐旋律的峰数通常低于人声共振峰结构。
    const harmNorm = clamp(((harmPeaks / n) - 0.55) / 0.35, 0, 1);
    return clamp(
      0.4 * midNorm + 0.3 * (flatHarm / n) + 0.3 * harmNorm +
      (VOCAL_CONFIG.labelBias[label] ?? 0),
      0, 1,
    );
  });
}

interface CandidateLike {
  time: number;
  /** 已包含段落强度与人声倾向加权的调度分数 */
  score: number;
  strong: boolean;
  /** 乐句首音（每 4 小节首拍）在弱段落必须保留 */
  phraseStart: boolean;
  expected: boolean;
  /** 人声倾向 0~1（不存在时为 0） */
  vocalScore: number;
  /** 0=乐句起音（高倾向且靠近节拍网格），1=持续重音，2=伴奏兜底 */
  vocalTier: 0 | 1 | 2;
}

/**
 * 段落候选加权：强度加权保持不变；人声倾向只在“ vocalScore >= 阈值”时参与混合，
 * 低倾向的伴奏候选完全保留原分数（按普通候选处理），避免全局压低造成物量/吞音率回归。
 * baseScore 保留原始值，重复调用不会二次放大；只改候选分数，不动段落识别与指法约束。
 */
function applyCandidateSectionBoost(
  data: AnalysisData,
  strengths: readonly number[],
  barLength: number,
  phase: number,
  barVocalDominance: readonly number[],
): void {
  for (const candidate of data.candidates ?? []) {
    const base = candidate.baseScore ?? candidate.score;
    candidate.baseScore = base;
    const bar = Math.floor((candidate.time - phase) / barLength);
    const strength = strengths[bar] ?? 0;
    const boost = strength > STRENGTH_CONFIG.strongThreshold ? STRENGTH_CONFIG.strongSectionBoost : 1;
    candidate.sectionBoost = boost;
    const oldScore = clamp(base * boost, 0, 1);
    const vocal = candidate.vocalScore ?? 0;
    if (vocal < VOCAL_CONFIG.vocalScoreMin) {
      candidate.score = oldScore;
      continue;
    }
    const dominant = (barVocalDominance[bar] ?? 0) >= VOCAL_CONFIG.barDominanceMin;
    const mix = dominant ? VOCAL_CONFIG.dominantMix : VOCAL_CONFIG.nonDominantMix;
    candidate.score = clamp(oldScore * mix.base + vocal * mix.vocal, 0, 1);
  }
}

function toCandidates(
  data: AnalysisData,
  phase: number,
  period: number,
  barVocalDominance: readonly number[],
): CandidateLike[] {
  const barLength = period * 4;
  const candidateOf = (candidate: {
    time: number; score: number; vocalScore?: number; gridErrorMs?: number;
    isStrongBeat?: boolean; expected?: boolean;
  }): CandidateLike => {
    const bar = Math.floor((candidate.time - phase) / barLength);
    const vocalScore = candidate.vocalScore ?? 0;
    const dominant = (barVocalDominance[bar] ?? 0) >= VOCAL_CONFIG.barDominanceMin;
    const onGrid = (candidate.gridErrorMs ?? 999) <= VOCAL_CONFIG.phraseGridMs;
    const vocalTier: 0 | 1 | 2 = dominant && vocalScore >= VOCAL_CONFIG.highVocalMin
      ? (onGrid ? 0 : 1) : 2;
    return {
      time: candidate.time,
      score: candidate.score,
      strong: candidate.isStrongBeat === true,
      phraseStart: Math.abs(
        candidate.time - (phase + Math.round((candidate.time - phase) / barLength) * barLength),
      ) < 1e-3 && Math.round((candidate.time - phase) / barLength) % 4 === 0,
      expected: candidate.expected === true,
      vocalScore,
      vocalTier,
    };
  };
  if (data.candidates && data.candidates.length) return data.candidates.map(candidateOf);
  return (data.onsets ?? []).map((onset) => candidateOf({
    time: onset.time, score: onset.strength,
  }));
}

/**
 * 加权区间调度（替代“按时间顺序 + 最小间隔一刀切”）：
 * 单元内按置信度从高到低排序，高分候选先获得占位权；后续候选只要与已保留的
 * 任意一个候选间隔小于 minGap 就跳过，继续尝试更晚的低分候选。实现只用数组遍历。
 */
/** 强小节高分候选与已占位冲突时，就近微调落点而不是直接删除（仍满足 minGap） */
function relocateHighScore(
  time: number,
  kept: readonly CandidateLike[],
  minGap: number,
  bounds: { start: number; end: number },
): number | null {
  // 搜索范围放宽到 2 个 minGap：高分密集处允许小幅挪动到相邻半拍空位，仍严格满足间隔。
  const step = Math.max(0.005, minGap / 6);
  for (let k = 1; k <= 12; k++) {
    for (const sign of [1, -1]) {
      const shifted = Math.round((time + sign * step * k) * 1000) / 1000;
      if (shifted < bounds.start || shifted >= bounds.end) continue;
      if (kept.every((item) => Math.abs(item.time - shifted) >= minGap - 1e-6)) return shifted;
    }
  }
  return null;
}

function scheduleBarCandidates(
  usable: readonly CandidateLike[],
  minGapMs: number,
  target: number,
  strength: number,
  strongBar: boolean,
  bounds: { start: number; end: number },
): {
  kept: CandidateLike[];
  dropped: CandidateLike[];
  gapDropped: CandidateLike[];
  droppedLow: number;
  droppedHigh: number;
  gapDroppedLow: number;
  gapDroppedHigh: number;
  budgetDropped: number;
  highScoreBudgetDropped: number;
  expectedKept: number;
  candidateInsufficient: boolean;
  relocated: { fromMs: number; toTime: number }[];
} {
  const minGap = minGapMs / 1000;
  const candidateInsufficient = usable.length < target;
  const weak = !strongBar && strength < STRENGTH_CONFIG.weakThreshold;
  const strongBonus = weak ? 0.35 : 0.12;
  const weakPenalty = weak ? -0.06 : 0;
  const vocalBonus = (candidate: CandidateLike): number =>
    candidate.vocalTier === 0 ? VOCAL_CONFIG.phraseBonus
      : candidate.vocalTier === 1 ? VOCAL_CONFIG.sustainBonus : 0;
  const rankOf = (candidate: CandidateLike): number =>
    candidate.score + (candidate.strong ? strongBonus : weakPenalty) +
    vocalBonus(candidate) + (candidate.expected ? -0.08 : 0);
  const byRank = (a: CandidateLike, b: CandidateLike): number =>
    rankOf(b) - rankOf(a) || a.time - b.time;
  // 强段落高分优先占位；弱段落强拍 / 乐句首音优先，其余按 score 排序。
  const mustKeep = weak ? usable.filter((item) => item.strong || item.phraseStart) : [];
  const ranked = weak
    ? [...mustKeep.sort(byRank), ...usable.filter((item) => !mustKeep.includes(item)).sort(byRank)]
    : [...usable].sort(byRank);
  const kept: CandidateLike[] = [];
  const dropped: CandidateLike[] = [];
  const gapDropped: CandidateLike[] = [];
  const relocated: { fromMs: number; toTime: number }[] = [];
  let budgetDropped = 0;
  let highScoreBudgetDropped = 0;
  let expectedKept = 0;
  for (const candidate of ranked) {
    if (kept.length >= target) {
      // 人声主导段：高 vocalScore 候选优先占位，用同小节里最低优先级的非人声候选交换，
      // 小节预算不变（只改变“采哪些”，不改变“采多少”），仍严格满足 minGap。
      if (candidate.vocalTier <= 1) {
        let victimIndex = -1;
        let victimRank = Infinity;
        for (let i = 0; i < kept.length; i++) {
          const item = kept[i];
          if (item.vocalTier <= 1) continue;
          const rank = rankOf(item);
          if (rank < victimRank) { victimRank = rank; victimIndex = i; }
        }
        if (victimIndex >= 0) {
          const victim = kept[victimIndex];
          const remaining = kept.filter((_, i) => i !== victimIndex);
          if (!remaining.some((item) => Math.abs(item.time - candidate.time) < minGap - 1e-6)) {
            kept[victimIndex] = candidate;
            dropped.push(victim);
            budgetDropped++;
            if (victim.score >= 0.6) highScoreBudgetDropped++;
            continue;
          }
        }
      }
      dropped.push(candidate);
      budgetDropped++;
      if (candidate.score >= 0.6) highScoreBudgetDropped++;
      continue;
    }
    // 与结果列表中“任意”候选比较，而不是只和前一个保留候选比较
    if (kept.some((item) => Math.abs(item.time - candidate.time) < minGap - 1e-6)) {
      // 强段落高分、以及“候选不足”的小节，优先就近微调落点而不是直接删除。
      if ((strongBar && candidate.score >= 0.6) || candidateInsufficient || candidate.vocalTier <= 1) {
        const shifted = relocateHighScore(candidate.time, kept, minGap, bounds);
        if (shifted != null) {
          kept.push({ ...candidate, time: shifted });
          relocated.push({ fromMs: Math.round(candidate.time * 1000), toTime: shifted });
          if (candidate.expected) expectedKept++;
          continue;
        }
      }
      dropped.push(candidate);
      gapDropped.push(candidate);
      continue;
    }
    kept.push(candidate);
    if (candidate.expected) expectedKept++;
  }
  kept.sort((a, b) => a.time - b.time);
  const countByScore = (items: readonly CandidateLike[]): [number, number] => {
    let low = 0;
    let high = 0;
    for (const item of items) {
      if (item.score >= 0.6) high++;
      else low++;
    }
    return [low, high];
  };
  const [droppedLow, droppedHigh] = countByScore(dropped);
  const [gapDroppedLow, gapDroppedHigh] = countByScore(gapDropped);
  return {
    kept, dropped, gapDropped, droppedLow, droppedHigh, gapDroppedLow, gapDroppedHigh,
    budgetDropped, highScoreBudgetDropped, expectedKept, candidateInsufficient, relocated,
  };
}

/** 分数分布分桶：确认被调度舍弃的主要是低分候选 */
function scoreBucket(score: number): number {
  if (score < 0.35) return 0;
  if (score < 0.5) return 1;
  if (score < 0.6) return 2;
  if (score < 0.75) return 3;
  return 4;
}

/** 数值在有序数组中的分位位置（0~1），用于把能量 / 通量转成可解释的相对强度 */
function percentileRank(value: number, sorted: readonly number[]): number {
  if (sorted.length <= 1) return 0.5;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo / sorted.length;
}

/**
 * 逐小节局部强度：RMS 分位 0.30 + 低频突出 0.25 + 通量 0.20 + onset 置信/数量 0.15 + 节拍稳定 0.10。
 * 输出 raw 与 4 小节滑窗（保留 35% 原始峰值）两个版本；没有可选特征时退化到 envelope / lowHighRatio。
 */
export function computeBarStrength(
  data: AnalysisData,
  features: readonly BarFeature[],
): { raw: number[]; smoothed: number[] } {
  const barCount = features.length;
  if (barCount === 0) return { raw: [], smoothed: [] };
  const times = frameTimesOf(data);
  const rms = data.rms ?? data.envelope;
  const flux = data.flux ?? data.envelope;
  const low = data.bandLow ?? data.lowHighRatio;
  const onsetLike = (data.candidates ?? data.onsets ?? []) as readonly {
    time: number; score?: number; strength?: number;
  }[];

  const rmsMeans = features.map((f) => windowMean(rms, times, f.start, f.end, f.energy));
  const fluxMeans = features.map((f) => windowMean(flux, times, f.start, f.end, f.flux));
  const lowMeans = features.map((f) => windowMean(low, times, f.start, f.end, f.lowHigh));
  const sortedRms = [...rmsMeans].sort((a, b) => a - b);
  const sortedFlux = [...fluxMeans].sort((a, b) => a - b);
  const sortedLow = [...lowMeans].sort((a, b) => a - b);
  const maxOnsets = Math.max(1, ...features.map((f) => f.density));
  const barOnsets = features.map((f) =>
    onsetLike.filter((o) => o.time >= f.start && o.time < f.end),
  );

  const raw = features.map((f, i) => {
    const confidence = barOnsets[i].map((o) => o.score ?? o.strength ?? 0.5);
    const meanConfidence = mean(confidence);
    const countScore = Math.min(1, barOnsets[i].length / maxOnsets);
    const onsetScore = clamp(0.6 * meanConfidence + 0.4 * countScore, 0, 1);
    // 节拍稳定：小节内 onset 间隔与 1/2 拍网格的偏差越小越稳定；样本不足时回落到全曲 BPM 置信度
    const gaps: number[] = [];
    for (let k = 1; k < barOnsets[i].length; k++) {
      const delta = barOnsets[i][k].time - barOnsets[i][k - 1].time;
      if (delta > 0.02) gaps.push(delta);
    }
    let stability: number;
    if (gaps.length >= 2 && f.end > f.start) {
      const halfBeat = Math.max(0.05, (f.end - f.start) / 8);
      const deviation = mean(gaps.map((g) => {
        const unit = g / halfBeat;
        return Math.abs(unit - Math.round(unit));
      }));
      stability = clamp(1 - deviation, 0, 1);
    } else {
      stability = clamp(0.5 * data.confidence + 0.25, 0, 1);
    }
    const value =
      percentileRank(rmsMeans[i], sortedRms) * STRENGTH_WEIGHTS.rmsPercentile +
      percentileRank(lowMeans[i], sortedLow) * STRENGTH_WEIGHTS.lowBand +
      percentileRank(fluxMeans[i], sortedFlux) * STRENGTH_WEIGHTS.flux +
      onsetScore * STRENGTH_WEIGHTS.onset +
      stability * STRENGTH_WEIGHTS.beatStability;
    return clamp(value, 0, 1);
  });

  const half = Math.max(1, Math.floor(STRENGTH_CONFIG.smoothBars / 2));
  const smoothed = raw.map((_, i) => {
    let sum = 0;
    let count = 0;
    for (let k = Math.max(0, i - half); k <= Math.min(raw.length - 1, i + half); k++) {
      sum += raw[k];
      count++;
    }
    const avg = count ? sum / count : raw[i];
    return clamp(avg * (1 - STRENGTH_CONFIG.peakPreserve) + raw[i] * STRENGTH_CONFIG.peakPreserve, 0, 1);
  });
  return { raw, smoothed };
}

function rangeForDifficulty(label: DetailedSectionLabel, config: ChartConfig): readonly [number, number] {
  const preset = SECTION_DENSITY_PRESETS[config.difficulty][label]
    ?? SECTION_CONFIG.densityBase[label];
  return [preset[0], Math.min(preset[1], config.maxPerBar)];
}

/**
 * 段落基准（区间）+ 局部强度修正：
 * target = 中点 + (strength - 0.5) × 2 × swing，clamp 到区间内；
 * 再叠加强开头 / 主歌短暂上探 / 弱副歌下探三个显式例外，最后做相邻 ≤3 的渐变约束。
 */
export function applyStrengthDensity(
  labels: readonly DetailedSectionLabel[],
  baseTargets: readonly number[],
  strengths: readonly number[],
  config: ChartConfig,
): { targets: number[]; infos: BarDensityInfo[] } {
  const barCount = labels.length;
  const enabled = strengthCorrectionEnabled();
  const infos: BarDensityInfo[] = [];
  const targets = new Array<number>(barCount).fill(0);
  const verseMin = rangeForDifficulty('verse', config)[0];
  const chorusMin = rangeForDifficulty('chorus', config)[0];
  const introBars = Math.min(STRENGTH_CONFIG.introBoostBars, barCount);
  const introAvgStrength = introBars
    ? mean(strengths.slice(0, introBars))
    : 0;
  let upreachRun = 0;

  for (let bar = 0; bar < barCount; bar++) {
    const label = labels[bar];
    const [rMin, rMax] = rangeForDifficulty(label, config);
    const min = label === 'gap' ? 0 : Math.max(0, rMin);
    const max = Math.max(min, rMax);
    const strength = strengths[bar];
    const base = baseTargets[bar];
    const mid = (min + max) / 2;
    const swing = Math.min(DENSITY_SWING[label], (max - min) / 2);
    let target = mid + (strength - 0.5) * 2 * swing;
    let adjustment: BarDensityInfo['adjustment'] = 'none';

    if (enabled) {
      if (label === 'build') {
        // build 保留线性爬升骨架，但由强度决定爬升的起点与终点高度
        target = target * 0.55 + base * 0.45;
        adjustment = 'build_ramp';
      }
      target = clamp(target, min, max);
      // 边界过渡：副歌前 / 桥段进入 / 副歌退出，弱的小节不做硬爬升
      const nextLabel = labels[bar + 1];
      const prevLabel = labels[bar - 1];
      const boundary = label !== 'chorus' && nextLabel === 'chorus'
        || label === 'chorus' && prevLabel !== undefined && prevLabel !== 'chorus'
        || label === 'bridge' && prevLabel !== 'bridge'
        || label === 'chorus' && nextLabel !== undefined && nextLabel !== 'chorus';
      if (boundary) {
        if (strength < 0.45) target = Math.min(target, mid);
        else target = Math.max(target, Math.min(base, max));
        if (adjustment === 'none') adjustment = 'boundary';
      }
      // 强节奏开头：intro 不被压在 1~2，至少达到 verse 下限
      if (label === 'intro' && bar < introBars && introAvgStrength > STRENGTH_CONFIG.introBoostAvgStrength) {
        const boosted = verseMin + (strength > 0.85 ? 1 : 0);
        if (target < boosted) { target = boosted; adjustment = 'intro_boost'; }
      }
      // 主歌突强：最多连续 2 小临时上探到 chorus 下限
      if (label === 'verse' && strength > STRENGTH_CONFIG.strongThreshold && target < chorusMin) {
        if (upreachRun < STRENGTH_CONFIG.verseUpreachMaxBars) {
          // 目标密度直接上探到 chorus 区间下限（实际候选预算在 buildSectionPlan 中再留降级余量）
          target = Math.min(chorusMin, config.maxPerBar);
          upreachRun++;
          adjustment = 'verse_upreach';
        }
      } else if (label !== 'verse' || strength <= STRENGTH_CONFIG.strongThreshold) {
        upreachRun = 0;
      }
      // 弱副歌：允许下探 1~2 note，制造呼吸感
      if (label === 'chorus' && strength < STRENGTH_CONFIG.weakThreshold) {
        const dip = strength < 0.2 ? STRENGTH_CONFIG.chorusDipMax : 1;
        target = Math.max(0, min - dip);
        adjustment = 'chorus_dip';
      }
    } else {
      target = base;
    }

    targets[bar] = clamp(Math.round(target), 0, config.maxPerBar);
    infos.push({
      bar, label, strength, strengthRaw: strength,
      range: [min, max], baseTarget: base, target: targets[bar], npmTarget: targets[bar],
      retained: 0, highScoreCandidates: 0, highScoreKept: 0,
      downgraded: 0, deleted: 0, actual: 0,
      adjustment,
    });
  }

  // 渐变约束：相邻小节目标差不超过 3；先正向再反向，差值单调收敛
  const maxDelta = STRENGTH_CONFIG.maxAdjacentDelta;
  for (let i = 1; i < barCount; i++) {
    const diff = targets[i] - targets[i - 1];
    if (Math.abs(diff) > maxDelta) {
      targets[i] = clamp(targets[i - 1] + Math.sign(diff) * maxDelta, 0, config.maxPerBar);
      infos[i].target = targets[i];
      if (infos[i].adjustment === 'none') infos[i].adjustment = 'gradient';
    }
  }
  for (let i = barCount - 2; i >= 0; i--) {
    const diff = targets[i] - targets[i + 1];
    if (Math.abs(diff) > maxDelta) {
      targets[i] = clamp(targets[i + 1] + Math.sign(diff) * maxDelta, 0, config.maxPerBar);
      infos[i].target = targets[i];
      if (infos[i].adjustment === 'none') infos[i].adjustment = 'gradient';
    }
  }
  return { targets, infos };
}

/**
 * NPM 总量分配：段落基准 + 局部强度只产生权重，绝对数量来自全曲目标总 note 数。
 * 每小节目标 clamp 到 [1, maxPerBar]（gap 允许 0），并按权重回收取整残差。
 */
export function allocateNpmBarTargets(
  labels: readonly DetailedSectionLabel[],
  baseTargets: readonly number[],
  strengths: readonly number[],
  config: ChartConfig,
  durationSec: number,
): { targets: number[]; totalTarget: number } {
  const preset = NPM_CONFIG[config.difficulty] ?? NPM_CONFIG.normal;
  const totalTarget = Math.max(1, Math.round(preset.targetNpm * Math.max(0.1, durationSec) / 60));
  const barSec = Math.max(0.1, durationSec / Math.max(1, labels.length));
  const gapCap = Math.max(1, Math.floor(barSec / Math.max(0.02, config.minGapMs / 1000)));
  const maxPerBar = Math.min(Math.max(1, Math.round(config.maxPerBar)), gapCap);
  const weights = labels.map((label, i) =>
    Math.max(0.05, baseTargets[i] ?? 0) *
    (label === 'gap' ? (config.difficulty === 'master' ? 0 : 0.12) : 1) *
    (0.55 + clamp(strengths[i] ?? 0.5, 0, 1)),
  );
  const weightSum = weights.reduce((sum, value) => sum + value, 0) || 1;
  const targets = labels.map((label, i) =>
    clamp(
      Math.round(totalTarget * weights[i] / weightSum),
      label === 'gap' ? 0 : 1,
      maxPerBar,
    ),
  );
  const orderDesc = weights.map((_, i) => i).sort((a, b) => weights[b] - weights[a]);
  const orderAsc = [...orderDesc].reverse();
  // 取整/封顶后的残差按权重回填，保持段落强弱比例不变
  let residual = totalTarget - targets.reduce((sum, value) => sum + value, 0);
  for (let pass = 0; pass < 12 && residual > 0; pass++) {
    for (const i of orderDesc) {
      if (residual <= 0) break;
      if (config.difficulty === 'master' && labels[i] === 'gap') continue;
      const room = maxPerBar - targets[i];
      if (room <= 0) continue;
      const add = Math.min(room, Math.max(1, Math.round(residual * weights[i] / weightSum)));
      targets[i] += add;
      residual -= add;
    }
  }
  for (let pass = 0; pass < 12 && residual < 0; pass++) {
    for (const i of orderAsc) {
      if (residual >= 0) break;
      const floor = labels[i] === 'gap' ? 0 : 1;
      const room = targets[i] - floor;
      if (room <= 0) continue;
      const cut = Math.min(room, Math.max(1, Math.round(-residual * weights[i] / weightSum)));
      targets[i] -= cut;
      residual += cut;
    }
  }
  return { targets, totalTarget };
}

/** 主入口：静音 → 段落 → 每小节按目标密度挑高置信度候选 */
export function buildSectionPlan(
  data: AnalysisData,
  config: ChartConfig,
  period: number,
  phase: number,
  silence: SilenceAnalysis,
): SectionPlan {
  const barLength = period * 4;
  const barCount = Math.max(1, Math.ceil(data.duration / barLength));
  const features = buildBarFeatures(data, period, phase, data.onsets ?? []);
  const segments = segmentBars(detectBoundaries(features, config), barCount, config);
  const labeled = labelSegments(segments, features, silence, barCount);
  const { labels, targets: baseTargets } = buildBarTargets(labeled, barCount, config);
  const { raw: strengthRaw, smoothed: strengths } = computeBarStrength(data, features);
  const { infos: barDensity } = applyStrengthDensity(labels, baseTargets, strengths, config);
  const allocated = allocateNpmBarTargets(labels, baseTargets, strengths, config, data.duration);
  const targets = allocated.targets;
  // 段落 / 强度的目标只作为分配权重；barTargets 与 barCaps 改为 NPM 总量分配结果
  for (let bar = 0; bar < barCount; bar++) {
    barDensity[bar].target = targets[bar];
    barDensity[bar].npmTarget = targets[bar];
  }
  const barRanges = features.map((f) => ({ start: f.start, end: f.end }));
  const barVocalDominance = computeBarVocalDominance(data, barRanges, labels);
  // 段落强度与人声主导度已知后再给候选加权；调度与 chart.ts 的分层保留都读取回写后的 score。
  applyCandidateSectionBoost(data, strengths, barLength, phase, barVocalDominance);
  const candidates = toCandidates(data, phase, period, barVocalDominance);
  const allowedOnsetTimes = new Set<number>();
  const candidateTimeOverride = new Map<number, number>();
  const droppedByBar = new Array<number>(barCount).fill(0);
  const droppedScoreHistogram = [0, 0, 0, 0, 0];
  const barCaps = new Array<number>(barCount).fill(0);
  const candidateStats: SectionCandidateStat[] = Array.from({ length: barCount }, () => ({
    candidates: 0, kept: 0, highScoreCandidates: 0, highScoreKept: 0,
    downgraded: 0, deleted: 0, droppedBySilence: 0, droppedByBudget: 0,
    scheduledKept: 0, scheduledDropped: 0, scheduledDroppedLow: 0, scheduledDroppedHigh: 0,
    scheduledGapDroppedLow: 0, scheduledGapDroppedHigh: 0, scheduledBudgetDropped: 0,
    scoreSum: 0, expectedCandidates: 0, expectedKept: 0,
    candidateInsufficientBars: 0, highScoreBudgetDropped: 0, highScoreExcess: 0,
    vocalCandidates: 0, vocalKept: 0, highVocalCandidates: 0,
    highVocalKept: 0, highVocalDropped: 0,
    highVocalGapDropped: 0, highVocalBudgetDropped: 0, vocalBackfilled: 0,
  }));

  // 段落平均人声候选数：某小节明显低于本段平均时，才允许从弱候选池补采。
  const barSegment = new Array<number>(barCount).fill(0);
  labeled.forEach((segment, index) => {
    for (let bar = segment.startBar; bar < segment.endBar; bar++) barSegment[bar] = index;
  });
  const vocalCountByBar = new Array<number>(barCount).fill(0);
  for (let bar = 0; bar < barCount; bar++) {
    const start = phase + bar * barLength;
    vocalCountByBar[bar] = candidates.filter((candidate) =>
      candidate.time >= start && candidate.time < start + barLength &&
      candidate.vocalScore >= VOCAL_CONFIG.vocalCandidateMin).length;
  }
  const sectionVocalAvg = labeled.map((segment) => {
    let sum = 0;
    let count = 0;
    for (let bar = segment.startBar; bar < segment.endBar; bar++) {
      sum += vocalCountByBar[bar] ?? 0;
      count++;
    }
    return count > 0 ? sum / count : 0;
  });

  for (let bar = 0; bar < barCount; bar++) {
    const start = phase + bar * barLength;
    const end = start + barLength;
    const inBar = candidates.filter((candidate) => candidate.time >= start && candidate.time < end);
    const usable = [...inBar.filter((candidate) => isTimeAllowed(candidate.time, silence))];
    const stat = candidateStats[bar];
    const dominance = barVocalDominance[bar] ?? 0;
    // 人声主导段且候选明显不足时补采低置信度高 vocalScore 候选；预算不变，只替换被挤掉的伴奏候选。
    if (dominance >= VOCAL_CONFIG.barDominanceMin &&
        (config.difficulty === 'expert' || config.difficulty === 'master')) {
      const expectedVocal = sectionVocalAvg[barSegment[bar]] ?? 0;
      if (expectedVocal > 0 && vocalCountByBar[bar] < expectedVocal * VOCAL_CONFIG.backfillRatio) {
        const minGap = config.minGapMs / 1000;
        for (const poolItem of data.vocalPool ?? []) {
          if (poolItem.time < start || poolItem.time >= end) continue;
          const vocal = poolItem.vocalScore ?? 0;
          if (vocal < VOCAL_CONFIG.backfillVocalMin || !isTimeAllowed(poolItem.time, silence)) continue;
          if (usable.some((candidate) => Math.abs(candidate.time - poolItem.time) < minGap - 1e-6)) continue;
          const onGrid = (poolItem.gridErrorMs ?? 999) <= VOCAL_CONFIG.phraseGridMs;
          usable.push({
            time: poolItem.time,
            score: clamp(poolItem.score, 0, VOCAL_CONFIG.backfillScoreMax),
            strong: poolItem.isStrongBeat === true,
            phraseStart: false,
            expected: true,
            vocalScore: vocal,
            vocalTier: dominance >= VOCAL_CONFIG.barDominanceMin && vocal >= VOCAL_CONFIG.highVocalMin
              ? (onGrid ? 0 : 1) : 2,
          });
          vocalCountByBar[bar]++;
          stat.vocalBackfilled++;
        }
      }
    }
    stat.candidates = inBar.length;
    stat.droppedBySilence = inBar.length - usable.length;
    stat.scoreSum = usable.reduce((sum, candidate) => sum + candidate.score, 0);
    stat.expectedCandidates = usable.filter((candidate) => candidate.expected).length;
    droppedByBar[bar] += stat.droppedBySilence;
    // NPM 目标数是小节预算；强段落按置信度保留，预算按高分保留率抬升（仍受 maxPerBar 封顶）。
    let keepCount = targets[bar];
    const strength = strengths[bar];
    const npmPreset = NPM_CONFIG[config.difficulty] ?? NPM_CONFIG.normal;
    const strongBar = labels[bar] === 'chorus' || labels[bar] === 'build' ||
      strength > STRENGTH_CONFIG.strongThreshold;
    const keepRate = strongBar ? npmPreset.strongKeepRate : STRENGTH_CONFIG.defaultHighScoreKeepRate;
    if (strongBar) {
      const highUsable = usable.filter((candidate) => candidate.score >= 0.6).length;
      const minHighKept = Math.ceil(highUsable * keepRate);
      keepCount = Math.max(keepCount, Math.min(usable.length, minHighKept, config.maxPerBar));
    }
    // 高 NPM 档在强段落 / 人声主导段多留 1 个候选给候选池，最终总数由 NPM 上限统一收口。
    // 这是“允许保留更多人声候选”，不是按人声权重抬高段落目标密度。
    if ((config.difficulty === 'expert' || config.difficulty === 'master') &&
        (strongBar || dominance >= VOCAL_CONFIG.barDominanceMin)) {
      keepCount = Math.min(config.maxPerBar, keepCount + 1);
    }
    // 吞音率只统计“进入小节预算竞争”的高分候选；超出 N 的高分候选属于正常取舍，
    // 单独记为 excess，避免低 NPM 档为凑 10% 指标而突破目标上限。
    const highUsable = usable.filter((candidate) => candidate.score >= 0.6).length;
    stat.highScoreCandidates = Math.min(highUsable, keepCount);
    stat.highScoreExcess = Math.max(0, highUsable - keepCount);
    barCaps[bar] = keepCount;
    barDensity[bar].retained = keepCount;
    // 加权区间调度：高分先占位，密集处只舍弃间隔不够的低分候选
    const scheduled = scheduleBarCandidates(usable, config.minGapMs, keepCount, strength, strongBar, { start, end });
    const kept = scheduled.kept;
    for (const item of scheduled.relocated) candidateTimeOverride.set(item.fromMs, item.toTime);
    stat.kept = kept.length;
    stat.scheduledKept = scheduled.kept.length;
    stat.scheduledDropped = scheduled.dropped.length;
    stat.scheduledDroppedLow = scheduled.droppedLow;
    stat.scheduledDroppedHigh = scheduled.droppedHigh;
    stat.scheduledGapDroppedLow = scheduled.gapDroppedLow;
    stat.scheduledGapDroppedHigh = scheduled.gapDroppedHigh;
    stat.scheduledBudgetDropped = scheduled.budgetDropped;
    stat.highScoreBudgetDropped = scheduled.highScoreBudgetDropped;
    stat.expectedKept = scheduled.expectedKept;
    stat.candidateInsufficientBars = scheduled.candidateInsufficient ? 1 : 0;
    barDensity[bar].avgScore = usable.length > 0 ? stat.scoreSum / usable.length : 0;
    for (const candidate of scheduled.dropped) droppedScoreHistogram[scoreBucket(candidate.score)]++;
    stat.highScoreKept = kept.filter((candidate) => candidate.score >= 0.6).length;
    stat.vocalCandidates = usable.filter((candidate) =>
      candidate.vocalScore >= VOCAL_CONFIG.vocalCandidateMin).length;
    stat.vocalKept = kept.filter((candidate) =>
      candidate.vocalScore >= VOCAL_CONFIG.vocalCandidateMin).length;
    stat.highVocalCandidates = usable.filter((candidate) =>
      candidate.vocalScore >= VOCAL_CONFIG.highVocalMin).length;
    stat.highVocalKept = kept.filter((candidate) =>
      candidate.vocalScore >= VOCAL_CONFIG.highVocalMin).length;
    // “被挤掉”只统计高 vocalScore 候选输给伴奏候选的情况；
    // 两个高人声候选竞争同一空位属于正常取舍，不算人声漏采。
    const minGapSec = config.minGapMs / 1000;
    stat.highVocalDropped = scheduled.dropped.filter((candidate) =>
      candidate.vocalScore >= VOCAL_CONFIG.highVocalMin &&
      kept.some((keptCandidate) => keptCandidate.vocalScore < VOCAL_CONFIG.highVocalMin &&
        Math.abs(keptCandidate.time - candidate.time) < minGapSec)).length;
    stat.highVocalGapDropped = scheduled.gapDropped.filter((candidate) =>
      candidate.vocalScore >= VOCAL_CONFIG.highVocalMin).length;
    stat.highVocalBudgetDropped = scheduled.dropped.filter((candidate) =>
      candidate.vocalScore >= VOCAL_CONFIG.highVocalMin && !scheduled.gapDropped.includes(candidate)).length;
    barDensity[bar].highScoreCandidates = stat.highScoreCandidates;
    barDensity[bar].highScoreKept = stat.highScoreKept;
    barDensity[bar].vocalDominance = dominance;
    barDensity[bar].vocalCandidates = stat.vocalCandidates;
    barDensity[bar].vocalKept = stat.vocalKept;
    stat.droppedByBudget = usable.length - kept.length;
    droppedByBar[bar] += stat.droppedByBudget;
    for (const candidate of kept) allowedOnsetTimes.add(Math.round(candidate.time * 1000));
    for (const item of scheduled.relocated) allowedOnsetTimes.add(item.fromMs);
  }

  const sections: SongSection[] = labeled.map((segment) => ({
    startTime: features[segment.startBar]?.start ?? segment.startBar * barLength,
    endTime: features[segment.endBar - 1]?.end ?? segment.endBar * barLength,
    label: segment.label,
    avgEnergy: segment.energy,
    avgDensity: segment.density,
    bars: segment.endBar - segment.startBar,
    startBar: segment.startBar,
    endBar: segment.endBar,
    avgFlux: segment.flux,
    lowHighRatio: segment.lowHigh,
    vocalDominance: mean(barVocalDominance.slice(segment.startBar, segment.endBar)),
  }));

  return {
    sections,
    barLabels: labels,
    barTargets: targets,
    barCaps,
    allowedOnsetTimes,
    candidateTimeOverride,
    droppedByBar,
    candidateStats,
    droppedScoreHistogram,
    globalEnergy: mean(features.map((f) => f.energy)),
    barStrength: strengths,
    barStrengthRaw: strengthRaw,
    barVocalDominance,
    barRanges,
    barDensity,
    strengthCorrectionEnabled: strengthCorrectionEnabled(),
    npmBarTargets: targets,
    npmTargetNotes: allocated.totalTarget,
  };
}

/** 四项密度校验：强开头、相邻渐变、强小节高分保留、基准区间系统性突破 */
function validateDensity(plan: SectionPlan): DensityValidation {
  const infos = plan.barDensity;
  const suggestions: string[] = [];
  const verseRange = infos.find((item) => item.label === 'verse')?.range
    ?? DENSITY_BASE_RANGES.verse;
  const intro = infos.filter((item) => item.label === 'intro' && item.bar < STRENGTH_CONFIG.introBoostBars);
  const introAvgStrength = mean(intro.map((item) => item.strength));
  const introAvgActual = mean(intro.map((item) => item.actual));
  const introTargetFloor = intro.length
    ? mean(intro.map((item) => item.npmTarget))
    : verseRange[0];
  const strongIntro = intro.length === 0
    || introAvgStrength <= STRENGTH_CONFIG.introBoostAvgStrength
    || introAvgActual >= introTargetFloor * 0.8 - 1e-9;
  if (!strongIntro) {
    suggestions.push(
      `强开头前 ${intro.length} 小节平均强度 ${introAvgStrength.toFixed(2)} ` +
      `但实际密度仅 ${introAvgActual.toFixed(1)}：调高 introBoostAvgStrength 或放宽 verse 下限`,
    );
  }

  let maxAdjacentDelta = 0;
  let maxActualDelta = 0;
  for (let i = 1; i < infos.length; i++) {
    maxAdjacentDelta = Math.max(maxAdjacentDelta, Math.abs(infos[i].target - infos[i - 1].target));
    maxActualDelta = Math.max(maxActualDelta, Math.abs(infos[i].actual - infos[i - 1].actual));
  }
  // NPM 模式下目标数来自总量分配，段落间允许更大跨度；实际密度受静音与候选影响只提示
  const adjacentDelta = plan.npmBarTargets.length > 0
    ? infos.every((info) => info.target >= 0 &&
      info.target <= 24 && info.target === info.npmTarget)
    : maxAdjacentDelta <= STRENGTH_CONFIG.maxAdjacentDelta;
  if (!adjacentDelta) {
    suggestions.push(`相邻小节目标密度差 ${maxAdjacentDelta} > 3：减小 DENSITY_SWING 或增大 smoothBars`);
  }
  if (maxActualDelta > STRENGTH_CONFIG.maxAdjacentDelta) {
    suggestions.push(
      `相邻小节实际密度差 ${maxActualDelta} > 3（多因静音首尾 / 候选不足）：` +
      '检查 isTimeAllowed 边界或补充候选，而非调大 swing',
    );
  }

  let highScoreCandidates = 0;
  let highScoreKept = 0;
  for (let i = 0; i < infos.length; i++) {
    if (infos[i].strength <= STRENGTH_CONFIG.strongThreshold) continue;
    highScoreCandidates += infos[i].highScoreCandidates;
    highScoreKept += infos[i].highScoreKept;
  }
  const strongBarHighScoreDropRate = highScoreCandidates > 0
    ? 1 - highScoreKept / highScoreCandidates
    : 0;
  const highScoreDrop = strongBarHighScoreDropRate <= 0.1 + 1e-9;
  if (!highScoreDrop) {
    suggestions.push(
      `强小节高分候选丢弃率 ${(strongBarHighScoreDropRate * 100).toFixed(1)}% > 10%：` +
      '提高 strongHighScoreKeepRate 或放宽 minGapMs / maxPerBar',
    );
  }

  const exceptions = new Set<BarDensityInfo['adjustment']>([
    'intro_boost', 'verse_upreach', 'chorus_dip',
  ]);
  let outOfBaselineBars = 0;
  for (const info of infos) {
    if (exceptions.has(info.adjustment)) continue;
    if (plan.npmBarTargets.length > 0) {
      // NPM 目标允许超出旧的段落 notes/bar 区间，但必须落在 [0,20] 且等于分配值
      if (info.target !== info.npmTarget || info.target > 20 || info.target < 0) outOfBaselineBars++;
    } else if (info.target < info.range[0] - 1e-9 || info.target > info.range[1] + 1e-9) {
      outOfBaselineBars++;
    }
  }
  const baselineRespect = outOfBaselineBars === 0;
  if (!baselineRespect) {
    suggestions.push(`${outOfBaselineBars} 个小节目标密度越出段落基准区间：检查 swing 与 clamp`);
  }
  return {
    strongIntro, adjacentDelta, highScoreDrop, baselineRespect,
    maxAdjacentDelta, strongBarHighScoreDropRate, outOfBaselineBars, suggestions,
  };
}

/** 生成后统计：静音区 note 数 + 每段实际 / 目标密度、Tap/Hold/Chord、丢弃候选 */
export function buildSectionStats(
  notes: readonly ChartNote[],
  plan: SectionPlan,
  silence: SilenceAnalysis,
): SectionStats {
  const silenceTimes: number[] = [];
  for (const note of notes) {
    if (isInSilenceRegion(note.time, silence)) silenceTimes.push(note.time);
    if (note.type === 'hold' && isInSilenceRegion(note.tailTime, silence)) silenceTimes.push(note.tailTime);
  }
  const uniqueTimes = [...new Set(silenceTimes.map((t) => Math.round(t * 1000)))].map((t) => t / 1000).sort((a, b) => a - b);

  // 逐小节回填：最终 note 数 + 生成端在约束阶段记录的降级 / 删除
  for (const info of plan.barDensity) {
    const range = plan.barRanges[info.bar];
    info.actual = range
      ? notes.filter((note) => note.time >= range.start && note.time < range.end).length
      : 0;
    const stat = plan.candidateStats[info.bar];
    info.downgraded = stat?.downgraded ?? 0;
    info.deleted = stat?.deleted ?? 0;
    info.strength = plan.barStrength[info.bar] ?? info.strength;
    info.strengthRaw = plan.barStrengthRaw[info.bar] ?? info.strengthRaw;
  }

  const densityValidation = validateDensity(plan);

  const breakdown: SectionBreakdown[] = plan.sections.map((section) => {
    const barStart = section.startBar;
    const barEnd = section.endBar;
    const members = notes.filter((note) => note.time >= section.startTime && note.time < section.endTime);
    const tap = members.filter((n) => n.type === 'tap').length;
    const hold = members.filter((n) => n.type === 'hold').length;
    const chord = members.filter((n) => n.type === 'chord').length;
    const sectionDensity = plan.barDensity.slice(barStart, barEnd);
    const targetDensity = sectionDensity.length
      ? mean(sectionDensity.map((item) => item.target))
      : mean(plan.barTargets.slice(barStart, barEnd));
    const actualDensity = members.length / Math.max(1, section.bars);
    const droppedCandidates = plan.droppedByBar.slice(barStart, barEnd).reduce((a, b) => a + b, 0);
    const stats = plan.candidateStats.slice(barStart, barEnd);
    const candidates = stats.reduce((sum, item) => sum + item.candidates, 0);
    const kept = stats.reduce((sum, item) => sum + item.kept, 0);
    const downgraded = stats.reduce((sum, item) => sum + item.downgraded, 0);
    const deleted = stats.reduce((sum, item) => sum + item.deleted, 0);
    const highScoreCandidates = stats.reduce((sum, item) => sum + item.highScoreCandidates, 0);
    const highScoreKept = stats.reduce((sum, item) => sum + item.highScoreKept, 0);
    const vocalCandidates = stats.reduce((sum, item) => sum + item.vocalCandidates, 0);
    const vocalKept = stats.reduce((sum, item) => sum + item.vocalKept, 0);
    const highVocalCandidates = stats.reduce((sum, item) => sum + item.highVocalCandidates, 0);
    const highVocalKept = stats.reduce((sum, item) => sum + item.highVocalKept, 0);
    const highVocalDropped = stats.reduce((sum, item) => sum + item.highVocalDropped, 0);
    const vocalBackfilled = stats.reduce((sum, item) => sum + item.vocalBackfilled, 0);
    const usableCount = stats.reduce((sum, item) => sum + item.candidates - item.droppedBySilence, 0);
    const scoreSum = stats.reduce((sum, item) => sum + item.scoreSum, 0);
    const strongBars = plan.barStrength.slice(barStart, barEnd)
      .filter((value) => value > STRENGTH_CONFIG.strongThreshold).length;
    const isStrongSection = section.label === 'chorus' || section.label === 'build' || strongBars > 0;
    const total = Math.max(1, members.length);
    return {
      label: section.label,
      bars: section.bars,
      targetDensity,
      actualDensity,
      tap,
      hold,
      chord,
      tapRatio: tap / total,
      holdRatio: hold / total,
      chordRatio: chord / total,
      candidates,
      kept,
      downgraded,
      deleted,
      droppedCandidates,
      highScoreDropRate: highScoreCandidates > 0
        ? clamp(1 - highScoreKept / highScoreCandidates, 0, 1) : 0,
      highScoreExcess: stats.reduce((sum, item) => sum + item.highScoreExcess, 0),
      avgCandidateScore: usableCount > 0 ? scoreSum / usableCount : 0,
      candidateInsufficientBars: stats.reduce((sum, item) => sum + item.candidateInsufficientBars, 0),
      expectedCandidates: stats.reduce((sum, item) => sum + item.expectedCandidates, 0),
      lowConfidenceKept: stats.reduce((sum, item) => sum + item.expectedKept, 0),
      vocalDominance: section.vocalDominance ?? 0,
      vocalCandidates,
      vocalKept,
      vocalRatio: usableCount > 0 ? vocalCandidates / usableCount : 0,
      highVocalCandidates,
      highVocalKept,
      highVocalDropped,
      highVocalDropRate: highVocalCandidates > 0 ? highVocalDropped / highVocalCandidates : 0,
      highVocalGapDropped: stats.reduce((sum, item) => sum + item.highVocalGapDropped, 0),
      highVocalBudgetDropped: stats.reduce((sum, item) => sum + item.highVocalBudgetDropped, 0),
      vocalBackfilled,
      scheduledKept: stats.reduce((sum, item) => sum + item.scheduledKept, 0),
      scheduledDropped: stats.reduce((sum, item) => sum + item.scheduledDropped, 0),
      scheduledDroppedLow: stats.reduce((sum, item) => sum + item.scheduledDroppedLow, 0),
      scheduledDroppedHigh: stats.reduce((sum, item) => sum + item.scheduledDroppedHigh, 0),
      scheduledGapDroppedLow: stats.reduce((sum, item) => sum + item.scheduledGapDroppedLow, 0),
      scheduledGapDroppedHigh: stats.reduce((sum, item) => sum + item.scheduledGapDroppedHigh, 0),
      scheduledBudgetDropped: stats.reduce((sum, item) => sum + item.scheduledBudgetDropped, 0),
      finalNotes: members.length,
      deviation: targetDensity > 0 ? Math.abs(actualDensity - targetDensity) / targetDensity : 0,
      targetNotes: plan.npmBarTargets.slice(barStart, barEnd).reduce((sum, value) => sum + value, 0),
      actualNotes: members.length,
      targetNpm: plan.npmBarTargets.slice(barStart, barEnd).reduce((sum, value) => sum + value, 0) * 60 /
        Math.max(0.1, section.endTime - section.startTime),
      actualNpm: members.length * 60 / Math.max(0.1, section.endTime - section.startTime),
    };
  });

  const warnings: string[] = [];
  for (const item of breakdown) {
    if (item.deviation > 0.3) {
      warnings.push(
        `[GlassRhythm][段落校验] ${item.label} 实际密度 ${item.actualDensity.toFixed(1)} ` +
        `偏离目标 ${item.targetDensity.toFixed(1)} 超过 30%；建议检查候选数是否不足或调高 maxPerBar`,
      );
    }
    const strongSection = item.label === 'chorus' || item.label === 'build' || isStrongByBars(item.label);
    if (strongSection && item.highScoreDropRate > 0.1 + 1e-9) {
      warnings.push(
        `[GlassRhythm][段落校验] ${item.label} 高分候选丢弃率 ` +
        `${(item.highScoreDropRate * 100).toFixed(1)}% > 10%；建议放宽指法上限或降低 minGapMs`,
      );
    }
    if (item.candidateInsufficientBars > 0) {
      warnings.push(
        `[GlassRhythm][段落校验] ${item.label} 有 ${item.candidateInsufficientBars} 小节候选不足；` +
        `建议放宽 onset 阈值或增加强拍预期位置补点`,
      );
    }
    if (item.vocalDominance >= VOCAL_CONFIG.barDominanceMin && item.highVocalDropRate > 0.1 + 1e-9) {
      warnings.push(
        `[GlassRhythm][人声] ${item.label} 人声主导度 ${item.vocalDominance.toFixed(2)}，` +
        `高 vocalScore 候选丢弃率 ${(item.highVocalDropRate * 100).toFixed(1)}% > 10%；` +
        `建议提高人声权重或降低指法降级强度`,
      );
    }
  }
  function isStrongByBars(label: DetailedSectionLabel): boolean {
    const index = breakdown.findIndex((item) => item.label === label);
    if (index < 0) return false;
    const section = plan.sections[index];
    return plan.barStrength.slice(section.startBar, section.endBar)
      .some((value) => value > STRENGTH_CONFIG.strongThreshold);
  }
  const byLabel = (label: DetailedSectionLabel): SectionBreakdown | undefined =>
    breakdown.find((item) => item.label === label);
  const verse = byLabel('verse');
  const chorus = byLabel('chorus');
  const bridge = byLabel('bridge');
  if (verse && chorus && chorus.actualDensity <= verse.actualDensity) {
    warnings.push(
      '[GlassRhythm][段落校验] chorus 密度未高于 verse；建议调高 chorus 密度区间或增加副歌候选',
    );
  }
  if (verse && bridge && verse.actualDensity <= bridge.actualDensity) {
    warnings.push(
      '[GlassRhythm][段落校验] verse 密度未高于 bridge；建议下调 bridge 密度区间或增加留空',
    );
  }
  if (bridge && chorus && bridge.holdRatio <= chorus.holdRatio) {
    warnings.push(
      '[GlassRhythm][段落校验] bridge 的 Hold 比例未高于 chorus；建议提高 bridge holdRatio 或降低 chorus Hold 配额',
    );
  }
  // 跨段 Hold：head / tail 分属两个段落（时长 <= 1 小节允许）由生成端自行收口，这里只告警
  const sectionOf = (time: number): SongSection | undefined =>
    plan.sections.find((section) => time >= section.startTime && time < section.endTime);
  let crossSectionHolds = 0;
  for (const note of notes) {
    if (note.type !== 'hold') continue;
    const head = sectionOf(note.headTime);
    const tail = sectionOf(note.tailTime - 1e-6);
    if (head && tail && head !== tail) crossSectionHolds++;
  }
  if (crossSectionHolds > 0) {
    warnings.push(
      `[GlassRhythm][段落校验] 存在 ${crossSectionHolds} 条跨段 Hold；建议缩短尾部到段落边界内`,
    );
  }
  const scheduling = {
    candidates: plan.candidateStats.reduce((sum, item) => sum + item.candidates, 0),
    kept: plan.candidateStats.reduce((sum, item) => sum + item.scheduledKept, 0),
    dropped: plan.candidateStats.reduce((sum, item) => sum + item.scheduledDropped, 0),
    droppedLow: plan.candidateStats.reduce((sum, item) => sum + item.scheduledDroppedLow, 0),
    droppedHigh: plan.candidateStats.reduce((sum, item) => sum + item.scheduledDroppedHigh, 0),
    gapDroppedLow: plan.candidateStats.reduce((sum, item) => sum + item.scheduledGapDroppedLow, 0),
    gapDroppedHigh: plan.candidateStats.reduce((sum, item) => sum + item.scheduledGapDroppedHigh, 0),
    budgetDropped: plan.candidateStats.reduce((sum, item) => sum + item.scheduledBudgetDropped, 0),
    histogram: [...plan.droppedScoreHistogram],
  };
  for (const suggestion of densityValidation.suggestions) {
    warnings.push(`[GlassRhythm][密度校验] ${suggestion}`);
  }
  const stats: SectionStats = {
    sections: plan.sections,
    breakdown,
    silence,
    notesInSilence: uniqueTimes.length,
    silenceTimes: uniqueTimes,
    warnings,
    scheduling,
    barDensity: plan.barDensity.map((item) => ({ ...item, range: [...item.range] as [number, number] })),
    strengthCorrectionEnabled: plan.strengthCorrectionEnabled,
    densityValidation,
  };
  console.log(formatStrengthCurves(stats));
  return stats;
}

/**
 * 生成后 NPM 统计：全曲目标/实际、各段 NPM、高分候选丢弃率与未达标原因。
 * 不改判定或生成逻辑，只把结果整理成可输出/可探针读取的结构。
 */
export function computeNpmStats(
  notes: readonly ChartNote[],
  plan: SectionPlan,
  config: ChartConfig,
  durationSec: number,
  input: {
    dropped: number;
    downgraded: number;
    candidates: number;
    maxFingers: number;
    log: readonly string[];
  },
): NpmStats {
  const preset = NPM_CONFIG[config.difficulty] ?? NPM_CONFIG.normal;
  const duration = Math.max(0.1, durationSec);
  const targetNotes = Math.max(1, Math.round(preset.targetNpm * duration / 60));
  const totalNotes = notes.length;
  const actualNpm = totalNotes * 60 / duration;
  const barActual = plan.barRanges.map((range) =>
    notes.filter((note) => note.time >= range.start && note.time < range.end).length,
  );
  const sectionStats = plan.sections.map((section) => {
    const index = plan.sections.indexOf(section);
    const detail = plan.barDensity.slice(section.startBar, section.endBar);
    const targetCount = detail.reduce((sum, item) => sum + item.npmTarget, 0);
    const sec = Math.max(0.1, section.endTime - section.startTime);
    const stats = plan.candidateStats.slice(section.startBar, section.endBar);
    const usableCount = stats.reduce((sum, item) => sum + item.candidates - item.droppedBySilence, 0);
    const scoreSum = stats.reduce((sum, item) => sum + item.scoreSum, 0);
    const vocalCandidates = stats.reduce((sum, item) => sum + item.vocalCandidates, 0);
    const highVocalCandidates = stats.reduce((sum, item) => sum + item.highVocalCandidates, 0);
    const highVocalDropped = stats.reduce((sum, item) => sum + item.highVocalDropped, 0);
    return {
      label: section.label,
      vocalDominance: section.vocalDominance ?? 0,
      vocalRatio: usableCount > 0 ? vocalCandidates / usableCount : 0,
      highVocalDropRate: highVocalCandidates > 0 ? highVocalDropped / highVocalCandidates : 0,
      bars: section.bars,
      targetNotes: targetCount,
      actualNotes: detail.reduce((sum, item) => sum + item.actual, 0),
      targetNpm: targetCount * 60 / sec,
      actualNpm: detail.reduce((sum, item) => sum + item.actual, 0) * 60 / sec,
      avgCandidateScore: usableCount > 0 ? scoreSum / usableCount : 0,
      candidateInsufficientBars: stats.reduce((sum, item) => sum + item.candidateInsufficientBars, 0),
      index,
    };
  });
  // 高 NPM 段落：chorus / build / 强度>0.7 的小节，按置信度保留的丢弃率需 ≤10%
  const highBarIndexes = new Set<number>();
  for (const section of plan.sections) {
    if (section.label === 'chorus' || section.label === 'build') {
      for (let bar = section.startBar; bar < section.endBar; bar++) highBarIndexes.add(bar);
    }
  }
  for (let bar = 0; bar < plan.barDensity.length; bar++) {
    if (plan.barStrength[bar] > STRENGTH_CONFIG.strongThreshold) highBarIndexes.add(bar);
  }
  let highCandidates = 0;
  let highKept = 0;
  for (const bar of highBarIndexes) {
    highCandidates += plan.barDensity[bar]?.highScoreCandidates ?? 0;
    highKept += plan.barDensity[bar]?.highScoreKept ?? 0;
  }
  const highScoreDropRate = highCandidates > 0 ? clamp(1 - highKept / highCandidates, 0, 1) : 0;
  const reasons: string[] = [];
  const fingerLabel = config.fingerDifficulty === 'two' ? '双指'
    : config.fingerDifficulty === 'standard' ? '标准指' : '多指';
  const shortfall = actualNpm < preset.minNpm - 1e-6;
  const candidateInsufficientBars = plan.candidateStats.reduce(
    (sum, item) => sum + item.candidateInsufficientBars, 0,
  );
  if (shortfall) {
    if (input.candidates < targetNotes || candidateInsufficientBars > 0) {
      reasons.push(`候选不足（${input.candidates}/${targetNotes}，${candidateInsufficientBars} 小节）`);
    }
    const gapDropped = plan.candidateStats.reduce(
      (sum, item) => sum + item.scheduledGapDroppedLow + item.scheduledGapDroppedHigh, 0,
    );
    if (gapDropped > 0) reasons.push(`最小间隔 ${config.minGapMs}ms（冲突舍弃 ${gapDropped}）`);
    if (input.maxFingers <= 2 || input.log.some((line) => /finger|gate/.test(line))) {
      reasons.push(`指法上限（最多 ${input.maxFingers} 指）`);
    }
    const budgetDropped = plan.candidateStats.reduce((sum, item) => sum + item.scheduledBudgetDropped, 0);
    if (reasons.length === 0 && budgetDropped > 0) reasons.push(`预算舍弃 ${budgetDropped} 个候选`);
    if (reasons.length === 0) reasons.push(`降级 ${input.downgraded} / 删除 ${input.dropped}`);
  }
  if (actualNpm > preset.maxNpm + 1e-6) {
    reasons.push(`实际高于目标上限 ${preset.maxNpm} NPM`);
  }
  const inRange = actualNpm >= preset.minNpm - 1e-6 && actualNpm <= preset.maxNpm + 1e-6;
  const warnings: string[] = [];
  if (!inRange && shortfall) {
    warnings.push(
      `[GlassRhythm][NPM] ${fingerLabel} + ${preset.label} 目标 ${preset.targetNpm} NPM 不可达，` +
      `实际 ${actualNpm.toFixed(0)}：${reasons.join('、')}`,
    );
    if (candidateInsufficientBars > 0) {
      warnings.push(
        `[GlassRhythm][NPM] 候选不足 ${candidateInsufficientBars} 小节：建议放宽 onset 阈值（` +
        `peakPickDelta / bandPeakDelta / minConfidence）或增加强拍预期位置补点，而不是静默降低物量`,
      );
    }
  } else if (!inRange) {
    warnings.push(
      `[GlassRhythm][NPM] ${preset.label} 实际 ${actualNpm.toFixed(0)} NPM 超出上限 ` +
      `${preset.maxNpm}：${reasons.join('、')}`,
    );
  }
  if (highScoreDropRate > 0.1 + 1e-9) {
    warnings.push(
      `[GlassRhythm][NPM] 高 NPM 段落高分候选丢弃率 ${(highScoreDropRate * 100).toFixed(1)}% > 10%`,
    );
  }
  for (const item of sectionStats) {
    if ((item.vocalDominance ?? 0) >= VOCAL_CONFIG.barDominanceMin &&
        (item.highVocalDropRate ?? 0) > 0.1 + 1e-9) {
      warnings.push(
        `[GlassRhythm][NPM] ${item.label} 人声主导段高 vocalScore 丢弃率 ` +
        `${((item.highVocalDropRate ?? 0) * 100).toFixed(1)}% > 10%`,
      );
    }
  }
  return {
    difficulty: config.difficulty,
    targetNpm: preset.targetNpm,
    minNpm: preset.minNpm,
    maxNpm: preset.maxNpm,
    durationSec: duration,
    targetNotes,
    totalNotes,
    actualNpm,
    minGapMs: config.minGapMs,
    barTargets: [...plan.npmBarTargets],
    barActual,
    barLabels: [...plan.barLabels],
    sections: sectionStats.map(({ index: _index, ...item }) => item),
    candidateInsufficientBars,
    candidateAvgScoreBySection: sectionStats.map((item) => ({
      label: item.label, avgScore: item.avgCandidateScore,
    })),
    highScoreDropRate,
    downgraded: input.downgraded,
    deleted: input.dropped,
    inRange,
    reasons,
    warnings,
  };
}

export function formatNpmStats(npm: NpmStats): string {
  const parts = npm.sections.map((item) =>
    `${item.label}:${item.actualNpm.toFixed(0)}NPM(${item.actualNotes}/${item.targetNotes})` +
    ` score=${item.avgCandidateScore.toFixed(3)}` +
    ` vocalDom=${(item.vocalDominance ?? 0).toFixed(2)}` +
    ` vocalRatio=${((item.vocalRatio ?? 0) * 100).toFixed(0)}%` +
    ` hiVocalDrop=${((item.highVocalDropRate ?? 0) * 100).toFixed(1)}%` +
    (item.candidateInsufficientBars > 0 ? ` 候选不足=${item.candidateInsufficientBars}` : ''),
  );
  const head =
    `[NPM] ${npm.difficulty} 目标=${npm.targetNpm}(${npm.minNpm}~${npm.maxNpm}) ` +
    `实际=${npm.actualNpm.toFixed(1)} 总数=${npm.totalNotes}/${npm.targetNotes} ` +
    `minGap=${npm.minGapMs}ms 高分丢弃=${(npm.highScoreDropRate * 100).toFixed(1)}% ` +
    `降级=${npm.downgraded} 删除=${npm.deleted} ${npm.inRange ? '区间OK' : '未达标'}`;
  const lines = [head, `  [NPM][段落] ${parts.join(' | ')}`];
  if (!npm.inRange) lines.push(`  [NPM][原因] ${npm.reasons.join('、')}`);
  if (npmDebugEnabled()) {
    lines.push('  [NPM][逐小节] bar label target actual');
    npm.barTargets.forEach((target, bar) => {
      const label = npm.barLabels[bar] ?? '';
      lines.push(`    ${String(bar).padStart(2)} ${label.padEnd(6)} target=${target} actual=${npm.barActual[bar] ?? 0}`);
    });
  }
  return lines.join('\n');
}

export function formatSectionStats(stats: SectionStats): string {
  const parts = stats.breakdown.map((item) =>
    `${item.label}:${item.bars}bar target=${item.targetDensity.toFixed(1)} ` +
    `actual=${item.actualDensity.toFixed(1)} tap=${item.tap} hold=${item.hold} ` +
    `chord=${item.chord} cand=${item.candidates} kept=${item.kept} ` +
    `sched=${item.scheduledKept}/${item.scheduledDropped} ` +
    `(low=${item.scheduledDroppedLow} high=${item.scheduledDroppedHigh}) ` +
    `down=${item.downgraded} del=${item.deleted} final=${item.finalNotes} ` +
    `hiDrop=${(item.highScoreDropRate * 100).toFixed(1)}% ` +
    `hiExcess=${item.highScoreExcess} avgScore=${item.avgCandidateScore.toFixed(3)} ` +
    `insufficient=${item.candidateInsufficientBars} ` +
    `expected=${item.expectedCandidates}/${item.lowConfidenceKept} ` +
    `vocalDom=${item.vocalDominance.toFixed(2)} ` +
    `vocal=${item.vocalCandidates}/${item.vocalKept} ` +
    `hiVocalDrop=${(item.highVocalDropRate * 100).toFixed(1)}% ` +
    `backfill=${item.vocalBackfilled} ` +
    `dev=${(item.deviation * 100).toFixed(0)}%`,
  );
  return (
    `[GlassRhythm][section] 静音区 ${stats.silence.regions.length} · ` +
    `静音内 note=${stats.notesInSilence} · ${parts.join(' | ')}`
  );
}

/** 控制台可视化：强度曲线 + 目标密度曲线 + 实际密度曲线（每字符一小节） */
export function formatStrengthCurves(stats: SectionStats): string {
  const bars = stats.barDensity;
  if (!bars.length) return '[DENSITY] 无小节数据';
  const glyphs = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
  const levelOf = (value: number, max: number): string =>
    glyphs[clamp(Math.round((value / Math.max(1e-6, max)) * 7), 0, 7)];
  const maxDensity = Math.max(12, ...bars.map((item) => Math.max(item.target, item.actual)));
  const header =
    `[DENSITY] 强度修正=${stats.strengthCorrectionEnabled ? '开' : '关'} ` +
    `强开头=${stats.densityValidation.strongIntro ? 'OK' : 'FAIL'} ` +
    `相邻≤3=${stats.densityValidation.adjacentDelta ? 'OK' : 'FAIL'} ` +
    `强小节高分丢弃=${(stats.densityValidation.strongBarHighScoreDropRate * 100).toFixed(1)}% ` +
    `基准越界=${stats.densityValidation.outOfBaselineBars}`;
  const curves = [
    `[DENSITY] strength ${bars.map((item) => levelOf(item.strength, 1)).join('')}`,
    `[DENSITY] target   ${bars.map((item) => levelOf(item.target, maxDensity)).join('')}`,
    `[DENSITY] actual   ${bars.map((item) => levelOf(item.actual, maxDensity)).join('')}`,
  ];
  const rows = bars.map((item) =>
    `  bar${String(item.bar).padStart(2)} ${item.label.padEnd(6)} ` +
    `s=${item.strength.toFixed(2)} [${item.range[0]},${item.range[1]}] ` +
    `base=${item.baseTarget} target=${item.target} actual=${item.actual} ` +
    `keep=${item.retained} down=${item.downgraded} del=${item.deleted} ${item.adjustment}`,
  );
  return [header, ...curves, ...rows].join('\n');
}
