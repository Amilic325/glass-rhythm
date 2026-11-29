/**
 * 轨道编号：4 轨模式 0–3，6 轨模式 0–5。
 * 具体范围由 LANE_COUNT / chart.config.laneCount 决定，见 lanes.ts。
 */
export type Lane = number;

/** note 类型：单点 / 长条 / 双押 */
export type NoteType = 'tap' | 'hold' | 'chord';

/** 判定状态：待判定 → 已判定 → 已收尾（动画结束） */
export type NoteStatus = 'pending' | 'judged' | 'resolved';

/** 单次判定结果与 Hold 尾部结果（尾部只在实验性有尾判中产生） */
export type NoteResult = 'HIT' | 'BARELY' | 'MISS' | 'PERFECT' | 'GOOD' | null;
export type TailResult = 'HIT' | 'MISS' | null;
/** 长条模式：无尾判 / 有尾判 / 允许中间松手；'full' 只作为旧设置的兼容别名在运行时归一化。 */
export type HoldMode = 'no-tail' | 'with-tail' | 'allow-release';

interface BaseNote {
  /** 谱面内唯一 id，生成阶段按 type+时间+轨道确定，保证可复现 */
  id: string;
  /** 从音频 0 秒起算的秒数（Hold 等于 headTime，Chord 为共同时间） */
  time: number;
  lane: Lane;
  /** 轨道色，用于 note 内部染色 */
  color: string;
  /** 是否落在强拍（第 1 拍），用于视觉强调 */
  accent: boolean;
  /** 量化后的拍号，仅用于调试展示 */
  beat: number;
  type: NoteType;
  /** 规则升级理由，如 "long_note+steady_energy" / "strong_beat+climax" */
  reason?: string;
  /** 是否已经判定；一旦为 true 不再参与任何输入判定 */
  judged: boolean;
  /** 判定结果，未判定为 null */
  result: NoteResult;
  /** 判定生命周期状态 */
  status: NoteStatus;
}

/** 单点 note */
export interface TapNote extends BaseNote {
  type: 'tap';
}

/**
 * 长条 note：原子对象，头尾不可拆分。
 * time / headTime 相同；duration > 0；tailTime = headTime + duration。
 */
export interface HoldNote extends BaseNote {
  type: 'hold';
  headTime: number;
  duration: number;
  tailTime: number;
  /** 仅有尾判时填写；无尾判模式永远为 null */
  tailResult?: TailResult;
  /** 无尾判中途松手造成的失败；头判结果不改写 */
  holdBroken?: boolean;
}

/** 双押 note：同一 time 上多个不同 lane 的 note 共享 chordId */
export interface ChordNote extends BaseNote {
  type: 'chord';
  chordId: string;
  chordSize: number;
}

export type ChartNote = TapNote | HoldNote | ChordNote;

/** 能量峰值（生成端唯一消费的字段：time / strength，保持时间升序） */
export interface Onset {
  time: number;
  /** 归一化到 0~1 的相对强度；融合版中等于置信度 score */
  strength: number;
}

/** 频段代理音源标签：不是真实分轨，只用于采音优先级与可解释性 */
export type OnsetLabel = 'kick/bass' | 'hat/cymbal' | 'vocal/melody' | 'snare/percussion' | 'other';

/** 结构化候选事件：分析模块的核心输出，供调试可视化与生成端二次筛选 */
export interface OnsetCandidate {
  /** 原始 onset 时刻（秒），与 onsets[] 保持一致 */
  time: number;
  /** 量化到 1/4 拍网格后的时刻（秒） */
  quantizedTime: number;
  /** 融合置信度 0~1 */
  score: number;
  label: OnsetLabel;
  /** 触发时的低/中/高频能量（各自归一化 0~1） */
  band: { low: number; mid: number; high: number };
  /** 频谱通量峰值强度 0~1 */
  flux: number;
  /** 频谱平坦度 0~1 */
  flatness: number;
  /** 过零率 0~1 */
  zcr: number;
  /** 与最近 1/4 拍网格的量化误差（毫秒） */
  gridErrorMs: number;
  /** 是否落在第 1 / 3 拍 */
  isStrongBeat: boolean;
  /** 候选来源：全频 / 低频 / 高频峰值，或节拍预期位置补点 */
  source?: 'full' | 'low' | 'high' | 'expected';
  /** 段落加权前的原始分数（用于调试强段落是否被低估） */
  baseScore?: number;
  /** 强段落加权系数（1.0 或 1.1~1.2） */
  sectionBoost?: number;
  /** 局部能量在全曲 RMS 分位中的位置 */
  energyPercentile?: number;
  /** 低频冲击强度（低频通量 + 低频能量分位） */
  lowImpact?: number;
  /** 是否为低置信度预期补点 */
  expected?: boolean;
  /**
   * 人声倾向 0~1：频段占比 / 局部中频突出度 / 频谱平坦度 / 谐波峰稳定性 /
   * 过零率适中度 / 起音清晰度的可解释加权近似，不是真实人声分离。
   */
  vocalScore?: number;
}

/** 细分段落标签：规则识别，不用黑箱聚类 */
export type DetailedSectionLabel =
  | 'intro' | 'verse' | 'build' | 'chorus' | 'bridge' | 'outro' | 'gap';

/** 静音 / 低能量区（秒） */
export interface SilenceRegion {
  start: number;
  end: number;
  reason: 'low_energy' | 'fade_in' | 'lead_in' | 'tail';
}

/** 静音检测结果：所有候选过滤与边界留白都基于它 */
export interface SilenceAnalysis {
  regions: SilenceRegion[];
  /** 全局 RMS 中位数 × 配置比例 */
  threshold: number;
  medianEnergy: number;
  firstOnset: number;
  lastOnset: number;
  /** 被静音 / 边界规则丢弃的候选数 */
  droppedCandidates: number;
  /** 生成时使用的边界留白（毫秒），便于自检复用 */
  afterMs: number;
  beforeMs: number;
}

/** 段落切分结果：对外只暴露可解释字段，内部小节能映射回小节 */
export interface SongSection {
  startTime: number;
  endTime: number;
  label: DetailedSectionLabel;
  avgEnergy: number;
  /** 每小节平均 onset 数（调试展示用） */
  avgDensity: number;
  bars: number;
  /** 内部小节索引，便于把统计写回 barTargets */
  startBar: number;
  endBar: number;
  avgFlux: number;
  lowHighRatio: number;
  /** 人声主导度 0~1（中频占比 + 谐波性 + 峰稳定性，调试输出用） */
  vocalDominance?: number;
}

/** 单段实际 vs 目标密度的可解释统计 */
export interface SectionBreakdown {
  label: DetailedSectionLabel;
  bars: number;
  targetDensity: number;
  actualDensity: number;
  tap: number;
  hold: number;
  chord: number;
  /** Tap / Hold / Chord note 在本段 note 中的占比 */
  tapRatio: number;
  holdRatio: number;
  chordRatio: number;
  /** 分层保留统计：候选 / 保留 / 降级 / 删除 / 静音与预算丢弃 */
  candidates: number;
  kept: number;
  downgraded: number;
  deleted: number;
  droppedCandidates: number;
  /** 高分候选（score >= 0.6）的丢弃率；强段落要求 <= 0.10 */
  highScoreDropRate: number;
  /** 超出小节预算的高分候选数（正常取舍，不计入吞音率） */
  highScoreExcess: number;
  /** 本段候选平均 score（强段落应明显高于弱段落） */
  avgCandidateScore: number;
  /** 候选取不足目标 N 的小节数 */
  candidateInsufficientBars: number;
  /** 节拍预期位置补点数 / 最终保留的低置信度补点数 */
  expectedCandidates: number;
  lowConfidenceKept: number;
  /** 段落人声主导度与人声候选统计（人声主导段高 vocalScore 丢弃率须 <=10%） */
  vocalDominance: number;
  vocalCandidates: number;
  vocalKept: number;
  vocalRatio: number;
  highVocalCandidates: number;
  highVocalKept: number;
  highVocalDropped: number;
  highVocalDropRate: number;
  /** 高 vocalScore 候选因间隔 / 预算舍弃的拆分（调试用） */
  highVocalGapDropped?: number;
  highVocalBudgetDropped?: number;
  vocalBackfilled: number;
  /** 加权区间调度统计：保留 / 因间隔舍弃（分低分与高分） */
  scheduledKept: number;
  scheduledDropped: number;
  scheduledDroppedLow: number;
  scheduledDroppedHigh: number;
  scheduledGapDroppedLow: number;
  scheduledGapDroppedHigh: number;
  scheduledBudgetDropped: number;
  /** 本段最终落盘的 note 数（含 Chord 成员 / Hold 原子） */
  finalNotes: number;
  /** |实际-目标| / 目标，超过 0.3 时输出警告 */
  deviation: number;
  /** NPM 模式下本段分配的目标 note 数与实际 note 数 */
  targetNotes: number;
  actualNotes: number;
  targetNpm: number;
  actualNpm: number;
}

/** 逐小节密度决策：段落基准 + 局部强度修正的可解释记录 */
export interface BarDensityInfo {
  bar: number;
  label: DetailedSectionLabel;
  /** 平滑后的局部强度 0~1 */
  strength: number;
  /** 未平滑的原始强度 0~1 */
  strengthRaw: number;
  /** 难度对应的段落基准区间 [min,max] */
  range: readonly [number, number];
  /** 旧“只看标签”的目标密度，用于对比 */
  baseTarget: number;
  /** 强度修正后的目标密度 */
  target: number;
  /** 调度实际保留的候选数 */
  retained: number;
  /** 非静音区内高分候选数 / 保留数 */
  highScoreCandidates: number;
  highScoreKept: number;
  downgraded: number;
  deleted: number;
  /** 最终落盘 note 数（buildSectionStats 回填） */
  actual: number;
  /** 本小节非静音候选平均 score（强段落应高于弱段落） */
  avgScore?: number;
  /** 本小节人声主导度 / 人声候选数 / 人声候选保留数 */
  vocalDominance?: number;
  vocalCandidates?: number;
  vocalKept?: number;
  adjustment: 'none' | 'intro_boost' | 'verse_upreach' | 'chorus_dip' | 'boundary' | 'build_ramp' | 'gradient';
  /** NPM 总量约束分配到本小节的目标数（段落/强度只决定分配比例） */
  npmTarget: number;
}

/** 密度修正的四项校验结果 */
export interface DensityValidation {
  strongIntro: boolean;
  adjacentDelta: boolean;
  highScoreDrop: boolean;
  baselineRespect: boolean;
  maxAdjacentDelta: number;
  strongBarHighScoreDropRate: number;
  outOfBaselineBars: number;
  suggestions: string[];
}

/** 全曲 NPM（notes per minute）目标与实际物量的可解释统计 */
export interface NpmStats {
  difficulty: Difficulty;
  /** 目标 NPM 及允许区间 */
  targetNpm: number;
  minNpm: number;
  maxNpm: number;
  /** 歌曲时长（秒）/ 全曲目标总 note 数 / 实际总 note 数 */
  durationSec: number;
  targetNotes: number;
  totalNotes: number;
  actualNpm: number;
  /** 生效的最小间隔（毫秒） */
  minGapMs: number;
  /** 逐小节目标 vs 实际（调试开关显示） */
  barTargets: number[];
  barActual: number[];
  barLabels: DetailedSectionLabel[];
  /** 各段落实际 NPM */
  sections: {
    label: DetailedSectionLabel;
    bars: number;
    targetNotes: number;
    actualNotes: number;
    targetNpm: number;
    actualNpm: number;
    avgCandidateScore: number;
    candidateInsufficientBars: number;
    /** 人声主导度、人声候选占比与高 vocalScore 丢弃率 */
    vocalDominance?: number;
    vocalRatio?: number;
    highVocalDropRate?: number;
  }[];
  /** 全曲候选不足小节数与各段平均 score */
  candidateInsufficientBars: number;
  candidateAvgScoreBySection: { label: DetailedSectionLabel; avgScore: number }[];
  /** 高 NPM 段落高置信度候选丢弃率、降级/删除数 */
  highScoreDropRate: number;
  downgraded: number;
  deleted: number;
  /** 是否落在允许区间，未达标原因（指法上限 / 最小间隔 / 候选不足 / 超出上限） */
  inRange: boolean;
  reasons: string[];
  warnings: string[];
}

/** 段落 + 静音的统计输出 */
export interface SectionStats {
  sections: SongSection[];
  breakdown: SectionBreakdown[];
  silence: SilenceAnalysis;
  notesInSilence: number;
  silenceTimes: number[];
  warnings: string[];
  /** 全曲调度汇总与舍弃候选分数分布（5 档） */
  scheduling: {
    candidates: number;
    kept: number;
    dropped: number;
    droppedLow: number;
    droppedHigh: number;
    gapDroppedLow: number;
    gapDroppedHigh: number;
    budgetDropped: number;
    histogram: number[];
  };
  /** 逐小节强度 / 密度决策明细 */
  barDensity: BarDensityInfo[];
  /** 强度修正是否开启（关闭时只按段落基准） */
  strengthCorrectionEnabled: boolean;
  /** 四项规则校验与调参建议 */
  densityValidation: DensityValidation;
  /** NPM 总量统计（由生成端回填） */
  npm?: NpmStats;
}

/** 分析统计：各标签数量、难度可采数、置信度与丢弃原因 */
export interface AnalysisStats {
  totalPeaks: number;
  accepted: number;
  droppedLowScore: number;
  droppedGridError: number;
  droppedDense: number;
  avgScore: number;
  labelCounts: Record<OnsetLabel, number>;
  /** 按三档收录阈值估算的可采候选数（最终 note 数仍由 chart.ts 决定） */
  difficultyPicks: Record<Difficulty, number>;
  /** 人声倾向统计（仅权重，不代表真实分轨） */
  vocal?: {
    avgVocalScore: number;
    highVocalCandidates: number;
    /** 低置信度但高人声倾向的弱候选数（供人声主导段补采） */
    weakPool: number;
  };
  /** 各来源进入合并前的峰值数，用于核对弱起音 / 分频段召回是否生效 */
  peakSources: { full: number; low: number; high: number; expected: number };
  /** 80ms 内多来源候选合并的数量 */
  mergedDuplicates: number;
  analysisMs: number;
  chunkCount: number;
}

/** BPM 检测详情：记录库原始值与八度纠错后的采用值 */
export interface BpmDetection {
  /** 分析器直接给出的 BPM（纠错前） */
  rawBpm: number;
  /** 实际用于生成谱面的 BPM */
  adoptedBpm: number;
  /** 库的置信度；自定义 BPM 范围或纯手动模式为 null */
  confidence: number | null;
  corrected: boolean;
  source: 'library' | 'fallback' | 'manual';
  /** 置信度不足或来源不可靠时为 true，UI 应提示用户确认 */
  lowConfidence: boolean;
  /** 例如：检测值 172 → 采用 86 */
  note: string;
}

/** 音频分析结果 */
export interface AnalysisData {
  duration: number;
  bpm: number;
  /** 0~1，越高说明节拍越稳定 */
  confidence: number;
  /** 第一拍相对音频起点的相位（秒） */
  phase: number;
  onsets: Onset[];
  /** onset 强度包络（兼容旧逻辑） */
  envelope: Float32Array;
  frameTimes: Float32Array;
  analysisMs: number;
  detection: BpmDetection;
  /** 以下为 Hold/Chord 规则升级用的轻量特征，与 frameTimes 对齐；旧数据可缺省 */
  rms?: Float32Array;
  lowHighRatio?: Float32Array;
  flatness?: Float32Array;
  /** 融合分析新增特征（可选，生成端不依赖；仅用于可视化与调试） */
  flux?: Float32Array;
  zcr?: Float32Array;
  bandLow?: Float32Array;
  bandMid?: Float32Array;
  bandHigh?: Float32Array;
  /** 结构化候选事件：按置信度筛选后的完整特征向量 */
  candidates?: OnsetCandidate[];
  /** 逐帧谐波峰稳定性 0~1（与 frameTimes 对齐，人声倾向/段落主导度用） */
  harmonicity?: Float32Array;
  /** 低置信度但高人声倾向的弱候选，默认不进入正式候选池，供段落层补采 */
  vocalPool?: OnsetCandidate[];
  analysisStats?: AnalysisStats;
}

/** 难度档位：共用同一份 onset 候选与段落包络，只改变 NPM 目标与取舍强度 */
export type Difficulty = 'easy' | 'normal' | 'hard' | 'expert' | 'master';

/** 指法难度：双指 / 标准 / 多指 */
export type FingerDifficulty = 'two' | 'standard' | 'multi';

/**
 * 判定预设：设置面板是唯一来源。前四项是 renderer 预设，'custom' 使用下面的毫秒窗口。
 * 'expert' 只用于旧谱 / 旧设置的兼容读取，新面板不再展示该选项。
 */
export type JudgePreset = 'lenient' | 'standard' | 'strict' | 'expert' | 'custom';

/** 最终生效的判定窗口（毫秒半宽）；Perfect < Great < Good */
export interface JudgeWindows {
  perfect: number;
  great: number;
  good: number;
}

/** 生成谱面前确认的四项设置；与 localStorage 的 rhythm.genSettings 对应 */
export interface GenSettings {
  laneCount: number;
  fingerMode: FingerDifficulty;
  difficulty: Difficulty;
  judgePreset: JudgePreset;
  /** 仅 judgePreset='custom' 时使用；其余档位按预设常量解析 */
  judgeWindows?: JudgeWindows;
  /** 玩家是否手动改过判定：true 时切难度只提示推荐、不覆盖 */
  judgeManuallySet?: boolean;
}

/**
 * 手型白名单，轨道使用 0-based（UI 展示时 +1）。
 * 可在运行时整体替换以调整允许的组合，不改判定核心。
 */
export interface FingerWhitelist {
  /** 两键组合，如 [0,1] = 1-2 轨 */
  pairs: number[][];
  /** 三键组合，如 [0,1,2] = 1-2-3 轨 */
  triples: number[][];
  /** 四键组合 */
  quads: number[][];
  /** 五键组合（6 轨模式专用；4 轨模式为空数组） */
  quints?: number[][];
}

/** 指法约束的可配置输入 */
export interface FingerConfig {
  difficulty: FingerDifficulty;
  /** 开启时只允许白名单中的相邻 / 对称组合 */
  handShapeConstraint: boolean;
  /** 可选：覆盖默认白名单 */
  whitelist?: FingerWhitelist;
  /** 可选：覆盖预设的四键 Chord 全曲上限（Expert 为 5） */
  quadMax?: number;
  /** 可选：覆盖“四键只在高潮”的预设（Expert 允许非高潮，由比例上限约束） */
  quadClimaxOnly?: boolean;
  /** 轨道数（4 / 6）；不传时按 LANE_COUNT */
  laneCount?: number;
  /** 以下覆盖项由 chart.ts 按谱面难度与轨道数写入，指法 UI 只能收紧不能放宽 */
  maxConcurrent?: number;
  maxChordSize?: number;
  triplePer8BarsMax?: number;
  quadPer4BarsMax?: number;
  quintPerSongMax?: number;
}

/** 某一时刻的指法占用快照 */
export interface FingerMoment {
  time: number;
  /** 被 Hold 占用的轨道（0-based） */
  held: number[];
  /** 该时刻新按下且不在 held 中的轨道 */
  fresh: number[];
  /** held ∪ fresh，即所需手指按下的全部轨道 */
  lanes: number[];
  /** 所需手指数 = heldLanes 数量 + 新增轨道数 */
  fingers: number;
}

/** 生成后指法统计与自检 */
export interface FingerStats {
  difficulty: FingerDifficulty;
  /** 实测最大同时手指数 */
  maxConcurrent: number;
  /** 统一时间轴扫描的冲突分类计数（A–F），由 scanFingerConflicts 输出 */
  conflictCounts?: Record<'A' | 'B' | 'C' | 'D' | 'E' | 'F', number>;
  /** 闸门累计迭代次数（含各阶段）；正常生成应为有限小值 */
  gateIterations?: number;
  /** 闸门累计删除数 / 降级数 */
  gateDropped?: number;
  gateDowngraded?: number;
  /** 按需求口径 A–E 的成因计数（可重叠）与主因计数 */
  gateCauseCounts?: Record<'A' | 'B' | 'C' | 'D' | 'E' | 'F', number>;
  gatePrimaryCauseCounts?: Record<'A' | 'B' | 'C' | 'D' | 'E' | 'F', number>;
  /** 最终输出的剩余时间轴冲突数（必须 0） */
  gateFinalConflicts?: number;
  /** 最终输出的 Hold 同轨重叠数（必须 0） */
  gateHoldLaneOverlaps?: number;
  /** 难度上限 */
  limit: number;
  /** 下标为手指数（1–4）的出现次数分布 */
  distribution: number[];
  /** 超过难度上限的时刻数（应为 0） */
  violations: number;
  /** 不在手型白名单内的时刻数（应为 0） */
  forbiddenShapes: number;
  /** chordSize 与实际成员数不符的 Chord 组数（应为 0） */
  incompleteChords: number;
  /** Hold 持续期内同轨出现其他 note 的次数（应为 0） */
  holdLaneConflicts: number;
  /** 过滤后 note 数低于原谱 60% 时为 true */
  sparseWarning: boolean;
  /** 实际出现的最大 Chord 成员数 */
  maxChordSize: number;
  /** 四键 Chord 全局数量（Hard 上限 3） */
  quadCount: number;
  /** 五键 Chord 全局数量（6 轨 Expert 上限 3） */
  quintCount?: number;
  /** 实际轨道数，便于 UI 展示 4/6 轨 */
  laneCount?: number;
}

/**
 * 可调谱面参数。默认值见 chart.ts 的 DIFFICULTY_PRESETS。
 * minGapMs / holdMinDuration / holdMaxDuration / holdRatioMax /
 * chordRatioMax / chordPerBarMax / chordCooldownMs 均可在 options.config 中覆盖。
 */
export interface ChartConfig {
  difficulty: Difficulty;
  /** 轨道数（4 / 6），默认 LANE_COUNT；所有轨道分配都读取该值 */
  laneCount: number;
  /** 任意两个不同时间点 note 的最小间隔（毫秒） */
  minGapMs: number;
  /** 每小节最多 note 数（含 Chord 成员） */
  maxPerBar: number;
  /** Hold 最短时长（秒） */
  holdMinDuration: number;
  /** Hold 最长时长（秒），按难度配置，最长不超过两小节 */
  holdMaxDuration: number;
  /** Hold 时长量化：4 = 1/4 拍，8 = 1/8 拍 */
  holdGridDivisions: 4 | 8;
  /** Hold 占全部 note 的目标下限（默认 0.15，上限受 holdRatioMax 约束） */
  holdRatioMin: number;
  /** Hold 占全部 note 的最大比例 */
  holdRatioMax: number;
  /** 全曲分段长度（小节），默认 8；短曲会自动缩短到 4 */
  holdSegmentBars: number;
  /** 两个 Hold 起点之间的全局冷却（小节），默认 4 */
  holdCooldownBars: number;
  /** 单个分段最多生成的 Hold 数，默认 2 */
  holdPerSegmentMax: number;
  /** Hold / Chord 特征升级门槛（分数低于该值不升级） */
  holdScoreMin: number;
  chordScoreMin: number;
  /** Chord note（不是组）占全部 note 的目标下限（短曲可能达不到） */
  chordRatioMin: number;
  /** Chord note（不是组）占全部 note 的最大比例 */
  chordRatioMax: number;
  /** 每小节最多 Chord 组数 */
  chordPerBarMax: number;
  /** 每 chordWindowBars 小节最多 chordPerWindowMax 组 Chord（Easy 8/1 / Normal 4/1 / Hard 2/1） */
  chordWindowBars: number;
  chordPerWindowMax: number;
  /** 允许的 Chord 成员数，如 [2] / [2,3] / [2,3,4] */
  chordSizes: readonly number[];
  /** 四键 Chord 只允许高潮段 */
  quadClimaxOnly: boolean;
  /** Chord 组之间、Chord 后同轨 note 的缓冲时间（毫秒） */
  chordCooldownMs: number;
  /** Hold 头尾同轨保护时间（毫秒） */
  holdGuardMs: number;
  /** 候选点收录阈值：强拍 / 正拍 / 反拍，越低越容易收录 */
  downbeatThreshold: number;
  onbeatThreshold: number;
  offbeatThreshold: number;
  /** 指法难度：过滤阶段按最坏情况（Hold 占满持续时间）约束 */
  fingerDifficulty: FingerDifficulty;
  /** 手型约束：只允许相邻 / 对称的轨道组合 */
  handShapeConstraint: boolean;
  /** Expert：按同一份段落能量包络限制verse/outro密度，build/drop保留满密度 */
  densityEnvelope: boolean;
  /** Expert：每 N 小节预留的半拍空位数量（保证不连续满密度） */
  twoBarGapSlots: number;
  /** Expert：跨手型二键（1-3 / 2-4）是否允许 */
  allowCrossShape: boolean;
  /** Expert：跨手型组合只允许在 build / drop 段落 */
  crossShapeSections: readonly ('build' | 'drop')[];
  /** Expert：跨手型组合每 N 小节上限 */
  crossShapeWindowBars: number;
  crossShapePerWindowMax: number;
  /** Expert：四键 Chord 全曲上限，且不超过总 Chord 组的 quadChordRatioMax */
  quadChordMax: number;
  quadChordRatioMax: number;
  /** 静音检测：RMS 低于全局中位数该比例视为低能量 */
  silenceEnergyRatio: number;
  /** 连续低能量至少该时长（毫秒）才标记为静音区 */
  silenceMinMs: number;
  /** 淡入段需连续高于阈值该时长（毫秒）才结束 */
  fadeConfirmMs: number;
  /** 静音区结束后第一个 note 的最小延迟（毫秒） */
  silenceAfterMs: number;
  /** 静音区开始前最后一个 note 的最小提前量（毫秒） */
  silenceBeforeMs: number;
  /** 段落识别：滑动窗口 / 最短 / 最长（小节） */
  sectionWindowBars: number;
  sectionMinBars: number;
  sectionMaxBars: number;
  /** 是否启用按段落的目标密度包络 */
  sectionEnvelope: boolean;
  seed: number;
}

/** 谱面生成参数（保留旧字段以兼容既有调用） */
export interface GenerateOptions {
  /** 传入则使用固定 BPM 兜底模式 */
  bpm?: number;
  seed?: number;
  /** 旧接口：最小间隔（秒） */
  minGap?: number;
  /** 新接口：最小间隔（毫秒） */
  minGapMs?: number;
  /** 轨道数（4 / 6）；不传按 LANE_COUNT */
  laneCount?: number;
  maxPerBar?: number;
  difficulty?: Difficulty;
  /** 生成前由设置面板确认的最终判定预设，不读取难度自带判定字段 */
  judgePreset?: JudgePreset;
  /** 最终生效的判定窗口（毫秒）；与 judgePreset 一起写入谱面 meta */
  judgeWindows?: JudgeWindows;
  /** 长条判定模式，只写入 meta，不改变 note 生成与物量 */
  holdMode?: HoldMode;
  /** 有尾判窗口（毫秒，±值），只写入 meta */
  tailWindowMs?: number;
  /** 细粒度参数覆盖，优先级高于 difficulty 预设与顶层字段 */
  config?: Partial<ChartConfig>;
}

/** Hold 原子完整性：所有计数在生成结果中必须为 0 */
export interface HoldIntegrity {
  nullHeadTime: number;
  invalidDuration: number;
  tailBeforeHead: number;
  /** 出现 tail 数据但没有 head 的孤立尾部（本实现不产出独立尾 note，恒为 0） */
  orphanTail: number;
  duplicateIds: number;
  /** 违规 note 的 id，便于控制台与调试面板列出 */
  badIds: string[];
}

/** 生成后每个 Hold 的可检查明细 */
export interface HoldDetail {
  id: string;
  headTime: number;
  tailTime: number;
  duration: number;
  /** 所在小节（从 0 开始） */
  bar: number;
  reason: string;
}

/** Expert 专项统计：密度包络、跨手型与四键上限的可解释输出 */
export interface ExpertStats {
  /** 每小节 note 数（含 Chord 成员） */
  barDensity: number[];
  /** 连续两个小节都达到 maxPerBar 的对数（应为 0） */
  fullBarPairs: number;
  /** 跨手型二键组合（1-3 / 2-4）出现的 Chord 组数 */
  crossShapeCount: number;
  /** 跨手型组合按段落分布；verse/outro 应为 0 */
  crossShapeBySection: Record<'verse' | 'build' | 'drop' | 'outro', number>;
  /** 四键 Chord 组数 / 全部 Chord 组数 */
  quadChordRatio: number;
  /** 共享段落包络下四个段落的平均密度 */
  sectionDensity: Record<'verse' | 'build' | 'drop' | 'outro', number>;
  /** 每两小节预留的半拍空位是否全部落实 */
  gapSlots: number;
}

/** Master 专项统计：多指硬性要求 / 大和弦配额 / 防乱约束的可解释输出 */
export interface MasterStats {
  /** 三键及以上 Chord 组数 / 全部 Chord 组数 */
  triplePlusGroups: number;
  triplePlusRatio: number;
  /** 四键及以上 Chord 组数 */
  quadPlusGroups: number;
  /** 五键 / 六键 Chord 组数（六键当前封顶但不主动生成） */
  quintGroups: number;
  sextGroups: number;
  /** 五键及以上 Chord 所在小节是否都在最强高潮段且满足前后隔离 */
  highTierClimaxOnly: boolean;
  /** 连续两个小节都满密度的对数（应为 0） */
  fullBarPairs: number;
  /** 每两小节预留的半拍空隙数 */
  gapSlots: number;
  /** 跨手型组合按段落分布；verse/outro 应为 0 */
  crossShapeBySection: Record<'verse' | 'build' | 'drop' | 'outro', number>;
  /** 最强高潮段小节索引（用于五/六键定位） */
  climaxBars: number[];
  /** 未达标原因（双指 / 配额 / 小节容量等） */
  warnings: string[];
}

/** 生成后的统计与自检结果 */
export interface ChartStats {
  tap: number;
  hold: number;
  /** Chord 组数（一组两个 note 计为 1） */
  chordGroups: number;
  chordNotes: number;
  total: number;
  holdRatio: number;
  /** Hold 在歌曲前 25% / 中段 / 后 25% 的数量分布 */
  holdDistribution: { early: number; middle: number; late: number };
  /** 每条 Hold 的时间、时长、小节与生成理由 */
  holdDetails: HoldDetail[];
  chordRatio: number;
  chordPerBarAvg: number;
  chordPerBarMax: number;
  /** 每小节 note 密度（含 Chord 成员）的最大值 / 平均值 */
  barDensityMax: number;
  barDensityAvg: number;
  /** 每 N 小节 Chord 组数超限的次数（应为 0） */
  chordWindowViolations: number;
  /** 以下三项在生成结束时都应归零 */
  holdOverlapConflicts: number;
  sameLaneChordConflicts: number;
  minGapViolations: number;
  /** Hold 原子完整性：空 head / duration<=0 / tail<=head / 孤立尾 / 重复 id */
  nullHeadTime: number;
  invalidDuration: number;
  tailBeforeHead: number;
  orphanTail: number;
  duplicateIds: number;
  /** 过滤阶段删除 / 降级的 note 数 */
  dropped: number;
  downgraded: number;
  /** 指法难度的实测统计与违规自检 */
  finger: FingerStats;
  /** Expert 专项统计；其他档位为 undefined */
  expert?: ExpertStats;
  /** Master 专项统计；其他档位为 undefined */
  master?: MasterStats;
  /** 静音检测 / 段落识别 / 密度包络的可解释统计 */
  sections?: SectionStats;
  /** NPM 目标 / 实际 / 段落分布 / 未达标原因 */
  npm?: NpmStats;
  /** 低调日志：回退与删除原因 */
  log: string[];
}

export interface ChartResult {
  notes: ChartNote[];
  bpm: number;
  phase: number;
  seed: number;
  elapsedMs: number;
  manual: boolean;
  config: ChartConfig;
  stats: ChartStats;
  /** 旧谱缺省 no-tail；运行时据此切换长条判定模式 */
  holdMode?: HoldMode;
  tailWindowMs?: number;
  /** 旧谱缺省按当前设置面板；运行时据此复现同一判定 */
  judgePreset?: JudgePreset;
  judgeWindows?: JudgeWindows;
}

export type StatusKind = 'idle' | 'ready' | 'loading' | 'success' | 'error';
