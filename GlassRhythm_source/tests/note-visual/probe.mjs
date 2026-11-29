/**
 * Tap / Hold 视觉区分探针：在真实 standalone 页面上测量颜色、宽度、尾端标记、
 * 小屏增强、低特效保留与短 Hold 最小可见长度。
 *
 * Usage:
 *   node tests/note-visual/probe.mjs --file=<abs html> [--out=<json>]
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
const outPath = resolve(String(args.out || 'tests/note-visual/report.json'));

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
  const input = document.getElementById('audioInput');
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], 'note-visual.wav', { type: 'audio/wav' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 450));
  await window.__glassApi.generate();
  const base = window.__glassApi.getChart();
  if (!base) return { error: 'no base chart' };
  const tap = { id: 'nv-tap', time: 1, lane: 0, type: 'tap', color: '#8ad8e8', reason: 'probe' };
  const hold = {
    id: 'nv-hold', time: 1.1, lane: 1, type: 'hold', headTime: 1.1, tailTime: 3.1,
    duration: 2, color: '#f0a9c8', reason: 'probe',
  };
  const shortHold = {
    id: 'nv-short', time: 1.2, lane: 2, type: 'hold', headTime: 1.2, tailTime: 1.22,
    duration: 0.02, color: '#c2e6a2', reason: 'probe',
  };
  const chart = {
    ...base, notes: [tap, hold, shortHold], bpm: 120, holdMode: 'no-tail', tailWindowMs: 80,
    config: { ...base.config, difficulty: 'normal', laneCount: 4 },
  };
  const api = window.__glassApi;
  api.player.stop();
  api.renderer.reset();
  api.setChart(chart);
  window.__fakeNow = 0.5;
  Object.defineProperty(api.player, 'isPlaying', { configurable: true, get: () => true });
  api.player.musicTimeNow = () => window.__fakeNow;
  api.player.tick = () => {};
  api.renderer.update(window.__fakeNow);
  for (const id of ['resultOverlay', 'calibrationOverlay', 'generateDialog', 'libraryOverlay']) {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  }
  return {
    version: window.__GR_NOTE_VISUAL_VERSION ?? null,
    iceVersion: window.__GR_ICE_MATERIAL_VERSION ?? null,
    api: !!window.__glassNoteVisualApi,
    wrapped: !!window.__GR_NOTE_VISUAL_WRAPPED,
    config: window.__glassNoteVisualApi ? window.__glassNoteVisualApi.config() : null,
    iceConfig: window.__glassNoteVisualApi?.iceConfig
      ? window.__glassNoteVisualApi.iceConfig() : null,
    notes: api.renderer.notes.map((n) => n.id),
  };
}

/** 读取当前 DOM 的视觉快照；不触发任何判定或状态写入。 */
function snapshot() {
  const rgb = (s) => {
    const m = String(s || '').match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    return m[1].split(',').slice(0, 3).map((v) => Number(v.trim()));
  };
  const scaleY = (el) => {
    const m = String(getComputedStyle(el).transform || '').match(/matrix\(([^)]+)\)/);
    return m ? Number(m[1].split(',')[3]) : null;
  };
  const tap = document.querySelector('.note[data-note-id="nv-tap"]');
  const hold = document.querySelector('.note[data-note-id="nv-hold"]');
  const short = document.querySelector('.note[data-note-id="nv-short"]');
  if (!tap || !hold || !short) return { error: 'note DOM missing' };
  const body = hold.querySelector('.hold-body');
  const tail = hold.querySelector('.hold-tail');
  const arrow = hold.querySelector('.hold-head-arrow');
  const shortBody = short.querySelector('.hold-body');
  const cs = getComputedStyle;
  const shortScale = scaleY(shortBody);
  return {
    enhanceClass: document.documentElement.classList.contains('small-note-enhance'),
    viewportHeight: window.visualViewport ? Math.round(window.visualViewport.height) : window.innerHeight,
    innerHeight: window.innerHeight,
    mode: window.__glassNoteVisualApi ? window.__glassNoteVisualApi.mode() : null,
    lowFx: document.documentElement.classList.contains('low-fx'),
    holdFxOff: document.documentElement.classList.contains('hold-fx-off'),
    tapBg: rgb(cs(tap).backgroundColor),
    holdBg: rgb(cs(hold).backgroundColor),
    bodyBg: rgb(cs(body).backgroundColor),
    tapBgImage: cs(tap).backgroundImage,
    holdBgImage: cs(hold).backgroundImage,
    bodyBgImage: cs(body).backgroundImage,
    tailBgImage: cs(tail).backgroundImage,
    tapBeforeBg: cs(tap, '::before').backgroundImage,
    tapBeforeOpacity: Number(cs(tap, '::before').opacity),
    coreDisplay: cs(tap.querySelector('.note-core')).display,
    shineDisplay: cs(tap.querySelector('.note-shine')).display,
    borderWidth: cs(tap).borderTopWidth,
    borderRadius: cs(tap).borderTopLeftRadius,
    tapWidth: +tap.getBoundingClientRect().width.toFixed(1),
    holdWidth: +hold.getBoundingClientRect().width.toFixed(1),
    bodyWidth: +body.getBoundingClientRect().width.toFixed(1),
    tailHeight: +tail.getBoundingClientRect().height.toFixed(1),
    tailDisplay: cs(tail).display,
    tailComputedHeight: cs(tail).height,
    tailInline: tail.getAttribute('style') || '',
    holdClass: hold.className,
    arrowDisplay: cs(arrow).display,
    shortScaleY: shortScale,
    shortVisiblePx: shortScale == null ? null : +(shortScale * 100).toFixed(1),
    shortTailHeight: +short.querySelector('.hold-tail').getBoundingClientRect().height.toFixed(1),
    vars: {
      tap: cs(tap).getPropertyValue('--tap-color').trim(),
      head: cs(hold).getPropertyValue('--hold-head-color').trim(),
      body: cs(hold).getPropertyValue('--hold-body-color').trim(),
    },
  };
}

/** 尾部 200ms 提示 + allow-release 松开态；会写入判定状态，仅用于视觉验证。 */
function visualStates() {
  const api = window.__glassApi;
  const r = api.renderer;
  const hold = r.notes.find((n) => n.id === 'nv-hold');
  const hit = r.hit(1, hold.headTime);
  window.__fakeNow = hold.tailTime - 0.15;
  api.player.musicTimeNow = () => window.__fakeNow;
  r.update(window.__fakeNow);
  const index = r.notes.indexOf(hold);
  const el = r.active.get(index) || [...document.querySelectorAll('.note[data-note-id="nv-hold"]')].pop();
  const near = el ? el.classList.contains('is-tail-body-near') : false;
  const tailAnim = el ? getComputedStyle(el.querySelector('.hold-tail')).animationName : '';
  if (window.__glassHoldModeApi) window.__glassHoldModeApi.set('allow-release', 80);
  r.release(1, 2);
  window.__fakeNow = 2;
  r.update(window.__fakeNow);
  const unheld = el ? el.classList.contains('is-unheld') : false;
  const bodyWidth = el ? +el.querySelector('.hold-body').getBoundingClientRect().width.toFixed(1) : 0;
  const dimBg = el ? getComputedStyle(el.querySelector('.hold-body')).backgroundColor : '';
  return {
    hit: hit ? { result: hit.result, type: hit.type, noteId: hit.noteId } : null,
    state: r.getNoteState('nv-hold'),
    debug: {
      now: window.__fakeNow, tailTime: hold.tailTime,
      active: r.activeHoldIndices ? [...r.activeHoldIndices.keys()] : null,
      elClass: el ? el.className : null,
      queryClass: (document.querySelector('.note[data-note-id="nv-hold"]') || {}).className || null,
      tailDisplay: el ? getComputedStyle(el.querySelector('.hold-tail')).display : null,
      stateMode: window.__glassHoldModeApi ? window.__glassHoldModeApi.config().holdMode : null,
      storedMode: window.localStorage.getItem('rhythm.holdMode'),
      activeSize: r.activeHoldIndices ? r.activeHoldIndices.size : null,
    },
    near, tailAnim, unheld, bodyWidth, dimBg,
    holdWidth: el ? +el.getBoundingClientRect().width.toFixed(1) : 0,
  };
}

/** 视觉场景切换后重建未判定 note，避免上一次判定状态影响 DOM 快照。 */
function resetVisuals() {
  const api = window.__glassApi;
  const chart = api.getChart();
  api.player.stop();
  api.renderer.reset();
  api.setChart(chart);
  window.__fakeNow = 0.5;
  api.player.musicTimeNow = () => window.__fakeNow;
  api.renderer.update(window.__fakeNow);
}

const profile = mkdtempSync(join(tmpdir(), 'gr-note-visual-'));
let child; let ws;
try {
  child = spawn(edge, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--autoplay-policy=no-user-gesture-required',
    '--allow-file-access-from-files', '--mute-audio', '--hide-scrollbars',
    '--window-size=1280,800', 'about:blank',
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
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.__GR_PROBE_EXPOSE=true;',
  });
  const setMetrics = async (width, height, mobile) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: mobile ? 2 : 1, mobile,
    });
    await sleep(220);
  };
  await setMetrics(1280, 800, false);
  await cdp.send('Page.navigate', { url: pathToFileURL(resolve(String(args.file))).href });
  await sleep(2500);

  const setup = await cdp.evaluate(`(${setupPage.toString()})()`, true);
  if (!setup.notes) throw new Error('setup failed: ' + JSON.stringify(setup));
  const desktop = await cdp.evaluate(`(${snapshot.toString()})()`, true);
  if (args.shot) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(resolve(String(args.shot)), Buffer.from(shot.data, 'base64'));
  }

  await cdp.evaluate(`(() => {
    const root = document.documentElement;
    root.classList.add('low-fx', 'hold-fx-off');
  })()`);
  const lowFx = await cdp.evaluate(`(${snapshot.toString()})()`, true);
  if (args.shotLowFx) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(resolve(String(args.shotLowFx)), Buffer.from(shot.data, 'base64'));
  }
  await cdp.evaluate(`(() => {
    document.documentElement.classList.remove('low-fx', 'hold-fx-off');
  })()`);

  const states = await cdp.evaluate(`(${visualStates.toString()})()`, true);

  await setMetrics(360, 520, true);
  await cdp.evaluate(`window.__glassNoteVisualApi && window.__glassNoteVisualApi.sync()`);
  await cdp.evaluate(`(${resetVisuals.toString()})()`, true);
  const small = await cdp.evaluate(`(${snapshot.toString()})()`, true);
  if (args.shotSmall) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(resolve(String(args.shotSmall)), Buffer.from(shot.data, 'base64'));
  }
  const toggleOff = await cdp.evaluate(`(() => {
    const api = window.__glassNoteVisualApi;
    if (!api) return null;
    api.setMode('off');
    return {
      mode: api.mode(), active: api.active(),
      enhanceClass: document.documentElement.classList.contains('small-note-enhance'),
    };
  })()`);
  await cdp.evaluate(`window.__glassNoteVisualApi && window.__glassNoteVisualApi.setMode('auto')`);

  await setMetrics(844, 390, true);
  await cdp.evaluate(`window.__glassNoteVisualApi && window.__glassNoteVisualApi.sync()`);
  await cdp.evaluate(`(() => {
    const root = document.documentElement;
    root.classList.add('is-game-fullscreen');
    root.style.setProperty('--game-scale', (390 / 420).toFixed(4));
  })()`);
  await cdp.evaluate(`(${resetVisuals.toString()})()`, true);
  const landscape = await cdp.evaluate(`(${snapshot.toString()})()`, true);
  if (args.shotLandscape) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(resolve(String(args.shotLandscape)), Buffer.from(shot.data, 'base64'));
  }

  const ratio = (s) => s.bodyWidth / s.holdWidth;
  const distinct = (a, b) => !!a && !!b && Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) > 24;
  const hasGradient = (s) => typeof s === 'string' && s.indexOf('gradient') >= 0;
  const checks = {
    version: setup.version === 107 && setup.api,
    iceVersion: setup.iceVersion === 111 && !!setup.iceConfig,
    glassLayers: hasGradient(desktop.tapBgImage) && hasGradient(desktop.holdBgImage) &&
      hasGradient(desktop.tailBgImage) && hasGradient(desktop.bodyBgImage),
    innerDyeLayer: hasGradient(desktop.tapBeforeBg) && desktop.tapBeforeOpacity >= 0.6,
    topHighlights: desktop.coreDisplay !== 'none' && desktop.shineDisplay !== 'none',
    roundedGlassEdge: parseFloat(desktop.borderRadius) >= 10 && parseFloat(desktop.borderWidth) <= 2,
    lowFxKeepsIce: hasGradient(lowFx.tapBgImage) && hasGradient(lowFx.bodyBgImage) &&
      lowFx.coreDisplay !== 'none' && lowFx.shineDisplay !== 'none',
    paletteConfig: !!setup.config && setup.config.palette.length === 6 &&
      setup.config.palette.every((p) => p.tapColor && p.holdHeadColor && p.holdBodyColor && p.holdBodyDimColor),
    tapVsHoldColor: distinct(desktop.tapBg, desktop.holdBg),
    headVsBodyColor: distinct(desktop.holdBg, desktop.bodyBg),
    holdBodyNarrower: ratio(desktop) < 0.82 && ratio(desktop) > 0.68,
    tailMarkerVisible: desktop.tailHeight >= 8 && desktop.shortTailHeight >= 8,
    headArrowVisible: desktop.arrowDisplay !== 'none',
    shortHoldMinLength: desktop.shortVisiblePx >= 27.9,
    tailPulse200ms: states.near && states.tailAnim === 'gr-tail-end-pulse',
    allowReleaseKeepsShape: states.unheld && states.bodyWidth >= 24 && states.bodyWidth / states.holdWidth > 0.68,
    smallEnhanceAuto: small.enhanceClass && ratio(small) > ratio(desktop),
    smallTailBigger: small.tailHeight > desktop.tailHeight,
    toggleOffWorks: toggleOff && toggleOff.mode === 'off' && toggleOff.active === false && !toggleOff.enhanceClass,
    landscapeEnhanced: landscape.enhanceClass && ratio(landscape) > 0.78 && landscape.tailHeight >= 13,
    lowFxKeepsDistinction: lowFx.lowFx && lowFx.holdFxOff &&
      distinct(lowFx.tapBg, lowFx.holdBg) && ratio(lowFx) < 0.82 &&
      lowFx.tailHeight >= 8 && lowFx.arrowDisplay !== 'none',
  };
  const report = { setup, desktop, lowFx, states, small, toggleOff, landscape, checks,
    ok: Object.values(checks).every(Boolean) };
  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ok: report.ok, checks, file: outPath }, null, 2));
  if (!report.ok) process.exitCode = 1;
} finally {
  if (ws) ws.close();
  if (child) child.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* keep temp dir */ }
}
