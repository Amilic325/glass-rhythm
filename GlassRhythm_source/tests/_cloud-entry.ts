/** 云端注入用入口：把融合分析器与可视化打包成自包含的浏览器全局对象 */
import { analyzeBuffer, ANALYSIS_CONFIG, AnalysisError, decodeAudio, correctBpmOctave } from '../src/analyzer';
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
