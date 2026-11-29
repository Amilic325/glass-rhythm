/**
 * Mobile performance probe for Glass Rhythm Demo.
 * Uses raw CDP (Node >= 22 has global WebSocket) — no external dependencies.
 *
 * Usage:
 *   node tests/perf/probe.mjs --file=<abs html> --scenario=<baseline|noBlur|noParticles|noDebug|noSound|lanes4|lowFx> \
 *     --duration=10 --throttle=4 --out=<json path>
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

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGE_CANDIDATES.find((p) => existsSync(p));
if (!edge) throw new Error('Edge executable not found');
if (!args.file) throw new Error('--file is required');

const scenario = String(args.scenario || 'baseline');
const duration = Number(args.duration || 10);
const throttle = Number(args.throttle || 4);

/** Injected before page scripts: FPS / Long Task / heap / renderer.update sampling. */
function installPerf() {
  const D = {
    frames: [], longTasks: [], heap: [], updateMs: [], music: [], visibleNotes: [],
    t0: 0, running: false, rafOn: false, wrapped: false,
    heapTimer: 0, keyTimer: 0, autoTimer: 0, hits: 0,
    domWrites: { transform: 0, noteTransform: 0, opacity: 0, noteOpacity: 0, setProperty: 0, noteSetProperty: 0, append: 0, remove: 0, noteAppend: 0, noteRemove: 0, classList: 0 },
  };
  window.__PERF_D = D;

  // note 元素的 style 对象登记表：用于把 note 写入与页面其它 DOM 写入区分开。
  const noteStyles = new WeakSet();
  D.markNotes = () => {
    document.querySelectorAll('.note').forEach((el) => noteStyles.add(el.style));
  };
  const wrapDesc = (proto, name, counter, noteCounter) => {
    try {
      const desc = Object.getOwnPropertyDescriptor(proto, name);
      if (!desc || typeof desc.set !== 'function') return;
      Object.defineProperty(proto, name, {
        configurable: true,
        get: desc.get,
        set(value) {
          if (noteStyles.has(this)) D.domWrites[noteCounter]++;
          else D.domWrites[counter]++;
          desc.set.call(this, value);
        },
      });
    } catch (_) { /* unsupported prototype */ }
  };
  wrapDesc(CSSStyleDeclaration.prototype, 'transform', 'transform', 'noteTransform');
  wrapDesc(CSSStyleDeclaration.prototype, 'opacity', 'opacity', 'noteOpacity');
  // Chrome 把 CSS 属性访问器挂在实例上，prototype 包装抓不到 transform/opacity；
  // 改为在 element.style 上使用 Proxy，按元素 class 精确统计 note 写入。
  try {
    const styleDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'style');
    if (styleDesc && typeof styleDesc.get === 'function') {
      const cache = new WeakMap();
      Object.defineProperty(HTMLElement.prototype, 'style', {
        configurable: true,
        get() {
          const el = this;
          const raw = styleDesc.get.call(el);
          const cached = cache.get(el);
          if (cached) return cached;
          const proxy = new Proxy(raw, {
            get(target, prop) {
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
            set(target, prop, value) {
              D.domWrites.proxySets = (D.domWrites.proxySets || 0) + 1;
              if (prop === 'transform' || prop === 'opacity') {
                const isNote = String(el.className || '').indexOf('note') >= 0 ||
                  !!(el.classList && el.classList.contains('note'));
                const key = (isNote ? 'note' : '') + prop;
                if (key in D.domWrites) D.domWrites[key]++;
              }
              return Reflect.set(target, prop, value);
            },
          });
          cache.set(el, proxy);
          return proxy;
        },
      });
    }
  } catch (_) { /* style proxy unsupported */ }
  try {
    const setProperty = CSSStyleDeclaration.prototype.setProperty;
    CSSStyleDeclaration.prototype.setProperty = function (...a) {
      if (noteStyles.has(this)) D.domWrites.noteSetProperty++;
      else D.domWrites.setProperty++;
      return setProperty.apply(this, a);
    };
    const append = Node.prototype.appendChild;
    Node.prototype.appendChild = function (node) {
      D.domWrites.append++;
      if (node && node.classList && node.classList.contains('note')) D.domWrites.noteAppend++;
      return append.call(this, node);
    };
    const remove = Node.prototype.removeChild;
    Node.prototype.removeChild = function (node) {
      D.domWrites.remove++;
      if (node && node.classList && node.classList.contains('note')) D.domWrites.noteRemove++;
      return remove.call(this, node);
    };
    for (const name of ['add', 'remove', 'toggle']) {
      const fn = DOMTokenList.prototype[name];
      DOMTokenList.prototype[name] = function (...a) { D.domWrites.classList++; return fn.apply(this, a); };
    }
  } catch (_) { /* unsupported prototype */ }

  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) D.longTasks.push({ t: e.startTime, d: e.duration });
    }).observe({ entryTypes: ['longtask'] });
  } catch (_) { /* longtask unsupported */ }

  function wrap(obj, name, cb) {
    if (!obj || typeof obj[name] !== 'function') return;
    const fn = obj[name];
    obj[name] = function (...a) {
      const s = performance.now();
      try { return fn.apply(this, a); } finally { cb(performance.now() - s); }
    };
  }

  const wrapTimer = setInterval(() => {
    const api = window.__glassApi;
    if (api && api.renderer && !D.wrapped) {
      D.wrapped = true;
      wrap(api.renderer, 'update', (ms) => { if (D.running) D.updateMs.push(ms); });
      clearInterval(wrapTimer);
    }
  }, 40);

  window.__PERF = {
    start() {
      D.frames = []; D.updateMs = []; D.heap = []; D.music = []; D.visibleNotes = [];
      for (const key of Object.keys(D.domWrites)) D.domWrites[key] = 0;
      D.markNotes();
      D.t0 = performance.now(); D.running = true;
      if (!D.rafOn) {
        D.rafOn = true;
        const loop = (t) => { if (D.running) D.frames.push(t); requestAnimationFrame(loop); };
        requestAnimationFrame(loop);
      }
      D.heapTimer = setInterval(() => {
        D.heap.push([performance.now() - D.t0, (performance.memory || {}).usedJSHeapSize || 0]);
        const api = window.__glassApi;
        if (api && api.player) D.music.push(+api.player.musicTimeNow().toFixed(2));
        D.visibleNotes.push(document.querySelectorAll('.note').length);
        D.markNotes();
      }, 500);
      const keys = (window.__glassLaneApi && window.__glassLaneApi.getKeys &&
        window.__glassLaneApi.getKeys()) || ['KeyD', 'KeyF', 'KeyJ', 'KeyK'];
      let keyIndex = 0;
      D.keyTimer = setInterval(() => {
        const code = keys[keyIndex++ % keys.length];
        window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true }));
        setTimeout(() => window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true })), 55);
      }, 210);

      if (window.__PERF_AUTOPLAY) {
        const api = window.__glassApi;
        const notes = ((api && api.getChart && api.getChart()) || {}).notes || [];
        const hitIds = new Set();
        D.autoTimer = setInterval(() => {
          if (!api || !api.player) return;
          const t = api.player.musicTimeNow();
          for (const note of notes) {
            if (hitIds.has(note.id)) continue;
            if (note.time < t - 0.05 || note.time > t + 0.02) continue;
            hitIds.add(note.id);
            const code = keys[note.lane];
            if (!code) continue;
            D.hits++;
            window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true }));
            setTimeout(() => window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true })), 45);
          }
        }, 25);
      }
    },
    stop() {
      D.running = false;
      clearInterval(D.heapTimer);
      clearInterval(D.keyTimer);
      clearInterval(D.autoTimer);
      const t1 = performance.now();
      const samples = [];
      for (let i = 1; i < D.frames.length; i++) {
        samples.push({ t: D.frames[i] - D.t0, dt: D.frames[i] - D.frames[i - 1] });
      }
      const dts = samples.map((s) => s.dt);
      // Headless rAF has no vsync cap; fold sub-16.67ms frames to a 60Hz budget.
      const eff = dts.map((dt) => Math.max(dt, 1000 / 60));
      const sum = eff.reduce((a, b) => a + b, 0);
      const sorted = dts.slice().sort((a, b) => a - b);
      const q = (p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0;
      const dropped = samples.filter((s) => s.dt > 25);
      const lt = D.longTasks.filter((x) => x.t >= D.t0 && x.t <= t1);
      const h = D.heap;
      const n = h.length;
      let slope = 0;
      if (n > 2) {
        const mx = h.reduce((a, x) => a + x[0], 0) / n;
        const my = h.reduce((a, x) => a + x[1], 0) / n;
        let num = 0, den = 0;
        for (const [x, y] of h) { num += (x - mx) * (y - my); den += (x - mx) ** 2; }
        slope = den ? (num / den) * 1000 : 0; // bytes/s
      }
      const up = D.updateMs;
      return {
        durationMs: Math.round(t1 - D.t0),
        frameCount: samples.length,
        avgFps: sum ? +(1000 * samples.length / sum).toFixed(1) : 0,
        minFps: eff.length ? +(1000 / Math.max(...eff)).toFixed(1) : 0,
        p50FrameMs: +q(0.5).toFixed(2),
        p95FrameMs: +q(0.95).toFixed(2),
        maxFrameMs: dts.length ? +Math.max(...dts).toFixed(2) : 0,
        droppedFrames: dropped.length,
        longFrames: samples.filter((s) => s.dt > 50).length,
        dropTimesMs: dropped.slice(0, 40).map((s) => Math.round(s.t)),
        longTasks: {
          count: lt.length,
          totalMs: +lt.reduce((a, x) => a + x.d, 0).toFixed(1),
          maxMs: +Math.max(0, ...lt.map((x) => x.d)).toFixed(1),
          top: lt.slice().sort((a, b) => b.d - a.d).slice(0, 8)
            .map((x) => ({ t: Math.round(x.t - D.t0), ms: +x.d.toFixed(1) })),
        },
        heap: {
          startKB: h.length ? Math.round(h[0][1] / 1024) : 0,
          endKB: h.length ? Math.round(h[n - 1][1] / 1024) : 0,
          growthKB: h.length > 1 ? Math.round((h[n - 1][1] - h[0][1]) / 1024) : 0,
          minKB: h.length ? Math.round(Math.min(...h.map((x) => x[1])) / 1024) : 0,
          maxKB: h.length ? Math.round(Math.max(...h.map((x) => x[1])) / 1024) : 0,
          slopeKBps: +(slope / 1024).toFixed(1),
        },
        rendererUpdateMs: {
          count: up.length,
          avg: up.length ? +(up.reduce((a, b) => a + b, 0) / up.length).toFixed(3) : 0,
          p95: (() => { const s = up.slice().sort((a, b) => a - b); return s.length ? +s[Math.floor(s.length * 0.95)].toFixed(3) : 0; })(),
        },
        playback: {
          musicStartSec: D.music.length ? D.music[0] : null,
          musicEndSec: D.music.length ? D.music[D.music.length - 1] : null,
          visibleNotesAvg: D.visibleNotes.length
            ? +(D.visibleNotes.reduce((a, b) => a + b, 0) / D.visibleNotes.length).toFixed(1) : 0,
          visibleNotesMax: D.visibleNotes.length ? Math.max(...D.visibleNotes) : 0,
          autoHits: D.hits,
        },
        dom: {
          notes: document.querySelectorAll('.note').length,
          shards: document.querySelectorAll('.shard').length,
          bursts: document.querySelectorAll('.burst i').length,
        },
        domWrites: {
          ...D.domWrites,
          perFrame: samples.length ? +((D.domWrites.transform + D.domWrites.opacity + D.domWrites.setProperty + D.domWrites.classList + D.domWrites.append + D.domWrites.remove) / samples.length).toFixed(2) : 0,
          noteWritesPerFrame: samples.length ? +((D.domWrites.noteTransform + D.domWrites.noteOpacity + D.domWrites.noteSetProperty + D.domWrites.noteAppend + D.domWrites.noteRemove) / samples.length).toFixed(2) : 0,
        },
        audioCtxState: (window.__glassApi && window.__glassApi.player &&
          window.__glassApi.player.context.state) || 'unknown',
        styleDiag: (() => {
          const n = document.querySelector('.note');
          if (!n) return null;
          const s = n.style;
          return {
            cls: String(n.className).slice(0, 60),
            ownTransformDesc: !!Object.getOwnPropertyDescriptor(s, 'transform'),
            protoTransformDesc: !!Object.getOwnPropertyDescriptor(Object.getPrototypeOf(s), 'transform'),
            transform: String(s.transform),
          };
        })(),
      };
    },
  };
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method) this.events.push(msg);
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = mkdtempSync(join(tmpdir(), 'gr-perf-'));
let child;
try {
  child = spawn(edge, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--autoplay-policy=no-user-gesture-required', '--enable-precise-memory-info',
    '--allow-file-access-from-files', '--mute-audio', '--hide-scrollbars',
    '--window-size=390,844', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });

  let port = 0;
  for (let i = 0; i < 100; i++) {
    const pf = join(profile, 'DevToolsActivePort');
    if (existsSync(pf)) {
      port = Number(readFileSync(pf, 'utf8').split('\n')[0]);
      if (port) break;
    }
    await sleep(100);
  }
  if (!port) throw new Error('Edge DevTools port not available');

  let target;
  for (let i = 0; i < 50 && !target; i++) {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    target = list.find((t) => t.type === 'page');
    if (!target) await sleep(100);
  }
  if (!target) throw new Error('No page target');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const cdp = new CDP(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Performance.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.__GR_PROBE_EXPOSE=true;',
  });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(${installPerf.toString()})();`,
  });

  const fileUrl = pathToFileURL(resolve(String(args.file))).href;
  await cdp.send('Page.navigate', { url: fileUrl });
  await sleep(2500);

  const setup = await cdp.evaluate(`(async () => {
    let bytes = window.__glassMakeTestAudio && window.__glassMakeTestAudio();
    if (!bytes) return { error: 'no test audio generator' };
    const repeat = ${Number(args.repeat || 4)};
    if (repeat > 1) {
      const payload = bytes.slice(44);
      const out = new Uint8Array(44 + payload.length * repeat);
      out.set(bytes.slice(0, 44), 0);
      for (let i = 0; i < repeat; i++) out.set(payload, 44 + i * payload.length);
      const u32 = (off, v) => { out[off]=v&255; out[off+1]=(v>>>8)&255; out[off+2]=(v>>>16)&255; out[off+3]=(v>>>24)&255; };
      u32(4, out.length - 8); u32(40, payload.length * repeat);
      bytes = out;
    }
    const input = document.getElementById('audioInput');
    if (!input) return { error: 'no audio input' };
    const diffSelect = document.getElementById('chartDifficulty');
    if (diffSelect) { diffSelect.value = ${JSON.stringify(String(args.difficulty || 'normal'))}; diffSelect.dispatchEvent(new Event('change', { bubbles: true })); }
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'perf.wav', { type: 'audio/wav' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 400));
    await window.__glassApi.generate();
    return { notes: (window.__glassApi.getChart() || {}).notes?.length ?? 0,
             duration: window.__glassApi.player.duration };
  })()`, true);
  if (setup.error) throw new Error(setup.error);

  const patch = await cdp.evaluate(`(() => {
    const api = window.__glassApi, R = api && api.renderer, V = api && api.player;
    const s = ${JSON.stringify(scenario)};
    function noop(obj, names) { names.forEach(n => { if (obj && typeof obj[n] === 'function') obj[n] = function(){}; }); }
    if (s === 'noBlur') {
      const bg = document.querySelector('.backdrop-image');
      if (bg) bg.style.filter = 'none';
      const cb = document.getElementById('coverBreath');
      if (cb) { cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); }
      const st = document.createElement('style');
      st.textContent = '*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important;filter:none!important;box-shadow:none!important;text-shadow:none!important}';
      document.head.appendChild(st);
    }
    if (s === 'noParticles') noop(R, ['spawnShards','spawnBurst','spawnGrade','spawnCompletion','flashLane','pulseJudgeLine','shakeScreen']);
    if (s === 'noBackground') {
      const cb = document.getElementById('coverBreath');
      if (cb) { cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); }
      if (V) V.lowFrequencyEnergy = function(){ return 0; };
      const st = document.createElement('style');
      st.textContent = '.backdrop-image{filter:none!important;transform:none!important}*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}';
      document.head.appendChild(st);
    }
    if (s === 'noNearest') {
      // 关闭判定循环里的「取最近 note」扫描与按键脉冲扫描；仅用于定位瓶颈。
      noop(R, ['resolveHit','pulseNearNote']);
    }
    if (s === 'noNoteDom') {
      // 关闭整段 note DOM 更新/创建/回收；判定仍由 hit() 独立处理。
      noop(R, ['update']);
    }
    if (s === 'noDebug') {
      const cb = document.getElementById('debugToggle');
      if (cb) { cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); }
      const p = document.getElementById('debugPanel'); if (p) p.hidden = true;
    }
    if (s === 'noSound') noop(V, ['playHitSound','playCompletionSound']);
    if ((s === 'lowFx' || s === 'lowFxNoWC') && window.__glassPerfApi) window.__glassPerfApi.setLowFx(true);
    if (s === 'lowFxNoWC') {
      const st = document.createElement('style');
      st.textContent = 'html.low-fx .note{will-change:transform!important}';
      document.head.appendChild(st);
    }
    if (s === 'lowFxOff' && window.__glassPerfApi) window.__glassPerfApi.setLowFx(false);
    if (s === 'lanes4' && window.__glassLaneApi) window.__glassLaneApi.applyCount(4);
    else if (s !== 'lanes4' && window.__glassLaneApi) window.__glassLaneApi.applyCount(6);
    // Ensure the renderer actually holds the generated notes (lane rebuild can leave it empty).
    if (api && api.getChart) api.setChart(api.getChart());
    // 云端校准引导层默认可见时会吞掉键盘事件；探针直接隐藏，不改游戏逻辑。
    const calib = document.getElementById('calibrationOverlay');
    if (calib) calib.hidden = true;
    document.getElementById('playBtn').click();
    return { scenario: s, laneCount: window.__glassLaneApi && window.__glassLaneApi.getCount(),
             rendererNotes: api && api.renderer && api.renderer.notes && api.renderer.notes.length,
             perfStats: window.__glassPerfApi && window.__glassPerfApi.stats(),
             perfToggle: !!(document.getElementById('perfLowFx')),
             wrappedSound: String(api.player.playHitSound).indexOf('perfStats') >= 0,
             wrappedEnergy: String(api.player.lowFrequencyEnergy).indexOf('perfStats') >= 0,
             rendererStats: api.renderer.stats && JSON.parse(JSON.stringify(api.renderer.stats)),
             coverBreath: (document.getElementById('coverBreath') || {}).checked,
             styleDescOnElement: !!Object.getOwnPropertyDescriptor(Element.prototype, 'style'),
             styleDescOnHTMLElement: !!Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'style'),
             noteStyleProxy: (() => { const n = document.querySelector('.note'); return n ? String(n.style.transform) : null; })() };
  })()`);
  for (let i = 0; i < 60; i++) {
    const playing = await cdp.evaluate('!!(window.__glassApi && window.__glassApi.player.isPlaying)');
    if (playing) break;
    await sleep(100);
  }
  if (args.debug) {
    console.error('DEBUG', JSON.stringify(await cdp.evaluate(`(() => {
      const a = window.__glassApi, r = a && a.renderer, V = a && a.player;
      const lanes = Array.from(document.querySelectorAll('.lane'));
      return {
        chartNotes: (a.getChart() || {}).notes?.length ?? 0,
        isPlaying: V && V.isPlaying, music: V && +V.musicTimeNow().toFixed(2),
        ctx: V && V.context.state, duration: V && V.duration,
        lanes: lanes.length, lanesConnected: lanes.filter(e => document.body.contains(e)).length,
        laneElements: r && Array.isArray(r.laneElements) ? r.laneElements.length : null,
        laneConnected: r && Array.isArray(r.laneElements) ? r.laneElements.filter(e => document.body.contains(e)).length : null,
        noteEls: document.querySelectorAll('.note').length,
        anyNoteClass: Array.from(document.querySelectorAll('[class*="note"]')).slice(0, 12).map(e => e.className),
        firstNotes: ((a.getChart() || {}).notes || []).slice(0, 6).map(n => ({ t: +n.time.toFixed(2), lane: n.lane, type: n.type })),
        approachTime: r && r.approachTime,
        activeKeys: r ? Object.keys(r).slice(0, 30) : [],
        notesLen: r && r.notes && r.notes.length,
        activeLen: r && r.active && (r.active.size !== undefined ? r.active.size : r.active.length),
        judgedLen: r && r.judged && (r.judged.size !== undefined ? r.judged.size : r.judged.length),
        poolLen: r && r.pool && r.pool.length,
        stageRect: (() => { const s = document.querySelector('.stage'); if (!s) return null; const b = s.getBoundingClientRect(); return { w: b.width, h: b.height, top: b.top }; })(),
        judgeY: r && r.judgeY,
        overlays: ['generateDialog','calibrationOverlay','resultOverlay','libraryOverlay']
          .map(id => [id, (document.getElementById(id) || {}).hidden]),
        laneKeys: window.__glassLaneApi && window.__glassLaneApi.getKeys(),
        stageHidden: document.querySelector('.stage') ? getComputedStyle(document.querySelector('.stage')).display : null,
      };
    })()`)));
  }
  await sleep(200);

  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  try {
    await cdp.send('HeapProfiler.enable');
    await cdp.send('HeapProfiler.collectGarbage');
  } catch (_) { /* unsupported */ }
  let cycleHeap = [];
  if (args.cycle) {
    for (let i = 0; i < Number(args.cycle); i++) {
      await cdp.evaluate(`(() => {
        window.__glassLaneApi.applyCount(${i % 2 === 0 ? 4 : 6});
        if (window.__glassApi && window.__glassApi.getChart) window.__glassApi.setChart(window.__glassApi.getChart());
      })()`);
      await cdp.evaluate(`(async () => { await window.__glassApi.generate(); })()`, true);
      // 排除全局调试日志缓冲（__GEN_TRACE）带来的预期增长
      await cdp.evaluate(`(() => {
        if (window.__GEN_TRACE) window.__GEN_TRACE.length = 0;
        if (window.__PERF_D) window.__PERF_D.longTasks.length = 0;
      })()`);
      await cdp.send('HeapProfiler.collectGarbage');
      await cdp.send('HeapProfiler.collectGarbage');
      cycleHeap.push(await cdp.evaluate(`(() => {
        const a = window.__glassApi;
        return {
          heapKB: Math.round((performance.memory || {}).usedJSHeapSize / 1024),
          genTrace: (window.__GEN_TRACE || []).length,
          fbTrace: (window.__FB_TRACE || []).length,
          perfLongTasks: (window.__PERF_D && window.__PERF_D.longTasks.length) || 0,
          pool: a && a.renderer && a.renderer.pool && a.renderer.pool.length,
          shards: a && a.renderer && a.renderer.shardPool && a.renderer.shardPool.length,
          domNodes: document.querySelectorAll('*').length,
          decisions: a && a.renderer && a.renderer.decisions && a.renderer.decisions.length,
          tailResults: a && a.renderer && a.renderer.tailResults && a.renderer.tailResults.size,
          judgedIds: a && a.renderer && a.renderer.judgedIds && a.renderer.judgedIds.size,
        };
      })()`));
    }
  }

  if (args.warmup) await sleep(Number(args.warmup) * 1000);
  await cdp.evaluate(`window.__PERF_AUTOPLAY=${args.autoplay === '0' ? 'false' : 'true'}`);
  const perfBefore = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  await cdp.evaluate('window.__PERF.start()');
  await sleep(duration * 1000);
  const metrics = await cdp.evaluate('window.__PERF.stop()');
  const perfAfter = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  const perfDelta = Object.fromEntries(['ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'TaskDuration', 'LayoutCount', 'RecalcStyleCount']
    .map((k) => [k, +((perfAfter[k] || 0) - (perfBefore[k] || 0)).toFixed(4)]));
  const perfStatsAfter = await cdp.evaluate(
    'window.__glassPerfApi && window.__glassPerfApi.stats() ? window.__glassPerfApi.stats() : null',
  );
  const hitProbe = await cdp.evaluate(`(() => {
    const api = window.__glassApi, r = api && api.renderer, v = api && api.player;
    if (!r || !v) return null;
    const lat = [];
    const origHit = r.hit;
    let mark = 0;
    r.hit = function (...a) { if (mark) lat.push(performance.now() - mark); return origHit.apply(this, a); };
    const keys = (window.__glassLaneApi && window.__glassLaneApi.getKeys()) || ['KeyD'];
    for (let i = 0; i < 20; i++) {
      mark = performance.now();
      window.dispatchEvent(new KeyboardEvent('keydown', { code: keys[i % keys.length], bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keyup', { code: keys[i % keys.length], bubbles: true }));
      mark = 0;
    }
    r.hit = origHit;
    const before = r.stats && r.stats.inputs;
    r.hit(0, v.musicTimeNow());
    return { before, after: r.stats && r.stats.inputs,
             inputLatencyMs: lat.length ? +(lat.reduce((a, b) => a + b, 0) / lat.length).toFixed(3) : null,
             inputLatencyMaxMs: lat.length ? +Math.max(...lat).toFixed(3) : null,
             statsAfter: window.__glassPerfApi && window.__glassPerfApi.stats(),
             soundSrc: String(v.playHitSound).slice(0, 120),
             energySrc: String(v.lowFrequencyEnergy).slice(0, 120) };
  })()`);
  const result = {
    scenario, difficulty: String(args.difficulty || 'normal'), throttle, requestedDurationSec: duration,
    hitProbe, cycleHeapKB: cycleHeap,
    setupNotes: setup.notes, setupDurationSec: +(setup.duration || 0).toFixed(1),
    laneCount: patch.laneCount, metrics, perfDelta,
    perfStats: patch.perfStats, perfStatsAfter, perfToggle: patch.perfToggle,
    wrappedSound: patch.wrappedSound, wrappedEnergy: patch.wrappedEnergy,
    rendererStats: patch.rendererStats, coverBreath: patch.coverBreath,
    styleDescOnElement: patch.styleDescOnElement, styleDescOnHTMLElement: patch.styleDescOnHTMLElement,
    noteStyleProxy: patch.noteStyleProxy,
    densityStats: await cdp.evaluate(
      'window.__glassDensityPerfApi ? window.__glassDensityPerfApi.stats() : null',
    ),
    densityVersion: await cdp.evaluate('window.__GR_DENSITY_PERF_VERSION ?? null'),
  };
  const out = args.out ? resolve(String(args.out)) : null;
  if (out) { writeFileSync(out, JSON.stringify(result, null, 2)); }
  console.log(JSON.stringify(result));
  ws.close();
} finally {
  if (child && !child.killed) child.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch (_) { /* ignore */ }
}
