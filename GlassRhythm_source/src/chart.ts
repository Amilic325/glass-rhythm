/**
 * 谱面生成：基础 Tap → 特征提取 → Hold/Chord 规则升级 → 硬性约束过滤 → 自检统计。
 *
 * 设计原则：先有科学可解释的候选依据（强拍 / 能量 / 低频占比 / 持续度 / 段落高潮），
 * 再按优先级升级；所有比例、间隔、轨道组合都是可配置参数，最后统一过滤违规 note。
 * 固定 seed 保证同一音频始终得到同一张谱面。
 */
import { Rng, CHART_SEED, clamp } from './random';
import { JUDGE_PRESETS, validateJudgeWindows } from './judgeWindows';
import { LANE_COUNT, laneRange, normalizeLaneCount, type LaneCount } from './lanes';
import {
  SECTION_CONFIG,
  analyzeSilence,
  buildSectionPlan,
  buildSectionStats,
  computeNpmStats,
  formatNpmStats,
  formatSectionStats,
  isTimeAllowed,
  maxDurationBeforeSilence,
  VOCAL_CONFIG,
  type SectionPlan,
} from './sections';
import {
  DIFFICULTY_CONFIG,
  MASTER_RULES,
  NPM_CONFIG,
  capFingerDifficulty,
  formatDifficultyStats,
  normalizeDifficulty,
} from './difficulty';
import {
  analyzeFingering,
  applyFingerFilter,
  buildFingerTimeline,
  createsFingerConflict,
  enforceFingerGate,
  EXPERT_FINGER_WHITELIST,
  FINGER_PRESETS,
  FINGER_WHITELIST,
  getFingerPreset,
  holdFingerEnd,
  isAllowedShape,
  normalizeFingerDifficulty,
  requiredFingers,
  scanFingerConflicts,
  setHoldTailPaddingMs,
  whitelistForLaneCount,
  type FingerConfig,
} from './fingering';
import type {
  AnalysisData,
  ChartConfig,
  ChartNote,
  ChartResult,
  ChartStats,
  ChordNote,
  DetailedSectionLabel,
  Difficulty,
  ExpertStats,
  GenerateOptions,
  HoldIntegrity,
  HoldNote,
  Lane,
  MasterStats,
  Onset,
  OnsetCandidate,
  SilenceAnalysis,
  TapNote,
} from './types';

/** 6 轨低饱和玻璃色：青 / 粉 / 青柠 / 琥珀 / 紫罗兰 / 冰蓝；4 轨取前 4 色 */
export const LANE_COLORS = [
  '#8ad8e8', '#f0a9c8', '#c2e6a2', '#f3cf92', '#c3b8ec', '#9fd6d0',
] as const;

/** Master 多指硬性要求下允许的最大同时手数（五键 Chord；六键只封顶不主动生成）。 */
const MAX_MASTER_FINGERS = 5;

/** 从配置读取当前轨道数，禁止在生成逻辑里写死 4 / 6 */
function laneCountOf(config: ChartConfig): LaneCount {
  return normalizeLaneCount(config.laneCount);
}

/**
 * 创建 note 时统一补齐判定状态字段，保证每个 note 一开始就是 pending。
 * generating 阶段最后会用 type+time+lane 重写 id，保证固定 seed 可复现。
 */
export function makeNote(note: Omit<TapNote, 'id' | 'judged' | 'result' | 'status'>): TapNote;
export function makeNote(note: Omit<HoldNote, 'id' | 'judged' | 'result' | 'status'>): HoldNote;
export function makeNote(note: Omit<ChordNote, 'id' | 'judged' | 'result' | 'status'>): ChordNote;
export function makeNote(note: Record<string, unknown>): ChartNote {
  return {
    id: '',
    judged: false,
    result: null,
    status: 'pending',
    ...note,
  } as ChartNote;
}

/**
 * Hold 原子完整性校验。要求每个 hold 同时具备 headTime / duration / tailTime，
 * 且 duration > 0、tailTime > headTime；独立的“尾巴 note”在本实现中永不存在。
 */
export function validateHoldIntegrity(notes: readonly ChartNote[]): HoldIntegrity {
  const seen = new Set<string>();
  const badIds: string[] = [];
  let nullHeadTime = 0;
  let invalidDuration = 0;
  let tailBeforeHead = 0;
  let orphanTail = 0;
  let duplicateIds = 0;

  for (const note of notes) {
    if (seen.has(note.id)) duplicateIds++;
    else seen.add(note.id);

    if (note.type !== 'hold') {
      // 非 Hold 上挂 tailTime 属于“无头有尾”的残留数据
      if ('tailTime' in note && note.tailTime != null) orphanTail++;
      continue;
    }

    let bad = false;
    if (!Number.isFinite(note.headTime) || note.headTime < 0) {
      nullHeadTime++;
      bad = true;
    }
    if (!Number.isFinite(note.duration) || note.duration <= 0) {
      invalidDuration++;
      bad = true;
    }
    if (!Number.isFinite(note.tailTime) || note.tailTime <= note.headTime) {
      tailBeforeHead++;
      bad = true;
    }
    if (bad) badIds.push(note.id || `hold@${note.time.toFixed(3)}`);
  }

  return { nullHeadTime, invalidDuration, tailBeforeHead, orphanTail, duplicateIds, badIds };
}

/**
 * 难度预设从 difficulty.ts 的配置表派生，避免参数散落。
 * 所有字段仍可在 options.config 中逐项覆盖；seed 在 resolveChartConfig 里补。
 */
function presetToConfig(difficulty: Difficulty): Omit<ChartConfig, 'seed'> {
  const p = DIFFICULTY_CONFIG[difficulty].chart;
  return {
    difficulty,
    laneCount: LANE_COUNT,
    minGapMs: p.minGapMs,
    maxPerBar: p.maxPerBar,
    holdMinDuration: p.holdMinDuration,
    holdMaxDuration: p.holdMaxDuration,
    holdGridDivisions: difficulty === 'easy' ? 4 : 8,
    holdRatioMin: p.holdRatioMin,
    holdRatioMax: p.holdRatioMax,
    holdSegmentBars: p.holdSegmentBars,
    holdCooldownBars: p.holdCooldownBars,
    holdPerSegmentMax: p.holdPerSegmentMax,
    holdScoreMin: p.holdScoreMin,
    chordScoreMin: p.chordScoreMin,
    chordRatioMin: p.chordRatioMin,
    chordRatioMax: p.chordRatioMax,
    chordPerBarMax: p.chordPerBarMax ?? 1,
    chordWindowBars: p.chordWindowBars,
    chordPerWindowMax: p.chordPerWindowMax,
    chordSizes: p.chordSizes,
    quadClimaxOnly: p.quadClimaxOnly,
    chordCooldownMs: difficulty === 'easy' ? 250 : difficulty === 'normal' ? 220
      : difficulty === 'expert' || difficulty === 'master' ? 120 : 200,
    holdGuardMs: difficulty === 'easy' ? 120
      : difficulty === 'hard' || difficulty === 'expert' || difficulty === 'master' ? 60 : 100,
    downbeatThreshold: p.downbeatThreshold,
    onbeatThreshold: p.onbeatThreshold,
    offbeatThreshold: p.offbeatThreshold,
    fingerDifficulty: p.fingerDifficulty,
    handShapeConstraint: true,
    densityEnvelope: p.densityEnvelope,
    twoBarGapSlots: p.twoBarGapSlots,
    allowCrossShape: p.allowCrossShape,
    crossShapeSections: ['build', 'drop'],
    crossShapeWindowBars: p.crossShapeWindowBars,
    crossShapePerWindowMax: p.crossShapePerWindowMax,
    quadChordMax: p.quadChordMax,
    quadChordRatioMax: p.quadChordRatioMax,
    silenceEnergyRatio: SECTION_CONFIG.silenceEnergyRatio,
    silenceMinMs: SECTION_CONFIG.silenceMinMs,
    fadeConfirmMs: SECTION_CONFIG.fadeConfirmMs,
    silenceAfterMs: SECTION_CONFIG.silenceAfterMs,
    silenceBeforeMs: SECTION_CONFIG.silenceBeforeMs,
    sectionWindowBars: SECTION_CONFIG.sectionWindowBars,
    sectionMinBars: SECTION_CONFIG.sectionMinBars,
    sectionMaxBars: SECTION_CONFIG.sectionMaxBars,
    sectionEnvelope: true,
  };
}

export const DIFFICULTY_PRESETS: Record<Difficulty, Omit<ChartConfig, 'seed'>> = {
  easy: presetToConfig('easy'),
  normal: presetToConfig('normal'),
  hard: presetToConfig('hard'),
  expert: presetToConfig('expert'),
  master: presetToConfig('master'),
};

interface BuildContext {
  data: AnalysisData;
  bpm: number;
  phase: number;
  grid: number;
  period: number;
  onsets: Onset[];
  hasOnsets: boolean;
  rng: Rng;
  config: ChartConfig;
  thresholdScale: number;
  /** 四档共享的段落能量包络（从同一份 RMS 派生） */
  barEnergy: Map<number, number>;
  globalEnergy: number;
  /** Expert 每两小节预留的半拍空位（slot 编号，基于 period/2 网格） */
  reservedGapSlots: Set<number>;
  /** 静音 / 淡入 / 首尾空白检测 */
  silence: SilenceAnalysis;
  /** 段落切分与每小节目标密度 */
  sectionPlan: SectionPlan;
  /** 全曲目标总 note 数 = NPM × 时长（分钟） */
  npmTargetNotes: number;
  /** 生成日志（丢弃 / 降级原因） */
  log: string[];
}

interface NoteFeature {
  bar: number;
  beatInBar: number;
  strongBeat: boolean;
  phraseEnd: boolean;
  onset: number;
  energy: number;
  bass: number;
  flatness: number;
  stability: number;
  sustained: number;
  /** 相邻帧频谱（rms / 低频占比 / 平坦度）的持续相似度，越高越像长音 */
  spectralContinuity: number;
  /** 低频持续能量：既要有低频占比，也要在窗口内平稳 */
  bassSustain: number;
  climax: number;
  holdScore: number;
  chordScore: number;
}

type SectionLabel = 'verse' | 'build' | 'drop' | 'outro';

/** Expert 放宽白名单，其余档位沿用相邻 / 对称组合。 */
function whitelistFor(config: ChartConfig) {
  return whitelistForLaneCount(
    laneCountOf(config),
    config.difficulty === 'expert' || config.difficulty === 'master',
  );
}

/** 所有补点 / 升级路径共用的指法配置：与最终闸门使用同一上限与白名单。 */
function fingerConfigFromChart(config: ChartConfig): FingerConfig {
  const laneCount = laneCountOf(config);
  return {
    difficulty: config.fingerDifficulty,
    handShapeConstraint: config.handShapeConstraint,
    whitelist: whitelistFor(config),
    laneCount,
    maxConcurrent: getFingerPreset(config.fingerDifficulty, laneCount).maxConcurrent,
  };
}

/**
 * 把细分段落标签映射回 Expert 既有四类，用于跨手型 / 四押 / 统计兼容：
 * chorus 视为 drop，bridge/intro/gap 不开放跨手型。
 */
function sectionLabel(ctx: BuildContext, bar: number): SectionLabel {
  const label = ctx.sectionPlan?.barLabels?.[bar];
  if (label === 'build') return 'build';
  if (label === 'chorus') return 'drop';
  if (label === 'outro') return 'outro';
  if (label === 'intro' || label === 'gap') return 'outro';
  if (label === 'bridge') return 'verse';
  // 旧数据 / 未启用包络时回退到能量斜率，保持兼容
  const energy = ctx.barEnergy.get(bar) ?? ctx.globalEnergy;
  const prev = ctx.barEnergy.get(bar - 1) ?? energy;
  const next = ctx.barEnergy.get(bar + 1) ?? energy;
  const totalBars = Math.max(1, Math.ceil(ctx.data.duration / (ctx.period * 4)));
  const ratio = energy / Math.max(ctx.globalEnergy, 1e-4);
  // 细分 verse 仍按能量斜率拆出 legacy drop/build，兼容 Expert 既有统计与跨手型约束
  if (ratio >= 1.12) return 'drop';
  if (energy > prev * 1.06 || next > energy * 1.06) return 'build';
  if (bar >= Math.floor(totalBars * 0.66) && ratio < 0.92) return 'outro';
  return 'verse';
}

/** 每小节目标密度：优先使用段落包络，关闭时回退到难度上限。 */
function barCapFor(ctx: BuildContext, bar: number): number {
  const cap = ctx.config.maxPerBar;
  if (!ctx.config.sectionEnvelope) return cap;
  const target = ctx.sectionPlan?.barCaps?.[bar] ?? ctx.sectionPlan?.barTargets?.[bar];
  if (Number.isFinite(target)) return clamp(Math.round(target), 0, cap);
  return cap;
}

/** 段落风格偏置：bridge 明显偏 Hold，chorus 适度压低，intro/outro 低密度少 Hold。 */
function holdSectionBias(ctx: BuildContext, bar: number): number {
  if (!ctx.config.sectionEnvelope) return 0;
  const label = ctx.sectionPlan?.barLabels?.[bar];
  if (label === 'bridge') return 0.2;
  if (label === 'chorus') return -0.05;
  if (label === 'verse') return 0;
  if (label === 'intro' || label === 'outro' || label === 'gap') return -0.1;
  return 0;
}

/** 当前 note 时刻的候选频段信息；用于 verse 的“旋律在中间、节奏在两边” */
function bandAt(ctx: BuildContext, time: number): { low: number; mid: number; high: number } | undefined {
  const candidates = ctx.data.candidates;
  if (!candidates || candidates.length === 0) return undefined;
  let best: { low: number; mid: number; high: number } | undefined;
  let bestDelta = 0.08;
  for (const candidate of candidates) {
    const delta = Math.abs(candidate.time - time);
    if (delta < bestDelta) {
      bestDelta = delta;
      best = candidate.band;
    }
  }
  return best;
}

/**
 * 段落轨道偏好：chorus 对称手型 / verse 旋律跟随中轨、低频两侧 / bridge 外侧缓移。
 * 返回的是权重加成，不改变任何硬性约束。
 */
function sectionLaneBonus(ctx: BuildContext, time: number, lane: number): number {
  if (!ctx.config.sectionEnvelope) return 0;
  const bar = Math.floor((time - ctx.phase) / (ctx.period * 4));
  const label = ctx.sectionPlan?.barLabels?.[bar];
  const last = laneCountOf(ctx.config) - 1;
  if (label === 'chorus') {
    // 0-5 / 1-4 / 2-3 对称手型优先
    return Math.abs(lane - (last - lane)) <= 1 ? 1.6 : 1;
  }
  if (label === 'verse') {
    const band = bandAt(ctx, time);
    if (band && band.mid >= band.low && band.mid >= band.high) {
      const midLanes = laneCountOf(ctx.config) === 6 ? [2, 3] : [1, 2];
      return midLanes.includes(lane) ? 1.7 : 1;
    }
    return lane === 0 || lane === last ? 1.5 : 1;
  }
  if (label === 'bridge') return lane === 0 || lane === last || lane === 1 || lane === last - 1 ? 1.6 : 1;
  if (label === 'build') return 1 + 0.04 * lane;
  if (label === 'intro') return lane === 0 || lane === last ? 1.4 : 1;
  return 1;
}

/** Hold 不得跨段；尾部收在所在段落结束前（比 1 小节例外更严格，保证边界干净） */
function maxDurationBeforeSectionEnd(ctx: BuildContext, time: number): number {
  if (!ctx.config.sectionEnvelope) return Infinity;
  const section = ctx.sectionPlan?.sections?.find(
    (item) => time >= item.startTime - 1e-6 && time < item.endTime - 1e-6,
  );
  if (!section) return Infinity;
  // 留 5ms 边界余量，避免量化后的 tail 正好落在下一段起点
  return Math.max(0, section.endTime - time - 0.005);
}

/** 把约束日志中的降级 / 删除按时间回填到每小节分层保留统计 */
function backfillSectionRetention(ctx: BuildContext, log: readonly string[]): void {
  if (!ctx.config.sectionEnvelope || !ctx.sectionPlan?.candidateStats) return;
  const barLength = ctx.period * 4;
  for (const line of log) {
    const match = /(downgrade|drop)(?:Hold)?@(\d+\.\d+)/.exec(line);
    if (!match) continue;
    const bar = Math.floor((Number(match[2]) - ctx.phase) / barLength);
    const stat = ctx.sectionPlan.candidateStats[bar];
    if (!stat) continue;
    if (match[1] === 'downgrade') stat.downgraded++;
    else stat.deleted++;
  }
}

/** 每两小节固定预留一个半拍网格点，保证不出现连续满密度。 */
function buildReservedGapSlots(ctx: BuildContext): Set<number> {
  const reserved = new Set<number>();
  if (!ctx.config.densityEnvelope || ctx.config.twoBarGapSlots <= 0) return reserved;
  const slotsPerBar = 8;
  const pairSlots = slotsPerBar * 2;
  const slotCount = Math.floor((ctx.data.duration - 0.15 - ctx.phase) / ctx.grid);
  const totalPairs = Math.ceil(Math.max(0, slotCount + 1) / pairSlots);
  for (let pair = 0; pair < totalPairs; pair++) {
    const start = pair * pairSlots + 1; // 不预留小节第一拍
    const end = Math.min(pair * pairSlots + pairSlots - 1, slotCount);
    if (end < start) continue;
    let best = start;
    let bestEnergy = Infinity;
    for (let slot = start; slot <= end; slot++) {
      const bar = Math.floor(slot / slotsPerBar);
      const energy = ctx.barEnergy.get(bar) ?? ctx.globalEnergy;
      // 偏好反拍空位（slot 为奇数），再选能量较低的小节
      const score = energy + (slot % 2 === 0 ? 0.02 : 0);
      if (score < bestEnergy) {
        bestEnergy = score;
        best = slot;
      }
    }
    for (let i = 0; i < ctx.config.twoBarGapSlots && best + i <= end; i++) {
      reserved.add(best + i);
    }
  }
  return reserved;
}

function isCrossShape(lanes: readonly number[], laneCount: LaneCount = LANE_COUNT): boolean {
  const sorted = [...new Set(lanes)].sort((a, b) => a - b);
  if (sorted.length === 2) {
    const gap = sorted[1] - sorted[0];
    // 4 轨沿用 1-3 / 2-4；6 轨把跨度 ≥3 的对称组合视为跨手型
    return laneCount === 4 ? gap === 2 : gap >= 3;
  }
  return sorted.some((lane, i) => i > 0 && lane - sorted[i - 1] > 1);
}

export interface ChartValidation {
  holdOverlapConflicts: number;
  sameLaneChordConflicts: number;
  minGapViolations: number;
  chordWindowViolations: number;
  nullHeadTime: number;
  invalidDuration: number;
  tailBeforeHead: number;
  orphanTail: number;
  duplicateIds: number;
}

/** 难度预设 + 顶层旧字段 + config 逐项覆盖，得到最终可调参数 */
export function resolveChartConfig(options: GenerateOptions, period: number): ChartConfig {
  const difficulty = normalizeDifficulty(options.config?.difficulty ?? options.difficulty);
  const config: ChartConfig = { ...DIFFICULTY_PRESETS[difficulty], seed: options.seed ?? CHART_SEED };
  config.laneCount = normalizeLaneCount(
    options.config?.laneCount ?? options.laneCount ?? config.laneCount,
  );
  if (options.minGap != null) config.minGapMs = clamp(options.minGap * 1000, 80, 400);
  if (options.minGapMs != null) config.minGapMs = clamp(options.minGapMs, 80, 400);
  if (options.maxPerBar != null) config.maxPerBar = clamp(Math.round(options.maxPerBar), 4, 20);
  Object.assign(config, options.config ?? {});
  config.difficulty = difficulty;
  config.seed = options.seed ?? config.seed ?? CHART_SEED;
  // 目标下限不能超过上限；用户把 holdRatioMax 设为 0 时应能彻底关闭 Hold
  config.holdRatioMax = clamp(config.holdRatioMax, 0, 1);
  config.holdRatioMin = clamp(Math.min(config.holdRatioMin, config.holdRatioMax), 0, 1);
  config.chordRatioMax = clamp(config.chordRatioMax, 0, 1);
  config.chordRatioMin = clamp(Math.min(config.chordRatioMin, config.chordRatioMax), 0, 1);
  config.chordWindowBars = clamp(Math.round(config.chordWindowBars), 1, 16);
  config.chordPerWindowMax = clamp(Math.round(config.chordPerWindowMax), 1, 8);
  config.chordSizes = Array.from(new Set(config.chordSizes))
    .filter((size) => Number.isFinite(size) && size >= 2 && size <= laneCountOf(config))
    .sort((a, b) => a - b);
  if (config.chordSizes.length === 0) config.chordSizes = [2];
  config.holdSegmentBars = clamp(Math.round(config.holdSegmentBars), 1, 16);
  config.holdCooldownBars = clamp(Math.round(config.holdCooldownBars), 0, 16);
  config.holdPerSegmentMax = clamp(Math.round(config.holdPerSegmentMax), 1, 12);
  config.fingerDifficulty = capFingerDifficulty(
    normalizeFingerDifficulty(config.fingerDifficulty),
    difficulty,
  );
  config.handShapeConstraint = config.handShapeConstraint !== false;
  config.twoBarGapSlots = clamp(Math.round(config.twoBarGapSlots ?? 0), 0, 2);
  config.crossShapeWindowBars = clamp(Math.round(config.crossShapeWindowBars ?? 8), 1, 16);
  config.crossShapePerWindowMax = clamp(Math.round(config.crossShapePerWindowMax ?? 0), 0, 4);
  config.quadChordMax = clamp(Math.round(config.quadChordMax ?? 0), 0, 8);
  config.quadChordRatioMax = clamp(config.quadChordRatioMax ?? 0, 0, 1);
  config.silenceEnergyRatio = clamp(config.silenceEnergyRatio ?? SECTION_CONFIG.silenceEnergyRatio, 0.01, 0.5);
  config.silenceMinMs = clamp(Math.round(config.silenceMinMs ?? SECTION_CONFIG.silenceMinMs), 100, 5000);
  config.fadeConfirmMs = clamp(Math.round(config.fadeConfirmMs ?? SECTION_CONFIG.fadeConfirmMs), 100, 2000);
  config.silenceAfterMs = clamp(Math.round(config.silenceAfterMs ?? SECTION_CONFIG.silenceAfterMs), 0, 1000);
  config.silenceBeforeMs = clamp(Math.round(config.silenceBeforeMs ?? SECTION_CONFIG.silenceBeforeMs), 0, 1000);
  config.sectionWindowBars = clamp(Math.round(config.sectionWindowBars ?? SECTION_CONFIG.sectionWindowBars), 2, 16);
  config.sectionMinBars = clamp(Math.round(config.sectionMinBars ?? SECTION_CONFIG.sectionMinBars), 2, 16);
  config.sectionMaxBars = clamp(Math.round(config.sectionMaxBars ?? SECTION_CONFIG.sectionMaxBars), config.sectionMinBars, 64);
  config.sectionEnvelope = config.sectionEnvelope !== false;
  // 最长 Hold 不超过两小节（8 拍）
  config.holdMaxDuration = Math.min(config.holdMaxDuration, period * 8);
  return config;
}

/** 查找距离 time 最近的 onset 强度（无匹配返回 -1） */
function nearestOnset(onsets: Onset[], time: number, tolerance: number): number {
  let best = -1;
  for (let i = 0; i < onsets.length; i++) {
    const delta = onsets[i].time - time;
    if (delta > tolerance) break; // onsets 已按时间排序
    if (delta < -tolerance) continue;
    if (onsets[i].strength > best) best = onsets[i].strength;
  }
  return best;
}

/**
 * 轨道分配：硬性避开上一轨，软性避开 300ms 内用过的轨，
 * 并轻微偏好左右手交替。extraForbidden 用于补拍时避开紧邻的下一 note 的轨道。
 */
function chooseLane(
  ctx: BuildContext,
  time: number,
  lastLane: number,
  recentLanes: number[],
  laneLastTime: number[],
  extraForbidden: number[] = [],
): Lane {
  const lanes = laneRange(laneCountOf(ctx.config));
  const candidates = lanes.filter(
    (lane) => lane !== lastLane && !extraForbidden.includes(lane),
  );
  const pool = candidates.length > 0 ? candidates : lanes;
  const weights = new Map<number, number>();
  const mid = lanes.length / 2;

  for (const lane of pool) {
    let weight = 1;
    if (time - laneLastTime[lane] < 0.3) weight *= 0.12;
    const recency = recentLanes.lastIndexOf(lane);
    if (recency >= 0) weight *= recency === recentLanes.length - 1 ? 0.25 : 0.6;
    const side = lane < mid ? 0 : 1;
    if (side === (lastLane < mid ? 0 : 1)) weight *= 0.55;
    weights.set(lane, weight * sectionLaneBonus(ctx, time, lane) * ctx.rng.range(0.6, 1.4));
  }

  let best = pool[0];
  for (const lane of pool) if ((weights.get(lane) ?? 0) > (weights.get(best) ?? 0)) best = lane;
  return best as Lane;
}

/** 单次构建基础 Tap（阈值过严时可再跑一次放宽版） */
function buildNotes(ctx: BuildContext): ChartNote[] {
  const { data, phase, grid, period, onsets, hasOnsets, rng, config, thresholdScale } = ctx;
  const minGap = config.minGapMs / 1000;
  const notes: ChartNote[] = [];
  const laneLastTime = laneRange(laneCountOf(ctx.config)).map(() => -Infinity);
  const recentLanes: number[] = [];
  let lastNoteTime = -Infinity;
  let lastLane = -1;
  let barIndex = -1;
  let notesInBar = 0;

  const slotCount = Math.floor((data.duration - 0.15 - phase) / grid);
  for (let slot = 0; slot <= slotCount; slot++) {
    const time = phase + slot * grid;
    if (time < 0 || time > data.duration - 0.15) continue;
    if (!isTimeAllowed(time, ctx.silence)) continue;

    const currentBar = Math.floor((time - phase) / (period * 4));
    if (currentBar !== barIndex) {
      barIndex = currentBar;
      notesInBar = 0;
    }
    if (ctx.reservedGapSlots.has(slot)) continue;
    if (notesInBar >= barCapFor(ctx, currentBar) || time - lastNoteTime < minGap) continue;

    const beatFloat = slot / 2;
    const beatIndex = Math.round(beatFloat);
    const onBeat = Math.abs(beatFloat - beatIndex) < 0.08;
    const isDownbeat = onBeat && beatIndex % 4 === 0;

    let accept: boolean;
    if (hasOnsets) {
      const strength = nearestOnset(onsets, time, Math.min(0.12, grid * 0.45));
      // 三档共用同一批 onset 候选，只改变收录门槛：Easy 几乎只留强拍，Hard 放开切分音
      const base = isDownbeat
        ? config.downbeatThreshold
        : onBeat ? config.onbeatThreshold : config.offbeatThreshold;
      const threshold = base * thresholdScale + (rng.next() - 0.5) * 0.12;
      accept = strength >= threshold;
      if (!accept && isDownbeat && rng.chance(0.32 * thresholdScale)) accept = true;
    } else {
      accept = onBeat
        ? isDownbeat || rng.chance(Math.min(0.95, config.onbeatThreshold * 2.6) * thresholdScale)
        : rng.chance(Math.min(0.9, config.offbeatThreshold * 0.45) * thresholdScale);
    }
    if (!accept) continue;

    const lane = chooseLane(ctx, time, lastLane, recentLanes, laneLastTime);
    notes.push(makeNote({
      time: Math.round(time * 1000) / 1000,
      lane,
      color: LANE_COLORS[lane],
      accent: isDownbeat,
      beat: onBeat ? beatIndex : beatIndex + 0.5,
      type: 'tap',
    }));

    notesInBar++;
    lastNoteTime = time;
    lastLane = lane;
    laneLastTime[lane] = time;
    recentLanes.push(lane);
    if (recentLanes.length > 4) recentLanes.shift();
  }
  return notes;
}

/** 人声优先附加分：乐句起音 > 持续重音 > 伴奏兜底；仅在人声主导段落生效 */
function vocalRankBonus(ctx: BuildContext, bar: number, candidate: OnsetCandidate): number {
  const dominance = ctx.sectionPlan?.barVocalDominance?.[bar] ?? 0;
  const vocal = candidate.vocalScore ?? 0;
  if (dominance < VOCAL_CONFIG.barDominanceMin || vocal < VOCAL_CONFIG.highVocalMin) return 0;
  return (candidate.gridErrorMs ?? 999) <= VOCAL_CONFIG.phraseGridMs
    ? VOCAL_CONFIG.phraseBonus : VOCAL_CONFIG.sustainBonus;
}

/**
 * 调度驱动的基础 Tap：不再按时间顺序扫描半拍网格，而是以小节为单位消费
 * sections.ts 已按置信度排好序的过量候选。高分候选先占位，minGap 只用于
 * 与已保留候选比较，不让低分候选的时间顺序影响高分候选的保留。
 */
function buildNotesFromSchedule(ctx: BuildContext): ChartNote[] {
  const { data, phase, grid, period, config } = ctx;
  const minGap = config.minGapMs / 1000;
  const candidates = data.candidates ?? [];
  const barLength = period * 4;
  const barCount = Math.max(1, Math.ceil(data.duration / barLength));
  const groups: OnsetCandidate[][] = Array.from({ length: barCount }, () => []);
  const timeOverride = ctx.sectionPlan?.candidateTimeOverride;
  for (const candidate of candidates) {
    // 强小节高分候选可能做了局部时间微调，量化 / 分组都以实际落点为准
    const shifted = timeOverride?.get(Math.round(candidate.time * 1000));
    const time = shifted ?? candidate.time;
    const bar = Math.floor((time - phase) / barLength);
    if (bar < 0 || bar >= barCount || !isTimeAllowed(time, ctx.silence)) continue;
    groups[bar].push(shifted == null ? candidate : { ...candidate, time: shifted });
  }

  const notes: ChartNote[] = [];
  const laneLastTime = laneRange(laneCountOf(config)).map(() => -Infinity);
  const recentLanes: number[] = [];
  let lastLane = -1;
  let lastNoteTime = -Infinity;
  for (let bar = 0; bar < barCount; bar++) {
    // 弱小节（strength<0.3）优先强拍 / 乐句首音，与 sections.ts 的排序口径一致
    const strength = ctx.sectionPlan?.barStrength?.[bar] ?? 0.5;
    const weak = strength < 0.3;
    const strongBonus = weak ? 0.35 : 0.12;
    const weakPenalty = weak ? -0.06 : 0;
    const rankOf = (candidate: OnsetCandidate): number =>
      candidate.score + (candidate.isStrongBeat ? strongBonus : weakPenalty) +
      vocalRankBonus(ctx, bar, candidate);
    const ranked = [...groups[bar]].sort((a, b) =>
      rankOf(b) - rankOf(a) || a.time - b.time,
    );
    const cap = Math.max(0, barCapFor(ctx, bar));
    const chosen: OnsetCandidate[] = [];
    for (const candidate of ranked) {
      if (chosen.length >= cap) break;
      // 与已保留的“任意”候选比较（含上一小节最后一个），而不是只和上一个排序候选比较
      if (chosen.some((item) => Math.abs(item.time - candidate.time) < minGap - 1e-6)) continue;
      if (Math.abs(candidate.time - lastNoteTime) < minGap - 1e-6) continue;
      chosen.push(candidate);
    }
    chosen.sort((a, b) => a.time - b.time);
    for (const candidate of chosen) {
      const time = Math.round(candidate.time * 1000) / 1000;
      if (time < 0 || time > data.duration - 0.15 || !isTimeAllowed(time, ctx.silence)) continue;
      const slot = Math.round((time - phase) / grid);
      if (ctx.reservedGapSlots.has(slot)) continue;
      // 网格量化后可能与相邻候选重合：由 enforceConstraints 的降级分支兜底，这里先跳过
      if (notes.some((note) => Math.abs(note.time - time) < 1e-3)) continue;
      const lane = chooseLane(ctx, time, lastLane, recentLanes, laneLastTime);
      notes.push(makeNote({
        time, lane, color: LANE_COLORS[lane],
        accent: candidate.isStrongBeat,
        beat: Math.round(time / period),
        type: 'tap', reason: 'scheduled',
      }));
      lastNoteTime = time;
      lastLane = lane;
      laneLastTime[lane] = time;
      recentLanes.push(lane);
      if (recentLanes.length > 4) recentLanes.shift();
    }
  }
  return notes.sort((a, b) => a.time - b.time || a.lane - b.lane);
}

/** 谱面过稀时，在缺失的强拍（第 1、3 拍）补 Tap */
function fillStrongBeats(ctx: BuildContext, notes: ChartNote[]): ChartNote[] {
  const { data, phase, period, config } = ctx;
  const minGap = config.minGapMs / 1000;
  const filled = [...notes];
  const barCounts = new Map<number, number>();
  const laneLastTime = laneRange(laneCountOf(ctx.config)).map(() => -Infinity);
  const recentLanes: number[] = [];

  for (const note of filled) {
    const bar = Math.floor((note.time - phase) / (period * 4));
    barCounts.set(bar, (barCounts.get(bar) ?? 0) + 1);
    laneLastTime[note.lane] = note.time;
    recentLanes.push(note.lane);
    if (recentLanes.length > 4) recentLanes.shift();
  }

  let lastLane = filled.length > 0 ? filled[filled.length - 1].lane : -1;
  const beatCount = Math.floor((data.duration - 0.15 - phase) / period);
  const targetNotes = Math.floor((data.duration / period) * 0.7);

  const fillBeats = (strongOnly: boolean): void => {
    for (let beat = 0; beat <= beatCount; beat++) {
      const time = Math.round((phase + beat * period) * 1000) / 1000;
      if (time < 0 || time > data.duration - 0.15) continue;
      if (!isTimeAllowed(time, ctx.silence)) continue;
      const beatIndex = beat % 4;
      // 第一轮只补强拍；仍然稀疏时第二轮补弱拍，静音区仍由 isTimeAllowed 挡住
      if (strongOnly && beatIndex !== 0 && beatIndex !== 2) continue;

      const bar = Math.floor((time - phase) / (period * 4));
      if ((barCounts.get(bar) ?? 0) >= barCapFor(ctx, bar)) continue;
      if (filled.some((note) => Math.abs(note.time - time) < minGap)) continue;

      let nextLane = -1;
      let nextTime = Infinity;
      for (const note of filled) {
        if (note.time > time && note.time < nextTime) {
          nextTime = note.time;
          nextLane = note.lane;
        }
      }
      const forbidden = nextTime - time < 0.35 ? [nextLane] : [];
      const lane = chooseLane(ctx, time, lastLane, recentLanes, laneLastTime, forbidden);

      filled.push(makeNote({
        time,
        lane,
        color: LANE_COLORS[lane],
        accent: beatIndex === 0,
        beat,
        type: 'tap',
      }));
      barCounts.set(bar, (barCounts.get(bar) ?? 0) + 1);
      laneLastTime[lane] = time;
      recentLanes.push(lane);
      if (recentLanes.length > 4) recentLanes.shift();
      lastLane = lane;
    }
  };

  fillBeats(true);
  if (filled.length < targetNotes) fillBeats(false);

  return filled.sort((a, b) => a.time - b.time);
}

/**
 * 分层保留：段落包络选中的高分候选即使落在半拍网格之外，也要进入谱面。
 * 只有“同轨 < 60ms / 指法超限”才做局部降级（移到同一时刻的另一轨）或删除；
 * 不再用全局 minGap 一刀切丢弃高分候选。所有动作写入 ctx.log 供统计回填。
 */
function applySectionRetention(notes: ChartNote[], ctx: BuildContext): { added: number; downgraded: number; deleted: number } {
  const config = ctx.config;
  if (!config.sectionEnvelope) return { added: 0, downgraded: 0, deleted: 0 };
  const barLength = ctx.period * 4;
  const minGap = config.minGapMs / 1000;
  const sameLaneMin = 0.06;
  const fingerCfg = fingerConfigFromChart(config);
  const isStrongBar = (bar: number): boolean => {
    const label = ctx.sectionPlan?.barLabels[bar];
    const strength = ctx.sectionPlan?.barStrength[bar] ?? 0;
    return label === 'chorus' || label === 'build' ||
      strength > 0.7;
  };
  // 与调度同序：高分 / 高人声倾向候选先拿轨道与小节名额，低分伴奏只能在剩余空隙里降级或舍弃
  const rankOfCandidate = (candidate: OnsetCandidate): number => {
    const bar = Math.floor((candidate.time - ctx.phase) / barLength);
    return candidate.score + (candidate.isStrongBeat ? 0.12 : 0) + vocalRankBonus(ctx, bar, candidate);
  };
  const candidates = [...(ctx.data.candidates ?? [])].sort((a, b) =>
    rankOfCandidate(b) - rankOfCandidate(a) || a.time - b.time,
  );
  const barCount = new Map<number, number>();
  for (const note of notes) {
    const bar = Math.floor((note.time - ctx.phase) / barLength);
    barCount.set(bar, (barCount.get(bar) ?? 0) + 1);
  }
  let lastLane = notes.length ? [...notes].sort((a, b) => a.time - b.time).at(-1)!.lane : -1;
  const recentLanes = notes.slice(-4).map((note) => note.lane);
  const laneLastTime = laneRange(laneCountOf(config)).map(() => -Infinity);
  for (const note of notes) laneLastTime[note.lane] = Math.max(laneLastTime[note.lane], note.time);

  let added = 0;
  let downgraded = 0;
  let deleted = 0;
  for (const candidate of candidates) {
    const time = candidate.time;
    if (notes.some((note) => Math.abs(note.time - time) < 1e-3)) continue;
    if (!isTimeAllowed(time, ctx.silence)) continue;
    const bar = Math.floor((time - ctx.phase) / barLength);
    if ((barCount.get(bar) ?? 0) >= barCapFor(ctx, bar)) continue;

    // 找最近的已有 note：同轨过近直接删除，异轨过近降级为同一时刻的双押
    let nearest: ChartNote | undefined;
    let nearestDelta = Infinity;
    for (const note of notes) {
      const delta = Math.abs(note.time - time);
      if (delta < nearestDelta) { nearestDelta = delta; nearest = note; }
    }
    const tooClose = nearest != null && nearestDelta < minGap - 1e-6;
    if (tooClose && (!nearest || nearest.lane === candidateLaneGuess(candidate.label) || nearestDelta < sameLaneMin)) {
      deleted++;
      ctx.log.push(`drop@${time.toFixed(2)} section_same_lane_too_close`);
      continue;
    }
    const placedTime = tooClose ? nearest!.time : Math.round(time * 1000) / 1000;
    const forbidden = tooClose ? [nearest!.lane] : [];
    const preferred = chooseLane(ctx, placedTime, lastLane, recentLanes, laneLastTime, forbidden);
    const probeLanes = [preferred, ...laneRange(laneCountOf(config))];
    let chosen = -1;
    for (const lane of probeLanes) {
      if (tooClose && lane === nearest!.lane) continue;
      if (notes.some((note) => Math.abs(note.time - placedTime) < 1e-3 && note.lane === lane)) continue;
      const inserted = makeNote({
        time: placedTime, lane, color: LANE_COLORS[lane], accent: Boolean(candidate.isStrongBeat),
        beat: Math.round(placedTime / ctx.period), type: 'tap', reason: 'section_keep',
      });
      // 与最终闸门同一套时间轴扫描：Hold 尾部 + 尾判窗口也算占用，不能只看插入时刻。
      if (createsFingerConflict(notes, inserted, fingerCfg)) continue;
      chosen = lane;
      break;
    }
    const vocalPriority = (ctx.sectionPlan?.barVocalDominance?.[bar] ?? 0) >= VOCAL_CONFIG.barDominanceMin &&
      (candidate.vocalScore ?? 0) >= VOCAL_CONFIG.highVocalMin;
    if (chosen < 0 && ((candidate.score >= 0.6 && isStrongBar(bar)) || vocalPriority)) {
      // 强段落高分 / 人声主导段高倾向候选：指法超限时先把同一时刻的外侧音降级（三键 → 双键），
      // 仍失败才允许删除；最后仍会经过统一指法闸门，不会放宽硬约束。
      const sameTime = notes
        .filter((note) => note.type !== 'hold' && Math.abs(note.time - placedTime) <= 1e-3)
        .sort((a, b) => b.lane - a.lane);
      const victim = sameTime.find((note) => note.lane !== candidateLaneGuess(candidate.label)) ?? sameTime[0];
      if (victim) {
        const victimIndex = notes.indexOf(victim);
        if (victimIndex >= 0) notes.splice(victimIndex, 1);
        downgraded++;
        ctx.log.push(`downgrade@${placedTime.toFixed(2)} section_outer_lane_for_high_score`);
        for (const lane of probeLanes) {
          if (tooClose && lane === nearest!.lane) continue;
          if (notes.some((note) => Math.abs(note.time - placedTime) < 1e-3 && note.lane === lane)) continue;
          const inserted = makeNote({
            time: placedTime, lane, color: LANE_COLORS[lane], accent: Boolean(candidate.isStrongBeat),
            beat: Math.round(placedTime / ctx.period), type: 'tap', reason: 'section_keep',
          });
          if (createsFingerConflict(notes, inserted, fingerCfg)) continue;
          chosen = lane;
          break;
        }
      }
    }
    if (chosen < 0) {
      deleted++;
      ctx.log.push(`drop@${time.toFixed(2)} section_finger_limit`);
      continue;
    }
    const lowConfidenceKeep = candidate.expected === true && candidate.score < 0.6;
    notes.push(makeNote({
      time: placedTime, lane: chosen, color: LANE_COLORS[chosen],
      accent: Boolean(candidate.isStrongBeat), beat: Math.round(placedTime / ctx.period),
      type: 'tap', reason: lowConfidenceKeep ? 'section_keep_low_confidence'
        : tooClose ? 'section_keep_downgraded' : 'section_keep',
    }));
    if (tooClose) downgraded++;
    added++;
    barCount.set(bar, (barCount.get(bar) ?? 0) + 1);
    laneLastTime[chosen] = placedTime;
    recentLanes.push(chosen);
    if (recentLanes.length > 4) recentLanes.shift();
    lastLane = chosen;
  }
  notes.sort((a, b) => a.time - b.time || a.lane - b.lane);
  return { added, downgraded, deleted };
}

/** 候选标签只用于同轨判定时的粗判；实际轨道仍由 chooseLane 决定 */
function candidateLaneGuess(label: string | undefined): number {
  if (label === 'kick/bass') return 0;
  if (label === 'hat/cymbal') return 5;
  if (label === 'vocal/melody') return 2;
  if (label === 'snare/percussion') return 3;
  return -1;
}

/**
 * 比例收口可能成组删除 Chord，导致总 note 数掉到难度档位以下。
 * 这里在空网格点上补 Tap：不改判定 / 渲染，只补足密度，并沿用间隔、小节上限、
 * 静音区、Hold 占轨和指法白名单约束。
 */
function topUpFinalTaps(
  notes: ChartNote[],
  ctx: BuildContext,
  minNotes: number,
  fingerCfg: FingerConfig,
  gridOverride?: number,
): number {
  if (notes.length >= minNotes) return 0;
  const { data, phase, period, config } = ctx;
  const grid = gridOverride ?? period / 2;
  const minGap = config.minGapMs / 1000;
  const guard = config.holdGuardMs / 1000;
  const laneCount = laneCountOf(config);

  const barCounts = new Map<number, number>();
  const laneLastTime = laneRange(laneCount).map(() => -Infinity);
  const recentLanes: number[] = [];
  for (const note of notes) {
    const bar = Math.floor((note.time - phase) / (period * 4));
    barCounts.set(bar, (barCounts.get(bar) ?? 0) + 1);
    laneLastTime[note.lane] = Math.max(laneLastTime[note.lane], note.time);
    recentLanes.push(note.lane);
    if (recentLanes.length > 4) recentLanes.shift();
  }
  let lastLane = notes.length ? [...notes].sort((a, b) => a.time - b.time)[notes.length - 1].lane : -1;
  let added = 0;
  const slotCount = Math.floor((data.duration - 0.15 - phase) / grid);

  for (let slot = 0; slot <= slotCount && notes.length < minNotes; slot++) {
    const time = Math.round((phase + slot * grid) * 1000) / 1000;
    if (time < 0 || time > data.duration - 0.15) continue;
    if (!isTimeAllowed(time, ctx.silence)) continue;
    const bar = Math.floor((time - phase) / (period * 4));
    if ((barCounts.get(bar) ?? 0) >= barCapFor(ctx, bar)) continue;
    if (notes.some((note) => Math.abs(note.time - time) < minGap)) continue;

    let nextLane = -1;
    let nextTime = Infinity;
    for (const note of notes) {
      if (note.time > time && note.time < nextTime) {
        nextTime = note.time;
        nextLane = note.lane;
      }
    }
    const forbidden = nextTime - time < 0.35 ? [nextLane] : [];
    const preferred = chooseLane(ctx, time, lastLane, recentLanes, laneLastTime, forbidden);
    // 同轨 Hold guard 仍按原规则避让；手数/手型则统一交给共享时间轴扫描。
    const hasHoldConflict = (lane: number): boolean => notes.some((note) =>
      note.type === 'hold' && note.lane === lane &&
      time > note.headTime - guard && time < holdFingerEnd(note) + guard,
    );
    let lane = -1;
    for (const candidate of [preferred, ...laneRange(laneCount)]) {
      if (hasHoldConflict(candidate)) continue;
      const tap = makeNote({
        time, lane: candidate, color: LANE_COLORS[candidate],
        accent: slot % 8 === 0, beat: Math.round(time / period),
        type: 'tap', reason: 'density_top_up',
      });
      if (createsFingerConflict(notes, tap, fingerCfg)) continue;
      lane = candidate;
      break;
    }
    if (lane < 0) continue;

    const tap = makeNote({
      time,
      lane,
      color: LANE_COLORS[lane],
      accent: slot % 8 === 0,
      beat: Math.round(time / period),
      type: 'tap',
      reason: 'density_top_up',
    });

    notes.push(tap);
    added++;
    barCounts.set(bar, (barCounts.get(bar) ?? 0) + 1);
    laneLastTime[lane] = time;
    recentLanes.push(lane);
    if (recentLanes.length > 4) recentLanes.shift();
    lastLane = lane;
  }
  return added;
}

// ---------- 特征提取 ----------

/** 在时间轴上插值读取一条特征序列；缺省时返回 fallback，保证旧数据也能生成谱面 */
function sampleSeries(
  series: Float32Array | undefined,
  times: Float32Array,
  t: number,
  fallback: number,
): number {
  if (!series || series.length === 0 || times.length === 0) return fallback;
  const last = times.length - 1;
  if (t <= times[0]) return series[0];
  if (t >= times[last]) return series[last];
  let lo = 0;
  let hi = last;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  const span = times[hi] - times[lo] || 1;
  const a = (t - times[lo]) / span;
  return series[lo] * (1 - a) + series[hi] * a;
}

/** 局部窗口均值与变异系数：变异越小说明能量越稳定（更像长音） */
function windowStats(
  series: Float32Array | undefined,
  times: Float32Array,
  t: number,
  half: number,
  fallback: number,
): { mean: number; cv: number } {
  if (!series || series.length < 3 || times.length === 0) return { mean: fallback, cv: 0.45 };
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let i = 0; i < series.length; i++) {
    const dt = times[i] - t;
    if (dt < -half || dt > half) continue;
    sum += series[i];
    sumSq += series[i] * series[i];
    n++;
  }
  if (n < 3) return { mean: fallback, cv: 0.45 };
  const mean = sum / n;
  const variance = Math.max(0, sumSq / n - mean * mean);
  return { mean, cv: Math.sqrt(variance) / Math.max(mean, 0.02) };
}

/** 逐小节平均能量，用于判断段落转折 / 高潮 */
function buildBarEnergy(ctx: BuildContext): Map<number, number> {
  const map = new Map<number, number>();
  const series = ctx.data.rms ?? ctx.data.envelope;
  const times = ctx.data.frameTimes;
  const barLength = ctx.period * 4;
  const bars = Math.ceil(ctx.data.duration / barLength);
  for (let bar = 0; bar < bars; bar++) {
    let sum = 0;
    let n = 0;
    for (let k = 0; k < 8; k++) {
      const t = ctx.phase + bar * barLength + ((k + 0.5) * barLength) / 8;
      if (t >= ctx.data.duration) break;
      sum += sampleSeries(series, times, t, 0);
      n++;
    }
    map.set(bar, n ? sum / n : 0);
  }
  return map;
}

/** 对候选 note 计算可解释特征与两类升级分数 */
function extractFeature(
  ctx: BuildContext,
  index: number,
  notes: readonly ChartNote[],
  barEnergy: Map<number, number>,
  globalEnergy: number,
): NoteFeature {
  const { data, phase, period, onsets } = ctx;
  const note = notes[index];
  const times = data.frameTimes;
  const fallbackEnergy = sampleSeries(data.envelope, times, note.time, 0);
  const energy = sampleSeries(data.rms, times, note.time, fallbackEnergy);
  const bass = sampleSeries(data.lowHighRatio, times, note.time, 0.5);
  const flatness = sampleSeries(data.flatness, times, note.time, 0.5);
  const window = windowStats(data.rms, times, note.time, 0.22, energy);
  const bassWindow = windowStats(data.lowHighRatio, times, note.time, 0.22, bass);
  const flatWindow = windowStats(data.flatness, times, note.time, 0.22, flatness);
  const stability = clamp(1 - window.cv / 0.9, 0, 1);
  const sustained = clamp(0.6 * stability + 0.4 * (1 - flatness), 0, 1);
  // 频谱持续性：三类特征在 ±220ms 内的变化越小，越适合做 Hold。
  const spectralContinuity = clamp(
    1 - (window.cv * 0.35 + bassWindow.cv * 0.4 + flatWindow.cv * 0.25) / 0.5,
    0,
    1,
  );
  const bassSustain = clamp(bass * (1 - bassWindow.cv / 0.8), 0, 1);

  const bar = Math.floor((note.time - phase) / (period * 4));
  const beatInBar = ((note.beat % 4) + 4) % 4;
  const strongBeat = Math.abs(beatInBar - Math.round(beatInBar)) < 0.08 &&
    (Math.round(beatInBar) === 0 || Math.round(beatInBar) === 2);
  const nextNote = notes[index + 1];
  const phraseEnd =
    index === notes.length - 1 ||
    (nextNote != null && (nextNote.time - note.time > period * 1.2 ||
      Math.floor((nextNote.time - phase) / (period * 4)) !== bar));

  const localEnergy = barEnergy.get(bar) ?? globalEnergy;
  const prevEnergy = barEnergy.get(bar - 1) ?? localEnergy;
  const energyRatio = clamp(localEnergy / Math.max(globalEnergy, 1e-4) - 0.8, 0, 1);
  const rise = clamp((localEnergy - prevEnergy) / Math.max(globalEnergy, 1e-4), 0, 1);
  const onset = Math.max(0, nearestOnset(onsets, note.time, Math.min(0.12, ctx.grid * 0.45)));
  const climax = clamp(Math.max(energyRatio, rise * 1.2) * 0.7 + onset * 0.3, 0, 1);

  // 高能量段不再被一票否决：climax 只做轻微扣分，Chord 侧会让位给 Hold。
  const holdScore =
    spectralContinuity * 0.3 + stability * 0.12 + sustained * 0.13 +
    bassSustain * 0.2 + energy * 0.06 +
    (strongBeat ? 0.08 : 0) + (phraseEnd ? 0.12 : 0) - climax * 0.04;
  const chordScore = onset * 0.35 + energy * 0.25 + climax * 0.25 + (strongBeat ? 0.15 : 0);

  return {
    bar, beatInBar, strongBeat, phraseEnd, onset, energy, bass, flatness,
    stability, sustained, spectralContinuity, bassSustain, climax, holdScore, chordScore,
  };
}

// ---------- 规则升级 ----------

/** 把时长向下量化到 1/4 或 1/8 拍网格 */
function quantizeDuration(value: number, unit: number): number {
  return Math.round(Math.floor(Math.max(0, value) / unit) * unit * 1000) / 1000;
}

/**
 * 规则 1：全曲按小节分段评估持续音候选，并把配额摊到每一段，避免 Hold 只堆在开头。
 * 候选依据包含能量平稳、频谱持续性、低频持续能量；高潮段也允许 Hold，由 Chord 侧让位。
 */
function upgradeHolds(notes: ChartNote[], ctx: BuildContext, features: NoteFeature[]): void {
  const config = ctx.config;
  const guard = config.holdGuardMs / 1000;
  const minGap = config.minGapMs / 1000;
  const unit = ctx.period / config.holdGridDivisions;
  const barLength = ctx.period * 4;
  const totalBars = Math.max(1, Math.ceil(ctx.data.duration / barLength));
  // 8–16 小节一段；不足 8 小节的短曲退化为 4 小节一段，保证前/中/后段各有机会
  const segmentBars = Math.min(clamp(config.holdSegmentBars, 8, 16), Math.max(4, Math.floor(totalBars / 2)));
  const cooldownBars = Math.max(1, config.holdCooldownBars);
  const maxHoldsTotal = Math.floor(notes.length * config.holdRatioMax);
  const targetHolds = Math.min(maxHoldsTotal, Math.round(notes.length * config.holdRatioMin));
  const laneHoldEnd = [-Infinity, -Infinity, -Infinity, -Infinity];
  const barOf = (time: number): number => Math.floor((time - ctx.phase) / barLength);
  let holds = 0;
  let lastHoldTime = -Infinity;

  if (maxHoldsTotal <= 0 || targetHolds <= 0) {
    ctx.log.push('hold_disabled_by_ratio');
    return;
  }

  for (let segStart = 0; segStart < totalBars; segStart += segmentBars) {
    const segEnd = Math.min(totalBars, segStart + segmentBars);
    const segNoteCount = notes.reduce(
      (count, note) => count + (barOf(note.time) >= segStart && barOf(note.time) < segEnd ? 1 : 0),
      0,
    );
    // 段配额按 note 密度分配，至少 1 条；上限由 holdPerSegmentMax 控制
    const quota = Math.min(
      config.holdPerSegmentMax,
      Math.max(1, Math.round((targetHolds * segNoteCount) / Math.max(1, notes.length))),
    );

    for (let slot = 0; slot < quota && holds < maxHoldsTotal; slot++) {
      const slotStart = segStart + ((segEnd - segStart) * slot) / quota;
      const slotEnd = segStart + ((segEnd - segStart) * (slot + 1)) / quota;
      const slotSpan = Math.max(1, slotEnd - slotStart);
      const targetBar = slotStart + slotSpan * 0.6; // 略偏向段后半，照顾歌曲后段
      const candidates: { index: number; score: number }[] = [];

      for (let i = 0; i < notes.length; i++) {
        const note = notes[i];
        if (note.type !== 'tap') continue;
        const f = features[i];
        if (f.holdScore < config.holdScoreMin) continue;
        if (!Number.isFinite(note.time) || note.time < 0) continue;
        const bar = barOf(note.time);
        if (bar < slotStart || bar >= slotEnd) continue;
        if (cooldownBars > 0 && note.time - lastHoldTime < cooldownBars * barLength - 1e-6) continue;
        // 轻微偏好段落中后部，但分数仍是首要依据。
        // 双指档偏好最外侧两轨，让 Hold 与剩余 Tap 更容易组成对称手型
        const lastLane = laneCountOf(config) - 1;
        const outerBias = config.fingerDifficulty === 'two' && (note.lane === 0 || note.lane === lastLane)
          ? 0.03
          : 0;
        // 桥段第一个 Hold 标记情绪转折：起点小节额外加分
        const bridgeStart = ctx.sectionPlan?.sections?.some(
          (section) => section.label === 'bridge' && section.startBar === bar,
        ) ? 0.2 : 0;
        const score = f.holdScore + 0.04 * (1 - Math.abs(bar - targetBar) / slotSpan) +
          outerBias + holdSectionBias(ctx, bar) + bridgeStart;
        candidates.push({ index: i, score });
      }
      candidates.sort((a, b) => b.score - a.score);

      for (const candidate of candidates) {
        if (holds >= maxHoldsTotal) break;
        const i = candidate.index;
        const note = notes[i];
        const f = features[i];

        // 长度只受歌曲终点 / 已有 Hold 约束；同轨 Tap 由约束过滤阶段让位给 Hold，
        // 不再因为“后面 0.5 秒有一个同轨 Tap”就把 Hold 缩短到非法长度。
        let limit = Math.min(config.holdMaxDuration, ctx.data.duration - note.time - 0.05);
        // 长条尾部不能伸进静音区；不足最短时长时整条丢弃
        limit = Math.min(limit, maxDurationBeforeSilence(note.time, ctx.silence));
        // 段落边界禁止跨段 Hold（head / tail 分属两个段落）
        limit = Math.min(limit, maxDurationBeforeSectionEnd(ctx, note.time));
        // 仅当同轨 Hold 还没结束时才受它限制；已经过去的 Hold 不应永久占用该轨
        if (laneHoldEnd[note.lane] > note.time) {
          limit = Math.min(limit, laneHoldEnd[note.lane] - note.time - guard);
        }
        const duration = quantizeDuration(limit, unit);
        if (duration < config.holdMinDuration) {
          ctx.log.push(`dropHold@${note.time.toFixed(2)} too_short`);
          continue;
        }

        // 原子性：headTime / duration / tailTime 必须同时合法，否则整条丢弃
        const headTime = Math.round(note.time * 1000) / 1000;
        const tailTime = Math.round((headTime + duration) * 1000) / 1000;
        if (!(duration > 0) || !(tailTime > headTime)) {
          ctx.log.push(`dropHold@${headTime.toFixed(2)} invalid_duration`);
          continue;
        }
        // 同轨尾部若有 Tap / Chord，约束过滤阶段会让位给 Hold；这里只保证原子字段合法。

        const tags = [f.sustained >= 0.7 ? 'long_note' : 'steady_energy'];
        if (f.spectralContinuity >= 0.68) tags.push('spectral_sustain');
        if (f.bassSustain >= 0.6) tags.push('bass_sustain');
        if (f.phraseEnd) tags.push('phrase_end');
        if (f.climax >= 0.5) tags.push('climax_hold');
        notes[i] = makeNote({
          time: headTime,
          lane: note.lane,
          color: note.color,
          accent: note.accent,
          beat: note.beat,
          type: 'hold',
          headTime,
          duration,
          tailTime,
          reason: tags.join('+'),
        });
        laneHoldEnd[note.lane] = tailTime;
        lastHoldTime = headTime;
        holds++;
        break;
      }
    }
  }
}

/** 手型优先级：合法白名单 > 相邻组合 > 组合编号稳定 */
function shapeScore(lanes: number[], preset: (typeof FINGER_PRESETS)[keyof typeof FINGER_PRESETS], ctx: BuildContext): number {
  const legal = isAllowedShape(lanes, preset, ctx.config.handShapeConstraint, whitelistFor(ctx.config)) ? 10 : 0;
  const sorted = [...lanes].sort((a, b) => a - b);
  let adjacency = 0;
  for (let i = 1; i < sorted.length; i++) adjacency += sorted[i] - sorted[i - 1] === 1 ? 2 : 1;
  return legal * 10 + adjacency;
}

/** 选择一组不重复、避开 Hold 与冷却轨道的 Chord 成员（含主轨） */
function chooseChordLanes(
  primary: Lane,
  size: number,
  forbidden: number[],
  holds: HoldNote[],
  time: number,
  minGap: number,
  ctx: BuildContext,
): number[] {
  const preset = getFingerPreset(ctx.config.fingerDifficulty, laneCountOf(ctx.config));
  const laneCount = laneCountOf(ctx.config);
  const usable = laneRange(laneCount).filter(
    (lane) =>
      lane === primary ||
      (!forbidden.includes(lane) &&
        !holds.some(
          (hold) =>
            hold.lane === lane &&
            time >= hold.headTime - minGap &&
            time <= hold.tailTime + minGap,
        )),
  );
  const combos: number[][] = [];
  const walk = (start: number, picked: number[]): void => {
    if (picked.length === size) {
      if (picked.includes(primary) && picked.every((lane) => usable.includes(lane))) combos.push([...picked]);
      return;
    }
    for (let lane = start; lane < laneCount; lane++) {
      picked.push(lane);
      walk(lane + 1, picked);
      picked.pop();
    }
  };
  walk(0, []);
  const whitelist = whitelistFor(ctx.config);
  const legal = combos.filter((combo) =>
    isAllowedShape(combo, preset, ctx.config.handShapeConstraint, whitelist),
  );
  const candidates = legal.length > 0 ? legal : combos;
  // 段落风格：chorus 对称手型、verse 中轨旋律 / 两侧节奏、bridge 外侧缓移
  const styleBonus = (combo: number[]): number =>
    combo.reduce((sum, lane) => sum + (sectionLaneBonus(ctx, time, lane) - 1), 0);
  candidates.sort(
    (a, b) =>
      shapeScore(b, preset, ctx) + styleBonus(b) - (shapeScore(a, preset, ctx) + styleBonus(a)) ||
      ctx.rng.range(-0.5, 0.5) - ctx.rng.range(-0.5, 0.5),
  );
  return candidates[0] ?? [];
}

/** 规则 2：强拍 + 高能量 onset + 高潮/转折升级为 Chord（不与 Hold 同时使用） */
function upgradeChords(notes: ChartNote[], ctx: BuildContext, features: NoteFeature[]): void {
  const config = ctx.config;
  const barLength = ctx.period * 4;
  const cooldown = config.chordCooldownMs / 1000;
  const minGap = config.minGapMs / 1000;
  const maxChordNotes = Math.floor((notes.length * config.chordRatioMax) / 2) * 2;
  const holds = notes.filter((n): n is HoldNote => n.type === 'hold');
  const holdBarCounts = new Map<number, number>();
  for (const hold of holds) {
    const bar = Math.floor((hold.time - ctx.phase) / barLength);
    holdBarCounts.set(bar, (holdBarCounts.get(bar) ?? 0) + 1);
  }
  const chordBarCounts = new Map<number, number>();
  const chordWindowCounts = new Map<number, number>();
  let chordNotes = 0;
  let lastChordTime = -Infinity;

  for (let i = 0; i < notes.length; i++) {
    if (chordNotes + 2 > maxChordNotes) break;
    const note = notes[i];
    if (note.type !== 'tap') continue; // Hold 已占用该时间点，避免同时滥用
    const f = features[i];
    // 副歌 Chord 比例最高：门槛下调、窗口配额 +1，使 chorus 落在 15–25% 区间
    const chorusBar = ctx.config.sectionEnvelope && ctx.sectionPlan?.barLabels?.[f.bar] === 'chorus';
    const scoreMin = chorusBar ? Math.max(0, config.chordScoreMin - 0.12) : config.chordScoreMin;
    if (!f.strongBeat || f.chordScore < scoreMin) continue;
    if (note.time - lastChordTime < cooldown) continue;
    // 高能量段也允许 Hold：这里只压缩 Chord 配额，给 Hold 留空间
    const chordBarLimit = Math.max(
      0,
      Math.min(config.chordPerBarMax, barCapFor(ctx, f.bar)) - (holdBarCounts.get(f.bar) ?? 0),
    );
    if (chordBarLimit === 0 || (chordBarCounts.get(f.bar) ?? 0) >= chordBarLimit) continue;
    const window = Math.floor(f.bar / config.chordWindowBars);
    const windowMax = config.chordPerWindowMax + (chorusBar ? 1 : 0);
    if ((chordWindowCounts.get(window) ?? 0) >= windowMax) continue;
    // Hold 持续体内不生成同轨 Chord（其他轨道仍可继续敲击）
    if (
      holds.some(
        (hold) =>
          hold.lane === note.lane &&
          note.time >= hold.headTime - minGap &&
          note.time <= hold.tailTime + minGap,
      )
    ) continue;

    const forbidden: number[] = [];
    for (const other of notes) {
      if (other === note) continue;
      const dt = other.time - note.time;
      if (dt > -minGap && dt < cooldown) forbidden.push(other.lane);
    }

    // 成员数由难度配置控制：Easy 只有双押；Hard 四押仅高潮；Expert 四押由比例上限约束
    let size = config.chordSizes[0];
    // Expert 的四押由全局比例上限约束，不再额外要求高潮（避免段落包络把四押全压没）
    const quadAllowed = !config.quadClimaxOnly || f.climax >= 0.6;
    if (
      config.difficulty === 'expert' && config.chordSizes.includes(4) &&
      chordNotes + 4 <= maxChordNotes && ctx.rng.chance(0.65)
    ) size = 4;
    else if (config.chordSizes.includes(4) && quadAllowed && ctx.rng.chance(0.35)) size = 4;
    else if (config.chordSizes.includes(3) && ctx.rng.chance(0.45)) size = 3;
    if (config.quadClimaxOnly && size === 4 && f.climax < 0.6) size = 3;
    while (size > 2 && chordNotes + size > maxChordNotes) size--;
    if (chordNotes + size > maxChordNotes) continue;

    const lanes = chooseChordLanes(note.lane, size, forbidden, holds, note.time, minGap, ctx);
    if (lanes.length !== size) continue;

    const barCount = notes.filter(
      (n) => Math.floor((n.time - ctx.phase) / barLength) === f.bar,
    ).length;
    if (barCount + size - 1 > barCapFor(ctx, f.bar)) continue;

    const chordId = `c${Math.round(note.time * 1000)}`;
    const reason = f.climax >= 0.6
      ? 'strong_beat+climax'
      : f.energy >= 0.7
        ? 'strong_beat+high_energy'
        : 'strong_beat+section_transition';
    notes[i] = makeNote({
      time: note.time,
      lane: note.lane,
      color: note.color,
      accent: note.accent,
      beat: note.beat,
      type: 'chord',
      chordId,
      chordSize: size,
      reason,
    });
    for (const lane of lanes) {
      if (lane === note.lane) continue;
      notes.push(makeNote({
        time: note.time,
        lane: lane as Lane,
        color: LANE_COLORS[lane as Lane],
        accent: note.accent,
        beat: note.beat,
        type: 'chord',
        chordId,
        chordSize: size,
        reason,
      }));
    }
    chordNotes += size;
    chordBarCounts.set(f.bar, (chordBarCounts.get(f.bar) ?? 0) + 1);
    chordWindowCounts.set(window, (chordWindowCounts.get(window) ?? 0) + 1);
    lastChordTime = note.time;
  }

  notes.sort((a, b) => a.time - b.time || a.lane - b.lane);
}

// ---------- 约束过滤 / 自检 ----------

/** 还原为普通 Tap；被回退的 note 不再保留 Hold/Chord 专属字段（包括 tailTime） */
function toTap(note: ChartNote): TapNote {
  return makeNote({
    time: note.time,
    lane: note.lane,
    color: note.color,
    accent: note.accent,
    beat: note.beat,
    type: 'tap',
  });
}

/** 公开自检：统计当前谱面中的硬性违例，正常生成结果应全部为 0 */
export function validateChart(
  notes: readonly ChartNote[],
  config: ChartConfig,
  period = 0.5,
  barLabels?: readonly DetailedSectionLabel[],
): ChartValidation {
  const minGap = config.minGapMs / 1000;
  const guard = config.holdGuardMs / 1000;
  let minGapViolations = 0;
  let lastTime = -Infinity;
  for (const note of [...notes].sort((a, b) => a.time - b.time)) {
    if (note.time - lastTime > 1e-6 && note.time - lastTime < minGap - 1e-6) minGapViolations++;
    if (note.time - lastTime > 1e-6) lastTime = note.time;
  }

  let sameLaneChordConflicts = 0;
  const chordGroups = new Map<string, Set<number>>();
  for (const note of notes) {
    if (note.type !== 'chord') continue;
    const set = chordGroups.get(note.chordId) ?? new Set<number>();
    if (set.has(note.lane)) sameLaneChordConflicts++;
    set.add(note.lane);
    chordGroups.set(note.chordId, set);
  }

  let holdOverlapConflicts = 0;
  for (let lane = 0; lane < laneCountOf(config); lane++) {
    const holds = notes
      .filter((n): n is HoldNote => n.type === 'hold' && n.lane === lane)
      .sort((a, b) => a.time - b.time);
    // Hold 头尾 guard 内同轨不应有其他 note；持续体内也不允许同轨 note 插入
    for (const hold of holds) {
      for (const other of notes) {
        if (other === hold || other.lane !== lane) continue;
        const dt = other.time - hold.time;
        if ((dt > -guard && dt < guard) || (dt > guard && dt < hold.duration + guard)) {
          holdOverlapConflicts++;
        }
      }
    }
  }
  // 每 N 小节 Chord 组数上限；组以 chordId 去重，成员数不影响窗口计数
  const windowGroups = new Map<number, Set<string>>();
  for (const note of notes) {
    if (note.type !== 'chord') continue;
    const window = Math.floor(note.time / (period * 4 * config.chordWindowBars));
    const set = windowGroups.get(window) ?? new Set<string>();
    set.add(note.chordId);
    windowGroups.set(window, set);
  }
  let chordWindowViolations = 0;
  for (const [window, set] of windowGroups) {
    // 副歌允许每窗口多一组 Chord，与生成端 chorus 配额保持一致
    const firstBar = window * config.chordWindowBars;
    const hasChorus = barLabels?.some(
      (label, bar) => bar >= firstBar && bar < firstBar + config.chordWindowBars && label === 'chorus',
    );
    const maxGroups = config.chordPerWindowMax + (hasChorus ? 1 : 0);
    if (set.size > maxGroups) chordWindowViolations += set.size - maxGroups;
  }

  const integrity = validateHoldIntegrity(notes);
  return {
    holdOverlapConflicts,
    sameLaneChordConflicts,
    minGapViolations,
    chordWindowViolations,
    nullHeadTime: integrity.nullHeadTime,
    invalidDuration: integrity.invalidDuration,
    tailBeforeHead: integrity.tailBeforeHead,
    orphanTail: integrity.orphanTail,
    duplicateIds: integrity.duplicateIds,
  };
}

/**
 * Hold 占比兜底：特征升级 + 冷却 + 指法过滤后可能低于目标下限，
 * 这里把一部分没有同轨冲突的强拍 Tap 原子升级为 Hold，仍走后续完整约束链。
 */
function topUpHolds(notes: ChartNote[], ctx: BuildContext): number {
  const config = ctx.config;
  if (config.holdRatioMin <= 0) return 0;
  const minDuration = config.holdMinDuration;
  const unit = ctx.period / config.holdGridDivisions;
  const guard = config.holdGuardMs / 1000;
  const needed =
    Math.ceil(notes.length * config.holdRatioMin) -
    notes.filter((n) => n.type === 'hold').length;
  if (needed <= 0) return 0;

  const laneEnd = laneRange(laneCountOf(config)).map(() => -Infinity);
  for (const note of notes) {
    if (note.type === 'hold') laneEnd[note.lane] = Math.max(laneEnd[note.lane], note.tailTime);
  }
  const candidates = notes
    .filter((n): n is TapNote => n.type === 'tap')
    .filter((n) => {
      const duration = quantizeDuration(
        Math.min(
          config.holdMaxDuration,
          ctx.data.duration - n.time - 0.05,
          maxDurationBeforeSilence(n.time, ctx.silence),
          maxDurationBeforeSectionEnd(ctx, n.time),
        ),
        unit,
      );
      if (duration < minDuration) return false;
      if (laneEnd[n.lane] > n.time - guard) return false;
      // 必须按实际时长（不是最短时长）检查整条 Hold 的同轨占用
      return !notes.some(
        (other) =>
          other !== n &&
          other.lane === n.lane &&
          other.time > n.time - guard &&
          other.time < n.time + duration + guard,
      );
    })
    .sort((a, b) => Number(b.accent) - Number(a.accent) || a.time - b.time);

  let added = 0;
  for (const note of candidates) {
    // 多补一条，抵消后续指法过滤可能的删除
    if (added >= needed + 1) break;
    const duration = quantizeDuration(
      Math.min(
        config.holdMaxDuration,
        ctx.data.duration - note.time - 0.05,
        maxDurationBeforeSilence(note.time, ctx.silence),
        maxDurationBeforeSectionEnd(ctx, note.time),
      ),
      unit,
    );
    if (duration < minDuration) continue;
    const headTime = Math.round(note.time * 1000) / 1000;
    const tailTime = Math.round((headTime + duration) * 1000) / 1000;
    const index = notes.indexOf(note);
    if (index < 0) continue;
    const hold = makeNote({
      time: headTime,
      lane: note.lane,
      color: note.color,
      accent: note.accent,
      beat: note.beat,
      type: 'hold',
      headTime,
      duration,
      tailTime,
      reason: 'ratio_top_up',
    });
    // 新 Hold 的尾部与其他 Hold 尾部重合时也会形成同时占用；采样 head / tail /
    // 其他 Hold 尾判结束点，用与最终闸门同一套占用规则复核。
    const probe = [...notes];
    probe[index] = hold;
    const fingerCfg = fingerConfigFromChart(config);
    const preset = getFingerPreset(fingerCfg.difficulty, laneCountOf(config));
    const sampleTimes = [headTime, tailTime, holdFingerEnd(hold), ...probe
      .filter((other): other is HoldNote => other.type === 'hold' && other !== hold &&
        other.tailTime > headTime && other.tailTime < tailTime)
      .flatMap((other) => [other.tailTime, holdFingerEnd(other)])];
    const shapeOk = sampleTimes.every((time) => {
      const moment = requiredFingers(probe, time, 1e-6);
      return moment.fingers <= (fingerCfg.maxConcurrent ?? laneCountOf(config)) &&
        isAllowedShape(moment.lanes, preset, fingerCfg.handShapeConstraint, fingerCfg.whitelist);
    });
    if (!shapeOk) continue;
    notes[index] = hold;
    laneEnd[note.lane] = tailTime;
    added++;
  }
  return added;
}

/**
 * Chord 占比兜底：强拍上已有 Tap 时补一个同刻异轨成员，组成原子双押。
 * 仍走后续指法过滤；窗口配额、手型合法性与小节上限都在这里先检查一遍。
 */
function topUpChords(notes: ChartNote[], ctx: BuildContext): number {
  const config = ctx.config;
  if (config.chordRatioMin <= 0) return 0;
  const barLength = ctx.period * 4;
  const windowLength = barLength * config.chordWindowBars;
  const current = notes.filter((n) => n.type === 'chord').length;
  const maxChordNotes = Math.floor((notes.length * config.chordRatioMax) / 2) * 2;
  const needed = Math.min(
    Math.ceil(notes.length * config.chordRatioMin) - current,
    maxChordNotes - current,
  );
  if (needed <= 0) return 0;
  const windowGroups = new Map<number, Set<string>>();
  for (const note of notes) {
    if (note.type !== 'chord') continue;
    const window = Math.floor(note.time / windowLength);
    const set = windowGroups.get(window) ?? new Set<string>();
    set.add(note.chordId);
    windowGroups.set(window, set);
  }
  const preset = getFingerPreset(config.fingerDifficulty, laneCountOf(config));
  const candidates = notes
    .filter((n): n is TapNote => n.type === 'tap')
    .filter(
      (n) => !notes.some((other) => other.type === 'chord' && Math.abs(other.time - n.time) < 1e-3),
    )
    .sort((a, b) => Number(b.accent) - Number(a.accent) || a.time - b.time);

  let added = 0;
  for (const note of candidates) {
    if (added >= needed + 2) break;
    const window = Math.floor(note.time / windowLength);
    const label = ctx.config.sectionEnvelope ? ctx.sectionPlan?.barLabels?.[Math.floor((note.time - ctx.phase) / barLength)] : undefined;
    const windowMax = config.chordPerWindowMax + (label === 'chorus' ? 1 : 0);
    if ((windowGroups.get(window)?.size ?? 0) >= windowMax) continue;
    const bar = Math.floor((note.time - ctx.phase) / barLength);
    const barCount = notes.filter(
      (n) => Math.floor((n.time - ctx.phase) / barLength) === bar,
    ).length;
    // 小节已满时不直接放弃：先让一个低优先级 Tap 让位，保持 note 总数不变的同时提升 Chord 比例
    // Chord 升级只受难度硬上限约束，不受段落调度预算限制：
    // 不牺牲已经占位的高分 Tap，而是在 maxPerBar 余量内直接加一个 Chord 成员。
    if (barCount + 1 > config.maxPerBar) {
      // 优先牺牲非高分候选对应的 Tap，保证高分 onset 不被 Chord 配额升级吞掉
      const isHighScoreTime = (time: number): boolean =>
        (ctx.data.candidates ?? []).some(
          (candidate) => candidate.score >= 0.6 && Math.abs(candidate.time - time) <= 0.06,
        );
      const victim = notes
        .filter((n) => n.type === 'tap' &&
          Math.floor((n.time - ctx.phase) / barLength) === bar &&
          Math.abs(n.time - note.time) > 1e-3)
        .sort((a, b) =>
          Number(isHighScoreTime(a.time)) - Number(isHighScoreTime(b.time)) ||
          Number(a.accent) - Number(b.accent) || b.time - a.time)[0];
      // 没有任何非高分 Tap 可让位时，放弃本次 Chord 升级，不能吞掉高分 onset
      if (!victim || isHighScoreTime(victim.time)) continue;
      const victimIndex = notes.indexOf(victim);
      if (victimIndex >= 0) {
        notes.splice(victimIndex, 1);
        ctx.log.push(`drop@${victim.time.toFixed(2)} chord_yield_tap`);
      }
    }

    const held = new Set<number>(
      notes
        .filter((n): n is HoldNote => n.type === 'hold')
        .filter((n) => note.time >= n.headTime - 0.05 && note.time <= n.tailTime + 0.05)
        .map((n) => n.lane),
    );
    const used = new Set<number>(
      notes.filter((n) => Math.abs(n.time - note.time) < 1e-3).map((n) => n.lane),
    );
    if (held.has(note.lane)) continue;
    const partner = laneRange(laneCountOf(ctx.config)).find((lane) => {
      if (lane === note.lane || held.has(lane) || used.has(lane)) return false;
      // 把同时持续的 Hold 轨道也算进手数，否则 Chord 会在随后的指法过滤里被整组降级
      const all = [...new Set([...held, ...used, note.lane, lane])].sort((a, b) => a - b);
      return (
        all.length <= preset.maxConcurrent &&
        isAllowedShape(all, preset, config.handShapeConstraint, whitelistFor(config))
      );
    });
    if (partner == null) continue;

    const chordId = `c${Math.round(note.time * 1000)}`;
    const index = notes.indexOf(note);
    if (index < 0) continue;
    const probe = [...notes];
    const primaryChord = makeNote({
      time: note.time,
      lane: note.lane,
      color: note.color,
      accent: note.accent,
      beat: note.beat,
      type: 'chord',
      chordId,
      chordSize: 2,
      reason: 'strong_beat+ratio_top_up',
    });
    const partnerChord = makeNote({
      time: note.time,
      lane: partner as Lane,
      color: LANE_COLORS[partner as Lane],
      accent: note.accent,
      beat: note.beat,
      type: 'chord',
      chordId,
      chordSize: 2,
      reason: 'strong_beat+ratio_top_up',
    });
    // Chord 是原子单位：partner 按共享占用快照筛过；闸门会在最后整组复核。
    notes[index] = primaryChord;
    notes.push(partnerChord);
    const set = windowGroups.get(window) ?? new Set<string>();
    set.add(chordId);
    windowGroups.set(window, set);
    added += 2;
  }
  return added;
}

/** 两小节总量上限：满密度不能连续出现，至少留下一个半拍空位。 */
function applyTwoBarCap(notes: ChartNote[], ctx: BuildContext): number {
  const config = ctx.config;
  if (!config.densityEnvelope) return 0;
  const barLength = ctx.period * 4;
  const cap = config.maxPerBar * 2 - Math.max(1, config.twoBarGapSlots);
  const byWindow = new Map<number, ChartNote[]>();
  for (const note of notes) {
    const bar = Math.floor((note.time - ctx.phase) / barLength);
    const window = Math.floor(bar / 2);
    const list = byWindow.get(window) ?? [];
    list.push(note);
    byWindow.set(window, list);
  }
  let dropped = 0;
  for (const [, list] of byWindow) {
    while (list.length > cap) {
      const tap = list.find((n) => n.type === 'tap');
      const chordGroup = list.find((n) => n.type === 'chord')?.chordId;
      const target = tap
        ? list.indexOf(tap)
        : chordGroup
          ? list.findIndex((n) => n.type === 'chord' && n.chordId === chordGroup)
          : list.findIndex((n) => n.type === 'hold');
      if (target < 0) break;
      const groupId = list[target].type === 'chord' ? list[target].chordId : null;
      const indices = groupId
        ? list.map((n, i) => (n.type === 'chord' && n.chordId === groupId ? i : -1)).filter((i) => i >= 0)
        : [target];
      for (let i = indices.length - 1; i >= 0; i--) {
        const note = list[indices[i]];
        const at = notes.indexOf(note);
        if (at >= 0) notes.splice(at, 1);
        list.splice(indices[i], 1);
        dropped++;
      }
    }
  }
  return dropped;
}

/** 把违规 Chord 组原子降级为单键 Tap，不留下残缺双押。 */
function downgradeChordGroup(notes: ChartNote[], chordId: string): number {
  const members = notes.filter((n) => n.type === 'chord' && n.chordId === chordId);
  if (members.length === 0) return 0;
  const primary = members[0];
  const at = notes.indexOf(primary);
  if (at >= 0) notes[at] = toTap(primary);
  let removed = 0;
  for (const member of members.slice(1)) {
    const index = notes.indexOf(member);
    if (index < 0) continue;
    notes.splice(index, 1);
    removed++;
  }
  return removed;
}

/** Expert 专项后处理：跨手型只出现在 build/drop，四键 Chord 受比例上限约束，并输出密度统计。 */
function applyExpertPostRules(notes: ChartNote[], ctx: BuildContext): { dropped: number; stats?: ExpertStats } {
  const config = ctx.config;
  if (config.difficulty !== 'expert' && config.difficulty !== 'master') return { dropped: 0 };
  const barLength = ctx.period * 4;
  let dropped = 0;

  const crossWindows = new Map<number, number>();
  const crossBySection: ExpertStats['crossShapeBySection'] = {
    verse: 0, build: 0, drop: 0, outro: 0,
  };
  // 按“实际同时按下的轨道”检查，不只看 Chord：Hold 持续期间的 Tap 也会形成 1-3 / 2-4。
  const stamps = new Set<number>();
  for (const note of notes) {
    stamps.add(Math.round(note.time * 1000));
    if (note.type === 'hold') stamps.add(Math.round(note.tailTime * 1000));
  }
  for (const stamp of [...stamps].sort((a, b) => a - b)) {
    const time = stamp / 1000;
    const moment = requiredFingers(notes, time, 1e-3);
    // Master 的多指组合本身允许跨轨；这里的“跨手型”只约束 0-2 / 1-3 这类两键组合。
    if (config.difficulty === 'master' &&
        (moment.fingers !== 2 || moment.held.length > 0 || moment.fresh.length !== 2)) continue;
    if (!isCrossShape(moment.lanes, laneCountOf(ctx.config))) continue;
    const bar = Math.floor((time - ctx.phase) / barLength);
    const section = sectionLabel(ctx, bar);
    const window = Math.floor(bar / config.crossShapeWindowBars);
    const allowed =
      config.allowCrossShape &&
      (config.crossShapeSections as readonly string[]).includes(section) &&
      (crossWindows.get(window) ?? 0) < config.crossShapePerWindowMax;
    if (allowed) {
      crossWindows.set(window, (crossWindows.get(window) ?? 0) + 1);
      crossBySection[section]++;
      continue;
    }
    const candidates = notes.filter(
      (note) =>
        Math.abs(note.time - time) < 1e-3 &&
        note.type !== 'hold' &&
        moment.fresh.includes(note.lane),
    );
    const target = candidates.find((note) => note.type === 'tap') ?? candidates[0];
    if (!target) continue;
    if (target.type === 'chord') {
      dropped += downgradeChordGroup(notes, target.chordId);
    } else {
      const at = notes.indexOf(target);
      if (at >= 0) {
        notes.splice(at, 1);
        dropped++;
      }
    }
  }

  // 四键 Chord 比例上限：超限的整组降级为三键 / 双押，由后续指法过滤原子收口
  let quadGroups = 0;
  const totalGroups = new Map<string, ChartNote[]>();
  for (const note of notes) {
    if (note.type !== 'chord') continue;
    const list = totalGroups.get(note.chordId) ?? [];
    list.push(note);
    totalGroups.set(note.chordId, list);
  }
  const quadLimit = Math.min(
    config.quadChordMax,
    Math.floor(totalGroups.size * config.quadChordRatioMax),
  );
  for (const [id, members] of totalGroups) {
    if (new Set(members.map((m) => m.lane)).size < 4) continue;
    if (quadGroups < quadLimit) {
      quadGroups++;
      continue;
    }
    dropped += downgradeChordGroup(notes, id);
  }

  const barDensity = new Map<number, number>();
  for (const note of notes) {
    const bar = Math.floor((note.time - ctx.phase) / barLength);
    barDensity.set(bar, (barDensity.get(bar) ?? 0) + 1);
  }
  const barValues = [...barDensity.values()];
  let fullBarPairs = 0;
  for (let bar = 0; bar < Math.max(0, barDensity.size - 1); bar++) {
    if ((barDensity.get(bar) ?? 0) >= config.maxPerBar && (barDensity.get(bar + 1) ?? 0) >= config.maxPerBar) {
      fullBarPairs++;
    }
  }
  const sectionBuckets: Record<SectionLabel, { sum: number; count: number }> = {
    verse: { sum: 0, count: 0 },
    build: { sum: 0, count: 0 },
    drop: { sum: 0, count: 0 },
    outro: { sum: 0, count: 0 },
  };
  for (const [bar, count] of barDensity) {
    const bucket = sectionBuckets[sectionLabel(ctx, bar)];
    bucket.sum += count;
    bucket.count++;
  }
  const finalGroups = new Set(
    notes.filter((n) => n.type === 'chord').map((n) => n.chordId),
  ).size;
  return {
    dropped,
    stats: {
      barDensity: barValues,
      fullBarPairs,
      crossShapeCount: crossWindows.size,
      crossShapeBySection: crossBySection,
      quadChordRatio: finalGroups ? quadGroups / finalGroups : 0,
      sectionDensity: {
        verse: sectionBuckets.verse.count ? sectionBuckets.verse.sum / sectionBuckets.verse.count : 0,
        build: sectionBuckets.build.count ? sectionBuckets.build.sum / sectionBuckets.build.count : 0,
        drop: sectionBuckets.drop.count ? sectionBuckets.drop.sum / sectionBuckets.drop.count : 0,
        outro: sectionBuckets.outro.count ? sectionBuckets.outro.sum / sectionBuckets.outro.count : 0,
      },
      gapSlots: ctx.reservedGapSlots.size,
    },
  };
}

/** 按 chordId 聚合 Chord 组，保证后续多指约束都是整组原子操作。 */
function groupChordNotes(notes: readonly ChartNote[]): Map<string, ChordNote[]> {
  const groups = new Map<string, ChordNote[]>();
  for (const note of notes) {
    if (note.type !== 'chord') continue;
    const chord: ChordNote = note;
    const id = chord.chordId || `c${Math.round(chord.time * 1000)}`;
    const list = groups.get(id) ?? [];
    list.push(chord);
    groups.set(id, list);
  }
  return groups;
}

/** 全曲最强 chorus 段；没有 chorus 时退化为能量最高的一小节及其邻轨。 */
function masterClimaxBars(ctx: BuildContext): Set<number> {
  const sections = [...(ctx.sectionPlan?.sections ?? [])]
    .filter((section) => section.label === 'chorus' && section.endBar > section.startBar)
    .sort((a, b) => b.avgEnergy - a.avgEnergy || b.avgDensity - a.avgDensity);
  const bars = new Set<number>();
  if (sections[0]) {
    for (let bar = sections[0].startBar; bar < sections[0].endBar; bar++) bars.add(bar);
    return bars;
  }
  const ranked = [...ctx.barEnergy.entries()]
    .filter(([bar]) => sectionLabel(ctx, bar) === 'drop')
    .sort((a, b) => b[1] - a[1]);
  if (ranked[0]) bars.add(ranked[0][0]);
  return bars;
}

/** 把 Chord 组原子收窄到指定尺寸，多余成员原轨落回 Tap，不产生缺轨组。 */
function setChordGroupSize(notes: ChartNote[], members: readonly ChordNote[], size: number): number {
  const sorted = [...members].sort((a, b) => a.lane - b.lane);
  const keep = sorted.slice(0, Math.max(2, Math.min(size, sorted.length)));
  const id = sorted[0].chordId || `c${Math.round(sorted[0].time * 1000)}`;
  let downgraded = 0;
  for (const member of sorted) {
    const index = notes.indexOf(member);
    if (index < 0) continue;
    if (keep.includes(member)) {
      notes[index] = makeNote({
        time: member.time,
        lane: member.lane,
        color: member.color,
        accent: member.accent,
        beat: member.beat,
        type: 'chord',
        chordId: id,
        chordSize: keep.length,
        reason: `${member.reason ?? ''} master_size`.trim(),
      });
    } else {
      notes[index] = toTap(member);
      downgraded++;
    }
  }
  return downgraded;
}

/**
 * Master 多指硬性要求：在不改判定 / 音效 / 轨数的前提下，把现有 Chord 组原子升级到三/四/五键，
 * 并限制四/五/六键全局配额、五键以上只在最强高潮且前后隔离。双指档只统计并告警，不强行升级。
 */
function applyMasterPostRules(
  notes: ChartNote[],
  ctx: BuildContext,
  fingerCfg: FingerConfig,
  npmMaxNotes: number,
): { dropped: number; downgraded: number; stats: MasterStats } {
  const config = ctx.config;
  const barLength = ctx.period * 4;
  const laneCount = laneCountOf(config);
  const whitelist = fingerCfg.whitelist ?? whitelistFor(config);
  const preset = getFingerPreset(fingerCfg.difficulty, laneCount);
  const concurrentLimit = fingerCfg.maxConcurrent ?? preset.maxConcurrent;
  const climaxBars = masterClimaxBars(ctx);
  const warnings: string[] = [];
  let dropped = 0;
  let downgraded = 0;

  const barOf = (time: number): number => Math.floor((time - ctx.phase) / barLength);
  const scoreOf = new Map<number, number>();
  for (const candidate of ctx.data.candidates ?? []) {
    scoreOf.set(Math.round(candidate.time * 1000), candidate.score);
  }
  const scoreOfGroup = (members: readonly ChartNote[]): number =>
    scoreOf.get(Math.round(members[0].time * 1000)) ?? (members[0].accent ? 0.55 : 0.25);

  // 五键及以上必须落在最强高潮，且相邻小节不能有同等级 Chord。
  const highTierByBar = new Map<number, number>();
  for (const [, members] of groupChordNotes(notes)) {
    const size = new Set(members.map((member) => member.lane)).size;
    if (size < 5) continue;
    const bar = barOf(members[0].time);
    const isolated = [-MASTER_RULES.highTierIsolationBars, 0, MASTER_RULES.highTierIsolationBars]
      .every((delta) => !highTierByBar.has(bar + delta));
    if ((!MASTER_RULES.highTierClimaxOnly || climaxBars.has(bar)) && isolated) {
      highTierByBar.set(bar, size);
      continue;
    }
    downgraded += setChordGroupSize(notes, members, 4);
    warnings.push(`Master 五键及以上 Chord 只允许最强高潮且前后 ${MASTER_RULES.highTierIsolationBars} 小节隔离，已原子降级`);
  }

  const groups = () => groupChordNotes(notes);
  const sizeOf = (members: readonly ChartNote[]): number =>
    new Set(members.map((member) => member.lane)).size;
  const countsOf = () => {
    let triplePlus = 0;
    let quadPlus = 0;
    let quint = 0;
    let sext = 0;
    for (const members of groups().values()) {
      const size = sizeOf(members);
      if (size >= 3) triplePlus++;
      if (size >= 4) quadPlus++;
      if (size === 5) quint++;
      if (size >= 6) sext++;
    }
    return { triplePlus, quadPlus, quint, sext };
  };

  const canUpgrade = (members: readonly ChartNote[], targetSize: number): boolean => {
    const time = members[0].time;
    const used = new Set(
      notes.filter((note) => Math.abs(note.time - time) < 1e-3).map((note) => note.lane),
    );
    const held = new Set(
      notes
        .filter((note): note is HoldNote => note.type === 'hold' &&
          time >= note.headTime - 1e-6 && time <= note.tailTime + 1e-6)
        .map((note) => note.lane),
    );
    const additions = targetSize - sizeOf(members);
    if (additions <= 0) return true;
    const bar = barOf(time);
    const barCount = notes.filter((note) => barOf(note.time) === bar).length;
    // 多指升级只受真实小节硬上限约束，不受调度目标 cap 限制（cap 是权重预算，不是硬边界）。
    if (barCount + additions > config.maxPerBar) return false;
    const chordNotes = [...groups().values()].reduce((sum, list) => sum + list.length, 0);
    if (chordNotes + additions > Math.floor((notes.length + additions) * config.chordRatioMax)) return false;
    if (notes.length + additions > npmMaxNotes) return false;
    const free = laneRange(laneCount).filter((lane) => !used.has(lane) && !held.has(lane));
    const base = [...new Set(members.map((member) => member.lane))].sort((a, b) => a - b);
    const combos: number[][] = [];
    const walk = (start: number, picked: number[]): void => {
      if (picked.length === additions) {
        combos.push([...picked]);
        return;
      }
      for (let i = start; i < free.length; i++) {
        picked.push(free[i]);
        walk(i + 1, picked);
        picked.pop();
      }
    };
    walk(0, []);
    combos.sort((a, b) => {
      const rank = (combo: number[]): number =>
        combo.reduce((sum, lane) => sum + sectionLaneBonus(ctx, time, lane), 0) -
        combo.reduce((sum, lane, i) => sum + (i > 0 ? combo[i - 1] - lane : 0), 0) * 0.01;
      return rank(b) - rank(a);
    });
    return combos.some((combo) => {
      const lanes = [...base, ...combo].sort((a, b) => a - b);
      // 同刻 Hold 也占轨，必须把 held 并入手型检查，避免生成后尾部边界出现违规组合。
      const all = [...new Set([...lanes, ...held])].sort((a, b) => a - b);
      return lanes.length <= preset.maxChordSize && all.length <= concurrentLimit &&
        isAllowedShape(all, preset, fingerCfg.handShapeConstraint, whitelist);
    });
  };

  const upgrade = (members: readonly ChordNote[], targetSize: number): boolean => {
    if (!canUpgrade(members, targetSize)) return false;
    const time = members[0].time;
    const used = new Set(
      notes.filter((note) => Math.abs(note.time - time) < 1e-3).map((note) => note.lane),
    );
    const held = new Set(
      notes
        .filter((note): note is HoldNote => note.type === 'hold' &&
          time >= note.headTime - 1e-6 && time <= note.tailTime + 1e-6)
        .map((note) => note.lane),
    );
    const base = [...new Set(members.map((member) => member.lane))].sort((a, b) => a - b);
    const free = laneRange(laneCount).filter((lane) => !used.has(lane) && !held.has(lane));
    const additions = targetSize - base.length;
    const combos: number[][] = [];
    const walk = (start: number, picked: number[]): void => {
      if (picked.length === additions) {
        combos.push([...picked]);
        return;
      }
      for (let i = start; i < free.length; i++) {
        picked.push(free[i]);
        walk(i + 1, picked);
        picked.pop();
      }
    };
    walk(0, []);
    combos.sort((a, b) => {
      const rank = (combo: number[]): number =>
        combo.reduce((sum, lane) => sum + sectionLaneBonus(ctx, time, lane), 0);
      return rank(b) - rank(a);
    });
    const pickedCombo = combos.find((combo) => {
      const lanes = [...base, ...combo].sort((a, b) => a - b);
      const all = [...new Set([...lanes, ...held])].sort((a, b) => a - b);
      return lanes.length <= preset.maxChordSize && all.length <= concurrentLimit &&
        isAllowedShape(all, preset, fingerCfg.handShapeConstraint, whitelist);
    });
    if (!pickedCombo) return false;
    const lanes = [...base, ...pickedCombo].sort((a, b) => a - b);
    const id = members[0].chordId || `c${Math.round(time * 1000)}`;
    for (const member of members) {
      const index = notes.indexOf(member);
      if (index >= 0) notes.splice(index, 1);
    }
    for (const lane of lanes) {
      const source = members.find((member) => member.lane === lane) ?? members[0];
      notes.push(makeNote({
        time,
        lane,
        color: LANE_COLORS[lane],
        accent: source.accent,
        beat: source.beat,
        type: 'chord',
        chordId: id,
        chordSize: lanes.length,
        reason: `${source.reason ?? ''} master_multi`.trim(),
      }));
    }
    downgraded += additions;
    return true;
  };

  if (fingerCfg.difficulty === 'two' || concurrentLimit < 3) {
    warnings.push(MASTER_RULES.twoFingerNotice);
  } else {
    const sortedGroups = () => [...groups().values()]
      .filter((members) => sizeOf(members) >= 2 && sizeOf(members) < 5)
      .sort((a, b) =>
        scoreOfGroup(b) - scoreOfGroup(a) ||
        Number(climaxBars.has(barOf(b[0].time))) - Number(climaxBars.has(barOf(a[0].time))) ||
        a[0].time - b[0].time);

    // 先把四键及以上补到硬下限；每次升级都会计入三键及以上比例。
    let counts = countsOf();
    for (const members of sortedGroups()) {
      if (counts.quadPlus >= MASTER_RULES.quadPlusMin) break;
      const size = sizeOf(members);
      if (size >= 4) continue;
      const target = Math.min(4, MASTER_RULES.maxChordsBySize[4] > counts.quadPlus ? 4 : size);
      if (target > size) upgrade(members, target);
      counts = countsOf();
    }

    // 再把三键及以上比例补到 40%。
    const [minRatio, maxRatio] = MASTER_RULES.triplePlusRatio;
    const totalGroups = groups().size;
    const minTriple = Math.ceil(totalGroups * minRatio);
    const maxTriple = Math.floor(totalGroups * maxRatio + 1e-9);
    counts = countsOf();
    for (const members of sortedGroups()) {
      if (counts.triplePlus >= minTriple) break;
      if (sizeOf(members) >= 3) continue;
      if (upgrade(members, 3)) counts = countsOf();
    }
    // 超过 60% 时把多余的三键组原子降回双押，保持包络不失真。
    counts = countsOf();
    for (const members of [...groups().values()]
      .filter((list) => sizeOf(list) === 3)
      .sort((a, b) => scoreOfGroup(a) - scoreOfGroup(b))) {
      if (counts.triplePlus <= maxTriple) break;
      if (counts.quadPlus > MASTER_RULES.quadPlusMin && sizeOf(members) === 3 &&
          counts.triplePlus - 1 >= MASTER_RULES.quadPlusMin) {
        downgraded += setChordGroupSize(notes, members, 2);
        counts = countsOf();
      }
    }

    // 五键 Chord 只在最强高潮尝试少量出现，六键只封顶不主动生成。
    counts = countsOf();
    const quintRoom = MASTER_RULES.maxChordsBySize[5] - counts.quint;
    if (quintRoom > 0 && climaxBars.size > 0) {
      for (const members of sortedGroups()
        .filter((list) => sizeOf(list) === 4 && climaxBars.has(barOf(list[0].time)))) {
        if (counts.quint >= MASTER_RULES.maxChordsBySize[5]) break;
        const bar = barOf(members[0].time);
        const isolated = [-MASTER_RULES.highTierIsolationBars, MASTER_RULES.highTierIsolationBars]
          .every((delta) => !highTierByBar.has(bar + delta));
        if (!isolated) continue;
        if (upgrade(members, 5)) {
          highTierByBar.set(bar, 5);
          counts = countsOf();
        }
      }
    }

    counts = countsOf();
    if (counts.triplePlus < minTriple) {
      warnings.push(`Master 三键及以上 Chord ${counts.triplePlus}/${totalGroups}，低于 ${(minRatio * 100).toFixed(0)}% 硬下限（指法上限 / 小节容量 / NPM 封顶）`);
    }
    if (counts.triplePlus > maxTriple) {
      warnings.push(`Master 三键及以上 Chord ${counts.triplePlus}/${totalGroups}，高于 ${(maxRatio * 100).toFixed(0)}% 上限`);
    }
    if (counts.quadPlus < MASTER_RULES.quadPlusMin) {
      warnings.push(`Master 四键及以上 Chord ${counts.quadPlus} 次，低于 ${MASTER_RULES.quadPlusMin} 次硬下限`);
    }
  }

  // 多指升级会增加 note 总数，可能把 Hold 比例压到 25% 以下；这里用 Master 自身的手数上限
  // 再补一条 Hold（原 Tap 原子替换，不增删音符），仍不满足时只警告、不吞掉高分 Tap。
  const unit = ctx.period / config.holdGridDivisions;
  const guard = config.holdGuardMs / 1000;
  const promoteHold = (): boolean => {
    if (notes.length === 0) return false;
    const holdCount = notes.filter((note) => note.type === 'hold').length;
    if (holdCount / notes.length >= config.holdRatioMin - 1e-9) return false;
    const taps = notes
      .filter((note): note is TapNote => note.type === 'tap')
      .sort((a, b) => Number(b.accent) - Number(a.accent) || a.time - b.time);
    for (const tap of taps) {
      const duration = quantizeDuration(
        Math.min(
          config.holdMaxDuration,
          ctx.data.duration - tap.time - 0.05,
          maxDurationBeforeSilence(tap.time, ctx.silence),
          maxDurationBeforeSectionEnd(ctx, tap.time),
        ),
        unit,
      );
      if (duration < config.holdMinDuration) continue;
      const headTime = Math.round(tap.time * 1000) / 1000;
      const tailTime = Math.round((headTime + duration) * 1000) / 1000;
      const occupied = notes.some((other) => other !== tap && other.lane === tap.lane &&
        other.time > headTime - guard && other.time < tailTime + guard);
      if (occupied) continue;
      const index = notes.indexOf(tap);
      if (index < 0) continue;
      const hold = makeNote({
        time: headTime, lane: tap.lane, color: tap.color, accent: tap.accent,
        beat: tap.beat, type: 'hold', headTime, duration, tailTime,
        reason: 'master_hold_ratio',
      });
      const probe = [...notes];
      probe[index] = hold;
      const sampleTimes = [headTime, tailTime];
      const shapeOk = sampleTimes.every((time) => {
        const moment = requiredFingers(probe, time, 1e-6);
        return moment.fingers <= concurrentLimit &&
          isAllowedShape(moment.lanes, preset, fingerCfg.handShapeConstraint, whitelist);
      });
      if (!shapeOk) continue;
      notes[index] = hold;
      return true;
    }
    return false;
  };
  for (let attempt = 0; attempt < 8 && promoteHold(); attempt++) { /* 逐条补齐 Hold 下限 */ }

  // 两键跨手型（0-2 / 1-3 这类）只允许 build / drop；违规时刻原子降级，不改写多指组合。
  const crossShapeBySection: MasterStats['crossShapeBySection'] = {
    verse: 0, build: 0, drop: 0, outro: 0,
  };
  const stamps = new Set<number>();
  for (const note of notes) {
    stamps.add(Math.round(note.time * 1000));
    if (note.type === 'hold') stamps.add(Math.round(note.tailTime * 1000));
  }
  for (const stamp of [...stamps].sort((a, b) => a - b)) {
    const time = stamp / 1000;
    const moment = requiredFingers(notes, time, 1e-3);
    if (moment.fingers !== 2 || moment.held.length > 0 || moment.fresh.length !== 2 ||
        !isCrossShape(moment.lanes, laneCount)) continue;
    const bucket = sectionLabel(ctx, barOf(time));
    if (!MASTER_RULES.crossShapeSections.includes(bucket as 'build' | 'drop')) {
      const atTime = notes.filter((note) =>
        Math.abs(note.time - time) < 1e-3 && note.type !== 'hold');
      const target = atTime.find((note) => note.type === 'tap') ?? atTime[0];
      if (target) {
        if (target.type === 'chord') {
          downgraded += downgradeChordGroup(notes, target.chordId);
        } else {
          const index = notes.indexOf(target);
          if (index >= 0) {
            notes.splice(index, 1);
            dropped++;
          }
        }
        warnings.push(`Master 跨手型两键组合出现在 ${bucket}，仅允许 build/drop，已原子降级`);
        continue;
      }
    }
    crossShapeBySection[bucket]++;
  }

  const finalGroups = groups();
  const finalCounts = countsOf();
  const totalGroups = finalGroups.size;
  const barDensity = new Map<number, number>();
  for (const note of notes) {
    const bar = barOf(note.time);
    barDensity.set(bar, (barDensity.get(bar) ?? 0) + 1);
  }
  let fullBarPairs = 0;
  for (let bar = 0; bar + 1 < Math.max(0, Math.ceil(ctx.data.duration / barLength)); bar++) {
    if ((barDensity.get(bar) ?? 0) >= config.maxPerBar &&
        (barDensity.get(bar + 1) ?? 0) >= config.maxPerBar) fullBarPairs++;
  }
  const highTierClimaxOnly = [...highTierByBar.keys()].every((bar) => climaxBars.has(bar));

  return {
    dropped,
    downgraded,
    stats: {
      triplePlusGroups: finalCounts.triplePlus,
      triplePlusRatio: totalGroups ? finalCounts.triplePlus / totalGroups : 0,
      quadPlusGroups: finalCounts.quadPlus,
      quintGroups: finalCounts.quint,
      sextGroups: finalCounts.sext,
      highTierClimaxOnly,
      fullBarPairs,
      gapSlots: ctx.reservedGapSlots.size,
      crossShapeBySection,
      climaxBars: [...climaxBars].sort((a, b) => a - b),
      warnings: [...new Set(warnings)],
    },
  };
}

/** 硬性约束过滤：间隔 / Chord 组合与冷却 / Hold 头尾与重叠 / 比例上限 */
function enforceConstraints(input: ChartNote[], ctx: BuildContext): { notes: ChartNote[]; stats: ChartStats } {
  const config = ctx.config;
  const log: string[] = [];
  let dropped = 0;
  let downgraded = 0;
  const minGap = config.minGapMs / 1000;
  const guard = config.holdGuardMs / 1000;
  const cooldown = config.chordCooldownMs / 1000;
  const unit = ctx.period / config.holdGridDivisions;
  const barLength = ctx.period * 4;
  let notes = [...input];
  let expertStats: ExpertStats | undefined;
  const maxChordNotes = Math.floor((notes.length * config.chordRatioMax) / 2) * 2;

  // 1) 按时间分组，逐组过滤
  const groups: ChartNote[][] = [];
  for (const note of [...notes].sort((a, b) => a.time - b.time || a.lane - b.lane)) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(last[0].time - note.time) < 1e-3) last.push(note);
    else groups.push([note]);
  }

  const kept: ChartNote[] = [];
  const fingerOptions = () => {
    const groupCount = new Set(kept.filter((n) => n.type === 'chord').map((n) => n.chordId)).size;
    const laneCount = laneCountOf(config);
    const quadLimit = config.difficulty === 'expert'
      ? Math.min(config.quadChordMax, Math.floor(groupCount * config.quadChordRatioMax))
      : config.quadChordMax;
    // 6 轨按谱面难度重新定义常规手数与 Chord 例外配额；4 轨保留既有行为
    const sixLaneRaw = laneCount === 6 ? {
      easy: { maxConcurrent: 2, maxChordSize: 2, triplePer8BarsMax: 0, quadPer4BarsMax: 0, quintPerSongMax: 0 },
      normal: { maxConcurrent: 2, maxChordSize: 3, triplePer8BarsMax: 2, quadPer4BarsMax: 0, quintPerSongMax: 0 },
      hard: { maxConcurrent: 3, maxChordSize: 4, triplePer8BarsMax: 4, quadPer4BarsMax: 1, quintPerSongMax: 0 },
      expert: { maxConcurrent: 3, maxChordSize: 5, triplePer8BarsMax: 4, quadPer4BarsMax: 1, quintPerSongMax: 3 },
      master: { maxConcurrent: 5, maxChordSize: 5, triplePer8BarsMax: 5, quadPer4BarsMax: 2, quintPerSongMax: MASTER_RULES.maxChordsBySize[5] },
    }[config.difficulty] : null;
    // 指法上限是最高优先级硬约束，只由玩家选项决定：双指 ≤2 / 标准 ≤3 / 多指 ≤5。
    // 谱面难度不再覆盖 maxConcurrent；Master 的多指硬性要求只通过警告表达，不静默改选项。
    const fingerPreset = getFingerPreset(config.fingerDifficulty, laneCount);
    const effectiveCap = Math.min(fingerPreset.maxConcurrent, MAX_MASTER_FINGERS, laneCount);
    return {
      difficulty: config.fingerDifficulty,
      handShapeConstraint: config.handShapeConstraint,
      whitelist: whitelistFor(config),
      laneCount,
      quadMax: quadLimit,
      quadClimaxOnly: config.quadClimaxOnly,
      ...(sixLaneRaw ?? {}),
      maxConcurrent: effectiveCap,
    };
  };
  const gateEnv = {
    phase: ctx.phase, period: ctx.period, duration: ctx.data.duration,
  };
  const gateTotals = { iterations: 0, dropped: 0, downgraded: 0, conflicts: 0 };
  const traceFinger = (stage: string): void => {
    const trace = (globalThis as unknown as { __GR_FINGER_STAGE_TRACE?: unknown[] }).__GR_FINGER_STAGE_TRACE;
    if (!Array.isArray(trace)) return;
    const report = scanFingerConflicts(kept, fingerOptions());
    const shapeCfg = fingerOptions();
    const shapePreset = getFingerPreset(shapeCfg.difficulty, shapeCfg.laneCount ?? config.laneCount);
    const forbidden = buildFingerTimeline(kept).filter((moment) =>
      moment.fingers > 1 && !isAllowedShape(
        moment.lanes, shapePreset, shapeCfg.handShapeConstraint, shapeCfg.whitelist,
      )).length;
    trace.push({
      stage, notes: kept.length,
      chords: kept.filter((n) => n.type === 'chord').length,
      holds: kept.filter((n) => n.type === 'hold').length,
      total: report.total, forbidden,
      counts: report.counts, primaryCounts: report.primaryCounts,
      causeCounts: report.causeCounts, primaryCauseCounts: report.primaryCauseCounts,
      samples: report.conflicts.slice(0, 4),
    });
  };
  /**
   * 所有后置插入 / 降级 / 段落修正统一走这里。闸门是唯一指法出口：
   * 统一扫描 → 原子降级 → 最多 3 轮；未收敛直接拒绝输出，不允许绕过。
   */
  const runFingerGate = (stage: string) => {
    const gate = enforceFingerGate(kept, fingerOptions(), gateEnv);
    kept.length = 0;
    kept.push(...gate.notes);
    dropped += gate.dropped;
    downgraded += gate.downgraded;
    gateTotals.iterations += gate.iterations;
    gateTotals.dropped += gate.dropped;
    gateTotals.downgraded += gate.downgraded;
    gateTotals.conflicts += gate.report.total;
    const stageTrace = (globalThis as unknown as { __GR_FINGER_STAGE_TRACE?: unknown[] }).__GR_FINGER_STAGE_TRACE;
    if (Array.isArray(stageTrace)) {
      stageTrace.push({
        stage: `gate:${stage}`, notes: kept.length, total: gate.report.total,
        overlaps: gate.report.holdLaneOverlaps.length, iterations: gate.iterations,
        dropped: gate.dropped, downgraded: gate.downgraded, ok: gate.ok,
      });
    }
    log.push(...gate.log);
    if (!gate.ok) {
      throw new Error(
        `生成冲突，请重试或调整设置：${stage}指法闸门未收敛 ` +
        `(${gate.report.total} 个时刻手数超限 / ${gate.report.holdLaneOverlaps.length} 处 Hold 同轨重叠，` +
        `成因 ${JSON.stringify(gate.report.causeCounts)})`,
      );
    }
    return gate;
  };
  let lastTime = -Infinity;
  let lastChordTime = -Infinity;
  const chordBarCounts = new Map<number, number>();
  const chordWindowCounts = new Map<number, number>();
  let chordNotes = 0;

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
    const group = groups[groupIndex];
    let time = group[0].time;
    if (time - lastTime > 1e-6 && time - lastTime < minGap - 1e-6) {
      // 调度阶段已按高分优先占位；这里只处理升级 / 补拍引入的残余冲突。
      // 先尝试整体后移到 lastTime + minGap（降级保留），失败时才丢弃。
      const shifted = Math.round((lastTime + minGap) * 1000) / 1000;
      const nextGroupTime = groups[groupIndex + 1]?.[0]?.time ?? Infinity;
      const canShift =
        !group.some((note) => note.type === 'hold') &&
        shifted >= time - 1e-6 &&
        shifted < time + minGap &&
        shifted < nextGroupTime - minGap + 1e-6 &&
        isTimeAllowed(shifted, ctx.silence);
      if (canShift) {
        for (const note of group) {
          note.time = shifted;
          if (note.type === 'tap') note.beat = Math.round(shifted / ctx.period);
        }
        time = shifted;
        downgraded++;
        log.push(`downgrade@${group[0].time.toFixed(2)} minGap_shift`);
      } else {
        dropped += group.length;
        log.push(`drop@${time.toFixed(2)} minGap_guard`);
        continue;
      }
    }
    const bar = Math.floor((time - ctx.phase) / barLength);
    let members = group.slice();

    if (members.some((n) => n.type === 'chord')) {
      // Chord 必须不同轨
      const seen = new Set<number>();
      const deduped: ChartNote[] = [];
      for (const member of members) {
        if (member.type === 'chord' && seen.has(member.lane)) {
          dropped++;
          log.push(`drop@${time.toFixed(2)} chord_same_lane`);
          continue;
        }
        if (member.type === 'chord') seen.add(member.lane);
        deduped.push(member);
      }
      members = deduped;
      const lanes = new Set(members.filter((n) => n.type === 'chord').map((n) => n.lane));
      // 与 topUpChords / validateChart 使用同一窗口口径（绝对时间，不减 phase）
      const window = Math.floor(time / (barLength * config.chordWindowBars));
      // 指法超限时先降级：逐次去掉最外侧轨道（四键 0-1-2-3 → 0-1-2 / 1-2-3），
      // 只有降级后仍不满足配额 / 冷却 / 比例，才整组降为独立 Tap。
      const maxChordSize = Math.min(
        Math.max(...config.chordSizes),
        fingerOptions().maxConcurrent ?? config.maxPerBar,
      );
      if (lanes.size > maxChordSize && maxChordSize >= 2) {
        let ordered = [...lanes].sort((a, b) => a - b);
        while (ordered.length > maxChordSize) {
          const leftSpan = ordered[ordered.length - 1] - ordered[1];
          const rightSpan = ordered[ordered.length - 2] - ordered[0];
          if (leftSpan <= rightSpan) ordered = ordered.slice(1);
          else ordered = ordered.slice(0, -1);
        }
        const keepLanes = new Set(ordered);
        members = members.filter((n) => n.type !== 'chord' || keepLanes.has(n.lane));
        downgraded += lanes.size - keepLanes.size;
        log.push(`downgrade@${time.toFixed(2)} chord_outer_lanes ${lanes.size}->${keepLanes.size}`);
      }
      const keptLanes = new Set(members.filter((n) => n.type === 'chord').map((n) => n.lane));
      const allowed =
        keptLanes.size >= 2 &&
        keptLanes.size <= Math.max(...config.chordSizes) &&
        time - lastChordTime >= cooldown - 1e-6 &&
        (chordBarCounts.get(bar) ?? 0) < config.chordPerBarMax &&
        (chordWindowCounts.get(window) ?? 0) <
          config.chordPerWindowMax + (ctx.sectionPlan?.barLabels?.[bar] === 'chorus' ? 1 : 0) &&
        chordNotes + keptLanes.size <= maxChordNotes;
      if (!allowed) {
        members = members.map(toTap);
        downgraded += keptLanes.size;
        log.push(`downgrade@${time.toFixed(2)} chord_constraint`);
      } else {
        const id = `c${Math.round(time * 1000)}`;
        for (const member of members) {
          if (member.type === 'chord') {
            member.chordId = id;
            member.chordSize = keptLanes.size;
          }
        }
        chordNotes += keptLanes.size;
        chordBarCounts.set(bar, (chordBarCounts.get(bar) ?? 0) + 1);
        chordWindowCounts.set(window, (chordWindowCounts.get(window) ?? 0) + 1);
        lastChordTime = time;
      }
    }

    let barCount = kept.filter(
      (n) => Math.floor((n.time - ctx.phase) / barLength) === bar,
    ).length;
    let room = barCapFor(ctx, bar) - barCount;
    // Hold 是原子长条，小节已满时让同小节的单键 Tap 让位，而不是把 Hold 丢掉
    const incomingHolds = members.filter((n) => n.type === 'hold').length;
    if (room < incomingHolds) {
      const evictable = kept
        .filter((n) => n.type === 'tap' && Math.floor((n.time - ctx.phase) / barLength) === bar)
        .sort((a, b) => b.time - a.time);
      for (const tap of evictable.slice(0, incomingHolds - room)) {
        const at = kept.indexOf(tap);
        if (at < 0) continue;
        kept.splice(at, 1);
        dropped++;
        barCount--;
        room++;
        log.push(`drop@${tap.time.toFixed(2)} maxPerBar_yield_hold`);
      }
    }
    if (members.length > room) {
      // 小节已满时优先保留 Hold 原子，其次完整 Chord 组，最后才是单键 Tap
      const priority = (note: ChartNote): number =>
        note.type === 'hold' ? 0 : note.type === 'chord' ? 1 : 2;
      members = [...members].sort((a, b) => priority(a) - priority(b) || a.lane - b.lane);
      dropped += members.length - room;
      log.push(`drop@${time.toFixed(2)} maxPerBar`);
      members = members.slice(0, Math.max(0, room));
      // Chord 不能缺轨：被切断的组整组降级为 Tap，而不是留下残缺双押
      const survivors = new Set(members);
      const cutGroups = new Set(
        members.filter((n) => n.type === 'chord').map((n) => n.chordId),
      );
      for (const id of cutGroups) {
        const full = group.filter((n) => n.type === 'chord' && n.chordId === id);
        if (full.every((n) => survivors.has(n))) continue;
        for (const member of full) {
          const at = members.indexOf(member);
          if (at >= 0) members[at] = toTap(member);
        }
      }
    }
    if (members.length === 0) continue;
    kept.push(...members);
    lastTime = time;
  }

  dropped += applyTwoBarCap(kept, ctx);

  // 2) Hold 原子过滤：头 / 持续体 / 尾是一个整体，任何违规都删除整条 Hold
  const dropHold = (hold: HoldNote, reason: string): void => {
    const index = kept.indexOf(hold);
    if (index >= 0) kept.splice(index, 1);
    dropped++;
    log.push(`dropHold@${hold.time.toFixed(2)} ${reason} id=${hold.id || 'unassigned'}`);
  };

  const holds = kept
    .filter((n): n is HoldNote => n.type === 'hold')
    .sort((a, b) => a.time - b.time);
  for (const hold of holds) {
    // headTime / duration / tailTime 任一异常 → 整条丢弃，绝不生成孤立尾部
    if (
      !Number.isFinite(hold.headTime) || hold.headTime < 0 ||
      !Number.isFinite(hold.duration) || hold.duration <= 0 ||
      !Number.isFinite(hold.tailTime) || hold.tailTime <= hold.headTime ||
      Math.abs(hold.headTime - hold.time) > 1e-6
    ) {
      dropHold(hold, 'invalid_atom');
      continue;
    }

    // 只检查同轨冲突：其他轨道在 Hold 期间继续敲击是正常玩法。
    // 冲突时优先保留 Hold（原子长条），删掉同轨 Tap/Chord，而不是把整条 Hold 降级成 Tap。
    const findConflicts = (): ChartNote[] => kept.filter((other) => {
      if (other === hold || other.lane !== hold.lane) return false;
      const headTailClash =
        Math.abs(other.time - hold.headTime) < minGap - 1e-6 ||
        Math.abs(other.time - hold.tailTime) < minGap - 1e-6;
      const inside =
        other.time > hold.headTime - guard && other.time < hold.tailTime + guard;
      return headTailClash || inside;
    });
    let conflicting = findConflicts();
    if (conflicting.length > 0) {
      // 同轨 Tap / Chord 落在 Hold 内部时优先缩短 Hold，而不是删掉冲突 note 或整条 Hold。
      // 只有缩短后仍冲突（例如冲突正好在头部）才走后面的删除分支。
      const innerTaps = conflicting.filter(
        (other) => other.type !== 'hold' &&
          other.time > hold.headTime + guard + 1e-6 &&
          other.time < hold.tailTime - guard,
      );
      if (innerTaps.length > 0) {
        const earliest = Math.min(...innerTaps.map((other) => other.time));
        const shortened = quantizeDuration(earliest - guard - hold.headTime, unit);
        // 降级只能在难度允许的最短 Hold 之内缩短；否则保留原长并走后续换轨 / 删除分支
        if (shortened >= Math.max(unit, config.holdMinDuration) - 1e-6 &&
            shortened < hold.duration - 1e-6) {
          hold.duration = shortened;
          hold.tailTime = Math.round((hold.headTime + shortened) * 1000) / 1000;
          downgraded++;
          log.push(`downgrade@${hold.headTime.toFixed(2)} hold_shortened ${innerTaps.length}`);
          conflicting = findConflicts();
        }
      }
    }
    if (conflicting.length > 0) {
      // 同轨两条 Hold 重叠时保留先开始的，删掉后开始的
      if (conflicting.some((other) => other.type === 'hold' && other.time <= hold.time)) {
        dropHold(hold, 'head_tail_or_lane_conflict');
        continue;
      }
      // 此时 id 尚未统一分配（全为空串），必须按对象引用删除，不能按 id 删除
      const dropSet = new Set<ChartNote>(conflicting);
      // Chord 是成组 note，删一个成员必须整组删掉，避免留下单身 Chord
      for (const other of conflicting) {
        if (other.type !== 'chord') continue;
        for (const member of kept) {
          if (member.type === 'chord' && member.chordId === other.chordId) dropSet.add(member);
        }
      }
      for (let index = kept.length - 1; index >= 0; index--) {
        if (!dropSet.has(kept[index])) continue;
        const removed = kept.splice(index, 1)[0];
        dropped++;
        log.push(`drop@${removed.time.toFixed(2)} hold_lane_conflict`);
      }
    }

    const durationLimit = Math.min(
      config.holdMaxDuration,
      maxDurationBeforeSilence(hold.headTime, ctx.silence),
      maxDurationBeforeSectionEnd(ctx, hold.headTime),
    );
    if (hold.duration > durationLimit) {
      const capped = quantizeDuration(durationLimit, unit);
      if (capped <= 0) {
        dropHold(hold, 'duration_cap');
      } else {
        hold.duration = capped;
        hold.tailTime = Math.round((hold.headTime + capped) * 1000) / 1000;
      }
    }
  }

  topUpHolds(kept, ctx);
  topUpChords(kept, ctx);
  dropped += applyTwoBarCap(kept, ctx);

  let activeHoldCount = kept.filter((n) => n.type === 'hold').length;
  const maxHolds = Math.floor(kept.length * config.holdRatioMax);
  while (activeHoldCount > maxHolds) {
    const smallest = kept
      .filter((n): n is HoldNote => n.type === 'hold')
      .sort((a, b) => a.duration - b.duration)[0];
    if (!smallest) break;
    dropHold(smallest, 'hold_ratio');
    activeHoldCount--;
  }

  // 3) Chord 后同轨缓冲
  const chordTimes = new Set(
    kept.filter((n) => n.type === 'chord').map((n) => Math.round(n.time * 1000)),
  );
  for (const stamp of chordTimes) {
    const time = stamp / 1000;
    const lanes = new Set(
      kept.filter((n) => n.type === 'chord' && Math.abs(n.time - time) < 1e-3).map((n) => n.lane),
    );
    for (let i = kept.length - 1; i >= 0; i--) {
      const note = kept[i];
      const dt = note.time - time;
      if (dt > 1e-3 && dt < cooldown - 1e-6 && lanes.has(note.lane)) {
        kept.splice(i, 1);
        dropped++;
        log.push(`drop@${note.time.toFixed(2)} chord_lane_buffer`);
      }
    }
  }

  // 4) 指法难度过滤：按最坏情况（Hold 占满持续时间）限制同时所需手指数。
  // Chord 整组保留或降级，Hold 头是一个原子单位，绝不产生缺轨 Chord / 无头 Hold。
  const fingerResult = applyFingerFilter(
    kept,
    fingerOptions(),
    { phase: ctx.phase, period: ctx.period, duration: ctx.data.duration },
  );
  kept.length = 0;
  kept.push(...fingerResult.notes);
  dropped += fingerResult.dropped;
  downgraded += fingerResult.downgraded;
  log.push(...fingerResult.log);

  topUpChords(kept, ctx);
  // 补进来的 Chord 也必须再过一遍指法原子过滤，确保手数上限不被兜底逻辑破坏
  const finalFinger = applyFingerFilter(
    kept,
    fingerOptions(),
    { phase: ctx.phase, period: ctx.period, duration: ctx.data.duration },
  );
  kept.length = 0;
  kept.push(...finalFinger.notes);
  dropped += finalFinger.dropped;
  downgraded += finalFinger.downgraded;
  log.push(...finalFinger.log);

  // 4c) 指法过滤与兜底补拍后，按最终 note 数同时收口 Hold / Chord 比例：
  // 降级 Chord 会减少总数，删 Hold 又会抬高 Chord 比例，因此循环到两者同时达标。
  const enforceFinalRatios = (): void => {
    let ratioStable = false;
    while (!ratioStable && kept.length > 0) {
      ratioStable = true;
      let holdCount = kept.filter((n) => n.type === 'hold').length;
      while (kept.length > 0 && holdCount / kept.length > config.holdRatioMax + 1e-9) {
        const shortest = kept
          .filter((n): n is HoldNote => n.type === 'hold')
          .sort((a, b) => a.duration - b.duration)[0];
        if (!shortest) break;
        dropHold(shortest, 'final_hold_ratio');
        holdCount--;
        ratioStable = false;
      }
      // 下限不足时优先把 Tap 升级为 Hold（保留 note 数），只有放不下才删 Tap
      if (config.holdRatioMin > 0 && kept.length > 0 &&
          holdCount / kept.length < config.holdRatioMin - 1e-9) {
        const unit = ctx.period / config.holdGridDivisions;
        const guard = config.holdGuardMs / 1000;
        const fingerCfg = fingerOptions();
        const preset = getFingerPreset(fingerCfg.difficulty, fingerCfg.laneCount ?? config.laneCount);
        const shapeOk = (list: ChartNote[], time: number): boolean => {
          const moment = requiredFingers(list, time, 1e-6);
          return moment.fingers <= (fingerCfg.maxConcurrent ?? preset.maxConcurrent) &&
            isAllowedShape(moment.lanes, preset, fingerCfg.handShapeConstraint, fingerCfg.whitelist);
        };
        // 逐个 Tap 找可升级点：首个 Tap 放不下不代表后面都放不下，
        // 例如 Expert 53 notes 时 13 条 Hold 只差 1 条即可达标，不能被第一个冲突点卡住。
        const tapIndexes = kept
          .map((note, index) => (note.type === 'tap' ? index : -1))
          .filter((index) => index >= 0);
        for (const tapIndex of tapIndexes) {
          const tap = kept[tapIndex] as TapNote;
          const duration = quantizeDuration(
            Math.min(
              config.holdMaxDuration,
              ctx.data.duration - tap.time - 0.05,
              maxDurationBeforeSilence(tap.time, ctx.silence),
              maxDurationBeforeSectionEnd(ctx, tap.time),
            ),
            unit,
          );
          const headTime = Math.round(tap.time * 1000) / 1000;
          const tailTime = Math.round((headTime + duration) * 1000) / 1000;
          const occupied = kept.some((other) =>
            other !== tap && other.lane === tap.lane &&
            other.time > headTime - guard &&
            (other.time < tailTime + guard ||
              (other.type === 'hold' && other.time <= holdFingerEnd(other) + guard)),
          );
          // 时长不足 / 同轨占用时保留该 Tap，继续检查下一个候选，避免为了凑比例吞掉高分 onset。
          if (duration < config.holdMinDuration || occupied) continue;
          const hold = makeNote({
            time: headTime, lane: tap.lane, color: tap.color, accent: tap.accent,
            beat: tap.beat, type: 'hold', headTime, duration, tailTime,
            reason: 'ratio_top_up_final',
          });
          const probe = [...kept];
          probe[tapIndex] = hold;
          // 整条 Hold（含 tailTime + 尾判窗口）都用共享占用规则复核，
          // 不再漏检“Hold 未结束时又有新增键”的尾部边界。
          const sampleTimes = [headTime, tailTime, holdFingerEnd(hold), ...probe
            .map((n) => n.time).filter((time) => time > headTime && time < tailTime)];
          if (!sampleTimes.every((time) => shapeOk(probe, time))) continue;
          kept[tapIndex] = hold;
          holdCount++;
          ratioStable = false;
          break;
        }
      }
      const chordCount = kept.filter((n) => n.type === 'chord').length;
      const allowedChordNotes = Math.floor((kept.length * config.chordRatioMax) / 2) * 2;
      if (chordCount > allowedChordNotes) {
        const group = new Map<string, ChartNote[]>();
        for (const note of kept) {
          if (note.type !== 'chord') continue;
          const list = group.get(note.chordId) ?? [];
          list.push(note);
          group.set(note.chordId, list);
        }
        const target = [...group.values()].sort((a, b) => b.length - a.length)[0];
        if (target) {
          // Chord 仍是原子单位：整组退出 Chord 计数，但保留其中一个音符作为 Tap，
          // 避免为了压比例而整组删掉 3 个音符，同时不会产生非法手型的 Chord 子集。
          const survivor = target[0];
          const tap = makeNote({
            time: survivor.time,
            lane: survivor.lane,
            color: survivor.color,
            accent: survivor.accent,
            beat: survivor.beat,
            type: 'tap',
            reason: survivor.reason,
          });
          for (const member of target) {
            const index = kept.indexOf(member);
            if (index >= 0) kept.splice(index, 1);
          }
          kept.push(tap);
          dropped += target.length - 1;
          downgraded += target.length - 1;
          log.push(`downgrade@${survivor.time.toFixed(2)} final_chord_ratio`);
          ratioStable = false;
        }
      }
      // NPM 补拍会成批加入 Tap，可能把 Chord 比例压到下限以下；
      // 复用既有 topUpChords 原子升级，不在比例收口里新增另一套规则。
      const currentChords = kept.filter((n) => n.type === 'chord').length;
      if (kept.length > 0 && currentChords / kept.length < config.chordRatioMin - 1e-9) {
        if (topUpChords(kept, ctx) > 0) ratioStable = false;
      }
    }
  };
  enforceFinalRatios();

  // Chord 收口会成组降级，容易把总密度压到 NPM 目标以下；补 Tap 后再同步比例与手型
  if (kept.length < ctx.npmTargetNotes) {
    const npmPreset = NPM_CONFIG[config.difficulty];
    const topUpGrid = npmPreset.targetNpm >= 150
      ? Math.max(config.minGapMs / 1000, ctx.period / 8)
      : undefined;
    const added = topUpFinalTaps(kept, ctx, ctx.npmTargetNotes, fingerOptions(), topUpGrid);
    if (added > 0) {
      topUpHolds(kept, ctx);
      topUpChords(kept, ctx);
      const densityFinger = applyFingerFilter(
        kept,
        fingerOptions(),
        { phase: ctx.phase, period: ctx.period, duration: ctx.data.duration },
      );
      kept.length = 0;
      kept.push(...densityFinger.notes);
      dropped += densityFinger.dropped;
      downgraded += densityFinger.downgraded;
      log.push(...densityFinger.log);
      enforceFinalRatios();
    }
  }

  const expertResult = applyExpertPostRules(kept, ctx);
  dropped += expertResult.dropped;
  expertStats = expertResult.stats;

  // 4d) 比例收口与 Chord 降级可能改变手型（如合法三键降级后只剩跨指两键），
  // 最后再跑一次原子指法过滤，保证输出谱面的手型一定合法。
  const postFinger = applyFingerFilter(
    kept,
    fingerOptions(),
    { phase: ctx.phase, period: ctx.period, duration: ctx.data.duration },
  );
  kept.length = 0;
  kept.push(...postFinger.notes);
  dropped += postFinger.dropped;
  downgraded += postFinger.downgraded;
  log.push(...postFinger.log);
  // 指法过滤可能删掉仅有的 Chord：在最终比例收口前补齐下限，再原子过滤一次
  topUpChords(kept, ctx);
  const ratioFinger = applyFingerFilter(
    kept,
    fingerOptions(),
    { phase: ctx.phase, period: ctx.period, duration: ctx.data.duration },
  );
  kept.length = 0;
  kept.push(...ratioFinger.notes);
  dropped += ratioFinger.dropped;
  downgraded += ratioFinger.downgraded;
  log.push(...ratioFinger.log);
  enforceFinalRatios();

  // 最后再补一次 Tap：此时比例与跨手型规则都已收口，补进来的音符仍要通过
  // 间隔 / 小节 / 静音 / Hold 占轨 / 手型检查，但不会破坏已达标比例。
  if (kept.length < ctx.npmTargetNotes) {
    const npmPreset = NPM_CONFIG[config.difficulty];
    const topUpGrid = npmPreset.targetNpm >= 150
      ? Math.max(config.minGapMs / 1000, ctx.period / 8)
      : undefined;
    const extra = topUpFinalTaps(kept, ctx, ctx.npmTargetNotes, fingerOptions(), topUpGrid);
    if (extra > 0) log.push(`top_up_final_taps x${extra}`);
  }

  // 4e) 后置补拍 / 比例收口完成，先过一次统一闸门；Master 规则结束后还会再过最终闸门。
  traceFinger('gate-before');
  runFingerGate('后置插入后');
  traceFinger('gate-after');

  // NPM 上限收口：只在超出目标上限时按置信度从低到高降级 / 删除；
  // Chord 先整组降级为单 Tap，保证全曲实际 NPM 不超过档位上限且不破坏手型。
  const npmPreset = NPM_CONFIG[config.difficulty];
  // 用 floor 而不是 round，避免取整后实际 NPM 略高于上限
  const npmMaxNotes = Math.floor(npmPreset.maxNpm * ctx.data.duration / 60 + 1e-9);
  const trimToNpmCeiling = (): void => {
    if (kept.length <= npmMaxNotes) return;
    // 删除 Tap 会抬高 Hold / Chord 占比；按当前原子数量反推允许的最短总长，
    // 避免收口后比例掉到下限以下（宁可少几个 note，也不破坏比例约束）。
    const initialHolds = kept.filter((n) => n.type === 'hold').length;
    const initialChords = kept.filter((n) => n.type === 'chord').length;
    const ratioFloor = Math.min(
      config.holdRatioMin > 0 ? Math.floor(initialHolds / config.holdRatioMin + 1e-9) : Infinity,
      config.chordRatioMin > 0 ? Math.floor(initialChords / config.chordRatioMin + 1e-9) : Infinity,
    );
    const trimTarget = Math.min(npmMaxNotes, ratioFloor);
    if (kept.length <= trimTarget) return;
    const scoreOf = new Map<number, number>();
    for (const candidate of ctx.data.candidates ?? []) {
      scoreOf.set(Math.round(candidate.time * 1000), candidate.score);
    }
    let holdCount = kept.filter((n) => n.type === 'hold').length;
    let chordCount = kept.filter((n) => n.type === 'chord').length;
    const minHolds = Math.ceil(kept.length * config.holdRatioMin);
    const minChords = Math.ceil(kept.length * config.chordRatioMin);
    const priority = (note: ChartNote): number => note.type === 'hold' ? 2 : note.type === 'chord' ? 1 : 0;
    const ranked = kept
      .map((note) => ({
        note,
        score: scoreOf.get(Math.round(note.time * 1000)) ?? (note.accent ? 0.55 : 0.25),
      }))
      .sort((a, b) => priority(a.note) - priority(b.note) ||
        a.score - b.score || a.note.time - b.note.time);
    for (const item of ranked) {
      if (kept.length <= trimTarget) break;
      const index = kept.indexOf(item.note);
      if (index < 0) continue;
      if (item.note.type === 'hold' && holdCount <= minHolds) continue;
      if (item.note.type === 'chord') {
        const chordId = item.note.chordId;
        const group = kept.filter((n) => n.type === 'chord' && n.chordId === chordId);
        if (group.length > 1 && chordCount - group.length >= minChords) {
          const survivor = group[0];
          const tap = makeNote({
            time: survivor.time, lane: survivor.lane, color: survivor.color,
            accent: survivor.accent, beat: survivor.beat, type: 'tap',
            reason: 'npm_ceiling',
          });
          for (const member of group) {
            const at = kept.indexOf(member);
            if (at >= 0) kept.splice(at, 1);
          }
          kept.push(tap);
          chordCount -= group.length - 1;
          dropped += group.length - 1;
          downgraded += group.length - 1;
          log.push(`downgrade@${survivor.time.toFixed(2)} npm_ceiling`);
          continue;
        }
        if (chordCount <= minChords) continue;
      }
      kept.splice(index, 1);
      if (item.note.type === 'hold') holdCount--;
      if (item.note.type === 'chord') chordCount--;
      dropped++;
      log.push(`drop@${item.note.time.toFixed(2)} npm_ceiling`);
    }
  };
  trimToNpmCeiling();
  // NPM 收口只删低置信度 note，可能改变 Hold / Chord 上下限；
  // 用既有比例规则复核，并立刻再过一次原子指法过滤（含尾部边界手型检查）。
  enforceFinalRatios();
  const finalShapeFilter = applyFingerFilter(
    kept, fingerOptions(),
    { phase: ctx.phase, period: ctx.period, duration: ctx.data.duration },
  );
  kept.length = 0;
  kept.push(...finalShapeFilter.notes);
  dropped += finalShapeFilter.dropped;
  downgraded += finalShapeFilter.downgraded;
  log.push(...finalShapeFilter.log);
  traceFinger('after-trim-ratio-filter');

  // 5) 兜底自检：若仍有违例，直接降级 / 删除违规元素
  let validation = validateChart(kept, config, ctx.period, ctx.sectionPlan?.barLabels);
  if (validation.holdOverlapConflicts > 0) {
    for (let lane = 0; lane < laneCountOf(ctx.config); lane++) {
      const laneHolds = kept
        .filter((n): n is HoldNote => n.type === 'hold' && n.lane === lane)
        .sort((a, b) => a.time - b.time);
      for (let i = 1; i < laneHolds.length; i++) {
        const prev = laneHolds[i - 1];
        const later = laneHolds[i];
        if (later.time < prev.tailTime + guard) {
          dropHold(later, 'fallback_overlap');
        }
      }
    }
    // Tap / Chord 落在同轨 Hold 的 guard 窗口内：优先换到无 Hold 占用的相邻轨，
    // 没有任何空轨时才删除，避免为了修 Hold 重叠再吞掉一个高分 note。
    const lanes = laneRange(laneCountOf(config));
    for (let index = kept.length - 1; index >= 0; index--) {
      const note = kept[index];
      if (note.type === 'hold') continue;
      const withinHold = (other: HoldNote): boolean =>
        note.time > other.headTime - guard - 1e-6 &&
        note.time < Math.max(other.tailTime + guard, holdFingerEnd(other)) + 1e-6;
      const blockers = kept.filter((other): other is HoldNote =>
        other.type === 'hold' && other.lane === note.lane && withinHold(other));
      if (blockers.length === 0) continue;
      const coveringHolds = kept.filter((other): other is HoldNote =>
        other.type === 'hold' && withinHold(other));
      const alternatives = lanes
        .filter((lane) => lane !== note.lane && coveringHolds.every((hold) => hold.lane !== lane) &&
          !kept.some((other) => other !== note && other.lane === lane &&
            Math.abs(other.time - note.time) < minGap - 1e-6))
        .sort((a, b) => Math.abs(a - note.lane) - Math.abs(b - note.lane));
      let relocated = false;
      for (const lane of alternatives) {
        const moved: ChartNote = { ...note, lane, color: LANE_COLORS[lane] };
        const probe = [...kept];
        probe[index] = moved;
        // 兜底换轨同样不能绕过指法闸门：换完必须重新扫描该时间窗口。
        if (scanFingerConflicts(probe, fingerOptions()).total > 0) continue;
        kept[index] = moved;
        downgraded++;
        log.push(`downgrade@${note.time.toFixed(2)} hold_guard_relocate ${note.lane + 1}->${lane + 1}`);
        relocated = true;
        break;
      }
      if (!relocated) {
        kept.splice(index, 1);
        dropped++;
        log.push(`drop@${note.time.toFixed(2)} hold_guard_unresolvable`);
      }
    }
    validation = validateChart(kept, config, ctx.period, ctx.sectionPlan?.barLabels);
    traceFinger('after-hold-guard-relocate');
  }
  if (validation.sameLaneChordConflicts > 0 || validation.minGapViolations > 0) {
    const finalGroups: ChartNote[][] = [];
    for (const note of [...kept].sort((a, b) => a.time - b.time || a.lane - b.lane)) {
      const last = finalGroups[finalGroups.length - 1];
      if (last && Math.abs(last[0].time - note.time) < 1e-3) last.push(note);
      else finalGroups.push([note]);
    }
    const clean: ChartNote[] = [];
    let prevTime = -Infinity;
    for (const group of finalGroups) {
      const lanes = new Set<number>();
      const members = group.filter((note) => {
        if (lanes.has(note.lane)) {
          dropped++;
          log.push(`drop@${note.time.toFixed(2)} fallback_chord_lane`);
          return false;
        }
        lanes.add(note.lane);
        return true;
      });
      if (group[0].time - prevTime > 1e-6 && group[0].time - prevTime < minGap - 1e-6) {
        dropped += members.length;
        log.push(`drop@${group[0].time.toFixed(2)} fallback_minGap`);
        continue;
      }
      clean.push(...members);
      prevTime = group[0].time;
    }
    kept.length = 0;
    kept.push(...clean);
    validation = validateChart(kept, config, ctx.period, ctx.sectionPlan?.barLabels);
  }

  /**
   * 手型边界原子清理：note 起点 + Hold 尾部（含尾判窗口）都采样。
   * 最终闸门可能换轨 / 删 note，因此闸门之后还必须再跑一次。
   */
  const cleanForbiddenShapes = (reason: string): void => {
    const shapeCfg = fingerOptions();
    const shapePreset = getFingerPreset(shapeCfg.difficulty, shapeCfg.laneCount ?? config.laneCount);
    for (let pass = 0; pass < 4; pass++) {
      const times = new Set<number>([
        ...kept.map((note) => note.time),
        ...kept.filter((note): note is HoldNote => note.type === 'hold').map((note) => note.tailTime),
      ]);
      let removed = 0;
      for (const time of [...times].sort((a, b) => a - b)) {
        const moment = requiredFingers(kept, time, 1e-6);
        if (moment.fingers <= 1 || isAllowedShape(
          moment.lanes, shapePreset, shapeCfg.handShapeConstraint, shapeCfg.whitelist,
        )) continue;
        const involved = kept.filter((note) => note.type === 'hold'
          ? time >= note.headTime - 1e-6 && time <= note.tailTime + 1e-6
          : Math.abs(note.time - time) <= 1e-3);
        const victim = involved.sort((a, b) =>
          (a.type === 'hold' ? 2 : a.type === 'chord' ? 1 : 0) -
          (b.type === 'hold' ? 2 : b.type === 'chord' ? 1 : 0) || b.lane - a.lane,
        )[0];
        if (!victim) continue;
        const dropGroup = victim.type === 'chord'
          ? kept.filter((note) => note.type === 'chord' && note.chordId === victim.chordId)
          : [victim];
        for (const note of dropGroup) {
          const at = kept.indexOf(note);
          if (at >= 0) kept.splice(at, 1);
        }
        dropped += dropGroup.length;
        log.push(`drop@${time.toFixed(2)} ${reason}`);
        removed += dropGroup.length;
      }
      if (removed === 0) break;
    }
  };
  cleanForbiddenShapes('forbidden_shape');

  // Master 多指硬性要求：在所有比例/手型收口之后做原子升级，不触碰判定与音效。
  let masterStats: MasterStats | undefined;
  if (config.difficulty === 'master') {
    const masterNpmMax = Math.floor(
      NPM_CONFIG.master.maxNpm * ctx.data.duration / 60 + 1e-9,
    );
    const masterResult = applyMasterPostRules(kept, ctx, fingerOptions(), masterNpmMax);
    dropped += masterResult.dropped;
    downgraded += masterResult.downgraded;
    masterStats = masterResult.stats;
    runFingerGate('Master 多指升级后');
    // 闸门只查手数上限；Master 新增的 Hold / Chord 还可能在尾部边界形成禁用手型，
    // 用与自检同一套白名单做最后一轮原子清理（优先删 Tap，保留 Hold 与完整 Chord）。
    const masterShapeCfg = fingerOptions();
    const masterShapePreset = getFingerPreset(
      masterShapeCfg.difficulty, masterShapeCfg.laneCount ?? config.laneCount,
    );
    for (let pass = 0; pass < 4; pass++) {
      const times = new Set<number>([
        ...kept.map((note) => note.time),
        ...kept.filter((note): note is HoldNote => note.type === 'hold').map((note) => note.tailTime),
      ]);
      let removed = 0;
      for (const time of [...times].sort((a, b) => a - b)) {
        const moment = requiredFingers(kept, time, 1e-6);
        if (moment.fingers <= 1 || isAllowedShape(
          moment.lanes, masterShapePreset,
          masterShapeCfg.handShapeConstraint, masterShapeCfg.whitelist,
        )) continue;
        const involved = kept.filter((note) => note.type === 'hold'
          ? time >= note.headTime - 1e-6 && time <= note.tailTime + 1e-6
          : Math.abs(note.time - time) <= 1e-3);
        const victim = involved.sort((a, b) =>
          (a.type === 'hold' ? 2 : a.type === 'chord' ? 1 : 0) -
          (b.type === 'hold' ? 2 : b.type === 'chord' ? 1 : 0) || b.lane - a.lane)[0];
        if (!victim) continue;
        const dropGroup = victim.type === 'chord'
          ? kept.filter((note) => note.type === 'chord' && note.chordId === victim.chordId)
          : [victim];
        for (const note of dropGroup) {
          const index = kept.indexOf(note);
          if (index >= 0) kept.splice(index, 1);
        }
        dropped += dropGroup.length;
        removed += dropGroup.length;
        log.push(`drop@${time.toFixed(2)} master_forbidden_shape`);
      }
      if (removed === 0) break;
    }
    // 生成流程最后的指法出口：Master 规则也可能插入 note，必须再次过同一闸门。
    runFingerGate('Master 规则最终');
  }
  traceFinger('after-master');

  // 降级 / 闸门可能让总数明显低于目标：复核一次 NPM，只对缺口补 Tap 并立刻重过闸门。
  // 不重写目标分配；低于 90% 才补，避免弱段落为了凑数被强行塞满。
  if (kept.length < ctx.npmTargetNotes * 0.9) {
    const npmPreset = NPM_CONFIG[config.difficulty];
    const topUpGrid = npmPreset.targetNpm >= 150
      ? Math.max(config.minGapMs / 1000, ctx.period / 8)
      : undefined;
    const recheckAdded = topUpFinalTaps(kept, ctx, ctx.npmTargetNotes, fingerOptions(), topUpGrid);
    if (recheckAdded > 0) {
      log.push(`npm_recheck_top_up x${recheckAdded}`);
      runFingerGate('NPM 复核后');
    }
  }
  traceFinger('before-final-gate');
  // 最后一道闸门：所有插入 / 降级 / 段落修正 / NPM 复核 / Master 规则完成后统一重扫。
  // 闸门之后只允许手型原子清理；若清理动了 note，必须再过一次闸门，绝不再触发补点。
  runFingerGate('最终出口');
  cleanForbiddenShapes('final_forbidden_shape');
  runFingerGate('最终出口手型复核');
  traceFinger('after-final-gate');

  notes = kept.sort((a, b) => a.time - b.time || a.lane - b.lane);

  // 统一分配可复现的唯一 id，并把判定状态复位为 pending；Hold 再次同步 head/tail
  const usedIds = new Set<string>();
  for (const note of notes) {
    const base = `${note.type}-${Math.round(note.time * 1000)}-${note.lane}`;
    let id = base;
    let suffix = 1;
    while (usedIds.has(id)) id = `${base}#${suffix++}`;
    usedIds.add(id);
    note.id = id;
    note.judged = false;
    note.result = null;
    note.status = 'pending';
    if (note.type === 'hold') {
      note.headTime = note.time;
      note.tailTime = Math.round((note.headTime + note.duration) * 1000) / 1000;
      note.tailResult = null;
    }
  }

  const integrity = validateHoldIntegrity(notes);
  const tap = notes.filter((n) => n.type === 'tap').length;
  const finalHolds = notes
    .filter((n): n is HoldNote => n.type === 'hold')
    .sort((a, b) => a.headTime - b.headTime);
  const holdCount = finalHolds.length;
  const earlyBoundary = ctx.data.duration * 0.25;
  const lateBoundary = ctx.data.duration * 0.75;
  const holdDistribution = {
    early: finalHolds.filter((hold) => hold.headTime < earlyBoundary).length,
    middle: finalHolds.filter(
      (hold) => hold.headTime >= earlyBoundary && hold.headTime < lateBoundary,
    ).length,
    late: finalHolds.filter((hold) => hold.headTime >= lateBoundary).length,
  };
  const holdDetails = finalHolds.map((hold) => ({
    id: hold.id,
    headTime: hold.headTime,
    tailTime: hold.tailTime,
    duration: hold.duration,
    bar: Math.floor((hold.headTime - ctx.phase) / barLength),
    reason: hold.reason ?? '',
  }));
  const chordNoteCount = notes.filter((n) => n.type === 'chord').length;
  const chordGroups = new Set(notes.filter((n) => n.type === 'chord').map((n) => n.chordId)).size;
  const barChordSets = new Map<number, Set<string>>();
  for (const note of notes) {
    if (note.type !== 'chord') continue;
    const bar = Math.floor((note.time - ctx.phase) / barLength);
    const set = barChordSets.get(bar) ?? new Set<string>();
    set.add(note.chordId);
    barChordSets.set(bar, set);
  }
  const bars = Math.max(1, Math.ceil(ctx.data.duration / barLength));
  const total = notes.length;
  const barNotes = new Map<number, number>();
  for (const note of notes) {
    const bar = Math.floor((note.time - ctx.phase) / barLength);
    barNotes.set(bar, (barNotes.get(bar) ?? 0) + 1);
  }
  const effectiveFingerLimit = fingerOptions().maxConcurrent ?? laneCountOf(config);
  const finger = analyzeFingering(
    notes,
    {
      difficulty: config.fingerDifficulty,
      handShapeConstraint: config.handShapeConstraint,
      whitelist: whitelistFor(config),
      laneCount: laneCountOf(config),
      maxConcurrent: effectiveFingerLimit,
    },
    input.length,
  );
  // 与最终闸门完全同源的生成后校验：手数超限详情 + 成因分类 + Chord/Hold 原子性。
  const finalScan = scanFingerConflicts(notes, {
    difficulty: config.fingerDifficulty,
    handShapeConstraint: config.handShapeConstraint,
    whitelist: whitelistFor(config),
    laneCount: laneCountOf(config),
    maxConcurrent: effectiveFingerLimit,
  });
  finger.gateIterations = gateTotals.iterations;
  finger.gateDropped = gateTotals.dropped;
  finger.gateDowngraded = gateTotals.downgraded;
  finger.gateCauseCounts = finalScan.causeCounts;
  finger.gatePrimaryCauseCounts = finalScan.primaryCauseCounts;
  finger.gateFinalConflicts = finalScan.total;
  finger.gateHoldLaneOverlaps = finalScan.holdLaneOverlaps.length;
  // 最终自检：实际结果与玩家选项不符时拒绝输出，不允许静默放行“双指出现三指”。
  if (finger.maxConcurrent > effectiveFingerLimit || finger.violations > 0 ||
      finger.incompleteChords > 0 || finger.holdLaneConflicts > 0 ||
      finalScan.total > 0 || finalScan.holdLaneOverlaps.length > 0) {
    const details = finalScan.conflicts.slice(0, 3).map((item) => {
      const holds = item.holds.map((hold) =>
        `hold@${hold.id} head=${hold.headTime.toFixed(3)} tail=${hold.tailTime.toFixed(3)} end=${hold.fingerEnd.toFixed(3)}`);
      return `t=${item.time.toFixed(3)} fingers=${item.fingers} held=[${item.held.join(',')}] ` +
        `new=[${item.fresh.join(',')}] ${holds.join('; ')} cause=${item.primaryCause}`;
    });
    throw new Error(
      `生成冲突，请重试或调整设置：指法上限 ${effectiveFingerLimit}，` +
      `实际最大 ${finger.maxConcurrent}，违规 ${finger.violations} / ` +
      `缺轨 Chord ${finger.incompleteChords} / Hold 占轨 ${finger.holdLaneConflicts} / ` +
      `时间轴冲突 ${finalScan.total} / 同轨重叠 ${finalScan.holdLaneOverlaps.length}` +
      `（成因 ${JSON.stringify(finalScan.causeCounts)}）` +
      (details.length ? `；样例 ${details.join(' | ')}` : ''),
    );
  }
  // 把过滤阶段的降级 / 删除按时间回填到每小节分层保留统计
  backfillSectionRetention(ctx, [...ctx.log, ...log]);
  const sectionStats = buildSectionStats(notes, ctx.sectionPlan, ctx.silence);
  const npmStats = computeNpmStats(notes, ctx.sectionPlan, config, ctx.data.duration, {
    dropped,
    downgraded,
    candidates: ctx.sectionPlan.candidateStats.reduce((sum, item) => sum + item.candidates, 0),
    maxFingers: finger.maxConcurrent,
    log: [...ctx.log, ...log],
  });
  if (masterStats) npmStats.warnings.push(...masterStats.warnings);
  sectionStats.npm = npmStats;
  const stats: ChartStats = {
    tap,
    hold: holdCount,
    chordGroups,
    chordNotes: chordNoteCount,
    total,
    holdRatio: total ? holdCount / total : 0,
    holdDistribution,
    holdDetails,
    chordRatio: total ? chordNoteCount / total : 0,
    chordPerBarAvg: chordGroups / bars,
    chordPerBarMax: barChordSets.size ? Math.max(...[...barChordSets.values()].map((set) => set.size)) : 0,
    barDensityMax: barNotes.size ? Math.max(...barNotes.values()) : 0,
    barDensityAvg: total / bars,
    chordWindowViolations: validation.chordWindowViolations,
    holdOverlapConflicts: validation.holdOverlapConflicts,
    sameLaneChordConflicts: validation.sameLaneChordConflicts,
    minGapViolations: validation.minGapViolations,
    nullHeadTime: integrity.nullHeadTime,
    invalidDuration: integrity.invalidDuration,
    tailBeforeHead: integrity.tailBeforeHead,
    orphanTail: integrity.orphanTail,
    duplicateIds: integrity.duplicateIds,
    dropped,
    downgraded,
    finger,
    expert: expertStats,
    master: masterStats,
    sections: sectionStats,
    npm: npmStats,
    log: log.slice(-30),
  };
  return { notes, stats };
}

export function generateChart(data: AnalysisData, options: GenerateOptions = {}): ChartResult {
  const started = performance.now();
  // 判定只做合法性校验并透传到 meta；谱面本身的生成算法不读取任何难度判定字段。
  if (options.judgePreset != null && !(JUDGE_PRESETS as readonly string[]).includes(options.judgePreset)) {
    throw new Error(`判定预设不合法：${String(options.judgePreset)}`);
  }
  if (options.judgePreset === 'custom') {
    const error = validateJudgeWindows(options.judgeWindows);
    if (error !== null) throw new Error(`自定义判定窗口不合法：${error}`);
  }
  // 有尾判按最坏情况占用到松手窗口右边界；无尾判 / 旧调用维持 tailTime 结束。
  setHoldTailPaddingMs(
    (options.holdMode ?? 'no-tail') === 'with-tail' ? (options.tailWindowMs ?? 80) : 0,
  );
  const bpm = clamp(options.bpm ?? data.bpm, 60, 200);
  const period = 60 / bpm;
  const config = resolveChartConfig(options, period);
  if (config.difficulty === 'master' && config.fingerDifficulty === 'two') {
    console.warn(MASTER_RULES.twoFingerNotice);
  }
  const phase = data.phase;
  const grid = period / 2;
  const npmPreset = NPM_CONFIG[config.difficulty];
  const targetNotes = Math.max(1, Math.round(npmPreset.targetNpm * data.duration / 60));

  // 分析后 → 生成前：静音 / 淡入检测 → 段落识别 → 每小节按目标密度挑高置信度候选
  let rawSilence: ReturnType<typeof analyzeSilence>;
  let sectionPlan: ReturnType<typeof buildSectionPlan>;
  try {
    rawSilence = analyzeSilence(data, config);
    sectionPlan = buildSectionPlan(data, config, period, phase, rawSilence);
    console.log('[GEN#5] 静音区检测 / 段落识别完成', {
      silenceRegions: rawSilence.regions.length,
      sections: sectionPlan.sections.length,
      droppedByBar: sectionPlan.droppedByBar.length,
    });
  } catch (error) {
    console.error('[GEN#5] 静音区检测 / 段落识别抛出异常', error);
    throw error;
  }
  const droppedCandidates = sectionPlan.droppedByBar.reduce((sum, count) => sum + count, 0);
  const silence = { ...rawSilence, droppedCandidates };
  const allowed = sectionPlan.allowedOnsetTimes;
  const filteredOnsets = data.onsets.filter((onset) => allowed.has(Math.round(onset.time * 1000)));
  const filteredCandidates = data.candidates?.filter(
    (candidate) => allowed.has(Math.round(candidate.time * 1000)),
  );
  const sectionData: AnalysisData = {
    ...data,
    onsets: filteredOnsets,
    candidates: filteredCandidates ?? data.candidates,
  };
  const hasOnsets = filteredOnsets.length >= 4;

  // 段落包络先于基础 Tap 计算，四档共用同一份能量分段；Expert 再据此预留空隙
  const barEnergy = buildBarEnergy({ data: sectionData, phase, period } as BuildContext);
  const globalEnergy = barEnergy.size
    ? Array.from(barEnergy.values()).reduce((a, b) => a + b, 0) / barEnergy.size
    : 0;
  const baseCtx: Omit<BuildContext, 'rng' | 'thresholdScale'> = {
    data: sectionData, bpm, phase, grid, period, onsets: filteredOnsets, hasOnsets, config,
    barEnergy, globalEnergy, reservedGapSlots: new Set<number>(),
    silence, sectionPlan, npmTargetNotes: Math.round(targetNotes), log: [],
  };
  baseCtx.reservedGapSlots = buildReservedGapSlots(baseCtx as BuildContext);
  console.log('[GEN#6] 进入 note 生成循环', {
    candidateNotesBeforeFilter: data.candidates?.length ?? data.onsets.length,
    onsetsBeforeFilter: data.onsets.length,
    candidatesAfterSection: filteredCandidates?.length ?? filteredOnsets.length,
    onsetsAfterSection: filteredOnsets.length,
    droppedBySection: droppedCandidates,
    targetNotes: Math.round(targetNotes),
    laneCount: laneCountOf(config),
  });
  const scheduledCtx = { ...baseCtx, rng: new Rng(config.seed), thresholdScale: 1 };
  const useSchedule = hasOnsets && (sectionData.candidates?.length ?? 0) > 0;
  let notes = useSchedule ? buildNotesFromSchedule(scheduledCtx) : buildNotes(scheduledCtx);
  if (notes.length < targetNotes) {
    // 调度版已按高分优先填满预算；这里只补强拍兜底，不覆盖已占位的高分候选
    notes = fillStrongBeats({ ...baseCtx, rng: new Rng(config.seed), thresholdScale: 0.62 }, notes);
  }
  // 调度版已经完成高分候选保留；只有无候选（合成数据）才走旧的分层保留补偿
  const retention = useSchedule
    ? { added: 0, downgraded: 0, deleted: 0 }
    : applySectionRetention(notes, {
      ...baseCtx, rng: new Rng(config.seed), thresholdScale: 1,
    });
  baseCtx.log.push(
    `section_retention added=${retention.added} downgraded=${retention.downgraded} deleted=${retention.deleted}`,
  );
  console.log('[GEN#6] note 生成结束（过滤前）', {
    notesBeforeFilter: notes.length,
    sectionRetentionAdded: retention.added,
    sectionRetentionDowngraded: retention.downgraded,
    sectionRetentionDeleted: retention.deleted,
  });

  // 特征提取 → 规则升级 → 约束过滤
  const ctx: BuildContext = { ...baseCtx, rng: new Rng(config.seed), thresholdScale: 1 };
  const features = notes.map((note, index) =>
    extractFeature(ctx, index, notes, barEnergy, globalEnergy),
  );
  upgradeHolds(notes, ctx, features);
  upgradeChords(notes, ctx, features);
  const result = enforceConstraints(notes, ctx);
  console.log('[GEN#7] 过滤 / 指法约束完成', {
    notesBeforeFilter: notes.length,
    notesAfterFilter: result.notes.length,
    dropped: result.stats.dropped,
    downgraded: result.stats.downgraded,
    allDeleted: notes.length > 0 && result.notes.length === 0,
    fingerViolations: result.stats.finger.violations,
    forbiddenShapes: result.stats.finger.forbiddenShapes,
    holdLaneConflicts: result.stats.finger.holdLaneConflicts,
  });

  // 生成后硬性校验：任何一项非零都说明出现了“无头有尾”或重复 id，明确报错并列出 id
  const integrity = validateHoldIntegrity(result.notes);
  const integrityTotal =
    integrity.nullHeadTime + integrity.invalidDuration + integrity.tailBeforeHead +
    integrity.orphanTail + integrity.duplicateIds + result.stats.holdOverlapConflicts;
  if (integrityTotal > 0) {
    console.error('[GlassRhythm] Hold 原子完整性校验失败', integrity, `违规 id: ${integrity.badIds.join(', ')}`);
  }
  if (ctx.log.length) result.stats.log.push(...ctx.log);

  // 静音 / 段落 / 密度包络的可解释输出
  const sectionStats = result.stats.sections;
  if (sectionStats) {
    console.log(formatSectionStats(sectionStats));
    const s = sectionStats.scheduling;
    console.log(
      `[GlassRhythm][scheduling] 候选=${s.candidates} 调度保留=${s.kept} ` +
      `舍弃=${s.dropped}（低分=${s.droppedLow} 高分=${s.droppedHigh}） · ` +
      `间隔冲突舍弃 低分=${s.gapDroppedLow} 高分=${s.gapDroppedHigh} · 预算舍弃=${s.budgetDropped} · ` +
      `舍弃分数分布 [<0.35,0.35~0.5,0.5~0.6,0.6~0.75,>=0.75]=[${s.histogram.join(',')}]`,
    );
    for (const section of sectionStats.sections) {
      console.log(
        `[GlassRhythm][section] ${section.label} ` +
        `${section.startTime.toFixed(2)}~${section.endTime.toFixed(2)}s ` +
        `${section.bars}bar energy=${section.avgEnergy.toFixed(3)} ` +
        `flux=${section.avgFlux.toFixed(3)} lowHigh=${section.lowHighRatio.toFixed(3)} ` +
        `onsets/bar=${section.avgDensity.toFixed(1)}`,
      );
    }
    for (const warning of sectionStats.warnings) console.warn(warning);
    if (sectionStats.notesInSilence > 0) {
      console.error(
        `[GlassRhythm] 静音区自检失败：${sectionStats.notesInSilence} 个 note 落在静音区 ` +
        `时间点=[${sectionStats.silenceTimes.map((t) => t.toFixed(3)).join(', ')}]`,
      );
    }
  }

  // NPM 总览与未达标原因：目标由全曲时长决定，段落/强度只改变分配比例
  const npmStats = result.stats.npm;
  if (npmStats) {
    console.log(formatNpmStats(npmStats));
    for (const warning of npmStats.warnings) console.warn(warning);
  }

  // 生成后分布校验：输出每条 Hold 的明细，方便检查是否又堆在开头
  const distribution = result.stats.holdDistribution;
  console.log(
    `[GlassRhythm] Hold ${result.stats.hold} 条 · 占比 ${(result.stats.holdRatio * 100).toFixed(1)}% · ` +
    `分布 前25%=${distribution.early} 中段=${distribution.middle} 后25%=${distribution.late}`,
  );
  for (const detail of result.stats.holdDetails) {
    console.log(
      `[Hold] id=${detail.id} bar=${detail.bar} headTime=${detail.headTime.toFixed(3)} ` +
      `tailTime=${detail.tailTime.toFixed(3)} duration=${detail.duration.toFixed(3)} reason=${detail.reason}`,
    );
  }
  if (result.stats.hold > 0 && distribution.late === 0) {
    console.warn(
      '[GlassRhythm] 后段 Hold 为 0：建议放宽后段 holdScore 阈值、缩短 holdCooldownBars 或减小 holdSegmentBars',
    );
  }
  if (result.stats.hold > 0 && result.stats.holdRatio + 0.02 < config.holdRatioMin) {
    console.warn(
      `[GlassRhythm] Hold 占比 ${(result.stats.holdRatio * 100).toFixed(1)}% 低于目标 ` +
      `${(config.holdRatioMin * 100).toFixed(0)}%，冷却或同轨间隔限制了配额`,
    );
  }

  // 指法难度统计：最大同时手数 / 分布 / 违规组合
  const finger = result.stats.finger;
  const preset = getFingerPreset(config.fingerDifficulty, laneCountOf(config));
  console.log(
    `[GlassRhythm] ${laneCountOf(config)} 轨 · 指法 ${preset.label} · 最大同时手数 ${finger.maxConcurrent}/${finger.limit} · ` +
    `分布 1指=${finger.distribution[1]} 2指=${finger.distribution[2]} ` +
    `3指=${finger.distribution[3]} 4指=${finger.distribution[4]} · ` +
    `违规 ${finger.violations + finger.forbiddenShapes + finger.incompleteChords + finger.holdLaneConflicts}`,
  );
  if (finger.violations > 0 || finger.forbiddenShapes > 0 || finger.incompleteChords > 0 || finger.holdLaneConflicts > 0) {
    console.error('[GlassRhythm] 指法约束自检失败', finger);
  }
  if (finger.sparseWarning) {
    console.warn(
      '[GlassRhythm] 当前难度下谱面较稀疏，可尝试更高指法难度或降低密度过滤强度',
    );
  }

  // 四档对照的一行统计输出；Expert 额外输出四押 / 跨手型 / 连续满小节数
  const expert = result.stats.expert;
  console.log(
    formatDifficultyStats({
      difficulty: config.difficulty,
      total: result.stats.total,
      tap: result.stats.tap,
      hold: result.stats.hold,
      chord: result.stats.chordNotes,
      holdRatio: result.stats.holdRatio,
      chordRatio: result.stats.chordRatio,
      barMax: result.stats.barDensityMax,
      maxFingers: finger.maxConcurrent,
      fingerLimit: finger.limit,
      violations:
        result.stats.chordWindowViolations + result.stats.minGapViolations +
        result.stats.sameLaneChordConflicts + result.stats.holdOverlapConflicts +
        finger.violations + finger.forbiddenShapes + finger.incompleteChords + finger.holdLaneConflicts,
      quadChords: finger.quadCount,
      quadRatio: expert?.quadChordRatio,
      crossShapes: expert?.crossShapeCount,
      fullBarPairs: expert?.fullBarPairs,
      targetNpm: npmStats?.targetNpm,
      actualNpm: npmStats?.actualNpm,
    }),
  );
  if (expert) {
    const d = expert.sectionDensity;
    console.log(
      `[GlassRhythm][Expert] 段落密度 verse=${d.verse.toFixed(1)} build=${d.build.toFixed(1)} ` +
      `drop=${d.drop.toFixed(1)} outro=${d.outro.toFixed(1)} · 空隙 ${expert.gapSlots} · ` +
      `跨手型 build=${expert.crossShapeBySection.build} drop=${expert.crossShapeBySection.drop} · ` +
      `barDensity=[${expert.barDensity.join(',')}]`,
    );
  }
  const master = result.stats.master;
  if (master) {
    console.log(
      `[GlassRhythm][Master] 三键+ ${master.triplePlusGroups}/${result.stats.chordGroups} ` +
      `(${(master.triplePlusRatio * 100).toFixed(1)}%) · 四键+ ${master.quadPlusGroups} · ` +
      `五键 ${master.quintGroups} / 六键 ${master.sextGroups} · 连续满小节 ${master.fullBarPairs} · ` +
      `高潮小节=[${master.climaxBars.join(',')}]`,
    );
    for (const warning of master.warnings) console.warn(warning);
  }

  console.log('[GEN#8] 生成函数正常返回', {
    notes: result.notes.length,
    laneCount: laneCountOf(config),
    difficulty: config.difficulty,
    fingerDifficulty: config.fingerDifficulty,
  });
  return {
    notes: result.notes,
    bpm,
    phase,
    seed: config.seed,
    elapsedMs: performance.now() - started,
    manual: options.bpm != null,
    config,
    stats: result.stats,
    holdMode: options.holdMode ?? 'no-tail',
    tailWindowMs: options.tailWindowMs ?? 80,
    judgePreset: options.judgePreset,
    judgeWindows: options.judgeWindows ? { ...options.judgeWindows } : undefined,
  };
}
