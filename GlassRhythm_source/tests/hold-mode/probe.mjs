/**
 * 长条双模式运行时探针：在真实 standalone 页面上验证无尾判 / 有尾判的
 * 松手判定、尾巴 note、Combo、结算与设置持久化。
 *
 * Usage:
 *   node tests/hold-mode/probe.mjs --file=<abs html> --out=<json>
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).map((s) => {
  const i = s.indexOf('=');
  return i < 0 ? [s.replace(/^--/, ''), true] : [s.slice(2, i), s.slice(i + 1)];
}));
if (!args.file) throw new Error('--file is required');
const outPath = resolve(String(args.out || 'tests/hold-mode/report.json'));

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGE_CANDIDATES.find((p) => existsSync(p));
if (!edge) throw new Error('Edge executable not found');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: ok, reject: no } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? no(new Error(JSON.stringify(msg.error))) : ok(msg.result);
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((ok, no) => {
      this.pending.set(id, { resolve: ok, reject: no });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) throw new Error('Runtime.evaluate: ' + JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
}

async function setupPage() {
  const bytes = window.__glassMakeTestAudio && window.__glassMakeTestAudio();
  if (!bytes) return { error: 'no test audio generator' };
  const repeat = 4;
  const payload = bytes.slice(44);
  const out = new Uint8Array(44 + payload.length * repeat);
  out.set(bytes.slice(0, 44), 0);
  for (let i = 0; i < repeat; i++) out.set(payload, 44 + i * payload.length);
  const u32 = (off, v) => {
    out[off] = v & 255; out[off + 1] = (v >>> 8) & 255;
    out[off + 2] = (v >>> 16) & 255; out[off + 3] = (v >>> 24) & 255;
  };
  u32(4, out.length - 8); u32(40, payload.length * repeat);
  const input = document.getElementById('audioInput');
  const dt = new DataTransfer();
  dt.items.add(new File([out], 'hold-mode.wav', { type: 'audio/wav' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 500));
  await window.__glassApi.generate();
  const generatedChart = window.__glassApi.getChart();
  const chartMeta = {
    holdMode: generatedChart?.holdMode ?? null,
    tailWindowMs: generatedChart?.tailWindowMs ?? null,
  };
  // 指法占用最坏情况：同一 Hold 在 tailTime+50ms 处，仅 with-tail 仍占用手指
  const A = window.__GlassDifficultyV2;
  const padNote = [{
    id: 'pad-probe', time: 1, lane: 0, type: 'hold',
    headTime: 1, tailTime: 2, duration: 1, reason: 'long_note',
  }];
  // 本地 standalone 不暴露生成 bundle，云端页面才做运行时占用探针
  let padOff = null; let padOn = null;
  if (A && window.__GR_SET_HOLD_TAIL_PAD) {
    window.__GR_SET_HOLD_TAIL_PAD(0);
    padOff = A.requiredFingers(padNote, 2.05).held.length;
    window.__GR_SET_HOLD_TAIL_PAD(80);
    padOn = A.requiredFingers(padNote, 2.05).held.length;
    window.__GR_SET_HOLD_TAIL_PAD(0);
  }
  const ok = window.__glassHoldModeApi.setHold(1, 0, 0.5);
  return {
    generated: ok,
    version: window.__GR_HOLD_MODE_VERSION ?? null,
    notes: window.__glassApi.getChart()?.notes.length ?? 0,
    chartMeta,
    fingerPad: { off: padOff, on: padOn },
  };
}

/** 单个场景：mode/windowMs + 一串 hit/update/release 操作 */
async function runScenario(cfg) {
  const api = window.__glassApi;
  const hm = window.__glassHoldModeApi;
  hm.set(cfg.mode, cfg.windowMs);
  hm.reset();
  hm.setHold(1, 0, 0.5);
  const r = api.renderer;
  const id = 'probe-hold-1000-0';
  const dom = () => ({
    hasTailNote: !!document.querySelector('.note.is-hold.with-tail .hold-tail'),
    tailPulse: !!document.querySelector('.note.is-hold.with-tail.is-tail-near .hold-tail'),
  });
  const snapshots = [];
  for (const step of cfg.steps) {
    if (step[0] === 'hit') r.hit(0, step[1]);
    else if (step[0] === 'release') r.release(0, step[1]);
    else if (step[0] === 'update') hm.update(step[1]);
    snapshots.push({ step, ...dom() });
  }
  const state = r.getNoteState(id);
  const stats = hm.stats();
  return {
    name: cfg.name,
    config: hm.config(),
    note: state,
    rendererStats: { ...r.stats },
    combo: stats.combo.combo,
    result: {
      miss: stats.result.counts.miss,
      tailMisses: stats.result.tailMisses,
      holdBreakMisses: stats.result.holdBreakMisses,
    },
    dom: dom(),
    snapshots,
  };
}

async function checkUi() {
  const sel = document.getElementById('tailMode');
  const grace = document.getElementById('comboGraceRange');
  const row = document.getElementById('comboGraceRow');
  const hint = document.getElementById('holdModeHint');
  sel.value = 'with-tail';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  grace.value = '100';
  grace.dispatchEvent(new Event('input', { bubbles: true }));
  const withTail = {
    select: sel.value,
    rowHidden: row.hidden,
    output: document.getElementById('comboGraceValue').textContent,
    hint: hint.textContent,
    storedMode: localStorage.getItem('rhythm.holdMode'),
    storedWindow: localStorage.getItem('rhythm.tailWindowMs'),
  };
  sel.value = 'no-tail';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  const noTail = {
    select: sel.value,
    rowHidden: row.hidden,
    hint: hint.textContent,
    storedMode: localStorage.getItem('rhythm.holdMode'),
  };
  return { withTail, noTail };
}

const profile = mkdtempSync(join(tmpdir(), 'gr-hold-mode-'));
let child; let ws;
try {
  child = spawn(edge, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--autoplay-policy=no-user-gesture-required',
    '--allow-file-access-from-files', '--mute-audio', '--hide-scrollbars',
    '--window-size=390,844', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let port = 0;
  for (let i = 0; i < 100; i++) {
    const pf = join(profile, 'DevToolsActivePort');
    if (existsSync(pf)) { port = Number(readFileSync(pf, 'utf8').split('\n')[0]); if (port) break; }
    await sleep(100);
  }
  if (!port) throw new Error('Edge DevTools port not available');
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    target = list.find((t) => t.type === 'page');
    if (!target) await sleep(100);
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const cdp = new CDP(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.__GR_PROBE_EXPOSE=true;window.__GR_HOLD_MODE_PROBE=true;',
  });
  const fileUrl = pathToFileURL(resolve(String(args.file))).href;
  await cdp.send('Page.navigate', { url: fileUrl });
  await sleep(2500);

  const setup = await cdp.evaluate(`(${setupPage.toString()})()`, true);
  if (!setup.generated) throw new Error('setup failed: ' + JSON.stringify(setup));

  const cases = [
    {
      name: 'noTailHold', mode: 'no-tail', windowMs: 80,
      steps: [['hit', 1], ['update', 1.55], ['release', 1.7], ['update', 1.8]],
    },
    {
      name: 'noTailBreak', mode: 'no-tail', windowMs: 80,
      steps: [['hit', 1], ['update', 1.2], ['release', 1.2], ['update', 1.7]],
    },
    {
      name: 'withTailHit', mode: 'with-tail', windowMs: 80,
      steps: [['hit', 1], ['update', 1.45], ['release', 1.48], ['update', 1.6]],
    },
    {
      name: 'withTailEarly', mode: 'with-tail', windowMs: 80,
      steps: [['hit', 1], ['release', 1.3], ['update', 1.7]],
    },
    {
      name: 'withTailLate', mode: 'with-tail', windowMs: 80,
      steps: [['hit', 1], ['release', 1.62], ['update', 1.7]],
    },
  ];
  const scenarios = {};
  for (const cfg of cases) {
    scenarios[cfg.name] = await cdp.evaluate(`(${runScenario.toString()})(${JSON.stringify(cfg)})`, true);
  }
  const ui = await cdp.evaluate(`(${checkUi.toString()})()`, true);

  const checks = {
    version: setup.version === 88,
    chartMeta: setup.chartMeta.holdMode === 'no-tail' && setup.chartMeta.tailWindowMs === 80,
    fingerPad: setup.fingerPad.off === null ||
      (setup.fingerPad.off === 0 && setup.fingerPad.on === 1),
    noTailHoldComplete: scenarios.noTailHold.note?.result === 'HIT' &&
      scenarios.noTailHold.note?.holdBroken === false &&
      scenarios.noTailHold.note?.tailResult === null &&
      scenarios.noTailHold.combo === 1 && scenarios.noTailHold.result.miss === 0,
    noTailBreakMiss: scenarios.noTailBreak.note?.holdBroken === true &&
      scenarios.noTailBreak.combo === 0 &&
      scenarios.noTailBreak.result.miss === 1 &&
      scenarios.noTailBreak.result.holdBreakMisses === 1 &&
      scenarios.noTailBreak.result.tailMisses === 0,
    withTailWindowHit: scenarios.withTailHit.note?.tailResult === 'HIT' &&
      scenarios.withTailHit.combo === 1 && scenarios.withTailHit.result.miss === 0 &&
      scenarios.withTailHit.snapshots.some((s) => s.hasTailNote && s.tailPulse),
    withTailEarlyFail: scenarios.withTailEarly.note?.tailResult === 'MISS' &&
      scenarios.withTailEarly.combo === 0 && scenarios.withTailEarly.result.tailMisses === 1,
    withTailLateFail: scenarios.withTailLate.note?.tailResult === 'MISS' &&
      scenarios.withTailLate.combo === 0 && scenarios.withTailLate.result.tailMisses === 1,
    uiPersist: ui.withTail.select === 'with-tail' && ui.withTail.rowHidden === false &&
      ui.withTail.output === '±100ms' && ui.withTail.storedMode === 'with-tail' &&
      ui.withTail.storedWindow === '100' && ui.noTail.rowHidden === true &&
      ui.noTail.storedMode === 'no-tail',
  };
  const report = { setup, scenarios, ui, checks, ok: Object.values(checks).every(Boolean) };
  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ok: report.ok, checks, file: outPath }, null, 2));
  if (!report.ok) process.exitCode = 1;
} finally {
  if (ws) ws.close();
  if (child) child.kill();
  // Windows 上 Edge 释放 profile 文件有延迟，清理失败不影响探针结论。
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* keep temp dir */ }
}
