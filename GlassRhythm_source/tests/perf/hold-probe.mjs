/**
 * Hold/press performance probe: measures FPS, Long Tasks, per-frame DOM writes,
 * Hold layout/tick work, sound/particle bursts, and input logs for held inputs.
 *
 * Usage:
 *   node tests/perf/hold-probe.mjs --file=<probe html> --scenario=<tapHold|singleHold|multiHold|multiHoldDense> \
 *     --duration=8 --out=<json>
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
const scenario = String(args.scenario || 'singleHold');
const duration = Number(args.duration || 8);
const throttle = Number(args.throttle || 4);
const tailMode = String(args.tailMode || 'no-tail');
const warmup = Number(args.warmup || 0);
const holdFxOff = args.holdFx === undefined ? null : String(args.holdFx) === '1' || String(args.holdFx) === 'true';
if (!args.file) throw new Error('--file is required');

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGE_CANDIDATES.find((p) => existsSync(p));
if (!edge) throw new Error('Edge executable not found');

function installPerf() {
  const D = {
    frames: [], longTasks: [], heap: [], updateMs: [],
    counts: {
      layoutHold: 0, holdVarSet: 0, holdClassAdd: 0, holdClassRemove: 0,
      pressedClassAdd: 0, pressedClassRemove: 0, classList: 0,
      sound: 0, particles: 0, append: 0, remove: 0,
      pointerDown: 0, pointerUp: 0, pointerCancel: 0,
      touchStart: 0, touchEnd: 0, touchCancel: 0, touchMove: 0,
      holdTickChecks: 0, audioNodes: 0, audioOscillators: 0, audioBufferSources: 0,
    },
    logs: [], t0: 0, running: false, wrapped: false, inputWrapped: false,
  };
  window.__HOLD_PERF_D = D;

  try {
    const setProperty = CSSStyleDeclaration.prototype.setProperty;
    CSSStyleDeclaration.prototype.setProperty = function (name, ...rest) {
      if (String(name).indexOf('--hold-') === 0) D.counts.holdVarSet++;
      return setProperty.call(this, name, ...rest);
    };
    for (const op of ['add', 'remove', 'toggle']) {
      const fn = DOMTokenList.prototype[op];
      DOMTokenList.prototype[op] = function (...tokens) {
        D.counts.classList++;
        for (const token of tokens) {
          const t = String(token);
          if (t === 'is-holding') D.counts[op === 'remove' ? 'holdClassRemove' : 'holdClassAdd']++;
          if (t === 'pressed') D.counts[op === 'remove' ? 'pressedClassRemove' : 'pressedClassAdd']++;
        }
        return fn.apply(this, tokens);
      };
    }
    const append = Node.prototype.appendChild;
    Node.prototype.appendChild = function (node) { D.counts.append++; return append.call(this, node); };
    const removeChild = Node.prototype.removeChild;
    Node.prototype.removeChild = function (node) { D.counts.remove++; return removeChild.call(this, node); };
    const remove = HTMLElement.prototype.remove;
    HTMLElement.prototype.remove = function () { D.counts.remove++; return remove.call(this); };
  } catch (_) { /* instrumentation limited */ }

  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC && AC.prototype) {
      for (const [name, key] of [
        ['createOscillator', 'audioOscillators'],
        ['createBufferSource', 'audioBufferSources'],
        ['createGain', 'audioNodes'],
      ]) {
        const fn = AC.prototype[name];
        if (typeof fn === 'function') AC.prototype[name] = function (...a) {
          D.counts.audioNodes++;
          D.counts[key]++;
          return fn.apply(this, a);
        };
      }
    }
  } catch (_) { /* audio instrumentation optional */ }

  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) D.longTasks.push({ t: e.startTime, d: e.duration });
    }).observe({ entryTypes: ['longtask'] });
  } catch (_) { /* unsupported */ }

  const wrap = (obj, name, cb) => {
    if (!obj || typeof obj[name] !== 'function') return false;
    const fn = obj[name];
    obj[name] = function (...a) {
      const s = performance.now();
      try { return fn.apply(this, a); } finally { cb(performance.now() - s, a); }
    };
    return true;
  };

  const wrapTimer = setInterval(() => {
    const api = window.__glassApi;
    if (!api || !api.renderer || D.wrapped) return;
    const r = api.renderer;
    D.wrapped = true;
    wrap(r, 'update', (ms) => { if (D.running) D.updateMs.push(ms); });
    wrap(r, 'layoutHold', () => { D.counts.layoutHold++; });
    wrap(r, 'hit', (ms, args) => {
      const result = window.__HOLD_LAST_HIT_RESULT;
      D.logs.push({ kind: 'down', t: +performance.now().toFixed(1), lane: args[0], hold: !!(result && result.note && result.note.type === 'hold') });
    });
    wrap(r, 'release', (ms, args) => { D.logs.push({ kind: 'up', t: +performance.now().toFixed(1), lane: args[0] }); });
    for (const n of ['spawnShards', 'spawnBurst', 'spawnGrade', 'spawnCompletion']) {
      wrap(r, n, () => { D.counts.particles++; });
    }
    const p = api.player;
    if (p) {
      const originalSound = p.playHitSound;
      p.playHitSound = function (...a) {
        if (D.running) D.counts.sound++;
        return originalSound ? originalSound.apply(this, a) : undefined;
      };
      const originalResult = r.onResult;
      r.onResult = function (result) {
        window.__HOLD_LAST_HIT_RESULT = result;
        return originalResult ? originalResult.apply(this, arguments) : undefined;
      };
    }
    clearInterval(wrapTimer);
  }, 20);

  window.__HOLD_PERF = {
    start() {
      D.frames = []; D.updateMs = []; D.heap = []; D.logs = [];
      for (const k of Object.keys(D.counts)) D.counts[k] = 0;
      D.t0 = performance.now(); D.running = true;
      if (!D.inputWrapped) {
        if (typeof window.addEventListener === 'function') {
          for (const [type, key] of [
            ['pointerdown', 'pointerDown'], ['pointerup', 'pointerUp'], ['pointercancel', 'pointerCancel'],
            ['touchstart', 'touchStart'], ['touchend', 'touchEnd'], ['touchcancel', 'touchCancel'],
            ['touchmove', 'touchMove'],
          ]) window.addEventListener(type, () => { D.counts[key]++; }, { capture: true, passive: true });
          D.inputWrapped = true;
        }
      }
      const loop = (t) => { if (D.running) D.frames.push(t); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
      D.heapTimer = setInterval(() => {
        D.heap.push([performance.now() - D.t0, (performance.memory || {}).usedJSHeapSize || 0]);
      }, 500);
      const diag = window.__GR_HOLD_DIAG;
      if (diag && typeof diag.resetFrame === 'function') diag.resetFrame();
    },
    stop() {
      D.running = false;
      clearInterval(D.heapTimer);
      const t1 = performance.now();
      const dts = [];
      for (let i = 1; i < D.frames.length; i++) dts.push(D.frames[i] - D.frames[i - 1]);
      const eff = dts.map((dt) => Math.max(dt, 1000 / 60));
      const sum = eff.reduce((a, b) => a + b, 0);
      const sorted = dts.slice().sort((a, b) => a - b);
      const q = (p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0;
      const lt = D.longTasks.filter((x) => x.t >= D.t0 && x.t <= t1);
      const h = D.heap;
      const up = D.updateMs;
      const frameCount = Math.max(1, dts.length);
      const per = (v) => +(v / frameCount).toFixed(3);
      const diag = window.__GR_HOLD_DIAG;
      const diagFrame = diag && typeof diag.snapshotFrame === 'function' ? diag.snapshotFrame() : null;
      return {
        scenario: window.__HOLD_SCENARIO || 'unknown', durationMs: Math.round(t1 - D.t0), frameCount,
        avgFps: sum ? +(1000 * frameCount / sum).toFixed(1) : 0,
        minFps: eff.length ? +(1000 / Math.max(...eff)).toFixed(1) : 0,
        p50FrameMs: +q(0.5).toFixed(2), p95FrameMs: +q(0.95).toFixed(2), maxFrameMs: dts.length ? +Math.max(...dts).toFixed(2) : 0,
        longTasks: { count: lt.length, totalMs: +lt.reduce((a, x) => a + x.d, 0).toFixed(1), maxMs: +Math.max(0, ...lt.map((x) => x.d)).toFixed(1) },
        heap: h.length ? { startKB: Math.round(h[0][1] / 1024), endKB: Math.round(h[h.length - 1][1] / 1024), growthKB: Math.round((h[h.length - 1][1] - h[0][1]) / 1024) } : null,
        rendererUpdateMs: { count: up.length, avg: up.length ? +(up.reduce((a, b) => a + b, 0) / up.length).toFixed(3) : 0, p95: (() => { const s = up.slice().sort((a, b) => a - b); return s.length ? +s[Math.floor(s.length * 0.95)].toFixed(3) : 0; })() },
        perFrame: Object.fromEntries(Object.entries(D.counts).map(([k, v]) => [k, per(v)])),
        totals: { ...D.counts },
        sourceDiagFrame: diagFrame,
        inputLogs: D.logs,
      };
    },
  };
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && this.pending.has(msg.id)) {
      const { resolve: ok, reject: no } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      msg.error ? no(new Error(JSON.stringify(msg.error))) : ok(msg.result);
    }
  }; }
  send(method, params = {}) { const id = ++this.id; return new Promise((ok, no) => { this.pending.set(id, { resolve: ok, reject: no }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async evaluate(expression, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error('Runtime.evaluate: ' + JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = mkdtempSync(join(tmpdir(), 'gr-hold-'));
let child;
let ws;
try {
  child = spawn(edge, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--autoplay-policy=no-user-gesture-required',
    '--enable-precise-memory-info', '--allow-file-access-from-files', '--mute-audio',
    '--hide-scrollbars', '--window-size=390,844', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let port = 0;
  for (let i = 0; i < 100; i++) {
    const pf = join(profile, 'DevToolsActivePort');
    if (existsSync(pf)) { port = Number(readFileSync(pf, 'utf8').split('\n')[0]); if (port) break; }
    await sleep(100);
  }
  console.error('stage: devtools port', port);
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
  await cdp.send('Performance.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__GR_PROBE_EXPOSE=true;window.__GR_HOLD_PROBE=true;' });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__HOLD_SCENARIO=${JSON.stringify(scenario)};` });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${installPerf.toString()})();` });
  const fileUrl = pathToFileURL(resolve(String(args.file))).href;
  await cdp.send('Page.navigate', { url: fileUrl });
  await sleep(2500);
  console.error('stage: navigated');

  const setup = await cdp.evaluate(`(async () => {
    let bytes = window.__glassMakeTestAudio && window.__glassMakeTestAudio();
    if (!bytes) return { error: 'no test audio generator' };
    const repeat = 4;
    const payload = bytes.slice(44);
    const out = new Uint8Array(44 + payload.length * repeat);
    out.set(bytes.slice(0, 44), 0);
    for (let i = 0; i < repeat; i++) out.set(payload, 44 + i * payload.length);
    const u32 = (off, v) => { out[off]=v&255; out[off+1]=(v>>>8)&255; out[off+2]=(v>>>16)&255; out[off+3]=(v>>>24)&255; };
    u32(4, out.length - 8); u32(40, payload.length * repeat);
    bytes = out;
    const input = document.getElementById('audioInput');
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'hold.wav', { type: 'audio/wav' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 500));
    await window.__glassApi.generate();
    const api = window.__glassApi;
    const keys = (window.__glassLaneApi && window.__glassLaneApi.getKeys()) || ['KeyD','KeyF','KeyJ','KeyK','KeyA','KeyS'];
    window.__glassLaneApi.applyCount(6);
    if (${JSON.stringify(holdFxOff)} !== null && window.__glassHoldPerfApi) {
      window.__glassHoldPerfApi.setHoldFx(${JSON.stringify(holdFxOff)});
    }
    const chart = api.getChart();
    const colors = ['#7fe3ff','#ffcf87','#ff9ec7','#a9ffbe','#b6a6ff','#ffe08a'];
    const make = (id, time, lane, type, duration) => {
      const base = { id, time, lane, color: colors[lane % colors.length], accent: type === 'hold', beat: Math.round(time / 0.5), type, judged: false, result: null, status: 'pending' };
      if (type === 'hold') return { ...base, headTime: time, duration, tailTime: time + duration, tailResult: null };
      return base;
    };
    const scenario = ${JSON.stringify(scenario)};
    const notes = [];
    if (scenario === 'press20') {
      for (let i = 0; i < 20; i++) notes.push(make('press-tap-' + i, +(3 + i * 0.2).toFixed(3), 0, 'tap'));
    } else if (scenario === 'tapHold') {
      notes.push(make('press-tap', 3, 0, 'tap'));
    } else if (scenario === 'singleHold') {
      notes.push(make('hold-0', 3, 0, 'hold', 14));
    } else if (scenario === 'multiHold') {
      for (let lane = 0; lane < 4; lane++) notes.push(make('hold-' + lane, 3, lane, 'hold', 14));
    } else {
      for (let lane = 0; lane < 3; lane++) notes.push(make('hold-' + lane, 3, lane, 'hold', 16));
      for (let t = 3.5, i = 0; t < Math.min(17, api.player.duration - 0.5); t += 0.12, i++) {
        notes.push(make('tap-' + i, +t.toFixed(3), 3 + (i % 3), 'tap'));
      }
    }
    notes.sort((a, b) => a.time - b.time || a.lane - b.lane);
    if (window.__glassHoldModeApi) {
      window.__glassHoldModeApi.set(${JSON.stringify(tailMode)}, 80);
    }
    api.setChart({ ...chart, notes, config: { ...chart.config, laneCount: 6 } });
    const calib = document.getElementById('calibrationOverlay'); if (calib) calib.hidden = true;
    const debug = document.getElementById('debugToggle'); if (debug) { debug.checked = false; debug.dispatchEvent(new Event('change', { bubbles: true })); }
    const st = document.createElement('style');
    st.textContent = '.stage,.lanes,.lane{touch-action:none!important}'; document.head.appendChild(st);
    document.getElementById('playBtn').click();
    return {
      scenario, notes: notes.length, duration: api.player.duration, keys,
      tailMode: window.__glassHoldModeApi ? window.__glassHoldModeApi.config().holdMode : 'legacy',
    };
  })()`, true);
  console.error('stage: setup', JSON.stringify(setup));
  if (setup.error) throw new Error(setup.error);

  for (let i = 0; i < 100; i++) {
    const playing = await cdp.evaluate('!!(window.__glassApi && window.__glassApi.player.isPlaying)');
    if (playing) break;
    await sleep(100);
  }

  console.error('stage: playing');
  const pressResult = await cdp.evaluate(`(async () => {
    const api = window.__glassApi, keys = ${JSON.stringify(setup.keys)};
    const lanes = Array.from(document.querySelectorAll('.lane'));
    const press = (lane, pointerId) => {
      const target = lanes[lane]; if (!target) return;
      target.dispatchEvent(new PointerEvent('pointerdown', { pointerId, bubbles: true, cancelable: true, isPrimary: true }));
    };
    const release = (lane, pointerId) => {
      const target = lanes[lane]; if (!target) return;
      target.dispatchEvent(new PointerEvent('pointerup', { pointerId, bubbles: true }));
    };
    const started = performance.now();
    const ready = await new Promise(resolve => {
      const timer = setInterval(() => {
        const t = api.player.musicTimeNow();
        if (t >= 2.96) { clearInterval(timer); resolve(true); return; }
        if (performance.now() - started > 10000) { clearInterval(timer); resolve(false); }
      }, 10);
    });
    if (!ready) return { error: 'music time did not advance', music: api.player.musicTimeNow(), isPlaying: api.player.isPlaying, ctx: api.player.context.state };
    if (${JSON.stringify(scenario)} === 'press20') {
      window.__HOLD_PERF.start();
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      for (let i = 0; i < 20; i++) {
        press(0, 100 + i);
        await wait(90);
        release(0, 100 + i);
        await wait(110);
      }
      return { ok: true };
    }
    if (${JSON.stringify(scenario)} === 'tapHold') press(0, 1);
    else if (${JSON.stringify(scenario)} === 'singleHold') press(0, 1);
    else if (${JSON.stringify(scenario)} === 'multiHold') for (let i = 0; i < 4; i++) press(i, i + 1);
    else for (let i = 0; i < 3; i++) press(i, i + 1);
    if (${JSON.stringify(scenario)} === 'multiHoldDense') {
      const notes = api.getChart().notes.filter(n => n.type === 'tap');
      const hitIds = new Set();
      window.__HOLD_TAP_TIMER = setInterval(() => {
        const now = api.player.musicTimeNow();
        for (const note of notes) {
          if (hitIds.has(note.id) || note.time < now - 0.05 || note.time > now + 0.02) continue;
          hitIds.add(note.id);
          const code = keys[note.lane]; if (!code) continue;
          window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true }));
          setTimeout(() => window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true })), 40);
        }
      }, 20);
    }
    if (${JSON.stringify(scenario)} !== 'press20') {
      if (${JSON.stringify(warmup)} > 0) await new Promise(r => setTimeout(r, ${JSON.stringify(warmup)}));
      window.__HOLD_PERF.start();
    }
    return { ok: true };
  })()`, true);
  console.error('stage: pressed');
  console.error('stage: pressResult', JSON.stringify(pressResult));
  if (!pressResult || !pressResult.ok) throw new Error('press setup failed: ' + JSON.stringify(pressResult));
  await sleep(duration * 1000);
  console.error('stage: measured');
  const result = await cdp.evaluate(`(() => {
    if (window.__HOLD_TAP_TIMER) clearInterval(window.__HOLD_TAP_TIMER);
    const r = window.__HOLD_PERF.stop();
    const api = window.__glassApi;
    const lanes = Array.from(document.querySelectorAll('.lane'));
    const release = (lane, pointerId) => lanes[lane] && lanes[lane].dispatchEvent(new PointerEvent('pointerup', { pointerId, bubbles: true }));
    if (${JSON.stringify(scenario)} === 'press20') { /* already released */ }
    else if (${JSON.stringify(scenario)} === 'tapHold' || ${JSON.stringify(scenario)} === 'singleHold') release(0, 1);
    else if (${JSON.stringify(scenario)} === 'multiHold') for (let i = 0; i < 4; i++) release(i, i + 1);
    else for (let i = 0; i < 3; i++) release(i, i + 1);
    return { ...r, finalMusicTime: api.player.musicTimeNow(), laneStates: api.renderer.pressedLanes ? Array.from(api.renderer.pressedLanes) : null };
  })()`);

  const outPath = resolve(String(args.out || 'hold-report.json'));
  writeFileSync(outPath, JSON.stringify({ scenario, setup, result }, null, 2));
  console.log(JSON.stringify(result, null, 2));
} finally {
  if (ws && ws.readyState === WebSocket.OPEN) ws.close();
  if (child) child.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch (_) { /* temp profile may stay locked briefly */ }
}
