/**
 * 云端人声倾向采音探针：在真实 standalone.html 里合成人声为主流行曲，
 * 通过 __GlassAnalysisV2 / __GlassDifficultyV2 生成 Expert 谱面并读取段落人声统计。
 * 用法：node tests/generation/vocal-cloud-probe.mjs --file=<abs html> [--out=<json>]
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).map((s) => {
  const i = s.indexOf('=');
  return i < 0 ? [s.replace(/^--/, ''), true] : [s.slice(2, i), s.slice(i + 1)];
}));
if (!args.file) throw new Error('--file is required');
const outPath = resolve(String(args.out || 'tests/generation/vocal_cloud_report.json'));
const edge = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => existsSync(p));
if (!edge) throw new Error('Edge executable not found');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) throw new Error('Runtime.evaluate: ' + JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
}

const profile = mkdtempSync(join(tmpdir(), 'gr-vocal-cloud-'));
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
for (let i = 0; i < 150; i++) {
  const ready = await cdp.eval('Boolean(window.__GlassAnalysisV2 && window.__GlassDifficultyV2 && window.__GR_VOCAL_VERSION)');
  if (ready) break;
  await sleep(100);
}

const snapshot = await cdp.eval(`(async () => {
  const SR = 44100, BPM = 120, BAR = 2, PHASE = 0.4583333333333, BARS = 24, DURATION = BAR * BARS;
  const at = (bar, beat, sub = 0) => PHASE + bar * BAR + beat * (BAR / 4) + sub * (BAR / 16);
  let seed = 20261127;
  const noise = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0xffffffff * 2 - 1; };
  const samples = new Float32Array(Math.floor(DURATION * SR));
  const events = [];
  for (let bar = 0; bar < BARS; bar++) {
    const chorus = bar >= 16;
    const verse = bar >= 4 && bar < 12;
    const build = bar >= 12 && bar < 16;
    for (const beat of (build || chorus ? [0, 1, 2, 3] : [0, 2])) {
      const start = Math.floor(at(bar, beat) * SR), amp = chorus ? 0.62 : 0.5;
      for (let i = 0; i < Math.floor(0.3 * SR); i++) {
        const dt = i / SR;
        if (start + i < samples.length) samples[start + i] += amp * Math.exp(-dt * 26) * Math.sin(2 * Math.PI * 58 * dt);
      }
    }
    for (const beat of [1, 3]) {
      const start = Math.floor(at(bar, beat) * SR);
      for (let i = 0; i < Math.floor(0.24 * SR); i++) {
        const dt = i / SR;
        if (start + i < samples.length) samples[start + i] += 0.34 * Math.exp(-dt * 30) * (0.7 * noise() + 0.4 * Math.sin(2 * Math.PI * 190 * dt));
      }
    }
    for (let s = 0; s < 16; s += 2) {
      const start = Math.floor(at(bar, 0, s) * SR);
      for (let i = 0; i < Math.floor(0.06 * SR); i++) {
        if (start + i < samples.length) samples[start + i] += 0.12 * Math.exp(-(i / SR) * 110) * noise();
      }
    }
    if (!verse && !chorus) continue;
    const subs = chorus ? [0, 2, 4, 6, 8, 10, 12, 14] : [0, 4, 8, 12];
    const f0s = [220, 246.94, 293.66, 261.63, 220, 293.66, 329.63, 246.94];
    subs.forEach((sub, index) => {
      const f0 = f0s[index % f0s.length], start = Math.floor(at(bar, 0, sub) * SR), amp = chorus ? 0.24 : 0.17;
      for (let i = 0; i < Math.floor(0.28 * SR); i++) {
        const dt = i / SR, env = Math.min(1, dt / 0.008) * Math.exp(-dt * 10);
        let wave = 0;
        for (let h = 1; h <= 6; h++) wave += Math.sin(2 * Math.PI * f0 * h * dt + h * 0.27) / Math.pow(h, 0.9);
        if (start + i < samples.length) samples[start + i] += amp * env * wave * 0.45;
      }
      events.push(at(bar, 0, sub));
    });
  }
  const buffer = { numberOfChannels: 1, length: samples.length, duration: DURATION, sampleRate: SR, getChannelData: () => samples };
  const A = window.__GlassAnalysisV2, D = window.__GlassDifficultyV2;
  const analysis = await A.analyzeBuffer(buffer, () => {});
  const chart = D.generateChart(analysis, { difficulty: 'expert', config: { fingerDifficulty: 'standard', laneCount: 6 } });
  const stats = chart.stats || {};
  const breakdown = (stats.sections && stats.sections.breakdown) || [];
  const noteTimes = chart.notes.map((note) => note.time);
  const covered = events.filter((t) => noteTimes.some((n) => Math.abs(n - t) <= 0.09 || Math.abs(n - t - BAR / 16) <= 0.09)).length;
  const dominant = breakdown.filter((item) => (item.vocalDominance ?? 0) >= (D.vocalConfig?.barDominanceMin ?? 0.62));
  const highCandidates = dominant.reduce((sum, item) => sum + (item.highVocalCandidates ?? 0), 0);
  const highDropped = dominant.reduce((sum, item) => sum + (item.highVocalDropped ?? 0), 0);
  const conflicts = D.scanFingerConflicts(chart.notes, {
    difficulty: chart.config.fingerDifficulty,
    handShapeConstraint: chart.config.handShapeConstraint,
    laneCount: chart.config.laneCount,
    maxConcurrent: stats.finger && stats.finger.limit,
  });
  const holdConflicts = chart.notes.flatMap((hold) => hold.type !== 'hold' ? [] : chart.notes
    .filter((other) => other !== hold && other.lane === hold.lane &&
      other.time > hold.headTime - 0.1 && other.time < hold.tailTime + 0.1).map(() => 1)).length;
  return {
    markers: {
      vocal: window.__GR_VOCAL_VERSION,
      vocalAnalysis: window.__GR_VOCAL_ANALYSIS_VERSION,
      recall: window.__GR_RECALL_VERSION,
      holdMode: window.__GR_HOLD_MODE_VERSION,
    },
    config: D.vocalConfig,
    analysis: {
      vocal: analysis.analysisStats && analysis.analysisStats.vocal,
      pool: (analysis.vocalPool || []).length,
      candidates: (analysis.candidates || []).length,
      sampleVocalScores: (analysis.candidates || []).slice(0, 8).map((c) => c.vocalScore || 0),
    },
    breakdown: breakdown.map((item) => ({
      label: item.label,
      vocalDominance: Number((item.vocalDominance ?? 0).toFixed(3)),
      vocalCandidates: item.vocalCandidates,
      vocalKept: item.vocalKept,
      highVocalCandidates: item.highVocalCandidates,
      highVocalDropped: item.highVocalDropped,
      highVocalDropRate: Number((item.highVocalDropRate ?? 0).toFixed(4)),
      vocalBackfilled: item.vocalBackfilled,
    })),
    npm: stats.npm && {
      actualNpm: Number(stats.npm.actualNpm.toFixed(1)),
      inRange: stats.npm.inRange,
      sections: stats.npm.sections.map((item) => ({
        label: item.label,
        actualNpm: Number(item.actualNpm.toFixed(1)),
        vocalDominance: Number((item.vocalDominance ?? 0).toFixed(3)),
        vocalRatio: Number((item.vocalRatio ?? 0).toFixed(3)),
        highVocalDropRate: Number((item.highVocalDropRate ?? 0).toFixed(3)),
      })),
    },
    capture: { covered, total: events.length, rate: covered / events.length },
    highVocal: { highCandidates, highDropped, rate: highCandidates > 0 ? highDropped / highCandidates : 0 },
    finger: { violations: stats.finger && stats.finger.violations, conflicts: conflicts.total, holdConflicts },
  };
})()`);

const checks = {
  '人声版本标记': snapshot.markers.vocal === 103 && snapshot.markers.vocalAnalysis === 103,
  '旧版本标记保留': snapshot.markers.recall === 81 && snapshot.markers.holdMode === 88,
  '权重配置正确': snapshot.config && snapshot.config.dominantMix.base === 0.7 &&
    snapshot.config.dominantMix.vocal === 0.3 && snapshot.config.nonDominantMix.base === 0.9,
  '分析层产出 vocalScore 与弱候选池':
    snapshot.analysis.vocal && snapshot.analysis.vocal.highVocalCandidates > 0 &&
    snapshot.analysis.pool > 0 && snapshot.analysis.sampleVocalScores.some((v) => v >= 0.4),
  '人声主导段被识别': snapshot.breakdown.some((item) => item.vocalDominance >= snapshot.config.barDominanceMin),
  '高 vocalScore 丢弃率 <= 10%': snapshot.highVocal.rate <= 0.1 + 1e-9,
  '人声乐句起音被采到（>=70%）': snapshot.capture.rate >= 0.7,
  'NPM 在 Expert 区间': snapshot.npm && snapshot.npm.inRange,
  '无指法 / Hold 冲突回归': snapshot.finger.violations === 0 && snapshot.finger.conflicts === 0 &&
    snapshot.finger.holdConflicts === 0,
};
writeFileSync(outPath, `${JSON.stringify({ file: args.file, snapshot, checks }, null, 2)}\n`);
console.log(JSON.stringify(checks, null, 2));
console.log(Object.values(checks).every(Boolean)
  ? `✅ 云端人声探针通过 ${Object.keys(checks).length}/${Object.keys(checks).length}`
  : '❌ 云端人声探针存在失败项');
child.kill();
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
