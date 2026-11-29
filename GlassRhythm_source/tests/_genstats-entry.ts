/** 生成统计探针入口：打包 analyzer + chart，供 Node CDP 无关的离线验证复用。 */
import { analyzeBuffer, ANALYSIS_CONFIG } from '../src/analyzer';
import { generateChart, resolveChartConfig, validateChart } from '../src/chart';
import { DIFFICULTY_CONFIG, MASTER_RULES } from '../src/difficulty';
import { getFingerPreset, scanFingerConflicts } from '../src/fingering';
import { describeCombination } from '../src/genSettings';
import {
  allocateNpmBarTargets,
  applyStrengthDensity,
  computeBarStrength,
  setStrengthCorrection,
  VOCAL_CONFIG,
} from '../src/sections';
import type {
  AnalysisData, DensityValidation, Difficulty, GenSettings, MasterStats, OnsetCandidate,
} from '../src/types';

export {
  analyzeBuffer,
  ANALYSIS_CONFIG,
  allocateNpmBarTargets,
  applyStrengthDensity,
  computeBarStrength,
  setStrengthCorrection,
  VOCAL_CONFIG,
  DIFFICULTY_CONFIG,
  MASTER_RULES,
  describeCombination,
  getFingerPreset,
  resolveChartConfig,
  scanFingerConflicts,
};

interface RunResult {
  difficulty: Difficulty;
  analysisMs: number;
  candidates: number;
  highScoreCandidates: number;
  highScoreKept: number;
  highScoreRetention: number;
  swallowedHigh: number;
  swallowedKept: number;
  swallowedRetention: number;
  scheduling: {
    kept: number; dropped: number; droppedLow: number; droppedHigh: number;
    gapDroppedLow: number; gapDroppedHigh: number; budgetDropped: number; histogram: number[];
  };
  notes: number;
  chordRatio: number;
  holdRatio: number;
  dropped: number;
  downgraded: number;
  dropLog: string[];
  validation: ReturnType<typeof validateChart>;
  holdConflicts: { hold: string; other: string }[];
  missedHigh: { time: number; score: number; nearestNoteDelta: number }[];
  noteTimes: number[];
  vocalCandidates: {
    time: number; quantizedTime: number; score: number; vocalScore: number; label: string;
  }[];
  barNotes: number[];
  maxEmptyBarRunOutsideSilence: number;
  sectionBreakdown: {
    label: string; candidates: number; scheduledKept: number; scheduledDropped: number;
    downgraded: number; deleted: number; finalNotes: number; highScoreDropRate: number;
    avgCandidateScore: number; candidateInsufficientBars: number;
    expectedCandidates: number; lowConfidenceKept: number;
    vocalDominance: number; vocalCandidates: number; vocalKept: number; vocalRatio: number;
    highVocalCandidates: number; highVocalKept: number; highVocalDropped: number;
    highVocalGapDropped?: number; highVocalBudgetDropped?: number;
    highVocalDropRate: number; vocalBackfilled: number;
  }[];
  barDensity: {
    bar: number; label: string; strength: number; range: readonly [number, number];
    baseTarget: number; target: number; retained: number; actual: number;
    highScoreCandidates: number; highScoreKept: number; adjustment: string;
    avgScore?: number;
  }[];
  densityValidation: DensityValidation;
  npm: {
    targetNpm: number;
    actualNpm: number;
    targetNotes: number;
    totalNotes: number;
    inRange: boolean;
    reasons: string[];
    warnings: string[];
    highScoreDropRate: number;
    sections: {
      label: string; actualNpm: number; targetNpm: number;
      vocalDominance: number; vocalRatio: number; highVocalDropRate: number;
    }[];
    barTargets: number[];
    barActual: number[];
  };
  durationSec: number;
  analysis?: {
    peakSources?: { full: number; low: number; high: number; expected: number };
    mergedDuplicates?: number;
    avgScore?: number;
    candidates?: number;
    vocal?: { avgVocalScore: number; highVocalCandidates: number; weakPool: number };
    vocalPool?: number;
  };
  fingerViolations: number;
  fingerMax: number;
  fingerLimit: number;
  fingerDistribution: number[];
  conflictTotal: number;
  forbiddenShapes: number;
  incompleteChords: number;
  master?: MasterStats;
}

export async function runGeneration(
  samples: Float32Array,
  sampleRate: number,
  difficulty: Difficulty,
  options: {
    fingerDifficulty?: 'two' | 'standard' | 'multi';
    minGapMs?: number;
    laneCount?: number;
    seed?: number;
  } = {},
): Promise<RunResult> {
  const buffer = {
    numberOfChannels: 1,
    length: samples.length,
    duration: samples.length / sampleRate,
    sampleRate,
    getChannelData: () => samples,
  } as unknown as AudioBuffer;
  const analysis = await analyzeBuffer(buffer, () => {});
  const chart = generateChart(analysis, {
    difficulty,
    ...(options.laneCount ? { laneCount: options.laneCount } : {}),
    config: {
      ...(options.fingerDifficulty ? { fingerDifficulty: options.fingerDifficulty } : {}),
      ...(options.minGapMs != null ? { minGapMs: options.minGapMs } : {}),
      ...(options.seed != null ? { seed: options.seed } : {}),
    },
  });
  const stats = chart.stats;
  const sched = stats.sections?.scheduling ?? {
    candidates: 0, kept: 0, dropped: 0, droppedLow: 0, droppedHigh: 0,
    gapDroppedLow: 0, gapDroppedHigh: 0, budgetDropped: 0, histogram: [],
  };
  const regions = stats.sections?.silence.regions ?? [];
  const inSilence = (time: number): boolean =>
    regions.some((region) => time >= region.start - 1e-6 && time <= region.end + 1e-6);
  // 静音区候选按需求必须先排除，不计入“被吞掉的高分候选”保留率分母
  const high = (analysis.candidates ?? []).filter(
    (candidate) => candidate.score >= 0.6 && !inSilence(candidate.time),
  );
  const noteTimes = chart.notes.map((note) => note.time);
  // note 落在量化网格上，候选保留原始 onset 时间；两者相差不超过网格误差即视为同一个音乐事件
  const isRepresented = (time: number): boolean =>
    noteTimes.some((noteTime) => Math.abs(noteTime - time) <= 0.06);
  const highScoreKept = high.filter((candidate) =>
    isRepresented(candidate.time) || isRepresented(candidate.quantizedTime)).length;
  // 对照基线：旧逻辑按时间顺序扫描，与上一个保留候选间隔 <minGap 就删除当前候选
  const barLength = (60 / chart.bpm) * 4;
  const minGap = chart.config.minGapMs / 1000;
  const oldKept = new Set<number>();
  const barCount = Math.max(1, Math.ceil(analysis.duration / barLength));
  for (let bar = 0; bar < barCount; bar++) {
    const start = chart.phase + bar * barLength;
    const inBar = (analysis.candidates ?? [])
      .filter((candidate) => candidate.time >= start && candidate.time < start + barLength && !inSilence(candidate.time))
      .sort((a, b) => a.time - b.time);
    let last = -Infinity;
    for (const candidate of inBar) {
      if (candidate.time - last >= minGap - 1e-6) {
        oldKept.add(Math.round(candidate.time * 1000));
        last = candidate.time;
      }
    }
  }
  const swallowedHigh = high.filter((candidate) => !oldKept.has(Math.round(candidate.time * 1000)));
  const swallowedKept = swallowedHigh.filter((candidate) =>
    isRepresented(candidate.time) || isRepresented(candidate.quantizedTime)).length;
  const barNotes = new Array<number>(barCount).fill(0);
  for (const note of chart.notes) {
    const bar = Math.floor(note.time / barLength);
    if (bar >= 0 && bar < barCount) barNotes[bar]++;
  }
  let run = 0;
  let maxEmptyBarRunOutsideSilence = 0;
  for (let bar = 0; bar < barCount; bar++) {
    const inSilence = regions.some((region) => region.start < (bar + 1) * barLength && region.end > bar * barLength);
    if (barNotes[bar] === 0 && !inSilence) {
      run++;
      maxEmptyBarRunOutsideSilence = Math.max(maxEmptyBarRunOutsideSilence, run);
    } else {
      run = 0;
    }
  }
  const conflicts = scanFingerConflicts(chart.notes, {
    difficulty: chart.config.fingerDifficulty,
    handShapeConstraint: chart.config.handShapeConstraint,
    laneCount: chart.config.laneCount,
    maxConcurrent: stats.finger.limit,
  });
  return {
    difficulty,
    analysisMs: stats.sections ? analysis.analysisStats?.analysisMs ?? 0 : 0,
    candidates: analysis.candidates?.length ?? 0,
    highScoreCandidates: high.length,
    highScoreKept,
    highScoreRetention: high.length ? highScoreKept / high.length : 1,
    swallowedHigh: swallowedHigh.length,
    swallowedKept,
    swallowedRetention: swallowedHigh.length ? swallowedKept / swallowedHigh.length : 1,
    scheduling: sched,
    notes: chart.notes.length,
    chordRatio: stats.chordRatio,
    holdRatio: stats.holdRatio,
    dropped: stats.dropped,
    downgraded: stats.downgraded,
    dropLog: stats.log.filter((line) => line.startsWith('drop') || line.startsWith('downgrade')),
    validation: validateChart(chart.notes, chart.config, undefined, chart.stats.sections?.sections.map((s) => s.label)),
    holdConflicts: chart.notes.flatMap((hold) =>
      hold.type !== 'hold' ? [] : chart.notes
        .filter((other) => other !== hold && other.lane === hold.lane &&
          other.time > hold.headTime - 0.1 && other.time < hold.tailTime + 0.1)
        .map((other) => ({
          hold: `${hold.id}@${hold.headTime.toFixed(3)}-${hold.tailTime.toFixed(3)}`,
          other: `${other.id}@${other.time.toFixed(3)}:${other.type}`,
        })),
    ),
    missedHigh: high.filter((candidate) =>
      !isRepresented(candidate.time) && !isRepresented(candidate.quantizedTime)).map((candidate) => ({
      time: Number(candidate.time.toFixed(3)),
      score: Number(candidate.score.toFixed(3)),
      nearestNoteDelta: Number(Math.min(...noteTimes.map((t) => Math.abs(t - candidate.time))).toFixed(3)),
    })),
    noteTimes: noteTimes.map((time) => Number(time.toFixed(3))),
    vocalCandidates: (analysis.candidates ?? [])
      .filter((candidate) => (candidate.vocalScore ?? 0) >= 0.5)
      .map((candidate) => ({
        time: Number(candidate.time.toFixed(3)),
        quantizedTime: Number(candidate.quantizedTime.toFixed(3)),
        score: Number(candidate.score.toFixed(3)),
        vocalScore: Number((candidate.vocalScore ?? 0).toFixed(3)),
        label: candidate.label,
      })),
    barNotes,
    maxEmptyBarRunOutsideSilence,
    sectionBreakdown: (stats.sections?.breakdown ?? []).map((item) => ({
      label: item.label,
      candidates: item.candidates,
      scheduledKept: item.scheduledKept,
      scheduledDropped: item.scheduledDropped,
      downgraded: item.downgraded,
      deleted: item.deleted,
      finalNotes: item.finalNotes,
      highScoreDropRate: item.highScoreDropRate,
      avgCandidateScore: item.avgCandidateScore,
      candidateInsufficientBars: item.candidateInsufficientBars,
      expectedCandidates: item.expectedCandidates,
      lowConfidenceKept: item.lowConfidenceKept,
      vocalDominance: item.vocalDominance,
      vocalCandidates: item.vocalCandidates,
      vocalKept: item.vocalKept,
      vocalRatio: item.vocalRatio,
      highVocalCandidates: item.highVocalCandidates,
      highVocalKept: item.highVocalKept,
      highVocalDropped: item.highVocalDropped,
      highVocalGapDropped: item.highVocalGapDropped,
      highVocalBudgetDropped: item.highVocalBudgetDropped,
      highVocalDropRate: item.highVocalDropRate,
      vocalBackfilled: item.vocalBackfilled,
    })),
    barDensity: (stats.sections?.barDensity ?? []).map((item) => ({
      bar: item.bar, label: item.label, strength: Number(item.strength.toFixed(3)),
      range: item.range, baseTarget: item.baseTarget, target: item.target,
      retained: item.retained, actual: item.actual,
      highScoreCandidates: item.highScoreCandidates, highScoreKept: item.highScoreKept,
      adjustment: item.adjustment, avgScore: item.avgScore,
    })),
    densityValidation: stats.sections?.densityValidation ?? {
      strongIntro: true, adjacentDelta: true, highScoreDrop: true, baselineRespect: true,
      maxAdjacentDelta: 0, strongBarHighScoreDropRate: 0, outOfBaselineBars: 0, suggestions: [],
    },
    npm: stats.npm ? {
      targetNpm: stats.npm.targetNpm,
      actualNpm: stats.npm.actualNpm,
      targetNotes: stats.npm.targetNotes,
      totalNotes: stats.npm.totalNotes,
      inRange: stats.npm.inRange,
      reasons: stats.npm.reasons,
      warnings: stats.npm.warnings,
      highScoreDropRate: stats.npm.highScoreDropRate,
      sections: stats.npm.sections.map((item) => ({
        label: item.label, actualNpm: item.actualNpm, targetNpm: item.targetNpm,
        vocalDominance: item.vocalDominance ?? 0,
        vocalRatio: item.vocalRatio ?? 0,
        highVocalDropRate: item.highVocalDropRate ?? 0,
      })),
      barTargets: stats.npm.barTargets,
      barActual: stats.npm.barActual,
    } : {
      targetNpm: 0, actualNpm: 0, targetNotes: 0, totalNotes: 0, inRange: false,
      reasons: ['缺少 NPM 统计'], warnings: [], highScoreDropRate: 0,
      sections: [], barTargets: [], barActual: [],
    },
    durationSec: analysis.duration,
    analysis: {
      peakSources: analysis.analysisStats?.peakSources,
      mergedDuplicates: analysis.analysisStats?.mergedDuplicates,
      avgScore: analysis.analysisStats?.avgScore,
      candidates: analysis.candidates?.length,
      vocal: analysis.analysisStats?.vocal,
      vocalPool: analysis.vocalPool?.length ?? 0,
    },
    fingerViolations: stats.finger.violations,
    fingerMax: stats.finger.maxConcurrent,
    fingerLimit: stats.finger.limit,
    fingerDistribution: stats.finger.distribution,
    conflictTotal: conflicts.total,
    forbiddenShapes: stats.finger.forbiddenShapes,
    incompleteChords: stats.finger.incompleteChords,
    master: stats.master,
  };
}

/** 受控用例：低分候选在前、高分候选紧跟其后；旧顺序过滤必吞高分，新调度应保留高分。 */
export function runSwallowCase(difficulty: Difficulty): {
  swallowedHigh: number;
  swallowedKept: number;
  retention: number;
  notes: number;
  noteTimes: number[];
  highTimes: number[];
  dropLog: string[];
} {
  const minGapMs = { easy: 200, normal: 150, hard: 110, expert: 90, master: 80 }[difficulty];
  const duration = 16;
  const bpm = 120;
  const phase = 0;
  const frameTimes = new Float32Array(Array.from({ length: 161 }, (_, i) => i * 0.1));
  const rms = new Float32Array(frameTimes.length).fill(1);
  const candidates: OnsetCandidate[] = [];
  const highTimes: number[] = [];
  // 首个低分候选把首 onset 提前，避免后续高分候选被 lead_in + afterMs 规则排除
  candidates.push({
    time: 1.0, quantizedTime: 1.0, score: 0.1, label: 'hat/cymbal',
    band: { low: 0.1, mid: 0.1, high: 0.9 }, flux: 0.1, flatness: 0.9, zcr: 0.9,
    gridErrorMs: 0, isStrongBeat: false,
  });
  for (let bar = 1; bar < 8; bar++) {
    const lowTime = bar * 2 + 1;
    const highTime = lowTime + minGapMs / 1000 * 0.6;
    highTimes.push(highTime);
    for (const [time, score] of [[lowTime, 0.45], [highTime, 0.95]] as const) {
      candidates.push({
        time,
        quantizedTime: time,
        score,
        label: 'kick/bass',
        band: { low: 0.9, mid: 0.2, high: 0.1 },
        flux: score,
        flatness: 0.2,
        zcr: 0.1,
        gridErrorMs: 0,
        isStrongBeat: score > 0.9,
      });
    }
  }
  // 末尾低分候选只用于推迟 tail 静音边界，避免高分候选被首尾留白误伤
  candidates.push({
    time: 15.7, quantizedTime: 15.7, score: 0.1, label: 'hat/cymbal',
    band: { low: 0.1, mid: 0.1, high: 0.9 }, flux: 0.1, flatness: 0.9, zcr: 0.9,
    gridErrorMs: 0, isStrongBeat: false,
  });
  candidates.sort((a, b) => a.time - b.time);
  const data: AnalysisData = {
    duration,
    bpm,
    phase,
    confidence: 0.8,
    onsets: candidates.map((candidate) => ({ time: candidate.time, strength: candidate.score ** 1.5 })),
    candidates,
    envelope: rms,
    frameTimes,
    rms,
    flux: rms,
    analysisMs: 0,
    detection: {
      rawBpm: bpm, adoptedBpm: bpm, confidence: 0.8, corrected: false,
      source: 'manual', lowConfidence: false, note: 'synthetic',
    },
  };
  const chart = generateChart(data, { difficulty });
  const times = chart.notes.map((note) => note.time);
  const represented = highTimes.filter((time) => times.some((noteTime) => Math.abs(noteTime - time) <= 0.06)).length;
  return {
    swallowedHigh: highTimes.length,
    swallowedKept: represented,
    retention: represented / highTimes.length,
    notes: chart.notes.length,
    noteTimes: times.map((time) => Number(time.toFixed(3))),
    highTimes: highTimes.map((time) => Number(time.toFixed(3))),
    dropLog: chart.stats.log.slice(),
  };
}
