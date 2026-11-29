/**
 * 人声倾向采音探针：合成“人声为主 + 伴奏较满”的流行曲与“器乐为主”的对照曲，
 * 验证人声乐句起音被采到、人声主导段高 vocalScore 丢弃率 <=10%、
 * 器乐曲不被误当人声猛采、双指/ Hold 无回归。
 * 用法：node tests/generation/vocal-probe.mjs [--out=...json] [--debug]
 */
import { build } from 'esbuild';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const args = Object.fromEntries(process.argv.slice(2).map((item) => {
  const [key, ...rest] = item.replace(/^--/, '').split('=');
  return [key, rest.join('=') || true];
}));
const bundlePath = join(here, '.vocal.bundle.mjs');
await build({
  entryPoints: [join(here, '..', '_genstats-entry.ts')],
  outfile: bundlePath, bundle: true, platform: 'node', format: 'esm',
  target: 'node20', external: ['node:*'], logLevel: 'warning',
});
globalThis.requestAnimationFrame ??= (cb) => setTimeout(() => cb(Date.now()), 0);
const { runGeneration, analyzeBuffer, VOCAL_CONFIG } =
  await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`);

const SR = 44100;
const BPM = 120;
const BAR_SEC = 60 / BPM * 4;
const PHASE = 0.4583333333333;
const BARS = 24;
const DURATION = BAR_SEC * BARS;

function makeNoise(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff * 2 - 1;
  };
}

const at = (bar, beat, sub = 0) =>
  PHASE + bar * BAR_SEC + beat * (BAR_SEC / 4) + sub * (BAR_SEC / 16);

/** 人声代理：中频谐波丰富、低平坦度、适中过零率、8ms 起音的短音 */
function addVocal(samples, t, f0, amp) {
  const start = Math.floor(t * SR);
  const len = Math.floor(0.28 * SR);
  for (let i = 0; i < len; i++) {
    const index = start + i;
    if (index >= samples.length) break;
    const dt = i / SR;
    const env = Math.min(1, dt / 0.008) * Math.exp(-dt * 10);
    let wave = 0;
    for (let h = 1; h <= 6; h++) {
      wave += Math.sin(2 * Math.PI * f0 * h * dt + h * 0.27) / Math.pow(h, 0.9);
    }
    samples[index] += amp * env * wave * 0.45;
  }
}

function buildSong(mode) {
  const samples = new Float32Array(Math.floor(DURATION * SR));
  const noise = makeNoise(mode === 'vocal' ? 20261127 : 20261128);
  const vocalEvents = [];
  for (let bar = 0; bar < BARS; bar++) {
    const intro = bar < 4;
    const verse = bar >= 4 && bar < 12;
    const build = bar >= 12 && bar < 16;
    const chorus = bar >= 16;
    const kickAmp = mode === 'vocal' ? (chorus ? 0.62 : 0.5) : 0.78;
    const snareAmp = mode === 'vocal' ? 0.34 : 0.46;
    const hatAmp = mode === 'vocal' ? 0.12 : 0.2;
    const kickBeats = build || chorus ? [0, 1, 2, 3] : [0, 2];
    for (const beat of kickBeats) {
      const t = at(bar, beat);
      const start = Math.floor(t * SR);
      for (let i = 0; i < Math.floor(0.3 * SR); i++) {
        const dt = i / SR;
        if (start + i < samples.length) {
          samples[start + i] += kickAmp * Math.exp(-dt * 26) * Math.sin(2 * Math.PI * 58 * dt);
        }
      }
    }
    for (const beat of [1, 3]) {
      const t = at(bar, beat);
      const start = Math.floor(t * SR);
      for (let i = 0; i < Math.floor(0.24 * SR); i++) {
        const dt = i / SR;
        if (start + i < samples.length) {
          samples[start + i] += snareAmp * Math.exp(-dt * 30) *
            (0.7 * noise() + 0.4 * Math.sin(2 * Math.PI * 190 * dt));
        }
      }
    }
    for (let s = 0; s < 16; s += 2) {
      const t = at(bar, 0, s);
      const start = Math.floor(t * SR);
      for (let i = 0; i < Math.floor(0.06 * SR); i++) {
        if (start + i < samples.length) {
          samples[start + i] += hatAmp * Math.exp(-(i / SR) * 110) * noise();
        }
      }
    }
    if (!verse && !chorus) continue;
    const subs = mode === 'vocal' ? (chorus ? [0, 2, 4, 6, 8, 10, 12, 14] : [0, 4, 8, 12]) : [0, 4, 8, 12];
    const f0s = [220, 246.94, 293.66, 261.63, 220, 293.66, 329.63, 246.94];
    subs.forEach((sub, index) => {
      const f0 = mode === 'vocal' ? f0s[index % f0s.length] : f0s[index % f0s.length] * 2;
      const amp = mode === 'vocal' ? (chorus ? 0.24 : 0.17) : 0.12;
      const t = at(bar, 0, sub);
      addVocal(samples, t, f0, amp);
      vocalEvents.push({ time: t, bar, label: chorus ? 'chorus' : 'verse' });
    });
  }
  return { samples, vocalEvents };
}

const report = {
  config: {
    vocalScoreMin: VOCAL_CONFIG.vocalScoreMin,
    highVocalMin: VOCAL_CONFIG.highVocalMin,
    barDominanceMin: VOCAL_CONFIG.barDominanceMin,
    dominantMix: VOCAL_CONFIG.dominantMix,
    nonDominantMix: VOCAL_CONFIG.nonDominantMix,
    backfillRatio: VOCAL_CONFIG.backfillRatio,
    phraseBonus: VOCAL_CONFIG.phraseBonus,
  },
  checks: {},
  vocal: null,
  instrumental: null,
};
const check = (name, ok, detail) => {
  report.checks[name] = Boolean(ok);
  if (!ok) console.error(`FAIL ${name}`, JSON.stringify(detail).slice(0, 1200));
};

const songVocal = buildSong('vocal');
const songInstrumental = buildSong('instrumental');
if (args.debug) {
  for (const [name, song] of [['vocal', songVocal], ['instrumental', songInstrumental]]) {
    const buffer = {
      numberOfChannels: 1, length: song.samples.length,
      duration: DURATION, sampleRate: SR, getChannelData: () => song.samples,
    };
    const analysis = await analyzeBuffer(buffer, () => {});
    const metrics = (from, to) => {
      let midShare = 0;
      let flat = 0;
      let harm = 0;
      let n = 0;
      for (let i = 0; i < analysis.frameTimes.length; i++) {
        const t = analysis.frameTimes[i];
        if (t < from || t >= to) continue;
        const total = analysis.bandLow[i] + analysis.bandMid[i] + analysis.bandHigh[i];
        if (total <= 1e-6) continue;
        midShare += analysis.bandMid[i] / total;
        flat += 1 - analysis.flatness[i];
        harm += analysis.harmonicity?.[i] ?? 0;
        n++;
      }
      return {
        mid: Number((midShare / Math.max(1, n)).toFixed(3)),
        flat: Number((flat / Math.max(1, n)).toFixed(3)),
        harm: Number((harm / Math.max(1, n)).toFixed(3)),
        n,
      };
    };
    console.log('[debug]', name, 'verse', metrics(8 + PHASE, 24 + PHASE),
      'chorus', metrics(32 + PHASE, 48 + PHASE), 'labels', analysis.analysisStats?.labelCounts);
    if (name === 'vocal') {
      console.log('[debug] vocal stats', analysis.analysisStats?.vocal,
        'pool', analysis.vocalPool?.length, 'bpm', analysis.bpm, 'phase', analysis.phase);
      console.log('[debug] sample candidates', (analysis.candidates ?? []).slice(0, 8).map((item) => ({
        t: Number(item.time.toFixed(3)), s: Number(item.score.toFixed(3)),
        v: Number((item.vocalScore ?? 0).toFixed(3)), label: item.label,
      })));
    }
  }
}

const vocal = await runGeneration(songVocal.samples, SR, 'expert', { fingerDifficulty: 'standard' });
const instrumental = await runGeneration(songInstrumental.samples, SR, 'expert', { fingerDifficulty: 'standard' });

const compact = (run) => ({
  candidates: run.candidates,
  notes: run.notes,
  analysis: run.analysis,
  npm: {
    actualNpm: Number(run.npm.actualNpm.toFixed(1)),
    targetNpm: run.npm.targetNpm,
    inRange: run.npm.inRange,
    highScoreDropRate: Number(run.npm.highScoreDropRate.toFixed(3)),
    sections: run.npm.sections.map((item) => ({
      label: item.label,
      actualNpm: Number(item.actualNpm.toFixed(1)),
      vocalDominance: Number(item.vocalDominance.toFixed(3)),
      vocalRatio: Number(item.vocalRatio.toFixed(3)),
      highVocalDropRate: Number(item.highVocalDropRate.toFixed(3)),
    })),
  },
  breakdown: run.sectionBreakdown.map((item) => ({
    label: item.label,
    vocalDominance: Number(item.vocalDominance.toFixed(3)),
    vocalCandidates: item.vocalCandidates,
    vocalKept: item.vocalKept,
    highVocalCandidates: item.highVocalCandidates,
    highVocalDropped: item.highVocalDropped,
    highVocalDropRate: Number(item.highVocalDropRate.toFixed(3)),
    highVocalGapDropped: item.highVocalGapDropped,
    highVocalBudgetDropped: item.highVocalBudgetDropped,
    vocalBackfilled: item.vocalBackfilled,
  })),
  finger: {
    max: run.fingerMax, limit: run.fingerLimit,
    violations: run.fingerViolations, conflicts: run.conflictTotal,
  },
  holdRatio: Number(run.holdRatio.toFixed(3)),
  holdConflicts: run.holdConflicts.length,
});
report.vocal = compact(vocal);
report.instrumental = compact(instrumental);

// 1. 人声乐句起音被采到：候选里有高 vocalScore 事件，且最终有 note 落在该时间附近。
const captureRate = (run, events) => {
  const noteTimes = run.noteTimes;
  const covered = events.filter((event) =>
    noteTimes.some((time) => Math.abs(time - event.time) <= 0.09 ||
      Math.abs(time - event.time - BAR_SEC / 16) <= 0.09));
  return { covered: covered.length, total: events.length, rate: covered.length / Math.max(1, events.length) };
};
report.vocalPhraseCapture = captureRate(vocal, songVocal.vocalEvents);
check('人声倾向分析生效',
  (vocal.analysis?.vocal?.highVocalCandidates ?? 0) > 0 &&
  (vocal.analysis?.vocal?.avgVocalScore ?? 0) > 0.2,
  vocal.analysis?.vocal);
check('弱候选池已产出（能量下降点/低置信度高倾向）', (vocal.analysis?.vocalPool ?? 0) > 0,
  { pool: vocal.analysis?.vocalPool });
const dominant = vocal.sectionBreakdown.filter((item) =>
  item.vocalDominance >= VOCAL_CONFIG.barDominanceMin);
check('人声主导段被识别', dominant.length > 0,
  vocal.sectionBreakdown.map((item) => ({ label: item.label, dom: item.vocalDominance })));
const highVocalCandidates = dominant.reduce((sum, item) => sum + item.highVocalCandidates, 0);
const highVocalDropped = dominant.reduce((sum, item) => sum + item.highVocalDropped, 0);
report.dominantHighVocalDropRate = highVocalCandidates > 0 ? highVocalDropped / highVocalCandidates : 0;
check('人声主导段高 vocalScore 丢弃率 <= 10%',
  highVocalCandidates > 0 && report.dominantHighVocalDropRate <= 0.1 + 1e-9,
  { highVocalCandidates, highVocalDropped, rate: report.dominantHighVocalDropRate });
check('人声乐句起音被采到（>=70%）', report.vocalPhraseCapture.rate >= 0.7, report.vocalPhraseCapture);
check('人声主导段实际 NPM 在区间内', vocal.npm.inRange,
  { actualNpm: vocal.npm.actualNpm, reasons: vocal.npm.reasons });
check('器乐曲人声主导度低于阈值', instrumental.npm.sections.every((item) =>
  (item.vocalDominance ?? 0) < VOCAL_CONFIG.barDominanceMin),
  instrumental.npm.sections.map((item) => ({ label: item.label, dom: item.vocalDominance })));
check('器乐曲物量仍在区间内且未被猛采', instrumental.npm.inRange,
  { actualNpm: instrumental.npm.actualNpm, targetNpm: instrumental.npm.targetNpm });
check('双指/多指冲突无回归',
  vocal.fingerViolations === 0 && vocal.conflictTotal === 0 &&
  instrumental.fingerViolations === 0 && instrumental.conflictTotal === 0,
  { vocal: report.vocal.finger, instrumental: report.instrumental.finger });
check('无 Hold 同轨冲突回归',
  vocal.holdConflicts.length === 0 && instrumental.holdConflicts.length === 0,
  { vocal: vocal.holdConflicts, instrumental: instrumental.holdConflicts });

if (args.out) writeFileSync(resolve(root, args.out), JSON.stringify(report, null, 2));
const passed = Object.values(report.checks).filter(Boolean).length;
console.log(`[vocal-probe] ${passed}/${Object.keys(report.checks).length} checks passed`);
console.log(JSON.stringify({
  vocalCapture: report.vocalPhraseCapture,
  dominantHighVocalDropRate: report.dominantHighVocalDropRate,
  dominantSections: report.vocal?.breakdown,
  instrumentalSections: report.instrumental?.breakdown,
}, null, 2));
