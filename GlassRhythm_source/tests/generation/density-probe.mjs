/**
 * 密度双层控制探针：段落基准区间 + 局部强度修正。
 * 用法：node tests/generation/density-probe.mjs [--out=tests/generation/density_report.json]
 * 覆盖强开头 / 主歌突强上探 / 弱副歌下探 / 渐变约束 / 开关 A/B 与真实音频校验。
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
const outPath = resolve(String(args.out || join(here, 'density_report.json')));
const bundlePath = join(here, '.density.bundle.mjs');

await build({
  entryPoints: [join(here, '..', '_genstats-entry.ts')],
  outfile: bundlePath,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  external: ['node:*'],
  logLevel: 'warning',
});
globalThis.requestAnimationFrame ??= (cb) => setTimeout(() => cb(Date.now()), 0);
const {
  allocateNpmBarTargets,
  applyStrengthDensity,
  setStrengthCorrection,
  resolveChartConfig,
  runGeneration,
} = await import(pathToFileURL(bundlePath).href);

const config = resolveChartConfig({ difficulty: 'normal' }, 0.5);
const report = { checks: {}, cases: {} };
const check = (name, ok, detail) => {
  report.checks[name] = Boolean(ok);
  if (!ok) console.error(`FAIL ${name}`, JSON.stringify(detail));
};

const labelsOf = (label, bars) => Array.from({ length: bars }, () => label);
const targetsOf = (value, bars) => Array.from({ length: bars }, () => value);
const verseMin = 4;
const chorusMin = 7;

// 1. 强节奏开头：intro 平均强度 > 0.65 时，前 8 小节至少达到 verse 下限
setStrengthCorrection(true);
const introLabels = [...labelsOf('intro', 8), ...labelsOf('verse', 8)];
const intro = applyStrengthDensity(
  introLabels,
  [...targetsOf(2, 8), ...targetsOf(5, 8)],
  [...targetsOf(0.8, 8), ...targetsOf(0.5, 8)],
  config,
);
report.cases.strongIntro = intro.targets.slice(0, 8).map((target, i) => ({
  bar: i,
  target,
  adjustment: intro.infos[i].adjustment,
}));
check('强节奏开头不低于 verse 下限', intro.targets.slice(0, 8).every((t) => t >= verseMin),
  report.cases.strongIntro);
check('强节奏开头标记为 intro_boost',
  intro.infos.slice(0, 8).every((item) => item.adjustment === 'intro_boost'),
  intro.infos.slice(0, 8).map((item) => item.adjustment));

// 2. 主歌突强：最多连续 2 小节点上探到 chorus 下限
const verseLabels = labelsOf('verse', 10);
const upreach = applyStrengthDensity(
  verseLabels,
  targetsOf(5, 10),
  [0.95, 0.95, 0.95, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
  config,
);
report.cases.verseUpreach = upreach.targets.map((target, i) => ({
  bar: i, target, adjustment: upreach.infos[i].adjustment,
}));
const upBars = upreach.targets.map((t, i) => (t >= chorusMin ? i : -1)).filter((i) => i >= 0);
check('主歌上探到 chorus 下限', upBars.length === 2 && upBars[0] === 0 && upBars[1] === 1,
  report.cases.verseUpreach);
check('上探不超过连续 2 小节',
  upreach.targets.filter((t) => t >= chorusMin).length <= 2,
  upreach.targets);

// 3. 弱副歌：strength<0.3 时下探 1~2 note
const chorusLabels = labelsOf('chorus', 8);
const dip = applyStrengthDensity(
  chorusLabels,
  targetsOf(8, 8),
  [0.15, 0.25, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7],
  config,
);
report.cases.chorusDip = dip.targets.map((target, i) => ({
  bar: i, target, adjustment: dip.infos[i].adjustment,
}));
check('弱副歌允许下探且标记 chorus_dip',
  dip.targets[0] <= chorusMin - 2 && dip.targets[1] <= chorusMin - 1 &&
  dip.infos[0].adjustment === 'chorus_dip',
  report.cases.chorusDip);
check('强副歌不被强行下探', dip.targets.slice(2).every((t) => t >= chorusMin - 1),
  dip.targets.slice(2));

// 4. 渐变约束：目标密度相邻差 <=3
const zigzag = applyStrengthDensity(
  labelsOf('verse', 8),
  targetsOf(5, 8),
  [0.95, 0.05, 0.95, 0.05, 0.95, 0.05, 0.95, 0.05],
  config,
);
const maxDelta = Math.max(...zigzag.targets.slice(1)
  .map((t, i) => Math.abs(t - zigzag.targets[i])));
check('相邻小节目标密度差 <=3', maxDelta <= 3, { maxDelta, targets: zigzag.targets });

// 5. 开关对比：关闭后目标完全回退到段落基准
setStrengthCorrection(false);
const off = applyStrengthDensity(
  verseLabels,
  [4, 5, 6, 7, 8, 7, 6, 5, 4, 4],
  targetsOf(0.95, 10),
  config,
);
check('关闭强度修正后只按段落基准',
  off.targets.every((t, i) => t === [4, 5, 6, 7, 8, 7, 6, 5, 4, 4][i]),
  off.targets);
setStrengthCorrection(true);

// 6. 真实音频 A/B：开关影响目标与物量，开启时校验四项全部通过
function readWav(path) {
  const b = readFileSync(path);
  let offset = 12;
  let channels = 1;
  let sampleRate = 44100;
  let bits = 16;
  let dataOffset = -1;
  let dataLength = 0;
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
const on = await runGeneration(samples, sampleRate, 'normal');
setStrengthCorrection(false);
const baseline = await runGeneration(samples, sampleRate, 'normal');
setStrengthCorrection(true);
report.cases.realAudio = {
  onNotes: on.notes,
  offNotes: baseline.notes,
  changedBars: on.barDensity.filter((item, i) =>
    item.target !== baseline.barDensity[i]?.target).length,
  validation: on.densityValidation,
};
// NPM 目标总量固定后，强度修正只改变分配比例；用受控权重验证它仍然生效
const flatAlloc = allocateNpmBarTargets(
  labelsOf('verse', 8), targetsOf(5, 8), targetsOf(0.5, 8), config, 16,
);
const variedAlloc = allocateNpmBarTargets(
  labelsOf('verse', 8), targetsOf(5, 8),
  [0.9, 0.8, 0.7, 0.6, 0.4, 0.3, 0.2, 0.1], config, 16,
);
report.cases.npmAllocation = {
  flat: flatAlloc.targets, varied: variedAlloc.targets, totalTarget: flatAlloc.totalTarget,
};
check('强度分改变 NPM 分配比例但总量不变',
  flatAlloc.targets.some((value, i) => value !== variedAlloc.targets[i]) &&
  flatAlloc.totalTarget === variedAlloc.totalTarget,
  report.cases.npmAllocation);
check('真实音频 NPM 目标总量按时长分配',
  on.npm.totalNotes > 0 && on.npm.barTargets.length === on.barDensity.length,
  { npm: on.npm, bars: on.barDensity.length });
check('四项密度校验通过',
  on.densityValidation.strongIntro && on.densityValidation.adjacentDelta &&
  on.densityValidation.highScoreDrop && on.densityValidation.baselineRespect,
  on.densityValidation);

writeFileSync(outPath, JSON.stringify(report, null, 2));
const failed = Object.entries(report.checks).filter(([, ok]) => !ok).map(([name]) => name);
if (failed.length) {
  console.error(`❌ 密度探针失败：${failed.join(' / ')}`);
  process.exitCode = 1;
} else {
  console.log('✅ 密度双层控制探针全部通过');
}
