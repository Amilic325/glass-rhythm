/**
 * 云端 Expert + 双指生成探针：5 段不同长度测试音频，逐段复核手数冲突与 Chord/Hold 原子性。
 * 用法：node tests/generation/finger-cloud-probe.mjs --file=<abs html> [--out=<json>]
 */
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).map((s) => {
  const i = s.indexOf('=');
  return i < 0 ? [s.replace(/^--/, ''), true] : [s.slice(2, i), s.slice(i + 1)];
}));
if (!args.file) throw new Error('--file is required');
const outPath = resolve(String(args.out || 'tests/generation/finger_cloud_report.json'));
const edge = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => existsSync(p));
if (!edge) throw new Error('Edge executable not found');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const bundlePath = join(here, '.finger.bundle.mjs');
await build({
  entryPoints: [join(here, '..', '_finger-entry.ts')], outfile: bundlePath,
  bundle: true, platform: 'node', format: 'esm', target: 'node20',
  external: ['node:*'], logLevel: 'warning',
});
globalThis.requestAnimationFrame ??= (cb) => setTimeout(() => cb(Date.now()), 0);
const { scanFingerConflicts, getFingerPreset } = await import(pathToFileURL(bundlePath).href);

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : res(msg.result);
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) throw new Error('Runtime.evaluate: ' + JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
}

const profile = mkdtempSync(join(tmpdir(), 'gr-finger-cloud-'));
const child = spawn(edge, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--autoplay-policy=no-user-gesture-required', '--allow-file-access-from-files',
  '--mute-audio', '--hide-scrollbars', '--window-size=390,844', 'about:blank',
], { stdio: 'ignore', windowsHide: true });

let port = 0;
for (let i = 0; i < 100 && !port; i++) {
  const pf = join(profile, 'DevToolsActivePort');
  if (existsSync(pf)) port = Number(readFileSync(pf, 'utf8').split('\n')[0]);
  if (!port) await sleep(100);
}
if (!port) throw new Error('DevTools port not available');
let target;
for (let i = 0; i < 50 && !target; i++) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  target = list.find((t) => t.type === 'page');
  if (!target) await sleep(100);
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
const cdp = new CDP(ws);
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Page.navigate', { url: pathToFileURL(resolve(args.file)).href });
for (let i = 0; i < 100; i++) {
  const ready = await cdp.eval(`Boolean(window.__glassApi && window.__GlassDifficultyV2 &&
    window.__glassMakeTestAudio)`);
  if (ready) break;
  await sleep(100);
}

const result = await cdp.eval(`(async () => {
  const D = window.__GlassDifficultyV2;
  window.__glassApi.applyChartDifficulty('expert');
  window.__glassApi.applyFinger('two');
  const inputs = [];
  const base = window.__glassMakeTestAudio();
  for (let repeat = 1; repeat <= 5; repeat++) {
    let bytes = base;
    if (repeat > 1) {
      const payload = base.slice(44);
      const out = new Uint8Array(44 + payload.length * repeat);
      out.set(base.slice(0, 44), 0);
      for (let i = 0; i < repeat; i++) out.set(payload, 44 + i * payload.length);
      const u32 = (off, v) => { out[off]=v&255; out[off+1]=(v>>>8)&255; out[off+2]=(v>>>16)&255; out[off+3]=(v>>>24)&255; };
      u32(4, out.length - 8); u32(40, payload.length * repeat);
      bytes = out;
    }
    const input = document.getElementById('audioInput');
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'finger-' + repeat + '.wav', { type: 'audio/wav' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 500));
    await window.__glassApi.generate();
    const chart = window.__glassApi.getChart();
    const cfg = chart.config;
    const compact = chart.notes.map((n) => ({
      id: n.id, type: n.type, time: n.time, lane: n.lane, reason: n.reason || '',
      ...(n.type === 'chord' ? { chordId: n.chordId, chordSize: n.chordSize } : {}),
      ...(n.type === 'hold' ? { headTime: n.headTime, tailTime: n.tailTime, duration: n.duration } : {}),
    }));
    inputs.push({
      repeat, notes: chart.notes.length, fingerDifficulty: cfg.fingerDifficulty,
      maxConcurrent: chart.stats.finger.maxConcurrent, limit: chart.stats.finger.limit,
      violations: chart.stats.finger.violations,
      cloudScanner: typeof D.scanFingerConflicts === 'function',
      cfg: { difficulty: cfg.fingerDifficulty, handShapeConstraint: cfg.handShapeConstraint, laneCount: cfg.laneCount },
      chartNotes: compact,
    });
  }
  return { version: window.__GR_DENSITY_VERSION, songs: inputs };
})()`, true);

for (const song of result.songs) {
  const report = scanFingerConflicts(song.chartNotes, {
    ...song.cfg,
    maxConcurrent: getFingerPreset('two', song.cfg.laneCount).maxConcurrent,
  });
  song.conflicts = { total: report.total, counts: report.counts, samples: report.conflicts.slice(0, 4) };
  const groups = new Map();
  for (const n of song.chartNotes) {
    if (n.type !== 'chord') continue;
    const list = groups.get(n.chordId) ?? []; list.push(n); groups.set(n.chordId, list);
  }
  song.atomic = [...groups.values()].every((g) => g.length >= 2 && g.every((m) => m.chordSize === g.length)) &&
    song.chartNotes.filter((n) => n.type === 'hold').every((h) => h.headTime === h.time &&
      Math.abs(h.tailTime - (h.headTime + h.duration)) < 1e-6);
  delete song.chartNotes;
}

const checks = {
  '5 首 Expert 双指 0 冲突': result.songs.every((s) => s.conflicts.total === 0),
  '指法档为双指': result.songs.every((s) => s.fingerDifficulty === 'two'),
  '手数上限不超过 2': result.songs.every((s) => s.maxConcurrent <= 2 && s.limit === 2),
  '统计违规为 0': result.songs.every((s) => s.violations === 0),
  'Chord/Hold 原子性': result.songs.every((s) => s.atomic),
};
const report = { file: args.file, result, checks, passed: Object.values(checks).every(Boolean) };
writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(result.songs.map((s) => ({
  repeat: s.repeat, notes: s.notes, conflicts: s.conflicts.total, max: s.maxConcurrent,
}))));
console.log(report.passed ? '✅ 云端双指探针通过' : '❌ 云端双指探针失败', checks);
child.kill();
process.exit(report.passed ? 0 : 1);
