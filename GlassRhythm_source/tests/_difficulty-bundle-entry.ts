/** 云端独立生成 bundle 入口：与页面里的 window.__GlassDifficultyV2 导出保持一致。 */
import {
  DIFFICULTY_PRESETS,
  generateChart as generateChartRaw,
  resolveChartConfig,
  validateChart,
} from '../src/chart';
import { toChartResult, loadChart as loadChartFile, toChartFile } from '../src/chartIO';
import {
  DIFFICULTY_CONFIG,
  MASTER_RULES,
  NPM_CONFIG,
  capFingerDifficulty,
  formatDifficultyStats,
  normalizeDifficulty,
  setNpmDebug,
} from '../src/difficulty';
import {
  EXPERT_FINGER_WHITELIST,
  FINGER_PRESETS,
  FOUR_LANE_WHITELIST,
  FINGER_WHITELIST,
  analyzeFingering,
  enforceFingerGate,
  getFingerPreset,
  requiredFingers,
  scanFingerConflicts,
  setHoldTailPaddingMs,
  whitelistForLaneCount,
} from '../src/fingering';
import { describeCombination } from '../src/genSettings';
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
} from '../src/lanes';
import {
  JUDGE_WINDOW_PRESETS,
  classifyJudgement,
} from '../src/renderer';
import {
  DENSITY_BASE_RANGES,
  DENSITY_SWING,
  SECTION_CONFIG,
  STRENGTH_CONFIG,
  STRENGTH_WEIGHTS,
  VOCAL_CONFIG,
  allocateNpmBarTargets,
  analyzeSilence,
  buildSectionPlan,
  buildSectionStats,
  computeNpmStats,
  formatNpmStats,
  formatSectionStats,
  formatStrengthCurves,
  isTimeAllowed,
  setStrengthCorrection,
} from '../src/sections';

type WindowWithLaneCount = Window & { __glassLaneCount?: number };

const generateChart = (data: Parameters<typeof generateChartRaw>[0], options: Parameters<typeof generateChartRaw>[1] = {}) => {
  const w = window as WindowWithLaneCount;
  const laneCount = normalizeLaneCount(w.__glassLaneCount ?? options.laneCount ?? options.config?.laneCount ?? LANE_COUNT);
  return generateChartRaw(data, {
    ...options,
    laneCount,
    config: { ...options.config ?? {}, laneCount },
  });
};

(window as unknown as Record<string, unknown>).__GlassDifficultyV2 = {
  generateChart,
  resolveChartConfig,
  validateChart,
  DIFFICULTY_CONFIG,
  DIFFICULTY_PRESETS,
  MASTER_RULES,
  NPM_CONFIG,
  normalizeDifficulty,
  capFingerDifficulty,
  describeCombination,
  formatDifficultyStats,
  JUDGE_WINDOW_PRESETS,
  classifyJudgement,
  FINGER_PRESETS,
  FINGER_WHITELIST,
  EXPERT_FINGER_WHITELIST,
  SECTION_CONFIG,
  analyzeSilence,
  buildSectionPlan,
  buildSectionStats,
  formatSectionStats,
  isTimeAllowed,
  LANE_COUNT,
  LANE_COUNT_OPTIONS,
  laneKeyLabel,
  normalizeLaneCount,
  readLaneCount,
  readLaneKeys,
  resolveLaneKeys,
  writeLaneCount,
  writeLaneKeys,
  FOUR_LANE_WHITELIST,
  analyzeFingering,
  enforceFingerGate,
  getFingerPreset,
  requiredFingers,
  scanFingerConflicts,
  setHoldTailPaddingMs,
  whitelistForLaneCount,
  toChartFile,
  loadChartFile,
  toChartResult,
  setStrengthCorrection,
  formatStrengthCurves,
  setNpmDebug,
  allocateNpmBarTargets,
  computeNpmStats,
  formatNpmStats,
  densityConfig: {
    weights: STRENGTH_WEIGHTS,
    swing: DENSITY_SWING,
    baseRanges: DENSITY_BASE_RANGES,
    rules: STRENGTH_CONFIG,
  },
  vocalConfig: VOCAL_CONFIG,
};
