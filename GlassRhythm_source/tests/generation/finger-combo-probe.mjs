/**
 * 指法选项语义探针：
 * - Expert + 双指 ×5：任意时刻所需手数 >2 的时间点必须为 0；
 * - Master + 双指：明确警告且不产生缺轨 Chord；
 * - Easy + 多指：仍以单 / 双键为主；
 * - 组合提示：同时按键上限与 NPM 范围正确显示。
 * 用法：node tests/generation/finger-combo-probe.mjs [--file=...wav] [--out=...json]
 */
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const args = Object.fromEntries(process.argv.slice(2).map((item) => {
  const [key, ...rest] = item.replace(/^--/, '').split('=');
  return [key, rest.join('=') || true];
}));
const bundlePath = join(here, '.finger-combo.bundle.mjs');
await build({
  entryPoints: [join(here, '..', '_genstats-entry.ts')],
  outfile: bundlePath, bundle: true, platform: 'node', format: 'esm',
  target: 'node20', external: ['node:*'], logLevel: 'warning',
});
globalThis.requestAnimationFrame ??= (cb) => setTimeout(() => cb(Date.now()), 0);
const {
  runGeneration, describeCombination, getFingerPreset,
} = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`);

function readWav(path) {
  const b = readFileSync(path);
  let offset = 12, channels = 1, sampleRate = 44100, bits = 16, dataOffset = -1, dataLength = 0;
  while (offset + 8 <= b.length) {
    const id = b.toString('ascii', offset, offset + 4);
    const size = b.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      channels = b.readUInt16LE(offset + 10);
      sampleRate = b.readUInt32LE(offset + 12);
      bits = b.readUInt16LE(offset + 22);
    } else if (id === 'data') {
      dataOffset = offset + 8;
      dataLength = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (dataOffset < 0 || bits !== 16) throw new Error('需要 16-bit PCM WAV');
  const frames = Math.floor(dataLength / (channels * 2));
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += b.readInt16LE(dataOffset + (i * channels + c) * 2) / 32768;
    samples[i] = sum / channels;
  }
  return { samples, sampleRate };
}

const wavPath = resolve(String(args.file || join(root, 'public', 'test-beat-120bpm.wav')));
const { samples, sampleRate } = readWav(wavPath);
const report = { file: wavPath, durationSec: samples.length / sampleRate, checks: {}, cases: {} };
const check = (name, ok, detail) => {
  report.checks[name] = Boolean(ok);
  if (!ok) console.error(`FAIL ${name}`, JSON.stringify(detail).slice(0, 900));
};

const expertTwo = [];
for (const seed of [11, 12, 13, 14, 15]) {
  const result = await runGeneration(samples, sampleRate, 'expert', {
    fingerDifficulty: 'two', laneCount: 6, seed,
  });
  expertTwo.push({
    seed,
    notes: result.notes,
    actualNpm: Number(result.npm.actualNpm.toFixed(1)),
    inRange: result.npm.inRange,
    fingerMax: result.fingerMax,
    fingerLimit: result.fingerLimit,
    conflictTotal: result.conflictTotal,
    fingerViolations: result.fingerViolations,
    incompleteChords: result.incompleteChords,
    forbiddenShapes: result.forbiddenShapes,
    warnings: [...result.npm.warnings, ...(result.master?.warnings ?? [])],
  });
}
report.cases.expertTwo = expertTwo;
check('Expert + 双指 ×5 均生成非空谱面', expertTwo.every((item) => item.notes > 0),
  expertTwo.map((item) => ({ seed: item.seed, notes: item.notes })));
check('Expert + 双指所需手数 >2 的时间点数为 0',
  expertTwo.every((item) => item.fingerMax <= 2 && item.conflictTotal === 0 &&
    item.fingerViolations === 0),
  expertTwo.map((item) => ({ seed: item.seed, max: item.fingerMax,
    conflicts: item.conflictTotal, violations: item.fingerViolations })));
check('Expert + 双指无缺轨 Chord / 违禁手型',
  expertTwo.every((item) => item.incompleteChords === 0 && item.forbiddenShapes === 0),
  expertTwo.map((item) => ({ seed: item.seed, incomplete: item.incompleteChords,
    shapes: item.forbiddenShapes })));
check('Expert + 双指 NPM 不可达时给出警告与实际 NPM',
  expertTwo.every((item) => item.inRange ||
    (item.actualNpm > 0 && item.warnings.some((line) => /不可达|NPM/.test(line)))),
  expertTwo.map((item) => ({ seed: item.seed, npm: item.actualNpm, warnings: item.warnings })));

const masterTwo = await runGeneration(samples, sampleRate, 'master', {
  fingerDifficulty: 'two', laneCount: 6, seed: 21,
});
report.cases.masterTwo = {
  notes: masterTwo.notes,
  fingerMax: masterTwo.fingerMax,
  conflictTotal: masterTwo.conflictTotal,
  incompleteChords: masterTwo.incompleteChords,
  warnings: [...masterTwo.npm.warnings, ...(masterTwo.master?.warnings ?? [])],
};
check('Master + 双指输出明确多指警告',
  report.cases.masterTwo.warnings.some((line) =>
    /Master 设计为多指谱面|Master 三键及以上|Master 四键及以上/.test(line)),
  report.cases.masterTwo.warnings);
check('Master + 双指不产生缺轨 Chord 且手数 ≤2',
  masterTwo.incompleteChords === 0 && masterTwo.fingerMax <= 2 && masterTwo.conflictTotal === 0,
  report.cases.masterTwo);

const easyMulti = await runGeneration(samples, sampleRate, 'easy', {
  fingerDifficulty: 'multi', laneCount: 6, seed: 31,
});
const moments = easyMulti.fingerDistribution.reduce((sum, count) => sum + count, 0);
const lowHands = (easyMulti.fingerDistribution[1] ?? 0) + (easyMulti.fingerDistribution[2] ?? 0);
report.cases.easyMulti = {
  notes: easyMulti.notes,
  fingerMax: easyMulti.fingerMax,
  fingerLimit: easyMulti.fingerLimit,
  lowHandRatio: moments ? Number((lowHands / moments).toFixed(3)) : 0,
  distribution: easyMulti.fingerDistribution,
};
check('Easy + 多指仍以单 / 双键为主',
  easyMulti.notes > 0 && report.cases.easyMulti.lowHandRatio >= 0.9 &&
  easyMulti.fingerMax <= getFingerPreset('multi', 6).maxConcurrent,
  report.cases.easyMulti);

const combos = {
  expertTwo: describeCombination({
    laneCount: 6, fingerMode: 'two', difficulty: 'expert', judgePreset: 'standard',
  }),
  normalStandard: describeCombination({
    laneCount: 6, fingerMode: 'standard', difficulty: 'normal', judgePreset: 'standard',
  }),
  masterMulti: describeCombination({
    laneCount: 6, fingerMode: 'multi', difficulty: 'master', judgePreset: 'expert',
  }),
};
report.cases.combinations = combos;
check('设置面板组合上限显示 2 / 3 / 5',
  combos.expertTwo.maxConcurrent === 2 && combos.normalStandard.maxConcurrent === 3 &&
  combos.masterMulti.maxConcurrent === 5 &&
  combos.expertTwo.summary.includes('≤2') && combos.normalStandard.summary.includes('≤3') &&
  combos.masterMulti.summary.includes('≤5'), combos);
check('设置面板组合 NPM 范围显示正确',
  combos.expertTwo.npmRange === '180～220' && combos.normalStandard.npmRange === '85～115' &&
  combos.masterMulti.npmRange === '250～310', combos);

const failed = Object.entries(report.checks).filter(([, ok]) => !ok).map(([name]) => name);
report.summary = { passed: failed.length === 0, failed };
if (args.out) writeFileSync(resolve(String(args.out)), JSON.stringify(report, null, 2));
console.log(`[finger-combo] ${failed.length === 0 ? 'PASS' : 'FAIL'} ` +
  `checks=${Object.keys(report.checks).length - failed.length}/${Object.keys(report.checks).length}`);
if (failed.length) {
  console.error(`[finger-combo] failed: ${failed.join(', ')}`);
  process.exitCode = 1;
}
