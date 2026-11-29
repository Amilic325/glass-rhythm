/**
 * NPM 目标探针：同一首歌五档实际 NPM / 段落分布 / 高分候选丢弃率 / 双指警告。
 * 用法：node tests/generation/npm-probe.mjs [--file=...wav] [--out=...json]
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
const bundlePath = join(here, '.npm.bundle.mjs');
await build({
  entryPoints: [join(here, '..', '_genstats-entry.ts')],
  outfile: bundlePath, bundle: true, platform: 'node', format: 'esm',
  target: 'node20', external: ['node:*'], logLevel: 'warning',
});
globalThis.requestAnimationFrame ??= (cb) => setTimeout(() => cb(Date.now()), 0);
const { runGeneration, MASTER_RULES } = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`);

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

const RANGES = {
  easy: [50, 70, 60], normal: [85, 115, 100], hard: [130, 170, 150],
  expert: [180, 220, 200], master: [250, 310, 280],
};
const wavPath = resolve(String(args.file || join(root, 'public', 'test-beat-120bpm.wav')));
const { samples, sampleRate } = readWav(wavPath);
const report = { file: wavPath, durationSec: samples.length / sampleRate, checks: {}, cases: {} };
const check = (name, ok, detail) => {
  report.checks[name] = Boolean(ok);
  if (!ok) console.error(`FAIL ${name}`, JSON.stringify(detail).slice(0, 900));
};

for (const difficulty of Object.keys(RANGES)) {
  const result = await runGeneration(samples, sampleRate, difficulty);
  const npm = result.npm;
  const [min, max, target] = RANGES[difficulty];
  report.cases[difficulty] = {
    targetNpm: npm.targetNpm, actualNpm: Number(npm.actualNpm.toFixed(1)),
    totalNotes: npm.totalNotes, targetNotes: npm.targetNotes,
    inRange: npm.inRange, reasons: npm.reasons, warnings: npm.warnings,
    highScoreDropRate: Number(npm.highScoreDropRate.toFixed(3)),
    sections: npm.sections.map((item) => ({
      label: item.label, actualNpm: Number(item.actualNpm.toFixed(1)),
    })),
    barTargets: npm.barTargets, barActual: npm.barActual,
    master: difficulty === 'master' ? result.master : undefined,
    fingerViolations: result.fingerViolations,
  };
  check(`${difficulty} 配置目标=${target}`, npm.targetNpm === target, report.cases[difficulty]);
  check(`${difficulty} 实际 NPM 落在 ${min}~${max}`,
    npm.actualNpm >= min - 1e-6 && npm.actualNpm <= max + 1e-6, report.cases[difficulty]);
  check(`${difficulty} 高分候选丢弃率≤10%`, npm.highScoreDropRate <= 0.1 + 1e-9,
    { highScoreDropRate: npm.highScoreDropRate });
  check(`${difficulty} 逐小节目标/实际数量一致`,
    npm.barTargets.length === npm.barActual.length && npm.barTargets.length > 0,
    { targets: npm.barTargets.length, actual: npm.barActual.length });
  if (difficulty !== 'master') {
    check(`${difficulty} 不启用 Master 多指硬性要求`, result.master == null,
      { master: result.master });
  }
}

const masterCase = report.cases.master.master;
check('Master 短音频仍输出专项统计', masterCase != null, masterCase);
check('Master 短音频无连续两小节满密度', masterCase && masterCase.fullBarPairs === 0,
  { fullBarPairs: masterCase?.fullBarPairs });

// 多指硬约束需要足够的 Chord 预算：16s 测试音频在 310 NPM 封顶下无法同时满足
// “四键+≥5”与“Chord note ≤30%”，因此用同曲循环 3 次（约 48s）验证硬性配额。
const repeatSamples = (source, times) => {
  const output = new Float32Array(source.length * times);
  for (let i = 0; i < times; i++) output.set(source, i * source.length);
  return output;
};
const masterLong = await runGeneration(repeatSamples(samples, 3), sampleRate, 'master');
const masterMulti = masterLong.master;
report.cases.masterExtended = {
  durationSec: Number(masterLong.durationSec.toFixed(2)),
  actualNpm: Number(masterLong.npm.actualNpm.toFixed(1)),
  inRange: masterLong.npm.inRange,
  fingerViolations: masterLong.fingerViolations,
  forbiddenShapes: masterLong.forbiddenShapes,
  incompleteChords: masterLong.incompleteChords,
  master: masterMulti,
};
check('Master 扩展同曲实际 NPM 落在 250～310',
  masterLong.npm.actualNpm >= 250 && masterLong.npm.actualNpm <= 310,
  report.cases.masterExtended);
const [minTriple, maxTriple] = MASTER_RULES.triplePlusRatio;
check('Master 三键及以上 Chord 占比 40%～60%',
  masterMulti && masterMulti.triplePlusRatio >= minTriple - 1e-9 &&
  masterMulti.triplePlusRatio <= maxTriple + 1e-9,
  { ratio: masterMulti?.triplePlusRatio, groups: masterMulti?.triplePlusGroups,
    warnings: masterMulti?.warnings });
check('Master 四键及以上 Chord ≥5 次',
  masterMulti && masterMulti.quadPlusGroups >= MASTER_RULES.quadPlusMin,
  { quadPlus: masterMulti?.quadPlusGroups, warnings: masterMulti?.warnings });
check('Master 五键及以上 Chord 只在最强高潮且前后隔离',
  masterMulti && masterMulti.highTierClimaxOnly,
  { climaxBars: masterMulti?.climaxBars, quint: masterMulti?.quintGroups,
    sext: masterMulti?.sextGroups });
check('Master 四/五/六键 Chord 不超全曲配额',
  masterMulti &&
  masterMulti.quadPlusGroups <= MASTER_RULES.maxChordsBySize[4] &&
  masterMulti.quintGroups <= MASTER_RULES.maxChordsBySize[5] &&
  masterMulti.sextGroups <= MASTER_RULES.maxChordsBySize[6],
  { quadPlus: masterMulti?.quadPlusGroups, quint: masterMulti?.quintGroups,
    sext: masterMulti?.sextGroups, caps: MASTER_RULES.maxChordsBySize });
check('Master 保留每两小节半拍空隙', masterMulti && masterMulti.gapSlots > 0,
  { gapSlots: masterMulti?.gapSlots });
check('Master 无连续两小节满密度', masterMulti && masterMulti.fullBarPairs === 0,
  { fullBarPairs: masterMulti?.fullBarPairs });
check('Master 跨手型两键只在 build/drop', masterMulti &&
  masterMulti.crossShapeBySection.verse === 0 && masterMulti.crossShapeBySection.outro === 0,
  masterMulti?.crossShapeBySection);
check('Master 无指法硬约束违例', masterLong.fingerViolations === 0 &&
  masterLong.forbiddenShapes === 0,
  { fingerViolations: masterLong.fingerViolations, forbiddenShapes: masterLong.forbiddenShapes });
check('Master 无缺轨 Chord / 无头有尾 Hold',
  masterLong.incompleteChords === 0 && masterLong.validation.nullHeadTime === 0 &&
  masterLong.validation.orphanTail === 0 && masterLong.validation.tailBeforeHead === 0 &&
  masterLong.validation.invalidDuration === 0,
  masterLong.validation);

// 双指 + Expert：若达不到目标必须给出明确警告
const twoFinger = await runGeneration(samples, sampleRate, 'expert', { fingerDifficulty: 'two' });
report.cases.expertTwoFinger = {
  actualNpm: Number(twoFinger.npm.actualNpm.toFixed(1)),
  inRange: twoFinger.npm.inRange,
  warnings: twoFinger.npm.warnings,
  noteCount: twoFinger.notes,
};
check('双指 Expert 未达标时输出明确警告', twoFinger.npm.inRange ||
  twoFinger.npm.warnings.some((line) => /双指.*Expert.*不可达/.test(line)),
  report.cases.expertTwoFinger);
check('双指 Expert 仍可生成合规谱面', twoFinger.npm.inRange && twoFinger.notes > 0,
  report.cases.expertTwoFinger);
check('Expert 不启用 Master 多指硬性要求', twoFinger.master == null,
  { master: twoFinger.master });

const masterTwoFinger = await runGeneration(samples, sampleRate, 'master', {
  fingerDifficulty: 'two',
});
report.cases.masterTwoFinger = {
  actualNpm: Number(masterTwoFinger.npm.actualNpm.toFixed(1)),
  inRange: masterTwoFinger.npm.inRange,
  warnings: masterTwoFinger.npm.warnings,
  master: masterTwoFinger.master,
};
check('Master + 双指显示明确提示（不阻止选择）',
  masterTwoFinger.npm.warnings.some((line) =>
    line.includes('Master 设计为多指谱面，双指可能无法完整游玩')),
  report.cases.masterTwoFinger);
check('Master + 双指不达标时输出原因',
  masterTwoFinger.npm.inRange ||
  masterTwoFinger.npm.warnings.some((line) => /低于|不可达|多指/.test(line)),
  report.cases.masterTwoFinger);

// 受控不可达用例：强制 400ms 最小间隔 + 双指，必须显式警告且说明原因
const blocked = await runGeneration(samples, sampleRate, 'expert', {
  fingerDifficulty: 'two', minGapMs: 400,
});
report.cases.expertBlocked = {
  actualNpm: Number(blocked.npm.actualNpm.toFixed(1)),
  inRange: blocked.npm.inRange,
  warnings: blocked.npm.warnings,
  reasons: blocked.npm.reasons,
};
check('不可达时输出“双指 + Expert … 不可达”警告',
  !blocked.npm.inRange && blocked.npm.warnings.some((line) =>
    /双指 \+ Expert 目标 200 NPM 不可达/.test(line)), report.cases.expertBlocked);
check('不可达原因包含最小间隔 / 指法上限',
  blocked.npm.reasons.some((line) => /最小间隔|指法上限/.test(line)), report.cases.expertBlocked);

writeFileSync(String(args.out || join(here, 'npm_report.json')), JSON.stringify(report, null, 2));
const failed = Object.entries(report.checks).filter(([, ok]) => !ok).map(([name]) => name);
if (failed.length) {
  console.error(`❌ NPM 探针失败：${failed.join(' / ')}`);
  process.exitCode = 1;
} else {
  console.log('✅ NPM 五档探针全部通过');
}
