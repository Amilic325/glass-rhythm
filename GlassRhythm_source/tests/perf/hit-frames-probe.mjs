/**
 * 命中瞬间链路探针：判定 → 音效 → 粒子 → 轨道高亮 → combo。
 *
 * - 每个节点的 performance.now() 单次耗时 / 20 连击平均 / 最大
 * - rAF 帧间隔（命中前后）、PerformanceObserver Long Task
 * - CDP Tracing 记录 10s，统计命中邻域的 RunTask / Layout / UpdateLayoutTree / Paint
 * - DOM 创建 / 移除、classList、强制布局读取、音频节点计数
 * - 消融开关：--ablate=particles,lane,sound,combo
 *
 * Usage:
 *   node tests/perf/hit-frames-probe.mjs --file=tests/perf/hit-frames-probe.html \
 *     --out=tests/perf/hit_baseline.json --count=20 --traceSeconds=10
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
if (!args.file) throw new Error('--file is required (probe html)');
const count = Number(args.count || 20);
const traceSeconds = Number(args.traceSeconds || 10);
const throttle = Number(args.throttle || 4);
const lowFx = args.lowFx === undefined ? false : String(args.lowFx) === '1' || String(args.lowFx) === 'true';
const ablate = String(args.ablate || '').split(',').filter(Boolean);
const interval = Number(args.interval || 0.28);
const dense = args.dense === true || String(args.dense) === '1';

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGE_CANDIDATES.find((p) => existsSync(p));
if (!edge) throw new Error('Edge executable not found');

function installPerf() {
  const D = {
    hits: [], current: null, running: false, traceOn: false,
    frames: [], longTasks: [], heap: [],
    counts: {
      domCreates: 0, domRemoves: 0, appends: 0, classOps: 0, styleWrites: 0,
      forcedLayoutReads: 0, audioNodes: 0, audioOscillators: 0, audioBufferSources: 0,
      laneFlash: 0, particles: 0, soundCalls: 0,
    },
    wrapped: false, wrappedApi: false, t0: 0,
  };
  const LABELS = [
    'hit.total', 'judge.resolveHit', 'judge.findFirst', 'judge.markJudged',
    'judge.recordDecision', 'fx.finishElement', 'fx.spawnShards', 'fx.spawnBurst',
    'fx.spawnGrade', 'fx.flashLane', 'fx.pulseJudgeLine', 'fx.shakeScreen',
    'fx.pulseNearNote', 'callback.onResult', 'combo.handleResult', 'combo.emit',
    'combo.display', 'combo.displayRender', 'combo.spawnShards',
    'sound.playHitSound', 'sound.playSlot', 'sound.playBuffer',
    'sound.playTransient', 'sound.duckMusic', 'result.handleResult',
  ];
  D.labels = LABELS;
  window.__HIT_D = D;

  const blankCounts = () => Object.fromEntries(Object.entries(D.counts).map(([k]) => [k, 0]));

  const timeInto = (label, ms) => {
    const cur = D.current;
    if (!cur) return;
    const b = cur.parts[label] || (cur.parts[label] = { calls: 0, total: 0, max: 0 });
    b.calls++;
    b.total += ms;
    if (ms > b.max) b.max = ms;
  };

  const timed = (obj, name, label, after) => {
    if (!obj || typeof obj[name] !== 'function') return false;
    const fn = obj[name];
    obj[name] = function (...a) {
      const s = D.running ? performance.now() : 0;
      try { return fn.apply(this, a); }
      finally {
        if (D.running) {
          const ms = performance.now() - s;
          timeInto(label, ms);
          if (after) after(ms, a);
        } else if (after && !D.running) after(0, a);
      }
    };
    return true;
  };

  // DOM / 布局副作用计数（只在命中区间归属到当前 hit）
  try {
    const bump = (key) => {
      D.counts[key]++;
      if (D.current) {
        D.current.counts[key] = (D.current.counts[key] || 0) + 1;
        if (key === 'forcedLayoutReads' && D.current.readStacks && D.current.readStacks.length < 6) {
          const stack = String(new Error().stack || '').split('\n').slice(1, 5).join(' | ');
          D.current.readStacks.push(stack);
        }
      }
    };
    const origAppend = Node.prototype.appendChild;
    Node.prototype.appendChild = function (...a) { bump('appends'); return origAppend.apply(this, a); };
    const origRemoveChild = Node.prototype.removeChild;
    Node.prototype.removeChild = function (...a) { bump('domRemoves'); return origRemoveChild.apply(this, a); };
    const origRemove = HTMLElement.prototype.remove;
    HTMLElement.prototype.remove = function (...a) { bump('domRemoves'); return origRemove.apply(this, a); };
    const origCreate = Document.prototype.createElement;
    Document.prototype.createElement = function (...a) { bump('domCreates'); return origCreate.apply(this, a); };
    for (const op of ['add', 'remove', 'toggle']) {
      const fn = DOMTokenList.prototype[op];
      DOMTokenList.prototype[op] = function (...a) { bump('classOps'); return fn.apply(this, a); };
    }
    const origSetProperty = CSSStyleDeclaration.prototype.setProperty;
    CSSStyleDeclaration.prototype.setProperty = function (...a) { bump('styleWrites'); return origSetProperty.apply(this, a); };
    const origRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (...a) { bump('forcedLayoutReads'); return origRect.apply(this, a); };
    for (const prop of ['offsetWidth', 'offsetHeight', 'offsetTop', 'offsetLeft']) {
      const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop);
      if (desc && desc.get) {
        Object.defineProperty(HTMLElement.prototype, prop, {
          configurable: true, enumerable: desc.enumerable,
          get() { bump('forcedLayoutReads'); return desc.get.call(this); },
          set: desc.set,
        });
      }
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC && AC.prototype) {
      for (const [name, key] of [
        ['createOscillator', 'audioOscillators'], ['createBufferSource', 'audioBufferSources'],
        ['createGain', 'audioNodes'],
      ]) {
        const fn = AC.prototype[name];
        if (typeof fn === 'function') AC.prototype[name] = function (...a) {
          bump('audioNodes'); bump(key); return fn.apply(this, a);
        };
      }
    }
  } catch (_) { /* optional instrumentation */ }

  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) D.longTasks.push({ t: e.startTime, d: e.duration });
    }).observe({ entryTypes: ['longtask'] });
  } catch (_) { /* unsupported */ }

  const ABLATE = window.__HIT_ABLATE || [];
  const applyAblation = () => {
    if (!ABLATE.length) return;
    const api = window.__glassApi || {};
    const r = api.renderer;
    if (!r) return;
    const noop = () => {};
    if (ABLATE.indexOf('particles') >= 0) {
      r.spawnShards = noop; r.spawnBurst = noop; r.spawnGrade = noop;
    }
    if (ABLATE.indexOf('lane') >= 0) r.flashLane = noop;
    if (ABLATE.indexOf('shake') >= 0) { r.pulseJudgeLine = noop; r.shakeScreen = noop; }
    if (ABLATE.indexOf('sound') >= 0 && api.hitSounds) api.hitSounds.playHitSound = noop;
    if (ABLATE.indexOf('combo') >= 0 && api.combo) {
      const c = api.combo;
      c.onChange = undefined;
      if (r.onResult) {
        const prev = r.onResult;
        const fake = { note: { type: 'tap' }, result: 'perfect' };
        // 只屏蔽 combo 订阅，保留其它结算；通过临时替换 handleResult 实现
        const origHandle = c.handleResult;
        c.handleResult = function () { /* ablated */ };
        r.__grRestoreCombo = () => { c.handleResult = origHandle; };
        void fake;
      }
    }
  };

  const wrapTimer = setInterval(() => {
    const api = window.__glassApi;
    if (!api || !api.renderer || D.wrapped) return;
    D.wrapped = true;
    const r = api.renderer;

    const origHit = r.hit;
    r.hit = function (...a) {
      if (!D.running) return origHit.apply(this, a);
      if (D.current) return origHit.apply(this, a); // 重入：同一输入链只记一次
      const cur = { id: D.hits.length, t: performance.now(), lane: a[0], parts: {}, counts: blankCounts(), readStacks: [] };
      const s = performance.now();
      D.current = cur;
      let out;
      try { out = origHit.apply(this, a); }
      finally {
        const total = performance.now() - s;
        cur.parts['hit.total'] = { calls: 1, total, max: total };
        D.current = null;
        D.hits.push(cur);
        try { performance.mark('gr-hit-' + cur.id); } catch (_) { /* ignore */ }
      }
      return out;
    };

    for (const [name, label] of [
      ['resolveHit', 'judge.resolveHit'], ['findFirstAtOrAfter', 'judge.findFirst'],
      ['markJudged', 'judge.markJudged'], ['recordDecision', 'judge.recordDecision'],
      ['finishElement', 'fx.finishElement'], ['spawnShards', 'fx.spawnShards'],
      ['spawnBurst', 'fx.spawnBurst'], ['spawnGrade', 'fx.spawnGrade'],
      ['flashLane', 'fx.flashLane'], ['pulseJudgeLine', 'fx.pulseJudgeLine'],
      ['shakeScreen', 'fx.shakeScreen'], ['pulseNearNote', 'fx.pulseNearNote'],
    ]) timed(r, name, label);

    const origResult = r.onResult;
    if (typeof origResult === 'function') {
      r.onResult = function (...a) {
        const s = D.running ? performance.now() : 0;
        try { return origResult.apply(this, a); }
        finally { if (D.running) timeInto('callback.onResult', performance.now() - s); }
      };
    }

    const combo = api.combo;
    if (combo) {
      const origEmit = combo.emit;
      if (typeof origEmit === 'function') {
        combo.emit = function (...a) {
          const s = D.running ? performance.now() : 0;
          try { return origEmit.apply(this, a); }
          finally { if (D.running) timeInto('combo.emit', performance.now() - s); }
        };
      }
      const proto = Object.getPrototypeOf(combo);
      if (proto) timed(proto, 'handleResult', 'combo.handleResult');
    }
    // ComboDisplay 原型方法（onChange 订阅链末端）
    const display = api.comboDisplay;
    if (display) {
      timed(Object.getPrototypeOf(display), 'handleChange', 'combo.display');
      timed(Object.getPrototypeOf(display), 'render', 'combo.displayRender');
      timed(Object.getPrototypeOf(display), 'spawnShards', 'combo.spawnShards');
    }

    const hs = api.hitSounds;
    if (hs) {
      timed(hs, 'playHitSound', 'sound.playHitSound', () => {
        if (D.current) { D.current.counts.soundCalls = (D.current.counts.soundCalls || 0) + 1; }
      });
      for (const [name, label] of [
        ['playSlot', 'sound.playSlot'], ['playBuffer', 'sound.playBuffer'],
        ['playTransient', 'sound.playTransient'],
      ]) timed(hs, name, label);
      timed(hs, 'resolve', 'sound.resolve');
    }
    const player = api.player;
    if (player) timed(player, 'duckMusic', 'sound.duckMusic');
    const rt = api.resultTracker;
    if (rt) timed(rt, 'handleResult', 'result.handleResult');

    applyAblation();
    clearInterval(wrapTimer);
  }, 20);

  window.__HIT_PERF = {
    setTrace(on) { D.traceOn = !!on; },
    start() {
      D.hits = []; D.frames = []; D.longTasks = []; D.heap = [];
      for (const k of Object.keys(D.counts)) D.counts[k] = 0;
      D.t0 = performance.now(); D.running = true;
      const loop = (t) => { if (D.running) D.frames.push(t); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
      D.heapTimer = setInterval(() => {
        D.heap.push([performance.now() - D.t0, (performance.memory || {}).usedJSHeapSize || 0]);
      }, 500);
    },
    stop() {
      D.running = false;
      clearInterval(D.heapTimer);
      const t1 = performance.now();
      const dts = [];
      for (let i = 1; i < D.frames.length; i++) dts.push(D.frames[i] - D.frames[i - 1]);
      const frames = D.frames;
      const hitFrames = D.hits.map((h) => {
        let beforeIdx = -1, afterIdx = -1;
        for (let i = 0; i < frames.length; i++) {
          if (frames[i] <= h.t) beforeIdx = i;
          if (afterIdx < 0 && frames[i] > h.t) afterIdx = i;
        }
        const before = beforeIdx > 0 ? frames[beforeIdx] - frames[beforeIdx - 1] : 0;
        const after = afterIdx > 0 ? frames[afterIdx] - frames[afterIdx - 1] : 0;
        return { id: h.id, t: +h.t.toFixed(2), before: +before.toFixed(2), after: +after.toFixed(2) };
      });
      const near = dts.filter((_, i) => D.hits.some((h) => Math.abs(frames[i + 1] - h.t) < 120));
      const sortedNear = near.slice().sort((a, b) => a - b);
      const q = (arr, p) => arr.length ? +arr[Math.min(arr.length - 1, Math.floor(arr.length * p))].toFixed(2) : 0;
      const h = D.heap;
      const partSummary = {};
      for (const label of D.labels) {
        const arr = D.hits.map((x) => x.parts[label]).filter(Boolean);
        const totals = arr.map((x) => x.total);
        partSummary[label] = {
          calls: arr.length,
          avgMs: totals.length ? +(totals.reduce((a, b) => a + b, 0) / totals.length).toFixed(4) : 0,
          maxMs: totals.length ? +Math.max(...totals).toFixed(4) : 0,
          sumMs: +totals.reduce((a, b) => a + b, 0).toFixed(3),
          perHitAvgCalls: arr.length ? +(arr.reduce((a, x) => a + x.calls, 0) / arr.length).toFixed(2) : 0,
        };
      }
      const countSummary = {};
      for (const key of Object.keys(D.counts)) {
        countSummary[key] = {
          total: D.hits.reduce((a, x) => a + (x.counts[key] || 0), 0),
          perHit: D.hits.length ? +(D.hits.reduce((a, x) => a + (x.counts[key] || 0), 0) / D.hits.length).toFixed(2) : 0,
        };
      }
      return {
        hits: D.hits.length, durationMs: Math.round(t1 - D.t0), frameCount: dts.length,
        fps: dts.length ? +(1000 * dts.length / dts.reduce((a, b) => a + b, 0)).toFixed(1) : 0,
        frameP50: q(dts.slice().sort((a, b) => a - b), 0.5),
        frameP95: q(dts.slice().sort((a, b) => a - b), 0.95),
        frameMax: dts.length ? +Math.max(...dts).toFixed(2) : 0,
        nearHitFrame: { samples: near.length, p50: q(sortedNear, 0.5), p95: q(sortedNear, 0.95), max: sortedNear.length ? +Math.max(...sortedNear).toFixed(2) : 0 },
        hitFrameDeltas: hitFrames,
        longTasks: {
          count: D.longTasks.filter((x) => x.t >= D.t0 && x.t <= t1).length,
          maxMs: +Math.max(0, ...D.longTasks.filter((x) => x.t >= D.t0 && x.t <= t1).map((x) => x.d)).toFixed(1),
          over30: D.longTasks.filter((x) => x.t >= D.t0 && x.t <= t1 && x.d > 30).length,
        },
        heap: h.length ? { startKB: Math.round(h[0][1] / 1024), endKB: Math.round(h[h.length - 1][1] / 1024), growthKB: Math.round((h[h.length - 1][1] - h[0][1]) / 1024) } : null,
        parts: partSummary, counts: countSummary,
        audioStats: (() => {
          const hs = (window.__glassApi && window.__glassApi.hitSounds)
            || (window.__glassHitSoundApi && window.__glassHitSoundApi.manager);
          if (!hs || typeof hs.getStats !== 'function') return null;
          const s = hs.getStats();
          return { activeTotal: s.activeTotal, played: s.played, skipped: s.skippedByPolyphony };
        })(),
        hitTimestamps: D.hits.map((x) => +x.t.toFixed(1)),
        readStacks: D.hits.slice(0, 3).map((x) => x.readStacks),
      };
    },
  };
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.listeners = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: ok, reject: no } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? no(new Error(JSON.stringify(msg.error))) : ok(msg.result);
      } else if (msg.method && this.listeners.has(msg.method)) {
        for (const cb of this.listeners.get(msg.method)) cb(msg.params);
      }
    };
  }
  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(cb);
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((ok, no) => {
      this.pending.set(id, { resolve: ok, reject: no });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error('Runtime.evaluate: ' + JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = mkdtempSync(join(tmpdir(), 'gr-hit-'));
let child, ws;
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
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__GR_PROBE_EXPOSE=true;window.__HIT_PROBE=true;' });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__HIT_ABLATE=${JSON.stringify(ablate)};` });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${installPerf.toString()})();` });
  await cdp.send('Page.navigate', { url: pathToFileURL(resolve(String(args.file))).href });
  // 云端页面在 CPU4x 下初始化可超过 2.5s；等诊断 API 真正就绪再继续。
  for (let i = 0; i < 80; i++) {
    if (await cdp.evaluate('!!window.__glassApi')) break;
    await sleep(100);
  }
  await sleep(300);

  const setup = await cdp.evaluate(`(async () => {
    const api = window.__glassApi;
    if (!api) return { error: 'no __glassApi' };
    let bytes = window.__glassMakeTestAudio && window.__glassMakeTestAudio();
    if (!bytes) return { error: 'no test audio generator' };
    const repeat = ${Number(args.repeat || 4)};
    const payload = bytes.slice(44);
    const out = new Uint8Array(44 + payload.length * repeat);
    out.set(bytes.slice(0, 44), 0);
    for (let i = 0; i < repeat; i++) out.set(payload, 44 + i * payload.length);
    const u32 = (off, v) => { out[off]=v&255; out[off+1]=(v>>>8)&255; out[off+2]=(v>>>16)&255; out[off+3]=(v>>>24)&255; };
    u32(4, out.length - 8); u32(40, payload.length * repeat);
    bytes = out;
    const input = document.getElementById('audioInput');
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'hit.wav', { type: 'audio/wav' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 400));
    await api.generate();
    const chart = api.getChart();
    const colors = ['#7fe3ff','#ffcf87','#ff9ec7','#a9ffbe','#b6a6ff','#ffe08a'];
    const make = (id, time, lane) => ({ id, time, lane: lane % 4, color: colors[lane % 4], accent: false, beat: Math.round(time * 2), type: 'tap', judged: false, result: null, status: 'pending' });
    const notes = [];
    const N = ${count};
    const interval = ${interval};
    for (let i = 0; i < N; i++) notes.push(make('hit-' + i, +(3 + i * interval).toFixed(3), i % 4));
    ${dense ? `for (let i = 0; i < 80; i++) notes.push(make('dense-' + i, +(3 + i * 0.22).toFixed(3), (i * 3 + 1) % 4));` : ''}
    notes.sort((a, b) => a.time - b.time || a.lane - b.lane);
    api.setChart({ ...chart, notes, config: { ...chart.config, laneCount: 4 } });
    if (${JSON.stringify(lowFx)} && window.__glassPerfApi) window.__glassPerfApi.setLowFx(true);
    const calib = document.getElementById('calibrationOverlay'); if (calib) calib.hidden = true;
    const debug = document.getElementById('debugToggle'); if (debug) { debug.checked = false; debug.dispatchEvent(new Event('change', { bubbles: true })); }
    document.getElementById('playBtn').click();
    return { notes: notes.length, duration: api.player.duration, ablate: window.__HIT_ABLATE, lowFx: window.__glassPerfApi ? window.__glassPerfApi.getLowFx() : null };
  })()`, true);
  if (setup.error) throw new Error(setup.error);
  for (let i = 0; i < 100; i++) {
    if (await cdp.evaluate('!!(window.__glassApi && window.__glassApi.player.isPlaying)')) break;
    await sleep(100);
  }

  // CDP Tracing：覆盖整段连击窗口
  const traceEvents = [];
  cdp.on('Tracing.dataCollected', (p) => { for (const e of p.value || []) traceEvents.push(e); });
  let tracingDone = Promise.resolve();
  if (args.trace !== false) {
    tracingDone = new Promise((resolveTrace) => {
      cdp.on('Tracing.tracingComplete', resolveTrace);
    });
    await cdp.send('Tracing.start', {
      categories: 'devtools.timeline,disabled-by-default-devtools.timeline,blink.user_timing,v8.execute',
      options: 'record-as-much-as-possible',
      transferMode: 'ReportEvents',
    });
  }

  const pressResult = await cdp.evaluate(`(async () => {
    const api = window.__glassApi;
    const keys = (window.__glassLaneApi && window.__glassLaneApi.getKeys()) || ['KeyD','KeyF','KeyJ','KeyK'];
    const notes = api.getChart().notes.filter(n => String(n.id).indexOf('hit-') === 0).sort((a,b)=>a.time-b.time);
    const started = performance.now();
    while (api.player.musicTimeNow() < notes[0].time - 0.16) {
      if (performance.now() - started > 12000) return { error: 'music time timeout' };
      await new Promise(r => setTimeout(r, 8));
    }
    window.__HIT_PERF.start();
    for (const note of notes) {
      const target = note.time;
      while (api.player.musicTimeNow() < target) {
        await new Promise(r => setTimeout(r, 2));
      }
      window.dispatchEvent(new KeyboardEvent('keydown', { code: keys[note.lane], bubbles: true }));
      await new Promise(r => setTimeout(r, 24));
      window.dispatchEvent(new KeyboardEvent('keyup', { code: keys[note.lane], bubbles: true }));
      await new Promise(r => setTimeout(r, 8));
    }
    await new Promise(r => setTimeout(r, 120));
    return { ok: true, pressed: notes.length, lastMusicTime: api.player.musicTimeNow() };
  })()`, true);
  if (pressResult.error) throw new Error(pressResult.error);

  if (args.trace !== false) {
    await cdp.send('Tracing.end');
    await Promise.race([tracingDone, sleep(5000)]);
  }
  const metrics0 = null;
  const result = await cdp.evaluate('window.__HIT_PERF.stop()');

  // 解析 trace：RunTask >30ms 与命中邻域的 Layout / Style / Paint
  const traces = { totalEvents: traceEvents.length, longTasks: [], layout: [], style: [], paint: [], functionCalls: [] };
  // trace 的 ts 与 performance.now() 不同源；用 performance.mark 产生的 UserTiming 事件对齐。
  const hitTraceTs = [];
  for (const e of traceEvents) {
    const markName = e.name && String(e.name).indexOf('gr-hit-') === 0
      ? String(e.name)
      : (e.args && e.args.data && String(e.args.data.name || ''));
    if (markName && markName.indexOf('gr-hit-') === 0 && typeof e.ts === 'number') hitTraceTs.push(e.ts);
  }
  const nearHit = (ts) => hitTraceTs.some((h) => Math.abs(ts - h) < 120000);
  for (const e of traceEvents) {
    if (e.ph !== 'X' || typeof e.dur !== 'number') continue;
    const ms = e.dur / 1000;
    if (e.name === 'RunTask' && ms > 30) traces.longTasks.push({ ms: +ms.toFixed(2), nearHit: nearHit(e.ts) });
    if (e.name === 'Layout') traces.layout.push({ ts: e.ts, ms: +ms.toFixed(3), nearHit: nearHit(e.ts) });
    if (e.name === 'UpdateLayoutTree') traces.style.push({ ms: +ms.toFixed(3), nearHit: nearHit(e.ts) });
    if (e.name === 'Paint' || e.name === 'CompositeLayers') traces.paint.push({ name: e.name, ms: +ms.toFixed(3), nearHit: nearHit(e.ts) });
    if (e.name === 'FunctionCall' && nearHit(e.ts) && ms > 0.3) {
      let fn = '';
      try {
        const argsObj = typeof e.args === 'string' ? JSON.parse(e.args) : (e.args || {});
        fn = (argsObj.data && (argsObj.data.functionName || argsObj.data.name || argsObj.data.scriptName)) || '';
        if (!fn && !traces.rawFnSample) traces.rawFnSample = JSON.stringify(argsObj).slice(0, 400);
      } catch (_) { /* ignore */ }
      traces.functionCalls.push({ fn, ms: +ms.toFixed(2) });
    }
  }
  const summarize = (arr) => ({
    count: arr.length, nearHitCount: arr.filter((x) => x.nearHit).length,
    totalMs: +arr.reduce((a, x) => a + x.ms, 0).toFixed(2),
    maxMs: arr.length ? +Math.max(...arr.map((x) => x.ms)).toFixed(2) : 0,
  });
  const out = {
    at: new Date().toISOString(), params: { count, traceSeconds, throttle, lowFx, ablate, interval, dense },
    setup, pressResult, result,
    trace: {
      totalEvents: traces.totalEvents,
      hitMarksInTrace: hitTraceTs.length,
      clockSample: { marks: hitTraceTs.slice(0, 3), layouts: traces.layout.slice(0, 3).map((x) => x.ts) },
      longTasks: summarize(traces.longTasks),
      layout: summarize(traces.layout),
      style: summarize(traces.style),
      paint: summarize(traces.paint),
      rawFunctionCallSample: traces.rawFnSample || null,
      topFunctionsNearHit: traces.functionCalls.sort((a, b) => b.ms - a.ms).slice(0, 15),
    },
  };
  const outPath = args.out ? resolve(String(args.out)) : resolve('tests/perf/hit_frames_result.json');
  writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.error('stage: done', outPath);
  console.log(JSON.stringify({
    hits: result.hits, fps: result.fps, frameP95: result.frameP95, frameMax: result.frameMax,
    nearHitFrameP95: result.nearHitFrame.p95, nearHitFrameMax: result.nearHitFrame.max,
    longTasks: result.longTasks,
    parts: Object.fromEntries(Object.entries(result.parts).filter(([, v]) => v.calls > 0).map(([k, v]) => [k, { avg: v.avgMs, max: v.maxMs }])),
    counts: Object.fromEntries(Object.entries(result.counts).filter(([, v]) => v.total > 0).map(([k, v]) => [k, v.perHit])),
    trace: out.trace,
  }, null, 2));
  void metrics0;
} finally {
  if (ws) ws.close();
  if (child) child.kill();
}
