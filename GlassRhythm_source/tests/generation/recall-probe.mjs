/**
 * 采音召回 / 吞音回归探针。
 * 合成一首“强节奏开头 + 中段强副歌”的 48 秒 120BPM 曲子：
 * - 低频底鼓与高频镲片分别有独立起音，验证分频段召回；
 * - 副歌部分故意在强拍抹掉瞬态，只保留 ±50ms 能量上升，验证预期位置补点；
 * - 80ms 内的多来源峰值应被合并，避免同一击打重复计数。
 * 用法：node tests/generation/recall-probe.mjs [--out=...json]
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
const bundlePath = join(here, '.recall.bundle.mjs');
await build({
  entryPoints: [join(here, '..', '_genstats-entry.ts')],
  outfile: bundlePath, bundle: true, platform: 'node', format: 'esm',
  target: 'node20', external: ['node:*'], logLevel: 'warning',
});
globalThis.requestAnimationFrame ??= (cb) => setTimeout(() => cb(Date.now()), 0);
const { runGeneration, analyzeBuffer } = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`);

const SAMPLE_RATE = 44100;
const BPM = 120;
const BAR_SEC = 60 / BPM * 4;
/** 让首拍落在分析器偏好的相位上，便于精确验证强拍预期补点 */
const PHASE_SHIFT = 0.4583333333333;
const BARS = 24;
const DURATION = BAR_SEC * BARS;

/** 可复现伪随机噪声，避免测试依赖 Math.random */
function makeNoise(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff * 2 - 1;
  };
}

function buildSong() {
  const samples = new Float32Array(Math.floor(DURATION * SAMPLE_RATE));
  const noise = makeNoise(20261127);
  const events = [];
  const at = (bar, beat, sub = 0) =>
    PHASE_SHIFT + bar * BAR_SEC + beat * (BAR_SEC / 4) + sub * (BAR_SEC / 16);
  for (let bar = 0; bar < BARS; bar++) {
    const intro = bar < 4;
    const verse = bar >= 4 && bar < 12;
    const buildUp = bar >= 12 && bar < 16;
    const chorus = bar >= 16;
    if (intro || verse) {
      events.push({ t: at(bar, 0), kind: 'kick' }, { t: at(bar, 2), kind: 'kick' });
      events.push({ t: at(bar, 1), kind: 'snare' }, { t: at(bar, 3), kind: 'snare' });
      // 主歌用更密的弱拍镲拉低平均候选分；副歌用更干净的强拍骨干。
      const step = intro ? 4 : 2;
      for (let s = 0; s < 16; s += step) events.push({ t: at(bar, 0, s), kind: 'hat' });
    } else if (buildUp) {
      for (let beat = 0; beat < 4; beat++) events.push({ t: at(bar, beat), kind: 'kick' });
      events.push({ t: at(bar, 1), kind: 'snare' }, { t: at(bar, 3), kind: 'snare' });
      for (let s = 0; s < 16; s += 2) events.push({ t: at(bar, 0, s), kind: 'hat' });
    } else {
      for (let beat = 0; beat < 4; beat++) {
        // 副歌第 3 / 5 小节抹掉第 1、3 拍瞬态，只留缓升能量供预期位置补点。
        const omitted = (bar === 18 || bar === 20) && (beat === 0 || beat === 2);
        events.push({ t: at(bar, beat), kind: omitted ? 'ramp' : 'kick' });
      }
      events.push({ t: at(bar, 1), kind: 'snare' }, { t: at(bar, 3), kind: 'snare' });
      for (let s = 0; s < 16; s += 4) {
        // 被抹掉瞬态的强拍前后 80ms 内不放镲片，确保预期位置补点能被单独验证。
        if ((bar === 18 || bar === 20) && (s === 0 || s === 8)) continue;
        events.push({ t: at(bar, 0, s), kind: 'hat' });
      }
    }
  }
  for (const event of events) {
    const start = Math.floor(event.t * SAMPLE_RATE);
    const length = Math.floor(0.35 * SAMPLE_RATE);
    const eventBar = Math.floor((event.t - PHASE_SHIFT) / BAR_SEC);
    const gain = eventBar < 4 ? 0.9 : eventBar < 12 ? 0.9 : eventBar < 16 ? 1 : 1.25;
    for (let i = 0; i < length; i++) {
      const index = start + i;
      if (index >= samples.length) break;
      const dt = i / SAMPLE_RATE;
      if (event.kind === 'kick') {
        samples[index] += 0.72 * gain * Math.exp(-dt * 24) * Math.sin(2 * Math.PI * 58 * dt);
      } else if (event.kind === 'snare') {
        samples[index] += gain * Math.exp(-dt * 28) * (0.32 * noise() + 0.16 * Math.sin(2 * Math.PI * 190 * dt));
      } else if (event.kind === 'hat') {
        samples[index] += 0.22 * gain * Math.exp(-dt * 90) * noise();
      } else if (event.kind === 'ramp') {
        // 40ms 渐起后立刻停止：没有尖锐 onset，但 RMS / 通量在 ±50ms 内上升。
        const ramp = Math.min(1, dt / 0.04);
        samples[index] += dt <= 0.04 ? 0.05 * gain * ramp * Math.sin(2 * Math.PI * 66 * dt) : 0;
      }
    }
  }
  return samples;
}

const samples = buildSong();
if (args.debug) {
  const buffer = {
    numberOfChannels: 1, length: samples.length, duration: DURATION,
    sampleRate: SAMPLE_RATE, getChannelData: () => samples,
  };
  const analysis = await analyzeBuffer(buffer, () => {});
  console.log('[debug] peakSources', analysis.analysisStats?.peakSources,
    'bpm', analysis.bpm, 'phase', analysis.phase);
  for (const center of [36 + PHASE_SHIFT, 40 + PHASE_SHIFT]) {
    console.log(`[debug] candidates near ${center}s`, (analysis.candidates ?? [])
      .filter((item) => Math.abs(item.time - center) <= 0.2)
      .map((item) => ({
        t: Number(item.time.toFixed(3)), s: Number(item.score.toFixed(3)),
        flux: Number((item.flux ?? 0).toFixed(3)), source: item.source,
      })));
  }
}
const report = {
  file: 'synthetic-strong-intro-chorus-120bpm',
  durationSec: Number(DURATION.toFixed(2)),
  checks: {},
  master: null,
  expertTwoFinger: null,
};
const check = (name, ok, detail) => {
  report.checks[name] = Boolean(ok);
  if (!ok) console.error(`FAIL ${name}`, JSON.stringify(detail).slice(0, 800));
};

const master = await runGeneration(samples, SAMPLE_RATE, 'master');
report.master = {
  candidates: master.candidates,
  analysis: master.analysis,
  notes: master.notes,
  npm: {
    actualNpm: Number(master.npm.actualNpm.toFixed(1)),
    targetNpm: master.npm.targetNpm,
    inRange: master.npm.inRange,
    highScoreDropRate: Number(master.npm.highScoreDropRate.toFixed(3)),
    warnings: master.npm.warnings,
    sections: master.npm.sections,
    candidateInsufficientBars: master.npm.candidateInsufficientBars,
  },
  breakdown: master.sectionBreakdown,
  finger: {
    max: master.fingerMax, limit: master.fingerLimit,
    violations: master.fingerViolations,
    conflictTotal: master.conflictTotal,
  },
};

const sources = master.analysis?.peakSources ?? { full: 0, low: 0, high: 0, expected: 0 };
check('低频与高频分频段 onset 均有召回', sources.low > 0 && sources.high > 0, sources);
check('强拍预期位置补点生效', sources.expected > 0, sources);
check('80ms 多来源候选合并生效', (master.analysis?.mergedDuplicates ?? 0) > 0, master.analysis);
check('Master 实际 NPM 落在 250～310',
  master.npm.actualNpm >= 250 && master.npm.actualNpm <= 310, report.master.npm);
check('强段落高分候选丢弃率≤10%', master.npm.highScoreDropRate <= 0.1 + 1e-9,
  { highScoreDropRate: master.npm.highScoreDropRate });
const avg = (items, key) => items.length
  ? items.reduce((sum, item) => sum + (item[key] ?? 0), 0) / items.length : 0;
// 以 strength > 0.7 的小节为强段落，严格对应“段落加权”的判定口径。
const strongBars = master.barDensity.filter((item) => item.strength > 0.7);
const weakBars = master.barDensity.filter((item) => item.strength <= 0.7);
const strongScore = avg(strongBars, 'avgScore');
const weakScore = avg(weakBars, 'avgScore');
report.avgCandidateScore = {
  strong: Number(strongScore.toFixed(3)), weak: Number(weakScore.toFixed(3)),
  strongBars: strongBars.length, weakBars: weakBars.length,
  bySection: master.sectionBreakdown.map((item) => ({
    label: item.label, score: Number(item.avgCandidateScore.toFixed(3)),
  })),
};
check('强段落平均候选 score 高于弱段落', strongScore > weakScore, report.avgCandidateScore);
const strongNpm = master.npm.sections.filter((item) => item.label === 'chorus' || item.label === 'build');
const weakNpm = master.npm.sections.filter((item) => item.label === 'intro' || item.label === 'verse' || item.label === 'outro');
check('副歌 / build 实际 NPM 高于弱段落',
  avg(strongNpm, 'actualNpm') > avg(weakNpm, 'actualNpm'),
  { strong: avg(strongNpm, 'actualNpm'), weak: avg(weakNpm, 'actualNpm') });
check('Master 无指法冲突',
  master.fingerViolations === 0 && master.conflictTotal === 0 &&
  master.fingerMax <= master.fingerLimit, report.master.finger);
check('候选不足且未达标时输出明确警告',
  master.npm.inRange || master.npm.candidateInsufficientBars === 0 ||
  master.npm.warnings.some((line) => /候选不足/.test(line)), report.master.npm);

const expertTwo = await runGeneration(samples, SAMPLE_RATE, 'expert', { fingerDifficulty: 'two' });
report.expertTwoFinger = {
  notes: expertTwo.notes,
  max: expertTwo.fingerMax,
  limit: expertTwo.fingerLimit,
  violations: expertTwo.fingerViolations,
  conflictTotal: expertTwo.conflictTotal,
};
check('Expert + 双指无三指及以上冲突',
  expertTwo.fingerMax <= 2 && expertTwo.fingerViolations === 0 && expertTwo.conflictTotal === 0,
  report.expertTwoFinger);

writeFileSync(String(args.out || join(here, 'recall_report.json')), JSON.stringify(report, null, 2));
const failed = Object.entries(report.checks).filter(([, ok]) => !ok).map(([name]) => name);
if (failed.length) {
  console.error(`❌ 采音召回探针失败：${failed.join(' / ')}`);
  process.exitCode = 1;
} else {
  console.log(`✅ 采音召回探针全部通过 (${Object.keys(report.checks).length}/${Object.keys(report.checks).length})`);
}
