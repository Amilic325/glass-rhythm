/**
 * 受控合成层消融探针：同一页面内测 Master 空载 30s + Auto 游玩 30s。
 * 每项单独应用；默认每个用例重复 2 次，只有两次均稳定提升 >=2 FPS 才保留。
 *
 * Usage:
 *   node tests/perf/composite-ablation-probe.mjs \
 *     --file=tests/perf/fps60-probe.html --out=tests/perf/composite_ablation.json \
 *     --seconds=30 --repeat=2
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
const seconds = Number(args.seconds || 30);
const repeat = Number(args.repeat || 2);
const throttle = Number(args.throttle || 4);
const warmupMs = Number(args.warmup || 6000);
const navWaitMs = Number(args.navWait || 4000);
const only = args.only ? String(args.only).split(',').map((s) => s.trim()) : null;
/** 可选严格交替顺序：--order=baseline,noteWillAuto,baseline,noteWillAuto */
const order = args.order ? String(args.order).split(',').map((s) => s.trim()) : null;

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGE_CANDIDATES.find((p) => existsSync(p));
if (!edge) throw new Error('Edge executable not found');

/** 页面内：60Hz rAF + 逐阶段帧/LongTask 统计。只影响探针页。 */
function installCompositePerf() {
  const D = { frames: [], drops: [], longTasks: [], running: false, t0: 0, token: 0 };
  window.__COMPOSITE_D = D;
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
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (D.running) D.longTasks.push({ t: +(e.startTime - D.t0).toFixed(0), d: +e.duration.toFixed(1) });
      }
    }).observe({ entryTypes: ['longtask'] });
  } catch (_) { /* unsupported */ }

  window.__COMPOSITE_PERF = {
    start() {
      D.frames = []; D.drops = []; D.longTasks = [];
      D.t0 = performance.now(); D.running = true;
      const token = ++D.token;
      const loop = (t) => {
        if (!D.running || token !== D.token) return;
        D.frames.push(t);
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    },
    stop() {
      D.running = false;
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
      return {
        durationMs: Math.round(performance.now() - D.t0),
        frames: dts.length,
        avgFps: sum ? +(1000 * dts.length / sum).toFixed(1) : 0,
        minFps: eff.length ? +(1000 / Math.max(...eff)).toFixed(1) : 0,
        p50FrameMs: q(0.5), p95FrameMs: q(0.95), p99FrameMs: q(0.99),
        maxFrameMs: dts.length ? +Math.max(...dts).toFixed(1) : 0,
        dropCount: D.drops.length,
        drops: D.drops.slice(0, 30),
        worstDrops: D.drops.slice().sort((a, b) => b.dt - a.dt).slice(0, 8),
        longTasks: {
          count: D.longTasks.length,
          totalMs: +D.longTasks.reduce((a, x) => a + x.d, 0).toFixed(1),
          maxMs: +Math.max(0, ...D.longTasks.map((x) => x.d)).toFixed(1),
        },
      };
    },
  };
}

/** 每项消融单独作用；baseline 不注入任何东西。 */
const CASES = {
  baseline: `() => {}`,
  bgStatic: `() => {
    const s = document.createElement('style'); s.id = 'ca-bg';
    s.textContent = 'html,body{background:#081226!important}.backdrop,.backdrop-image,#backdrop{display:none!important;will-change:auto!important;filter:none!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;transform:none!important}';
    document.head.appendChild(s);
  }`,
  noteWillAuto: `() => {
    const s = document.createElement('style'); s.id = 'ca-note';
    s.textContent = '.note.is-visible{will-change:auto!important}';
    document.head.appendChild(s);
  }`,
  noteWillNearOnly: `() => {
    const s = document.createElement('style'); s.id = 'ca-note';
    s.textContent = '.note.is-visible{will-change:auto!important}.note.is-visible.near{will-change:transform!important}';
    document.head.appendChild(s);
  }`,
  judgeStatic: `() => {
    const s = document.createElement('style'); s.id = 'ca-judge';
    s.textContent = '.judge-line{background:rgba(255,255,255,.82)!important;box-shadow:none!important;filter:none!important;animation:none!important;will-change:auto!important;transform:none!important}';
    document.head.appendChild(s);
  }`,
  laneFlat: `() => {
    const s = document.createElement('style'); s.id = 'ca-lane';
    s.textContent = '.lane-touch-glow,.lane-flash{display:none!important}.lane.pressed{background:transparent!important;box-shadow:none!important;border-color:rgba(255,255,255,.5)!important;filter:none!important;animation:none!important}.lane::before{display:none!important;filter:none!important;box-shadow:none!important;animation:none!important}';
    document.head.appendChild(s);
    if (window.__glassLaneTouchApi && window.__glassLaneTouchApi.clear) window.__glassLaneTouchApi.clear();
  }`,
  hudStatic: `() => {
    const s = document.createElement('style'); s.id = 'ca-hud';
    s.textContent = '.combo-display,.combo-number,.combo-caption,[id*=info],[id*=hud]{transition:none!important;animation:none!important;filter:none!important;text-shadow:none!important;box-shadow:none!important;will-change:auto!important}';
    document.head.appendChild(s);
  }`,
  particleOff: `() => {
    const r = window.__glassApi && window.__glassApi.renderer;
    if (r) for (const k of ['spawnShards','spawnBurst','spawnGrade','spawnCompletion']) r[k] = function () {};
    const s = document.createElement('style'); s.id = 'ca-particle';
    s.textContent = '.shard,.burst,.grade,.spark,.completion-ring,.particle-layer{display:none!important}';
    document.head.appendChild(s);
  }`,
};

const LAYER_HINTS = `(() => {
  let willChange = 0, filter = 0, backdrop = 0, animated = 0, transform = 0;
  const all = document.querySelectorAll('*');
  for (const el of all) {
    let s;
    try { s = getComputedStyle(el); } catch (_) { continue; }
    const wc = String(s.willChange || '');
    if (wc.includes('transform') || wc.includes('opacity')) willChange++;
    if (s.filter && s.filter !== 'none') filter++;
    if ((s.backdropFilter && s.backdropFilter !== 'none') || (s.webkitBackdropFilter && s.webkitBackdropFilter !== 'none')) backdrop++;
    if (s.animationName && s.animationName !== 'none') animated++;
    if (s.transform && s.transform !== 'none') transform++;
  }
  return { willChange, filter, backdrop, animated, transform, elements: all.length };
})()`;

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.onEvent = null;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: ok, reject: no } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? no(new Error(JSON.stringify(msg.error))) : ok(msg.result);
      } else if (this.onEvent && msg.method) this.onEvent(msg);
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
const profile = mkdtempSync(join(tmpdir(), 'gr-ca-'));
let child; let ws;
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
  await cdp.send('LayerTree.enable');
  let layerCount = null;
  cdp.onEvent = (msg) => {
    if (msg.method === 'LayerTree.layerTreeDidChange') layerCount = (msg.params.layers || []).length;
  };
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__GR_PROBE_EXPOSE=true;window.__GR_COMPOSITE_PROBE=true;' });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${installCompositePerf.toString()})();` });
  const pageUrl = args.url ? String(args.url) : pathToFileURL(resolve(String(args.file))).href;

  const setupExpr = `(async () => {
    const bytes = window.__glassMakeTestAudio && window.__glassMakeTestAudio();
    if (!bytes) return { error: 'no test audio generator' };
    const repeat = 8;
    const payload = bytes.slice(44);
    const out = new Uint8Array(44 + payload.length * repeat);
    out.set(bytes.slice(0, 44), 0);
    for (let i = 0; i < repeat; i++) out.set(payload, 44 + i * payload.length);
    const u32 = (o, v) => { out[o]=v&255; out[o+1]=(v>>>8)&255; out[o+2]=(v>>>16)&255; out[o+3]=(v>>>24)&255; };
    u32(4, out.length - 8); u32(40, payload.length * repeat);
    const input = document.getElementById('audioInput');
    const dt = new DataTransfer();
    dt.items.add(new File([out], 'master-composite.wav', { type: 'audio/wav' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 400));
    const sel = document.getElementById('chartDifficulty');
    sel.value = 'master'; sel.dispatchEvent(new Event('change', { bubbles: true }));
    const fingerBtn = document.querySelector('[data-finger="standard"]');
    if (fingerBtn) fingerBtn.click();
    try { await window.__glassApi.generate(); }
    catch (e) { return { error: 'generate failed: ' + (e && e.message ? e.message : String(e)) }; }
    const chart = window.__glassApi.getChart();
    const calib = document.getElementById('calibrationOverlay'); if (calib) calib.hidden = true;
    const debug = document.getElementById('debugToggle'); if (debug) { debug.checked = false; debug.dispatchEvent(new Event('change', { bubbles: true })); }
    window.__glassApi.player.play();
    return {
      notes: chart && chart.notes.length, difficulty: chart && chart.config.difficulty,
      duration: window.__glassApi.player.duration,
      lowFx: document.documentElement.classList.contains('low-fx'),
      highDensity: window.__glassApi.renderer.getPerfSnapshot().highDensity,
    };
  })()`;

  const waitMusic = async (target) => {
    for (let i = 0; i < 200; i++) {
      try {
        const t = await cdp.evaluate('window.__glassApi && window.__glassApi.player.musicTimeNow()');
        if (typeof t === 'number' && t >= target) return t;
      } catch (_) { /* navigation in progress */ }
      await sleep(60);
    }
    return -1;
  };

  const names = order || only || Object.keys(CASES);
  const runsPerCase = order ? 1 : repeat;
  const results = {};
  let setup = null;
  for (const name of names) {
    if (!CASES[name]) throw new Error('unknown case: ' + name);
    if (!results[name]) results[name] = [];
    for (let run = 0; run < runsPerCase; run++) {
      await cdp.send('Page.navigate', { url: pageUrl });
      await sleep(navWaitMs);
      let caseSetup = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        caseSetup = await cdp.evaluate(setupExpr, true);
        if (caseSetup && !caseSetup.error && caseSetup.notes) break;
        console.error(`setup retry ${attempt + 1} for ${name}#${run + 1}`, JSON.stringify(caseSetup));
      }
      if (!caseSetup || caseSetup.error || !caseSetup.notes) throw new Error('setup failed: ' + JSON.stringify(caseSetup));
      if (!setup) { setup = caseSetup; console.error('setup', JSON.stringify(setup)); }
      if (await waitMusic(4) < 0) throw new Error(`${name}#${run + 1}: music time did not advance`);
      await sleep(warmupMs);
      await cdp.evaluate(`(${CASES[name]})()`);
      layerCount = null;

      const phases = {};
      for (const phase of ['idle', 'auto']) {
        if (phase === 'auto') {
          await cdp.evaluate(`(() => {
            const api = window.__glassApi;
            api.autoPlay.reset();
            api.autoPlay.toggle(true);
            api.combo && api.combo.reset();
            api.resultTracker && api.resultTracker.reset();
            api.renderer.reset();
            api.player.stop();
            api.player.play();
          })()`);
        } else {
          await cdp.evaluate(`(() => {
            const api = window.__glassApi;
            api.autoPlay.toggle(false);
            api.combo && api.combo.reset();
            api.resultTracker && api.resultTracker.reset();
            api.renderer.reset();
            api.player.stop();
            api.player.play();
          })()`);
        }
        if (await waitMusic(4) < 0) throw new Error(`${name}#${run + 1}/${phase}: music time did not advance`);
        await sleep(1500);
        const hintsBefore = await cdp.evaluate(LAYER_HINTS);
        const m0 = await cdp.metrics();
        await cdp.evaluate('window.__COMPOSITE_PERF.start()');
        await sleep(seconds * 1000);
        const sample = await cdp.evaluate('window.__COMPOSITE_PERF.stop()');
        const m1 = await cdp.metrics();
        const hintsAfter = await cdp.evaluate(LAYER_HINTS);
        const delta = (k) => +(m1[k] - m0[k]).toFixed(2);
        phases[phase] = {
          ...sample,
          layerTreeCount: layerCount,
          layerHints: { before: hintsBefore, after: hintsAfter },
          perfMetrics: {
            layoutCount: delta('LayoutCount'), recalcStyleCount: delta('RecalcStyleCount'),
            layoutMs: delta('LayoutDuration'), recalcStyleMs: delta('RecalcStyleDuration'),
            scriptMs: delta('ScriptDuration'), taskMs: delta('TaskDuration'),
          },
          autoSnapshot: await cdp.evaluate(`(() => {
            const ap = window.__glassApi && window.__glassApi.autoPlay;
            return ap && ap.snapshot ? ap.snapshot() : null;
          })()`),
        };
        console.error(`case ${name}#${run + 1} ${phase}: fps=${sample.avgFps} min=${sample.minFps} p95=${sample.p95FrameMs} drops=${sample.dropCount} long=${sample.longTasks.count}`);
      }
      results[name].push({ run: run + 1, phases, lowFxState: await cdp.evaluate(`(() => ({
        htmlLowFx: document.documentElement.classList.contains('low-fx'),
        highDensity: window.__glassApi.renderer.getPerfSnapshot().highDensity,
      }))()`) });
    }
  }

  const summary = {};
  for (const [name, runs] of Object.entries(results)) {
    summary[name] = {};
    for (const phase of ['idle', 'auto']) {
      const vals = runs.map((r) => r.phases[phase]);
      const avg = vals.reduce((a, v) => a + v.avgFps, 0) / vals.length;
      const min = Math.min(...vals.map((v) => v.minFps));
      const p95 = Math.max(...vals.map((v) => v.p95FrameMs));
      const drops = vals.reduce((a, v) => a + v.dropCount, 0);
      const long = vals.reduce((a, v) => a + v.longTasks.count, 0);
      summary[name][phase] = { runs: vals.length, avgFps: +avg.toFixed(2), minFps: min, worstP95: p95, drops, longTasks: long };
    }
  }
  const baselineIdle = summary.baseline && summary.baseline.idle.avgFps;
  const baselineAuto = summary.baseline && summary.baseline.auto.avgFps;
  const decisions = {};
  for (const [name, s] of Object.entries(summary)) {
    if (name === 'baseline') continue;
    const runs = results[name];
    const gains = ['idle', 'auto'].map((phase) => ({
      phase,
      perRun: runs.map((r) => +(r.phases[phase].avgFps - (phase === 'idle' ? baselineIdle : baselineAuto)).toFixed(2)),
    }));
    const keep = gains.every((g) => g.perRun.every((x) => x >= 2));
    decisions[name] = { keep, gains };
  }
  const outPath = resolve(String(args.out || 'tests/perf/composite_ablation.json'));
  writeFileSync(outPath, JSON.stringify({
    setup, throttle, seconds, repeat, warmupMs, pageUrl, results, summary, decisions,
  }, null, 2));
  console.log(JSON.stringify({ setup, summary, decisions }, null, 2));
} finally {
  if (ws && ws.readyState === WebSocket.OPEN) ws.close();
  if (child) child.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch (_) { /* temp profile may stay locked briefly */ }
}
