/** 云端注入用入口：四档难度配置、生成函数与判定窗口，打包为浏览器全局对象。 */
import {
  DIFFICULTY_PRESETS,
  generateChart,
  resolveChartConfig,
  validateChart,
} from '../src/chart';
import {
  DIFFICULTY_CONFIG,
  MASTER_RULES,
  NPM_CONFIG,
  capFingerDifficulty,
  formatDifficultyStats,
  normalizeDifficulty,
  setNpmDebug,
} from '../src/difficulty';
import { describeCombination } from '../src/genSettings';
import { JUDGE_WINDOW_PRESETS, classifyJudgement } from '../src/renderer';
import {
  EXPERT_FINGER_WHITELIST,
  FINGER_PRESETS,
  FINGER_WHITELIST,
  FOUR_LANE_WHITELIST,
  analyzeFingering,
  enforceFingerGate,
  getFingerPreset,
  requiredFingers,
  scanFingerConflicts,
  whitelistForLaneCount,
} from '../src/fingering';
import {
  DENSITY_BASE_RANGES,
  DENSITY_SWING,
  SECTION_CONFIG,
  STRENGTH_CONFIG,
  STRENGTH_WEIGHTS,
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
import { loadChart, toChartFile, toChartResult } from '../src/chartIO';
import type { AnalysisData, GenerateOptions } from '../src/types';

/** 云端页面沿用旧的 4 轨 UI，生成时从这里注入当前选择的轨道数。 */
function laneAwareGenerateChart(data: AnalysisData, options: GenerateOptions = {}) {
  const globalCount = (window as unknown as Record<string, unknown>).__glassLaneCount;
  const laneCount = normalizeLaneCount(
    globalCount ?? options.laneCount ?? options.config?.laneCount ?? LANE_COUNT,
  );
  return generateChart(data, {
    ...options,
    laneCount,
    config: { ...(options.config ?? {}), laneCount },
  });
}

(window as unknown as Record<string, unknown>).__GlassDifficultyV2 = {
  generateChart: laneAwareGenerateChart,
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
  whitelistForLaneCount,
  toChartFile,
  loadChartFile: loadChart,
  toChartResult,
  /** 密度强度修正的调试 / 开关入口 */
  setStrengthCorrection,
  formatStrengthCurves,
  /** NPM 目标配置、分配与调试入口 */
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
};
(window as unknown as Record<string, unknown>).__GR_DENSITY_VERSION = 66;
(window as unknown as Record<string, unknown>).__GR_NPM_VERSION = 76;
(window as unknown as Record<string, unknown>).__GR_MASTER_VERSION = 77;
(window as unknown as Record<string, unknown>).__GR_FINGER_COMBO_VERSION = 79;
