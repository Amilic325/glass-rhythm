/**
 * 指法闸门专项探针。
 * 用法：node tests/generation/finger-probe.mjs [--out=tests/generation/finger_report.json]
 *
 * 覆盖：
 * - 双指 5 首（with-tail 最坏占用）：0 个 >2 手指时刻；
 * - 标准 / 多指上限 3 / 5；
 * - 3 秒 Hold + 两个同时 Tap（中段 / 尾判窗口）受控用例；
 * - 时间轴扫描、职责分类、闸门迭代 / 降级 / 删除、Chord / Hold 原子性。
 */
import { build } from 'esbuild';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const outPath = resolve(String(process.argv.find((a) => a.startsWith('--out='))?.slice(6) ||
  join(here, 'finger_report.json')));
const bundlePath = join(here, '.finger.bundle.mjs');
await build({
  entryPoints: [join(here, '..', '_finger-entry.ts')],
  outfile: bundlePath, bundle: true, platform: 'node', format: 'esm',
  target: 'node20', external: ['node:*'], logLevel: 'warning',
});
globalThis.requestAnimationFrame ??= (cb) => setTimeout(() => cb(Date.now()), 0);
const {
  analyzeBuffer, generateChart, scanFingerConflicts, getFingerPreset,
  enforceFingerGate, fingerMoments, setHoldTailPaddingMs, holdFingerEnd,
} = await import(pathToFileURL(bundlePath).href);

const RATE = 44100;
const KEYS = ['A', 'B', 'C', 'D', 'E', 'F'];
const SONGS = [
  { name: 'song-A', bpm: 112, bars: 12, seed: 11, pattern: [1, 0.6, 0.9, 0.5] },
  { name: 'song-B', bpm: 124, bars: 14, seed: 22, pattern: [1, 0.4, 0.8, 0.7] },
  { name: 'song-C', bpm: 136, bars: 16, seed: 33, pattern: [0.9, 0.7, 1, 0.3] },
  { name: 'song-D', bpm: 148, bars: 18, seed: 44, pattern: [1, 0.5, 0.6, 0.9] },
  { name: 'song-E', bpm: 160, bars: 20, seed: 55, pattern: [0.8, 0.9, 0.4, 1] },
];

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function synth({ bpm, bars, seed, pattern }) {
  const beat = 60 / bpm;
  const duration = beat * 4 * bars;
  const total = Math.floor(RATE * duration);
  const samples = new Float32Array(total);
  const random = rng(seed);
  const add = (start, len, fn) => {
    for (let i = 0; i < len && start + i < total; i++) samples[start + i] += fn(i / RATE, i);
  };
  for (let bar = 0; bar < bars; bar++) {
    for (let b = 0; b < 4; b++) {
      const start = Math.floor((bar * 4 + b) * beat * RATE);
      const amp = pattern[b];
      add(start, Math.floor(0.2 * RATE), (t) => {
        const f = 130 - 70 * (t / 0.2);
        return Math.sin(2 * Math.PI * f * t) * Math.exp(-t / 0.06) * amp;
      });
      if (b === 1 || b === 3) {
        add(start, Math.floor(0.16 * RATE), () =>
          ((random() * 2 - 1) * 0.8 + Math.sin(2 * Math.PI * 190 * 0.05) * 0.2) *
          Math.exp(-0.05 / 0.05) * amp);
      }
      for (const off of [0.5, 1.5, 2.5, 3.5]) {
        const hat = Math.floor((bar * 4 + off) * beat * RATE);
        add(hat, Math.floor(0.05 * RATE), () =>
          (random() * 2 - 1) * Math.exp(-0.015 / 0.015) * amp * 0.35);
      }
      add(Math.floor((bar * 4 + b + 0.5) * beat * RATE), Math.floor(0.34 * RATE), (t) =>
        Math.sin(2 * Math.PI * (55 + b * 8) * t) * Math.min(1, t / 0.01) * Math.exp(-t / 0.19) * amp * 0.5);
    }
  }
  return { samples, duration };
}

function zeroCounts() {
  return Object.fromEntries(KEYS.map((key) => [key, 0]));
}

function addCounts(target, source) {
  if (!source) return;
  for (const key of KEYS) target[key] += source[key] ?? 0;
}

function formatCounts(counts) {
  return KEYS.map((key) => `${key}=${counts[key] ?? 0}`).join(' ');
}

function topCause(counts) {
  const sorted = KEYS.map((key) => [key, counts[key] ?? 0]).sort((a, b) => b[1] - a[1]);
  return sorted[0]?.[0] ?? '-';
}

function formatDistribution(distribution) {
  return distribution.map((count, index) => `${index}:${count}`).join(' ');
}

function countOver(distribution, limit) {
  return distribution.slice(limit + 1).reduce((sum, value) => sum + value, 0);
}

/** Chord 完整 + Hold 单 note 原子（head === time 且 tail === head + duration）。 */
function isAtomic(notes) {
  const groups = new Map();
  for (const note of notes) {
    if (note.type !== 'chord') continue;
    const list = groups.get(note.chordId) ?? [];
    list.push(note);
    groups.set(note.chordId, list);
  }
  const chordsOk = [...groups.values()].every((members) =>
    members.length >= 2 && members.every((note) => note.chordSize === members.length));
  const holdsOk = notes.filter((note) => note.type === 'hold').every((hold) =>
    Math.abs(hold.time - hold.headTime) < 1e-6 &&
    Math.abs(hold.tailTime - (hold.headTime + hold.duration)) < 1e-6);
  return chordsOk && holdsOk;
}

function describeConflict(conflict) {
  return {
    time: Number(conflict.time.toFixed(3)), fingers: conflict.fingers,
    held: conflict.held, freshLanes: conflict.freshLanes,
    notes: conflict.notes.map((note) => ({
      id: note.id, lane: note.lane + 1, type: note.type,
      headTime: note.headTime, tailTime: note.tailTime, reason: note.reason,
    })),
    holds: conflict.holds.map((hold) => ({
      id: hold.id,
      headTime: Number(hold.headTime.toFixed(3)),
      tailTime: Number(hold.tailTime.toFixed(3)),
      fingerEnd: Number(hold.fingerEnd.toFixed(3)), occupied: hold.occupied,
    })),
    causes: conflict.causes, primaryCause: conflict.primaryCause,
  };
}

async function generateCase(song, options) {
  const { samples, duration } = synth(song);
  const buffer = {
    numberOfChannels: 1, length: samples.length, duration, sampleRate: RATE,
    getChannelData: () => samples,
  };
  const analysis = await analyzeBuffer(buffer, () => {});
  globalThis.__GR_FINGER_STAGE_TRACE = [];
  const chart = generateChart(analysis, options);
  const trace = globalThis.__GR_FINGER_STAGE_TRACE ?? [];
  const laneCount = chart.config.laneCount;
  const limit = getFingerPreset(chart.config.fingerDifficulty, laneCount).maxConcurrent;
  const conflicts = scanFingerConflicts(chart.notes, {
    difficulty: chart.config.fingerDifficulty,
    handShapeConstraint: chart.config.handShapeConstraint,
    whitelist: chart.config.whitelist,
    laneCount,
    maxConcurrent: limit,
  });
  const moments = fingerMoments(chart.notes);
  const distribution = new Array(Math.max(7, laneCount + 2)).fill(0);
  for (const moment of moments) distribution[Math.min(moment.fingers, distribution.length - 1)]++;
  const gateBefore = trace.filter((entry) => entry.stage === 'gate-before');
  const gateOps = trace.filter((entry) => String(entry.stage).startsWith('gate:'));
  const postGateStages = trace.filter((entry) =>
    entry.stage !== 'gate-before' && !String(entry.stage).startsWith('gate:'));
  const finalStage = trace.find((entry) => entry.stage === 'after-final-gate');
  const finger = chart.stats.finger;

  return {
    song: song.name,
    options,
    notes: chart.notes.length,
    holds: chart.notes.filter((note) => note.type === 'hold').length,
    chords: chart.notes.filter((note) => note.type === 'chord').length,
    limit,
    maxRequired: moments.reduce((max, moment) => Math.max(max, moment.fingers), 0),
    overLimitMoments: countOver(distribution, limit),
    distribution,
    conflicts: {
      total: conflicts.total,
      counts: conflicts.counts,
      causeCounts: conflicts.causeCounts,
      samples: conflicts.conflicts.slice(0, 4).map(describeConflict),
    },
    gate: {
      iterations: finger.gateIterations,
      dropped: finger.gateDropped,
      downgraded: finger.gateDowngraded,
      finalConflicts: finger.gateFinalConflicts,
      holdLaneOverlaps: finger.gateHoldLaneOverlaps,
      causeCounts: finger.gateCauseCounts,
      primaryCauseCounts: finger.gatePrimaryCauseCounts,
      maxSingleGateIterations: gateOps.reduce((max, entry) => Math.max(max, entry.iterations ?? 0), 0),
      gateOps,
      postGateStages,
    },
    atomic: isAtomic(chart.notes),
    incompleteChords: finger.incompleteChords,
    holdLaneConflicts: finger.holdLaneConflicts,
    gateBefore: gateBefore.map((entry) => ({
      total: entry.total, counts: entry.counts, primaryCounts: entry.primaryCounts,
      causeCounts: entry.causeCounts, primaryCauseCounts: entry.primaryCauseCounts,
      samples: (entry.samples ?? []).map(describeConflict),
    })),
    finalStage,
  };
}

const report = {
  generatedAt: new Date().toISOString(),
  twoFinger: [], standard: [], multi: [], controlled: [], checks: {},
  classification: {
    scope: '各生成用例 gate-before 阶段累计（闸门已修复这些冲突；最终输出为 0）',
    total: 0,
    counts: zeroCounts(), primaryCounts: zeroCounts(),
    causeCounts: zeroCounts(), primaryCauseCounts: zeroCounts(),
  },
};

function absorbClassification(result) {
  for (const entry of result.gateBefore) {
    report.classification.total += entry.total;
    addCounts(report.classification.counts, entry.counts);
    addCounts(report.classification.primaryCounts, entry.primaryCounts);
    addCounts(report.classification.causeCounts, entry.causeCounts);
    addCounts(report.classification.primaryCauseCounts, entry.primaryCauseCounts);
  }
}

function logGenerated(label, result) {
  console.log(`[${label} ${result.song}] notes=${result.notes} holds=${result.holds} ` +
    `maxRequired=${result.maxRequired} limit=${result.limit} ` +
    `dist=${formatDistribution(result.distribution)} ` +
    `overLimit=${result.overLimitMoments} conflicts=${result.conflicts.total} ` +
    `gate(iter=${result.gate.iterations} drop=${result.gate.dropped} down=${result.gate.downgraded} ` +
    `final=${result.gate.finalConflicts} overlap=${result.gate.holdLaneOverlaps}) ` +
    `atomic=${result.atomic}`);
}

// 1) 双指主验证：5 首不同歌曲，with-tail 最坏占用窗口。
for (const song of SONGS) {
  const result = await generateCase(song, {
    difficulty: 'expert', holdMode: 'with-tail', tailWindowMs: 120,
    config: { fingerDifficulty: 'two', laneCount: 6 },
  });
  report.twoFinger.push(result);
  absorbClassification(result);
  logGenerated('双指', result);
}

// 2) 标准 / 多指上限验证：6 轨，上限分别为 3 / 5。
for (const song of SONGS) {
  const result = await generateCase(song, {
    difficulty: 'expert', holdMode: 'with-tail', tailWindowMs: 120,
    config: { fingerDifficulty: 'standard', laneCount: 6 },
  });
  report.standard.push(result);
  absorbClassification(result);
  logGenerated('标准', result);
}
for (const song of SONGS) {
  const result = await generateCase(song, {
    difficulty: 'expert', holdMode: 'with-tail', tailWindowMs: 120,
    config: { fingerDifficulty: 'multi', laneCount: 6 },
  });
  report.multi.push(result);
  absorbClassification(result);
  logGenerated('多指', result);
}

// 3) 受控：3 秒 Hold + 两个同时 Tap。中段与尾判窗口分别覆盖 no-tail / with-tail。
function mkNote(type, time, lane, extra = {}) {
  return {
    id: `${type}-${time}-${lane}`, time, lane, color: '#fff', accent: false, beat: 0,
    type, judged: false, result: null, status: 'pending', reason: 'controlled', ...extra,
  };
}

const controlledConfig = {
  difficulty: 'two', handShapeConstraint: true, laneCount: 6,
  maxConcurrent: getFingerPreset('two', 6).maxConcurrent,
};
const env = { phase: 0, period: 2, duration: 8 };
const HOLD_HEAD = 1;
const HOLD_TAIL = 4; // 3 秒 Hold
const cases = [
  {
    name: '3秒Hold + 两个Tap（中段）',
    mode: 'with-tail', tapTime: 2, expectBefore: true,
    notes: [
      mkNote('hold', HOLD_HEAD, 0, {
        headTime: HOLD_HEAD, tailTime: HOLD_TAIL, duration: HOLD_TAIL - HOLD_HEAD,
      }),
      mkNote('tap', 2, 1), mkNote('tap', 2, 2),
    ],
  },
  {
    name: '3秒Hold + 两个Tap（尾判窗口内）',
    mode: 'with-tail', tapTime: HOLD_TAIL + 0.05, expectBefore: true,
    notes: [
      mkNote('hold', HOLD_HEAD, 0, {
        headTime: HOLD_HEAD, tailTime: HOLD_TAIL, duration: HOLD_TAIL - HOLD_HEAD,
      }),
      mkNote('tap', HOLD_TAIL + 0.05, 1), mkNote('tap', HOLD_TAIL + 0.05, 2),
    ],
  },
  {
    name: '3秒Hold + 两个Tap（无尾判，尾后不占用）',
    mode: 'no-tail', tapTime: HOLD_TAIL + 0.05, expectBefore: false,
    notes: [
      mkNote('hold', HOLD_HEAD, 0, {
        headTime: HOLD_HEAD, tailTime: HOLD_TAIL, duration: HOLD_TAIL - HOLD_HEAD,
      }),
      mkNote('tap', HOLD_TAIL + 0.05, 1), mkNote('tap', HOLD_TAIL + 0.05, 2),
    ],
  },
  {
    name: 'Hold + 三键Chord 原子降级',
    mode: 'with-tail', tapTime: 2.5, expectBefore: true,
    notes: [
      mkNote('hold', HOLD_HEAD, 0, {
        headTime: HOLD_HEAD, tailTime: HOLD_TAIL, duration: HOLD_TAIL - HOLD_HEAD,
      }),
      ...[1, 2, 3].map((lane) =>
        mkNote('chord', 2.5, lane, { chordId: 'controlled-3', chordSize: 3 })),
    ],
  },
];

for (const item of cases) {
  const padding = item.mode === 'with-tail' ? 120 : 0;
  setHoldTailPaddingMs(padding);
  const before = scanFingerConflicts(item.notes, controlledConfig);
  const gate = enforceFingerGate(item.notes, controlledConfig, env);
  const after = scanFingerConflicts(gate.notes, controlledConfig);
  const hold = item.notes.find((note) => note.type === 'hold');
  const outcome = {
    name: item.name, mode: item.mode, paddingMs: padding,
    tailWindowEnd: holdFingerEnd(hold),
    before: {
      total: before.total, counts: before.counts, causeCounts: before.causeCounts,
      conflicts: before.conflicts.slice(0, 3).map(describeConflict),
      holdLaneOverlaps: before.holdLaneOverlaps,
    },
    after: {
      total: after.total, counts: after.counts, causeCounts: after.causeCounts,
      holdLaneOverlaps: after.holdLaneOverlaps.length,
    },
    ok: gate.ok, iterations: gate.iterations,
    dropped: gate.dropped, downgraded: gate.downgraded,
    atomic: isAtomic(gate.notes),
    notes: gate.notes.map((note) =>
      `${note.type}@${note.lane + 1}${note.chordSize ? '/' + note.chordSize : ''}`),
  };
  outcome.pass = after.total === 0 && after.holdLaneOverlaps.length === 0 &&
    gate.ok && gate.iterations <= 3 && outcome.atomic &&
    (item.expectBefore ? before.total > 0 : true);
  report.controlled.push(outcome);
  report.checks[`受控：${item.name}`] = outcome.pass;
  console.log(`[受控 ${item.name}] before=${before.total}/${formatCounts(before.counts)} ` +
    `after=${after.total} ok=${gate.ok} iter=${gate.iterations} ` +
    `drop=${gate.dropped} down=${gate.downgraded} atomic=${outcome.atomic} ` +
    `notes=${outcome.notes.join(' ')}`);
  for (const conflict of outcome.before.conflicts.slice(0, 2)) {
    console.log(`  t=${conflict.time} fingers=${conflict.fingers} held=[${conflict.held}] ` +
      `fresh=[${conflict.freshLanes}] cause=${conflict.primaryCause} ` +
      `holds=${conflict.holds.map((h) =>
        `${h.id} head=${h.headTime} tail=${h.tailTime} end=${h.fingerEnd}`).join(';')}`);
  }
}
setHoldTailPaddingMs(0);

const allGenerated = [...report.twoFinger, ...report.standard, ...report.multi];
report.checks['双指5首 required>2 时刻为0'] = report.twoFinger.length === 5 &&
  report.twoFinger.every((item) => item.overLimitMoments === 0 && item.conflicts.total === 0);
report.checks['双指5首含 Hold 与多 Hold 样本'] = report.twoFinger.some((item) => item.holds > 0) &&
  report.twoFinger.some((item) => item.holds >= 2);
report.checks['标准上限3'] = report.standard.length === 5 &&
  report.standard.every((item) => item.limit === 3 && item.maxRequired <= 3 &&
    item.overLimitMoments === 0 && item.conflicts.total === 0);
report.checks['多指上限5'] = report.multi.length === 5 &&
  report.multi.every((item) => item.limit === 5 && item.maxRequired <= 5 &&
    item.overLimitMoments === 0 && item.conflicts.total === 0);
report.checks['最终输出 0 时间轴冲突 / 0 同轨重叠'] = allGenerated.every((item) =>
  item.gate.finalConflicts === 0 && item.gate.holdLaneOverlaps === 0 &&
  item.holdLaneConflicts === 0 && item.conflicts.total === 0);
report.checks['每道闸门迭代≤3'] = allGenerated.every((item) => item.gate.maxSingleGateIterations <= 3);
report.checks['闸门后所有阶段无残留冲突'] = allGenerated.every((item) =>
  item.gate.postGateStages.every((stage) => stage.total === 0) &&
  (!item.finalStage || (item.finalStage.total === 0 && item.finalStage.forbidden === 0)));
report.checks['Chord完整且Hold无头有尾'] = allGenerated.every((item) =>
  item.atomic && item.incompleteChords === 0);
report.classification.mainCause = topCause(report.classification.primaryCauseCounts);
report.classification.mainLegacyCategory = topCause(report.classification.primaryCounts);

console.log('分类统计（gate-before 累计）:',
  `total=${report.classification.total}`, formatCounts(report.classification.counts),
  `主类=${report.classification.mainLegacyCategory}`);
console.log('成因统计（A-E 口径）:', formatCounts(report.classification.causeCounts),
  `主因(可重叠)=${topCause(report.classification.causeCounts)}`,
  `主因(单选)=${report.classification.mainCause}`);
console.log('全部检查:', JSON.stringify(report.checks));
writeFileSync(outPath, JSON.stringify(report, null, 2));
const pass = Object.values(report.checks).every(Boolean);
console.log(`PASS=${pass} report=${outPath}`);
process.exitCode = pass ? 0 : 1;
