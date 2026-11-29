/** 云端独立分析 bundle 入口：与页面里的 window.__GlassAnalysisV2 导出保持一致。 */
import { ANALYSIS_CONFIG, analyzeBuffer, correctBpmOctave, decodeAudio } from '../src/analyzer';
import { drawAnalysisViz, LABEL_COLORS, LABEL_NAMES } from '../src/analysis-viz';

(window as unknown as Record<string, unknown>).__GlassAnalysisV2 = {
  analyzeBuffer,
  decodeAudio,
  correctBpmOctave,
  ANALYSIS_CONFIG,
  drawAnalysisViz,
  LABEL_COLORS,
  LABEL_NAMES,
};
