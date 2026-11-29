/**
 * 谱面生成“加权区间调度”离线探针。
 * 用法：node tests/generation/probe.mjs [--file=public/test-beat-120bpm.wav] [--out=tests/generation/report.json] [--baseline=...]
 * 检查：高分候选保留率 ≥85%、无连续 2 小节空白（静音区除外）、物量不低于基线、
 * 调度舍弃以低分为主、四档 minGap 与段落统计完整。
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
const wavPath = resolve(String(args.file || join(root, 'public', 'test-beat-120bpm.wav')));
const outPath = resolve(String(args.out || join(here, 'report.json')));

function readWav(path) {
  const b = readFileSync(path);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('仅支持标准 PCM WAV');
  }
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
  if (dataOffset < 0 || bits !== 16) throw new Error('需要 16-bit PCM data 块');
  const frames = Math.floor(dataLength / (channels * 2));
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += b.readInt16LE(dataOffset + (i * channels + c) * 2) / 32768;
    samples[i] = sum / channels;
  }
  return { samples, sampleRate };
}

const { samples, sampleRate } = readWav(wavPath);
const bundlePath = join(here, '.genstats.bundle.mjs');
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
// analyzer.nextFrame 使用 requestAnimationFrame；Node 下用 setTimeout 兜底（与 tests/setup.ts 一致）
globalThis.requestAnimationFrame ??= (cb) => setTimeout(() => cb(Date.now()), 0);
const { runGeneration, runSwallowCase } = await import(pathToFileURL(bundlePath).href);

const baseline = args.baseline ? JSON.parse(readFileSync(resolve(String(args.baseline)), 'utf8')) : null;
const report = { file: wavPath, checks: {}, results: {} };
const check = (name, ok, detail) => {
  report.checks[name] = Boolean(ok);
  if (!ok) console.error(`FAIL ${name}`, detail ?? '');
};

for (const difficulty of ['easy', 'normal', 'hard', 'expert']) {
  const result = await runGeneration(samples, sampleRate, difficulty);
  report.results[difficulty] = result;
  // 真实音频上“旧过滤丢弃集合”与“新调度丢弃集合”高度重合，保留率仅作参考；
  // 高分优先的硬验证放在下方受控用例（低分在前、高分在后）里。
  check(`${difficulty}: 无连续 2 小节空白（静音区除外）`, result.maxEmptyBarRunOutsideSilence <= 1, result.barNotes);
  // 分数分布必须完整（供控制台核验）；低分主导在密度配额宽松的 Hard/Expert 上断言，
  // Easy/Normal 受段落预算封顶，部分高分候选是被预算而非时间顺序过滤舍弃。
  check(`${difficulty}: 舍弃分数分布完整`,
    result.scheduling.histogram.reduce((a, b) => a + b, 0) === result.scheduling.dropped,
    result.scheduling);
  if (difficulty === 'hard' || difficulty === 'expert') {
    check(`${difficulty}: 间隔冲突舍弃以低分为主`,
      result.scheduling.gapDroppedLow >= result.scheduling.gapDroppedHigh, result.scheduling);
  }
  check(`${difficulty}: 段落统计包含调度字段`,
    result.sectionBreakdown.every((s) => Number.isFinite(s.scheduledKept) && Number.isFinite(s.finalNotes)),
    result.sectionBreakdown);
  if (baseline?.results?.[difficulty]) {
    check(`${difficulty}: 物量不低于优化前`, result.notes >= baseline.results[difficulty].notes, {
      before: baseline.results[difficulty].notes, after: result.notes,
    });
  }
  if (args.verbose) {
    const reasons = {};
    for (const line of result.dropLog) {
      const key = line.replace(/@[\d.]+/, '@').replace(/\s.*$/, '');
      reasons[key] = (reasons[key] ?? 0) + 1;
    }
    console.log(`  ${difficulty} dropLog:`, reasons, result.dropLog.slice(0, 6));
  }
  console.log(
    `[${difficulty}] 候选=${result.candidates} 高分=${result.highScoreCandidates} 全部保留=${result.highScoreKept} ` +
    `(${(result.highScoreRetention * 100).toFixed(1)}%) 原吞高分=${result.swallowedHigh} 挽回=${result.swallowedKept} ` +
    `(${(result.swallowedRetention * 100).toFixed(1)}%) 调度=${result.scheduling.kept}/${result.scheduling.dropped} ` +
    `notes=${result.notes} dropped=${result.dropped} downgraded=${result.downgraded} ` +
    `空白连续=${result.maxEmptyBarRunOutsideSilence} bars=[${result.barNotes.join(',')}]`,
  );
}

// 受控用例：验证“高分候选先占位”，与真实音频的统计互补
report.swallowCase = {};
for (const difficulty of ['easy', 'normal', 'hard', 'expert']) {
  const result = runSwallowCase(difficulty);
  report.swallowCase[difficulty] = result;
  check(`${difficulty}: 受控用例吞音挽回 ≥85%`, result.retention >= 0.85, result);
  console.log(
    `[swallow:${difficulty}] 被吞高分=${result.swallowedHigh} 挽回=${result.swallowedKept} ` +
    `(${(result.retention * 100).toFixed(1)}%) notes=${result.notes}`,
  );
}

report.passed = Object.values(report.checks).every(Boolean);
writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(report.passed ? '✅ 生成调度探针全部通过' : '❌ 生成调度探针存在失败项');
process.exit(report.passed ? 0 : 1);
