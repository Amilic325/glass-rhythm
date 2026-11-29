/**
 * allow-release 第三长条模式探针：验证中途松手、尾部按住检查、窗口回按、
 * 视觉状态、Auto Play、UI 持久化与谱面 meta。
 *
 * Usage: node tests/allow-release/probe.mjs --file=<abs html> --out=<json>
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
const outPath = resolve(String(args.out || 'tests/allow-release/report.json'));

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
  dt.items.add(new File([out], 'allow-release.wav', { type: 'audio/wav' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));

  const select = document.getElementById('tailMode');
  select.value = 'allow-release';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await window.__glassApi.generate();
  const generatedChart = window.__glassApi.getChart();
  const A = window.__GlassDifficultyV2;
  const padNote = [{
    id: 'allow-pad-probe', time: 1, lane: 0, type: 'hold',
    headTime: 1, tailTime: 2, duration: 1, reason: 'long_note',
  }];
  let padOff = null; let padOn = null;
  if (A && window.__GR_SET_HOLD_TAIL_PAD) {
    window.__GR_SET_HOLD_TAIL_PAD(0);
    padOff = A.requiredFingers(padNote, 2.05).held.length;
    window.__GR_SET_HOLD_TAIL_PAD(80);
    padOn = A.requiredFingers(padNote, 2.05).held.length;
    window.__GR_SET_HOLD_TAIL_PAD(0);
  }
  return {
    version: window.__GR_ALLOW_RELEASE_VERSION ?? null,
    generated: window.__glassHoldModeApi.setHold(1, 0, 0.5),
    chartMeta: {
      holdMode: generatedChart?.holdMode ?? null,
      tailWindowMs: generatedChart?.tailWindowMs ?? null,
    },
    padOff, padOn,
    storedMode: localStorage.getItem('rhythm.holdMode'),
    options: [...select.options].map((o) => o.value),
    errors: window.__pageErrors ?? [],
  };
}

async function runScenario(cfg) {
  const api = window.__glassApi;
  const hm = window.__glassHoldModeApi;
  hm.set('allow-release', cfg.windowMs ?? 80);
  hm.reset();
  hm.setHold(1, 0, 0.5);
  const r = api.renderer;
  if (api.combo && api.combo.setTickInterval) api.combo.setTickInterval(0.2);
  const id = 'probe-hold-1000-0';
  const visual = () => ({
    unheld: !!document.querySelector('.note.is-hold.allow-release.is-unheld'),
    tailCheck: !!document.querySelector('.note.is-hold.allow-release.is-tail-check'),
  });
  const snapshots = [];
  for (const step of cfg.steps) {
    if (step[0] === 'hit') r.hit(0, step[1]);
    else if (step[0] === 'release') r.release(0, step[1]);
    else if (step[0] === 'autoHit') {
      if (typeof r.autoHit === 'function') r.autoHit(0, step[1]);
      else {
        window.__glassAllowReleaseApi?.markAuto?.(0);
        r.resolveHit(0, step[1] - r.getJudgeOffsetMs() / 1000);
      }
    }
    else if (step[0] === 'autoRelease' && typeof r.autoRelease === 'function') r.autoRelease(0, step[1]);
    else if (step[0] === 'update') hm.update(step[1]);
    snapshots.push({
      step,
      combo: api.combo?.combo ?? 0,
      active: r.activeHoldIndices?.has(id) ?? false,
      pressed: r.pressedLanes?.[0] ?? false,
      tailResolved: r.tailResolved?.has(id) ?? false,
      ...visual(),
    });
  }
  const stats = hm.stats();
  return {
    name: cfg.name,
    config: window.__glassAllowReleaseApi?.config?.() ?? null,
    internalMode: r.tailMode ?? null,
    note: r.getNoteState(id),
    rendererMiss: r.stats.miss,
    combo: stats.combo.combo,
    result: {
      miss: stats.result.counts.miss,
      tailHoldMisses: stats.result.tailHoldMisses ?? 0,
      holdBreakMisses: stats.result.holdBreakMisses,
    },
    snapshots,
  };
}

async function checkUi() {
  const sel = document.getElementById('tailMode');
  const row = document.getElementById('comboGraceRow');
  const hint = document.getElementById('holdModeHint');
  sel.value = 'allow-release';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  const first = {
    select: sel.value,
    rowHidden: row.hidden,
    storedMode: localStorage.getItem('rhythm.holdMode'),
    hint: hint.textContent,
  };
  location.reload();
  return first;
}

const profile = mkdtempSync(join(tmpdir(), 'gr-allow-release-'));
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
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.__GR_PROBE_EXPOSE=true;window.__GR_HOLD_MODE_PROBE=true;window.__pageErrors=[];window.addEventListener("error",(e)=>window.__pageErrors.push(String(e.message)+" @ "+String(e.error&&e.error.stack||"")));window.addEventListener("unhandledrejection",(e)=>window.__pageErrors.push(String(e.reason)));',
  });
  const fileUrl = pathToFileURL(resolve(String(args.file))).href;
  await cdp.send('Page.navigate', { url: fileUrl });
  await sleep(2500);

  const setup = await cdp.evaluate(`(${setupPage.toString()})()`, true);
  if (!setup.generated) throw new Error('setup failed: ' + JSON.stringify(setup));

  const cases = [
    {
      name: 'heldToTail',
      steps: [['hit', 1], ['update', 1.55], ['update', 1.62]],
    },
    {
      name: 'midReleaseRehold',
      steps: [['hit', 1], ['release', 1.15], ['update', 1.3], ['hit', 1.35], ['update', 1.55]],
    },
    {
      name: 'tailUnheld',
      steps: [['hit', 1], ['release', 1.2], ['update', 1.62]],
    },
    {
      name: 'windowRehold',
      steps: [['hit', 1], ['release', 1.2], ['update', 1.55], ['hit', 1.56], ['update', 1.57]],
    },
    {
      name: 'autoPlay',
      steps: [['autoHit', 1], ['update', 1.55], ['autoRelease', 1.55], ['update', 1.62]],
    },
  ];
  const scenarios = {};
  for (const cfg of cases) {
    scenarios[cfg.name] = await cdp.evaluate(`(${runScenario.toString()})(${JSON.stringify(cfg)})`, true);
  }
  const ui = await cdp.evaluate(`(${checkUi.toString()})()`, true);
  await sleep(1500);
  const restored = await cdp.evaluate(`(() => ({
    select: document.getElementById('tailMode').value,
    stored: localStorage.getItem('rhythm.holdMode'),
  }))()`);

  const mid = scenarios.midReleaseRehold;
  const checks = {
    version: setup.version === 101,
    optionAdded: setup.options.includes('allow-release'),
    chartMeta: setup.chartMeta.holdMode === 'allow-release' && setup.chartMeta.tailWindowMs === 80,
    worstCaseOccupancy: setup.padOff === null ||
      (setup.padOff === 0 && setup.padOn === 1),
    heldToTail: scenarios.heldToTail.note?.tailResult === 'HIT' &&
      scenarios.heldToTail.combo > 0 && scenarios.heldToTail.result.miss === 0,
    midReleaseKeepsCombo: mid.snapshots[2].combo === 1 && mid.snapshots[2].unheld === true &&
      mid.note?.tailResult === 'HIT' && mid.result.miss === 0,
    tailUnheldMiss: scenarios.tailUnheld.note?.tailResult === 'MISS' &&
      scenarios.tailUnheld.combo === 0 && scenarios.tailUnheld.result.tailHoldMisses === 1 &&
      scenarios.tailUnheld.result.holdBreakMisses === 0,
    windowRehold: scenarios.windowRehold.note?.tailResult === 'HIT' &&
      scenarios.windowRehold.result.miss === 0,
    autoPlayPerfect: scenarios.autoPlay.note?.tailResult === 'HIT' &&
      scenarios.autoPlay.result.miss === 0 && scenarios.autoPlay.combo > 0,
    uiPersist: ui.select === 'allow-release' && ui.rowHidden === false &&
      ui.storedMode === 'allow-release' && ui.hint.includes('中间可松开') &&
      restored.select === 'allow-release' && restored.stored === 'allow-release',
  };
  const report = { setup, scenarios, ui, restored, checks, ok: Object.values(checks).every(Boolean) };
  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ok: report.ok, checks, file: outPath }, null, 2));
  if (!report.ok) process.exitCode = 1;
} finally {
  if (ws) ws.close();
  if (child) child.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* Edge 崩溃日志暂被占用，忽略临时目录清理 */ }
}
