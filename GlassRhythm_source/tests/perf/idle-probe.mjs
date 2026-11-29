/**
 * 空载基线专项探针：Expert 谱面、纯播放（不按键 / 不命中），逐模块消融。
 *
 * Usage:
 *   node tests/perf/idle-probe.mjs --file=<probe html> --seconds=10 --throttle=6 \
 *     --out=tests/perf/idle_before.json
 *
 * 输出：FPS 均值/最低、掉帧时间点、Long Task、renderer 每帧扫描/可见/DOM 写入、
 *       CDP Performance 计数（Layout / RecalcStyle / Script / Task 时长）。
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
if (!args.file && !args.url) throw new Error('--file or --url is required');
const seconds = Number(args.seconds || 10);
const throttle = Number(args.throttle || 6);
const repeatTimes = Number(args.repeat || 8);
const difficulty = String(args.difficulty || 'expert');
const mode = String(args.mode || 'idle'); // idle | hold
const fingerMode = String(args.finger || 'standard'); // two | standard | multi（只影响探针页设置）
const autoFlag = args.auto === true || args.auto === '1';
const profileFlag = args.profile === true || args.profile === '1';
/** 桌面档：1280x800 / DPR1 / fine pointer；默认仍是 390x844 / DPR2 / coarse。 */
const desktopFlag = args.desktop === true || args.desktop === '1';
/** 允许直接测云端发布页 URL；未指定时用 pathToFileURL 打开本地 standalone。 */
const pageUrl = args.url ? String(args.url) : null;
const warmupMs = Number(args.warmup || 5000);
const navWaitMs = Number(args.navWait || 3500);
if (!['easy', 'normal', 'hard', 'expert', 'master'].includes(difficulty)) {
  throw new Error('unsupported --difficulty: ' + difficulty);
}
if (!['idle', 'hold'].includes(mode)) throw new Error('unsupported --mode: ' + mode);

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGE_CANDIDATES.find((p) => existsSync(p));
if (!edge) throw new Error('Edge executable not found');

/** 页面内安装：必须作为 document-start 脚本注入，才能覆盖 renderer.update。 */
function installIdlePerf() {
  const D = {
    frames: [], drops: [], longTasks: [], rafUpdate: [], heap: [],
    domWrites: 0, forcedReads: 0, classOps: 0, appends: 0, removes: 0,
    running: false, t0: 0, wrapped: false, readInFrame: false, maxVoices: 0,
    runToken: 0, perf0: null, gcCount: 0, gcPauseMs: 0,
  };
  window.__IDLE_D = D;
  try {
    window.setInterval(() => {
      const hs = window.__glassApi && window.__glassApi.hitSounds;
      if (hs && typeof hs.stats === 'function') {
        const st = hs.stats();
        D.maxVoices = Math.max(D.maxVoices, st && st.activeTotal ? st.activeTotal : 0);
      }
    }, 250);
  } catch (_) { /* optional */ }

  // Headless Chromium 的 rAF 不受 vsync 限制（实测 ~200Hz），这里统一限到 60Hz，
  // 让探针统计的「每帧」与真实 60Hz 移动端一帧等价。仅影响探针页面。
  try {
    let lastTick = 0;
    let seq = 0;
    const timers = new Map();
    window.requestAnimationFrame = (cb) => {
      const id = ++seq;
      const now = performance.now();
      const wait = Math.max(0, 1000 / 60 - (now - lastTick));
      const timer = setTimeout(() => {
        timers.delete(id);
        lastTick = performance.now();
        cb(lastTick);
      }, wait);
      timers.set(id, timer);
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      const timer = timers.get(id);
      if (timer !== undefined) { clearTimeout(timer); timers.delete(id); }
    };
  } catch (_) { /* keep native rAF if patch unavailable */ }

  const wrap = (obj, name, cb) => {
    if (!obj || typeof obj[name] !== 'function') return false;
    const fn = obj[name];
    obj[name] = function (...a) {
      const s = performance.now();
      try { return fn.apply(this, a); } finally { cb(performance.now() - s, a); }
    };
    return true;
  };
  const wrapGetter = (obj, name, cb) => {
    try {
      const desc = Object.getOwnPropertyDescriptor(obj, name);
      if (!desc || typeof desc.get !== 'function') return;
      Object.defineProperty(obj, name, {
        configurable: true,
        get() { cb(); return desc.get.call(this); },
        set(v) { return desc.set ? desc.set.call(this, v) : undefined; },
      });
    } catch (_) { /* optional */ }
  };
  try {
    const setProperty = CSSStyleDeclaration.prototype.setProperty;
    CSSStyleDeclaration.prototype.setProperty = function (...a) {
      if (D.running) D.domWrites++;
      return setProperty.apply(this, a);
    };
    for (const prop of ['transform', 'opacity', 'visibility', 'display', 'top', 'left']) {
      wrapGetter(CSSStyleDeclaration.prototype, prop, () => { if (D.running) D.domWrites++; });
    }
    for (const prop of ['offsetTop', 'offsetLeft', 'offsetWidth', 'offsetHeight']) {
      wrapGetter(HTMLElement.prototype, prop, () => { if (D.running && D.readInFrame) D.forcedReads++; });
    }
    wrapGetter(Element.prototype, 'getBoundingClientRect', () => {});
    try {
      const rect = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function (...a) {
        if (D.running && D.readInFrame) D.forcedReads++;
        return rect.apply(this, a);
      };
    } catch (_) { /* optional */ }
    for (const op of ['add', 'remove', 'toggle']) {
      const fn = DOMTokenList.prototype[op];
      DOMTokenList.prototype[op] = function (...a) {
        if (D.running) D.classOps++;
        return fn.apply(this, a);
      };
    }
    const append = Node.prototype.appendChild;
    Node.prototype.appendChild = function (n) { if (D.running) D.appends++; return append.call(this, n); };
    const remove = HTMLElement.prototype.remove;
    HTMLElement.prototype.remove = function () { if (D.running) D.removes++; return remove.call(this); };
  } catch (_) { /* instrumentation best-effort */ }

  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (D.running) D.longTasks.push({ t: +(e.startTime - D.t0).toFixed(0), d: +e.duration.toFixed(1) });
      }
    }).observe({ entryTypes: ['longtask'] });
  } catch (_) { /* unsupported */ }
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!D.running) continue;
        D.gcCount++;
        D.gcPauseMs += e.duration || 0;
      }
    }).observe({ entryTypes: ['gc'] });
  } catch (_) { /* gc entryType unsupported in this engine */ }

  const wrapTimer = setInterval(() => {
    const api = window.__glassApi;
    if (!api || !api.renderer || D.wrapped) return;
    D.wrapped = true;
    D.rendererKeys = Object.keys(api.renderer).filter((k) => /perf|scan|writ|visib|note|frame/i.test(k)).slice(0, 40);
    D.rendererPerfRef = api.renderer.perf || api.renderer._perf || null;
    D.noteWriteCounts = D.noteWriteCounts || {};
    for (const name of ['writeTransform', 'writeHoldStyle', 'writeOpacity', 'layoutHold', 'setNear', 'setHolding', 'setTailNear']) {
      const fn = api.renderer[name];
      if (typeof fn !== 'function') continue;
      api.renderer[name] = function (...a) {
        if (D.running) D.noteWriteCounts[name] = (D.noteWriteCounts[name] || 0) + 1;
        return fn.apply(this, a);
      };
    }
    D.origRenderer = {
      update: api.renderer.update,
      spawnShards: api.renderer.spawnShards,
      spawnBurst: api.renderer.spawnBurst,
      spawnGrade: api.renderer.spawnGrade,
      spawnCompletion: api.renderer.spawnCompletion,
    };
    D.origLowFrequencyEnergy = api.player.lowFrequencyEnergy;
    wrap(api.renderer, 'update', (ms) => { if (D.running) D.rafUpdate.push(ms); });
    D.origRenderer.update = api.renderer.update; // 恢复时保留探针包装，便于统计 update 耗时
    clearInterval(wrapTimer);
  }, 20);

  /** 每个消融用例前恢复所有可变状态，避免顺序污染。 */
  window.__IDLE_RESET = () => {
    const o = D.origRenderer;
    const r = window.__glassApi && window.__glassApi.renderer;
    const p = window.__glassApi && window.__glassApi.player;
    if (o && r) for (const k of Object.keys(o)) r[k] = o[k];
    if (p && D.origLowFrequencyEnergy) p.lowFrequencyEnergy = D.origLowFrequencyEnergy;
    if (p) p.setFftInterval(0);
    const backdrop = document.getElementById('backdrop');
    if (backdrop) backdrop.style.display = '';
    const breath = document.getElementById('coverBreath');
    if (breath) { breath.checked = true; breath.dispatchEvent(new Event('change', { bubbles: true })); }
    const debug = document.getElementById('debugToggle');
    if (debug) { debug.checked = false; debug.dispatchEvent(new Event('change', { bubbles: true })); }
    if (window.__glassPerfApi) window.__glassPerfApi.setLowFx(false);
    const decor = document.getElementById('idle-ablation-decor');
    if (decor) decor.remove();
  };

  window.__IDLE_PERF = {
    start() {
      const perf = window.__glassApi && window.__glassApi.renderer;
      D.perf0 = perf && perf.getPerfSnapshot ? perf.getPerfSnapshot() : null;
      D.frames = []; D.drops = []; D.longTasks = []; D.rafUpdate = []; D.heap = [];
      D.domWrites = 0; D.forcedReads = 0; D.classOps = 0; D.appends = 0; D.removes = 0;
      D.gcCount = 0; D.gcPauseMs = 0;
      D.noteWriteCounts = {};
      D.missLog = [];
      D.hitCalls = []; D.scanLog = []; D.updateLog = []; D.resetLog = [];
      D.heapTimer = setInterval(() => {
        D.heap.push([performance.now() - D.t0, (performance.memory || {}).usedJSHeapSize || 0]);
      }, 1000);
      D.t0 = performance.now(); D.running = true;
      const token = ++D.runToken;
      const loop = (t) => {
        if (!D.running || token !== D.runToken) return;
        D.readInFrame = true;
        D.frames.push(t);
        D.readInFrame = false;
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    },
    stop() {
      D.running = false;
      clearInterval(D.heapTimer);
      const t1 = performance.now();
      const dts = [];
      for (let i = 1; i < D.frames.length; i++) {
        const dt = D.frames[i] - D.frames[i - 1];
        dts.push(dt);
        if (dt > 33.4) D.drops.push({ t: +(D.frames[i] - D.t0).toFixed(0), dt: +dt.toFixed(1) });
      }
      const eff = dts.map((dt) => Math.max(dt, 1000 / 60));
      const sum = eff.reduce((a, b) => a + b, 0);
      const sorted = dts.slice().sort((a, b) => a - b);
      const q = (p) => sorted.length ? +sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))].toFixed(2) : 0;
      const stat = (api) => api && api.renderer && api.renderer.getPerfSnapshot ? api.renderer.getPerfSnapshot() : null;
      const perf = stat(window.__glassApi);
      const p0 = D.perf0 || {};
      const frames = Math.max(1, dts.length);
      const delta = (k) => perf && D.perf0 ? Math.max(0, (perf[k] || 0) - (p0[k] || 0)) : null;
      return {
        durationMs: Math.round(t1 - D.t0), frames: dts.length,
        avgFps: sum ? +(1000 * dts.length / sum).toFixed(1) : 0,
        minFps: eff.length ? +(1000 / Math.max(...eff)).toFixed(1) : 0,
        p50FrameMs: q(0.5), p95FrameMs: q(0.95), p99FrameMs: q(0.99),
        maxFrameMs: dts.length ? +Math.max(...dts).toFixed(1) : 0,
        frameBuckets: {
          within16_7: dts.filter((x) => x <= 16.7).length,
          over16_7: dts.filter((x) => x > 16.7).length,
          over33_4: dts.filter((x) => x > 33.4).length,
          within16_7Pct: dts.length ? +(100 * dts.filter((x) => x <= 16.7).length / dts.length).toFixed(1) : 0,
        },
        dropCount: D.drops.length, drops: D.drops.slice(0, 40),
        worstDrops: D.drops.slice().sort((a, b) => b.dt - a.dt).slice(0, 10),
        longTasks: {
          count: D.longTasks.length,
          totalMs: +D.longTasks.reduce((a, x) => a + x.d, 0).toFixed(1),
          maxMs: +Math.max(0, ...D.longTasks.map((x) => x.d)).toFixed(1),
          over50: D.longTasks.filter((x) => x.d > 50).length,
        },
        rendererUpdateMs: {
          count: D.rafUpdate.length,
          avg: D.rafUpdate.length ? +(D.rafUpdate.reduce((a, b) => a + b, 0) / D.rafUpdate.length).toFixed(3) : 0,
          p95: (() => { const s = D.rafUpdate.slice().sort((a, b) => a - b); return s.length ? +s[Math.floor(s.length * 0.95)].toFixed(3) : 0; })(),
        },
        perFrame: {
          noteScanned: delta('scannedTotal') == null ? null : +(delta('scannedTotal') / frames).toFixed(1),
          noteVisible: delta('visibleTotal') == null ? null : +(delta('visibleTotal') / frames).toFixed(1),
          rendererWrites: delta('writes') == null ? null : +(delta('writes') / frames).toFixed(1),
          domStyleWrites: +(D.domWrites / frames).toFixed(1),
          forcedLayoutReads: +(D.forcedReads / frames).toFixed(1),
          classOps: +(D.classOps / frames).toFixed(1),
          append: +(D.appends / frames).toFixed(1),
          remove: +(D.removes / frames).toFixed(1),
          noteTransformWrites: +(((D.noteWriteCounts || {}).writeTransform || 0) / frames).toFixed(2),
          holdGeometryWrites: +(((D.noteWriteCounts || {}).layoutHold || 0) / frames).toFixed(2),
          holdStyleWrites: +(((D.noteWriteCounts || {}).writeHoldStyle || 0) / frames).toFixed(2),
          nearStateWrites: +(((D.noteWriteCounts || {}).setNear || 0) / frames).toFixed(2),
        },
        heap: D.heap.length ? {
          startKB: Math.round(D.heap[0][1] / 1024),
          endKB: Math.round(D.heap[D.heap.length - 1][1] / 1024),
          growthKB: Math.round((D.heap[D.heap.length - 1][1] - D.heap[0][1]) / 1024),
          maxKB: Math.round(Math.max(...D.heap.map((h) => h[1])) / 1024),
          series: D.heap.map(([t, v]) => [+(t / 1000).toFixed(1), Math.round(v / 1024)]),
        } : null,
        rendererSnapshot: perf,
        rendererKeys: D.rendererKeys || [],
        rendererPerfSample: D.rendererPerfRef ? { ...D.rendererPerfRef } : null,
        maxHitSoundVoices: D.maxVoices,
        hitSoundCalls: D.hitSoundCalls || 0,
        missLog: (D.missLog || []).slice(0, 20),
        updateLog: (D.updateLog || []).slice(0, 40),
        scanLog: (D.scanLog || []).slice(0, 40),
        resetLog: (D.resetLog || []).slice(0, 30),
        hitCalls: (D.hitCalls || []).filter((x) => !x.ok).slice(0, 20),
        firstHits: (D.hitCalls || []).slice(0, 20),
        gc: {
          count: D.gcCount,
          pauseMs: +D.gcPauseMs.toFixed(1),
          note: 'PerformanceObserver entryTypes=["gc"] 仅在支持该类型的内核上计数；0 不代表无 GC，仅代表不可观测。',
        },
      };
    },
  };
}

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
  async metrics() {
    const { metrics } = await this.send('Performance.getMetrics');
    const out = {};
    for (const m of metrics) out[m.name] = m.value;
    return out;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = mkdtempSync(join(tmpdir(), 'gr-idle-'));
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
  if (profileFlag) await cdp.send('Profiler.enable');
  if (desktopFlag) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  } else {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  }
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__GR_PROBE_EXPOSE=true;window.__GR_IDLE_PROBE=true;' });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${installIdlePerf.toString()})();` });
  const fileUrl = pageUrl || pathToFileURL(resolve(String(args.file))).href;
  // 生成 Expert 谱面：复用内置 16 秒测试音频并循环 8 次，得到约 128 秒谱面。
  const setupExpr = `(async () => {
    const bytes = window.__glassMakeTestAudio && window.__glassMakeTestAudio();
    if (!bytes) return { error: 'no test audio generator' };
    const repeat = ${repeatTimes};
    const payload = bytes.slice(44);
    const out = new Uint8Array(44 + payload.length * repeat);
    out.set(bytes.slice(0, 44), 0);
    for (let i = 0; i < repeat; i++) out.set(payload, 44 + i * payload.length);
    const u32 = (o, v) => { out[o]=v&255; out[o+1]=(v>>>8)&255; out[o+2]=(v>>>16)&255; out[o+3]=(v>>>24)&255; };
    u32(4, out.length - 8); u32(40, payload.length * repeat);
    const input = document.getElementById('audioInput');
    const dt = new DataTransfer();
    dt.items.add(new File([out], '${difficulty}-${mode}.wav', { type: 'audio/wav' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 400));
    const sel = document.getElementById('chartDifficulty');
    sel.value = ${JSON.stringify(difficulty)}; sel.dispatchEvent(new Event('change', { bubbles: true }));
    const fingerBtn = document.querySelector('[data-finger="${fingerMode}"]');
    if (fingerBtn) fingerBtn.click();
    try { await window.__glassApi.generate(); }
    catch (e) { return { error: 'generate failed: ' + (e && e.message ? e.message : String(e)) }; }
    let chart = window.__glassApi.getChart();
    let holdInjected = 0;
    if (${args.dense ? 'true' : 'false'}) {
      // 高物量渲染压力谱面（仅探针页注入；不修改生成器 / 判定 / 音效）。
      // Master 目标 280 NPM ≈ 4.67 note/s，含少量 Hold 与 Chord 以覆盖最重绘制路径。
      const colors = ['#7fe3ff','#ffcf87','#ff9ec7','#a9ffbe','#b6a6ff','#ffe08a'];
      const laneCount = window.__glassLaneApi ? window.__glassLaneApi.getCount() : 6;
      const make = (id, t, lane, type, duration) => {
        const base = { id, time: +t.toFixed(3), lane, color: colors[lane % colors.length],
          accent: type === 'hold', beat: Math.round(t * 2), type,
          judged: false, result: null, status: 'pending' };
        return type === 'hold'
          ? { ...base, headTime: base.time, duration, tailTime: +(base.time + duration).toFixed(3), tailResult: null }
          : base;
      };
      const notes = [];
      const end = Math.min(${(args.denseSeconds ? Number(args.denseSeconds) : 60)},
        (window.__glassApi.player.duration || 60) - 1);
      const step = 60 / ${(args.npm ? Number(args.npm) : 280)};
      let i = 0;
      for (let t = 3; t < end; t += step, i++) {
        const lane = (i * 3 + Math.floor(i / 7)) % laneCount;
        if (i % 17 === 0) {
          notes.push(make('dense-hold-' + i, t, lane, 'hold', 1.2));
        } else {
          notes.push(make('dense-tap-' + i, t, lane, 'tap'));
          if (i % 13 === 0) notes.push(make('dense-chord-' + i, t, (lane + 2) % laneCount, 'tap'));
        }
      }
      notes.sort((a, b) => a.time - b.time || a.lane - b.lane);
      window.__glassApi.setChart({ ...chart, notes, config: { ...chart.config, laneCount } });
      chart = window.__glassApi.getChart();
      holdInjected = 2;
    }
    if (${JSON.stringify(mode)} === 'hold') {
      const colors = ['#7fe3ff','#ffcf87','#ff9ec7','#a9ffbe','#b6a6ff','#ffe08a'];
      const make = (id, t, lane, type, duration) => {
        const base = { id, time: t, lane, color: colors[lane % colors.length], accent: type === 'hold', beat: Math.round(t / 0.5), type, judged: false, result: null, status: 'pending' };
        return type === 'hold'
          ? { ...base, headTime: t, duration, tailTime: t + duration, tailResult: null }
          : base;
      };
      const notes = [make('baseline-hold', 2.5, 0, 'hold', 42)];
      const end = Math.min(45, (window.__glassApi.player.duration || 60) - 0.5);
      for (let t = 2.8, i = 0; t < end; t += 0.13, i++) {
        notes.push(make('tap-' + i, +t.toFixed(3), 1 + (i % 5), 'tap'));
      }
      notes.sort((a, b) => a.time - b.time || a.lane - b.lane);
      if (window.__glassLaneApi) window.__glassLaneApi.applyCount(6);
      window.__glassApi.setChart({ ...chart, notes, config: { ...chart.config, laneCount: 6 } });
      chart = window.__glassApi.getChart();
      holdInjected = 1;
    }
    const calib = document.getElementById('calibrationOverlay'); if (calib) calib.hidden = true;
    const debug = document.getElementById('debugToggle'); if (debug) { debug.checked = false; debug.dispatchEvent(new Event('change', { bubbles: true })); }
    if (${autoFlag}) {
      const D0 = window.__IDLE_D;
      const ap = window.__glassApi.autoPlay || window.__glassAutoPlay;
      if (ap) ap.toggle(true);
      const apCtl = window.__glassApi.autoPlay || window.__glassAutoPlay;
      if (D0 && apCtl && typeof apCtl.scan === 'function') {
        const origScan = apCtl.scan.bind(apCtl);
        apCtl.scan = (now) => { const out = origScan(now); D0.scanLog = D0.scanLog || []; if (D0.scanLog.length < 40) D0.scanLog.push({ now: +now.toFixed(3), cursor: apCtl.cursor, rCursor: window.__glassApi.renderer.missCursor }); return out; };
      }
      if (D0 && apCtl && typeof apCtl.callAutoHit === 'function') {
        D0.missCalls = [];
        const origHitCall = apCtl.callAutoHit.bind(apCtl);
        apCtl.callAutoHit = (...args) => {
          const out = origHitCall(...args);
          D0.hitCalls = D0.hitCalls || [];
          D0.hitCalls.push({ lane: args[0], time: +args[1].toFixed(3), ok: !!out, hitId: out && out.noteId, hitResult: out && out.result, hitDelta: out && out.deltaMs, hitTime: out && out.note && out.note.time,
          judgedAfter: out ? (function(){ const rr = window.__glassApi.renderer; const ix = rr.notes.findIndex((n) => n.id === out.noteId); return { judged: ix >= 0 ? rr.judged[ix] : null, ix, cursor: rr.missCursor, notesLen: rr.notes.length }; })() : null, now: +(apCtl.snapshot().lastNow || 0).toFixed(3) });
          return out;
        };
      }
      if (D0) {
        D0.missLog = [];
        const rr = window.__glassApi.renderer;
        const origRes = rr.onResult;
        rr.onResult = (r) => {
          if (r && r.result === 'miss') {
            const ix = rr.notes.findIndex((n) => n.id === r.noteId);
            D0.missLog.push({ id: r.noteId, t: r.note && r.note.time, now: window.__glassApi.player.musicTimeNow(), deltaMs: r.deltaMs, ix, judged: ix >= 0 ? rr.judged[ix] : null, cursor: rr.missCursor, atCursorId: rr.notes[(rr.missCursor || 0) - 1] && rr.notes[(rr.missCursor || 0) - 1].id, notesLen: rr.notes.length });
          }
          origRes && origRes(r);
        };
      }
      if (D0) {
        const rr = window.__glassApi.renderer;
        D0.updateLog = [];
        const origUpdateWrap = rr.update;
        rr.update = function (t) { const before = rr.missCursor; const out = origUpdateWrap.call(this, t); if (D0.updateLog.length < 40) D0.updateLog.push({ t: +t.toFixed(3), before, after: rr.missCursor }); return out; };
        D0.resetLog = [];
        for (const name of ['reset', 'resetJudgeState', 'loadChart']) {
          const orig = rr[name];
          if (typeof orig === 'function') rr[name] = function (...a) { D0.resetLog.push({ name, t: window.__glassApi.player.musicTimeNow() }); return orig.apply(this, a); };
        }
      }
      const hs = window.__glassApi.hitSounds;
      if (hs && typeof hs.playHitSound === 'function') {
        const D = window.__IDLE_D;
        const origSound = hs.playHitSound.bind(hs);
        hs.playHitSound = (...args) => {
          const out = origSound(...args);
          if (D) {
            D.hitSoundCalls = (D.hitSoundCalls || 0) + 1;
            try { const st = hs.stats(); D.maxVoices = Math.max(D.maxVoices, st && st.activeTotal ? st.activeTotal : 0); } catch (_) {}
          }
          return out;
        };
      }
    }
    window.__glassApi.player.play();
    return {
      notes: chart && chart.notes.length, difficulty: chart && chart.config.difficulty,
      genStats: window.__glassApi.stats ? window.__glassApi.stats() : null,
      finger: window.localStorage.getItem('rhythm.fingerDifficulty'),
      duration: window.__glassApi.player.duration,
      mode: ${JSON.stringify(mode)}, holdInjected,
      debugHidden: document.getElementById('debugPanel').hidden,
      idleVersion: window.__GR_IDLE_VERSION ?? null,
      autoVersion: window.__GR_AUTOPLAY_VERSION ?? null,
      autoSnap: (window.__glassApi.autoPlay || window.__glassAutoPlay) ? (window.__glassApi.autoPlay || window.__glassAutoPlay).snapshot() : null,
      idleConfig: window.__glassIdleApi ? window.__glassIdleApi.config : null,
    };
  })()`;

  const cases = [
    ['baseline', '() => {}'],
    ['lowFxOff', `() => { window.__glassPerfApi.setLowFx(false); }`],
    ['bgOff', `() => { document.getElementById('backdrop').style.display='none'; const t=document.getElementById('coverBreath'); t.checked=false; t.dispatchEvent(new Event('change',{bubbles:true})); }`],
    ['notesOff', `() => { const r=window.__glassApi.renderer; r.writeTransform=function(){}; r.writeHoldStyle=function(){}; }`],
    ['particlesOff', `() => { const r=window.__glassApi.renderer; for (const k of ['spawnShards','spawnBurst','spawnGrade','spawnCompletion']) r[k]=function(){}; }`],
    ['debugOff', `() => { const t=document.getElementById('debugToggle'); t.checked=false; t.dispatchEvent(new Event('change',{bubbles:true})); }`],
    ['debugOn', `() => { const t=document.getElementById('debugToggle'); t.checked=true; t.dispatchEvent(new Event('change',{bubbles:true})); }`],
    ['holdStyleOff', `() => { const s=document.createElement('style'); s.id='idle-ablation-decor'; s.textContent='.hold-body,.hold-tail,.note.is-holding{filter:none!important;box-shadow:none!important;text-shadow:none!important;animation:none!important}.hold-body::after{display:none!important}'; document.head.appendChild(s); }`],
    ['laneAnimOff', `() => { const s=document.createElement('style'); s.id='idle-ablation-decor'; s.textContent='.lane::before,.judge-line,.status-dot,.empty-rings{animation:none!important;filter:none!important;box-shadow:none!important}'; document.head.appendChild(s); }`],
    ['laneGlowOff', `() => { const s=document.createElement('style'); s.id='idle-ablation-laneglow'; s.textContent='.lane-touch-glow,.lane.pressed,.lane-hit-strong{display:none!important}'; document.head.appendChild(s); if (window.__glassLaneTouchApi && window.__glassLaneTouchApi.clear) window.__glassLaneTouchApi.clear(); }`],
    ['decorOff', `() => { const s=document.createElement('style'); s.id='idle-ablation-decor'; s.textContent='.status-dot,.empty-rings,.judge-line,.lane::before{animation:none!important;filter:none!important;box-shadow:none!important}.note,.backdrop-image,.preview-note{will-change:auto!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important}'; document.head.appendChild(s); }`],
    ['audioOff', `() => { const p=window.__glassApi.player; if (typeof p.setFftInterval === 'function') p.setFftInterval(1e9); p.lowFrequencyEnergy=function(){return 0}; }`],
    ['lowFxOn', `() => { window.__glassPerfApi.setLowFx(true); }`],
    ['lowFxFull', `() => { window.__glassPerfApi.setLowFx(true); if (window.__glassHoldPerfApi) window.__glassHoldPerfApi.setHoldFx(true); }`],
    // 60 帧专项：在已开启低特效的前提下逐项消融，避免把低特效自身的收益重复计入。
    ['lowFxBaseline', `() => { window.__glassPerfApi.setLowFx(true); }`],
    ['lowFxJudgeOff', `() => {
      window.__glassPerfApi.setLowFx(true);
      const s = document.createElement('style'); s.id = 'fps60-ablate-judge';
      s.textContent = '.judge-line{background:rgba(255,255,255,.82)!important;box-shadow:none!important;animation:none!important}.status-dot,.empty-rings{animation:none!important;filter:none!important;box-shadow:none!important}';
      document.head.appendChild(s);
    }`],
    ['lowFxBgOff', `() => {
      window.__glassPerfApi.setLowFx(true);
      const b = document.getElementById('backdrop'); if (b) b.style.display = 'none';
      const t = document.getElementById('coverBreath'); if (t) { t.checked = false; t.dispatchEvent(new Event('change', { bubbles: true })); }
    }`],
    ['lowFxAudioOff', `() => {
      window.__glassPerfApi.setLowFx(true);
      const p = window.__glassApi.player;
      if (typeof p.setFftInterval === 'function') p.setFftInterval(1e9);
      p.lowFrequencyEnergy = function () { return 0; };
    }`],
    ['lowFxMinimal', `() => {
      window.__glassPerfApi.setLowFx(true);
      const b = document.getElementById('backdrop'); if (b) b.style.display = 'none';
      const t = document.getElementById('coverBreath'); if (t) { t.checked = false; t.dispatchEvent(new Event('change', { bubbles: true })); }
      const p = window.__glassApi.player;
      if (typeof p.setFftInterval === 'function') p.setFftInterval(1e9);
      p.lowFrequencyEnergy = function () { return 0; };
      const s = document.createElement('style'); s.id = 'fps60-ablate-judge';
      s.textContent = '.judge-line{background:rgba(255,255,255,.82)!important;box-shadow:none!important;animation:none!important}.status-dot,.empty-rings{animation:none!important;filter:none!important;box-shadow:none!important}';
      document.head.appendChild(s);
    }`],
  ];
  const only = args.only ? String(args.only).split(',').map((s) => s.trim()) : null;
  const selected = only
    ? cases.filter(([name]) => only.includes(name) || name === 'baselineRepeat')
    : [...cases, ['baselineRepeat', '() => {}']];
  /** 把 CDP CPU Profile 的 hitCount 汇总为按函数名的自耗时 Top N。 */
  const summarizeProfile = (profile) => {
    const nodes = (profile && profile.nodes) || [];
    const byId = new Map();
    for (const n of nodes) byId.set(n.id, n);
    const self = new Map();
    const bump = (id, hits) => {
      const n = byId.get(id);
      if (!n) return;
      const f = n.callFrame || {};
      const name = String(f.functionName || '(anonymous)');
      const url = String(f.url || '').split('/').pop().split('?')[0];
      const key = `${name}@${url}:${f.lineNumber ?? 0}`;
      const cur = self.get(key) || { name, url, line: f.lineNumber ?? 0, hits: 0 };
      cur.hits += hits;
      self.set(key, cur);
    };
    if (Array.isArray(profile.samples) && profile.samples.length) {
      for (const id of profile.samples) bump(id, 1);
    } else {
      for (const n of nodes) if (n.hitCount) bump(n.id, n.hitCount);
    }
    const total = [...self.values()].reduce((a, x) => a + x.hits, 0) || 1;
    return {
      samples: (profile.samples || []).length,
      timeDeltasMs: profile.timeDeltas
        ? +profile.timeDeltas.reduce((a, b) => a + b, 0).toFixed(0) / 1000 : null,
      top: [...self.values()].sort((a, b) => b.hits - a.hits).slice(0, 15)
        .map((x) => ({ ...x, pct: +(100 * x.hits / total).toFixed(1) })),
    };
  };
  const results = {};
  let setup = null;
  const waitMusic = async (target) => {
    for (let i = 0; i < 160; i++) {
      try {
        const t = await cdp.evaluate('window.__glassApi && window.__glassApi.player.musicTimeNow()');
        if (typeof t === 'number' && t >= target) return t;
      } catch (_) { /* navigation in progress */ }
      await sleep(60);
    }
    return -1;
  };
  for (const [name, setupCode] of selected) {
    // 每个用例独立页面：避免 JIT 预热 / 累积状态造成的顺序漂移。
    let caseSetup = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      await cdp.send('Page.navigate', { url: fileUrl });
      await sleep(navWaitMs);
      caseSetup = await cdp.evaluate(setupExpr, true);
      if (caseSetup && !caseSetup.error && caseSetup.notes) break;
      console.error(`stage: setup retry ${attempt + 1} for ${name}`, JSON.stringify(caseSetup));
    }
    if (!caseSetup || caseSetup.error || !caseSetup.notes) {
      throw new Error('setup failed: ' + JSON.stringify(caseSetup));
    }
    if (!setup) { setup = caseSetup; console.error('stage: setup', JSON.stringify(setup)); }
    if (await waitMusic(4) < 0) throw new Error(`case ${name}: music time did not advance`);
    await sleep(warmupMs); // 固定预热窗口，让 JIT / 合成器进入稳态
    await cdp.evaluate(`(${setupCode})()`);
    await cdp.evaluate(`(() => { const r=window.__glassApi.renderer; r.reset(); const p=window.__glassApi.player; p.stop(); p.play(); })()`);
    if (mode === 'hold') {
      const pressed = await cdp.evaluate(`(async () => {
        const api = window.__glassApi;
        const started = performance.now();
        while (api.player.musicTimeNow() < 2.45 && performance.now() - started < 12000) {
          await new Promise(r => setTimeout(r, 10));
        }
        const lane = document.querySelectorAll('.lane')[0];
        if (!lane) return { error: 'lane 0 missing' };
        lane.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, bubbles: true, cancelable: true, isPrimary: true }));
        return { t: +api.player.musicTimeNow().toFixed(3), holding: document.querySelectorAll('.note.is-holding').length };
      })()`, true);
      if (pressed && pressed.error) throw new Error('hold press failed: ' + pressed.error);
      console.error('stage: hold pressed', JSON.stringify(pressed));
    }
    if (await waitMusic(4) < 0) throw new Error(`case ${name}: music time did not advance after reset`);
    const m0 = await cdp.metrics();
    let profile = null;
    if (profileFlag && name === 'baseline') await cdp.send('Profiler.start');
    await cdp.evaluate('window.__IDLE_PERF.start()');
    await sleep(seconds * 1000);
    const sample = await cdp.evaluate('window.__IDLE_PERF.stop()');
    if (profileFlag && name === 'baseline') {
      const { profile: raw } = await cdp.send('Profiler.stop');
      profile = summarizeProfile(raw);
    }
    sample.idleStats = await cdp.evaluate('window.__glassIdleApi ? window.__glassIdleApi.stats() : null');
    sample.rendererPerf = await cdp.evaluate('window.__glassPerfApi ? window.__glassPerfApi.stats().renderer : null');
    const m1 = await cdp.metrics();
    const delta = (k) => +(m1[k] - m0[k]).toFixed(2);
    results[name] = {
      ...sample,
      cpuProfile: profile,
      lowFxState: await cdp.evaluate(`(() => ({
        htmlLowFx: document.documentElement.classList.contains('low-fx'),
        holdFxOff: document.documentElement.classList.contains('hold-fx-off'),
        perfLowFx: window.__glassPerfApi && window.__glassPerfApi.stats ? !!window.__glassPerfApi.stats().lowFx : null,
        renderer: window.__glassApi && window.__glassApi.renderer && window.__glassApi.renderer.getPerfSnapshot
          ? { highDensity: window.__glassApi.renderer.getPerfSnapshot().highDensity, noteQuantum: window.__glassApi.renderer.getPerfSnapshot().noteQuantum }
          : null,
      }))()`),
      perfMetrics: {
        layoutCount: delta('LayoutCount'),
        recalcStyleCount: delta('RecalcStyleCount'),
        layoutMs: delta('LayoutDuration'),
        recalcStyleMs: delta('RecalcStyleDuration'),
        scriptMs: delta('ScriptDuration'),
        taskMs: delta('TaskDuration'),
      },
      noteCount: caseSetup.notes,
    };
    console.error(`stage: case ${name} fps=${sample.avgFps} min=${sample.minFps} writes/frame=${sample.perFrame.rendererWrites}`);
  }
  const base = results.baseline || results.baselineRepeat || results[Object.keys(results)[0]];
  const refFps = base.avgFps;
  const postRun = await cdp.evaluate(`(() => {
    const api = window.__glassApi;
    const ap = api && (api.autoPlay || window.__glassAutoPlay);
    return {
      renderer: api && api.renderer ? { ...api.renderer.stats } : null,
      auto: ap ? ap.snapshot() : null,
      playSource: ap ? ap.playSource : null,
      missStates: (() => {
        const chart = api && api.getChart && api.getChart();
        if (!chart || !api.renderer.getNoteState) return [];
        return chart.notes.filter((n) => api.renderer.getNoteState(n.id)?.result === 'MISS')
          .map((n) => ({ id: n.id, time: n.time, lane: n.lane, judged: api.renderer.getNoteState(n.id).judged }));
      })(),
      cursor: ap ? ap.cursor : -1,
      autoDoneSize: window.__GR_AUTOPLAY_DONE ? window.__GR_AUTOPLAY_DONE.size : null,
      resultCounts: window.__glassRankApi && window.__glassRankApi.snapshot ? (window.__glassRankApi.snapshot() || {}).counts : null,
      noteIndexSize: ap && ap.noteIndex ? ap.noteIndex.size : null,
      rendererCursor: api && api.renderer ? api.renderer.missCursor : null,
    };
  })()`);
  const conclusion = {
    referenceFps: +refFps.toFixed(1),
    baselineRepeatFps: results.baselineRepeat ? results.baselineRepeat.avgFps : null,
    dominates: Object.entries(results)
      .filter(([k]) => !['baseline', 'baselineRepeat', 'lowFxOff', 'lowFxOn'].includes(k))
      .map(([k, v]) => ({ case: k, fpsGain: +(v.avgFps - (results.lowFxOff || base).avgFps).toFixed(1) }))
      .sort((a, b) => b.fpsGain - a.fpsGain),
    lowFxOffFps: results.lowFxOff ? results.lowFxOff.avgFps : null,
    lowFxOnFps: results.lowFxOn ? results.lowFxOn.avgFps : null,
    lowFxGain: results.lowFxOff && results.lowFxOn
      ? +(results.lowFxOn.avgFps - results.lowFxOff.avgFps).toFixed(1) : null,
    layoutPerFrame: +(base.perfMetrics.layoutCount / Math.max(1, base.frames)).toFixed(3),
    recalcPerFrame: +(base.perfMetrics.recalcStyleCount / Math.max(1, base.frames)).toFixed(3),
  };
  const outPath = resolve(String(args.out || 'idle-report.json'));
  writeFileSync(outPath, JSON.stringify({
    setup, throttle, seconds, difficulty, mode, autoFlag, desktopFlag, pageUrl,
    warmupMs, navWaitMs, results, postRun, conclusion,
  }, null, 2));
  console.log(JSON.stringify({ setup, difficulty, mode, conclusion }, null, 2));
} finally {
  if (ws && ws.readyState === WebSocket.OPEN) ws.close();
  if (child) child.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch (_) { /* temp profile may stay locked briefly */ }
}
