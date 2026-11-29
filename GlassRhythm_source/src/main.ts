/**
 * 应用入口：负责 DOM 事件、状态机、分析流程编排与逐帧循环。
 * 所有音频/封面都只在浏览器本地读取，不会上传到任何服务器。
 */
import './styles.css';
import { initHoldDiag, holdDiag } from './holdDiag';
import {
  LANE_TOUCH_GLOW_CONFIG,
  clearLaneTouchGlow,
  installLaneTouchGlow,
  laneTouchGlowSnapshot,
  rebindLaneTouchGlow,
} from './laneTouchGlow';
import { analyzeBuffer, decodeAudio, AnalysisError, type ProgressFn } from './analyzer';
import { drawAnalysisViz } from './analysis-viz';
import { generateChart } from './chart';
import { AudioPlayer } from './player';
import { HitSoundManager } from './hitSounds';
import { mountHitSoundUI } from './hitSoundsUI';
import { AutoPlayController } from './autoPlay';
import { SoundStore } from './soundStore';
import { HIT_FEEDBACK_CONFIG, isCoarsePointer } from './hitFeedback';
import { PLAY_ZOOM_CONFIG, installPlayZoom } from './playZoom';
import { DENSE_RENDER_CONFIG, shouldAutoLowFx } from './denseRender';
import {
  RhythmRenderer,
  DEFAULT_APPROACH_TIME,
  MIN_APPROACH_TIME,
  MAX_APPROACH_TIME,
  clampApproachTime,
  classifyJudgement,
  multiplierToApproachTime,
  approachTimeToMultiplier,
  mapTimeToY,
  type DebugSnapshot,
} from './renderer';
import {
  JUDGE_PRESET_LABELS,
  formatJudgeWindows,
  normalizeJudgePreset,
  normalizeJudgeWindows,
  presetWindowsMs,
  resolveJudgeWindows,
  validateJudgeWindows,
} from './judgeWindows';
import {
  readCalibration,
  writeCalibration,
  computeOffsetMs,
  filterValidDeltas,
  describeOffset,
  formatOffsetLabel,
  normalizeOffsetMs,
  nearestBeatIndex,
  scheduleMetronome,
  COUNT_IN_BEATS,
  TOTAL_BEATS,
  BEAT_INTERVAL,
  MAX_DELTA_MS,
  MIN_VALID_TAPS,
  type CalibrationStatus,
} from './calibration';
import { getFingerPreset, normalizeFingerDifficulty, setHoldTailPaddingMs } from './fingering';
import {
  describeCombination,
  describeHoldMode,
  effectiveJudgeWindows,
  genSettingNotes,
  normalizeHoldMode,
  normalizeTailWindowMs,
  readGenSettings,
  readJudgeSettings,
  validateGenSettings,
  writeJudgeSettings,
  writeGenSettings,
  HOLD_MODE_KEY,
  HOLD_WINDOW_KEY,
} from './genSettings';
import {
  LANE_COUNT,
  LANE_COUNT_OPTIONS,
  laneKeyLabel,
  normalizeLaneCount,
  readLaneCount,
  readLaneKeys,
  resolveLaneKeys,
  writeLaneCount,
  writeLaneKeys,
  type LaneCount,
} from './lanes';
import {
  makeManualCover,
  readEmbeddedCover,
  releaseCoverUrl,
  supportsBackdropFilter,
  type CoverArtwork,
} from './cover';
import { clamp } from './random';
import {
  DENSITY_BASE_RANGES,
  DENSITY_SWING,
  STRENGTH_CONFIG,
  STRENGTH_WEIGHTS,
  formatStrengthCurves,
  setStrengthCorrection,
} from './sections';
import {
  DIFFICULTY_CONFIG,
  MASTER_RULES,
  normalizeDifficulty,
} from './difficulty';
import {
  ComboTracker,
  ComboDisplay,
  DEFAULT_COMBO_TICK_INTERVAL,
  DEFAULT_TAIL_GRACE_MS,
} from './combo';
import {
  ResultTracker,
  ResultDisplay,
  DEFAULT_RESULT_CONFIG,
  type ResultMeta,
} from './result';
import { calculateRank, RANK_CONFIG, rankPriority } from './rank';
import {
  loadChart,
  validateChart,
  describeIssues,
  downloadChart,
  chartFileName,
  toChartFile,
  toChartResult,
  type ChartFile,
} from './chartIO';
import {
  MAX_STORED_CHARTS,
  appendRecord,
  bestRecord,
  clearRecords,
  deleteStoredChart,
  filterRecords,
  groupRecords,
  readChartLibrary,
  readRecords,
  saveChartToLibrary,
} from './storage';
import type {
  AnalysisData,
  ChartResult,
  Difficulty,
  GenSettings,
  HoldMode,
  JudgePreset,
  JudgeWindows,
  StatusKind,
} from './types';

initHoldDiag();

const byId = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`缺少 DOM 节点: ${id}`);
  return element as T;
};

/** 地址栏伸缩时把可视视口高度写入 CSS 变量，避免 100vh 跳变露出底色。 */
function syncAppHeight(): void {
  const height = window.visualViewport?.height ?? window.innerHeight;
  document.documentElement.style.setProperty('--app-height', `${Math.round(height)}px`);
}
syncAppHeight();
window.visualViewport?.addEventListener('resize', syncAppHeight);
window.addEventListener('resize', syncAppHeight);

// ---------- DOM ----------
const backdrop = byId('backdrop');
const bgImage = byId<HTMLImageElement>('bgImage');
const coverChip = byId('coverChip');
const coverThumb = byId<HTMLImageElement>('coverThumb');
const songTitle = byId<HTMLInputElement>('songTitle');
const bpmValue = byId('bpmValue');
const noteValue = byId('noteValue');
const elapsedValue = byId('elapsedValue');
const judgeValue = byId('judgeValue');
const maxComboValue = byId('maxComboValue');
const statusPill = byId('statusPill');
const statusText = byId('statusText');
const statusDetail = byId('statusDetail');
const detectionNote = byId('detectionNote');
const chartStats = byId('chartStats');
const emptyState = byId('emptyState');
const timeReadout = byId('timeReadout');

const audioInput = byId<HTMLInputElement>('audioInput');
const coverInput = byId<HTMLInputElement>('coverInput');
const audioBtn = byId<HTMLButtonElement>('audioBtn');
const testBtn = byId<HTMLButtonElement>('testBtn');
const coverBtn = byId<HTMLButtonElement>('coverBtn');
const generateBtn = byId<HTMLButtonElement>('generateBtn');
const generateDialog = byId('generateDialog');
const generateConfirmBtn = byId<HTMLButtonElement>('generateConfirmBtn');
const generateCancelBtn = byId<HTMLButtonElement>('generateCancelBtn');
const genStrengthToggle = byId<HTMLInputElement>('genStrengthCorrection');
const generateHint = byId('generateHint');
const generateError = byId('generateError');
const generateLaneOptions = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.generate-option[data-gen-lane]'),
);
const generateFingerOptions = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.generate-option[data-gen-finger]'),
);
const generateChartOptions = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.generate-option[data-gen-chart]'),
);
const generateJudgeOptions = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.generate-option[data-gen-judge]'),
);
const playBtn = byId<HTMLButtonElement>('playBtn');
const restartBtn = byId<HTMLButtonElement>('restartBtn');

/** 播放按钮用图形表达状态：三角形=播放，双竖线=暂停；不改写按钮内的 SVG。 */
function setPlayIcon(playing: boolean): void {
  playBtn.classList.toggle('is-playing', playing);
  const label = playing ? '暂停' : '播放';
  playBtn.setAttribute('aria-label', label);
  playBtn.title = playing ? '暂停（空格）' : '播放 / 暂停（空格）';
}

const manualGroup = byId('manualGroup');
const manualBpm = byId<HTMLInputElement>('manualBpm');
const manualBtn = byId<HTMLButtonElement>('manualBtn');
const tapBtn = byId<HTMLButtonElement>('tapBtn');
const skipAuto = byId<HTMLInputElement>('skipAuto');
const difficulty = byId<HTMLSelectElement>('difficulty');
const chartDifficulty = byId<HTMLSelectElement>('chartDifficulty');
const chartDifficultyButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.chart-difficulty-option[data-chart-difficulty]'),
);
const chartDifficultyHint = byId('chartDifficultyHint');
const judgePresetHint = byId('judgePresetHint');
const judgeWindowValue = byId('judgeWindowValue');
const customJudgeRow = byId('customJudgeRow');
const judgePerfect = byId<HTMLInputElement>('judgePerfect');
const judgeGreat = byId<HTMLInputElement>('judgeGreat');
const judgeGood = byId<HTMLInputElement>('judgeGood');
const generateJudgeWindow = byId('generateJudgeWindow');
const tailMode = byId<HTMLSelectElement>('tailMode');
const holdModeHint = byId('holdModeHint');
const completionBonus = byId<HTMLInputElement>('completionBonus');
const coverBreathToggle = byId<HTMLInputElement>('coverBreath');
const perfLowFxToggle = byId<HTMLInputElement>('perfLowFx');
const perfHoldFxToggle = byId<HTMLInputElement>('perfHoldFx');
const debugToggle = byId<HTMLInputElement>('debugToggle');
const debugPanel = byId('debugPanel');
const analysisVizToggle = byId<HTMLInputElement>('analysisVizToggle');
const analysisVizPanel = byId('analysisVizPanel');
const analysisVizCanvas = byId<HTMLCanvasElement>('analysisVizCanvas');
const analysisVizLegend = byId('analysisVizLegend');
const analysisVizStats = byId('analysisVizStats');
const debugRecent = byId('debugRecent');
const debugPending = byId('debugPending');
const debugAnomaly = byId('debugAnomaly');
const debugMode = byId('debugMode');
const debugCombo = byId('debugCombo');
const debugComboHolds = byId('debugComboHolds');
const volumeInput = byId<HTMLInputElement>('volume');
const dropOverlay = byId('dropOverlay');
const speedRange = byId<HTMLInputElement>('speedRange');
const speedValue = byId('speedValue');
const approachTimeValue = byId('approachTimeValue');
const speedPresets = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.speed-presets [data-speed]'),
);
const previewStage = byId('previewStage');
const previewJudge = byId('previewJudge');
const previewNotes = Array.from(previewStage.querySelectorAll<HTMLElement>('.preview-note'));

const calibrationOverlay = byId('calibrationOverlay');
const calibIntro = byId('calibIntro');
const calibRunning = byId('calibRunning');
const calibResult = byId('calibResult');
const calibStep = byId('calibStep');
const calibRing = byId('calibRing');
const calibBeatLabel = byId('calibBeatLabel');
const calibFeedback = byId('calibFeedback');
const calibProgress = byId('calibProgress');
const calibResultTitle = byId('calibResultTitle');
const calibResultValue = byId('calibResultValue');
const calibResultDetail = byId('calibResultDetail');
const calibSamples = byId('calibSamples');
const calibManual = byId('calibManual');
const calibManualRange = byId<HTMLInputElement>('calibManualRange');
const calibManualValue = byId('calibManualValue');
const calibAcceptBtn = byId<HTMLButtonElement>('calibAcceptBtn');
const offsetRange = byId<HTMLInputElement>('offsetRange');
const offsetValue = byId('offsetValue');
const offsetStatus = byId('offsetStatus');

const comboDisplayRoot = byId('comboDisplay');
const comboTickRange = byId<HTMLInputElement>('comboTickRange');
const comboTickValue = byId('comboTickValue');
const comboBeatBtn = byId<HTMLButtonElement>('comboBeatBtn');
const comboGraceRange = byId<HTMLInputElement>('comboGraceRange');
const comboGraceValue = byId('comboGraceValue');
const comboGraceRow = byId('comboGraceRow');

const fingerMaxKeys = byId('fingerMaxKeys');
const fingerDescription = byId('fingerDescription');
const fingerHint = byId('fingerHint');
const fingerComboHint = byId('fingerComboHint');
const handShapeToggle = byId<HTMLInputElement>('handShapeToggle');
const fingerPresets = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.finger-presets [data-finger]'),
);

// 4 / 6 轨设置：轨道 DOM 由 applyLaneCount 按当前轨道数重建
const laneContainer = byId('lanes');
const laneKeyInputs = byId('laneKeyInputs');
const laneCountLabel = byId('laneCountLabel');
const laneHint = byId('laneHint');
const laneCountButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.lane-count-option[data-lane-count]'),
);
const regenLaneButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.lane-count-option[data-regen-lane-count]'),
);

const finishBtn = byId<HTMLButtonElement>('finishBtn');
const resultOverlay = byId('resultOverlay');
const resultNextBtn = byId<HTMLButtonElement>('resultNextBtn');
const resultJudgeMode = byId('resultJudgeMode');

const saveChartBtn = byId<HTMLButtonElement>('saveChartBtn');
const openLibraryBtn = byId<HTMLButtonElement>('openLibraryBtn');
const openRecordsBtn = byId<HTMLButtonElement>('openRecordsBtn');
const chartAudioInput = byId<HTMLInputElement>('chartAudioInput');
const audioPrompt = byId('audioPrompt');
const audioPromptText = byId('audioPromptText');
const audioPromptPickBtn = byId<HTMLButtonElement>('audioPromptPickBtn');
const audioPromptReuseBtn = byId<HTMLButtonElement>('audioPromptReuseBtn');
const libraryOverlay = byId('libraryOverlay');
const tabChartsBtn = byId<HTMLButtonElement>('tabChartsBtn');
const tabRecordsBtn = byId<HTMLButtonElement>('tabRecordsBtn');
const chartListPanel = byId('chartListPanel');
const recordListPanel = byId('recordListPanel');
const chartListSummary = byId('chartListSummary');
const chartList = byId('chartList');
const recordList = byId('recordList');
const recordFilter = byId<HTMLInputElement>('recordFilter');
const clearRecordsBtn = byId<HTMLButtonElement>('clearRecordsBtn');
const clearConfirm = byId('clearConfirm');
const clearConfirmYes = byId<HTMLButtonElement>('clearConfirmYes');
const clearConfirmNo = byId<HTMLButtonElement>('clearConfirmNo');
const closeLibraryBtn = byId<HTMLButtonElement>('closeLibraryBtn');

// ---------- 状态 ----------
const player = new AudioPlayer();
// 自定义打击音效：新增独立管理层，复用 player 的音效总线，判定链路保持原样
const hitSounds = new HitSoundManager(player.context, player.sfxBus, new SoundStore());
const renderer = new RhythmRenderer(byId('stage'));
// Combo 只订阅 renderer 的结果事件，不参与判定核心
const combo = new ComboTracker();
const comboDisplay = new ComboDisplay(comboDisplayRoot);
// Hold 每满一个间隔才尝试 tick 音；默认关闭持续音效时静音，计连逻辑不变。
// 多 Hold 同一帧到期时只发一声，避免音频节点瞬时堆叠。
let lastHoldTickSoundAt = -Infinity;
const HOLD_TICK_SOUND_WINDOW_MS = 60;
// 多 Hold 同一帧到期时 ComboTracker 已合并为一次通知；这里只做布尔门控，
// 默认关闭持续音效时连 playHitSound 都不会调用，不创建任何音频节点。
combo.onTickBatch = () => {
  if (!hitSounds.getHoldContinuous()) return;
  const nowMs = performance.now();
  if (nowMs - lastHoldTickSoundAt < HOLD_TICK_SOUND_WINDOW_MS) return;
  lastHoldTickSoundAt = nowMs;
  hitSounds.playHitSound('perfect', 'hold_tick');
};
// 结算只订阅事件，不触碰 renderer 判定核心
const resultTracker = new ResultTracker(DEFAULT_RESULT_CONFIG);
// Rank 只需要知道“连击是否归零”，不介入 ComboTracker 状态机。
combo.onChange = (change) => {
  comboDisplay.handleChange(change);
  if (change.kind === 'break') resultTracker.noteComboBreak();
};
const resultDisplay = new ResultDisplay(resultOverlay);

let audioQueue: File[] = [];
let resultShown = false;
let audioFile: File | null = null;
let decodedBuffer: AudioBuffer | null = null;
let analysis: AnalysisData | null = null;
let chart: ChartResult | null = null;
// Auto Play 是独立判定源：只订阅 renderer 的统一事件出口，不改手动输入与判定核心。
const autoPlay = new AutoPlayController({ renderer, player, getChart: () => chart });
/** 当前谱面的可落盘源文件；生成的谱面与从文件加载的谱面共用同一份，保存时无损往返 */
let activeChartFile: ChartFile | null = null;
let activeChartId: string | null = null;
/** 拖入谱面后等待关联的歌名（谱面文件本身不含音频） */
let pendingChartAudioTitle: string | null = null;
/** 本次会话内“上次关联的音频”：歌名 → 文件对象，不写盘、不嵌入谱面 */
const sessionAudioByChart = new Map<string, File>();
let coverUrl: string | null = null;
let coverArtwork: CoverArtwork | null = null;
let coverWarned = false;
let coverBreathEnabled = true;
let breathScale = 1;
let isAnalyzing = false;
let totalElapsedMs = 0;
/**
 * 判定窗口唯一来源：设置面板。难度只在用户未手动改过时提供推荐默认值。
 * 手动标记持久化，刷新 / 切难度都不会覆盖玩家选择。
 */
const initialJudge = readJudgeSettings();
let currentJudgePreset: JudgePreset = initialJudge.preset;
let currentCustomWindows: JudgeWindows = initialJudge.customWindows;
let judgeManuallySet = initialJudge.manuallySet;
let judgeFromChart = false;
/** 当前谱面是否由本地分析生成；从文件加载的谱面切换难度不应被重生成覆盖 */
let generatedFromAnalysis = false;
/** 长条模式 / 窗口与当前谱面 meta 不一致时提示重新生成或重开 */
let holdModeDirty = false;
let currentHoldMode: HoldMode = 'no-tail';
let currentTailWindowMs = DEFAULT_TAIL_GRACE_MS;
/** 当前生效的轨道数（4 / 6），从 localStorage 恢复 */
let activeLaneCount: LaneCount = readLaneCount();
let laneKeys: string[] = readLaneKeys(activeLaneCount);
/** 最近一次生成是否使用手动 BPM，切换难度重生成时沿用 */
let lastForcedBpm: number | undefined;

// ---------- 自定义打击音效设置 ----------
const hitSoundUI = mountHitSoundUI(hitSounds);
void hitSounds
  .init()
  .then(() => hitSoundUI.refresh())
  .catch((error) => console.warn('[GlassRhythm] 自定义音效初始化失败，已回退默认音：', error));
// 诊断 / 自动化探针入口：不参与游戏逻辑
Object.assign(window as unknown as Record<string, unknown>, {
  __glassHitSoundApi: {
    manager: hitSounds,
    store: hitSounds.store,
    player,
    /** 诊断入口：仅用于探针触发判定事件，不参与游戏逻辑 */
    renderer,
    refreshUi: () => hitSoundUI.refresh(),
    toggleUi: (open?: boolean) => hitSoundUI.toggle(open),
    setDebugLogging: (enabled: boolean) => hitSounds.setDebugLogging(enabled),
    getTrace: () => hitSounds.getTrace(),
    setDiagnosticTone: (enabled: boolean) => hitSounds.setDiagnosticTone(enabled),
    getMixStatus: () => hitSounds.getMixStatus(),
    /** 诊断入口：驱动 combo 的 Hold tick，不参与游戏主循环 */
    tickHold: (now: number) => combo.update(now),
  },
  __GR_HITSOUND_VERSION: 64,
  /** 密度强度修正的诊断 / 开关入口；不参与判定与音效 */
  __glassDensityApi: {
    setEnabled: (enabled: boolean) => {
      setStrengthCorrection(enabled);
      const toggle = document.getElementById('genStrengthCorrection') as HTMLInputElement | null;
      if (toggle) toggle.checked = enabled;
    },
    isEnabled: () => {
      try {
        return localStorage.getItem(STRENGTH_CONFIG.storageKey) !== '0';
      } catch {
        return true;
      }
    },
    config: { weights: STRENGTH_WEIGHTS, swing: DENSITY_SWING, baseRanges: DENSITY_BASE_RANGES, rules: STRENGTH_CONFIG },
    getCurves: () => chart?.stats.sections?.barDensity ?? [],
    formatCurves: () => (chart?.stats.sections ? formatStrengthCurves(chart.stats.sections) : ''),
    getValidation: () => chart?.stats.sections?.densityValidation ?? null,
  },
  __GR_DENSITY_VERSION: 66,
});

// ---------- 封面背景 ----------
const COVER_BREATH_KEY = 'rhythm.coverBreath';
const COVER_BASE_SCALE = 1.07; // 模糊后放大，呼吸后落在 1.07–1.10，避免露边
const COVER_BREATH_RANGE = 0.03; // 1.0 → 1.03，幅度克制

function readCoverBreathSetting(): boolean {
  try {
    const raw = window.localStorage.getItem(COVER_BREATH_KEY);
    return raw == null ? true : raw === '1';
  } catch {
    return true;
  }
}

function writeCoverBreathSetting(enabled: boolean): void {
  try {
    window.localStorage.setItem(COVER_BREATH_KEY, enabled ? '1' : '0');
  } catch {
    // 隐私模式 / file:// 下静默忽略
  }
}

// ---------- 低特效模式：纯前端渲染降级，不触碰判定 / 谱面生成 ----------
const LOW_FX_KEY = 'rhythm.perfLowFx';
/** 中低端移动设备默认开启；用户显式选择后以 localStorage 为准。 */
function defaultLowFx(): boolean {
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const mobileUa = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const cores = navigator.hardwareConcurrency ?? 8;
  // 移动端 UA 通常不暴露 deviceMemory，按中低端 4GB 估算，避免默认跑满特效。
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? (mobileUa ? 4 : 8);
  return (coarse || mobileUa) && (cores <= 6 || memory <= 4);
}
function readLowFxSetting(): boolean {
  try {
    const raw = window.localStorage.getItem(LOW_FX_KEY);
    return raw == null ? defaultLowFx() : raw === '1';
  } catch {
    return defaultLowFx();
  }
}
function writeLowFxSetting(enabled: boolean): void {
  try {
    window.localStorage.setItem(LOW_FX_KEY, enabled ? '1' : '0');
  } catch {
    // 隐私模式 / file:// 下静默忽略
  }
}
function hasExplicitLowFxSetting(): boolean {
  try {
    return window.localStorage.getItem(LOW_FX_KEY) != null;
  } catch {
    return false;
  }
}

/** 高物量判定只用于视觉限流与自动低特效，不改写谱面 / 判定窗口。 */
let chartHighDensity = false;
function isHighDensityChart(): boolean {
  if (!chart) return false;
  const duration = player.duration > 0 ? player.duration : 1;
  return chart.notes.length >= 120 || chart.notes.length / duration >= 2.2;
}
function applyChartDensityPolicy(): void {
  const high = isHighDensityChart();
  chartHighDensity = high;
  renderer.setHighDensity(high);
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  // 移动端 / 低端设备高物量且玩家没有显式选择过时自动开低特效；用户选择始终优先。
  if (shouldAutoLowFx(high, coarse) && !hasExplicitLowFxSetting() && !lowFx) {
    applyLowFx(true);
    console.info('[GlassRhythm] 高物量谱面：移动端已自动开启低特效模式。');
  }
}

let lowFx = readLowFxSetting();
function applyLowFx(enabled: boolean): void {
  lowFx = enabled;
  document.documentElement.classList.toggle('low-fx', enabled);
  renderer.setLowFx(enabled);
  hitSounds.setLowFx(enabled);
  comboDisplay.setReducedPulse(enabled);
  player.setFftInterval(enabled ? 100 : 0);
  if (enabled && coverBreathEnabled) {
    // 低特效下频段响应降到 100ms 一次，并收窄幅度
    bgImage.style.setProperty('--cover-scale', String(COVER_BASE_SCALE));
  }
  perfLowFxToggle.checked = enabled;
}
applyLowFx(lowFx);
perfLowFxToggle.addEventListener('change', () => {
  writeLowFxSetting(perfLowFxToggle.checked);
  applyLowFx(perfLowFxToggle.checked);
  // 低特效默认连 Hold 持续特效一起关闭；用户之后仍可单独重新打开。
  if (perfLowFxToggle.checked) applyHoldFx(true, { persist: false });
});

/** Hold 持续特效简化：移动端默认开启，玩家可手动覆盖；不触碰判定与几何计算。 */
const HOLD_FX_KEY = 'rhythm.holdFxOff';
function readHoldFxSetting(): boolean {
  try {
    const raw = window.localStorage.getItem(HOLD_FX_KEY);
    if (raw != null) return raw === '1';
  } catch {
    /* ignore */
  }
  return window.matchMedia?.('(pointer: coarse)').matches ?? false;
}
let holdFxOff = readHoldFxSetting();
function applyHoldFx(off: boolean, options: { persist?: boolean } = {}): void {
  holdFxOff = off;
  document.documentElement.classList.toggle('hold-fx-off', off);
  renderer.setHoldFxOff(off);
  if (perfHoldFxToggle) perfHoldFxToggle.checked = off;
  if (options.persist !== false) {
    try {
      window.localStorage.setItem(HOLD_FX_KEY, off ? '1' : '0');
    } catch {
      /* ignore */
    }
  }
}
applyHoldFx(holdFxOff, { persist: false });
perfHoldFxToggle?.addEventListener('change', () => applyHoldFx(perfHoldFxToggle.checked));

/**
 * 预模糊封面：一次性把封面缩到 64×64，再由浏览器平滑放大。
 * 背景层不再使用实时 filter: blur(...) / backdrop-filter，移动端空载只保留一张静态纹理。
 */
let coverPreloadToken = 0;
function schedulePreblurredCover(src: string): void {
  const token = ++coverPreloadToken;
  const image = new Image();
  image.onload = () => {
    if (token !== coverPreloadToken) return;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 64;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      // 亮度 / 饱和度也一次性烘焙进缩略图，背景层不再需要全屏 CSS filter。
      ctx.filter = 'brightness(0.55) saturate(110%)';
      ctx.drawImage(image, 0, 0, 64, 64);
      bgImage.src = canvas.toDataURL('image/jpeg', 0.72);
    } catch (_) {
      // 极端环境（例如禁用 canvas）回落到原图，视觉略锐利但不影响功能。
      if (token === coverPreloadToken) bgImage.src = src;
    }
  };
  image.onerror = () => { if (token === coverPreloadToken) bgImage.src = src; };
  image.src = src;
}

/**
 * 统一应用封面：背景层使用预模糊缩略图，右上角缩略图使用原图。
 * 传入 null 时切到程序化兜底背景，不改动布局、不显示错误提示。
 */
function applyCover(artwork: CoverArtwork | null, reason?: string): void {
  if (coverUrl && coverUrl !== artwork?.url) releaseCoverUrl(coverUrl);
  coverArtwork = artwork;
  coverUrl = artwork?.url ?? null;
  coverPreloadToken++;

  if (artwork) {
    schedulePreblurredCover(artwork.url);
    bgImage.classList.add('visible');
    backdrop.classList.remove('is-placeholder');
    coverThumb.src = artwork.url;
    coverChip.hidden = false;
    return;
  }

  // 兜底：清掉旧图，露出 .backdrop 的程序化渐变与细噪点
  bgImage.removeAttribute('src');
  bgImage.classList.remove('visible');
  backdrop.classList.add('is-placeholder');
  coverThumb.removeAttribute('src');
  coverChip.hidden = true;
  if (reason && !coverWarned) {
    coverWarned = true;
    console.warn(`[GlassRhythm] 未读取到专辑封面（${reason}），已使用程序化兜底背景。`);
  }
}

/** 导入音频时尝试读取内嵌封面；失败由 applyCover 静默兜底。 */
async function loadCoverFromAudio(file: File): Promise<void> {
  if (!/\.mp3$/i.test(file.name) && file.type !== 'audio/mpeg' && file.type !== 'audio/mp3') {
    applyCover(null);
    return;
  }
  const result = await readEmbeddedCover(file);
  applyCover(result.artwork, result.reason);
}

/** 频段响应：移动端 150ms / 桌面 120ms 一次；低特效模式彻底关闭。 */
const COVER_BREATH_INTERVAL = window.matchMedia?.('(pointer: coarse)').matches ? 150 : 120;
let lastCoverUpdate = 0;
function updateCoverBreath(): void {
  // 低特效模式彻底关闭频段响应，不再读取 FFT / 写背景 transform。
  if (lowFx || !coverBreathEnabled) {
    if (breathScale !== 1) {
      breathScale = 1;
      bgImage.style.setProperty('--cover-scale', String(COVER_BASE_SCALE));
    }
    return;
  }
  if (!player.isPlaying) return;
  const perf = performance.now();
  if (perf - lastCoverUpdate < COVER_BREATH_INTERVAL) return;
  lastCoverUpdate = perf;
  const energy = player.lowFrequencyEnergy();
  const range = COVER_BREATH_RANGE * (lowFx ? 0.5 : 1);
  const target = 1 + Math.min(1, energy * 1.6) * range;
  breathScale += (target - breathScale) * (lowFx ? 0.25 : 0.12);
  bgImage.style.setProperty('--cover-scale', (COVER_BASE_SCALE * breathScale).toFixed(4));
}

coverBreathEnabled = readCoverBreathSetting();
coverBreathToggle.checked = coverBreathEnabled;
coverBreathToggle.addEventListener('change', () => {
  coverBreathEnabled = coverBreathToggle.checked;
  writeCoverBreathSetting(coverBreathEnabled);
});
if (!supportsBackdropFilter()) {
  console.warn('[GlassRhythm] 当前浏览器不支持 backdrop-filter，玻璃面板已降级为半透明纯色背景。');
}

// ---------- 流速设置 ----------
const APPROACH_TIME_KEY = 'rhythm.approachTime'; // localStorage 存真实秒数，不存倍率
const PREVIEW_LOOP = 2.4; // 预览示意 note 的循环周期（秒）
const PREVIEW_NOTE_HEIGHT = 12; // 与 styles.css .preview-note 一致

function readApproachTime(): number {
  try {
    const raw = window.localStorage.getItem(APPROACH_TIME_KEY);
    return raw == null ? DEFAULT_APPROACH_TIME : clampApproachTime(Number(raw));
  } catch {
    // 隐私模式 / file:// 下 localStorage 可能不可用，静默回落到默认值
    return DEFAULT_APPROACH_TIME;
  }
}

function writeApproachTime(seconds: number): void {
  try {
    window.localStorage.setItem(APPROACH_TIME_KEY, String(seconds));
  } catch {
    /* 存储不可用时只影响下次恢复，不影响本次游戏 */
  }
}

/** 倍率 → approachTime → renderer；播放中调用也会在下一帧立即生效 */
function applySpeed(multiplier: number, persist: boolean): void {
  const stepped = Math.round(multiplier * 10) / 10;
  const approach = multiplierToApproachTime(stepped);
  speedRange.value = String(stepped);
  renderer.setApproachTime(approach);
  speedValue.textContent = `${stepped.toFixed(1)}x`;
  const limitHint =
    approach <= MIN_APPROACH_TIME + 1e-9
      ? '（已达下限）'
      : approach >= MAX_APPROACH_TIME - 1e-9
        ? '（已达上限）'
        : '';
  approachTimeValue.textContent = `下落时间 ${approach.toFixed(2)}s${limitHint}`;
  speedRange.setAttribute(
    'aria-valuetext',
    `${stepped.toFixed(1)} 倍，下落时间 ${approach.toFixed(2)} 秒`,
  );
  for (const button of speedPresets) {
    button.classList.toggle('active', Math.abs(Number(button.dataset.speed) - stepped) < 0.05);
  }
  if (persist) writeApproachTime(approach);
}

applySpeed(approachTimeToMultiplier(readApproachTime()), false);
speedRange.addEventListener('input', () => applySpeed(Number(speedRange.value), true));
for (const button of speedPresets) {
  button.addEventListener('click', () => applySpeed(Number(button.dataset.speed ?? 1), true));
}

/**
 * 预览区：与主轨道共用 mapTimeToY，只把速度换成预览区的像素比例。
 * dt 取循环内的相对时间，head / tail 都从同一公式取值，改流速时同步伸缩。
 */
let lastPreviewUpdate = 0;
let previewJudgeY = 0;
/** 预览区通常在折叠的设置面板中：不可见时完全跳过 transform 写入。 */
let previewVisible = true;
if (typeof IntersectionObserver === 'function') {
  new IntersectionObserver((entries) => {
    previewVisible = entries.some((entry) => entry.isIntersecting);
  }).observe(previewStage);
}
function measurePreviewGeometry(): void {
  previewJudgeY = previewJudge.offsetTop + previewJudge.offsetHeight / 2;
}
measurePreviewGeometry();
window.addEventListener('resize', measurePreviewGeometry);

function updatePreview(seconds: number): void {
  if (!previewVisible) return;
  const perf = performance.now();
  if (perf - lastPreviewUpdate < (lowFx ? 120 : 100)) return;
  lastPreviewUpdate = perf;
  const approach = renderer.getApproachTime();
  const judgeY = previewJudgeY;
  const headCenterY = judgeY - PREVIEW_NOTE_HEIGHT / 2;
  const spawnY = -PREVIEW_NOTE_HEIGHT / 2;
  const speed = Math.max(1, headCenterY - spawnY) / approach;
  const phase = seconds % PREVIEW_LOOP;

  for (const element of previewNotes) {
    const base = Number(element.dataset.time ?? 0);
    const dt = ((base - phase) % PREVIEW_LOOP + PREVIEW_LOOP) % PREVIEW_LOOP;
    const headY = mapTimeToY(phase + dt, phase, judgeY, speed);
    const headTop = headY - PREVIEW_NOTE_HEIGHT / 2;
    element.style.transform = `translate3d(0, ${headTop.toFixed(1)}px, 0)`;
    element.style.opacity = dt <= approach + 0.05 ? '1' : '0';

    if (element.dataset.duration != null) {
      const tailY = mapTimeToY(phase + dt + Number(element.dataset.duration), phase, judgeY, speed);
      const tailTop = tailY - PREVIEW_NOTE_HEIGHT / 2;
      element.style.setProperty('--pv-top', `${(tailTop - headTop).toFixed(1)}px`);
      element.style.setProperty('--pv-height', `${(headTop - tailTop).toFixed(1)}px`);
    }
  }
}

// ---------- 判定延迟校准 ----------
type CalibPhase = 'intro' | 'running' | 'result';
let calibPhase: CalibPhase = 'intro';
let beatTimes: number[] = [];
let tapDeltas: number[] = [];
let measuredOffset = 0;
let feedbackTimer = 0;

/** 应用偏移：正数（按晚）→ renderer 内 adjustedTime = raw - offsetMs/1000 */
function applyOffset(
  offsetMs: number,
  status: Exclude<CalibrationStatus, null>,
  persist = true,
): void {
  const value = normalizeOffsetMs(offsetMs);
  renderer.setJudgeOffsetMs(value);
  // 滑块步进 5ms：文本显示精确中位数，滑块落在最近的 5ms 档位
  const snapped = Math.round(value / 5) * 5;
  offsetRange.value = String(snapped);
  calibManualRange.value = String(snapped);
  offsetValue.textContent = formatOffsetLabel(value);
  calibManualValue.textContent = formatOffsetLabel(snapped);
  offsetStatus.textContent = status === 'skipped' ? '未校准' : formatOffsetLabel(value);
  offsetStatus.classList.toggle('is-none', status === 'skipped');
  if (persist) writeCalibration(value, status);
}

function setCalibPhase(phase: CalibPhase): void {
  calibPhase = phase;
  calibIntro.hidden = phase !== 'intro';
  calibRunning.hidden = phase !== 'running';
  calibResult.hidden = phase !== 'result';
  calibStep.textContent =
    phase === 'intro' ? 'STEP 1 / 3' : phase === 'running' ? 'STEP 2 / 3' : 'STEP 3 / 3';
}

function openCalibration(): void {
  if (player.isPlaying) player.pause(); // 避免音乐与节拍器混在一起
  calibrationOverlay.hidden = false;
  setCalibPhase('intro');
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

function closeCalibration(): void {
  calibrationOverlay.hidden = true;
  window.clearTimeout(feedbackTimer);
  calibPhase = 'intro';
}

async function startCalibration(): Promise<void> {
  await player.resume(); // 必须在用户手势中恢复 AudioContext
  if (player.isPlaying) player.pause();
  tapDeltas = [];
  measuredOffset = 0;
  beatTimes = scheduleMetronome(player.context).beatTimes;
  setCalibPhase('running');
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  calibRing.style.transform = 'scale(1)';
  calibFeedback.textContent = '预备 4 拍后开始记录…';
  calibFeedback.classList.remove('has-delta');
  calibProgress.textContent = `有效 0 / ${MIN_VALID_TAPS}`;
}

/** 一次点击 = 记录 audioCtx 当前时间与最近理论拍点的差值（毫秒） */
function tapCalibration(): void {
  if (calibPhase !== 'running' || beatTimes.length === 0) return;
  const now = player.context.currentTime;
  const index = nearestBeatIndex(beatTimes, now);
  const deltaMs = (now - beatTimes[index]) * 1000;
  window.clearTimeout(feedbackTimer);

  if (index < COUNT_IN_BEATS) {
    calibFeedback.textContent = '预备拍，不计入';
    calibFeedback.classList.remove('has-delta');
  } else if (Math.abs(deltaMs) > MAX_DELTA_MS) {
    calibFeedback.textContent = '偏差过大，已忽略';
    calibFeedback.classList.remove('has-delta');
  } else {
    tapDeltas.push(deltaMs);
    calibFeedback.textContent = `${deltaMs >= 0 ? '+' : ''}${Math.round(deltaMs)}ms`;
    calibFeedback.classList.add('has-delta');
  }

  calibProgress.textContent =
    `有效 ${filterValidDeltas(tapDeltas).valid.length} / ${MIN_VALID_TAPS}`;
  feedbackTimer = window.setTimeout(() => {
    if (calibPhase === 'running') {
      calibFeedback.textContent = '继续跟拍…';
      calibFeedback.classList.remove('has-delta');
    }
  }, 650);
}

function finishCalibration(): void {
  const offset = computeOffsetMs(tapDeltas);
  setCalibPhase('result');
  calibAcceptBtn.hidden = offset === null;
  if (offset === null) {
    measuredOffset = 0;
    calibResultTitle.textContent = '有效点击不足';
    calibResultValue.textContent = `${filterValidDeltas(tapDeltas).valid.length} / ${MIN_VALID_TAPS}`;
    calibResultDetail.textContent =
      `需要至少 ${MIN_VALID_TAPS} 次有效点击（|偏差| ≤ ${MAX_DELTA_MS}ms）。请重测，或手动微调后接受。`;
  } else {
    measuredOffset = offset;
    calibResultTitle.textContent = '校准完成';
    calibResultValue.textContent = formatOffsetLabel(offset);
    calibResultDetail.textContent = describeOffset(offset);
  }
  calibSamples.textContent = tapDeltas.length
    ? `采样：${tapDeltas.map((value) => `${value >= 0 ? '+' : ''}${Math.round(value)}`).join('  ')}ms`
    : '采样：无';
  calibManual.hidden = true;
  const snapped = Math.round(measuredOffset / 5) * 5;
  calibManualRange.value = String(snapped);
  calibManualValue.textContent = formatOffsetLabel(snapped);
}

function skipCalibration(): void {
  applyOffset(0, 'skipped');
  closeCalibration();
  setStatus('idle', '已跳过判定校准', '当前偏移 0ms；可随时在“判定校准 → 重新校准”中补做。');
}

/** 圆环随拍点收缩：拍点瞬间 scale=1，随后张开到 1.75，下一拍再收拢 */
function updateCalibrationVisual(): void {
  if (calibrationOverlay.hidden || calibPhase !== 'running' || beatTimes.length === 0) return;
  const elapsed = player.context.currentTime - beatTimes[0];
  if (elapsed >= (TOTAL_BEATS - 1) * BEAT_INTERVAL + 0.35) {
    finishCalibration();
    return;
  }
  const phase = ((elapsed / BEAT_INTERVAL) % 1 + 1) % 1;
  calibRing.style.transform = `scale(${(1 + 0.75 * phase).toFixed(3)})`;
  const beatIndex = Math.min(TOTAL_BEATS, Math.max(1, Math.floor(elapsed / BEAT_INTERVAL) + 1));
  calibBeatLabel.textContent =
    beatIndex <= COUNT_IN_BEATS
      ? `预备 ${beatIndex} / ${COUNT_IN_BEATS}`
      : `跟拍 ${beatIndex} / ${TOTAL_BEATS}`;
}

byId<HTMLButtonElement>('calibStartBtn').addEventListener('click', () => void startCalibration());
byId<HTMLButtonElement>('calibSkipBtn').addEventListener('click', skipCalibration);
byId<HTMLButtonElement>('calibSkipRunningBtn').addEventListener('click', skipCalibration);
byId<HTMLButtonElement>('calibSkipResultBtn').addEventListener('click', skipCalibration);
byId<HTMLButtonElement>('calibRetryBtn').addEventListener('click', () => void startCalibration());
byId<HTMLButtonElement>('calibManualBtn').addEventListener('click', () => {
  calibManual.hidden = false;
  calibAcceptBtn.hidden = false;
  calibManualRange.focus();
});
calibAcceptBtn.addEventListener('click', () => {
  const value = calibManual.hidden ? measuredOffset : Number(calibManualRange.value);
  applyOffset(value, 'calibrated');
  closeCalibration();
  setStatus(
    'success',
    `判定校准：${formatOffsetLabel(renderer.getJudgeOffsetMs())}`,
    '偏移已保存；判定窗口与音频时钟不变，只平移玩家输入时间。',
  );
});
calibManualRange.addEventListener('input', () => {
  measuredOffset = Number(calibManualRange.value);
  calibManualValue.textContent = formatOffsetLabel(measuredOffset);
});
calibrationOverlay.addEventListener('pointerdown', (event) => {
  const target = event.target as HTMLElement;
  if (target.tagName === 'BUTTON' || target.tagName === 'INPUT') return;
  tapCalibration();
});
byId<HTMLButtonElement>('recalibrateBtn').addEventListener('click', openCalibration);
offsetRange.addEventListener('input', () => applyOffset(Number(offsetRange.value), 'manual'));

// 首次进入自动弹出；已有记录（包括跳过）直接跳过
const savedCalibration = readCalibration();
applyOffset(savedCalibration.offsetMs, savedCalibration.status ?? 'skipped', false);
if (!savedCalibration.exists) openCalibration();

// ---------- 工具 ----------
function setStatus(kind: StatusKind, text: string, detail?: string): void {
  statusPill.dataset.state = kind;
  statusText.textContent = text;
  if (detail !== undefined) statusDetail.textContent = detail;
}

function formatTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds || 0));
  const mm = String(Math.floor(safe / 60)).padStart(2, '0');
  const ss = String(safe % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

/** 低调展示谱面统计：数量、比例、双押密度与自检违例数 */
function describeStats(result: ChartResult): string {
  const s = result.stats;
  const violations = s.holdOverlapConflicts + s.sameLaneChordConflicts + s.minGapViolations;
  const atomIssues =
    s.nullHeadTime + s.invalidDuration + s.tailBeforeHead + s.orphanTail + s.duplicateIds;
  const fingerIssues =
    s.finger.violations + s.finger.forbiddenShapes + s.finger.incompleteChords + s.finger.holdLaneConflicts;
  const conflictSummary = s.finger.conflictCounts
    ? Object.entries(s.finger.conflictCounts)
      .filter(([, count]) => count > 0)
      .map(([key, count]) => `${key}${count}`)
      .join('')
    : '';
  const npm = s.npm
    ? ` · NPM ${s.npm.actualNpm.toFixed(0)}/${s.npm.targetNpm}` +
      (s.npm.inRange ? '' : `（未达：${s.npm.reasons.join('、')}）`)
    : '';
  return (
    `TAP ${s.tap} · HOLD ${s.hold} (${(s.holdRatio * 100).toFixed(1)}%) · ` +
    `CHORD ${s.chordGroups} 组 (${(s.chordRatio * 100).toFixed(1)}%) · ` +
    `双押峰值 ${s.chordPerBarMax}/小节 · ${activeLaneCount} 轨 · ` +
    `指法 ${getFingerPreset(s.finger.difficulty, activeLaneCount).label} ` +
    `${s.finger.maxConcurrent}/${s.finger.limit} 键 · 指法违规 ${fingerIssues}` +
    (conflictSummary ? ` (${conflictSummary})` : '') + ' · ' +
    `违例 ${violations} · Hold原子异常 ${atomIssues} · 过滤 ${s.dropped + s.downgraded}` +
    (s.finger.sparseWarning ? ' · 谱面较稀疏' : '') + npm
  );
}

function logStats(result: ChartResult): void {
  const s = result.stats;
  console.groupCollapsed(`[GlassRhythm] 谱面统计 · ${result.config.difficulty}`);
  console.log({
    tap: s.tap,
    hold: s.hold,
    holdRatio: Number(s.holdRatio.toFixed(3)),
    chordGroups: s.chordGroups,
    chordRatio: Number(s.chordRatio.toFixed(3)),
    chordPerBarAvg: Number(s.chordPerBarAvg.toFixed(2)),
    chordPerBarMax: s.chordPerBarMax,
    violations: {
      holdOverlap: s.holdOverlapConflicts,
      sameLaneChord: s.sameLaneChordConflicts,
      minGap: s.minGapViolations,
      nullHeadTime: s.nullHeadTime,
      invalidDuration: s.invalidDuration,
      tailBeforeHead: s.tailBeforeHead,
      orphanTail: s.orphanTail,
      duplicateIds: s.duplicateIds,
    },
    dropped: s.dropped,
    downgraded: s.downgraded,
    npm: s.npm && {
      targetNpm: s.npm.targetNpm,
      actualNpm: Number(s.npm.actualNpm.toFixed(1)),
      targetNotes: s.npm.targetNotes,
      totalNotes: s.npm.totalNotes,
      sections: s.npm.sections.map((item) => ({
        label: item.label, actualNpm: Number(item.actualNpm.toFixed(1)),
      })),
      highScoreDropRate: Number(s.npm.highScoreDropRate.toFixed(3)),
      inRange: s.npm.inRange,
      reasons: s.npm.reasons,
    },
    finger: {
      difficulty: s.finger.difficulty,
      maxConcurrent: s.finger.maxConcurrent,
      limit: s.finger.limit,
      distribution: s.finger.distribution,
      violations: s.finger.violations,
      forbiddenShapes: s.finger.forbiddenShapes,
      incompleteChords: s.finger.incompleteChords,
      holdLaneConflicts: s.finger.holdLaneConflicts,
      sparseWarning: s.finger.sparseWarning,
    },
    config: result.config,
  });
  if (s.log.length) console.log(s.log);
  console.groupEnd();
}

function updateMetrics(): void {
  bpmValue.textContent = chart ? String(Math.round(chart.bpm * 10) / 10) : '--';
  noteValue.textContent = chart ? String(chart.notes.length) : '--';
  elapsedValue.textContent = chart ? `${Math.round(totalElapsedMs)} ms` : '--';
  chartStats.textContent = chart ? describeStats(chart) : '';
  emptyState.hidden = chart !== null;
  playBtn.disabled = chart === null || isAnalyzing;
  restartBtn.disabled = chart === null || isAnalyzing;
  finishBtn.disabled = chart === null || isAnalyzing;
  saveChartBtn.disabled = chart === null || isAnalyzing;
  applyChartDensityPolicy();
}

function updateJudge(): void {
  judgeValue.textContent =
    `P${renderer.stats.perfect} GR${renderer.stats.great} G${renderer.stats.good} M${renderer.stats.miss}`;
  maxComboValue.textContent = String(combo.maxCombo);
}

// ---------- 判定档位：设置面板唯一来源，难度只提供推荐默认值 ----------
function recommendJudgePresetFor(value: unknown): JudgePreset {
  return DIFFICULTY_CONFIG[normalizeDifficulty(value)].judgeMode;
}

function recommendedJudgePreset(): JudgePreset {
  return recommendJudgePresetFor(chartDifficulty.value);
}

function currentJudgeWindows(): JudgeWindows {
  return effectiveJudgeWindows({ preset: currentJudgePreset, customWindows: currentCustomWindows });
}

function judgeLabel(preset: JudgePreset, windows: JudgeWindows): string {
  return `${JUDGE_PRESET_LABELS[preset]}（${formatJudgeWindows(windows)}）`;
}

function updateJudgeHint(): void {
  const recommended = JUDGE_PRESET_LABELS[recommendedJudgePreset()];
  const windows = currentJudgeWindows();
  const label = judgeLabel(currentJudgePreset, windows);
  if (judgeFromChart) {
    judgePresetHint.textContent = `当前判定来自谱面：${label}，难度推荐为${recommended}。`;
  } else if (judgeManuallySet) {
    judgePresetHint.textContent = `当前判定为你手动设置的值：${label}，难度推荐为${recommended}。`;
  } else {
    judgePresetHint.textContent = `已按难度推荐设置为${recommended}，可手动更改。`;
  }
  judgePresetHint.dataset.state = judgeManuallySet || judgeFromChart ? 'manual' : 'recommended';
  judgeWindowValue.textContent = `当前生效：${formatJudgeWindows(windows)}`;
  generateJudgeWindow.textContent = formatJudgeWindows(windows);
}

/**
 * 应用面板最终判定。manual=true 表示用户选择（含生成弹窗确认），此后切难度不再覆盖；
 * fromChart=true 表示谱面自带窗口优先，旧谱无窗口时保持当前面板值。
 */
function applyJudgeMode(
  preset: JudgePreset,
  options: {
    manual?: boolean;
    persist?: boolean;
    fromChart?: boolean;
    windows?: JudgeWindows;
    silent?: boolean;
  } = {},
): void {
  const next = normalizeJudgePreset(preset);
  const windows = options.windows ?? currentCustomWindows;
  if (next === 'custom') {
    const error = validateJudgeWindows(windows);
    if (error !== null) throw new Error(`自定义判定窗口不合法：${error}`);
    currentCustomWindows = { ...windows };
  }
  currentJudgePreset = next;
  judgeManuallySet = options.manual === true || judgeManuallySet || next === 'custom';
  judgeFromChart = options.fromChart === true;
  difficulty.value = next;
  renderer.setJudgeWindows(next, currentCustomWindows);
  judgePerfect.value = String(currentCustomWindows.perfect);
  judgeGreat.value = String(currentCustomWindows.great);
  judgeGood.value = String(currentCustomWindows.good);
  customJudgeRow.hidden = next !== 'custom';
  if (options.persist !== false) {
    writeJudgeSettings({
      preset: next,
      customWindows: currentCustomWindows,
      manuallySet: judgeManuallySet,
    });
  }
  updateJudgeHint();
  if (options.silent !== true) {
    setStatus(
      (statusPill.dataset.state as StatusKind) ?? 'idle',
      statusText.textContent,
      `判定：${judgeLabel(next, currentJudgeWindows())} · Miss 不中断游戏，结算照常统计`,
    );
  }
}

difficulty.addEventListener('change', () => {
  applyJudgeMode(difficulty.value as JudgePreset, { manual: true });
});
applyJudgeMode(currentJudgePreset, {
  manual: judgeManuallySet,
  persist: false,
  silent: true,
});

/** 自定义窗口输入：夹到合理范围并保证 Perfect < Great < Good 后即时生效。 */
function applyCustomJudgeInput(): void {
  const windows = normalizeJudgeWindows({
    perfect: Number(judgePerfect.value),
    great: Number(judgeGreat.value),
    good: Number(judgeGood.value),
  });
  applyJudgeMode('custom', { manual: true, windows });
}
for (const input of [judgePerfect, judgeGreat, judgeGood]) {
  input.addEventListener('input', applyCustomJudgeInput);
  input.addEventListener('change', applyCustomJudgeInput);
}

/**
 * 切换谱面难度：三档共用已缓存的 AnalysisData，只重跑生成，不重新分析音频。
 * 玩家手动改过判定时保留其选择；指法设置只能被难度上限收紧。
 */
function setChartDifficulty(value: unknown, options: { regenerate?: boolean } = {}): void {
  const mode = normalizeDifficulty(value);
  chartDifficulty.value = mode;
  const preset = DIFFICULTY_CONFIG[mode];
  const masterTwoHint = mode === 'master' && fingerDifficulty === 'two'
    ? ` · ${MASTER_RULES.twoFingerNotice}`
    : '';
  chartDifficultyHint.textContent = `${preset.label} · ${preset.short}${masterTwoHint}`;
  for (const button of chartDifficultyButtons) {
    const active = button.dataset.chartDifficulty === mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  // 难度只提供推荐判定：用户手动改过 / 谱面自带判定后，切难度绝不覆盖。
  if (!judgeManuallySet && !judgeFromChart) {
    applyJudgeMode(preset.judgeMode, { manual: false });
  } else {
    updateJudgeHint();
  }
  applyFingerSettings(false);
  if (options.regenerate !== false && generatedFromAnalysis) regenerateFromAnalysis();
}

for (const button of chartDifficultyButtons) {
  button.addEventListener('click', () => setChartDifficulty(button.dataset.chartDifficulty));
}
chartDifficulty.addEventListener('change', () => setChartDifficulty(chartDifficulty.value));

// ---------- Hold 长条模式 / 完整度奖励 / 调试面板 ----------
/**
 * 统一把玩家选择与当前谱面 meta 同步到 renderer / combo / UI。
 * 只改判定模式与窗口，不触碰四档判定窗口、谱面生成和物量。
 */
function applyHoldMode(
  mode: HoldMode,
  windowMs: number = currentTailWindowMs,
  options: { persist?: boolean; notify?: boolean; fromChart?: boolean } = {},
): void {
  const normalized = normalizeHoldMode(mode);
  const windowValue = normalizeTailWindowMs(windowMs);
  currentHoldMode = normalized;
  currentTailWindowMs = windowValue;

  tailMode.value = normalized;
  comboGraceRange.value = String(windowValue);
  comboGraceValue.textContent = `±${windowValue}ms`;
  comboGraceRow.hidden = normalized === 'no-tail';
  holdModeHint.textContent = describeHoldMode(normalized, windowValue);

  renderer.setTailMode(normalized);
  combo.setTailMode(normalized);
  resultTracker.setHoldMode(normalized);
  renderer.setTailGraceMs(windowValue);
  combo.setTailGraceMs(windowValue);

  if (options.persist) {
    try {
      window.localStorage.setItem(HOLD_MODE_KEY, normalized);
      window.localStorage.setItem(HOLD_WINDOW_KEY, String(windowValue));
    } catch { /* 隐私模式下只影响下次恢复 */ }
  }
  if (options.fromChart) {
    holdModeDirty = false;
  } else if (chart) {
    holdModeDirty =
      normalized !== (chart.holdMode ?? 'no-tail') ||
      windowValue !== (chart.tailWindowMs ?? DEFAULT_TAIL_GRACE_MS);
  }
  if (options.notify) {
    setStatus(
      (statusPill.dataset.state as StatusKind) ?? 'idle',
      statusText.textContent,
      `${describeHoldMode(normalized, windowValue)}${holdModeDirty ? ' 当前谱面需重新生成或重新开始才能生效。' : ''}`,
    );
  }
}

try {
  applyHoldMode(
    normalizeHoldMode(window.localStorage.getItem(HOLD_MODE_KEY) ?? 'no-tail'),
    Number(window.localStorage.getItem(HOLD_WINDOW_KEY) ?? DEFAULT_TAIL_GRACE_MS),
  );
} catch {
  applyHoldMode('no-tail', DEFAULT_TAIL_GRACE_MS);
}
debugPanel.hidden = !debugToggle.checked;
renderer.setJudgeLogging(debugToggle.checked);
tailMode.addEventListener('change', () => {
  applyHoldMode(tailMode.value as HoldMode, currentTailWindowMs, { persist: true, notify: true });
});
completionBonus.addEventListener('change', () => renderer.setCompletionBonus(completionBonus.checked));
debugToggle.addEventListener('change', () => {
  debugPanel.hidden = !debugToggle.checked;
  renderer.setJudgeLogging(debugToggle.checked);
});
function refreshAnalysisViz(): void {
  analysisVizPanel.hidden = !analysisVizToggle.checked;
  if (!analysisVizToggle.checked) return;
  drawAnalysisViz(analysisVizCanvas, analysis, analysisVizLegend);
  const stats = analysis?.analysisStats;
  analysisVizStats.textContent = stats
    ? `${stats.analysisMs}ms · 候选 ${stats.accepted} · 均分 ${stats.avgScore.toFixed(2)}`
    : '—';
}
analysisVizToggle.addEventListener('change', refreshAnalysisViz);
window.addEventListener('resize', () => {
  if (!analysisVizToggle.checked) return;
  drawAnalysisViz(analysisVizCanvas, analysis, analysisVizLegend);
});
/**
 * 尾巴不再播放额外音效：两种模式都只有 head 命中音。
 * 回调保留给视觉型完整度奖励，不触发 player.playCompletionSound()。
 */
renderer.onCompletion = () => { /* 尾判成功 / 完整度奖励保持静音 */ };

// ---------- Combo 参数与事件接线 ----------
function applyComboTick(seconds: number, persistToUi = true): void {
  combo.setTickInterval(seconds);
  const value = combo.config.tickInterval;
  if (persistToUi) comboTickRange.value = String(value);
  comboTickValue.textContent = `${value.toFixed(2)}s`;
}

function applyComboGrace(ms: number): void {
  applyHoldMode(currentHoldMode, ms, { persist: true });
}

applyComboTick(DEFAULT_COMBO_TICK_INTERVAL);
applyComboGrace(currentTailWindowMs);
comboTickRange.addEventListener('input', () => applyComboTick(Number(comboTickRange.value), false));
comboBeatBtn.addEventListener('click', () => {
  const bpm = chart?.bpm ?? (Number(manualBpm.value) || 120);
  applyComboTick(60 / bpm);
});
comboGraceRange.addEventListener('input', () => applyComboGrace(Number(comboGraceRange.value)));

// ---------- 指法难度设置：三档 + 手型约束，持久化后下次生成生效 ----------
const FINGER_DIFFICULTY_KEY = 'rhythm.fingerDifficulty';
const HAND_SHAPE_KEY = 'rhythm.handShapeConstraint';

function readFingerDifficulty(): ReturnType<typeof normalizeFingerDifficulty> {
  try {
    return normalizeFingerDifficulty(window.localStorage.getItem(FINGER_DIFFICULTY_KEY));
  } catch {
    return 'standard';
  }
}

function readHandShape(): boolean {
  try {
    const raw = window.localStorage.getItem(HAND_SHAPE_KEY);
    return raw == null ? true : raw !== 'false';
  } catch {
    return true;
  }
}

let fingerDifficulty = readFingerDifficulty();
let handShapeConstraint = readHandShape();

function applyFingerSettings(persist: boolean): void {
  const fingerMode = fingerDifficulty;
  const handShape = handShapeConstraint;
  const preset = getFingerPreset(fingerMode, activeLaneCount);
  const settings: GenSettings = {
    laneCount: activeLaneCount,
    fingerMode,
    difficulty: normalizeDifficulty(chartDifficulty.value),
    judgePreset: currentJudgePreset,
    judgeWindows: { ...currentJudgeWindows() },
    judgeManuallySet,
  };
  const combo = describeCombination(settings);
  fingerMaxKeys.textContent = `最多 ${combo.maxConcurrent} 键`;
  fingerDescription.textContent = preset.description;
  fingerComboHint.textContent =
    `${combo.summary} · ${combo.notes.join(' / ') || '组合可用'}`;
  handShapeToggle.checked = handShape;
  for (const button of fingerPresets) {
    const active = button.dataset.finger === fingerMode;
    button.setAttribute('aria-pressed', String(active));
    button.classList.toggle('active', active);
  }
  const stale = chart != null && (
    chart.config.fingerDifficulty !== fingerMode ||
    chart.config.handShapeConstraint !== handShape
  );
  const masterTwoHint = settings.difficulty === 'master' && fingerMode === 'two'
    ? ` · ${MASTER_RULES.twoFingerNotice}`
    : '';
  const holdModeHintText = holdModeDirty
    ? ' · 长条模式已更改，需重新生成或重新开始'
    : '';
  fingerHint.textContent = (stale
    ? '当前谱面仍按旧指法设置生成，请重新生成谱面生效'
    : '设置已保存，下次生成谱面生效 · 双指：最多一个 Hold + 一个 Tap，或两个 Hold') +
    holdModeHintText + masterTwoHint;
  fingerHint.classList.toggle('warn', stale || holdModeDirty);
  if (persist) {
    try {
      window.localStorage.setItem(FINGER_DIFFICULTY_KEY, fingerMode);
      window.localStorage.setItem(HAND_SHAPE_KEY, String(handShape));
    } catch {
      /* 存储不可用时只影响下次恢复 */
    }
  }
}

for (const button of fingerPresets) {
  button.addEventListener('click', () => {
    fingerDifficulty = normalizeFingerDifficulty(button.dataset.finger);
    applyFingerSettings(true);
  });
}
handShapeToggle.addEventListener('change', () => {
  handShapeConstraint = handShapeToggle.checked;
  applyFingerSettings(true);
});
applyFingerSettings(false);

// ---------- 轨道数与键位设置：4 / 6 轨共用同一套判定与渲染 ----------
function refreshLaneKeyInputs(): void {
  laneKeyInputs.innerHTML = '';
  laneKeys.forEach((code, index) => {
    const wrapper = document.createElement('label');
    wrapper.className = 'lane-key-field';
    const caption = document.createElement('span');
    caption.textContent = `轨道 ${index + 1}`;
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 12;
    input.value = laneKeyLabel(code);
    input.dataset.laneKey = String(index);
    input.setAttribute('aria-label', `轨道 ${index + 1} 键位`);
    input.addEventListener('keydown', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.code === 'Escape') {
        input.value = laneKeyLabel(laneKeys[index]);
        input.blur();
        return;
      }
      if (event.code === 'Backspace' || event.code === 'Delete') return;
      laneKeys = resolveLaneKeys(activeLaneCount, laneKeys.map((key, i) => i === index ? event.code : key));
      writeLaneKeys(laneKeys);
      refreshLaneKeyInputs();
      setStatus('success', `轨道 ${index + 1} 键位 → ${laneKeyLabel(event.code)}`, '已保存到本机，立即生效。');
    });
    wrapper.appendChild(caption);
    wrapper.appendChild(input);
    laneKeyInputs.appendChild(wrapper);
  });
}

/** 按当前轨道数重建轨道 DOM，并同步 renderer / UI / 持久化状态 */
function applyLaneCount(next: unknown, options: { persist?: boolean; regenerate?: boolean } = {}): void {
  const count = normalizeLaneCount(next);
  const changed = count !== activeLaneCount;
  activeLaneCount = count;
  laneKeys = resolveLaneKeys(count, laneKeys);

  // 先清掉旧轨道上的 note DOM / 对象池 / 判定状态，再重建真正的 laneCount 条轨道
  renderer.resetForLaneCount();
  for (const lane of [...laneContainer.querySelectorAll('.lane')]) lane.remove();
  for (let i = 0; i < count; i++) {
    const lane = document.createElement('div');
    lane.className = 'lane';
    lane.dataset.lane = String(i);
    const key = document.createElement('span');
    key.className = 'lane-key';
    key.textContent = laneKeyLabel(laneKeys[i]);
    lane.appendChild(key);
    laneContainer.appendChild(lane);
  }
  laneContainer.style.setProperty('--lane-count', String(count));
  laneContainer.dataset.lanes = String(count);
  previewStage.style.setProperty('--lane-count', String(count));
  previewStage.dataset.lanes = String(count);
  renderer.refreshLanes();
  // 触摸柔光层随轨道重建；判定 / 谱面 / 音效完全不受影响。
  rebindLaneTouchGlow();

  laneCountLabel.textContent = `${count} 轨`;
  for (const button of laneCountButtons) {
    const active = normalizeLaneCount(Number(button.dataset.laneCount)) === count;
    button.setAttribute('aria-pressed', String(active));
    button.classList.toggle('active', active);
  }
  for (const button of regenLaneButtons) {
    const active = normalizeLaneCount(Number(button.dataset.regenLaneCount)) === count;
    button.setAttribute('aria-pressed', String(active));
    button.classList.toggle('active', active);
  }
  refreshLaneKeyInputs();
  const stale = chart != null && normalizeLaneCount(chart.config.laneCount) !== count;
  laneHint.textContent = stale
    ? '当前谱面轨道数不同，切换已重新生成；旧谱面会自动迁移到 6 轨'
    : '键位与轨道数保存在本机，下次打开自动恢复。';
  laneHint.classList.toggle('warn', stale);

  if (options.persist !== false) {
    writeLaneCount(count);
    writeLaneKeys(laneKeys);
  }
  if (changed && options.regenerate !== false && generatedFromAnalysis) regenerateFromAnalysis();
}

for (const button of [...laneCountButtons, ...regenLaneButtons]) {
  button.addEventListener('click', () => {
    const raw = button.dataset.laneCount ?? button.dataset.regenLaneCount;
    applyLaneCount(Number(raw));
  });
}
applyLaneCount(activeLaneCount, { persist: false, regenerate: false });
installLaneTouchGlow(laneContainer, laneContainer.querySelector<HTMLElement>('.judge-line'));
// 全屏游玩区域缩放：只在未播放时接受双击；判定 / 谱面 / 音效完全隔离。
const playZoom = installPlayZoom({ isPlaying: () => player.isPlaying });

setChartDifficulty(chartDifficulty.value, { regenerate: false });

renderer.onTailResult = (event) => {
  combo.handleTail(event);
  resultTracker.handleTail(event);
  // 长条只在 head 命中时播放一次音效；尾判成功 / 失败均不发声。
};
renderer.onResult = (result) => {
  // 空载空跑（玩家尚未按键）：Miss 只累计结算数据，不刷新判定栏、不发声。
  const idleMiss = result.result === 'miss' && !renderer.hasInput;
  if (!idleMiss) updateJudge();
  combo.handleResult(result);
  resultTracker.handleResult(result);
  const noteType = result.note.type === 'hold' ? 'hold_head' : result.note.type;
  if (result.result === 'miss') {
    // 未导入任何自定义音效时保持原有静音弱反馈；有自定义音效后补上低沉 Miss 音
    if (!idleMiss && hitSounds.hasCustomSounds()) hitSounds.playHitSound('miss', noteType);
  } else {
    // 命中瞬间对背景音乐做一次闪避；取当前最小值，不随连击叠加。
    player.duckMusic();
    hitSounds.playHitSound(result.result, noteType);
  }
};
// Auto 按钮 / 判定源包装必须在 onResult 订阅完成后安装，避免覆盖结算回调。
autoPlay.install();

// ---------- 结算：歌曲结束 / 手动结束共用同一面板 ----------
const DIFFICULTY_LABELS: Record<Difficulty, string> = {
  easy: 'Easy',
  normal: 'Normal',
  hard: 'Hard',
  expert: 'Expert',
  master: 'Master',
};

function hideResult(): void {
  resultShown = false;
  resultDisplay.hide();
}

/** 结算快照只从统计模块取；封面 URL 与背景层共用同一个引用。 */
function showResult(reason: string): void {
  if (!chart || resultShown) return;
  resultDisplay.hide(); // 取消上一局可能仍在运行的动画 rAF
  resultShown = true;
  // 结束瞬间先按音频时钟补一次结算，避免末尾 note 的 Miss 落在快照之后
  const endTime = player.musicTimeNow();
  renderer.update(endTime);
  combo.update(endTime);
  updateJudge();
  const snapshot = resultTracker.snapshot(chart.notes.length, combo.maxCombo);
  const meta: ResultMeta = {
    title: songTitle.value.trim() || '未命名曲目',
    difficulty: DIFFICULTY_LABELS[chart.config.difficulty] ?? 'Normal',
    bpm: chart.bpm,
    coverUrl: coverUrl,
    judgePreset: currentJudgePreset,
    judgeWindows: currentJudgeWindows(),
  };
  const tailStats = currentHoldMode === 'with-tail'
    ? ` · 尾判失败 ${snapshot.tailMisses}`
    : currentHoldMode === 'allow-release'
      ? ` · 尾按失败 ${snapshot.tailHoldMisses}`
      : snapshot.holdBreakMisses > 0 ? ` · 中途松手 ${snapshot.holdBreakMisses}` : '';
  const autoSource = autoPlay.playSource;
  const autoLabel = autoSource === 'auto'
    ? ' · Auto Play · 不计入最佳成绩'
    : autoSource === 'mixed' ? ' · Auto Play 中途切换 · 按实际判定结算' : '';
  resultJudgeMode.textContent =
    `判定 ${judgeLabel(currentJudgePreset, currentJudgeWindows())} · 长条 ${
      currentHoldMode === 'with-tail' ? `有尾判 ±${currentTailWindowMs}ms`
        : currentHoldMode === 'allow-release' ? `允许中间松手 ±${currentTailWindowMs}ms`
          : '无尾判'
    }${tailStats}${autoLabel}`;
  resultNextBtn.hidden = audioQueue.length === 0;
  // 结算数据即游玩记录数据：评级 / 判定数 / 准确率与面板完全同源
  appendRecord({
    chartTitle: meta.title,
    difficulty: meta.difficulty,
    bpm: chart.bpm,
    score: snapshot.score,
    accuracy: snapshot.accuracy,
    rank: snapshot.rank,
    maxCombo: snapshot.maxCombo,
    counts: { ...snapshot.counts },
    rankReason: snapshot.rankReason,
    perfectCombo: snapshot.perfectCombo,
    fullCombo: snapshot.fullCombo,
    totalNotes: snapshot.total,
    holdMode: currentHoldMode,
    chartId: activeChartId ?? undefined,
    audioFileName: audioFile?.name,
    judgePreset: meta.judgePreset,
    judgeWindows: meta.judgeWindows,
    source: autoSource,
  });
  resultDisplay.show(snapshot, meta, true);
  setPlayIcon(false);
  setStatus(
    'success',
    `${reason} · ${snapshot.rankReason}`,
    `准确率 ${(snapshot.accuracy * 100).toFixed(2)}% · 最大连击 ${snapshot.maxCombo} · 可重玩或进入下一首。`,
  );
}

player.onEnded = () => {
  setPlayIcon(false);
  showResult('歌曲结束');
};

finishBtn.addEventListener('click', () => {
  if (!chart) return;
  player.stop();
  showResult('手动结束');
});

byId<HTMLButtonElement>('resultReplayBtn').addEventListener('click', () => {
  hideResult();
  void restart();
});
byId<HTMLButtonElement>('resultBackBtn').addEventListener('click', () => {
  hideResult();
  player.stop();
  setPlayIcon(false);
  renderer.reset();
  combo.reset();
  resultTracker.reset();
  updateJudge();
  setStatus('ready', '已返回主界面', '当前谱面保留，可点击播放按钮重新预览。');
});
resultNextBtn.addEventListener('click', () => void playNext());
resultDisplay.onSkip = () => {
  setStatus(statusPill.dataset.state as StatusKind, statusText.textContent, '动画已跳过，结算数据完整保留。');
};

/** 下一首：切换队列中的音频并自动开始播放；队列为空时按钮隐藏。 */
async function playNext(): Promise<void> {
  const next = audioQueue.shift();
  if (!next) return;
  hideResult();
  handleAudioFile(next, audioQueue);
  if (!audioFile) return;
  await generate();
  if (!chart) return;
  await player.resume();
  player.play();
  setPlayIcon(true);
  setStatus('success', `下一首 · ${chart.bpm} BPM`, `${songTitle.value} · 已从 0 秒开始播放。`);
}

// ---------- 文件导入 ----------
const AUDIO_RE = /\.(mp3|wav|ogg|m4a|aac|flac)$/i;

function handleAudioFile(file: File, queue: File[] = []): void {
  if (!file.type.startsWith('audio/') && !AUDIO_RE.test(file.name)) {
    setStatus('error', '文件格式不支持', '请选择 MP3 / WAV / OGG 音频文件。');
    return;
  }

  audioFile = file;
  audioQueue = queue;
  decodedBuffer = null;
  analysis = null;
  chart = null;
  activeChartFile = null;
  activeChartId = null;
  generatedFromAnalysis = false;
  lastForcedBpm = undefined;
  pendingChartAudioTitle = null;
  hideAudioPrompt();
  totalElapsedMs = 0;
  player.stop();
  renderer.reset();
  combo.reset();
  resultTracker.reset();
  autoPlay.reset();
  hideResult();
  setPlayIcon(false);
  songTitle.value = file.name.replace(/\.[^.]+$/, '');
  updateMetrics();
  updateJudge();
  detectionNote.textContent = '';
  detectionNote.classList.remove('warn');
  manualGroup.classList.remove('attention');
  generateBtn.disabled = false;
  setStatus('ready', '音频已就绪', '点击“生成谱面”开始本地分析；音频不会离开这台设备。');
  // MP3 内嵌封面异步读取；读取失败只落兜底背景，不影响上面的就绪状态
  void loadCoverFromAudio(file);
}

function handleCoverFile(file: File): void {
  const artwork = makeManualCover(file);
  if (!artwork) {
    setStatus('error', '封面格式不支持', '请选择 JPG / PNG / WebP 等图片文件。');
    return;
  }
  applyCover(artwork);
  setStatus(statusPill.dataset.state as StatusKind, statusText.textContent, '封面已更新，仅在本地浏览器预览。');
}

// ---------- 谱面文件 / 音频关联 ----------
function chartAudioKey(title: string): string {
  return title.trim().toLowerCase();
}

function hideAudioPrompt(): void {
  audioPrompt.hidden = true;
  pendingChartAudioTitle = null;
}

function showAudioPrompt(title: string, cached: File | undefined): void {
  audioPrompt.hidden = false;
  pendingChartAudioTitle = title;
  audioPromptText.textContent = `谱面「${title}」已加载，但还没有关联音频；请选择对应音频文件。`;
  audioPromptPickBtn.textContent = cached ? '更换音频' : '选择音频';
  audioPromptReuseBtn.hidden = !cached;
  if (cached) audioPromptReuseBtn.textContent = `使用上次关联的音频（${cached.name}）`;
}

/** 解码并替换当前音频；不重置谱面，供已加载谱面后补关联使用。 */
async function decodeAndSetAudio(file: File): Promise<void> {
  if (!file.type.startsWith('audio/') && !AUDIO_RE.test(file.name)) {
    throw new Error('请选择 MP3 / WAV / OGG 音频文件。');
  }
  await player.resume();
  const buffer = await decodeAudio(player.context, file);
  audioFile = file;
  decodedBuffer = buffer;
  player.load(buffer);
}

async function associateAudio(file: File, title: string): Promise<void> {
  try {
    await decodeAndSetAudio(file);
    sessionAudioByChart.set(chartAudioKey(title), file);
    hideAudioPrompt();
    setStatus('success', `已关联音频 · ${file.name}`, '谱面与音频已就绪，点击播放按钮即可开始。');
  } catch (error) {
    const message = error instanceof Error ? error.message : '音频解码失败。';
    setStatus('error', '音频关联失败', message);
  }
}

/**
 * 把一份已校验的 v1 谱面装进游戏：renderer 只认运行时 note，文件原稿保留给保存按钮。
 * 音频策略 A：文件不含音频，当前音频文件名一致或本次会话已关联则直接可玩，否则提示补选。
 */
function activateChart(
  file: ChartFile,
  label: string,
  options: { storedId?: string; forceAudio?: boolean } = {},
): void {
  // 本地谱面库可能仍存着 v1：先在内存中迁移，再装进游戏
  const normalized = file.version < 2 ? loadChart(file).chart ?? file : file;
  chart = toChartResult(normalized);
  // 谱面自带轨道数；旧版 4 轨文件已由 chartIO 迁移为 6 轨布局
  applyLaneCount(normalized.meta.laneCount ?? LANE_COUNT, { persist: false, regenerate: false });
  // 旧谱无字段时 chartIO 已补 no-tail；按谱面 meta 恢复判定模式，不用玩家当前 UI 覆盖
  applyHoldMode(chart.holdMode ?? 'no-tail', chart.tailWindowMs ?? DEFAULT_TAIL_GRACE_MS, { fromChart: true });
  // 判定优先使用谱面自带 judgeWindows；旧谱没有则沿用当前面板设置并明确提示。
  let judgeLoadNote = '';
  if (chart.judgeWindows != null) {
    applyJudgeMode(chart.judgePreset ?? currentJudgePreset, {
      manual: chart.judgePreset === 'custom',
      fromChart: true,
      windows: chart.judgeWindows,
      persist: false,
      silent: true,
    });
    judgeLoadNote = ' · 已使用谱面自带判定设置';
  } else {
    applyJudgeMode(currentJudgePreset, {
      fromChart: false,
      persist: false,
      silent: true,
    });
    judgeLoadNote = ' · 已使用当前判定设置';
  }
  file = normalized;
  activeChartFile = file;
  activeChartId = options.storedId ?? null;
  const title = file.meta.title || songTitle.value.trim() || '未命名曲目';

  player.stop();
  renderer.loadChart(chart.notes);
  combo.reset();
  resultTracker.reset();
  hideResult();
  setPlayIcon(false);
  songTitle.value = title;
  setChartDifficulty(file.meta.difficulty, { regenerate: false });
  generatedFromAnalysis = false;
  manualBpm.value = String(Math.round(file.meta.bpm));
  applyFingerSettings(false);
  detectionNote.textContent =
    `已从${label}加载 v${file.version} · ${chart.config.laneCount} 轨 · ${file.notes.length} 条谱面条目` +
    (file.meta.migrated ? ' · 旧版 4 轨已迁移到 6 轨（0→0 / 1→1 / 2→4 / 3→5）' : '') +
    judgeLoadNote;
  detectionNote.classList.remove('warn');
  updateMetrics();
  updateJudge();

  const cached = sessionAudioByChart.get(chartAudioKey(title));
  const audioMatches =
    audioFile != null &&
    (options.forceAudio === true ||
      !file.meta.audioFileName ||
      file.meta.audioFileName === audioFile.name);
  if (audioMatches) {
    sessionAudioByChart.set(chartAudioKey(title), audioFile as File);
    hideAudioPrompt();
    setStatus(
      'success',
      `谱面已加载 · ${chart.notes.length} notes`,
      `${label} · 音频 ${(audioFile as File).name} 已关联，可直接播放。`,
    );
    return;
  }
  showAudioPrompt(title, cached);
  setStatus(
    'ready',
    '谱面已加载，请选择对应的音频',
    `${label} · 谱面不含音频${file.meta.audioFileName ? `，原音频文件名：${file.meta.audioFileName}` : ''}；本次会话可复用上次关联。`,
  );
}

/** 拖入 .json：解析 → 迁移 → 结构化校验 → 装载；任何失败都给出具体原因。 */
async function handleChartFile(file: File, autoAudio?: File): Promise<void> {
  setStatus('loading', '读取谱面文件…', `${file.name} · 仅在本机解析`);
  try {
    const text = await file.text();
    const loaded = loadChart(text);
    if (!loaded.chart) {
      console.warn('[GlassRhythm] 谱面读取失败', loaded.errors);
      setStatus('error', '谱面文件无效', describeIssues(loaded.errors) || '未知原因');
      return;
    }
    if (loaded.migrations.length) console.info('[GlassRhythm] 谱面迁移', loaded.migrations);
    if (autoAudio) await decodeAndSetAudio(autoAudio);
    activateChart(loaded.chart, `拖入 ${file.name}`, { forceAudio: !!autoAudio });
  } catch (error) {
    const message = error instanceof Error ? error.message : '读取失败。';
    setStatus('error', '谱面读取失败', message);
  }
}

// ---------- 保存谱面 ----------
function handleSaveChart(): void {
  if (!chart || !activeChartFile) {
    setStatus('error', '还没有可保存的谱面', '请先生成谱面，或从文件或本地谱面库加载。');
    return;
  }
  activeChartFile.meta.title = songTitle.value.trim() || activeChartFile.meta.title;
  // 保存时记录当前面板最终判定，保证重玩复现同一窗口。
  activeChartFile.meta.judgePreset = currentJudgePreset;
  activeChartFile.meta.judgeWindows = { ...currentJudgeWindows() };
  const validation = validateChart(activeChartFile);
  if (!validation.valid) {
    console.warn('[GlassRhythm] 谱面校验失败', validation.errors);
    setStatus('error', '谱面校验失败', describeIssues(validation.errors));
    return;
  }
  if (validation.warnings.length) console.warn('[GlassRhythm] 谱面警告', validation.warnings);
  const entry = saveChartToLibrary(activeChartFile);
  activeChartId = entry.id;
  const filename = downloadChart(activeChartFile);
  setStatus(
    'success',
    `谱面已保存 · ${chart.notes.length} notes`,
    `${filename ?? chartFileName(activeChartFile)} · 本地库 ${readChartLibrary().charts.length}/${MAX_STORED_CHARTS} · 同时下载 JSON 文件`,
  );
}

saveChartBtn.addEventListener('click', handleSaveChart);

// ---------- 我的谱面 / 游玩记录面板 ----------
function escapeHtml(text: string): string {
  const map: Record<string, string> = {
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  };
  return String(text).replace(/[&<>"']/g, (char) => map[char]);
}

function renderLibrary(): void {
  const chartsTab = !tabRecordsBtn.classList.contains('active');
  tabChartsBtn.classList.toggle('active', chartsTab);
  tabRecordsBtn.classList.toggle('active', !chartsTab);
  tabChartsBtn.setAttribute('aria-selected', String(chartsTab));
  tabRecordsBtn.setAttribute('aria-selected', String(!chartsTab));
  chartListPanel.hidden = !chartsTab;
  recordListPanel.hidden = chartsTab;

  if (chartsTab) {
    const charts = readChartLibrary().charts;
    chartListSummary.textContent =
      `本地谱面 ${charts.length}/${MAX_STORED_CHARTS} · 最近保存优先，超出自动淘汰最旧`;
    chartList.innerHTML = charts.length
      ? charts
          .map(
            (item) =>
              `<div class="library-row">` +
              `<div class="library-row-main"><div class="library-row-title">${escapeHtml(item.title)}</div>` +
              `<div class="library-row-sub">${escapeHtml(item.difficulty)} · ${Math.round(item.bpm)} BPM · ` +
              `${item.noteCount} notes · ${escapeHtml(new Date(item.savedAt).toLocaleString())}</div></div>` +
              `<div class="library-row-actions">` +
              `<button class="btn tiny" type="button" data-load-id="${escapeHtml(item.id)}">加载</button>` +
              `<button class="btn tiny" type="button" data-delete-id="${escapeHtml(item.id)}">删除</button>` +
              `</div></div>`,
          )
          .join('')
      : '<div class="library-empty">还没有保存的谱面 · 点击“保存谱面”开始</div>';
    return;
  }

  const groups = groupRecords(filterRecords(readRecords(), recordFilter.value));
  recordList.innerHTML = groups.length
    ? groups
        .map(
          (group) =>
            `<div class="record-group"><div class="record-group-head">` +
            `<span>${escapeHtml(group.title)}</span><span>${escapeHtml(group.difficulty)}</span>` +
            `<span class="record-rank">${group.bestIsAuto ? 'BEST --（仅观看记录）' : `BEST ${group.best.rank}`}</span>` +
            `<span>${group.bestIsAuto ? '--' : `${(group.best.accuracy * 100).toFixed(2)}%`}</span>` +
            `<span>${group.records.length} 次记录</span></div>` +
            group.records
              .map(
                (item) =>
                  `<div class="library-row"><div class="library-row-main">` +
                  `<div class="library-row-title">${escapeHtml(item.rank)}${item.source === 'auto' ? ' · AUTO' : item.source === 'mixed' ? ' · AUTO 切换' : ''} · ${(item.accuracy * 100).toFixed(2)}% · ` +
                  `MAX ${item.maxCombo} · SCORE ${item.score.toFixed(3)}</div>` +
                  `<div class="library-row-sub">${escapeHtml(new Date(item.playedAt).toLocaleString())} · ` +
                  `P${item.counts.perfect} GR${item.counts.great} G${item.counts.good} M${item.counts.miss} · ` +
                  `${Math.round(item.bpm)} BPM</div></div></div>`,
              )
              .join('') +
            `</div>`,
        )
        .join('')
    : '<div class="library-empty">没有匹配的游玩记录</div>';
}

function openLibrary(tab: 'charts' | 'records'): void {
  libraryOverlay.hidden = false;
  clearConfirm.hidden = true;
  tabChartsBtn.classList.toggle('active', tab === 'charts');
  tabRecordsBtn.classList.toggle('active', tab === 'records');
  renderLibrary();
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

function closeLibrary(): void {
  libraryOverlay.hidden = true;
  clearConfirm.hidden = true;
}

openLibraryBtn.addEventListener('click', () => openLibrary('charts'));
openRecordsBtn.addEventListener('click', () => openLibrary('records'));
tabChartsBtn.addEventListener('click', () => openLibrary('charts'));
tabRecordsBtn.addEventListener('click', () => openLibrary('records'));
closeLibraryBtn.addEventListener('click', closeLibrary);
libraryOverlay.addEventListener('pointerdown', (event) => {
  if (event.target === libraryOverlay) closeLibrary();
});
recordFilter.addEventListener('input', renderLibrary);

chartList.addEventListener('click', (event) => {
  const button = event.target instanceof HTMLButtonElement ? event.target : null;
  if (!button) return;
  const loadId = button.dataset.loadId;
  const deleteId = button.dataset.deleteId;
  if (loadId) {
    const item = readChartLibrary().charts.find((entry) => entry.id === loadId);
    if (!item) return;
    const validation = validateChart(item.file);
    if (!validation.valid) {
      setStatus('error', '谱面已损坏', describeIssues(validation.errors));
      return;
    }
    closeLibrary();
    activateChart(item.file, '本地谱面库', { storedId: item.id });
    return;
  }
  if (deleteId) {
    deleteStoredChart(deleteId);
    renderLibrary();
    setStatus('ready', '谱面已删除', '本地谱面库已更新，下载过的 JSON 文件不受影响。');
  }
});

clearRecordsBtn.addEventListener('click', () => {
  clearConfirm.hidden = false;
});
clearConfirmNo.addEventListener('click', () => {
  clearConfirm.hidden = true;
});
clearConfirmYes.addEventListener('click', () => {
  clearRecords();
  clearConfirm.hidden = true;
  renderLibrary();
  setStatus('ready', '游玩记录已清空', '本地记录已删除；谱面库不受影响。');
});

// 谱面加载后补选 / 复用音频：用独立 file input，避免影响正常“上传音频”流程
audioPromptPickBtn.addEventListener('click', () => chartAudioInput.click());
audioPromptReuseBtn.addEventListener('click', () => {
  const title = pendingChartAudioTitle;
  const cached = title ? sessionAudioByChart.get(chartAudioKey(title)) : undefined;
  if (title && cached) void associateAudio(cached, title);
});
chartAudioInput.addEventListener('change', () => {
  const file = chartAudioInput.files?.[0];
  if (!file) return;
  void associateAudio(file, pendingChartAudioTitle ?? songTitle.value.trim());
  chartAudioInput.value = '';
});

audioBtn.addEventListener('click', () => audioInput.click());
coverBtn.addEventListener('click', () => coverInput.click());
audioInput.addEventListener('change', () => {
  const files = Array.from(audioInput.files ?? []);
  if (files[0]) handleAudioFile(files[0], files.slice(1));
});
coverInput.addEventListener('change', () => {
  const file = coverInput.files?.[0];
  if (file) handleCoverFile(file);
});

/** 一键体验：Vite 页面从 public/ 读取；单文件版使用内嵌的 base64 音频 */
async function loadTestAudio(): Promise<void> {
  testBtn.disabled = true;
  setStatus('loading', '载入测试音频…', '120 BPM / 16 秒的自制鼓点，无任何版权素材');
  try {
    const embedded = (window as unknown as { __TEST_AUDIO_BASE64__?: string }).__TEST_AUDIO_BASE64__;
    let bytes: Uint8Array<ArrayBuffer>;
    if (embedded) {
      const binary = atob(embedded);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    } else {
      const response = await fetch(new URL('test-beat-120bpm.wav', document.baseURI).href);
      if (!response.ok) throw new AnalysisError('测试音频文件不存在，请先运行 npm run test:audio。');
      bytes = new Uint8Array(await response.arrayBuffer());
    }
    handleAudioFile(new File([bytes], 'test-beat-120bpm.wav', { type: 'audio/wav' }));
    await generate();
  } catch (error) {
    const message = error instanceof Error ? error.message : '载入失败，请手动上传音频。';
    setStatus('error', '测试音频载入失败', message);
  } finally {
    testBtn.disabled = false;
  }
}
testBtn.addEventListener('click', () => void loadTestAudio());

// 拖拽导入：音频 → 音频槽；图片 → 封面槽
let dragDepth = 0;
window.addEventListener('dragenter', (event) => {
  event.preventDefault();
  dragDepth++;
  dropOverlay.classList.add('visible');
});
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('dragleave', (event) => {
  event.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlay.classList.remove('visible');
});
window.addEventListener('drop', (event) => {
  event.preventDefault();
  dragDepth = 0;
  dropOverlay.classList.remove('visible');
  const files = Array.from(event.dataTransfer?.files ?? []);
  const chartFiles = files.filter((file) => /\.json$/i.test(file.name) || file.type === 'application/json');
  if (chartFiles[0]) {
    // 谱面文件优先：同时拖入音频时直接关联，否则走“请选择对应音频”提示
    const audioFiles = files.filter((file) => file.type.startsWith('audio/') || AUDIO_RE.test(file.name));
    void handleChartFile(chartFiles[0], audioFiles[0]);
    return;
  }
  const audioFiles = files.filter((file) => file.type.startsWith('audio/') || AUDIO_RE.test(file.name));
  if (audioFiles[0]) handleAudioFile(audioFiles[0], audioFiles.slice(1));
  for (const file of files) {
    if (file.type.startsWith('image/')) handleCoverFile(file);
  }
});

// ---------- 分析 / 生成 ----------
const reportProgress: ProgressFn = (label, ratio) => {
  setStatus('loading', label, `${Math.round(ratio * 100)}% · 全程本地处理，不会上传`);
};

/** 生成链路定点日志：不改生成逻辑，只标记节点与关键参数。 */
function genLog(step: number, label: string, data?: unknown): void {
  if (data === undefined) console.log(`[GEN#${step}] ${label}`);
  else console.log(`[GEN#${step}] ${label}`, data);
}

/**
 * 用已缓存的 AnalysisData 生成谱面并装进游戏。
 * generate() 和“切换难度”共用这一段，后者不会再解码 / 分析音频。
 */
function buildChartFromAnalysis(started: number, settings?: GenSettings): void {
  if (!analysis || !audioFile || !decodedBuffer) return;
  const chartMode = normalizeDifficulty(chartDifficulty.value);
  setStatus(
    'loading',
    '生成中：量化节拍并放置 note…',
    `强拍优先 · ${chartMode} 档 · 特征提取 → Hold/Chord 升级 → 约束过滤`,
  );
  const useManualBpm = skipAuto.checked || lastForcedBpm != null;
  // 判定窗口只取设置面板最终值； GenSettings 是同一次确认的快照，不能引入第二个来源。
  const judgePreset = currentJudgePreset;
  const judgeWindows = currentJudgeWindows();
  const presetError = validateGenSettings({
    laneCount: activeLaneCount,
    fingerMode: fingerDifficulty,
    difficulty: chartMode,
    judgePreset,
    judgeWindows,
  });
  if (presetError !== null) throw new Error(`判定设置不合法：${presetError}`);
  const recommended = DIFFICULTY_CONFIG[chartMode].judgeMode;
  const recommendedWindows = presetWindowsMs(recommended);
  const overridden = judgePreset !== recommended ||
    judgeWindows.perfect !== recommendedWindows.perfect ||
    judgeWindows.great !== recommendedWindows.great ||
    judgeWindows.good !== recommendedWindows.good;
  console.info('[JUDGE] 当前难度 / 推荐判定 / 最终判定 / 是否被用户覆盖', {
    difficulty: chartMode,
    recommendedPreset: recommended,
    finalPreset: judgePreset,
    windowsMs: judgeWindows,
    overridden,
  });
  const chartOptions = {
    ...(useManualBpm ? { bpm: analysis.bpm } : {}),
    difficulty: chartMode,
    laneCount: activeLaneCount,
    judgePreset,
    judgeWindows,
    holdMode: currentHoldMode,
    tailWindowMs: currentTailWindowMs,
    config: {
      laneCount: activeLaneCount,
      fingerDifficulty,
      handShapeConstraint,
    },
  };
  genLog(2, '生成器收到配置', chartOptions);
  chart = generateChart(analysis, chartOptions);
  genLog(8, 'generateChart 返回', {
    notes: chart.notes.length,
    dropped: chart.stats.dropped,
    downgraded: chart.stats.downgraded,
  });
  if (chart.notes.length === 0) {
    throw new Error(
      `未生成有效 note，请检查设置或音频（候选 ${analysis.onsets.length} → 过滤后 0；统计见 GEN#6/#7）`,
    );
  }
  // 调试信息记录覆盖关系，不报错、不改判定窗口。
  chart.stats.log.push(
    `judge difficulty=${chartMode} recommended=${recommended} final=${judgePreset}` +
    ` windows=${formatJudgeWindows(judgeWindows)}` +
    (overridden ? ' 判定被用户覆盖' : ''),
  );
  totalElapsedMs = performance.now() - started;
  logStats(chart);
  generatedFromAnalysis = true;
  applyFingerSettings(false); // 生成后刷新“需重新生成”提示
  refreshAnalysisViz(); // 分析可视化：候选点与标签图例（默认关闭，不影响游玩）
  // 生成结果立即转成可落盘文件；后续保存直接复用它，Chord 不会被拆散改写 id
  const generatedTitle = songTitle.value.trim() || '未命名曲目';
  activeChartFile = toChartFile({
    title: generatedTitle,
    result: chart,
    source: analysis.detection.source === 'manual' ? 'manual' : 'auto',
    audioFileName: audioFile.name,
    judgePreset,
    judgeWindows,
    holdMode: currentHoldMode,
    tailWindowMs: currentTailWindowMs,
  });
  activeChartId = null;
  holdModeDirty = false;
  sessionAudioByChart.set(chartAudioKey(generatedTitle), audioFile);
  hideAudioPrompt();

  player.load(decodedBuffer);
  renderer.loadChart(chart.notes);
  combo.reset();
  resultTracker.reset();
  hideResult();
  updateJudge();
  setPlayIcon(false);
  manualGroup.classList.remove('attention');

  // 低调展示原始检测值 → 采用值；低置信度时给出明确提示
  const detection = analysis.detection;
  detectionNote.classList.toggle('warn', detection.lowConfidence);
  detectionNote.textContent =
    detection.note + (detection.lowConfidence ? ' · 自动识别可能不准确，请确认或手动调整' : '');
  manualBpm.value = String(Math.round(detection.adoptedBpm));

  const sourceLabel =
    detection.source === 'fallback'
      ? '自动分析失败，已用自相关兜底'
      : detection.source === 'manual'
        ? '手动 BPM 模式'
        : '库离线分析完成';
  const mode = `${sourceLabel} · seed ${chart.seed}`;
  const fingerLabel = getFingerPreset(
    chart.config.fingerDifficulty,
    chart.config.laneCount,
  ).label;
  const sparseHint = chart.stats.finger.sparseWarning
    ? ' · 谱面较稀疏，可尝试更高指法难度'
    : '';
  setStatus(
    'success',
    `${chart.bpm} BPM · ${chart.notes.length} notes · ${DIFFICULTY_CONFIG[chartMode].label} · ${chart.config.laneCount} 轨`,
    `${mode} · ${fingerLabel} 最大 ${chart.stats.finger.maxConcurrent} 键 · Tap/Hold/Chord · ` +
    `总耗时 ${Math.round(totalElapsedMs)} ms${sparseHint}`,
  );
  genLog(9, 'UI / 预览更新完成', {
    hasChart: chart !== null,
    notes: chart.notes.length,
    status: statusText.textContent,
    state: statusPill.dataset.state,
    rendererLanes: renderer.laneCount,
    isAnalyzing,
  });
}

/** 切换难度：复用缓存特征重新生成；终止当前播放，避免旧谱面时间轴继续走动。 */
function regenerateFromAnalysis(): void {
  if (isAnalyzing || !analysis || !audioFile || !decodedBuffer) return;
  player.stop();
  setPlayIcon(false);
  try {
    buildChartFromAnalysis(performance.now());
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知错误，请重试。';
    console.error('[GEN#ERR] 复用特征重新生成失败', error);
    setStatus('error', `生成失败：${message}`, '请查看控制台 [GEN#...] 日志定位断点。');
    return;
  }
  updateMetrics();
  setStatus(
    'success',
    `已切换 ${DIFFICULTY_CONFIG[normalizeDifficulty(chartDifficulty.value)].label} · ${chart?.notes.length ?? 0} notes`,
    '复用已缓存的音频特征重新生成，没有重新分析音频；点击播放按钮试玩。',
  );
}

async function generate(forcedBpm?: number, settings?: GenSettings): Promise<void> {
  const fallbackSettings: GenSettings = {
    laneCount: activeLaneCount,
    fingerMode: fingerDifficulty,
    difficulty: normalizeDifficulty(chartDifficulty.value),
    judgePreset: currentJudgePreset,
    judgeWindows: { ...currentJudgeWindows() },
    judgeManuallySet,
  };
  const stored = settings ?? readGenSettings(fallbackSettings);
  // 面板是判定唯一来源：旧 localStorage 快照不得覆盖当前判定选择。
  const effectiveSettings: GenSettings = {
    ...stored,
    judgePreset: currentJudgePreset,
    judgeWindows: { ...currentJudgeWindows() },
    judgeManuallySet,
  };
  genLog(2, '生成入口 generate()', {
    forcedBpm: forcedBpm ?? null,
    config: {
      laneCount: effectiveSettings.laneCount,
      fingerMode: effectiveSettings.fingerMode,
      difficulty: effectiveSettings.difficulty,
      judgePreset: effectiveSettings.judgePreset,
    },
    audioFileName: audioFile?.name ?? null,
    isAnalyzing,
  });
  if (isAnalyzing) {
    genLog(2, '生成入口提前返回：上一次生成尚未结束', { isAnalyzing });
    setStatus('error', '生成失败：上一次生成尚未结束，请等待完成后再试。', '本次点击未进入分析与生成阶段。');
    return;
  }
  if (!audioFile) {
    setStatus('error', '还没有音频', '请先导入 MP3 / WAV / OGG 音频文件。');
    return;
  }
  isAnalyzing = true;
  const started = performance.now();
  generateBtn.disabled = true;
  generateBtn.classList.add('loading');
  generateBtn.textContent = '生成中';
  playBtn.disabled = true;
  restartBtn.disabled = true;
  setStatus('loading', '分析中：准备解码音频…', '全程本地处理，不会上传');

  try {
    await player.resume(); // 用户手势中恢复 AudioContext

    if (!decodedBuffer) decodedBuffer = await decodeAudio(player.context, audioFile);
    genLog(3, 'AudioBuffer 检查', decodedBuffer
      ? { exists: true, duration: decodedBuffer.duration, sampleRate: decodedBuffer.sampleRate }
      : { exists: false, message: '音频未加载或已被释放' });
    if (!decodedBuffer) {
      console.error('[GEN#3] 音频未加载或已被释放', { audioFileName: audioFile.name });
      throw new Error('音频未加载或已被释放');
    }
    if (decodedBuffer.duration < 3) {
      throw new AnalysisError('音频少于 3 秒，无法可靠分析节拍。请换一个更长的文件。');
    }

    genLog(4, '进入音频分析阶段', {
      startedAt: performance.now(),
      skipAuto: skipAuto.checked,
      forcedBpm: forcedBpm ?? null,
      duration: decodedBuffer.duration,
    });
    try {
      if (skipAuto.checked) {
        // 完全跳过自动识别：只解码拿时长，谱面按手动 BPM 的节拍网格生成
        const bpm = clamp(Math.round(Number(manualBpm.value) || 120), 60, 180);
        manualBpm.value = String(bpm);
        analysis = {
          duration: decodedBuffer.duration,
          bpm,
          phase: 0,
          confidence: 0,
          onsets: [],
          envelope: new Float32Array(0),
          frameTimes: new Float32Array(0),
          analysisMs: 0,
          detection: {
            rawBpm: bpm,
            adoptedBpm: bpm,
            confidence: null,
            corrected: false,
            source: 'manual',
            lowConfidence: false,
            note: `手动 BPM ${bpm}（跳过自动分析）`,
          },
        };
        setStatus('loading', `按手动 BPM ${bpm} 生成…`, '未运行自动识别，谱面按节拍网格生成');
      } else {
        analysis = await analyzeBuffer(decodedBuffer, reportProgress, forcedBpm);
        if (analysis.onsets.length < 4) analysis.detection.lowConfidence = true;
      }
      genLog(4, '音频分析完成（含段落/静音特征准备）', {
        bpm: analysis.bpm,
        onsets: analysis.onsets.length,
        candidates: analysis.candidates?.length ?? 0,
        analysisMs: Math.round(analysis.analysisMs),
      });
    } catch (error) {
      console.error('[GEN#4] 音频分析阶段抛出异常', error);
      throw error;
    }

    lastForcedBpm = forcedBpm;
    buildChartFromAnalysis(started, settings);
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知错误，请重试。';
    console.error('[GEN#ERR] 生成入口捕获异常', { message, stack: error instanceof Error ? error.stack : String(error) });
    setStatus('error', `生成失败：${message}`, '请查看控制台 [GEN#...] 日志定位断点。');
    manualGroup.classList.add('attention');
  } finally {
    isAnalyzing = false;
    generateBtn.classList.remove('loading');
    generateBtn.textContent = '生成谱面';
    generateBtn.disabled = !audioFile;
    totalElapsedMs = totalElapsedMs || performance.now() - started;
    updateMetrics();
  }
}

/** 四项生成设置：默认值来自上次保存，确认时严格校验后一次性生效。 */
const pendingGenerate: GenSettings = readGenSettings({
  laneCount: activeLaneCount,
  fingerMode: fingerDifficulty,
  difficulty: normalizeDifficulty(chartDifficulty.value),
  judgePreset: currentJudgePreset,
  judgeWindows: { ...currentJudgeWindows() },
  judgeManuallySet,
});
const generateGroups = [
  generateLaneOptions,
  generateFingerOptions,
  generateChartOptions,
  generateJudgeOptions,
];

function markGenerateOptions(options: HTMLButtonElement[], selected: string): void {
  for (const option of options) {
    const active = option.dataset.genLane === selected ||
      option.dataset.genFinger === selected ||
      option.dataset.genChart === selected ||
      option.dataset.genJudge === selected;
    option.classList.toggle('active', active);
    option.setAttribute('aria-pressed', String(active));
  }
}

function refreshGenerateDialogState(): void {
  markGenerateOptions(generateLaneOptions, String(pendingGenerate.laneCount));
  markGenerateOptions(generateFingerOptions, pendingGenerate.fingerMode);
  markGenerateOptions(generateChartOptions, pendingGenerate.difficulty);
  markGenerateOptions(generateJudgeOptions, pendingGenerate.judgePreset);
  generateJudgeWindow.textContent = formatJudgeWindows(
    resolveJudgeWindows(pendingGenerate.judgePreset, pendingGenerate.judgeWindows),
  );
  genStrengthToggle.checked = (window as unknown as { __glassDensityApi?: { isEnabled: () => boolean } })
    .__glassDensityApi?.isEnabled() ?? true;
  generateError.hidden = true;
  generateError.textContent = '';

  const meta = activeChartFile?.meta;
  const stale = chart != null && (
    chart.config.laneCount !== pendingGenerate.laneCount ||
    chart.config.fingerDifficulty !== pendingGenerate.fingerMode ||
    chart.config.difficulty !== pendingGenerate.difficulty ||
    (meta?.judgePreset != null && meta.judgePreset !== pendingGenerate.judgePreset)
  );
  const notes = genSettingNotes(pendingGenerate, stale);
  generateHint.textContent = notes.join(' ');
  generateHint.hidden = notes.length === 0;
}

function openGenerateDialog(): void {
  // 每次打开都以面板为准带入判定；弹窗内的选择临时保存到确认时才写回面板。
  pendingGenerate.judgePreset = currentJudgePreset;
  pendingGenerate.judgeWindows = { ...currentCustomWindows };
  pendingGenerate.judgeManuallySet = judgeManuallySet;
  refreshGenerateDialogState();
  generateDialog.hidden = false;
  generateConfirmBtn.focus();
}

function closeGenerateDialog(): void {
  generateDialog.hidden = true;
  generateBtn.focus();
}

function bindGenerateOptions(
  options: HTMLButtonElement[],
  read: (option: HTMLButtonElement) => string,
  select: (value: string) => void,
): void {
  for (const option of options) {
    option.addEventListener('click', () => {
      select(read(option));
      refreshGenerateDialogState();
    });
  }
}

bindGenerateOptions(generateLaneOptions, (option) => option.dataset.genLane ?? '', (value) => {
  pendingGenerate.laneCount = normalizeLaneCount(Number(value));
});
bindGenerateOptions(generateFingerOptions, (option) => option.dataset.genFinger ?? '', (value) => {
  pendingGenerate.fingerMode = normalizeFingerDifficulty(value);
});
bindGenerateOptions(generateChartOptions, (option) => option.dataset.genChart ?? '', (value) => {
  pendingGenerate.difficulty = normalizeDifficulty(value);
  // 未手动改判定时，弹窗里切换难度也只自动填入该难度推荐值。
  if (!judgeManuallySet && !pendingGenerate.judgeManuallySet) {
    pendingGenerate.judgePreset = recommendJudgePresetFor(pendingGenerate.difficulty);
  }
});
bindGenerateOptions(generateJudgeOptions, (option) => option.dataset.genJudge ?? '', (value) => {
  pendingGenerate.judgePreset = normalizeJudgePreset(value);
  pendingGenerate.judgeManuallySet = true;
  if (pendingGenerate.judgePreset === 'custom') {
    pendingGenerate.judgeWindows = { ...currentCustomWindows };
  }
});

/** 确认生成：先校验，再写盘，最后关闭面板进入生成中状态。 */
function confirmGenerate(source: 'click' | 'enter' | 'api' = 'click'): void {
  genLog(1, `设置面板确认（${source}）`, { ...pendingGenerate });
  const error = validateGenSettings(pendingGenerate);
  if (error !== null) {
    generateError.textContent = `生成设置不合法：${error}`;
    generateError.hidden = false;
    return;
  }
  writeGenSettings(pendingGenerate);
  closeGenerateDialog();
  applyLaneCount(pendingGenerate.laneCount, { regenerate: false });
  fingerDifficulty = pendingGenerate.fingerMode;
  applyFingerSettings(true);
  // 先落定玩家判定（含手动标记），再切难度，避免难度推荐回写覆盖。
  applyJudgeMode(pendingGenerate.judgePreset, {
    manual: true,
    windows: pendingGenerate.judgeWindows ?? currentCustomWindows,
  });
  setChartDifficulty(pendingGenerate.difficulty, { regenerate: false });
  genLog(2, '调用生成入口 generate()', { ...pendingGenerate });
  void generate(undefined, pendingGenerate).catch((error) => {
    console.error('[GEN#ERR] generate Promise 未捕获拒绝', error);
  });
}

generateConfirmBtn.addEventListener('click', () => confirmGenerate('click'));
generateCancelBtn.addEventListener('click', closeGenerateDialog);
genStrengthToggle.addEventListener('change', () => {
  (window as unknown as {
    __glassDensityApi?: { setEnabled: (enabled: boolean) => void };
  }).__glassDensityApi?.setEnabled(genStrengthToggle.checked);
});
generateDialog.addEventListener('click', (event) => {
  if (event.target === generateDialog) closeGenerateDialog();
});

// 方向键在当前选项组内循环；Enter 确认生成；Tab 限制在面板内；Esc 由全局处理器取消
generateDialog.addEventListener('keydown', (event) => {
  if (event.code === 'ArrowLeft' || event.code === 'ArrowRight' ||
      event.code === 'ArrowUp' || event.code === 'ArrowDown') {
    const group = generateGroups.find((items) => items.includes(event.target as HTMLButtonElement));
    if (!group) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const index = group.indexOf(event.target as HTMLButtonElement);
    const step = event.code === 'ArrowLeft' || event.code === 'ArrowUp' ? -1 : 1;
    const next = group[(index + step + group.length) % group.length];
    next.focus();
    next.click();
    return;
  }
  if (event.code === 'Enter' && event.target !== generateCancelBtn) {
    event.preventDefault();
      event.stopImmediatePropagation();
      confirmGenerate('enter');
      return;
  }
  if (event.code === 'Tab') {
    const focusables = Array.from(generateDialog.querySelectorAll<HTMLButtonElement>('button:not([disabled])'));
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
});
generateBtn.addEventListener('click', openGenerateDialog);

manualBtn.addEventListener('click', () => {
  const bpm = clamp(Math.round(Number(manualBpm.value) || 120), 60, 180);
  manualBpm.value = String(bpm);
  manualGroup.classList.remove('attention');
  detectionNote.textContent = `手动覆盖为 ${bpm} BPM（仍使用检测到的能量峰值）`;
  detectionNote.classList.remove('warn');
  void generate(bpm);
});

/** Tap Tempo：取最近 4–6 次点击的平均间隔换算 BPM */
const tapTimes: number[] = [];
tapBtn.addEventListener('click', () => {
  const now = performance.now();
  if (tapTimes.length && now - tapTimes[tapTimes.length - 1] > 2000) tapTimes.length = 0;
  tapTimes.push(now);
  if (tapTimes.length > 6) tapTimes.shift();

  if (tapTimes.length < 2) {
    detectionNote.textContent = 'Tap Tempo：继续点击（建议 4–6 次）…';
    return;
  }
  let total = 0;
  for (let i = 1; i < tapTimes.length; i++) total += tapTimes[i] - tapTimes[i - 1];
  const averageMs = total / (tapTimes.length - 1);
  const bpm = clamp(Math.round(60000 / averageMs), 60, 180);
  manualBpm.value = String(bpm);
  detectionNote.textContent = `Tap Tempo：${tapTimes.length} 次点击 · 平均 ${Math.round(averageMs)}ms → ${bpm} BPM`;
  detectionNote.classList.remove('warn');
});

// ---------- 播放控制 ----------
async function playPause(): Promise<void> {
  if (!chart) {
    setStatus('error', '还没有谱面', '请先导入音频并点击“生成谱面”。');
    return;
  }
  await player.resume();
  if (player.isPlaying) {
    player.pause();
    setPlayIcon(false);
    setStatus('success', `已暂停 · ${chart.bpm} BPM`, '按空格或点击播放按钮继续。');
  } else {
    player.play();
    setPlayIcon(true);
    setStatus('success', `播放中 · ${chart.bpm} BPM`, 'D / F / J / K 或点击轨道即可击中 note。');
  }
}

async function restart(): Promise<void> {
  if (!chart) return;
  hideResult();
  await player.resume();
  player.stop();
  renderer.reset();
  combo.reset();
  resultTracker.reset();
  autoPlay.reset();
  updateJudge();
  player.play();
  setPlayIcon(true);
  setStatus('success', `重新开始 · ${chart.bpm} BPM`, '已从 0 秒重新播放。');
}

playBtn.addEventListener('click', () => void playPause());
restartBtn.addEventListener('click', () => void restart());
volumeInput.addEventListener('input', () => player.setVolume(Number(volumeInput.value) / 100));

/** pointerId → lane：支持多点同时按下不同轨道，也兼容轨道重建后的事件委托 */
const activePointers = new Map<number, number>();

laneContainer.addEventListener('pointerdown', (event) => {
  // 同一触摸点的重复 pointerdown 直接合并，防止按住期间输入队列膨胀。
  if (activePointers.has(event.pointerId)) return;
  const target = event.target as HTMLElement | null;
  const laneElement = target?.closest?.('.lane') as HTMLElement | null;
  if (!laneElement) return;
  const index = Number(laneElement.dataset.lane);
  if (!Number.isInteger(index) || index < 0 || index >= renderer.laneCount) return;
  // .stage/.lanes/.lane 已设置 touch-action:none；这里无需 preventDefault，可保持 passive。
  activePointers.set(event.pointerId, index);
  // 事件回调里立即用 AudioContext 时钟换算音乐时间并判定，不等待 rAF
  renderer.hit(index, player.musicTimeAt(player.context.currentTime));
}, { passive: true });

// 统一在 window 上按 pointerId 收尾：轨道内/外松开都只 release 一次。
for (const type of ['pointerup', 'pointercancel'] as const) {
  window.addEventListener(type, (event) => {
    const index = activePointers.get(event.pointerId);
    if (index == null) return;
    activePointers.delete(event.pointerId);
    renderer.release(index, player.musicTimeAt(player.context.currentTime));
  }, { passive: true });
}
window.addEventListener('blur', () => {
  if (!activePointers.size) return;
  const now = player.musicTimeAt(player.context.currentTime);
  for (const index of activePointers.values()) renderer.release(index, now);
  activePointers.clear();
});

/**
 * 校准面板打开时独占键盘：空格 = 跟拍 / 开始，Esc = 跳过。
 * 用 stopImmediatePropagation 拦住游戏快捷键，滑块聚焦时仍保留原生方向键。
 */
window.addEventListener('keydown', (event) => {
  if (calibrationOverlay.hidden) return;
  const target = event.target as HTMLElement | null;
  const tag = target?.tagName;

  if (event.code === 'Escape') {
    event.preventDefault();
    event.stopImmediatePropagation();
    skipCalibration();
    return;
  }
  if (event.code === 'Space') {
    if (tag === 'INPUT') return; // 手动微调滑块的原生键盘操作
    if (tag === 'BUTTON' && calibPhase !== 'running') return; // 让按钮原生响应 Space
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;
    if (calibPhase === 'running') tapCalibration();
    else if (calibPhase === 'intro') void startCalibration();
    return;
  }
  // 面板内其他按键不传给游戏（D/F/J/K 等）
  event.stopImmediatePropagation();
});

window.addEventListener('keydown', (event) => {
  if (!calibrationOverlay.hidden) return;
  // 生成设置弹窗打开时独占键盘，避免 D/F/J/K 直接打到当前谱面
  if (!generateDialog.hidden) {
    if (event.code === 'Escape') {
      event.preventDefault();
      closeGenerateDialog();
    }
    event.stopImmediatePropagation();
    return;
  }
  // 谱面库面板打开时独占键盘；筛选框与按钮保留原生操作
  if (!libraryOverlay.hidden) {
    const tag = (event.target as HTMLElement | null)?.tagName;
    if (event.code === 'Escape') {
      event.preventDefault();
      closeLibrary();
    }
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'BUTTON') event.stopImmediatePropagation();
    return;
  }
  // 结算面板打开时独占键盘：按钮保留原生 Space / Enter，Esc 返回菜单
  if (!resultOverlay.hidden) {
    if (event.target instanceof HTMLButtonElement) return;
    if (event.code === 'Escape') {
      event.preventDefault();
      byId<HTMLButtonElement>('resultBackBtn').click();
    }
    event.stopImmediatePropagation();
    return;
  }
  const target = event.target as HTMLElement | null;
  const tag = target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return; // 滑块的方向键 / 下拉框的原生操作优先
  }
  const onButton = tag === 'BUTTON'; // 按钮聚焦时仍可用 D/F/J/K，但 Space 留给按钮自身

  const lane = laneKeys.indexOf(event.code);
  if (lane >= 0) {
    event.preventDefault();
    if (!event.repeat) {
      // 立即记录按键瞬间的音频时间；同一帧多次按键会逐条进入输入缓冲并判定
      renderer.hit(lane, player.musicTimeAt(player.context.currentTime));
    }
    return;
  }
  if (event.code === 'Space') {
    if (onButton) return; // Space / Enter 交给聚焦的按钮，避免误触播放
    event.preventDefault();
    void playPause();
  } else if (event.code === 'KeyR') {
    if (onButton) return;
    void restart();
  } else if (event.code === 'End') {
    if (onButton) return;
    event.preventDefault();
    player.stop();
    showResult('手动结束');
  }
});

window.addEventListener('keyup', (event) => {
  const lane = laneKeys.indexOf(event.code);
  if (lane >= 0) renderer.release(lane, player.musicTimeAt(player.context.currentTime));
});

// ---------- 逐帧循环 ----------
let lastDebugUpdate = 0;
/** 调试面板：默认关闭且关闭时零统计；开启后降到每 250ms 刷新一次。 */
function updateDebug(now: number): void {
  if (debugPanel.hidden) return;
  const perf = performance.now();
  if (perf - lastDebugUpdate < 250) return;
  lastDebugUpdate = perf;

  const state: DebugSnapshot = renderer.getDebugState(now);
  debugRecent.innerHTML = state.recent.length
    ? state.recent
        .map(
          (item) =>
            `<div class="debug-row${item.result === 'ANOMALY' ? ' is-anomaly' : ''}">` +
            `<span>${item.noteId}</span><span>L${item.lane}</span>` +
            `<span>${item.deltaMs >= 0 ? '+' : ''}${item.deltaMs}ms</span><b>${item.result}</b></div>`,
        )
        .join('')
    : '<div class="debug-empty">等待判定…</div>';

  debugPending.innerHTML = state.pending.length
    ? state.pending
        .slice(0, 12)
        .map(
          (item) =>
            `<div class="debug-row"><span>${item.time.toFixed(2)}s</span>` +
            `<span>L${item.lane}</span><span>${item.type}</span><span>${item.id}</span></div>`,
        )
        .join('')
    : '<div class="debug-empty">窗口内无可判定 note</div>';

  debugAnomaly.textContent = `异常 ${state.anomalies} · 方向反转 ${state.directionReversals}`;
  debugAnomaly.classList.toggle('has-anomaly', state.anomalies > 0 || state.directionReversals > 0);
  debugMode.textContent =
    `${
      state.tailMode === 'no-tail' ? '无尾判'
        : state.tailMode === 'allow-release' ? `允许中间松手 ±${state.tailWindowMs}ms`
          : `有尾判 ±${state.tailWindowMs}ms`
    } · ${state.holdHitMs}/${state.holdBarelyMs}ms`;

  const comboState = combo.snapshot(now);
  debugCombo.textContent = `${comboState.combo} / ${comboState.maxCombo}`;
  debugComboHolds.innerHTML = comboState.activeHolds.length
    ? comboState.activeHolds
        .map(
          (hold) =>
            `<div class="debug-row"><span>L${hold.lane}</span>` +
            `<span>按住 ${hold.heldMs}ms</span><span>下次 ${hold.nextTickMs}ms</span>` +
            `<span>tick ${hold.ticks}</span></div>`,
        )
        .join('')
    : `<div class="debug-empty">无活跃 Hold · tick ${comboState.tickInterval.toFixed(2)}s · 宽限 ${comboState.tailGraceMs}ms</div>`;
}

let rafId = 0;
let lastTimeLabel = '';
function frame(): void {
  rafId = requestAnimationFrame(frame);
  player.tick();
  // 同槽位合并只在真实播放时启用；设置预览 / 诊断调用保持原有逐次发声。
  hitSounds.setHighDensity(chartHighDensity && player.isPlaying);
  // 下落位置同样只由 AudioContext.currentTime 推导，rAF 仅负责触发刷新
  const now = player.musicTimeNow();
  // Auto 判定源必须先于 renderer.update()，否则自动命中会被 missCursor 抢先判 Miss。
  autoPlay.scan(now);
  renderer.update(now);
  // Combo tick 用同一个音频时钟推进；暂停时 now 冻结，不会继续累加
  combo.update(now, (id) => renderer.isHoldHeld(id));
  updateDebug(now);
  updatePreview(performance.now() / 1000);
  updateCalibrationVisual();
  updateCoverBreath();
  const label = `${formatTime(now)} / ${formatTime(player.duration)}`;
  if (label !== lastTimeLabel) {
    lastTimeLabel = label;
    timeReadout.textContent = label;
  }
  holdDiag.endFrame();
}
/** 页面隐藏时彻底停掉 rAF（此前只是空转），恢复时续跑；音频时钟不受影响。 */
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    // 后台不再读取 FFT，避免无渲染时继续占用主线程。
    player.setFftInterval(1e9);
  } else {
    // 移动端切回前台时 AudioContext 可能被挂起；恢复失败会显式告警。
    void player.resume();
    player.setFftInterval(lowFx ? 100 : 0);
    // 后台期间地址栏 / 视口可能变化，回来后重算判定线与容器几何。
    window.dispatchEvent(new Event('resize'));
    if (!rafId) rafId = requestAnimationFrame(frame);
  }
});
// 触摸事件同步唤醒音频上下文；passive 监听不阻断页面滚动，只负责调度音频。
window.addEventListener('touchstart', () => { void player.resume(); }, { passive: true });
if (!document.hidden) rafId = requestAnimationFrame(frame);

// 离开页面时释放封面 URL，避免长时间停留后遗留 Blob
window.addEventListener('pagehide', () => {
  releaseCoverUrl(coverUrl);
  coverUrl = null;
});

// ---------- 初始状态 ----------
setStatus('idle', '导入音频开始', '支持 MP3 / WAV / OGG；点击或拖拽音频到页面。文件仅在本机浏览器处理。');
updateMetrics();

/**
 * 性能探针专用入口：只有测试脚本在页面脚本执行前显式置位才挂载。
 * 正常游玩（含独立发行版）不会暴露任何内部对象，也不改变游戏行为。
 */
if ((window as unknown as { __GR_PROBE_EXPOSE?: boolean }).__GR_PROBE_EXPOSE === true) {
  const probeWindow = window as unknown as Record<string, unknown>;
  probeWindow.__glassApi = {
    renderer,
    player,
    combo,
    comboDisplay,
    resultTracker,
    hitSounds,
    generate,
    generateChart,
    getChart: () => chart,
    setChart: (next: ChartResult) => {
      chart = next;
      renderer.loadChart(next.notes);
      autoPlay.reset();
    },
    autoPlay,
  };
  probeWindow.__glassLaneApi = {
    applyCount: (count: unknown) => applyLaneCount(count, { persist: false }),
    getCount: () => activeLaneCount,
    getKeys: () => laneKeys.slice(),
  };
  probeWindow.__glassLaneTouchApi = {
    config: () => ({ ...LANE_TOUCH_GLOW_CONFIG }),
    snapshot: () => laneTouchGlowSnapshot(),
    clear: () => clearLaneTouchGlow(),
    rebind: () => rebindLaneTouchGlow(),
  };
  probeWindow.__GR_LANE_TOUCH_VERSION = 114;
  probeWindow.__GR_HIT_FEEDBACK_VERSION = 118;
  probeWindow.__GR_PLAY_ZOOM_VERSION = 119;
  probeWindow.__GR_DENSE_FALLBACK_VERSION = 120;
  probeWindow.__glassPlayZoomApi = {
    config: () => playZoom.config(),
    state: () => playZoom.state(),
    cycle: () => playZoom.cycle(),
    lock: () => playZoom.lock(),
    unlock: () => playZoom.unlock(),
  };
  probeWindow.__glassHitFeedbackApi = {
    config: () => ({ ...HIT_FEEDBACK_CONFIG, prewarm: { ...HIT_FEEDBACK_CONFIG.prewarm } }),
    coarsePointer: () => isCoarsePointer(),
    lowFx: () => lowFx,
  };
  probeWindow.__glassDenseFallbackApi = {
    config: () => ({ ...DENSE_RENDER_CONFIG }),
    lowEndDevice: () => shouldAutoLowFx(true, false),
    chartHighDensity: () => chartHighDensity,
  };
  probeWindow.__glassPerfApi = {
    setLowFx: applyLowFx,
    getLowFx: () => lowFx,
    stats: () => ({
      lowFx,
      rendererNotes: (renderer as unknown as { notes?: unknown[] }).notes?.length ?? 0,
      notePool: (renderer as unknown as { pool?: unknown[] }).pool?.length ?? 0,
      particlePool: (renderer as unknown as { shardPool?: unknown[] }).shardPool?.length ?? 0,
      renderer: renderer.getPerfSnapshot(),
      ...((player as unknown as { perfStats?: () => unknown }).perfStats?.() ?? {}),
    }),
  };
  probeWindow.__GR_IDLE_VERSION = 87;
  probeWindow.__glassHoldPerfApi = {
    setHoldFx: (off: boolean) => applyHoldFx(off),
    getHoldFx: () => holdFxOff,
    config: () => ({ holdFxOff, holdBodyBaseHeight: 100, tickCoalesced: true }),
  };
  probeWindow.__GR_HOLD_PERF_VERSION = 94;
  probeWindow.__GR_SET_HOLD_TAIL_PAD = setHoldTailPaddingMs;
  probeWindow.__GR_HOLD_MODE_VERSION = 88;
  probeWindow.__GR_ALLOW_RELEASE_VERSION = 101;
  probeWindow.__GR_JUDGE_VERSION = 91;
  probeWindow.__GR_RANK_VERSION = 93;
  probeWindow.__GR_AUTOPLAY_VERSION = 97;
  probeWindow.__GR_VOCAL_VERSION = 103;
  const rankApi = {
    config: () => ({
      weights: { ...RANK_CONFIG.accuracyWeights },
      tiers: { ...RANK_CONFIG.tiers },
      priority: [...RANK_CONFIG.priority],
    }),
    calculate: (input: unknown) => calculateRank(input as Parameters<typeof calculateRank>[0]),
    priority: (rank: string) => rankPriority(rank),
    snapshot: () => resultTracker.snapshot(chart?.notes.length ?? 0, combo.maxCombo),
    show: (input: unknown) => {
      const result = calculateRank(input as Parameters<typeof calculateRank>[0]);
      const score = Math.min(
        1,
        result.accuracy * DEFAULT_RESULT_CONFIG.scoreWeights.accuracy +
          (result.total > 0 ? Math.min(1, result.counts.perfect / result.total) : 0) *
            DEFAULT_RESULT_CONFIG.scoreWeights.combo,
      );
      resultDisplay.show(
        {
          counts: { ...result.counts },
          total: result.total,
          maxCombo: Math.max(0, Math.round((input as { maxCombo?: number }).maxCombo ?? 0)),
          accuracy: result.accuracy,
          score,
          rank: result.rank,
          rankReason: result.reason,
          perfectCombo: result.perfectCombo,
          fullCombo: result.fullCombo,
          tailHits: (input as { tailHits?: number }).tailHits ?? 0,
          holdHeads: (input as { holdHeads?: number }).holdHeads ?? 0,
          tailMisses: (input as { tailMisses?: number }).tailMisses ?? 0,
          tailHoldMisses: (input as { tailHoldMisses?: number }).tailHoldMisses ?? 0,
          holdBreakMisses: (input as { holdBreakMisses?: number }).holdBreakMisses ?? 0,
          judged: result.counts.perfect + result.counts.great + result.counts.good + result.counts.miss,
        },
        { title: 'Rank Probe', difficulty: 'Normal', bpm: 120, coverUrl: null },
        false,
      );
      return result;
    },
    ui: () => ({
      hidden: resultOverlay.hidden,
      revealed: resultOverlay.classList.contains('is-revealed'),
      grade: byId('resultGrade').textContent,
      reason: byId('resultRankReason').textContent,
      detail: byId('resultRankLine').textContent,
      counts: byId('resultRankCounts').textContent,
      tag: byId('resultRankTags').textContent,
      tagHidden: byId('resultRankTags').hidden,
    }),
    record: (input: unknown, title = 'Rank Probe') => {
      const result = calculateRank(input as Parameters<typeof calculateRank>[0]);
      const raw = input as { maxCombo?: number; holdMode?: HoldMode };
      appendRecord({
        chartTitle: title,
        difficulty: 'Normal',
        bpm: 120,
        score: result.accuracy,
        accuracy: result.accuracy,
        rank: result.rank,
        maxCombo: Math.max(0, Math.round(raw.maxCombo ?? 0)),
        counts: { ...result.counts },
        rankReason: result.reason,
        perfectCombo: result.perfectCombo,
        fullCombo: result.fullCombo,
        totalNotes: result.total,
        holdMode: raw.holdMode ?? 'no-tail',
      });
      return result;
    },
    clearRecords: () => clearRecords(),
    records: (title: string) => readRecords().filter((item) => item.chartTitle === title),
    best: (title: string) => {
      const list = readRecords().filter((item) => item.chartTitle === title);
      const best = bestRecord(list);
      return best ? { rank: best.rank, accuracy: best.accuracy } : null;
    },
    markComboBreak: () => resultTracker.noteComboBreak(),
    reset: () => {
      resultTracker.reset();
      combo.reset();
      resultDisplay.hide();
    },
  };
  probeWindow.__glassRankApi = rankApi;
  const judgeApi = {
    config: () => ({
      preset: currentJudgePreset,
      customWindows: { ...currentCustomWindows },
      effective: currentJudgeWindows(),
      manuallySet: judgeManuallySet,
      fromChart: judgeFromChart,
      recommended: recommendedJudgePreset(),
      difficulty: normalizeDifficulty(chartDifficulty.value),
    }),
    setPreset: (preset: unknown, windows?: JudgeWindows) => {
      applyJudgeMode(normalizeJudgePreset(preset), {
        manual: true,
        windows: windows ?? currentCustomWindows,
      });
      return judgeApi.config();
    },
    setCustom: (windows: JudgeWindows) => judgeApi.setPreset('custom', windows),
    setDifficulty: (value: unknown) => {
      setChartDifficulty(value, { regenerate: false });
      return judgeApi.config();
    },
    classify: (absMs: number) => classifyJudgement(absMs, renderer.getJudgeWindow()),
    rendererWindow: () => renderer.getJudgeWindow(),
    chartMeta: () => ({
      judgePreset: activeChartFile?.meta.judgePreset ?? null,
      judgeWindows: activeChartFile?.meta.judgeWindows ?? null,
    }),
    debugLog: () => chart?.stats.log.filter((line) => line.startsWith('judge ')) ?? [],
    stored: () => ({
      preset: window.localStorage.getItem('rhythm.judgePreset'),
      windows: window.localStorage.getItem('rhythm.judgeWindows'),
      manual: window.localStorage.getItem('rhythm.judgeManuallySet'),
    }),
  };
  probeWindow.__glassJudgeApi = judgeApi;
  probeWindow.__glassIdleApi = {
    config: {
      lowFxDefault: defaultLowFx(),
      coverBreathIntervalMs: COVER_BREATH_INTERVAL,
      previewIntervalMs: lowFx ? 120 : 100,
      debugIntervalMs: 250,
      backgroundStatic: true,
      holdMode: currentHoldMode,
      tailWindowMs: currentTailWindowMs,
    },
    stats: () => ({
      lowFx,
      previewVisible,
      debugHidden: debugPanel.hidden,
      coverBreathEnabled,
      renderer: renderer.getPerfSnapshot(),
    }),
  };
  probeWindow.__glassHoldModeApi = {
    config: () => ({ holdMode: currentHoldMode, tailWindowMs: currentTailWindowMs }),
    set: (mode: unknown, windowMs?: number) =>
      applyHoldMode(normalizeHoldMode(mode), windowMs ?? currentTailWindowMs, { persist: false }),
    reset: () => {
      renderer.reset();
      combo.reset();
      resultTracker.reset();
    },
    setHold: (time = 1, lane = 0, duration = 0.5) => {
      if (!chart) return false;
      const note = {
        id: `probe-hold-${Math.round(time * 1000)}-${lane}`,
        time, lane, color: '#8ad8e8', accent: false, beat: Math.round(time * 2),
        type: 'hold' as const, headTime: time, duration, tailTime: time + duration,
        judged: false, result: null, status: 'pending' as const, tailResult: null,
      };
      chart = { ...chart, notes: [note] };
      renderer.loadChart(chart.notes);
      return true;
    },
    update: (now: number) => {
      renderer.update(now);
      combo.update(now, (id) => renderer.isHoldHeld(id));
    },
    stats: () => ({
      renderer: renderer.getDebugState(player.musicTimeNow()),
      combo: combo.snapshot(player.musicTimeNow()),
      result: resultTracker.snapshot(chart?.notes.length ?? 0, combo.maxCombo),
    }),
  };
}
