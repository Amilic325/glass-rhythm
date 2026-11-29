/**
 * 难度配置层：Easy / Normal / Hard / Expert / Master 的唯一参数来源。
 *
 * 设计约束：
 * - 四档共用同一份 AnalysisData（onset / BPM / 特征 / 段落能量），只在这里改变筛选与配额；
 * - chart.ts 只读取本表的数值，不再散落魔法数字；玩家通过 GenerateOptions.config 仍可逐项覆盖；
 * - 指法上限由玩家选项决定（双指 ≤2 / 标准 ≤3 / 多指 ≤5），本表只标记该档默认推荐指法，不再静默收紧玩家选择；
 * - 判定窗口只由设置面板决定；本表只记录“该难度推荐哪一档”，首次进入 / 未手动改过时自动填入，不参与生成强制逻辑。
 */
import type { JudgeMode } from './judgeWindows';
import type { DetailedSectionLabel, Difficulty, FingerDifficulty } from './types';

/**
 * NPM 目标集中配置表（唯一可调入口）。
 * 目标总 note 数 = targetNpm × 时长（分钟）；段落/强度只决定分配比例。
 * minGapMs 与 maxPerBar 同时作为硬约束；达不到目标时输出警告而非静默降低。
 */
export const NPM_CONFIG: Readonly<
  Record<Difficulty, Readonly<{
    label: string;
    targetNpm: number;
    minNpm: number;
    maxNpm: number;
    minGapMs: number;
    maxPerBar: number;
    /** 重音段落高分候选保留率（≥0.9 对应丢弃率 ≤10%） */
    strongKeepRate: number;
  }>>
> = {
  easy: { label: 'Easy', targetNpm: 60, minNpm: 50, maxNpm: 70, minGapMs: 200, maxPerBar: 6, strongKeepRate: 0.92 },
  normal: { label: 'Normal', targetNpm: 100, minNpm: 85, maxNpm: 115, minGapMs: 150, maxPerBar: 10, strongKeepRate: 0.92 },
  hard: { label: 'Hard', targetNpm: 150, minNpm: 130, maxNpm: 170, minGapMs: 110, maxPerBar: 14, strongKeepRate: 0.92 },
  expert: { label: 'Expert', targetNpm: 200, minNpm: 180, maxNpm: 220, minGapMs: 90, maxPerBar: 18, strongKeepRate: 0.92 },
  master: { label: 'Master', targetNpm: 280, minNpm: 250, maxNpm: 310, minGapMs: 80, maxPerBar: 24, strongKeepRate: 0.94 },
};

/**
 * Master 专属规则（唯一可调入口）。
 * 只用于谱面生成约束与统计；判定仍复用 expert 预设（±30 / ±55 / ±85ms），不新增判定窗口。
 */
export interface MasterRules {
  /** 双指提示：只提示，不阻止选择 */
  twoFingerNotice: string;
  /** 三键及以上 Chord 组数占总 Chord 组数的比例 */
  triplePlusRatio: readonly [number, number];
  /** 四键及以上 Chord 全曲最少出现次数 */
  quadPlusMin: number;
  /** 各尺寸 Chord 全曲上限（4 / 5 / 6 键） */
  maxChordsBySize: Readonly<Record<4 | 5 | 6, number>>;
  /** 五 / 六键 Chord 只允许全曲最强高潮段，且前后隔离小节数 */
  highTierClimaxOnly: boolean;
  highTierIsolationBars: number;
  /** 每两小节至少留出的半拍空隙数 */
  twoBarGapSlots: number;
  /** 跨手型允许段落 */
  crossShapeSections: readonly ('build' | 'drop')[];
}

export const MASTER_RULES: Readonly<MasterRules> = {
  twoFingerNotice: 'Master 设计为多指谱面，双指可能无法完整游玩',
  triplePlusRatio: [0.4, 0.6],
  quadPlusMin: 5,
  maxChordsBySize: { 4: 8, 5: 4, 6: 1 },
  highTierClimaxOnly: true,
  highTierIsolationBars: 1,
  twoBarGapSlots: 1,
  crossShapeSections: ['build', 'drop'],
};

/** NPM 调试开关：localStorage 设为 '1' 时输出逐小节目标 vs 实际。 */
export const NPM_DEBUG_KEY = 'rhythm.npmDebug';
let npmDebugOverride: boolean | null = null;
export function setNpmDebug(enabled: boolean): void {
  npmDebugOverride = enabled;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(NPM_DEBUG_KEY, enabled ? '1' : '0');
  } catch {
    // 隐私模式只保留内存开关
  }
}
export function npmDebugEnabled(): boolean {
  if (npmDebugOverride != null) return npmDebugOverride;
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(NPM_DEBUG_KEY) === '1';
  } catch {
    return false;
  }
}

/** 段落差异化密度表（notes/bar）：只作为分配权重来源，绝对数量由 NPM 总量约束决定。 */
export const SECTION_DENSITY_PRESETS: Readonly<
  Record<Difficulty, Readonly<Record<DetailedSectionLabel, readonly [number, number]>>>
> = {
  easy: {
    intro: [1, 2], verse: [3, 4], build: [3, 6], chorus: [5, 6],
    bridge: [2, 3], outro: [1, 2], gap: [0, 1],
  },
  normal: {
    intro: [1, 2], verse: [4, 6], build: [5, 9], chorus: [7, 9],
    bridge: [3, 4], outro: [1, 2], gap: [0, 1],
  },
  hard: {
    intro: [1, 2], verse: [5, 7], build: [6, 12], chorus: [9, 12],
    bridge: [4, 5], outro: [1, 2], gap: [0, 1],
  },
  expert: {
    intro: [1, 2], verse: [6, 8], build: [7, 15], chorus: [11, 15],
    bridge: [5, 6], outro: [1, 2], gap: [0, 1],
  },
  master: {
    intro: [1, 3], verse: [8, 11], build: [9, 18], chorus: [13, 20],
    bridge: [6, 8], outro: [1, 3], gap: [0, 1],
  },
};

/** 段落风格参数：Chord / Hold 目标比例、轨道偏好、是否强调强拍采音。 */
export const SECTION_STYLE: Readonly<
  Record<Exclude<DetailedSectionLabel, 'gap'>, {
    chordRatio: readonly [number, number];
    holdRatio: readonly [number, number];
    laneBias: 'symmetric' | 'melody' | 'outer' | 'ramp' | 'sparse' | 'fade';
    strongBeatBias: number;
  }>
> = {
  intro: { chordRatio: [0, 0.03], holdRatio: [0.05, 0.1], laneBias: 'sparse', strongBeatBias: 0.18 },
  verse: { chordRatio: [0.05, 0.1], holdRatio: [0.1, 0.15], laneBias: 'melody', strongBeatBias: 0.02 },
  build: { chordRatio: [0.1, 0.18], holdRatio: [0.12, 0.18], laneBias: 'ramp', strongBeatBias: 0.06 },
  chorus: { chordRatio: [0.15, 0.25], holdRatio: [0.15, 0.2], laneBias: 'symmetric', strongBeatBias: 0.12 },
  bridge: { chordRatio: [0, 0.05], holdRatio: [0.3, 0.4], laneBias: 'outer', strongBeatBias: -0.06 },
  outro: { chordRatio: [0, 0.03], holdRatio: [0.08, 0.14], laneBias: 'fade', strongBeatBias: 0.08 },
};

/** 难度只提供“推荐判定档位”；用户手动设置后不再生效，生成器不读取此字段。 */
export type JudgeModeName = JudgeMode;

export interface DifficultyChartParams {
  /** 任意两个不同时间点的最小间隔（毫秒） */
  minGapMs: number;
  /** 每小节 note 上限（含 Chord 成员） */
  maxPerBar: number;
  /** Hold 数量占 note 总数的目标区间 */
  holdRatioMin: number;
  holdRatioMax: number;
  /** 最短 / 最长 Hold（秒）；上限短一些可减少持续占轨带来的冲突 */
  holdMinDuration: number;
  holdMaxDuration: number;
  /** Hold 分段长度 / 冷却 / 每段配额，保证全曲分布 */
  holdSegmentBars: number;
  holdCooldownBars: number;
  holdPerSegmentMax: number;
  /** 特征升级门槛（越低越容易触发）；与比例上限一起决定最终占比 */
  holdScoreMin: number;
  chordScoreMin: number;
  /** Chord note（不是组）占 note 总数的目标区间 */
  chordRatioMin: number;
  chordRatioMax: number;
  /** 每 N 小节最多 M 组 Chord；Easy 8/1、Normal 4/1、Hard 2/1 */
  chordWindowBars: number;
  chordPerWindowMax: number;
  /** 每小节最多 Chord 组数（默认 1；Master 允许 2） */
  chordPerBarMax?: number;
  /** 允许的 Chord 成员数；四键只在 Hard 的高潮段出现 */
  chordSizes: readonly number[];
  quadClimaxOnly: boolean;
  /** 该档默认推荐的指法；玩家选项仍是独立硬上限，不再被此值收紧 */
  fingerDifficulty: FingerDifficulty;
  /** 候选点收录阈值（越低越容易收录）；反拍阈值用于“弱拍留空 / 切分音” */
  downbeatThreshold: number;
  onbeatThreshold: number;
  offbeatThreshold: number;
  /** Expert：按共享段落包络压低 verse/outro 密度 */
  densityEnvelope: boolean;
  /** Expert：每两小节预留的半拍空位数 */
  twoBarGapSlots: number;
  /** Expert：允许 1-3 / 2-4 跨手型二键 */
  allowCrossShape: boolean;
  /** Expert：跨手型组合每 N 小节上限 */
  crossShapeWindowBars: number;
  crossShapePerWindowMax: number;
  /** Expert：四键 Chord 全曲上限与占总 Chord 组比例上限 */
  quadChordMax: number;
  quadChordRatioMax: number;
}

export interface DifficultyPreset {
  label: string;
  /** 三档并列按钮上的一行说明 */
  short: string;
  description: string;
  /** 仅用于设置面板首次填充；用户手动改过判定后此值只作为提示 */
  judgeMode: JudgeModeName;
  chart: DifficultyChartParams;
}

/** 参数表默认值的唯一来源；运行时不要修改此对象，逐项覆盖走 GenerateOptions.config。 */
export const DIFFICULTY_CONFIG: Readonly<Record<Difficulty, Readonly<DifficultyPreset>>> = {
  easy: {
    label: 'Easy',
    short: '强拍骨架 · 双指可打',
    description: '目标 60 NPM（50～70），最小间隔 200ms，每小节最多 6 个 note；Hold 12–18%（≥0.8s），Chord 0–5%；双指，判定宽松。',
    judgeMode: 'lenient',
    chart: {
      minGapMs: NPM_CONFIG.easy.minGapMs,
      maxPerBar: 6,
      holdRatioMin: 0.12,
      holdRatioMax: 0.18,
      holdMinDuration: 0.8,
      holdMaxDuration: 2,
      holdSegmentBars: 8,
      holdCooldownBars: 1,
      holdPerSegmentMax: 3,
      holdScoreMin: 0,
      chordScoreMin: 0.8,
      chordRatioMin: 0,
      chordRatioMax: 0.05,
      chordWindowBars: 8,
      chordPerWindowMax: 1,
      chordSizes: [2],
      quadClimaxOnly: false,
      fingerDifficulty: 'two',
      downbeatThreshold: 0.08,
      onbeatThreshold: 0.18,
      offbeatThreshold: 1,
      densityEnvelope: false,
      twoBarGapSlots: 0,
      allowCrossShape: false,
      crossShapeWindowBars: 8,
      crossShapePerWindowMax: 0,
      quadChordMax: 0,
      quadChordRatioMax: 0,
    },
  },
  normal: {
    label: 'Normal',
    short: '标准密度 · 三指以内',
    description: '目标 100 NPM（85～115），最小间隔 150ms，每小节最多 10 个 note；Hold 18–22%（≥0.6s），Chord 10–15%；三指，判定标准。',
    judgeMode: 'standard',
    chart: {
      minGapMs: NPM_CONFIG.normal.minGapMs,
      maxPerBar: 10,
      holdRatioMin: 0.18,
      holdRatioMax: 0.22,
      holdMinDuration: 0.6,
      holdMaxDuration: 1.2,
      holdSegmentBars: 8,
      holdCooldownBars: 1,
      holdPerSegmentMax: 6,
      holdScoreMin: 0,
      chordScoreMin: 0.08,
      chordRatioMin: 0.1,
      chordRatioMax: 0.15,
      // NPM 目标提高后，每 4 小节 1 组 Chord 不足以维持 10% 下限；改为每 2 小节 1 组
      chordWindowBars: 2,
      chordPerWindowMax: 1,
      chordSizes: [2, 3],
      quadClimaxOnly: false,
      fingerDifficulty: 'standard',
      downbeatThreshold: 0.12,
      onbeatThreshold: 0.24,
      offbeatThreshold: 0.6,
      densityEnvelope: false,
      twoBarGapSlots: 0,
      allowCrossShape: false,
      crossShapeWindowBars: 8,
      crossShapePerWindowMax: 0,
      quadChordMax: 0,
      quadChordRatioMax: 0,
    },
  },
  hard: {
    label: 'Hard',
    short: '密集切分 · 最多四指',
    description: '目标 150 NPM（130～170），最小间隔 110ms，每小节最多 14 个 note；Hold 22–28%（≥0.4s），Chord 18–23%；四指，推荐标准判定。',
    judgeMode: 'standard',
    chart: {
      minGapMs: NPM_CONFIG.hard.minGapMs,
      maxPerBar: 14,
      holdRatioMin: 0.22,
      holdRatioMax: 0.28,
      holdMinDuration: 0.3,
      holdMaxDuration: 1.2,
      holdSegmentBars: 8,
      holdCooldownBars: 0,
      holdPerSegmentMax: 8,
      holdScoreMin: 0,
      chordScoreMin: 0.3,
      chordRatioMin: 0.18,
      chordRatioMax: 0.23,
      chordWindowBars: 2,
      chordPerWindowMax: 1,
      chordSizes: [2, 3, 4],
      quadClimaxOnly: true,
      fingerDifficulty: 'multi',
      downbeatThreshold: 0.14,
      onbeatThreshold: 0.26,
      offbeatThreshold: 0.32,
      densityEnvelope: false,
      twoBarGapSlots: 0,
      allowCrossShape: false,
      crossShapeWindowBars: 8,
      crossShapePerWindowMax: 0,
      quadChordMax: 2,
      quadChordRatioMax: 0.2,
    },
  },
  expert: {
    label: 'Expert',
    short: '高密度、跨手型、推荐严格判定',
    description: '目标 200 NPM（180～220），最小间隔 90ms，每小节最多 18 个 note；Hold 25–30%，Chord 20–25%；四指，1/8 切分，跨手型仅 build/drop，推荐严格判定（可在设置面板更改）。',
    judgeMode: 'strict',
    chart: {
      minGapMs: NPM_CONFIG.expert.minGapMs,
      maxPerBar: 18,
      holdRatioMin: 0.25,
      holdRatioMax: 0.3,
      holdMinDuration: 0.3,
      holdMaxDuration: 0.75,
      holdSegmentBars: 8,
      holdCooldownBars: 1,
      holdPerSegmentMax: 10,
      holdScoreMin: 0,
      chordScoreMin: 0.05,
      chordRatioMin: 0.2,
      chordRatioMax: 0.25,
      chordWindowBars: 1,
      chordPerWindowMax: 1,
      chordSizes: [2, 3, 4],
      quadClimaxOnly: false,
      fingerDifficulty: 'multi',
      downbeatThreshold: 0.06,
      onbeatThreshold: 0.14,
      offbeatThreshold: 0.28,
      densityEnvelope: true,
      twoBarGapSlots: 1,
      allowCrossShape: true,
      crossShapeWindowBars: 8,
      crossShapePerWindowMax: 2,
      quadChordMax: 5,
      quadChordRatioMax: 0.2,
    },
  },
  master: {
    label: 'Master',
    short: '高密度、多指硬性要求、推荐严格判定',
    description: 'Master：高密度、多指硬性要求、推荐严格判定（面板可改）。250～310 NPM（封顶 310），最小间隔 80ms，每小节最多 24 个 note；Hold 25–30%（≥0.3s），Chord 25–30%（每小节 ≤2 组），四/五/六键全曲 ≤8/≤4/≤1。',
    judgeMode: 'strict',
    chart: {
      minGapMs: NPM_CONFIG.master.minGapMs,
      maxPerBar: NPM_CONFIG.master.maxPerBar,
      holdRatioMin: 0.25,
      holdRatioMax: 0.3,
      holdMinDuration: 0.3,
      holdMaxDuration: 0.6,
      holdSegmentBars: 8,
      holdCooldownBars: 0,
      holdPerSegmentMax: 10,
      holdScoreMin: 0,
      chordScoreMin: 0.05,
      chordRatioMin: 0.25,
      chordRatioMax: 0.3,
      chordWindowBars: 1,
      chordPerWindowMax: 1,
      chordPerBarMax: 2,
      chordSizes: [2, 3, 4, 5],
      quadClimaxOnly: false,
      fingerDifficulty: 'multi',
      downbeatThreshold: 0.04,
      onbeatThreshold: 0.1,
      offbeatThreshold: 0.22,
      densityEnvelope: true,
      twoBarGapSlots: MASTER_RULES.twoBarGapSlots,
      allowCrossShape: true,
      crossShapeWindowBars: 8,
      crossShapePerWindowMax: 2,
      quadChordMax: MASTER_RULES.maxChordsBySize[4],
      quadChordRatioMax: 0.2,
    },
  },
};

export function normalizeDifficulty(value: unknown, fallback: Difficulty = 'normal'): Difficulty {
  return value === 'easy' || value === 'normal' || value === 'hard' || value === 'expert' || value === 'master'
    ? value
    : fallback;
}

/**
 * 兼容旧调用点：难度与指法独立后不再收紧玩家选择。
 * 指法上限只由玩家选项决定；Master 的多指硬性要求通过 stats.warnings 表达，不静默改选项。
 */
export function capFingerDifficulty(
  requested: FingerDifficulty,
  _difficulty: Difficulty,
): FingerDifficulty {
  return requested === 'two' || requested === 'multi' ? requested : 'standard';
}

/** 生成统计输出格式：一行摘要，便于四档对照。 */
export function formatDifficultyStats(input: {
  difficulty: Difficulty;
  total: number;
  tap: number;
  hold: number;
  chord: number;
  holdRatio: number;
  chordRatio: number;
  barMax: number;
  maxFingers: number;
  violations: number;
  quadChords?: number;
  quadRatio?: number;
  crossShapes?: number;
  fullBarPairs?: number;
  targetNpm?: number;
  actualNpm?: number;
  /** 玩家指法选项带来的实际上限；难度默认推荐值不再参与显示 */
  fingerLimit?: number;
}): string {
  const preset = DIFFICULTY_CONFIG[input.difficulty];
  const fingerLimit = input.fingerLimit ?? 4;
  const expertTail = input.difficulty === 'expert' || input.difficulty === 'master'
    ? ` quad=${input.quadChords ?? 0}(${((input.quadRatio ?? 0) * 100).toFixed(1)}%) ` +
      `cross=${input.crossShapes ?? 0} fullBarPairs=${input.fullBarPairs ?? 0}`
    : '';
  const npmTail = input.targetNpm == null || input.actualNpm == null
    ? ''
    : ` npm=${input.actualNpm.toFixed(1)}/${input.targetNpm} (${input.total} notes)`;
  return (
    `[${preset.label}]${npmTail} total=${input.total} tap=${input.tap} hold=${input.hold}(${(input.holdRatio * 100).toFixed(1)}%) ` +
    `chord=${input.chord}(${(input.chordRatio * 100).toFixed(1)}%) barMax=${input.barMax} ` +
    `maxFingers=${input.maxFingers}/${fingerLimit} violations=${input.violations}${expertTail}`
  );
}
