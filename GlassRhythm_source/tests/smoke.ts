/**
 * 端到端本地验证：分析测试音频 → 生成谱面 → 模拟播放 → 逐 note 命中。
 * 用 esbuild 打包后在 Node 执行（见 run-smoke.mjs），浏览器 API 由 setup.ts 提供最小桩。
 */
import './setup';
import { createStageStub, fakeAnalyser, fakeClock, makeElement, mkNote } from './setup';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeChannelData } from 'realtime-bpm-analyzer/node';
import { analyzeBuffer, correctBpmOctave, ANALYSIS_CONFIG } from '../src/analyzer';
import {
  DIFFICULTY_PRESETS,
  generateChart,
  resolveChartConfig,
  validateChart,
  validateHoldIntegrity,
} from '../src/chart';
import { AudioPlayer } from '../src/player';
import type { DetailedSectionLabel } from '../src/types';
import {
  makeManualCover,
  normalizeMime,
  pictureToBytes,
  readEmbeddedCover,
  releaseCoverUrl,
  type TagCallbacks,
} from '../src/cover';
import {
  filterValidDeltas,
  median,
  normalizeOffsetMs,
  computeOffsetMs,
  describeOffset,
  nearestBeatIndex,
  scheduleMetronome,
  readCalibration,
  writeCalibration,
  METRONOME_BPM,
  BEAT_INTERVAL,
  TOTAL_BEATS,
  COUNT_IN_BEATS,
  MAX_DELTA_MS,
  MIN_VALID_TAPS,
} from '../src/calibration';
import {
  RhythmRenderer,
  HOLD_BODY_BASE_HEIGHT,
  DEFAULT_APPROACH_TIME,
  MIN_APPROACH_TIME,
  MAX_APPROACH_TIME,
  clampApproachTime,
  multiplierToApproachTime,
  approachTimeToMultiplier,
  mapTimeToY,
  JUDGE_WINDOW_PRESETS,
  DEFAULT_JUDGE_MODE,
  classifyJudgement,
  type HitResult,
  type Judgement,
  type TailResultEvent,
} from '../src/renderer';
import {
  ComboTracker,
  ComboDisplay,
  DEFAULT_COMBO_TICK_INTERVAL,
  DEFAULT_TAIL_GRACE_MS,
  type ComboChange,
} from '../src/combo';
import {
  FINGER_PRESETS,
  FINGER_WHITELIST,
  FOUR_LANE_WHITELIST,
  analyzeFingering,
  applyFingerFilter,
  fingerMoments,
  getFingerPreset,
  holdFingerEnd,
  isAllowedShape,
  requiredFingers,
  setHoldTailPaddingMs,
  whitelistForLaneCount,
} from '../src/fingering';
import {
  DEFAULT_LANE_KEYS,
  LANE_COUNT,
  LANE_COUNT_OPTIONS,
  LEGACY_LANE_TO_SIX,
  migrateLegacyLane,
  normalizeLaneCount,
  readLaneKeys,
  resolveLaneKeys,
  writeLaneKeys,
} from '../src/lanes';
import {
  DIFFICULTY_CONFIG,
  MASTER_RULES,
  capFingerDifficulty,
  formatDifficultyStats,
  normalizeDifficulty,
} from '../src/difficulty';
import {
  ResultTracker,
  ResultDisplay,
  DEFAULT_RESULT_CONFIG,
  rankFromScore,
} from '../src/result';
import {
  RANK_CONFIG,
  calculateRank,
  rankPriority,
  accuracyTier,
} from '../src/rank';
import {
  CHART_FORMAT_VERSION,
  loadChart as loadChartFile,
  validateChart as validateChartFile,
  saveChart as saveChartFile,
  describeIssues,
  chartFileName,
  toChartFile,
  toChartResult,
  type ChartFile,
} from '../src/chartIO';
import {
  CHART_STORAGE_KEY,
  RECORD_STORAGE_KEY,
  MAX_STORED_CHARTS,
  MAX_RECORDS_PER_CHART,
  readChartLibrary,
  saveChartToLibrary,
  deleteStoredChart,
  readStoredChart,
  appendRecord,
  readRecords,
  filterRecords,
  groupRecords,
  bestRecord,
  clearRecords,
  type StorageLike,
} from '../src/storage';
import {
  describeCombination,
  GEN_SETTINGS_KEY,
  genSettingNotes,
  readGenSettings,
  readJudgeSettings,
  validateGenSettings,
  writeGenSettings,
  writeJudgeSettings,
} from '../src/genSettings';
import {
  normalizeJudgeWindows,
  presetWindowsMs,
  resolveJudgeWindows,
  validateJudgeWindows,
} from '../src/judgeWindows';
import type { AnalysisData, ChartNote, ChartResult, ChordNote, GenSettings, HoldNote } from '../src/types';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`断言失败：${message}`);
}

// 封面测试用 Blob URL 桩：记录创建与释放，验证切歌时旧 URL 能被回收
const createdCoverUrls: string[] = [];
const revokedCoverUrls: string[] = [];
let coverUrlSeq = 0;
(URL as unknown as { createObjectURL: (blob: Blob) => string }).createObjectURL = () => {
  const url = `blob:cover-${++coverUrlSeq}`;
  createdCoverUrls.push(url);
  return url;
};
(URL as unknown as { revokeObjectURL: (url: string) => void }).revokeObjectURL = (url: string) => {
  revokedCoverUrls.push(url);
};

// 全程收集控制台警告，末尾检查没有 Hold 方向反转 / 非法时长告警
const warnings: string[] = [];
const baseWarn = console.warn;
console.warn = (...args: unknown[]) => {
  warnings.push(args.map(String).join(' '));
  baseWarn(...args);
};

/** 读取 16-bit PCM WAV 的采样数据 */
function readWavSamples(path: string): { sampleRate: number; data: Float32Array } {
  const bytes = readFileSync(path);
  const sampleRate = bytes.readUInt32LE(24);
  const channels = bytes.readUInt16LE(22);
  const bitsPerSample = bytes.readUInt16LE(34);
  const dataLength = bytes.readUInt32LE(40);
  check(bitsPerSample === 16, '测试音频应为 16-bit PCM');

  const frames = Math.floor(dataLength / (channels * 2));
  const data = new Float32Array(frames);
  for (let i = 0; i < frames; i++) data[i] = bytes.readInt16LE(44 + i * 2) / 32768;
  return { sampleRate, data };
}

/** 包装成 analyzeBuffer 需要的 AudioBuffer 形状 */
function readWavAsAudioBuffer(path: string): AudioBuffer {
  const { sampleRate, data } = readWavSamples(path);
  return {
    duration: data.length / sampleRate,
    sampleRate,
    numberOfChannels: 1,
    getChannelData: () => data,
  } as unknown as AudioBuffer;
}

const here = dirname(fileURLToPath(import.meta.url));
const wavPath = join(here, '..', 'public', 'test-beat-120bpm.wav');
const audio = readWavAsAudioBuffer(wavPath);
const { sampleRate, data: pcm } = readWavSamples(wavPath);

// ---------- 0. 库的离线检测 + 八度纠错单元验证 ----------
const libraryReading = await analyzeChannelData(pcm, sampleRate);
check(libraryReading !== null, '库应能检测出测试音频的 BPM');
if (libraryReading) {
  check(Math.round(libraryReading.bpm) === 120, `库默认范围应得到 120 BPM，实际 ${libraryReading.bpm}`);
  const fixed = correctBpmOctave(libraryReading.bpm, libraryReading.candidates, libraryReading.confidence);
  check(fixed.adoptedBpm === 120 && !fixed.lowConfidence, '默认范围下应保持 120 BPM 且置信度充足');
  console.log(`库默认检测：${libraryReading.bpm} BPM · 置信度 ${libraryReading.confidence?.toFixed(3)} → 采用 ${fixed.adoptedBpm}`);

  // 宽范围会让引擎把 120 误报成 60，但 candidates 会给出 double=120；纠错应把它拉回来
  const wideReading = await analyzeChannelData(pcm, sampleRate, { tempoRange: { min: 60, max: 200 } });
  if (wideReading && wideReading.bpm !== 120) {
    const fixedWide = correctBpmOctave(wideReading.bpm, wideReading.candidates, wideReading.confidence);
    check(fixedWide.adoptedBpm === 120, `宽范围半拍误判应被纠正，原始 ${wideReading.bpm} → ${fixedWide.adoptedBpm}`);
    console.log(`库宽范围（60–200）检测：原始 ${wideReading.bpm} BPM → 八度纠错后 ${fixedWide.adoptedBpm} BPM`);
  }
}
const high = correctBpmOctave(192, [], null);
check(high.adoptedBpm === 96 && high.corrected, '192 BPM 应折叠为 96 BPM');
check(high.note === '检测值 192 → 采用 96', `纠错说明文案不符：${high.note}`);
const low = correctBpmOctave(55, [], null);
check(low.adoptedBpm === 110 && low.corrected, '55 BPM 应翻倍为 110 BPM');
const doubleCandidate = correctBpmOctave(90, [{ bpm: 180, relation: 'double' }], 0.3);
check(doubleCandidate.adoptedBpm === 180, '低置信度 + double 候选应纠正为 180 BPM');
const stable = correctBpmOctave(120, [{ bpm: 60, relation: 'half' }], 0.95);
check(stable.adoptedBpm === 120 && !stable.corrected, '高置信度时不应被 half 候选带偏');

// ---------- 1. 分析 ----------
const analysis = await analyzeBuffer(audio, () => {});
check(Math.abs(analysis.duration - 16) < 0.1, `音频时长应约 16 秒，实际 ${analysis.duration}`);
check(Math.abs(analysis.bpm - 120) < 6, `BPM 应接近 120，实际 ${analysis.bpm}`);
check(analysis.confidence > 0.06, `置信度过低：${analysis.confidence.toFixed(3)}`);
check(analysis.onsets.length >= 8, `onset 数量过少：${analysis.onsets.length}`);

// 融合分析：结构化候选、频段代理标签、网格量化、置信度与统计
const candidates = analysis.candidates ?? [];
check(candidates.length >= 8, `候选事件过少：${candidates.length}`);
check(
  candidates.every((c) =>
    Number.isFinite(c.time) && Number.isFinite(c.score) && c.score >= 0 && c.score <= 1 &&
    Number.isFinite(c.band.low) && Number.isFinite(c.band.mid) && Number.isFinite(c.band.high) &&
    Number.isFinite(c.flux) && c.flatness >= 0 && c.flatness <= 1 &&
    Number.isFinite(c.zcr) && c.gridErrorMs <= ANALYSIS_CONFIG.maxGridErrorMs &&
    typeof c.isStrongBeat === 'boolean' &&
    ['kick/bass', 'hat/cymbal', 'vocal/melody', 'snare/percussion'].includes(c.label),
  ),
  '候选事件字段不完整或超出范围',
);
// onsets 与候选同源同序：strength 是 score 的单调变换，排序不被打乱
check(analysis.onsets.length === candidates.length, 'onsets 与候选数量不一致');
check(
  analysis.onsets.every((o, i) => o.time === candidates[i].time),
  'onsets 应与候选按时间同源同序',
);
check(
  analysis.onsets.every((o, i) => o.strength >= Math.pow(candidates[i].score, 2) - 1e-6),
  'onset strength 应为 score 的单调校准值',
);
const scoreSorted = [...candidates].sort((a, b) => b.score - a.score);
check(scoreSorted[0].score >= scoreSorted[scoreSorted.length - 1].score, '候选应按 score 排序可比较');
const stats = analysis.analysisStats;
check(!!stats && stats.accepted === candidates.length, '分析统计 accepted 应等于候选数');
if (stats) {
  const labelSum = Object.values(stats.labelCounts).reduce((a, b) => a + b, 0);
  check(labelSum === stats.accepted, '各标签计数之和应等于候选数');
  check(stats.avgScore > 0 && stats.avgScore <= 1, '平均置信度应在 0~1');
  check(
    stats.difficultyPicks.easy <= stats.difficultyPicks.normal &&
    stats.difficultyPicks.normal <= stats.difficultyPicks.hard &&
    stats.difficultyPicks.hard <= stats.difficultyPicks.expert,
    '高难度可采候选数应不少于低难度',
  );
  check(stats.analysisMs >= 0 && stats.chunkCount >= 1, '分析耗时与分块数应记录');
}
// 权重和阈值集中配置且符合规格
const w = ANALYSIS_CONFIG.weights;
check(
  Math.abs(w.flux + w.energyPercentile + w.lowImpact + w.grid + w.strong - 1) < 1e-9 &&
  w.flux === 0.30 && w.energyPercentile === 0.25 && w.lowImpact === 0.20 &&
  w.grid === 0.15 && w.strong === 0.10,
  '置信度权重配置与规格不符',
);
check(
  ANALYSIS_CONFIG.minConfidence === 0.24 && ANALYSIS_CONFIG.maxGridErrorMs === 40 &&
  ANALYSIS_CONFIG.peakPickDelta >= 1 && ANALYSIS_CONFIG.peakPickDelta <= 1.1 &&
  ANALYSIS_CONFIG.bands.low[0] === 20 && ANALYSIS_CONFIG.bands.high[1] === 8000,
  '置信度阈值 / 频段范围与规格不符',
);
// 高频特征数组存在且与帧时间对齐
for (const key of ['rms', 'flux', 'zcr', 'bandLow', 'bandMid', 'bandHigh', 'flatness'] as const) {
  check(!!analysis[key] && analysis[key]!.length === analysis.frameTimes.length, `${key} 特征帧数应与 frameTimes 对齐`);
}

// ---------- 2. 谱面规则（Tap + Hold + Chord） ----------
const chart = generateChart(analysis);
const notes = chart.notes;
check(notes.length >= 20, `note 数量过少：${notes.length}`);

// 判定档位只透传到 meta，不参与谱面生成；非法值必须显式抛错。
const judgeMetaChart = generateChart(analysis, {
  difficulty: 'master',
  judgePreset: 'custom',
  judgeWindows: { perfect: 50, great: 90, good: 130 },
});
let judgeMetaError = '';
try {
  generateChart(analysis, { judgePreset: 'custom', judgeWindows: { perfect: 80, great: 90, good: 130 } });
} catch (error) {
  judgeMetaError = error instanceof Error ? error.message : String(error);
}
check(
  judgeMetaChart.judgePreset === 'custom' && judgeMetaChart.judgeWindows?.good === 130 &&
  judgeMetaChart.notes.length > 0 && judgeMetaError.includes('自定义判定窗口不合法'),
  '生成器只透传最终判定到 meta，非法自定义窗口应明确报错且不静默回退',
);

let minGap = Infinity;
const laneCounts = new Array(chart.config.laneCount).fill(0) as number[];
const barCounts = new Map<number, number>();
const barLength = (60 / chart.bpm) * 4;
let lastDistinctTime = -Infinity;
for (const note of notes) {
  laneCounts[note.lane]++;
  const bar = Math.floor(note.time / barLength);
  barCounts.set(bar, (barCounts.get(bar) ?? 0) + 1);
  // Chord 成员共享同一 time，间隔只在“不同时间点”之间统计
  if (note.time - lastDistinctTime > 1e-6) {
    if (lastDistinctTime > -Infinity) minGap = Math.min(minGap, note.time - lastDistinctTime);
    lastDistinctTime = note.time;
  }
}
const maxPerBar = Math.max(...barCounts.values());
check(minGap >= chart.config.minGapMs / 1000 - 1e-6, `note 间隔过小：${minGap}`);
check(maxPerBar <= chart.config.maxPerBar, `单小节 note 过多：${maxPerBar}`);
check(
  laneCounts.filter((count) => count > 0).length >= 4 &&
    notes.every((note) => note.lane >= 0 && note.lane < chart.config.laneCount),
  `至少 4 条轨道应被使用且 lane 不越界（${chart.config.laneCount} 轨）`,
);
for (let i = 1; i < notes.length; i++) {
  const dt = notes[i].time - notes[i - 1].time;
  // Chord 缓冲窗口内不允许同轨；超过缓冲的同轨是允许的
  if (dt > 1e-6 && dt < chart.config.chordCooldownMs / 1000) {
    check(notes[i].lane !== notes[i - 1].lane, 'Chord 缓冲窗口内出现连续同轨');
  }
}

const repeated = JSON.stringify(generateChart(analysis).notes);
check(repeated === JSON.stringify(notes), '固定 seed 下谱面应可复现');

// 自检与比例上限
const validation = validateChart(notes, chart.config);
check(validation.holdOverlapConflicts === 0, '生成谱面不应有同轨 Hold 重叠');
check(validation.sameLaneChordConflicts === 0, '生成谱面不应有同轨 Chord');
check(validation.minGapViolations === 0, '生成谱面不应有最小间隔违例');
check(chart.stats.holdOverlapConflicts === 0 && chart.stats.sameLaneChordConflicts === 0 &&
  chart.stats.minGapViolations === 0, '统计中的违例数应全部归零');
check(chart.stats.holdRatio <= chart.config.holdRatioMax + 1e-9, 'Hold 比例超出上限');
check(chart.stats.chordRatio <= chart.config.chordRatioMax + 1e-9, 'Chord 比例超出上限');
check(chart.stats.chordPerBarMax <= chart.config.chordPerBarMax, '单小节 Chord 组数超出上限');
for (const note of notes) {
  if (note.type !== 'tap') check(!!note.reason, `${note.type} 必须带可解释的 reason`);
  if (note.type === 'hold') {
    check(note.duration >= chart.config.holdMinDuration - 1e-6, 'Hold 时长低于下限');
    check(note.duration <= chart.config.holdMaxDuration + 1e-6, 'Hold 时长高于上限');
  }
}
const chordLanes = new Map<string, Set<number>>();
for (const note of notes) {
  if (note.type !== 'chord') continue;
  const set = chordLanes.get(note.chordId) ?? new Set<number>();
  set.add(note.lane);
  chordLanes.set(note.chordId, set);
}
for (const [id, lanes] of chordLanes) {
  check(lanes.size >= 2, `Chord ${id} 成员不足 2 个`);
  check(
    isAllowedShape(
      [...lanes],
      getFingerPreset(chart.config.fingerDifficulty, chart.config.laneCount),
      chart.config.handShapeConstraint,
      whitelistForLaneCount(chart.config.laneCount, chart.config.difficulty === 'expert'),
    ),
    `Chord ${id} 使用了跨手型组合`,
  );
}

// 难度预设与逐项调参
const easyChart = generateChart(analysis, { difficulty: 'easy' });
const hard = generateChart(analysis, { difficulty: 'hard' });
check(DIFFICULTY_PRESETS.easy.minGapMs === 200 && DIFFICULTY_PRESETS.hard.minGapMs === 110,
  'Easy/Hard 的最小间隔预设不符');
check(easyChart.config.minGapMs === 200 && hard.config.minGapMs === 110, '难度参数未生效');
check(easyChart.stats.chordGroups <= hard.stats.chordGroups, 'Easy 的双押不应多于 Hard');
const custom = generateChart(analysis, {
  difficulty: 'expert',
  config: { minGapMs: 200, holdRatioMax: 0, chordRatioMax: 0 },
});
check(custom.config.minGapMs === 200 && custom.config.holdRatioMax === 0, 'config 覆盖未生效');
check(custom.stats.hold === 0 && custom.stats.chordGroups === 0, '比例上限设为 0 时不应生成 Hold/Chord');
check(Object.values(validateChart(custom.notes, custom.config)).every((v) => v === 0),
  '自定义参数谱面应通过自检');

// ---------- 2.1 难度配置层：同一份 onset / 同一套段落包络的四档对照 ----------
check(
  DIFFICULTY_CONFIG.easy.chart.minGapMs === 200 &&
  DIFFICULTY_CONFIG.normal.chart.minGapMs === 150 &&
  DIFFICULTY_CONFIG.hard.chart.minGapMs === 110 &&
  DIFFICULTY_CONFIG.expert.chart.minGapMs === 90 &&
  DIFFICULTY_CONFIG.master.chart.minGapMs === 80 &&
  DIFFICULTY_CONFIG.easy.chart.maxPerBar === 6 &&
  DIFFICULTY_CONFIG.normal.chart.maxPerBar === 10 &&
  DIFFICULTY_CONFIG.hard.chart.maxPerBar === 14 &&
  DIFFICULTY_CONFIG.expert.chart.maxPerBar === 18 &&
  DIFFICULTY_CONFIG.master.chart.maxPerBar === 24,
  '五档间隔 / 小节上限参数表不符',
);
check(
  DIFFICULTY_CONFIG.easy.chart.chordWindowBars === 8 &&
  DIFFICULTY_CONFIG.normal.chart.chordWindowBars === 2 &&
  DIFFICULTY_CONFIG.hard.chart.chordWindowBars === 2 &&
  DIFFICULTY_CONFIG.expert.chart.chordWindowBars === 1 &&
  DIFFICULTY_CONFIG.easy.chart.fingerDifficulty === 'two' &&
  DIFFICULTY_CONFIG.normal.chart.fingerDifficulty === 'standard' &&
  DIFFICULTY_CONFIG.hard.chart.fingerDifficulty === 'multi' &&
  DIFFICULTY_CONFIG.expert.chart.fingerDifficulty === 'multi' &&
  DIFFICULTY_CONFIG.master.chart.fingerDifficulty === 'multi',
  '五档 Chord 窗口 / 默认推荐指法参数表不符',
);
check(
  DIFFICULTY_CONFIG.easy.judgeMode === 'lenient' &&
  DIFFICULTY_CONFIG.normal.judgeMode === 'standard' &&
  DIFFICULTY_CONFIG.hard.judgeMode === 'standard' &&
  DIFFICULTY_CONFIG.expert.judgeMode === 'strict' &&
  DIFFICULTY_CONFIG.master.judgeMode === 'strict' &&
  JUDGE_WINDOW_PRESETS.lenient.perfect === 0.055 &&
  JUDGE_WINDOW_PRESETS.strict.good === 0.095 &&
  JUDGE_WINDOW_PRESETS.expert.perfect === 0.03 &&
  JUDGE_WINDOW_PRESETS.expert.great === 0.055 &&
  JUDGE_WINDOW_PRESETS.expert.good === 0.085,
  '难度只提供推荐判定（Easy 宽松 / Normal+Hard 标准 / Expert+Master 严格），预设窗口不变',
);
check(
  presetWindowsMs('strict').perfect === 35 && presetWindowsMs('strict').good === 95 &&
  validateJudgeWindows({ perfect: 50, great: 90, good: 130 }) === null &&
  validateJudgeWindows({ perfect: 70, great: 90, good: 130 }) !== null &&
  validateJudgeWindows({ perfect: 50, great: 50, good: 130 }) !== null &&
  normalizeJudgeWindows({ perfect: 5, great: 30, good: 200 }).perfect === 20 &&
  resolveJudgeWindows('custom', { perfect: 50, great: 90, good: 130 }).good === 130,
  '自定义判定窗口范围 / 递增关系校验与解析不符',
);
check(
  DIFFICULTY_CONFIG.master.chart.holdRatioMin === 0.25 &&
  DIFFICULTY_CONFIG.master.chart.holdRatioMax === 0.3 &&
  DIFFICULTY_CONFIG.master.chart.holdMinDuration === 0.3 &&
  DIFFICULTY_CONFIG.master.chart.chordRatioMin === 0.25 &&
  DIFFICULTY_CONFIG.master.chart.chordRatioMax === 0.3 &&
  DIFFICULTY_CONFIG.master.chart.chordPerBarMax === 2 &&
  MASTER_RULES.maxChordsBySize[4] === 8 &&
  MASTER_RULES.maxChordsBySize[5] === 4 &&
  MASTER_RULES.maxChordsBySize[6] === 1 &&
  MASTER_RULES.quadPlusMin === 5 &&
  MASTER_RULES.triplePlusRatio[0] === 0.4 &&
  MASTER_RULES.triplePlusRatio[1] === 0.6,
  'Master 参数集中配置表不符',
);

const tiers: Record<'easy' | 'normal' | 'hard' | 'expert', ReturnType<typeof generateChart>> = {
  easy: easyChart,
  normal: chart,
  hard,
  expert: generateChart(analysis, { difficulty: 'expert' }),
};
check(
  tiers.easy.notes.length < tiers.normal.notes.length &&
  tiers.normal.notes.length < tiers.hard.notes.length &&
  tiers.hard.notes.length < tiers.expert.notes.length &&
  Object.values(tiers).every((result) => result.stats.npm?.inRange),
  `五档 note 数应递增且实际 NPM 落在目标区间：${Object.entries(tiers).map(([k, v]) =>
    `${k}=${v.notes.length}@${v.stats.npm?.actualNpm.toFixed(0)}NPM`).join(' ')}`,
);
for (const key of ['easy', 'normal', 'hard', 'expert'] as const) {
  const result = tiers[key];
  const params = DIFFICULTY_CONFIG[key].chart;
  const fingerLimit = result.stats.finger.limit;
  check(result.config.difficulty === key, `${key} meta.difficulty 未按难度写入 config`);
  check(result.config.minGapMs === params.minGapMs && result.config.maxPerBar === params.maxPerBar,
    `${key} 生成参数未从配置表读取`);
  check(
    result.stats.holdRatio >= params.holdRatioMin - 1e-9 &&
    result.stats.holdRatio <= params.holdRatioMax + 1e-9,
    `${key} Hold 比例 ${(result.stats.holdRatio * 100).toFixed(1)}% 超出目标区间`,
  );
  check(result.stats.chordRatio <= params.chordRatioMax + 1e-9,
    `${key} Chord 比例 ${(result.stats.chordRatio * 100).toFixed(1)}% 超出上限`);
  if (key !== 'easy') {
    check(result.stats.chordRatio >= params.chordRatioMin - 0.02,
      `${key} Chord 比例 ${(result.stats.chordRatio * 100).toFixed(1)}% 低于目标下限`);
  }
  check(result.stats.barDensityMax <= params.maxPerBar, `${key} 每小节密度超出上限`);
  check(result.stats.finger.maxConcurrent <= fingerLimit,
    `${key} 最大手数 ${result.stats.finger.maxConcurrent} 超过上限 ${fingerLimit}`);
  check(
    result.stats.chordWindowViolations === 0 && result.stats.sameLaneChordConflicts === 0 &&
    result.stats.minGapViolations === 0 && result.stats.holdOverlapConflicts === 0 &&
    result.stats.finger.violations === 0 && result.stats.finger.forbiddenShapes === 0 &&
    result.stats.finger.incompleteChords === 0 && result.stats.finger.holdLaneConflicts === 0,
    `${key} 存在硬性违规：${JSON.stringify(result.stats)}`,
  );
  for (const note of result.notes) {
    if (note.type !== 'hold') continue;
    check(note.duration >= params.holdMinDuration - 1e-6, `${key} Hold 短于 ${params.holdMinDuration}s`);
  }
  const windowGroups = new Map<number, Set<string>>();
  const windowLength = (60 / result.bpm) * 4 * params.chordWindowBars;
  for (const note of result.notes) {
    if (note.type !== 'chord') continue;
    const window = Math.floor(note.time / windowLength);
    const set = windowGroups.get(window) ?? new Set<string>();
    set.add(note.chordId);
    windowGroups.set(window, set);
  }
  check([...windowGroups.values()].every((set) => set.size <= params.chordPerWindowMax),
    `${key} Chord 窗口配额超限`);
  if (key === 'expert') {
    const ex = result.stats.expert;
    check(ex != null, 'Expert 应输出专项统计');
    if (ex) {
      if (result.config.laneCount === 6) {
        check(result.stats.finger.maxConcurrent <= 5,
          `6 轨 Expert 默认多指上限为 5，实际 ${result.stats.finger.maxConcurrent}`);
        check((result.stats.finger.quintCount ?? 0) <= 3,
          `6 轨 Expert 五键 Chord 全曲应不超过 3 次，实际 ${result.stats.finger.quintCount ?? 0}`);
        check(result.notes.every((note) => note.type !== 'chord' || (note.chordSize ?? 0) <= 5),
          '6 轨 Expert 默认禁止六键 Chord');
      } else {
        check(result.stats.finger.maxConcurrent === 4, '4 轨 Expert 最大手数应为 4');
      }
      check(ex.quadChordRatio <= 0.2 + 1e-9, `Expert 四键 Chord 比例 ${ex.quadChordRatio} 超过 20%`);
      check(ex.fullBarPairs === 0, 'Expert 不允许连续两个小节都满密度');
      check(ex.gapSlots > 0, 'Expert 应预留半拍空隙');
      check(ex.crossShapeBySection.verse === 0 && ex.crossShapeBySection.outro === 0,
        `Expert 跨手型只能出现在 build/drop：${JSON.stringify(ex.crossShapeBySection)}`);
      check(ex.sectionDensity.drop >= ex.sectionDensity.verse,
        `Expert 高潮密度不应低于 verse：${JSON.stringify(ex.sectionDensity)}`);
    }
  }
  const file = toChartFile({ title: `tier-${key}`, result });
  check(file.meta.difficulty === key, `${key} 导出谱面 meta.difficulty 应为 ${key}`);
  console.log(formatDifficultyStats({
    difficulty: key,
    total: result.stats.total,
    tap: result.stats.tap,
    hold: result.stats.hold,
    chord: result.stats.chordNotes,
    holdRatio: result.stats.holdRatio,
    chordRatio: result.stats.chordRatio,
    barMax: result.stats.barDensityMax,
    maxFingers: result.stats.finger.maxConcurrent,
    violations: result.stats.chordWindowViolations + result.stats.minGapViolations +
      result.stats.sameLaneChordConflicts + result.stats.holdOverlapConflicts +
      result.stats.finger.violations + result.stats.finger.forbiddenShapes +
      result.stats.finger.incompleteChords + result.stats.finger.holdLaneConflicts,
    quadChords: result.stats.finger.quadCount,
    quadRatio: result.stats.expert?.quadChordRatio,
    crossShapes: result.stats.expert?.crossShapeCount,
    fullBarPairs: result.stats.expert?.fullBarPairs,
  }));
}

// 强拍时间点大量重合：Easy 的时间点应在 Hard 谱面中复现
const slotsOf = (result: ChartResult): Set<number> =>
  new Set(result.notes.map((note) => Math.round(note.time * 10)));
const easySlots = slotsOf(tiers.easy);
const hardSlots = slotsOf(tiers.hard);
const sharedSlots = [...easySlots].filter((stamp) => hardSlots.has(stamp)).length;
// 段落差异化后各档密度区间不同，Easy 的强拍骨架仍应在 Hard 中保留过半
check(sharedSlots / easySlots.size >= 0.5,
  `四档强拍时间点重合度过低：${sharedSlots}/${easySlots.size}`);
check(capFingerDifficulty('multi', 'easy') === 'multi' &&
  capFingerDifficulty('two', 'hard') === 'two' &&
  capFingerDifficulty('standard', 'master') === 'standard' &&
  normalizeDifficulty('hard') === 'hard' &&
  normalizeDifficulty('expert') === 'expert', '难度不应再静默收紧玩家指法选项');
const cappedConfig = resolveChartConfig({
  difficulty: 'easy',
  config: { fingerDifficulty: 'multi' },
}, 0.5);
check(cappedConfig.fingerDifficulty === 'multi', 'Easy + 多指应保留玩家选择并通过提示说明意义有限');

// 持续音段合成数据：验证 Hold / Chord 确实由特征规则触发，而非随机添加
function makeSteadyAnalysis(): AnalysisData {
  const duration = 20;
  const period = 0.5;
  const count = Math.floor(duration / 0.02);
  const frameTimes = new Float32Array(count);
  const rms = new Float32Array(count);
  const flatness = new Float32Array(count);
  const lowHighRatio = new Float32Array(count);
  const envelope = new Float32Array(count);
  const onsets: AnalysisData['onsets'] = [];
  for (let i = 0; i < count; i++) {
    frameTimes[i] = i * 0.02;
    rms[i] = 0.78 + 0.02 * Math.sin(i * 0.07);
    flatness[i] = 0.08;
    lowHighRatio[i] = 0.88;
    envelope[i] = 0.2;
  }
  for (let t = 0; t < duration - 0.2; t += period) {
    envelope[Math.round(t / 0.02)] = 1;
    onsets.push({ time: t, strength: 1 });
  }
  return {
    duration,
    bpm: 120,
    confidence: 0.9,
    phase: 0,
    onsets,
    envelope,
    frameTimes,
    rms,
    lowHighRatio,
    flatness,
    analysisMs: 0,
    detection: {
      rawBpm: 120,
      adoptedBpm: 120,
      confidence: 0.9,
      corrected: false,
      source: 'library',
      lowConfidence: false,
      note: '检测值 120',
    },
  };
}
const steadyChart = generateChart(makeSteadyAnalysis(), { difficulty: 'hard' });
check(steadyChart.stats.hold > 0, `持续音段应生成 Hold，实际 ${steadyChart.stats.hold}`);
check(
  steadyChart.notes.some((note) => note.type === 'hold' && note.reason?.includes('long_note')),
  '持续音段 Hold 应带 long_note 理由',
);
check(steadyChart.stats.chordGroups > 0, '强拍高能量应生成 Chord');
check(
  steadyChart.notes.some((note) => note.type === 'chord' && note.reason?.startsWith('strong_beat')),
  'Chord 应带强拍相关理由',
);
const steadyValidation = validateChart(steadyChart.notes, steadyChart.config);
check(
  Object.values(steadyValidation).every((v) => v === 0),
  `合成数据谱面应通过自检：${JSON.stringify(steadyValidation)}`,
);

// 长曲分段分布：持续音贯穿全曲时，前 / 中 / 后三段都必须有 Hold
function makeLongSteadyAnalysis(): AnalysisData {
  const base = makeSteadyAnalysis();
  const duration = 64;
  const count = Math.floor(duration / 0.02);
  const frameTimes = new Float32Array(count);
  const rms = new Float32Array(count);
  const flatness = new Float32Array(count);
  const lowHighRatio = new Float32Array(count);
  const envelope = new Float32Array(count);
  const onsets: AnalysisData['onsets'] = [];
  for (let i = 0; i < count; i++) {
    frameTimes[i] = i * 0.02;
    rms[i] = 0.72 + 0.03 * Math.sin(i * 0.004);
    flatness[i] = 0.09;
    lowHighRatio[i] = 0.86;
    envelope[i] = 0.2;
  }
  for (let t = 0; t < duration - 0.2; t += 0.5) {
    envelope[Math.round(t / 0.02)] = 1;
    onsets.push({ time: t, strength: 1 });
  }
  return { ...base, duration, frameTimes, rms, flatness, lowHighRatio, envelope, onsets };
}
const longChart = generateChart(makeLongSteadyAnalysis(), {
  difficulty: 'hard',
  config: { holdRatioMax: 0.25, chordRatioMax: 0.2 },
});
const dist = longChart.stats.holdDistribution;
check(dist.early > 0 && dist.middle > 0 && dist.late > 0,
  `Hold 不应集中在前段：${JSON.stringify(dist)}（共 ${longChart.stats.hold} 条）`);
check(longChart.stats.holdDetails.length === longChart.stats.hold, '每条 Hold 都应输出明细');
for (const detail of longChart.stats.holdDetails) {
  check(detail.tailTime > detail.headTime && detail.duration > 0 &&
    Math.abs(detail.tailTime - detail.headTime - detail.duration) < 1e-6,
    `Hold 明细头尾不一致：${JSON.stringify(detail)}`);
  check(!!detail.reason, '每条 Hold 都应带生成原因');
}
const holdHeads = longChart.stats.holdDetails.map((detail) => detail.headTime);
const barLengthLong = (60 / longChart.bpm) * 4;
for (let i = 1; i < holdHeads.length; i++) {
  check(holdHeads[i] - holdHeads[i - 1] >= longChart.config.holdCooldownBars * barLengthLong - 1e-6,
    `相邻 Hold 起点应至少间隔 ${longChart.config.holdCooldownBars} 小节`);
}
check(Object.values(validateChart(longChart.notes, longChart.config)).every((v) => v === 0),
  '长曲分段谱面应通过全部自检');

// ---------- 2.4b 静音 / 段落 / 密度包络 ----------
function makeSilentIntroAnalysis(): AnalysisData {
  const base = makeSteadyAnalysis();
  const duration = 20;
  const count = Math.floor(duration / 0.02);
  const frameTimes = new Float32Array(count);
  const rms = new Float32Array(count);
  const flatness = new Float32Array(count);
  const lowHighRatio = new Float32Array(count);
  const envelope = new Float32Array(count);
  const onsets: AnalysisData['onsets'] = [];
  for (let i = 0; i < count; i++) {
    const t = i * 0.02;
    frameTimes[i] = t;
    const active = t >= 2;
    rms[i] = active ? 0.78 + 0.02 * Math.sin(i * 0.07) : 0;
    flatness[i] = 0.08;
    lowHighRatio[i] = 0.88;
    envelope[i] = active ? 0.2 : 0;
  }
  for (let t = 2.5; t < duration - 0.2; t += 0.5) onsets.push({ time: t, strength: 1 });
  return { ...base, duration, frameTimes, rms, flatness, lowHighRatio, envelope, onsets };
}
const silentIntro = generateChart(makeSilentIntroAnalysis(), { difficulty: 'normal' });
const silentStats = silentIntro.stats.sections!;
check(silentIntro.notes.length > 0, '静音开头的歌曲仍应生成谱面');
check(silentIntro.notes.every((note) => note.time >= 2.7 - 1e-6),
  `开头 2s 静音后第一个 note 至少延后 200ms，实际 ${silentIntro.notes[0]?.time}`);
check(silentStats.silence.regions.some((region) => region.start <= 0.01 && region.end >= 2.4),
  '应把首个有效 onset 之前标记为静音区');
check(silentStats.notesInSilence === 0 && silentStats.silenceTimes.length === 0,
  '生成后静音区内不应有任何 note');

function makeSectionedAnalysis(): AnalysisData {
  const base = makeSteadyAnalysis();
  const duration = 40;
  const count = Math.floor(duration / 0.02);
  const frameTimes = new Float32Array(count);
  const rms = new Float32Array(count);
  const flux = new Float32Array(count);
  const flatness = new Float32Array(count);
  const lowHighRatio = new Float32Array(count);
  const envelope = new Float32Array(count);
  const layout = [
    { energy: 0.64, flux: 0.16, lowHigh: 0.5, onsets: 4 },
    { energy: 0.72, flux: 0.26, lowHigh: 0.56, onsets: 5, rising: true },
    { energy: 0.95, flux: 0.45, lowHigh: 0.75, onsets: 8 },
    { energy: 0.48, flux: 0.18, lowHigh: 0.3, onsets: 3 },
    { energy: 0.35, flux: 0.12, lowHigh: 0.28, onsets: 2 },
  ];
  for (let i = 0; i < count; i++) {
    const t = i * 0.02;
    const group = Math.min(layout.length - 1, Math.floor(t / 8));
    const spec = layout[group];
    const localBar = Math.floor((t % 8) / 2);
    const energy = spec.rising ? spec.energy + 0.04 * localBar : spec.energy;
    frameTimes[i] = t;
    rms[i] = energy + 0.004 * Math.sin(i * 0.05);
    flux[i] = spec.flux;
    flatness[i] = 0.12;
    lowHighRatio[i] = spec.lowHigh;
    envelope[i] = spec.flux;
  }
  const onsets: AnalysisData['onsets'] = [];
  for (let bar = 0; bar < 20; bar++) {
    const spec = layout[Math.min(layout.length - 1, Math.floor(bar / 4))];
    for (let k = 0; k < spec.onsets; k++) {
      onsets.push({ time: bar * 2 + (k * 2) / spec.onsets, strength: 0.72 + k * 0.02 });
    }
  }
  return { ...base, duration, frameTimes, rms, flux, flatness, lowHighRatio, envelope, onsets };
}
const sectionChart = generateChart(makeSectionedAnalysis(), { difficulty: 'hard' });
const sectionStats = sectionChart.stats.sections!;
const labels = sectionStats.sections.map((section) => section.label);
check(labels.includes('verse') && labels.includes('build') &&
  labels.includes('chorus') && labels.includes('bridge'),
  `规则段落识别应覆盖主歌 / 构建 / 副歌 / 桥段，实际 ${labels.join(',')}`);
const verseSection = sectionStats.sections.find((section) => section.label === 'verse')!;
const chorusSection = sectionStats.sections.find((section) => section.label === 'chorus')!;
const bridgeSection = sectionStats.sections.find((section) => section.label === 'bridge')!;
const verseTarget = sectionStats.breakdown.find((item) => item.label === 'verse')!.targetDensity;
const chorusTarget = sectionStats.breakdown.find((item) => item.label === 'chorus')!.targetDensity;
const bridgeTarget = sectionStats.breakdown.find((item) => item.label === 'bridge')!.targetDensity;
check(chorusTarget > verseTarget, `副歌目标密度应高于主歌：${chorusTarget} vs ${verseTarget}`);
check(bridgeTarget < chorusTarget, `桥段目标密度应低于副歌：${bridgeTarget} vs ${chorusTarget}`);
check(chorusSection.avgDensity > verseSection.avgDensity &&
  chorusSection.avgEnergy > verseSection.avgEnergy,
  '副歌的 onset 密度与能量都应高于主歌');
// 生成端对 chorus 窗口有 +1 组 Chord 配额，校验时须传同样的逐小节标签
const sectionBarLabels: DetailedSectionLabel[] = [];
for (const section of sectionChart.stats.sections!.sections) {
  for (let bar = section.startBar; bar < section.endBar; bar++) sectionBarLabels[bar] = section.label;
}
check(Object.values(validateChart(sectionChart.notes, sectionChart.config, 60 / sectionChart.bpm, sectionBarLabels)).every((v) => v === 0),
  '分段谱面应通过全部自检');
// 段落标签 / 分层保留 / 差异化 / 边界校验
check(sectionStats.sections.every((section) =>
  section.startTime < section.endTime && Boolean(section.label) && section.bars > 0),
  '每段都应输出 startTime / endTime / label');
const chorusBreak = sectionStats.breakdown.find((item) => item.label === 'chorus')!;
const verseBreak = sectionStats.breakdown.find((item) => item.label === 'verse')!;
const bridgeBreak = sectionStats.breakdown.find((item) => item.label === 'bridge')!;
const buildBreak = sectionStats.breakdown.find((item) => item.label === 'build')!;
check(sectionStats.breakdown.every((item) =>
  Number.isFinite(item.candidates) && Number.isFinite(item.kept) &&
  Number.isFinite(item.downgraded) && Number.isFinite(item.deleted) &&
  Number.isFinite(item.highScoreDropRate) && Number.isFinite(item.tapRatio) &&
  Number.isFinite(item.holdRatio) && Number.isFinite(item.chordRatio)),
  '每段都应输出候选 / 保留 / 降级 / 删除 / 高分丢弃率与类型比例');
check(chorusBreak.highScoreDropRate <= 0.15 + 1e-9 &&
  buildBreak.highScoreDropRate <= 0.15 + 1e-9,
  `chorus/build 高分候选丢弃率应 ≤15%：${chorusBreak.highScoreDropRate} / ${buildBreak.highScoreDropRate}`);
check(chorusBreak.downgraded > 0, 'chorus 应出现局部降级，证明降级策略生效');
check(chorusBreak.actualDensity > verseBreak.actualDensity &&
  verseBreak.actualDensity > bridgeBreak.actualDensity,
  `chorus > verse > bridge 的实际密度：${chorusBreak.actualDensity}/${verseBreak.actualDensity}/${bridgeBreak.actualDensity}`);
check(bridgeBreak.holdRatio > chorusBreak.holdRatio,
  `bridge 的 Hold 比例应高于 chorus：${bridgeBreak.holdRatio} vs ${chorusBreak.holdRatio}`);
check(sectionStats.silence.regions.length >= 0 && sectionStats.notesInSilence === 0,
  '静音区内 note 数必须为 0');
const sectionOfTime = (time: number): string | undefined =>
  sectionStats.sections.find((section) => time >= section.startTime && time < section.endTime)?.label;
check(sectionChart.notes.filter((note) => note.type === 'hold').every((note) => {
  const hold = note as HoldNote;
  const head = sectionOfTime(hold.headTime);
  const tail = sectionOfTime(hold.tailTime - 1e-6);
  return !head || !tail || head === tail || hold.duration <= (60 / sectionChart.bpm) * 4;
}), '段落边界不应出现跨段 Hold（时长 ≤1 小节例外）');
check(sectionChart.stats.finger.maxConcurrent <= sectionChart.stats.finger.limit,
  '最大同时按键数不得超过难度指法上限');

// 故意构造违例，确认 validateChart 能发现问题
const badConfig = resolveChartConfig({}, 0.5);
const badNotes: ChartNote[] = [
  mkNote({ time: 1, lane: 0, color: '#fff', accent: false, beat: 0, type: 'hold', duration: 1 }),
  mkNote({ time: 1.2, lane: 0, color: '#fff', accent: false, beat: 0, type: 'tap' }),
  mkNote({ time: 2, lane: 1, color: '#fff', accent: false, beat: 0, type: 'chord', chordId: 'bad', chordSize: 2 }),
  mkNote({ time: 2, lane: 1, color: '#fff', accent: false, beat: 0, type: 'chord', chordId: 'bad', chordSize: 2 }),
  mkNote({ time: 2.05, lane: 2, color: '#fff', accent: false, beat: 0, type: 'tap' }),
];
const badValidation = validateChart(badNotes, badConfig);
check(badValidation.holdOverlapConflicts > 0, '校验器应发现同轨 Hold 重叠');
check(badValidation.sameLaneChordConflicts > 0, '校验器应发现同轨 Chord');
check(badValidation.minGapViolations > 0, '校验器应发现最小间隔违例');

// 稀疏输入：没有 onset 时应在强拍补 note，依然满足间隔 / 小节上限 / 不连续同轨
const sparse = generateChart({ ...analysis, onsets: [] });
// 静音检测会按段落包络剔除首尾空拍；9 小节的强拍补拍基线为 18 个 note。
check(sparse.notes.length >= 18, `稀疏输入补拍后 note 过少：${sparse.notes.length}`);
const sparseBarCounts = new Map<number, number>();
const sparseBarLength = (60 / sparse.bpm) * 4;
let sparseLastTime = -Infinity;
for (const note of sparse.notes) {
  const bar = Math.floor(note.time / sparseBarLength);
  sparseBarCounts.set(bar, (sparseBarCounts.get(bar) ?? 0) + 1);
  if (note.time - sparseLastTime > 1e-6) {
    if (sparseLastTime > -Infinity) {
      check(note.time - sparseLastTime >= sparse.config.minGapMs / 1000 - 1e-6, '补拍后间隔过小');
    }
    sparseLastTime = note.time;
  }
}
check(Math.max(...sparseBarCounts.values()) <= sparse.config.maxPerBar, '补拍后单小节 note 超过上限');

// ---------- 2.5 判定窗口 / 输入缓冲 / 反馈分级 ----------
const judgeFixture: ChartNote[] = [1, 2, 3].map((time, lane) => mkNote({
  time,
  lane: lane as ChartNote['lane'],
  color: '#8ad8e8',
  accent: false,
  beat: 0,
  type: 'tap',
}));
const judgeStage = createStageStub();
const judgeRenderer = new RhythmRenderer(judgeStage.stage as unknown as HTMLElement);

// 同一帧两次按键都应被缓冲并结算（即使其中一次是空击）
judgeRenderer.loadChart(judgeFixture);
judgeRenderer.setJudgeMode('standard');
check(judgeRenderer.hit(0, 1.05)?.result === 'great', '标准档 +50ms 应为 GREAT');
check(judgeRenderer.hit(1, 2.2) === null, '标准档超出 ±110ms 不应命中');
check(judgeRenderer.stats.inputs === 2, '同一帧多次按键都应进入输入缓冲');

// 三档窗口：严格 20ms → PERFECT，50ms → GREAT；宽松 40ms → PERFECT / 70ms → GREAT
judgeRenderer.loadChart(judgeFixture);
judgeRenderer.setJudgeMode('strict');
const strictPerfect = judgeRenderer.hit(0, 1.02);
check(strictPerfect?.grade === 'PERFECT', '严格档 +20ms 应为 PERFECT');
const perfectShards = judgeStage.lanes[0].children.find((child) => child.className.includes('shatter-perfect'));
check(
  !!perfectShards && perfectShards.children.length >= 6 && perfectShards.children.length <= 10,
  `Perfect 应产生 6–10 片碎片，实际 ${perfectShards?.children.length}`,
);

judgeRenderer.loadChart(judgeFixture);
const strictGood = judgeRenderer.hit(0, 1.05);
check(strictGood?.grade === 'GREAT', '严格档 +50ms 应为 GREAT');
const greatShards = judgeStage.lanes[0].children.find((child) => child.className.includes('shatter-great'));
check(
  !!greatShards && greatShards.children.length >= 4 && greatShards.children.length <= 6,
  `Great 应产生 4–6 片碎片，实际 ${greatShards?.children.length}`,
);

judgeRenderer.loadChart(judgeFixture);
judgeRenderer.setJudgeMode('lenient');
check(judgeRenderer.hit(2, 3.04)?.grade === 'PERFECT', '宽松档 +40ms 应为 PERFECT');
judgeRenderer.loadChart(judgeFixture);
check(judgeRenderer.hit(2, 3.07)?.grade === 'GREAT', '宽松档 +70ms 应为 GREAT');

// 判定线附近高光（以判定线为中心、只提亮不放大）与 Miss 弱反馈
const nearStage = createStageStub();
const nearRenderer = new RhythmRenderer(nearStage.stage as unknown as HTMLElement);
nearRenderer.loadChart([mkNote({ time: 1, lane: 3, color: '#8ad8e8', accent: false, beat: 0, type: 'tap' })]);
nearRenderer.update(0.95);
const nearNote = nearStage.lanes[3].children.find((child) => child.className.includes('note') && child.className.includes('near'));
check(!!nearNote, '判定线 ±80ms 内应出现 near 高光');
check((nearNote?.style as Record<string, unknown> | undefined)?.scale === undefined, '临近判定线不应放大冰块');
nearRenderer.update(1);
const centeredNote = nearStage.lanes[3].children.find((child) => child.className.includes('note'))!;
const centeredY = Number(String(centeredNote.style.transform).match(/translate3d\(0, ([\d.-]+)px/)?.[1]);
check(Math.abs(centeredY - 303) < 1, `note.time 时冰块中心应落在判定线上，实际顶边 y=${centeredY}`);
nearRenderer.update(1.3);
check(
  nearStage.lanes[3].children.some((child) => child.className.includes('is-miss')),
  'Miss 应让冰块进入暗沉消散状态',
);
check(nearRenderer.stats.inputs === 0, 'Miss 不应产生按键输入计数');

// 按键/点击时并入冰块提亮（不放大）：窗口内但未命中也要触发 is-tapped
const tapStage = createStageStub();
const tapRenderer = new RhythmRenderer(tapStage.stage as unknown as HTMLElement);
tapRenderer.setJudgeMode('strict');
tapRenderer.loadChart([mkNote({ time: 1, lane: 1, color: '#8ad8e8', accent: false, beat: 0, type: 'tap' })]);
tapRenderer.update(0.9);
check(tapRenderer.hit(1, 0.9) === null, '反应窗口内但未到命中窗口的空击不应命中');
check(
  tapStage.lanes[1].children.some((child) => child.className.includes('note') && child.className.includes('is-tapped')),
  '判定线附近的按键应让冰块立即提亮（不放大）',
);
check(tapStage.lanes[1].className.includes('pressed'), '按键同时应触发轨道即时高光');

// 渲染层最小适配：Hold 有持续体，Chord 有独立标记
const typeStage = createStageStub();
const typeRenderer = new RhythmRenderer(typeStage.stage as unknown as HTMLElement);
typeRenderer.loadChart([
  mkNote({ time: 1, lane: 0, color: '#8ad8e8', accent: false, beat: 0, type: 'hold', duration: 0.75 }),
  mkNote({ time: 1.5, lane: 1, color: '#f0a9c8', accent: false, beat: 1, type: 'chord', chordId: 't1', chordSize: 2 }),
  mkNote({ time: 1.5, lane: 2, color: '#c2e6a2', accent: false, beat: 1, type: 'chord', chordId: 't1', chordSize: 2 }),
]);
typeRenderer.update(0.5);
const holdNode = typeStage.lanes[0].children.find((child) => child.className.includes('is-hold'));
check(!!holdNode, 'Hold note 应带 is-hold 类');
const holdBody = holdNode?.querySelector('.hold-body');
const holdTailNode = holdNode?.querySelector('.hold-tail');
const holdTop = Number.parseFloat(
  /translate3d\(0,\s*(-?[\d.]+)px,\s*0\)\s*scaleY\(/.exec(String(holdBody?.style.transform))?.[1] ?? 'NaN',
);
const holdHeight = Number.parseFloat(
  /scaleY\(([\d.]+)\)/.exec(String(holdBody?.style.transform))?.[1] ?? 'NaN'
) * HOLD_BODY_BASE_HEIGHT;
const holdTailTop = Number.parseFloat(
  /translate3d\([^,]+,\s*(-?[\d.]+)px/.exec(String(holdTailNode?.style.transform))?.[1] ?? 'NaN',
);
const headTransformY = Number.parseFloat(
  /translate3d\(0,\s*(-?[\d.]+)px/.exec(String(holdNode?.style.transform))?.[1] ?? 'NaN',
);
check(Number.isFinite(holdTop) && Number.isFinite(holdHeight) && Number.isFinite(holdTailTop),
  'Hold 应只通过持续体/尾巴 transform 写入 timeToY 计算出的矩形几何');
check(holdTop < 0 && holdHeight > 0, 'tail 在 head 上方：矩形 top 为负、height 为正');
check(headTransformY > holdTop, 'head 应比 tail 更靠近判定线（head 在下方）');
// 矩形底边 = headY，尾端标记中心 = tailY，二者之差即 holdHeight
const bodyBottomY = headTransformY + holdTop + holdHeight;
const tailCenterY = headTransformY + holdTailTop + 3.5;
check(Math.abs(bodyBottomY - tailCenterY - holdHeight) < 1,
  '矩形应完整覆盖 head 与 tail 之间，头尾不分离');
check(typeRenderer.getDebugState(0.5).directionReversals === 0, '正常下落式不应出现方向反转警告');
// Chord 在 now >= 1.5 - 0.8 = 0.7s 才进入可视窗口，验证创建时机后检查标记
typeRenderer.update(0.75);
const chordNodes = [1, 2].flatMap((lane) =>
  typeStage.lanes[lane].children.filter((child) => child.className.includes('is-chord')),
);
check(chordNodes.length === 2, 'Chord 成员都应带 is-chord 类');

// ---------- 2.6 流速设置：倍率映射 / clamp / 实时作用到 Tap 与 Hold ----------
check(
  DEFAULT_APPROACH_TIME === 0.8 && MIN_APPROACH_TIME === 0.35 && MAX_APPROACH_TIME === 1.6,
  'approachTime 默认 / 上下限应为 0.80 / 0.35 / 1.60s',
);
check(Math.abs(multiplierToApproachTime(1) - 0.8) < 1e-9, '1.0x 应映射为 0.80s');
check(Math.abs(multiplierToApproachTime(1.4) - 0.8 / 1.4) < 1e-9, '1.4x 应映射为 0.80/1.4s');
check(multiplierToApproachTime(0.5) === MAX_APPROACH_TIME, '0.5x 应 clamp 到 1.60s');
check(multiplierToApproachTime(3) === MIN_APPROACH_TIME, '3.0x 应 clamp 到 0.35s');
check(clampApproachTime(Number.NaN) === DEFAULT_APPROACH_TIME, '非法 approachTime 应回落默认值');
check(approachTimeToMultiplier(0.8) === 1 && approachTimeToMultiplier(0.5) === 1.6,
  '从 localStorage 恢复时应正确换算倍率');
check(Math.abs(mapTimeToY(2, 1.7, 327, 100) - 297) < 1e-9, '预览与轨道应共用同一坐标公式');

const speedStage = createStageStub();
const speedRenderer = new RhythmRenderer(speedStage.stage as unknown as HTMLElement);
speedRenderer.setJudgeMode('standard');
speedRenderer.loadChart([
  mkNote({ id: 'speed-tap', time: 2, lane: 0, color: '#8ad8e8', accent: false, beat: 0, type: 'tap' }),
  mkNote({
    id: 'speed-hold', time: 2, lane: 1, color: '#f0a9c8', accent: false, beat: 0,
    type: 'hold', headTime: 2, duration: 0.6, tailTime: 2.6,
  }),
]);
check(Math.abs(speedRenderer.getApproachTime() - 0.8) < 1e-9, '默认 approachTime 应为 0.80s');

/** 读取同一时刻下 Tap 顶边与 Hold 矩形几何（判定线 y=327，note 高 48，spawn=-56） */
function readSpeedGeometry(now: number): { tapTop: number; holdTop: number; holdHeight: number } {
  speedRenderer.update(now);
  const tap = speedStage.lanes[0].children.find((child) => child.className.includes('note'))!;
  const hold = speedStage.lanes[1].children.find((child) => child.className.includes('is-hold'))!;
  const parseY = (element: typeof tap): number =>
    Number.parseFloat(/translate3d\(0,\s*(-?[\d.]+)px/.exec(String(element.style.transform))?.[1] ?? 'NaN');
  const holdBodyTransform = String(hold.querySelector('.hold-body')?.style.transform ?? '');
  return {
    tapTop: parseY(tap),
    holdTop: parseY(hold),
    holdHeight: Number.parseFloat(/scaleY\(([\d.]+)\)/.exec(holdBodyTransform)?.[1] ?? 'NaN') *
      HOLD_BODY_BASE_HEIGHT,
  };
}

const JUDGE_Y = 327;
const HIT_Y = JUDGE_Y - 24;
const SPAN = HIT_Y - -56;
/** 与 renderer 的视口裁剪一致：只绘制 -80px ~ judgeY+56px 之间的长条片段。 */
const visibleHoldHeight = (approach: number): number => {
  const speed = SPAN / approach;
  const headY = JUDGE_Y - 0.3 * speed;
  const tailY = JUDGE_Y - 0.9 * speed;
  return Math.min(headY, JUDGE_Y + 56) - Math.max(tailY, -80);
};
const normalGeometry = readSpeedGeometry(1.7);
check(Math.abs(normalGeometry.tapTop - (HIT_Y - 0.3 * SPAN / 0.8)) < 1,
  `默认流速 Tap 坐标不符：${normalGeometry.tapTop}`);
check(Math.abs(normalGeometry.holdHeight - visibleHoldHeight(0.8)) < 1,
  `默认流速 Hold 矩形长度不符：${normalGeometry.holdHeight}`);

// 播放中切到 1.4x：同一音乐时刻下 Tap 与 Hold 必须同时按新速度重算
speedRenderer.setApproachTime(multiplierToApproachTime(1.4));
const fastApproach = 0.8 / 1.4;
const fastGeometry = readSpeedGeometry(1.7);
check(Math.abs(fastGeometry.tapTop - (HIT_Y - 0.3 * SPAN / fastApproach)) < 1,
  `流速变化后 Tap 未实时重算：${fastGeometry.tapTop}`);
check(fastGeometry.tapTop < normalGeometry.tapTop, '更快流速下同一音乐时刻的 note 应更靠上（像素/秒更大）');
check(Math.abs(fastGeometry.holdHeight - visibleHoldHeight(fastApproach)) < 1,
  `流速变化后 Hold 矩形未同步：${fastGeometry.holdHeight}`);
check(Math.abs(fastGeometry.holdHeight - normalGeometry.holdHeight) > 1,
  'Hold 头部与尾部应一起按新速度重算（长条按视口裁剪后长度可变短）');
check(speedRenderer.getDebugState(1.7).directionReversals === 0, '流速变化不应造成 Hold 方向反转');
check(speedRenderer.hit(0, 2)?.grade === 'PERFECT', '流速变化不应影响 Tap 判定窗口');
check(speedRenderer.hit(1, 2)?.decision === 'HIT', '流速变化不应影响 Hold 头判');
speedRenderer.setApproachTime(999);
check(speedRenderer.getApproachTime() === MAX_APPROACH_TIME, '超大 approachTime 应 clamp 到 1.60s');
speedRenderer.setApproachTime(-1);
check(speedRenderer.getApproachTime() === MIN_APPROACH_TIME, '非法 approachTime 应 clamp 到 0.35s');

const mainSource = readFileSync(join(here, '..', 'src', 'main.ts'), 'utf8');
const chartSource = readFileSync(join(here, '..', 'src', 'chart.ts'), 'utf8');
const htmlSource = readFileSync(join(here, '..', 'index.html'), 'utf8');
check(mainSource.includes("'rhythm.approachTime'"), 'localStorage key 应为 rhythm.approachTime');
check(/localStorage\.getItem\(APPROACH_TIME_KEY\)/.test(mainSource), '启动时应恢复持久化流速');
check(/localStorage\.setItem\(APPROACH_TIME_KEY/.test(mainSource), '调整时应写回持久化流速');
check(/id="speedRange"[^>]*min="0\.5"[^>]*max="3"[^>]*step="0\.1"/s.test(htmlSource),
  '滑块范围应为 0.5–3.0x、步进 0.1x');
check([0.8, 1, 1.6].every((value) => htmlSource.includes(`data-speed="${value}"`)),
  '应提供慢 / 标准 / 快三个快捷按钮');

// 2.6c 生成谱面设置弹窗：四项选择 + 确认后统一生效 + 4 轨旧版排版
check(
  htmlSource.includes('id="generateDialog"') &&
    htmlSource.includes('id="generateConfirmBtn"') &&
    ['data-gen-lane', 'data-gen-finger', 'data-gen-chart', 'data-gen-judge']
      .every((attr) => htmlSource.includes(attr)),
  '生成弹窗应包含轨道数 / 指法 / 谱面 / 判定四项选择',
);
check(
  mainSource.includes("generateBtn.addEventListener('click', openGenerateDialog)") &&
    mainSource.includes('applyLaneCount(pendingGenerate.laneCount, { regenerate: false })') &&
    mainSource.includes('applyJudgeMode(pendingGenerate.judgePreset, {') &&
    mainSource.includes("if (!judgeManuallySet && !judgeFromChart)"),
  '点击生成应先弹窗，确认后一次性应用四项设置，判定不再被难度强制覆盖',
);
check(
  ['genLog(1,', 'genLog(2,', 'genLog(3,', 'genLog(4,', 'genLog(9,'].every((m) => mainSource.includes(m)) &&
    ['[GEN#5]', '[GEN#6]', '[GEN#7]', '[GEN#8]'].every((m) => chartSource.includes(m)),
  '生成链路九节点均应输出 console.log 日志',
);
check(
  mainSource.includes('未生成有效 note') && mainSource.includes('生成失败：') &&
    mainSource.includes("generateBtn.disabled = !audioFile"),
  '空 notes 必须报错、异常需在 UI 显示，生成按钮结束后恢复可用',
);

// 2.6d 生成设置：localStorage key / 严格校验 / 联动提示 / 面板结构
check(GEN_SETTINGS_KEY === 'rhythm.genSettings', '生成设置 localStorage key 应为 rhythm.genSettings');
const baseSettings: GenSettings = { laneCount: 4, fingerMode: 'two', difficulty: 'easy', judgePreset: 'lenient' };
check(validateGenSettings(baseSettings) === null, '合法的 4 轨 + 双指 + Easy + 宽松配置应通过校验');
check(
  [
    { ...baseSettings, laneCount: 5 },
    { ...baseSettings, fingerMode: 'four' },
    { ...baseSettings, difficulty: 'nightmare' },
    { ...baseSettings, judgePreset: 'loose' },
    { ...baseSettings, judgePreset: 'custom' },
    { ...baseSettings, judgePreset: 'custom', judgeWindows: { perfect: 70, great: 90, good: 130 } },
    null,
  ].every((value) => validateGenSettings(value) !== null) &&
  validateGenSettings({
    ...baseSettings, judgePreset: 'custom', judgeWindows: { perfect: 50, great: 90, good: 130 },
  }) === null,
  '非法轨数 / 指法 / 难度 / 判定与自定义窗口必须明确报错，不静默回退',
);
const genStore = memoryStorage();
check(readGenSettings(baseSettings, genStore) === baseSettings, '无存储记录时使用默认值');
check(writeGenSettings(baseSettings, genStore), '确认生成应写入 rhythm.genSettings');
const restoredSettings = readGenSettings({ ...baseSettings, laneCount: 6, judgePreset: 'strict' }, genStore);
check(
  restoredSettings.laneCount === 4 && restoredSettings.fingerMode === 'two' &&
    restoredSettings.difficulty === 'easy' && restoredSettings.judgePreset === 'lenient',
  '刷新后设置面板应恢复上次确认的四项选择',
);
const judgeStore = memoryStorage();
check(
  writeJudgeSettings({
    preset: 'custom', customWindows: { perfect: 50, great: 90, good: 130 }, manuallySet: true,
  }, judgeStore) &&
  judgeStore.getItem('rhythm.judgePreset') === 'custom' &&
  judgeStore.getItem('rhythm.judgeManuallySet') === 'true' &&
  readJudgeSettings(undefined, judgeStore).preset === 'custom' &&
  readJudgeSettings(undefined, judgeStore).customWindows.good === 130,
  '判定预设与自定义窗口应持久化，刷新后恢复手动标记',
);
check(
  genSettingNotes({ ...baseSettings, fingerMode: 'multi' }, false)
    .some((n) => n.includes('低难度下多指意义有限')) &&
    genSettingNotes({ ...baseSettings, fingerMode: 'two', laneCount: 6 }, false)
      .some((n) => n.includes('双指将限制最多同时按 2 键')) &&
    genSettingNotes({ ...baseSettings, difficulty: 'expert', fingerMode: 'two' }, false)
      .some((n) => n.includes('Expert + 双指允许生成')) &&
    genSettingNotes({ ...baseSettings, difficulty: 'master', fingerMode: 'two' }, false)
      .some((n) => n.includes('Master 设计为多指谱面')) &&
    genSettingNotes({ ...baseSettings, difficulty: 'expert' }, false)
      .some((n) => n.includes('当前宽松判定由你手动设置，不会被覆盖')) &&
    genSettingNotes(baseSettings, true)[0] === '设置已更改，需要重新生成才能生效。',
  '难度 + 指法组合提示与设置变更提示应齐全，且不阻止选择',
);
check(
  describeCombination({ ...baseSettings, fingerMode: 'two', difficulty: 'expert' }).maxConcurrent === 2 &&
    describeCombination({ ...baseSettings, fingerMode: 'two', difficulty: 'expert' }).npmRange === '180～220' &&
    describeCombination({ ...baseSettings, fingerMode: 'multi', laneCount: 6, difficulty: 'master' }).maxConcurrent === 5 &&
    describeCombination({ ...baseSettings, fingerMode: 'multi', laneCount: 6, difficulty: 'easy' }).summary
      .includes('预计 NPM 50～70'),
  '设置面板组合预期应显示同时按键上限与 NPM 范围',
);
check(
  htmlSource.includes('id="generateHint"') && htmlSource.includes('id="generateError"') &&
    htmlSource.includes('id="generateCancelBtn"') &&
    htmlSource.includes('任意时刻最多同时按 2 个键') &&
    htmlSource.includes('方向键选择 · Enter 生成 · Esc 取消'),
  '设置面板应有说明小字、联动提示区、错误区与底部取消按钮',
);

// ---------- 2.6b 判定延迟校准：节拍 / 过滤 / 中位数 / 持久化 / 符号 ----------
check(
  METRONOME_BPM === 120 && BEAT_INTERVAL === 0.5 && TOTAL_BEATS === 16 && COUNT_IN_BEATS === 4 &&
    MAX_DELTA_MS === 200 && MIN_VALID_TAPS === 6,
  '节拍器参数应为 120BPM / 16 拍 / 前 4 拍预备 / 200ms 过滤 / 至少 6 次有效',
);
const filtered = filterValidDeltas([30, -40, 250, -260, 52]);
check(filtered.valid.length === 3 && filtered.rejected === 2, '|delta|>200ms 应被过滤');
check(median([10, 20, 60]) === 20 && median([30, 40]) === 35 && median([]) === null,
  '中位数应对奇数/偶数/空数组分别正确');
check(computeOffsetMs([30, 40, -250, 50, 60]) === null, '有效点击不足 6 次不应给出偏移');
// 有效值排序 [20,30,35,40,45,50] → 中位数 37.5 → 取整 38ms
const measured = computeOffsetMs([20, 30, 40, 50, 1000, -2000, 35, 45]);
check(measured === 38, `中位数偏移应为 +38ms，实际 ${measured}`);
check(normalizeOffsetMs(999) === 150 && normalizeOffsetMs(-999) === -150 &&
  normalizeOffsetMs(Number.NaN) === 0, '偏移应收敛到 ±150ms 且非法值归零');
check(describeOffset(32).includes('按得偏晚') && describeOffset(32).includes('前移'),
  '正偏移文案应说明按晚且输入前移');
check(describeOffset(-32).includes('按得偏早') && describeOffset(-32).includes('后移'),
  '负偏移文案应说明按早且输入后移');
check(nearestBeatIndex([0, 0.5, 1], 0.48) === 1, '应吸附到最近的节拍理论时间');

const fakeContext = new (window as unknown as { AudioContext: new () => AudioContext }).AudioContext();
const schedule = scheduleMetronome(fakeContext);
check(schedule.beatTimes.length === TOTAL_BEATS, '应调度 16 个节拍音');
check(Math.abs(schedule.beatTimes[1] - schedule.beatTimes[0] - 0.5) < 1e-9, '相邻节拍应间隔 500ms');

const storage = (window as unknown as { localStorage: Storage }).localStorage;
storage.clear();
check(!readCalibration().exists, '无记录时不应自动恢复校准');
writeCalibration(37, 'calibrated');
check(readCalibration().offsetMs === 37 && readCalibration().status === 'calibrated',
  '校准结果应写入 localStorage 并恢复');
writeCalibration(0, 'skipped');
check(readCalibration().exists && readCalibration().offsetMs === 0 &&
  readCalibration().status === 'skipped', '跳过应写入 0 并记录 skipped 状态');
storage.clear();

// 符号验证：+50ms（按晚）经补偿后应把输入往前挪 50ms，严格档由 GREAT 变 PERFECT
const offsetStage = createStageStub();
const offsetRenderer = new RhythmRenderer(offsetStage.stage as unknown as HTMLElement);
offsetRenderer.setJudgeMode('strict');
const offsetNote = [
  mkNote({ id: 'offset-tap', time: 1, lane: 0, color: '#8ad8e8', accent: false, beat: 0, type: 'tap' }),
];
offsetRenderer.loadChart(offsetNote);
check(offsetRenderer.hit(0, 1.05)?.grade === 'GREAT', '严格档 +50ms 未补偿时应为 GREAT');
offsetRenderer.reset();
check(offsetRenderer.getDebugState(1.05).pending.length === 1, '重开后 note 应重新可判定');
offsetRenderer.setJudgeOffsetMs(50);
check(offsetRenderer.getJudgeOffsetMs() === 50, '渲染器应保存正偏移');
check(offsetRenderer.hit(0, 1.05)?.grade === 'PERFECT', '正偏移 50ms 应把晚按输入前移，变成 PERFECT');
offsetRenderer.setJudgeOffsetMs(999);
check(offsetRenderer.getJudgeOffsetMs() === 150, '渲染器偏移也应 clamp 到 ±150ms');

const earlyRenderer = new RhythmRenderer(createStageStub().stage as unknown as HTMLElement);
earlyRenderer.setJudgeMode('strict');
earlyRenderer.loadChart([
  mkNote({ id: 'offset-early', time: 1, lane: 2, color: '#c2e6a2', accent: false, beat: 0, type: 'tap' }),
]);
earlyRenderer.setJudgeOffsetMs(-50);
check(earlyRenderer.hit(2, 0.95)?.grade === 'PERFECT', '负偏移 50ms 应把早按输入后移，变成 PERFECT');

const calibSource = readFileSync(join(here, '..', 'src', 'calibration.ts'), 'utf8');
check(calibSource.includes("'rhythm.judgeOffsetMs'"), 'localStorage key 应为 rhythm.judgeOffsetMs');
check(htmlSource.includes('id="calibrationOverlay"') && htmlSource.includes('id="offsetRange"'),
  '应提供全屏校准面板与设置滑块');
check(/id="offsetRange"[^>]*min="-150"[^>]*max="150"[^>]*step="5"/s.test(htmlSource),
  '手动微调滑块范围应为 -150～+150ms、步进 5ms');
check(mainSource.includes("event.code === 'Escape'") && mainSource.includes("event.code === 'Space'"),
  '校准面板应支持 Esc 跳过与空格跟拍');

void strictPerfect;
void strictGood;

// ---------- 2.7 Hold 原子性 / 无尾判 / 判定状态 ----------
const noHoldChart = generateChart(analysis, {
  difficulty: 'hard',
  config: { holdRatioMax: 0, chordRatioMax: 0 },
});
const fewHoldChart = steadyChart; // 合成持续音数据，Hold 数量少且有明确 reason
const chordHoldChart = generateChart(makeSteadyAnalysis(), {
  difficulty: 'hard',
  config: { holdRatioMax: 0.25, chordRatioMax: 0.2 },
});
check(noHoldChart.stats.hold === 0, '无 Hold 谱面不应出现 Hold');
check(fewHoldChart.stats.hold > 0, '少量 Hold 谱面应至少有一个 Hold');
check(chordHoldChart.stats.hold > 0 && chordHoldChart.stats.chordGroups > 0,
  '含 Chord 的 Hold 谱面应同时有 Hold 和 Chord');

for (const [name, result] of [
  ['无 Hold', noHoldChart],
  ['少量 Hold', fewHoldChart],
  ['含 Chord 的 Hold', chordHoldChart],
] as const) {
  const integrity = validateHoldIntegrity(result.notes);
  check(
    integrity.nullHeadTime === 0 && integrity.invalidDuration === 0 &&
    integrity.tailBeforeHead === 0 && integrity.orphanTail === 0 && integrity.duplicateIds === 0,
    `${name} 谱面出现无头有尾 / 非法 Hold：${JSON.stringify(integrity)}`,
  );
  check(Object.values(validateChart(result.notes, result.config)).every((v) => v === 0),
    `${name} 谱面应通过全部自检`);
  for (const note of result.notes) {
    check(!!note.id, `${name} 每个 note 都应有唯一 id`);
    check(note.judged === false && note.result === null && note.status === 'pending',
      `${name} 生成后的 note 应为 pending`);
    if (note.type === 'hold') {
      check(note.headTime === note.time && note.tailTime > note.headTime &&
        Math.abs(note.tailTime - note.headTime - note.duration) < 1e-6,
        `${name} Hold 头尾必须与时长一致`);
    }
  }
}

// 无尾判：head 命中一次，提前松开记一次 Miss，重复按键被拦截并记录为异常
const holdStage = createStageStub();
const holdRenderer = new RhythmRenderer(holdStage.stage as unknown as HTMLElement);
holdRenderer.loadChart([
  mkNote({
    id: 'hold-atomic-1', time: 1, lane: 0, color: '#8ad8e8', accent: false, beat: 0,
    type: 'hold', headTime: 1, duration: 0.6, tailTime: 1.6,
  }),
]);
holdRenderer.update(1);
check(holdRenderer.hit(0, 1.0)?.decision === 'HIT', 'Hold 头部应沿用四档判定');
check(holdRenderer.getNoteState('hold-atomic-1')?.status === 'judged', '命中后状态应为 judged');
check(holdRenderer.hit(0, 1.01) === null, '已判定 Hold 不应被重复命中');
check(holdRenderer.stats.perfect === 1, '重复按键不应增加命中计数');
const holdDebug = holdRenderer.getDebugState(1.01);
check(holdDebug.anomalies === 1 && holdDebug.recent.some((d) => d.result === 'ANOMALY'),
  '重复判定异常应进入调试面板');
check(holdDebug.recent.length <= 5, '调试面板最多保留最近 5 次判定');
check(holdDebug.pending.length === 0, '已判定的 Hold 不应留在可判定列表');
holdRenderer.release(0, 1.05); // tailTime 之前松手
holdRenderer.update(1.7);
check(holdRenderer.stats.miss === 1, '无尾判提前松开应记一次 Miss');
check(holdRenderer.getNoteState('hold-atomic-1')?.result === 'HIT', '提前松开不应改写头判结果');
check(holdRenderer.getNoteState('hold-atomic-1')?.tailResult === null, '无尾判模式不应产生尾部判定');
check(holdRenderer.getNoteState('hold-atomic-1')?.holdBroken === true, '无尾判提前松开应标记 holdBroken');
holdRenderer.release(0, 1.8); // 同一 Hold 重复松手不应再计 Miss
check(holdRenderer.stats.miss === 1, '一个 Hold 只产生一次失败结果');

// Hold 头部与 Tap 共用四档窗口：+90ms 命中 Good，+120ms 超出标准档 Miss
const barelyRenderer = new RhythmRenderer(createStageStub().stage as unknown as HTMLElement);
barelyRenderer.loadChart([
  mkNote({
    id: 'hold-barely', time: 2, lane: 1, color: '#f0a9c8', accent: false, beat: 0,
    type: 'hold', headTime: 2, duration: 0.5, tailTime: 2.5,
  }),
]);
check(barelyRenderer.hit(1, 2.09)?.result === 'good', 'Hold +90ms 应为 GOOD');
check(barelyRenderer.hit(1, 2.12) === null, 'Hold 超出标准档 ±110ms 不应命中');

// 有尾判：提前松开只写 tailResult，不覆盖头部判定；Miss 由结算模块单独统计
const fullRenderer = new RhythmRenderer(createStageStub().stage as unknown as HTMLElement);
fullRenderer.setTailMode('full');
fullRenderer.loadChart([
  mkNote({
    id: 'hold-full', time: 1, lane: 2, color: '#c2e6a2', accent: false, beat: 0,
    type: 'hold', headTime: 1, duration: 0.5, tailTime: 1.5,
  }),
]);
fullRenderer.hit(2, 1.0);
fullRenderer.release(2, 1.05);
check(fullRenderer.getNoteState('hold-full')?.tailResult === 'MISS', '有尾判提前松开应记 TAIL_MISS');
check(fullRenderer.getNoteState('hold-full')?.result === 'HIT', '尾部结果不应覆盖头部判定');
check(fullRenderer.stats.miss === 1, '有尾判失败应记一次 Miss');

// 渲染兜底：head/tail 数据非法的 Hold 整条跳过，并在控制台警告一次
const brokenStage = createStageStub();
const brokenRenderer = new RhythmRenderer(brokenStage.stage as unknown as HTMLElement);
const originalWarn = console.warn;
let warnCount = 0;
console.warn = () => { warnCount++; };
try {
  brokenRenderer.loadChart([
    mkNote({
      id: 'hold-broken', time: 1, lane: 3, color: '#fff', accent: false, beat: 0,
      type: 'hold', headTime: Number.NaN, duration: 0, tailTime: 1,
    }),
  ]);
  brokenRenderer.update(0.95);
} finally {
  console.warn = originalWarn;
}
check(warnCount > 0, '非法 Hold 应在控制台警告');
check(brokenStage.lanes[3].children.length === 0, '非法 Hold 不应渲染出头部或尾部');

// ---------- 2.8 Combo：计连规则 / Hold tick / 尾判 / 双 Hold / 显示 ----------
check(
  DEFAULT_COMBO_TICK_INTERVAL === 1 && DEFAULT_TAIL_GRACE_MS === 80,
  'Combo 默认 tick 应为 1s、尾判窗口半宽应为 80ms',
);

/** 把 renderer 的结果事件接到 ComboTracker，并收集变化供断言 */
function wireCombo(renderer: RhythmRenderer, tracker: ComboTracker): ComboChange[] {
  const changes: ComboChange[] = [];
  tracker.onChange = (change) => changes.push(change);
  renderer.onResult = (result) => tracker.handleResult(result);
  renderer.onTailResult = (event: TailResultEvent) => tracker.handleTail(event);
  return changes;
}

// 用例 1：连续 10 个 Tap（含一个后续 Miss）→ 10 连后归零，maxCombo 保留 10
const comboRenderer = new RhythmRenderer(createStageStub().stage as unknown as HTMLElement);
const tapTracker = new ComboTracker();
const tapChanges = wireCombo(comboRenderer, tapTracker);
comboRenderer.setJudgeMode('strict');
const tenTaps = Array.from({ length: 10 }, (_, i) =>
  mkNote({
    id: `combo-tap-${i}`, time: 1 + i * 0.25, lane: i % 4,
    color: '#8ad8e8', accent: false, beat: 0, type: 'tap',
  }),
);
tenTaps.push(mkNote({
  id: 'combo-miss', time: 5, lane: 3, color: '#8ad8e8', accent: false, beat: 0, type: 'tap',
}));
comboRenderer.loadChart(tenTaps);
for (let i = 0; i < 10; i++) {
  const note = tenTaps[i];
  check(comboRenderer.hit(note.lane, note.time)?.result === 'perfect', `第 ${i + 1} 个 Tap 应命中`);
}
check(tapTracker.combo === 10 && tapTracker.maxCombo === 10,
  `连续 10 个 Tap 应为 10 连，实际 ${tapTracker.combo}/${tapTracker.maxCombo}`);
check(tapChanges.filter((c) => c.kind === 'hit').length === 10, '每次命中都应发出一次 hit 变化');
comboRenderer.update(5.2);
check(tapTracker.combo === 0 && tapTracker.maxCombo === 10, 'Miss 应清零但保留最大连击');
check(tapChanges.some((c) => c.kind === 'break' && c.combo === 0), '断连应发出 break 事件');

// Chord 成员各自计一连：一组双押 +2
const chordComboRenderer = new RhythmRenderer(createStageStub().stage as unknown as HTMLElement);
const chordTracker = new ComboTracker();
wireCombo(chordComboRenderer, chordTracker);
chordComboRenderer.loadChart([
  mkNote({ id: 'combo-chord-a', time: 1, lane: 0, color: '#fff', accent: false, beat: 0, type: 'chord', chordId: 'cc', chordSize: 2 }),
  mkNote({ id: 'combo-chord-b', time: 1, lane: 1, color: '#fff', accent: false, beat: 0, type: 'chord', chordId: 'cc', chordSize: 2 }),
]);
chordComboRenderer.hit(0, 1);
chordComboRenderer.hit(1, 1);
check(chordTracker.combo === 2, '双押两个成员应各 +1');

/** 构造一条 3.5s Hold 的独立渲染器 + ComboTracker */
function makeHoldCombo(tailMode: 'no-tail' | 'with-tail' | 'full', tickInterval = 1): {
  renderer: RhythmRenderer;
  tracker: ComboTracker;
  changes: ComboChange[];
} {
  const renderer = new RhythmRenderer(createStageStub().stage as unknown as HTMLElement);
  renderer.setTailMode(tailMode);
  const tracker = new ComboTracker();
  tracker.setTailMode(tailMode);
  tracker.setTickInterval(tickInterval);
  const changes = wireCombo(renderer, tracker);
  renderer.loadChart([
    mkNote({
      id: `combo-hold-${tailMode}`, time: 1, lane: 0, color: '#f0a9c8', accent: false,
      beat: 0, type: 'hold', headTime: 1, duration: 3.5, tailTime: 4.5,
    }),
  ]);
  check(renderer.hit(0, 1)?.decision === 'HIT', 'Hold 头部应命中');
  return { renderer, tracker, changes };
}

// 用例 2：3.5s Hold 无尾判 → 头部 +1、每秒 tick +3，共 4；tail 后停止
const noTailCombo = makeHoldCombo('no-tail');
check(noTailCombo.tracker.combo === 1, 'Hold 头部命中应 +1');
noTailCombo.tracker.update(2); // 满 1 秒，第 1 次 tick
const noTailDebug = noTailCombo.tracker.snapshot(2.4);
check(noTailDebug.activeHolds[0]?.heldMs === 1400 && noTailDebug.activeHolds[0]?.nextTickMs === 600,
  `调试快照应给出按住时长与下次 tick：${JSON.stringify(noTailDebug.activeHolds)}`);
for (const t of [2.99, 3, 3.99, 4]) noTailCombo.tracker.update(t);
check(noTailCombo.tracker.combo === 4, `3.5s Hold 应额外 +3，实际 ${noTailCombo.tracker.combo}`);
check(noTailCombo.changes.filter((c) => c.kind === 'tick').length === 3, '应恰好发出 3 次 tick');
noTailCombo.renderer.release(0, 4.6); // tailTime 4.5 之后松手不影响已完成结果
noTailCombo.tracker.update(5.2);
check(noTailCombo.tracker.combo === 4, '无尾判按到 tail 后松手不应改变 combo');
check(noTailCombo.tracker.snapshot(5.2).activeHolds.length === 0, 'tail 之后应清理 Hold 计时状态');

// 无尾判提前松手：立即断连并停止 tick，且一个 Hold 只失败一次
const noTailBreak = makeHoldCombo('no-tail');
noTailBreak.tracker.update(2);
noTailBreak.renderer.release(0, 2.5);
check(noTailBreak.tracker.combo === 0, '无尾判提前松开应清零 combo');
check(noTailBreak.renderer.getNoteState('combo-hold-no-tail')?.holdBroken === true,
  '无尾判提前松开应标记 holdBroken');
noTailBreak.tracker.update(5.2);
check(noTailBreak.changes.filter((c) => c.kind === 'tick').length === 1,
  '提前松开后不应继续累加 tick');

// 可配置 tick = 0.5s：3.5s Hold 应发 7 次 tick（头 1 + 7 = 8）
const fastTickCombo = makeHoldCombo('no-tail', 0.5);
fastTickCombo.tracker.update(4.5);
check(fastTickCombo.tracker.combo === 8, `0.5s tick 应给 7 次累加，实际 ${fastTickCombo.tracker.combo}`);

// 用例 3：有尾判超时未松手 → TAIL_MISS 事件 → 断连
const timeoutCombo = makeHoldCombo('with-tail');
const timeoutChanges = wireCombo(timeoutCombo.renderer, timeoutCombo.tracker);
timeoutCombo.renderer.update(4.7); // tail 4.5 + 窗口右边界 0.08
check(timeoutCombo.renderer.getNoteState('combo-hold-with-tail')?.tailResult === 'MISS', '超窗口应记 TAIL_MISS');
check(timeoutCombo.tracker.combo === 0, '有尾判超时未松手应断连');
check(timeoutChanges.some((c) => c.kind === 'break'), '超时事件应触发断连');

// 用例 4：有尾判窗口外（早 / 晚）松手 → 断连；窗口内松手 → 保留 combo
const earlyCombo = makeHoldCombo('with-tail');
earlyCombo.tracker.update(1.4);
earlyCombo.renderer.release(0, 1.3);
check(earlyCombo.renderer.getNoteState('combo-hold-with-tail')?.tailResult === 'MISS', '窗口前松手应记 TAIL_MISS');
check(earlyCombo.tracker.combo === 0, '提前松手应清零 combo');

const tooLateCombo = makeHoldCombo('with-tail');
tooLateCombo.tracker.update(4.5);
tooLateCombo.renderer.release(0, 4.62); // tail + 120ms，已越过 ±80ms 窗口
check(tooLateCombo.renderer.getNoteState('combo-hold-with-tail')?.tailResult === 'MISS', '晚于窗口应记 TAIL_MISS');
check(tooLateCombo.tracker.combo === 0, '松手过晚应清零 combo');

const graceCombo = makeHoldCombo('with-tail');
graceCombo.tracker.update(4.5);
check(graceCombo.tracker.combo === 4, '窗口用例在 tail 前应已有 4 连');
graceCombo.renderer.release(0, 4.46); // tail - 40ms，落在 ±80ms 窗口内
check(graceCombo.renderer.getNoteState('combo-hold-with-tail')?.tailResult === 'HIT', '窗口内松手应记 TAIL_HIT');
check(graceCombo.tracker.combo === 4, '窗口内松开应保留 combo');

// 用例 5：两条 Hold 同时按住 → 每秒各 +1，总增长 +2
const doubleStage = createStageStub();
const doubleRenderer = new RhythmRenderer(doubleStage.stage as unknown as HTMLElement);
const doubleTracker = new ComboTracker();
wireCombo(doubleRenderer, doubleTracker);
doubleRenderer.loadChart([0, 1].map((lane) =>
  mkNote({
    id: `combo-double-${lane}`, time: 1, lane, color: '#8ad8e8', accent: false, beat: 0,
    type: 'hold', headTime: 1, duration: 3.5, tailTime: 4.5,
  }),
));
doubleRenderer.hit(0, 1);
doubleRenderer.hit(1, 1);
check(doubleTracker.combo === 2, '两条 Hold 头部应各 +1');
for (const t of [2, 3, 4]) doubleTracker.update(t);
check(doubleTracker.combo === 8, `双 Hold 每秒 +2、三秒应共 8 连，实际 ${doubleTracker.combo}`);
doubleTracker.update(5);
check(doubleTracker.combo === 8, '两条 Hold 到 tail 后都应停止累加');

// 宽限参数同时作用于 renderer 与 tracker
const graceRenderer = new RhythmRenderer(createStageStub().stage as unknown as HTMLElement);
graceRenderer.setTailGraceMs(100);
check(graceRenderer.getTailWindowMs() === 100, 'renderer 尾判窗口应可配置');
const customTracker = new ComboTracker();
customTracker.setTailGraceMs(100);
check(customTracker.config.tailGraceMs === 100, 'Combo 尾判窗口应可配置');
customTracker.setTickIntervalFromBpm(120);
check(Math.abs(customTracker.config.tickInterval - 0.5) < 1e-9, '每拍模式应按 60/BPM 设置 tick');
customTracker.setTickInterval(Number.NaN);
check(customTracker.config.tickInterval === DEFAULT_COMBO_TICK_INTERVAL, '非法 tick 应回落默认值');

// 显示组件：0/1 隐藏数字、命中回弹、tick 轻脉冲、断连碎裂
const displayRoot = makeElement('div');
const displayNumber = makeElement('div');
displayNumber.className = 'combo-number';
const displayShards = makeElement('div');
displayShards.className = 'combo-shards';
displayRoot.appendChild(displayNumber);
displayRoot.appendChild(displayShards);
const display = new ComboDisplay(displayRoot as unknown as HTMLElement);
const displayTracker = new ComboTracker();
displayTracker.onChange = (change) => display.handleChange(change);
const hitOnce = (grade: 'PERFECT' | 'MISS'): HitResult => ({
  note: mkNote({ id: `display-${grade}`, time: 1, lane: 0, color: '#fff', accent: false, beat: 0, type: 'tap' }),
  noteId: `display-${grade}`,
  type: 'tap',
  grade,
  delta: 0,
  deltaMs: 0,
  lane: 0,
  result: grade === 'PERFECT' ? 'perfect' : 'miss',
  decision: grade,
});
displayTracker.handleResult(hitOnce('PERFECT'));
check(displayNumber.textContent === '' && displayRoot.className.includes('is-idle'), '1 连时数字应隐藏');
displayTracker.handleResult(hitOnce('PERFECT'));
check(displayNumber.textContent === '2' && displayRoot.className.includes('pulse-hit'), '2 连应显示数字并回弹');
displayTracker.handleResult(hitOnce('MISS'));
check(displayRoot.className.includes('is-broken') && displayNumber.textContent === '',
  '断连应播放碎裂动画并清空数字');
check(displayShards.children.length === 6, '断连应生成 6 片碎片');

check(htmlSource.includes('id="comboDisplay"') && htmlSource.includes('id="maxComboValue"') &&
  htmlSource.includes('data-position="right"'), '应提供位置可配置的 Combo 显示与最大连击统计');
check(/id="comboTickRange"[^>]*min="0\.25"[^>]*max="2"[^>]*step="0\.25"/s.test(htmlSource) &&
  /id="comboGraceRange"[^>]*min="40"[^>]*max="120"[^>]*step="10"/s.test(htmlSource),
  '计连间隔与尾判窗口应可在设置中调整');
check(mainSource.includes('combo.update(now)') && mainSource.includes('combo.handleTail(event)') &&
  mainSource.includes('combo.handleResult(result)'), 'Combo 应只订阅判定事件并按音频时钟推进 tick');
check(htmlSource.includes('id="tailMode"') && htmlSource.includes('value="with-tail"') &&
  htmlSource.includes('id="holdModeHint"') && htmlSource.includes('按住到结束即可'),
  '设置面板应提供长条模式、尾巴窗口与两模式说明');
check(mainSource.includes('HOLD_MODE_KEY') && mainSource.includes('holdMode: currentHoldMode') &&
  mainSource.includes('tailWindowMs: currentTailWindowMs'), '长条模式应持久化并写入谱面 meta');
const cssSource = readFileSync(join(here, '..', 'src', 'styles.css'), 'utf8');
check(cssSource.includes('@keyframes combo-hit') && cssSource.includes('@keyframes combo-tick') &&
  cssSource.includes('@keyframes combo-break') && cssSource.includes('.note.is-tail-fail') &&
  cssSource.includes('.note.is-hold.with-tail .hold-tail') && cssSource.includes('hold-tail-pulse'),
  '应提供命中 / tick / 断连动画与尾判失败视觉');
check(cssSource.includes('.lanes[data-lanes="4"]') &&
  cssSource.includes('width: min(520px, 100%)') &&
  cssSource.includes('--note-inset: 10px'),
  '4 轨模式应恢复旧版 520px 轨道区与 note 间距');
check(cssSource.includes('.generate-option.active') && cssSource.includes('.generate-card'),
  '生成设置弹窗应有独立玻璃卡片与选中态样式');

// ---------- 2.85 四档判定 / offset 补偿 / 结算评级 ----------
check(DEFAULT_JUDGE_MODE === 'standard', '默认判定档位应为标准');
const standardWindow = JUDGE_WINDOW_PRESETS.standard;
check(
  standardWindow.perfect === 0.04 && standardWindow.great === 0.075 &&
  standardWindow.good === 0.11 && standardWindow.miss === 0.11,
  `标准档窗口应为 ±40 / ±75 / ±110ms：${JSON.stringify(standardWindow)}`,
);
const boundaryMs = [39, 41, 75, 76, 110, 111];
const expectedJudgements: Judgement[] = ['perfect', 'great', 'great', 'good', 'good', 'miss'];
boundaryMs.forEach((ms, index) => {
  check(classifyJudgement(ms, standardWindow) === expectedJudgements[index],
    `${ms}ms 应判定为 ${expectedJudgements[index]}`);
});
check(classifyJudgement(50, JUDGE_WINDOW_PRESETS.lenient) === 'perfect', '宽松档 +50ms 应为 Perfect');
check(classifyJudgement(70, JUDGE_WINDOW_PRESETS.lenient) === 'great', '宽松档 +70ms 应为 Great');
check(classifyJudgement(50, JUDGE_WINDOW_PRESETS.strict) === 'great', '严格档 +50ms 应为 Great');
const customRenderer = new RhythmRenderer(createStageStub().stage as unknown as HTMLElement);
customRenderer.setJudgeWindows('custom', { perfect: 50, great: 90, good: 130 });
const customWindow = customRenderer.getJudgeWindow();
check(
  customWindow.preset === 'custom' && customWindow.perfect === 0.05 &&
  classifyJudgement(50, customWindow) === 'perfect' &&
  classifyJudgement(51, customWindow) === 'great' &&
  classifyJudgement(90, customWindow) === 'great' &&
  classifyJudgement(91, customWindow) === 'good' &&
  classifyJudgement(130, customWindow) === 'good' &&
  classifyJudgement(131, customWindow) === 'miss',
  'Master + 自定义窗口应在判定核心实际生效（50 / 90 / 130ms 边界）',
);

const gradeStage = createStageStub();
const gradeRenderer = new RhythmRenderer(gradeStage.stage as unknown as HTMLElement);
gradeRenderer.setJudgeMode('standard');
gradeRenderer.loadChart([30, 60, 90, 120].map((ms, index) => mkNote({
  id: `grade-${ms}`, time: 1 + index, lane: index, color: '#8ad8e8', accent: false, beat: 0, type: 'tap',
})));
gradeRenderer.update(0.5); // 先把首批 note 放入渲染池，便于检查 Great 独立视觉档
check(gradeRenderer.hit(0, 1.03)?.result === 'perfect', '+30ms 应为 Perfect');
gradeRenderer.update(1.3); // note.time=2 距当前 0.7s，进入 approach 窗口后才创建
check(gradeRenderer.hit(1, 2.06)?.result === 'great', '+60ms 应为 Great');
gradeRenderer.update(2.3);
check(gradeRenderer.hit(2, 3.09)?.result === 'good', '+90ms 应为 Good');
gradeRenderer.update(3.3);
check(gradeRenderer.hit(3, 4.12) === null, '+120ms 应超出窗口');
check(gradeRenderer.stats.perfect === 1 && gradeRenderer.stats.great === 1 &&
  gradeRenderer.stats.good === 1 && gradeRenderer.stats.miss === 0,
  `四档统计应各计一次：${JSON.stringify(gradeRenderer.stats)}`);
check(gradeStage.lanes[1].children.some((child) => child.className.includes('is-great')),
  'Great 应有独立视觉档，不与 Perfect / Good 重叠');

// 正 offset：玩家按晚 50ms，输入先平移再分档，整体前移补偿
const offsetStdStage = createStageStub();
const offsetStdRenderer = new RhythmRenderer(offsetStdStage.stage as unknown as HTMLElement);
offsetStdRenderer.setJudgeMode('standard');
offsetStdRenderer.setJudgeOffsetMs(50);
offsetStdRenderer.loadChart([mkNote({
  id: 'offset-standard', time: 1, lane: 0, color: '#fff', accent: false, beat: 0, type: 'tap',
})]);
const offsetHit = offsetStdRenderer.hit(0, 1.05);
check(offsetHit?.result === 'perfect', '标准档 +50ms 输入经 +50ms offset 补偿后应为 Perfect');
check(Math.abs(offsetHit?.deltaMs ?? 999) < 1e-6, `补偿后 deltaMs 应接近 0，实际 ${offsetHit?.deltaMs}`);

const tracker = new ResultTracker(DEFAULT_RESULT_CONFIG);
const event = (result: Judgement): { result: Judgement } => ({ result });
for (let i = 0; i < 10; i++) tracker.handleResult(event('perfect'));
const fullPerfect = tracker.snapshot(10, 10);
check(fullPerfect.rank === 'SSS' && fullPerfect.perfectCombo &&
  Math.abs(fullPerfect.accuracy - 1) < 1e-9 && Math.abs(fullPerfect.score - 1) < 1e-9 &&
  fullPerfect.rankReason === 'SSS: Perfect Combo',
  `全 Perfect 应为 SSS / Perfect Combo：${JSON.stringify(fullPerfect)}`);
tracker.reset();
for (let i = 0; i < 10; i++) tracker.handleResult(event('miss'));
const fullMiss = tracker.snapshot(10, 0);
check(fullMiss.rank === 'D' && fullMiss.accuracy === 0 && fullMiss.counts.miss === 10,
  `全 Miss 应为 D：${JSON.stringify(fullMiss)}`);
tracker.reset();
for (let i = 0; i < 5; i++) tracker.handleResult(event('perfect'));
for (let i = 0; i < 5; i++) tracker.handleResult(event('great'));
const mixed = tracker.snapshot(10, 10);
check(Math.abs(mixed.accuracy - 0.9) < 1e-9 && Math.abs(mixed.score - 0.92) < 1e-9 &&
  mixed.rank === 'SS' && mixed.fullCombo && !mixed.perfectCombo,
  `5 Perfect + 5 Great 应为 SS / Full Combo / 0.90 / 0.92：${JSON.stringify(mixed)}`);
check(rankFromScore(0.6, {
  weights: DEFAULT_RESULT_CONFIG.weights,
  scoreWeights: DEFAULT_RESULT_CONFIG.scoreWeights,
  thresholds: { S: 0.5, A: 0.4, B: 0.3, C: 0.2 },
}) === 'S', '评级阈值应可通过配置对象覆盖');

// ---------- Rank：特殊条件优先 + 准确率分档兜底 ----------
const rankCases = [
  {
    name: '全 Perfect 无尾判失败 → SSS',
    input: { total: 10, counts: { perfect: 10, great: 0, good: 0, miss: 0 } },
    expect: 'SSS', reason: 'SSS: Perfect Combo', pc: true, fc: true,
  },
  {
    name: '无 Miss 但有 Great/Good → SS（FC 优先）',
    input: { total: 10, counts: { perfect: 8, great: 1, good: 1, miss: 0 } },
    expect: 'SS', reason: 'SS: Full Combo', pc: false, fc: true,
  },
  {
    name: '准确率 96% 但有 1 Miss → S',
    input: { total: 100, counts: { perfect: 94, great: 4, good: 1, miss: 1 }, accuracy: 0.96 },
    expect: 'S', reason: 'S: accuracy 96.0%', pc: false, fc: false,
  },
  {
    name: '准确率 92% 无 Miss → SS',
    input: { total: 100, counts: { perfect: 90, great: 10, good: 0, miss: 0 }, accuracy: 0.92 },
    expect: 'SS', reason: 'SS: Full Combo', pc: false, fc: true,
  },
  {
    name: '准确率 85% → B',
    input: { total: 100, counts: { perfect: 80, great: 10, good: 10, miss: 0 }, accuracy: 0.85, comboBroke: true },
    expect: 'B', reason: 'B: accuracy 85.0%', pc: false, fc: false,
  },
  {
    name: '总 note 为 0 → NONE',
    input: { total: 0, counts: { perfect: 0, great: 0, good: 0, miss: 0 } },
    expect: 'NONE', reason: '无有效 note', pc: false, fc: false,
  },
  {
    name: '有尾判尾部失败但其余全 Perfect → 不给 SSS',
    input: {
      total: 10, counts: { perfect: 10, great: 0, good: 0, miss: 1 }, accuracy: 0.95,
      tailMisses: 1, holdHeads: 1, holdMode: 'with-tail' as const,
    },
    expect: 'S', reason: 'S: accuracy 95.0%', pc: false, fc: false,
  },
];
for (const item of rankCases) {
  const result = calculateRank(item.input);
  check(
    result.rank === item.expect && result.reason === item.reason &&
      result.perfectCombo === item.pc && result.fullCombo === item.fc,
    `Rank 场景失败：${item.name} → ${JSON.stringify(result)}`,
  );
}
check(
  RANK_CONFIG.accuracyWeights.great === 0.8 && RANK_CONFIG.accuracyWeights.good === 0.5 &&
    RANK_CONFIG.tiers.S === 0.95 && RANK_CONFIG.tiers.A === 0.9 &&
    RANK_CONFIG.tiers.B === 0.8 && RANK_CONFIG.tiers.C === 0.7 &&
    rankPriority('SSS') > rankPriority('SS') && rankPriority('SS') > rankPriority('S') &&
    rankPriority('D') > rankPriority('NONE') && accuracyTier(0.92) === 'A',
  'Rank 阈值、权重与优先级应集中在配置对象',
);

// 有尾判：tail 失败计入 Miss；无尾判中途松手也计入 Miss，但分开统计来源
const tailTracker = new ResultTracker(DEFAULT_RESULT_CONFIG);
tailTracker.handleResult(event('perfect'));
tailTracker.handleTail({
  note: mkNote({
    id: 'result-hold', time: 1, lane: 0, color: '#fff', accent: false, beat: 0,
    type: 'hold', headTime: 1, duration: 0.5, tailTime: 1.5,
  }) as TailResultEvent['note'],
  lane: 0,
  outcome: 'MISS',
  reason: 'early',
  deltaMs: -120,
  mode: 'with-tail',
});
const tailSnapshot = tailTracker.snapshot(1, 1);
check(tailSnapshot.counts.miss === 1 && tailSnapshot.tailMisses === 1 &&
  Math.abs(tailSnapshot.accuracy - 0.5) < 1e-9,
  `有尾判失败应计入结算 Miss 并拉低准确率：${JSON.stringify(tailSnapshot)}`);

const breakTracker = new ResultTracker(DEFAULT_RESULT_CONFIG);
breakTracker.handleResult(event('perfect'));
breakTracker.handleTail({
  note: mkNote({
    id: 'result-hold-break', time: 1, lane: 0, color: '#fff', accent: false, beat: 0,
    type: 'hold', headTime: 1, duration: 0.5, tailTime: 1.5,
  }) as TailResultEvent['note'],
  lane: 0,
  outcome: 'MISS',
  reason: 'early',
  deltaMs: -200,
  mode: 'no-tail',
});
const breakSnapshot = breakTracker.snapshot(1, 1);
check(breakSnapshot.counts.miss === 1 && breakSnapshot.holdBreakMisses === 1 &&
  breakSnapshot.tailMisses === 0,
  `无尾判中途松手应计入 Miss 且不算尾判失败：${JSON.stringify(breakSnapshot)}`);

// 结算 UI：无封面时显示兜底占位，评级与数字直接落终值（跳过动画）
const resultRoot = makeElement('div');
for (const id of [
  'resultSkipBtn', 'resultCover', 'resultCoverFallback', 'resultSong', 'resultDifficulty',
  'resultBpm', 'resultGrade', 'resultRankLine', 'resultRankCounts', 'resultRankTags',
  'resultRankReason', 'resultMaxCombo', 'resultAccuracy', 'resultScoreLine',
  'resultPerfect', 'resultGreat', 'resultGood', 'resultMiss', 'resultNextBtn',
]) {
  const child = makeElement(id === 'resultCover' ? 'img' : 'div');
  child.setAttribute('id', id);
  resultRoot.appendChild(child);
}
const resultDisplay = new ResultDisplay(resultRoot as unknown as HTMLElement);
const stubById = (id: string) => resultRoot.children.find((child) => child.getAttribute('id') === id)!;
resultDisplay.show(fullPerfect, {
  title: '结算测试曲', difficulty: 'Normal', bpm: 120, coverUrl: null,
}, false);
check(!resultRoot.hidden && resultRoot.className.includes('is-revealed'),
  '结算面板显示后应进入评级已出现状态');
check(stubById('resultGrade').textContent === 'SSS', '评级大字应显示 SSS');
check(stubById('resultRankLine').textContent === '准确率 100.0% · 最大连击 10/10' &&
  stubById('resultRankCounts').textContent === 'P 10 · GR 0 · G 0 · M 0' &&
  stubById('resultRankTags').textContent === 'Perfect Combo' &&
  stubById('resultRankReason').textContent === 'SSS: Perfect Combo',
  'Rank 下方应显示准确率 / 连击 / 计数 / 特殊标签与判定依据');
check(stubById('resultMaxCombo').textContent === '10' &&
  stubById('resultAccuracy').textContent === '100.00%' &&
  stubById('resultPerfect').textContent === '10', '数字应滚动到最终值');
check(stubById('resultCover').hidden === true && stubById('resultCoverFallback').hidden === false,
  '无封面时结算面板应展示兜底占位');
resultDisplay.hide();
check(resultRoot.hidden, 'hide() 应收起结算面板');

check(htmlSource.includes('id="resultOverlay"') && htmlSource.includes('id="resultGrade"') &&
  htmlSource.includes('id="resultRankLine"') && htmlSource.includes('id="resultRankCounts"') &&
  htmlSource.includes('id="resultRankTags"') && htmlSource.includes('id="resultRankReason"') &&
  htmlSource.includes('id="resultReplayBtn"') && htmlSource.includes('id="resultNextBtn"') &&
  htmlSource.includes('id="resultBackBtn"') && htmlSource.includes('id="finishBtn"'),
  '应提供完整结算界面、Rank 摘要与手动结束入口');
check(cssSource.includes('@keyframes result-rank-in') &&
  cssSource.includes('@keyframes result-rank-detail-in') && cssSource.includes('.result-card') &&
  cssSource.includes('.result-cover-fallback'), '结算动画与兜底封面样式应存在');
check(htmlSource.includes('id="perfHoldFx"') && cssSource.includes('html.hold-fx-off .note.is-hold .hold-body'),
  '应提供独立的简化 Hold 特效开关与样式');
check(cssSource.includes('height: 100px') && cssSource.includes('transform-origin: 50% 0'),
  'Hold 持续体应使用固定基准高度 + scaleY，不再每帧写 height/CSS 变量');
check(mainSource.includes('resultTracker.handleResult(result)') &&
  mainSource.includes('resultTracker.handleTail(event)') && mainSource.includes('player.onEnded'),
  '结算应只订阅事件，并在歌曲结束时触发');

// ---------- 2.9 指法难度：三档统计 / 抽样 / 原子性 / 白名单 ----------
const fingerData = makeLongSteadyAnalysis();
const fingerCharts = {
  two: generateChart(fingerData, { difficulty: 'hard', config: { fingerDifficulty: 'two' } }),
  standard: generateChart(fingerData, { difficulty: 'hard', config: { fingerDifficulty: 'standard' } }),
  multi: generateChart(fingerData, { difficulty: 'hard', config: { fingerDifficulty: 'multi' } }),
};
for (const [name, result] of Object.entries(fingerCharts)) {
  const fs = result.stats.finger;
  check(fs.maxConcurrent <= fs.limit, `${name}：实测最大手数 ${fs.maxConcurrent} 超过上限 ${fs.limit}`);
  check(
    fs.violations === 0 && fs.forbiddenShapes === 0 && fs.incompleteChords === 0 && fs.holdLaneConflicts === 0,
    `${name}：指法违规应全部为 0，实际 ${JSON.stringify(fs)}`,
  );
}
console.log('DIAG finger charts:',
  Object.entries(fingerCharts).map(([name, result]) =>
    `${name} max=${result.stats.finger.maxConcurrent}/${result.stats.finger.limit} ` +
    `chord=${result.stats.chordGroups} hold=${result.stats.hold} notes=${result.notes.length}`).join(' | '));

// 双指模式随机抽 20 个时间点（确定性取样，覆盖全曲）
for (let i = 0; i < 20; i++) {
  const t = ((i + 0.5) * fingerData.duration) / 20;
  const moment = requiredFingers(fingerCharts.two.notes, t, 1e-3);
  check(moment.fingers <= 2, `双指抽样 t=${t.toFixed(2)}s 需要 ${moment.fingers} 指`);
}

// 有尾判指法占用：按最坏情况延伸到尾判窗口右边界；无尾判仍到 tailTime 为止
const tailHold = mkNote({
  time: 2, lane: 0, type: 'hold', headTime: 2, tailTime: 4, duration: 2,
  color: '#ffffff', accent: true, beat: 0, reason: 'long_note',
}) as HoldNote;
setHoldTailPaddingMs(0);
check(Math.abs(holdFingerEnd(tailHold) - 4) < 1e-9, '无尾判 Hold 指法占用应止于 tailTime');
check(!requiredFingers([tailHold], 4.05).held.includes(0), '无尾判 tailTime 之后不再占用手指');
setHoldTailPaddingMs(80);
check(Math.abs(holdFingerEnd(tailHold) - 4.08) < 1e-9, '有尾判 Hold 指法占用应延到窗口右边界');
check(requiredFingers([tailHold], 4.05).held.includes(0), '有尾判窗口内仍占用手指');
check(!requiredFingers([tailHold], 4.09).held.includes(0), '有尾判窗口结束后不再占用手指');
const withTailHeld = fingerMoments([tailHold]).some((moment) => moment.time === 4.08);
check(withTailHeld, '有尾判应在窗口右边界额外采样指法占用');
setHoldTailPaddingMs(0);

// 合成谱面：三键 Chord / Hold+跨手型 Tap / 四个四键 Chord（全曲上限 3）
const mkFingerNote = (input: Record<string, unknown>): ChartNote => mkNote({
  color: '#ffffff', accent: true, beat: 0, reason: 'strong_beat', ...input,
});
const mkChord = (time: number, id: string, lanes: number[], reason = 'strong_beat'): ChartNote[] =>
  lanes.map((lane) => mkFingerNote({
    time, lane, type: 'chord', chordId: id, chordSize: lanes.length, reason,
  }));
const fingerFixture: ChartNote[] = [
  ...mkChord(1, 'c1', [0, 1, 2]),
  mkFingerNote({ time: 3, lane: 0, type: 'hold', headTime: 3, tailTime: 6, duration: 3, reason: 'long_note' }),
  mkFingerNote({ time: 4, lane: 2, type: 'tap' }), // Hold 1 轨 + Tap 3 轨：跨手型，应删
  mkFingerNote({ time: 5, lane: 1, type: 'tap' }), // Hold 1 轨 + Tap 2 轨：相邻，应保留
  ...[8, 10, 12, 14].flatMap((time) => mkChord(time, `c${time}`, [0, 1, 2, 3], 'climax')),
];
const fingerEnv = { phase: 0, period: 0.5, duration: 20 };
const isChord = (note: ChartNote): note is ChordNote => note.type === 'chord';
// 这组合成用例使用旧 4 轨轨道（lane 0~3），显式指定 laneCount 保留 4 轨配额语义
const cfgTwo = { difficulty: 'two' as const, handShapeConstraint: true, laneCount: 4 as const };
const cfgStandard = { difficulty: 'standard' as const, handShapeConstraint: true, laneCount: 4 as const };
const cfgMulti = { difficulty: 'multi' as const, handShapeConstraint: true, laneCount: 4 as const };

const twoFiltered = applyFingerFilter(fingerFixture, cfgTwo, fingerEnv);
const c1Two = twoFiltered.notes.filter((n): n is ChordNote => isChord(n) && n.chordId === 'c1');
check(c1Two.length === 2 && c1Two.every((n) => n.chordSize === 2),
  '双指应把三键 Chord 原子降级为完整两键');
check(!twoFiltered.notes.some((n) => n.time === 4 && n.lane === 2),
  '双指应删除 Hold 期间跨手型的 Tap');
const twoStats = analyzeFingering(twoFiltered.notes, cfgTwo);
check(twoStats.maxConcurrent <= 2 && twoStats.incompleteChords === 0 && twoStats.forbiddenShapes === 0,
  '双指合成谱面应无缺轨 Chord / 超限组合');

const stdFiltered = applyFingerFilter(fingerFixture, cfgStandard, fingerEnv);
const c1Std = stdFiltered.notes.filter((n): n is ChordNote => isChord(n) && n.chordId === 'c1');
check(c1Std.length === 3 && c1Std.every((n) => n.chordSize === 3),
  '标准档应保留合法三键 Chord');
check(stdFiltered.notes.some((n) => n.time === 5 && n.lane === 1),
  '标准档 Hold 1 轨 + Tap 2 轨（相邻）组合应保留');
check(!stdFiltered.notes.some((n) => n.time === 4 && n.lane === 2),
  '手型白名单对标准档的跨手型双键同样生效');

const multiFiltered = applyFingerFilter(fingerFixture, cfgMulti, fingerEnv);
const quadIds = new Set(
  multiFiltered.notes.filter((n): n is ChordNote => isChord(n) && n.chordSize === 4).map((n) => n.chordId),
);
check(quadIds.size === 3, `多指档四键 Chord 全曲最多 3 次，实际 ${quadIds.size}`);
const multiStats = analyzeFingering(multiFiltered.notes, cfgMulti);
check(multiStats.incompleteChords === 0 && multiStats.violations === 0,
  '多指档应无缺轨 Chord 与超限组合');
console.log('DIAG finger filter:',
  `two triple->${c1Two.length} crossHandTap=${twoFiltered.notes.some((n) => n.time === 4 && n.lane === 2)} | ` +
  `std triple->${c1Std.length} | multi quads=${quadIds.size}`);

// 关闭手型约束后，Hold 1 轨 + Tap 3 轨在双指档也能保留
const noShape = applyFingerFilter(
  fingerFixture,
  { difficulty: 'two', handShapeConstraint: false, laneCount: 4 },
  fingerEnv,
);
check(noShape.notes.some((n) => n.time === 4 && n.lane === 2), '关闭手型约束后跨手型组合应保留');

check(
  FINGER_PRESETS.two.maxConcurrent === 2 && FINGER_PRESETS.standard.maxConcurrent === 3 &&
  FINGER_PRESETS.multi.maxConcurrent === 4 && FINGER_PRESETS.multi.quadMax === 3 &&
  FINGER_PRESETS.standard.triplePer8BarsMax === 2,
  '三档预设的手数上限与配额应符合定义',
);
check(
  FOUR_LANE_WHITELIST.pairs.some((pair) => pair[0] === 0 && pair[1] === 3) &&
  !FOUR_LANE_WHITELIST.pairs.some((pair) => pair[0] === 0 && pair[1] === 2) &&
  FOUR_LANE_WHITELIST.triples.some((triple) => triple.join(',') === '0,1,2') &&
  FOUR_LANE_WHITELIST.quads.length === 1 &&
  FINGER_WHITELIST.quads.some((quad) => quad.join(',') === '2,3,4,5') &&
  whitelistForLaneCount(4).quads.length === 1 &&
  whitelistForLaneCount(6).quads.length > 1,
  '4 轨白名单应允许 1-4 / 1-2-3 / 1-2-3-4，6 轨白名单应覆盖更多手型',
);
check(
  analyzeFingering([mkFingerNote({ time: 1, lane: 0, type: 'tap' })], cfgStandard, 100).sparseWarning,
  '过滤后低于原谱 60% 应给出稀疏提示',
);
check(
  mainSource.includes('rhythm.fingerDifficulty') &&
  mainSource.includes('rhythm.handShapeConstraint') &&
  htmlSource.includes('data-finger="two"') &&
  htmlSource.includes('handShapeToggle') &&
  htmlSource.includes('fingerMaxKeys') &&
  cssSource.includes('.finger-settings') && cssSource.includes('border-radius: 0'),
  '指法设置应有持久化 key、三档按钮、手型开关与无圆角样式',
);

// ---------- 2.95 谱面文件 / 本地谱面库 / 游玩记录 ----------
function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: (key) => void map.delete(key),
  };
}

const fileChart: ChartFile = toChartFile({
  title: '测试曲目',
  result: chart,
  source: 'auto',
  audioFileName: 'song.mp3',
  createdAt: '2026-01-01T00:00:00.000Z',
});
const fileValidation = validateChartFile(fileChart);
check(fileValidation.valid, `导出谱面应通过 v2 校验：${describeIssues(fileValidation.errors)}`);
check(
  fileChart.version === CHART_FORMAT_VERSION && fileChart.meta.bpm === chart.bpm &&
    fileChart.meta.laneCount === chart.config.laneCount,
  '导出应写入 v2 version、BPM 与 laneCount',
);
const settingsChartFile = toChartFile({
  title: '四项设置追溯',
  result: chart,
  judgePreset: 'custom',
  judgeWindows: { perfect: 50, great: 90, good: 130 },
});
check(
  settingsChartFile.meta.judgePreset === 'custom' &&
    settingsChartFile.meta.judgeWindows?.good === 130 &&
    validateChartFile(settingsChartFile).valid &&
    toChartResult(settingsChartFile).judgeWindows?.perfect === 50,
  '导出谱面 meta 应记录 judgePreset / judgeWindows，回读应复现同一窗口',
);
const badWindowsFile = toChartFile({ title: '非法窗口', result: chart });
badWindowsFile.meta.judgePreset = 'custom';
badWindowsFile.meta.judgeWindows = { perfect: 80, great: 90, good: 130 };
check(
  validateChartFile(badWindowsFile).errors.some((issue) => issue.path === 'meta.judgeWindows'),
  '非法 meta.judgeWindows 应被明确拒绝',
);
const badJudgeFile = toChartFile({ title: '非法判定', result: chart });
badJudgeFile.meta.judgePreset = 'loose' as typeof badJudgeFile.meta.judgePreset;
check(
  validateChartFile(badJudgeFile).errors.some((issue) => issue.path === 'meta.judgePreset'),
  '非法 meta.judgePreset 应被明确拒绝',
);
const holdModeFile = toChartFile({
  title: '有尾判谱面',
  result: chart,
  holdMode: 'with-tail',
  tailWindowMs: 100,
});
check(
  holdModeFile.meta.holdMode === 'with-tail' && holdModeFile.meta.tailWindowMs === 100 &&
    validateChartFile(holdModeFile).valid &&
    toChartResult(holdModeFile).holdMode === 'with-tail',
  '导出谱面 meta 应记录 holdMode / tailWindowMs 并回读到运行时',
);
const legacyHoldFile = { ...holdModeFile, meta: { ...holdModeFile.meta } };
delete legacyHoldFile.meta.holdMode;
delete legacyHoldFile.meta.tailWindowMs;
const legacyLoaded = loadChartFile(legacyHoldFile);
check(
  legacyLoaded.chart?.meta.holdMode === 'no-tail' &&
    legacyLoaded.chart?.meta.tailWindowMs === 80 &&
    toChartResult(legacyLoaded.chart).holdMode === 'no-tail',
  '旧谱面缺省应回落到 no-tail / ±80ms',
);
const badHoldModeFile = toChartFile({ title: '非法长条模式', result: chart });
badHoldModeFile.meta.holdMode = 'tail' as typeof badHoldModeFile.meta.holdMode;
check(
  validateChartFile(badHoldModeFile).errors.some((issue) => issue.path === 'meta.holdMode'),
  '非法 meta.holdMode 应被明确拒绝',
);
const exportedChordEntries = fileChart.notes.filter((entry) => entry.type === 'chord');
check(
  exportedChordEntries.length > 0 &&
    exportedChordEntries.every(
      (entry) =>
        entry.type === 'chord' &&
        entry.lanes.length >= 2 &&
        new Set(entry.lanes).size === entry.lanes.length &&
        entry.lanes.every(
          (lane) => Number.isInteger(lane) && lane >= 0 && lane < chart.config.laneCount,
        ),
    ),
  'Chord 应合并为 0-based、不重复的 lanes 条目',
);
check(
  fileChart.notes.filter((entry) => entry.type === 'hold').every(
    (entry) => entry.type === 'hold' && entry.duration > 0,
  ),
  'Hold 必须保存正的 duration',
);

const exportedJson = saveChartFile(fileChart);
const loadedFromJson = loadChartFile(exportedJson);
check(loadedFromJson.chart !== null && loadedFromJson.errors.length === 0,
  `导出 JSON 重新载入应成功：${describeIssues(loadedFromJson.errors)}`);
check(
  loadedFromJson.chart?.meta.title === '测试曲目' &&
    loadedFromJson.chart?.meta.audioFileName === 'song.mp3',
  'meta（含音频文件名提示）应无损往返',
);
const loadedRuntime = toChartResult(loadedFromJson.chart as ChartFile);
check(loadedRuntime.notes.length === chart.notes.length,
  `往返后 note 数应一致：${loadedRuntime.notes.length} vs ${chart.notes.length}`);
check(
  exportedChordEntries.every((entry) => {
    if (entry.type !== 'chord') return false;
    const lanes = loadedRuntime.notes
      .filter((note) => note.type === 'chord' && (note as ChordNote).chordId === entry.id)
      .map((note) => note.lane)
      .sort((a, b) => a - b);
    return lanes.join(',') === [...entry.lanes].sort((a, b) => a - b).join(',');
  }),
  'Chord lanes 往返后应还原到相同轨道',
);
check(loadedRuntime.notes.some((note) => note.id.includes('#')), 'Chord 成员 id 应可稳定派生');
check(
  loadedRuntime.notes.filter((note): note is HoldNote => note.type === 'hold').every(
    (note) => Math.abs(note.tailTime - note.time - note.duration) < 1e-9,
  ),
  'Hold 的 tailTime 应由 time + duration 重建',
);
check(
  chartFileName(fileChart).includes('测试曲目') &&
    chartFileName(fileChart).includes(fileChart.meta.difficulty) &&
    chartFileName(fileChart).endsWith('.json'),
  '导出文件名应包含歌名、难度与 .json 后缀',
);

const mutate = (patch: Record<string, unknown>): unknown => ({ ...fileChart, ...patch });
const badVersion = loadChartFile(mutate({ version: 3 }));
check(
  badVersion.chart === null &&
    badVersion.errors.some((e) => e.code === 'UNSUPPORTED_VERSION' && e.message.includes('version=3')),
  '未来版本应明确提示不兼容而不是按 v2 误读',
);
// 用真正的旧谱面（1-based 4 轨）验证缺 version 的迁移，不能把 v2 谱面去掉版本号冒充
const noVersion = loadChartFile({
  ...fileChart,
  version: undefined,
  notes: [
    { id: 'nv0', time: 0.5, lane: 1, type: 'tap' },
    { id: 'nv1', time: 1, lanes: [2, 3], type: 'chord' },
  ],
});
check(
  noVersion.chart !== null && noVersion.migrations.some((m) => m.includes('v1 → v2')),
  '缺少 version 的旧谱面应按 v1 自动迁移到 v2',
);
const badJson = loadChartFile('{oops');
check(
  badJson.chart === null && badJson.errors.some((e) => e.code === 'INVALID_JSON'),
  '损坏 JSON 应返回解析错误而不是抛异常',
);
const fieldErrors = [
  [validateChartFile(mutate({ notes: [{ id: 'x', time: 1, lane: 9, type: 'tap' }] })), 'INVALID_LANE', '0–5'],
  [validateChartFile(mutate({ notes: [
    { id: 'a', time: 2, lane: 1, type: 'tap' },
    { id: 'b', time: 1, lane: 2, type: 'tap' },
  ] })), 'NOT_SORTED', '升序'],
  [validateChartFile(mutate({ notes: [{ id: 'h', time: 1, lane: 1, type: 'hold', duration: 0 }] })), 'INVALID_DURATION', 'duration'],
  [validateChartFile(mutate({ notes: [{ id: 'c', time: 1, lanes: [1, 1], type: 'chord' }] })), 'DUPLICATE_LANE', '重复轨道'],
  [validateChartFile(mutate({ notes: [
    { id: 'dup', time: 1, lane: 1, type: 'tap' },
    { id: 'dup', time: 2, lane: 2, type: 'tap' },
  ] })), 'DUPLICATE_ID', '重复'],
] as const;
for (const [result, code, hint] of fieldErrors) {
  check(
    !result.valid && result.errors.some((e) => e.code === code && e.message.includes(hint)),
    `字段错误 ${code} 应给出具体提示：${describeIssues(result.errors)}`,
  );
}

// ---- 4 → 6 轨：格式迁移、键位与指法上限 ----
check(LANE_COUNT === 6 && LANE_COUNT_OPTIONS.join(',') === '4,6', '全局轨道常量应为 6 且支持 4/6 两档');
check(
  LEGACY_LANE_TO_SIX.join(',') === '0,1,4,5' &&
    [0, 1, 2, 3].map(migrateLegacyLane).join(',') === '0,1,4,5',
  '旧轨映射应为 0→0 / 1→1 / 2→4 / 3→5',
);
const legacyChart = {
  version: 1,
  meta: { ...fileChart.meta, laneCount: undefined },
  notes: [
    { id: 'l0', time: 0.5, lane: 1, type: 'tap' },
    { id: 'l1', time: 1, lane: 2, type: 'tap' },
    { id: 'l2', time: 1.5, lanes: [3, 4], type: 'chord' },
  ],
};
const migrated = loadChartFile(legacyChart);
check(
  migrated.chart !== null &&
    migrated.chart.version === 2 &&
    migrated.chart.meta.laneCount === 6 &&
    migrated.chart.meta.migrated === true &&
    migrated.migrations.some((m) => m.includes('migrated')),
  'v1 谱面应迁移为 v2/6 轨并标记 migrated',
);
check(
  migrated.chart?.notes.map((n) => n.type === 'chord' ? n.lanes.join(',') : n.lane).join('|') ===
    '0|1|4,5',
  '迁移后 lane 应按均匀分布映射到 0/1/4/5',
);
const migratedResult = toChartResult(migrated.chart!);
check(
  migratedResult.config.laneCount === 6 && migratedResult.notes.every((n) => n.lane >= 0 && n.lane < 6),
  '迁移后的谱面应在 6 轨范围内可游玩',
);
check(
  resolveLaneKeys(6, ['KeyD', 'KeyF', 'KeyG', 'KeyJ', 'KeyK', 'KeyL']).join(',') ===
    DEFAULT_LANE_KEYS[6].join(',') &&
  resolveLaneKeys(6, ['KeyD', 'KeyD', 'KeyG']).filter((key, i, arr) => arr.indexOf(key) === i).length === 6,
  '键位自定义应补齐缺项并消除重复键',
);
writeLaneKeys(DEFAULT_LANE_KEYS[6]);
check(readLaneKeys(6).join(',') === DEFAULT_LANE_KEYS[6].join(','), '键位应从 localStorage 持久化恢复');
check(
  getFingerPreset('two', 6).maxConcurrent === 2 &&
    getFingerPreset('two', 6).maxChordSize === 2 &&
    getFingerPreset('standard', 6).maxConcurrent === 3 &&
    getFingerPreset('standard', 6).triplePer8BarsMax === 2 &&
    getFingerPreset('multi', 6).maxConcurrent === 5 &&
    getFingerPreset('multi', 6).quadPer4BarsMax === 1 &&
    (getFingerPreset('multi', 6).quintPerSongMax ?? 0) >= 1,
  '6 轨指法上限应为 2/3/5，且三/四/五键 Chord 有独立配额',
);
check(
  !isAllowedShape([0, 2], FINGER_PRESETS.two, true, whitelistForLaneCount(6)) &&
    isAllowedShape([0, 5], FINGER_PRESETS.two, true, whitelistForLaneCount(6)) &&
    isAllowedShape([0, 1, 2], FINGER_PRESETS.multi, true, whitelistForLaneCount(6)) &&
    !isAllowedShape([0, 2, 4], FINGER_PRESETS.multi, true, whitelistForLaneCount(6)) &&
    !isAllowedShape([0, 1, 2, 3, 4, 5], FINGER_PRESETS.multi, true, whitelistForLaneCount(6)),
  '6 轨手型白名单应禁跨指与六键组合',
);
const sixLaneChart = generateChart(analysis, { difficulty: 'hard', laneCount: 6 });
check(
  sixLaneChart.config.laneCount === 6 &&
    sixLaneChart.notes.every((n) => n.lane >= 0 && n.lane < 6) &&
    (sixLaneChart.stats.finger.maxConcurrent ?? 0) <= 5,
  '6 轨生成结果应全部落在 0–5 且指法不越界',
);
const fourLaneChart = generateChart(analysis, { difficulty: 'normal', laneCount: 4 });
check(
  fourLaneChart.config.laneCount === 4 &&
    fourLaneChart.notes.every((n) => n.lane >= 0 && n.lane < 4),
  '4 轨模式应保留旧范围 0–3',
);
const sixStage = createStageStub(6);
const sixRenderer = new RhythmRenderer(sixStage.stage as unknown as HTMLElement);
sixRenderer.loadChart([
  mkNote({ id: 'lane5', time: 1, lane: 5, color: '#9fd6d0', accent: false, beat: 0, type: 'tap' }),
]);
check(
  sixRenderer.laneCount === 6 && sixStage.lanes.length === 6,
  '渲染器应按 DOM 中的 6 条轨道初始化',
);
const fourStage = createStageStub(4);
const switchingRenderer = new RhythmRenderer(fourStage.stage as unknown as HTMLElement);
check(switchingRenderer.laneCount === 4, '渲染器应支持 4 轨初始化');
const extraLane = makeElement('div');
extraLane.className = 'lane';
fourStage.stage.appendChild(extraLane);
switchingRenderer.refreshLanes();
check(switchingRenderer.laneCount === 5, 'refreshLanes 应反映轨道 DOM 的实时变化');

// note 必须在 now >= note.time - approachTime 时才创建，且创建即带正确 y 并逐帧更新
const timingStage = createStageStub(4);
const timingRenderer = new RhythmRenderer(timingStage.stage as unknown as HTMLElement);
timingRenderer.setApproachTime(1);
timingRenderer.loadChart([
  mkNote({ id: 'spawn', time: 2, lane: 0, color: '#8ad8e8', accent: false, beat: 0, type: 'tap' }),
]);
timingRenderer.update(0.5);
check(timingStage.lanes[0].querySelector('.note') === null,
  'note.time - 1.5s 时不应提前创建 note DOM');
timingRenderer.update(1);
const bornNote = timingStage.lanes[0].querySelector('.note');
check(bornNote !== null && bornNote.style.visibility !== 'hidden',
  '到达 note.time - approachTime 时应创建可见 note');
const parseY = (element: ReturnType<typeof makeElement> | null): number => {
  const match = /translate3d\(0,\s*([-\d.]+)px/.exec(String(element?.style.transform ?? ''));
  return match ? Number(match[1]) : Number.NaN;
};
const bornY = parseY(bornNote);
timingRenderer.update(1.5);
const laterY = parseY(timingStage.lanes[0].querySelector('.note'));
check(Number.isFinite(bornY) && bornY < 0 && laterY > bornY,
  `note 初始 y 应在屏幕上方且逐帧下移，实际 ${bornY} → ${laterY}`);
check(timingRenderer.hit(0, 2)?.grade === 'PERFECT', 'note 可见与判定仍使用同一时间轴');

// 4 轨下 lane 4/5 必须被丢弃；切换轨道数必须清空旧 note 池和判定状态但保留流速
const outOfRangeStage = createStageStub(4);
const outOfRangeRenderer = new RhythmRenderer(outOfRangeStage.stage as unknown as HTMLElement);
outOfRangeRenderer.loadChart([
  mkNote({ id: 'bad-lane', time: 2, lane: 5, color: '#9fd6d0', accent: false, beat: 0, type: 'tap' }),
]);
outOfRangeRenderer.update(1.5);
check(outOfRangeStage.lanes.every((lane) => lane.querySelector('.note') === null),
  '4 轨模式应丢弃 lane 4/5 的越界 note');
timingRenderer.setApproachTime(0.6);
timingRenderer.resetForLaneCount();
check(timingRenderer.getApproachTime() === 0.6 &&
  timingStage.lanes.every((lane) => lane.querySelector('.note') === null) &&
  timingRenderer.hit(0, 2) === null,
  '切换轨数应清空 note 与判定状态，但保留玩家流速设置');

const libraryStore = memoryStorage();
check(CHART_STORAGE_KEY === 'rhythm.charts' && RECORD_STORAGE_KEY === 'rhythm.records', 'localStorage key 应为 rhythm.charts / rhythm.records');
for (let i = 0; i < 25; i++) {
  saveChartToLibrary(
    {
      ...fileChart,
      meta: { ...fileChart.meta, createdAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() },
    },
    libraryStore,
  );
}
const libraryAfterRefresh = readChartLibrary(libraryStore); // 重新读取模拟刷新页面
check(libraryAfterRefresh.charts.length === MAX_STORED_CHARTS && MAX_STORED_CHARTS === 20,
  '谱面库应保留最近 20 份并淘汰最旧');
check(readStoredChart(libraryAfterRefresh.charts[0].id, libraryStore) !== null,
  '刷新后应能从我的谱面加载完整谱面');
const removedId = libraryAfterRefresh.charts[0].id;
check(deleteStoredChart(removedId, libraryStore).charts.length === MAX_STORED_CHARTS - 1,
  '删除谱面应从库中移除');

const recordStore = memoryStorage();
const sampleCounts = { perfect: 10, great: 0, good: 0, miss: 0 };
for (let i = 0; i < 12; i++) {
  appendRecord({
    chartTitle: '测试曲目',
    difficulty: 'Normal',
    bpm: 120,
    score: 0.9 + i / 1000,
    accuracy: 0.9 + i / 1000,
    rank: 'A',
    maxCombo: 20 + i,
    counts: sampleCounts,
    playedAt: new Date(Date.UTC(2026, 1, 1 + i)).toISOString(),
  }, recordStore);
}
appendRecord({
  chartTitle: '另一首', difficulty: 'Hard', bpm: 150, score: 0.8, accuracy: 0.8, rank: 'B',
  maxCombo: 12, counts: sampleCounts, playedAt: '2026-02-20T00:00:00.000Z',
}, recordStore);
const storedRecords = readRecords(recordStore);
check(storedRecords.length === MAX_RECORDS_PER_CHART + 1,
  `同一谱面最多保留 ${MAX_RECORDS_PER_CHART} 次记录`);
check(Date.parse(storedRecords[0].playedAt) >= Date.parse(storedRecords[1].playedAt),
  '记录应按游玩时间倒序');
check(filterRecords(storedRecords, '测试曲目').length === MAX_RECORDS_PER_CHART &&
  filterRecords(storedRecords, '不存在').length === 0, '记录页应支持按歌名筛选');
const grouped = groupRecords(storedRecords);
check(grouped.length === 2 && grouped.every((group) => group.records.length <= MAX_RECORDS_PER_CHART),
  '记录页应按谱面分组且每组不超过 10 次');
const best = bestRecord(grouped[0].records);
check(best !== null && best.accuracy === Math.max(...grouped[0].records.map((item) => item.accuracy)),
  '最佳成绩应取最高准确率');
appendRecord({
  chartTitle: '测试曲目', difficulty: 'Normal', bpm: 120, score: 0.7, accuracy: 0.7,
  rank: 'SSS', maxCombo: 20, counts: sampleCounts, playedAt: '2026-03-01T00:00:00.000Z',
  perfectCombo: true, rankReason: 'SSS: Perfect Combo',
}, recordStore);
const rankFirst = groupRecords(readRecords(recordStore)).find((group) => group.title === '测试曲目');
check(rankFirst !== undefined && rankFirst.best.rank === 'SSS' && rankFirst.best.accuracy === 0.7,
  '最佳成绩应先比 Rank 优先级，再比准确率');
appendRecord({
  chartTitle: '测试曲目', difficulty: 'Normal', bpm: 120, score: 1, accuracy: 1,
  rank: 'SSS', maxCombo: 30, counts: sampleCounts, playedAt: '2026-03-02T00:00:00.000Z',
  perfectCombo: true, source: 'auto',
}, recordStore);
const afterAuto = groupRecords(readRecords(recordStore)).find((group) => group.title === '测试曲目');
check(afterAuto !== undefined && afterAuto.best.accuracy === 0.7 && afterAuto.best.source !== 'auto',
  '全程 Auto 局不参与最佳成绩');
const autoOnly = groupRecords(readRecords(recordStore).filter((item) => item.source === 'auto'));
check(autoOnly.length === 1 && autoOnly[0].bestIsAuto === true,
  '仅 Auto 观看记录不产生 BEST');
clearRecords(recordStore);
check(readRecords(recordStore).length === 0, '清空记录后应为空');

check(
  htmlSource.includes('id="saveChartBtn"') &&
    htmlSource.includes('id="libraryOverlay"') &&
    htmlSource.includes('id="audioPrompt"') &&
    htmlSource.includes('id="chartAudioInput"') &&
    htmlSource.includes('id="clearConfirmYes"'),
  '保存 / 谱面库 / 记录页 / 音频关联提示应有对应 DOM',
);
check(
  mainSource.includes('handleChartFile(') && mainSource.includes('appendRecord({') &&
    mainSource.includes('handleSaveChart') && mainSource.includes('sessionAudioByChart'),
  '主流程应接线谱面读取、保存、记录写入与会话音频关联',
);
check(cssSource.includes('.library-card') && cssSource.includes('.audio-prompt'),
  '谱面库与音频提示应复用玻璃样式而不是另起一套 UI');

// 难度 UI：四档并列 + 判定预设提示 + 复用缓存重生成（不重新分析）
check(
  htmlSource.includes('data-chart-difficulty="easy"') &&
  htmlSource.includes('data-chart-difficulty="normal"') &&
  htmlSource.includes('data-chart-difficulty="hard"') &&
  htmlSource.includes('data-chart-difficulty="expert"') &&
  htmlSource.includes('id="chartDifficultyHint"') &&
  htmlSource.includes('id="judgePresetHint"') &&
  htmlSource.includes('<option value="custom">自定义</option>') &&
  htmlSource.includes('id="judgePerfect"') &&
  htmlSource.includes('id="judgeGreat"') &&
  htmlSource.includes('id="judgeGood"') &&
  htmlSource.includes('id="judgeWindowValue"') &&
  htmlSource.includes('data-gen-judge="custom"'),
  '五档难度按钮与宽松/标准/严格/自定义判定选项应全部可见',
);
check(
  !mainSource.includes('if (!judgeOverridden)') &&
  mainSource.includes('applyJudgeMode(preset.judgeMode, { manual: false })') &&
  mainSource.includes('chart.judgeWindows != null') &&
  mainSource.includes('已使用当前判定设置') &&
  mainSource.includes('判定被用户覆盖'),
  '难度只写推荐判定，旧谱无窗口提示当前设置，覆盖只进调试日志',
);
check(
  mainSource.includes('function setChartDifficulty(') &&
  mainSource.includes('function regenerateFromAnalysis(') &&
  mainSource.includes('function buildChartFromAnalysis(') &&
  mainSource.includes('if (options.regenerate !== false && generatedFromAnalysis) regenerateFromAnalysis()'),
  '切换难度应复用缓存特征重生成，不应重新分析音频',
);
check(cssSource.includes('.chart-difficulty-option.active') &&
  cssSource.includes('.chart-difficulty-settings'),
  '难度三档按钮应复用玻璃样式并有选中态');

// ---------- 3. 播放计时：暂停 / 继续 ----------
fakeClock.time = 0;
const timingPlayer = new AudioPlayer();
timingPlayer.load(audio);
timingPlayer.play();
fakeClock.time = 0.5;
timingPlayer.pause();
const pausedAt = timingPlayer.currentTime;
fakeClock.time = 2.5;
check(Math.abs(timingPlayer.currentTime - pausedAt) < 1e-6, '暂停期间播放位置不应变化');
timingPlayer.play();
check(Math.abs(timingPlayer.currentTime - pausedAt) < 1e-6, '继续播放应从暂停点恢复');
timingPlayer.stop();
check(timingPlayer.currentTime === 0, '重开应回到 0 秒');

// ---------- 4. 模拟播放 + 下落渲染 + 命中 ----------
fakeClock.time = 0;
const player = new AudioPlayer();
player.load(audio);
player.setVolume(0.75);

const { stage, lanes } = createStageStub(chart.config.laneCount);
const renderer = new RhythmRenderer(stage as unknown as HTMLElement);
renderer.loadChart(notes);

let noteIndex = 0;
let sawFallingNote = false;
let sawEffect = false;
let maxMountedNotes = 0;
let sawHiddenNote = false;
let sawBadTransform = false;
let sawBadSparkCount = false;
const step = 1 / 120;

player.play();
check(player.isPlaying, '播放应成功启动');

for (let t = 0; t <= audio.duration + 0.5; t += step) {
  fakeClock.time = t;
  player.tick();
  const now = player.currentTime;
  renderer.update(now);

  // 命中后的 note 会闪白 360ms 再移除；在 Node 同步循环里定时器不会触发，
  // 因此这里只统计尚未被判定的 note，与浏览器实际同屏数量一致。
  const mounted = lanes
    .flatMap((lane) => lane.children.filter((child) => child.className.startsWith('note')))
    .filter(
      (child) =>
        !child.className.includes('is-flash') &&
        !child.className.includes('is-perfect') &&
        !child.className.includes('is-good') &&
        !child.className.includes('is-miss'),
    );
  if (mounted.length > 0) sawFallingNote = true;
  maxMountedNotes = Math.max(maxMountedNotes, mounted.length);
  for (const element of mounted) {
    if (typeof element.style.transform !== 'string' || !element.style.transform.startsWith('translate3d')) {
      sawBadTransform = true;
    }
    if (element.style.visibility === 'hidden') sawHiddenNote = true;
  }
  for (const burst of lanes.flatMap((lane) => lane.children.filter((child) => child.className.includes('burst')))) {
    if (burst.children.length < 3 || burst.children.length > 6) sawBadSparkCount = true;
  }
  if (
    lanes.some((lane) =>
      lane.children.some(
        (child) => child.className.includes('burst') || child.className.includes('grade-float'),
      ),
    )
  ) {
    sawEffect = true;
  }

  while (noteIndex < notes.length && notes[noteIndex].time <= now + step / 2) {
    const result = renderer.hit(notes[noteIndex].lane, now);
    check(result !== null, `第 ${noteIndex + 1} 个 note 未能命中（t=${now.toFixed(3)}）`);
    noteIndex++;
  }

  if (!player.isPlaying) break;
}

check(sawFallingNote, '下落 note 元素应出现在轨道中');
check(sawEffect, '命中特效应出现在轨道中');
check(!sawBadTransform, 'note 位置应始终用 translate3d 更新');
check(sawHiddenNote, '超出可视窗口的 note 应被隐藏');
check(maxMountedNotes <= 40, `同屏挂载的 note 元素过多：${maxMountedNotes}`);
check(!sawBadSparkCount, '命中光点数量应在 3–6 个之间');
check(renderer.stats.perfect === notes.length, `Perfect 数应等于 note 数：${renderer.stats.perfect}/${notes.length}`);
check(renderer.stats.miss === 0, `不应有 Miss，实际 ${renderer.stats.miss}`);
check(!warnings.some((line) => line.includes('方向反转')), '控制台不应出现 Hold 方向反转警告');
check(!warnings.some((line) => line.includes('duration <= 0')), '控制台不应出现 duration <= 0 警告');
check(renderer.getDebugState(player.currentTime).directionReversals === 0,
  '完整播放后方向反转计数应为 0');

// ---------- 封面读取：ID3 APIC → Blob URL、兜底、释放、低频呼吸 ----------
check(normalizeMime('image/jpeg') === 'image/jpeg', 'JPEG MIME 应归一化');
check(normalizeMime('JPG') === 'image/jpeg', 'APIC 的 JPG 格式应映射为 image/jpeg');
check(normalizeMime('image/tiff') === null, '不支持的图片格式应返回 null');
check(
  Array.from(pictureToBytes({ data: [0xff, 0xd8, 0xff] }) ?? []).join(',') === '255,216,255',
  'number[] 形式的 APIC 数据应转成字节数组',
);
check(pictureToBytes(undefined) === null, '缺少 picture 帧时应返回 null');

const coverFile = { name: 'song.mp3', type: 'audio/mpeg', size: 42 } as File;
const withApic = await readEmbeddedCover(coverFile, (_file, callbacks: TagCallbacks) => {
  callbacks.onSuccess({ tags: { picture: { data: [0xff, 0xd8, 0xff], format: 'image/jpeg' } } });
});
check(withApic.artwork?.source === 'id3', '带 APIC 的 MP3 应标记为 id3 来源');
check(withApic.artwork?.mime === 'image/jpeg', '封面 MIME 应为 image/jpeg');
check(withApic.artwork?.byteLength === 3, '封面字节数应正确记录');
const apicUrl = withApic.artwork?.url ?? '';
check(createdCoverUrls.includes(apicUrl), '自动读取的封面应创建 Blob URL');

const noApic = await readEmbeddedCover(coverFile, (_file, callbacks) => {
  callbacks.onSuccess({ tags: {} });
});
check(noApic.artwork === null && noApic.reason === 'no-apic-frame', '无 APIC 帧应静默兜底');
const badFormat = await readEmbeddedCover(coverFile, (_file, callbacks) => {
  callbacks.onSuccess({ tags: { picture: { data: [1, 2], format: 'image/tiff' } } });
});
check(
  badFormat.artwork === null && badFormat.reason === 'unsupported-artwork-format',
  '不支持的图片格式应静默兜底',
);
const tagFailed = await readEmbeddedCover(coverFile, (_file, callbacks) => {
  callbacks.onError({ type: 'error', info: 'broken mp3' });
});
check(
  tagFailed.artwork === null && tagFailed.reason?.startsWith('tag-read-failed') === true,
  '标签读取失败应静默兜底且不 reject',
);
const tagThrew = await readEmbeddedCover(coverFile, () => {
  throw new Error('reader crashed');
});
check(
  tagThrew.artwork === null && tagThrew.reason?.startsWith('tag-read-threw') === true,
  'reader 抛错也应兜底',
);

const manualCover = makeManualCover({ name: 'cover.png', type: 'image/png', size: 99 } as File);
check(manualCover?.source === 'manual' && manualCover.mime === 'image/png', '手动封面应覆盖自动结果');
check(
  makeManualCover({ name: 'cover.tiff', type: 'image/tiff', size: 10 } as File) === null,
  '手动封面格式不支持时应返回 null',
);
releaseCoverUrl(apicUrl);
check(revokedCoverUrls.includes(apicUrl), '切歌释放旧封面 URL 应调用 revokeObjectURL');

const breathPlayer = new AudioPlayer();
breathPlayer.load(audio);
check(breathPlayer.lowFrequencyEnergy() === 0, '未播放时低频能量应为 0');
breathPlayer.play();
fakeAnalyser.lowEnergy = 0.6;
check(
  Math.abs(breathPlayer.lowFrequencyEnergy() - 0.6) < 1e-6,
  '播放时应从 Analyser 取到低频能量',
);
breathPlayer.pause();
check(breathPlayer.lowFrequencyEnergy() === 0, '暂停后低频能量应归零，背景停止呼吸');
fakeAnalyser.lowEnergy = 0;
breathPlayer.stop();

console.log(
  JSON.stringify(
    {
      audio: { bpmExpected: 120, duration: Number(audio.duration.toFixed(2)) },
      analysis: {
        bpm: analysis.bpm,
        confidence: Number(analysis.confidence.toFixed(3)),
        onsets: analysis.onsets.length,
      },
      chart: {
        notes: notes.length,
        tap: chart.stats.tap,
        hold: chart.stats.hold,
        holdRatio: Number(chart.stats.holdRatio.toFixed(3)),
        holdDistribution: chart.stats.holdDistribution,
        longChartDistribution: dist,
        longChartHolds: longChart.stats.hold,
        chordGroups: chart.stats.chordGroups,
        chordRatio: Number(chart.stats.chordRatio.toFixed(3)),
        chordPerBarMax: chart.stats.chordPerBarMax,
        steadyHold: steadyChart.stats.hold,
        steadyChordGroups: steadyChart.stats.chordGroups,
        violations: validation,
        sparseFilledNotes: sparse.notes.length,
        minGap: Number(minGap.toFixed(3)),
        maxPerBar,
        laneCounts,
        reproducible: true,
      },
      speed: {
        defaultApproachTime: DEFAULT_APPROACH_TIME,
        multiplier14ApproachTime: Number(multiplierToApproachTime(1.4).toFixed(3)),
        clampLow: multiplierToApproachTime(3),
        clampHigh: multiplierToApproachTime(0.5),
        liveGeometrySynced: true,
        judgementUnaffected: true,
        storageKey: 'rhythm.approachTime',
      },
      calibration: {
        bpm: METRONOME_BPM,
        beats: TOTAL_BEATS,
        countInBeats: COUNT_IN_BEATS,
        invalidDeltaRejected: filtered.rejected,
        medianOffsetMs: measured,
        storageKey: 'rhythm.judgeOffsetMs',
        latePressCompensated: true,
        earlyPressCompensated: true,
      },
      holdAtomic: {
        noHold: noHoldChart.stats.hold,
        fewHold: fewHoldChart.stats.hold,
        chordHoldNotes: chordHoldChart.stats.hold,
        chordHoldGroups: chordHoldChart.stats.chordGroups,
        orphanTails: 0,
        invalidHolds: 0,
      },
      combo: {
        defaultTickInterval: DEFAULT_COMBO_TICK_INTERVAL,
        defaultTailGraceMs: DEFAULT_TAIL_GRACE_MS,
        tenTaps: tapTracker.maxCombo,
        missResetCombo: tapTracker.combo,
        chordAddsTwo: chordTracker.combo,
        hold35sNoTailCombo: noTailCombo.tracker.combo,
        holdTicks: noTailCombo.changes.filter((c) => c.kind === 'tick').length,
        hold05sTickCombo: fastTickCombo.tracker.combo,
        fullModeTimeoutBreaks: timeoutCombo.tracker.combo === 0,
        fullModeEarlyReleaseBreaks: earlyCombo.tracker.combo === 0,
        fullModeGraceKeepsCombo: graceCombo.tracker.combo,
        doubleHoldCombo: doubleTracker.combo,
        displayAnimationsVerified: true,
      },
      chartDifficulty: {
        params: Object.fromEntries(
          (['easy', 'normal', 'hard', 'expert'] as const).map((key) => [key, {
            minGapMs: DIFFICULTY_CONFIG[key].chart.minGapMs,
            maxPerBar: DIFFICULTY_CONFIG[key].chart.maxPerBar,
            holdRatio: [DIFFICULTY_CONFIG[key].chart.holdRatioMin, DIFFICULTY_CONFIG[key].chart.holdRatioMax],
            chordWindowBars: DIFFICULTY_CONFIG[key].chart.chordWindowBars,
            judgeMode: DIFFICULTY_CONFIG[key].judgeMode,
          }]),
        ),
        tiers: Object.fromEntries(
          (['easy', 'normal', 'hard', 'expert'] as const).map((key) => [key, {
            notes: tiers[key].notes.length,
            holdRatio: Number(tiers[key].stats.holdRatio.toFixed(3)),
            chordRatio: Number(tiers[key].stats.chordRatio.toFixed(3)),
            barMax: tiers[key].stats.barDensityMax,
            maxFingers: tiers[key].stats.finger.maxConcurrent,
            violations: tiers[key].stats.chordWindowViolations + tiers[key].stats.minGapViolations +
              tiers[key].stats.sameLaneChordConflicts + tiers[key].stats.holdOverlapConflicts +
              tiers[key].stats.finger.violations + tiers[key].stats.finger.forbiddenShapes +
              tiers[key].stats.finger.incompleteChords + tiers[key].stats.finger.holdLaneConflicts,
          }]),
        ),
        expertStats: tiers.expert.stats.expert
          ? {
              quadChordRatio: Number(tiers.expert.stats.expert.quadChordRatio.toFixed(3)),
              crossShapeCount: tiers.expert.stats.expert.crossShapeCount,
              crossShapeBySection: tiers.expert.stats.expert.crossShapeBySection,
              fullBarPairs: tiers.expert.stats.expert.fullBarPairs,
              sectionDensity: Object.fromEntries(
                Object.entries(tiers.expert.stats.expert.sectionDensity)
                  .map(([section, density]) => [section, Number(density.toFixed(2))]),
              ),
            }
          : null,
        strongBeatOverlap: Number((sharedSlots / easySlots.size).toFixed(3)),
      },
      sectionAnalysis: {
        silentIntro: {
          firstNote: Number((silentIntro.notes[0]?.time ?? NaN).toFixed(3)),
          notesInSilence: silentStats.notesInSilence,
          silenceRegions: silentStats.silence.regions.map((region) => region.reason),
        },
        sections: sectionStats.sections.map((section) => ({
          label: section.label,
          bars: section.bars,
          startTime: Number(section.startTime.toFixed(2)),
          endTime: Number(section.endTime.toFixed(2)),
          avgEnergy: Number(section.avgEnergy.toFixed(3)),
          avgDensity: Number(section.avgDensity.toFixed(2)),
        })),
        breakdown: sectionStats.breakdown.map((item) => ({
          label: item.label,
          target: Number(item.targetDensity.toFixed(2)),
          actual: Number(item.actualDensity.toFixed(2)),
          tap: item.tap,
          hold: item.hold,
          chord: item.chord,
          droppedCandidates: item.droppedCandidates,
          deviation: Number(item.deviation.toFixed(2)),
        })),
      },
      result: {
        defaultMode: DEFAULT_JUDGE_MODE,
        standardWindowMs: {
          perfect: standardWindow.perfect * 1000,
          great: standardWindow.great * 1000,
          good: standardWindow.good * 1000,
        },
        gradeCounts: {
          perfect: gradeRenderer.stats.perfect,
          great: gradeRenderer.stats.great,
          good: gradeRenderer.stats.good,
        },
        offsetCompensatedDeltaMs: Number((offsetHit?.deltaMs ?? NaN).toFixed(3)),
        allPerfect: { rank: fullPerfect.rank, accuracy: fullPerfect.accuracy, score: fullPerfect.score },
        allMiss: { rank: fullMiss.rank, misses: fullMiss.counts.miss },
        fivePerfectFiveGreat: { rank: mixed.rank, accuracy: mixed.accuracy, score: mixed.score },
        tailMiss: { misses: tailSnapshot.counts.miss, accuracy: tailSnapshot.accuracy },
        noCoverFallbackVerified: true,
      },
      finger: {
        presets: Object.fromEntries(
          Object.entries(FINGER_PRESETS).map(([key, preset]) => [key, preset.maxConcurrent]),
        ),
        two: {
          maxConcurrent: fingerCharts.two.stats.finger.maxConcurrent,
          limit: fingerCharts.two.stats.finger.limit,
          chordGroups: fingerCharts.two.stats.chordGroups,
          hold: fingerCharts.two.stats.hold,
          notes: fingerCharts.two.notes.length,
          samplesChecked: 20,
        },
        standard: {
          maxConcurrent: fingerCharts.standard.stats.finger.maxConcurrent,
          limit: fingerCharts.standard.stats.finger.limit,
          chordGroups: fingerCharts.standard.stats.chordGroups,
          hold: fingerCharts.standard.stats.hold,
          notes: fingerCharts.standard.notes.length,
        },
        multi: {
          maxConcurrent: fingerCharts.multi.stats.finger.maxConcurrent,
          limit: fingerCharts.multi.stats.finger.limit,
          chordGroups: fingerCharts.multi.stats.chordGroups,
          hold: fingerCharts.multi.stats.hold,
          notes: fingerCharts.multi.notes.length,
          quadsInFixture: quadIds.size,
        },
        violations: Object.values(fingerCharts).reduce(
          (sum, result) => sum + result.stats.finger.violations +
            result.stats.finger.forbiddenShapes + result.stats.finger.incompleteChords +
            result.stats.finger.holdLaneConflicts,
          0,
        ),
        storageKeys: ['rhythm.fingerDifficulty', 'rhythm.handShapeConstraint'],
      },
      library: {
        formatVersion: fileChart.version,
        exportedNotes: fileChart.notes.length,
        chordEntries: exportedChordEntries.length,
        roundTripNotes: loadedRuntime.notes.length,
        errorCodes: fieldErrors.map((entry) => entry[1]),
        storageKeys: [CHART_STORAGE_KEY, RECORD_STORAGE_KEY],
        storedChartsAfterRefresh: libraryAfterRefresh.charts.length,
        recordsPerChart: storedRecords.filter((item) => item.chartTitle === '测试曲目').length,
        audioPromptVerified: true,
      },
      judgeState: {
        noTailEarlyReleaseNoMiss: true,
        duplicateJudgementBlocked: true,
        anomaliesDetected: holdDebug.anomalies,
        tailOnlyInFullMode: true,
        debugRecentMax5: true,
      },
      playback: {
        perfect: renderer.stats.perfect,
        good: renderer.stats.good,
        miss: renderer.stats.miss,
        fallingRendered: sawFallingNote,
        hitEffectsRendered: sawEffect,
        maxMountedNotes,
        offscreenNotesHidden: sawHiddenNote,
        inputsBuffered: judgeRenderer.stats.inputs + nearRenderer.stats.inputs,
        nearHighlight: true,
        noScaleNearLine: true,
        holdHeadBelowTail: true,
        holdDirectionReversals: 0,
        judgeLineCentered: true,
        tapPopOnPress: true,
        missWeakFeedback: true,
      },
      cover: {
        apicMime: withApic.artwork?.mime ?? null,
        apicSource: withApic.artwork?.source ?? null,
        apicBytes: withApic.artwork?.byteLength ?? 0,
        blobUrlCreated: createdCoverUrls.includes(apicUrl),
        fallbackReasons: [
          noApic.reason,
          badFormat.reason,
          tagFailed.reason?.split(':')[0],
          tagThrew.reason?.split(':')[0],
        ],
        manualSource: manualCover?.source ?? null,
        releasedUrls: revokedCoverUrls.length,
        lowFrequencyEnergy: 0.6,
        pausedEnergy: 0,
        cssVariables: ['--glass-bg-alpha', '--glass-blur', '--bg-dim'],
        storageKey: 'rhythm.coverBreath',
      },
    },
    null,
    2,
  ),
);
console.log('✅ 端到端验证通过：音频分析 → 谱面生成 → 播放 → 下落 → 命中');
