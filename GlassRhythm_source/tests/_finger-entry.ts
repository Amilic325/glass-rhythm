/** 指法冲突诊断探针入口：复用生产模块，避免在探针里另写一套占用规则。 */
export { analyzeBuffer } from '../src/analyzer';
export { generateChart, resolveChartConfig, validateChart } from '../src/chart';
export {
  analyzeFingering,
  applyFingerFilter,
  buildFingerTimeline,
  enforceFingerGate,
  fingerMoments,
  getFingerPreset,
  holdFingerEnd,
  requiredFingers,
  scanFingerConflicts,
  setHoldTailPaddingMs,
} from '../src/fingering';
export { DIFFICULTY_CONFIG } from '../src/difficulty';
export { whitelistForLaneCount } from '../src/fingering';
