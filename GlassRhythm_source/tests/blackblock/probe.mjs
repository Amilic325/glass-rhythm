/**
 * Black-block diagnostic probe for non-fullscreen mobile gameplay.
 * Uses raw CDP (Node >= 22 global WebSocket) — no external dependencies.
 *
 * Usage:
 *   node tests/blackblock/probe.mjs --file=<abs html> [--clicks=20] [--out=<json>]
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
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
const clicks = Number(args.clicks || 20);
const outPath = resolve(String(args.out || 'tests/blackblock/report.json'));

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
  async eval(expression, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) throw new Error('Runtime.evaluate: ' + JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
}

const profile = mkdtempSync(join(tmpdir(), 'gr-blackblock-'));
const child = spawn(edge, [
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
await cdp.send('Emulation.setDeviceMetricsOverride', {
  width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
});
await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

const installSource = `
  window.__BB_MUT = [];
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'childList') {
        for (const n of r.addedNodes) if (n.nodeType === 1) window.__BB_MUT.push({ op: 'add', node: n.className || n.tagName, parent: r.target.className || r.target.tagName });
        for (const n of r.removedNodes) if (n.nodeType === 1) window.__BB_MUT.push({ op: 'remove', node: n.className || n.tagName, parent: r.target.className || r.target.tagName });
      } else if (r.type === 'attributes') {
        window.__BB_MUT.push({ op: 'attr', node: r.target.className || r.target.tagName, attr: r.attributeName,
          old: r.oldValue,
          now: r.attributeName === 'style' ? (r.target.getAttribute('style') || '').slice(0, 160) : r.target.getAttribute(r.attributeName) });
      }
    }
    if (window.__BB_MUT.length > 400) window.__BB_MUT.splice(0, window.__BB_MUT.length - 400);
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'open'], attributeOldValue: true });

  window.__BB_SAMPLE = function (points) {
    function describe(el) {
      if (!el) return null;
      const c = getComputedStyle(el);
      const b = el.getBoundingClientRect();
      return {
        tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 110),
        z: c.zIndex, pos: c.position, display: c.display, vis: c.visibility, opacity: c.opacity,
        w: Math.round(b.width), h: Math.round(b.height), top: Math.round(b.top), left: Math.round(b.left),
        bg: c.backgroundColor, bgImg: c.backgroundImage.slice(0, 90),
        transform: c.transform.slice(0, 90), filter: c.filter.slice(0, 90),
        backdrop: c.backdropFilter.slice(0, 90), willChange: c.willChange,
        tap: c.webkitTapHighlightColor || '', touchAction: c.touchAction,
        overscroll: c.overscrollBehaviorY || '',
      };
    }
    const overlays = {};
    for (const id of ['generateDialog','calibrationOverlay','resultOverlay','libraryOverlay','dropOverlay','countdownOverlay']) {
      const el = document.getElementById(id);
      overlays[id] = el ? { hidden: el.hidden, display: getComputedStyle(el).display, z: getComputedStyle(el).zIndex } : null;
    }
    const gr = document.querySelector('.gr-dialog');
    overlays.grDialog = gr ? { hidden: gr.hidden, display: getComputedStyle(gr).display, z: getComputedStyle(gr).zIndex } : null;
    const vv = window.visualViewport;
    return {
      viewport: {
        innerHeight: window.innerHeight, clientHeight: document.documentElement.clientHeight,
        vvHeight: vv ? Math.round(vv.height) : null, vvOffsetTop: vv ? Math.round(vv.offsetTop) : null,
        scrollY: Math.round(window.scrollY), fullscreen: document.documentElement.classList.contains('is-game-fullscreen'),
      },
      points: (points || []).map((p) => ({
        at: [Math.round(p.x), Math.round(p.y)],
        stack: document.elementsFromPoint(p.x, p.y).slice(0, 7).map(describe),
      })),
      overlays,
      mutationCount: window.__BB_MUT.length,
      mutations: window.__BB_MUT.splice(0),
      docBgs: {
        appHeight: getComputedStyle(document.documentElement).getPropertyValue('--app-height').trim(),
        html: getComputedStyle(document.documentElement).backgroundColor,
        htmlOverscroll: getComputedStyle(document.documentElement).overscrollBehaviorY || '',
        body: getComputedStyle(document.body).backgroundColor,
        backdrop: (() => { const e = document.querySelector('.backdrop'); if (!e) return null; const c = getComputedStyle(e); const b = e.getBoundingClientRect(); return { bg: c.backgroundImage.slice(0, 90), bgColor: c.backgroundColor, transform: c.transform.slice(0, 80), rect: { w: Math.round(b.width), h: Math.round(b.height), top: Math.round(b.top) } }; })(),
        laneStyle: (() => { const e = document.querySelector('.lane'); if (!e) return null; const c = getComputedStyle(e); return { tap: c.webkitTapHighlightColor || '', outline: c.outlineStyle, overscroll: c.overscrollBehaviorY || '', touchAction: c.touchAction }; })(),
        countdownBg: (() => { const e = document.getElementById('countdownOverlay'); return e ? getComputedStyle(e).backgroundColor : null; })(),
      },
      playing: !!(window.__glassApi && window.__glassApi.player && window.__glassApi.player.isPlaying),
    };
  };
  `;


const fileUrl = pathToFileURL(resolve(String(args.file))).href;
await cdp.send('Page.navigate', { url: fileUrl });
await sleep(2500);
await cdp.eval(`(() => { ${installSource} })()`);

const setup = await cdp.eval(`(async () => {
  const bytes = window.__glassMakeTestAudio && window.__glassMakeTestAudio();
  if (!bytes) return { error: 'no test audio' };
  const input = document.getElementById('audioInput');
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], 'bb.wav', { type: 'audio/wav' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise(r => setTimeout(r, 400));
  await window.__glassApi.generate();
  const calib = document.getElementById('calibrationOverlay');
  if (calib) calib.hidden = true;
  if (window.__glassLaneApi) window.__glassLaneApi.applyCount(6);
  if (window.__glassApi.getChart) window.__glassApi.setChart(window.__glassApi.getChart());
  document.getElementById('playBtn').click();
  for (let i = 0; i < 70; i++) {
    if (window.__glassApi.player.isPlaying) break;
    await new Promise(r => setTimeout(r, 100));
  }
  await new Promise(r => setTimeout(r, 400));
  const lane = document.querySelector('.lane');
  const b = lane ? lane.getBoundingClientRect() : null;
  return { notes: (window.__glassApi.getChart() || {}).notes?.length || 0,
           playing: window.__glassApi.player.isPlaying,
           lane: b ? { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height * 0.7), w: Math.round(b.width), h: Math.round(b.height) } : null,
           stage: (() => { const s = document.querySelector('.stage'); if (!s) return null; const r = s.getBoundingClientRect(); return { top: Math.round(r.top), h: Math.round(r.height), w: Math.round(r.width) }; })() };
})()`, true);
if (setup.error || !setup.lane) throw new Error('setup failed: ' + JSON.stringify(setup));

const points = [
  { x: setup.lane.x, y: setup.lane.y },
  { x: 195, y: Math.max(60, setup.stage.top + 20) },
  { x: 195, y: Math.min(800, setup.stage.top + setup.stage.h - 20) },
];

const before = await cdp.eval(`window.__BB_SAMPLE(${JSON.stringify(points)})`);
await cdp.send('Page.captureScreenshot', { format: 'png' }).then((r) => {
  writeFileSync(resolve(dirname(outPath), 'shot-before.png'), Buffer.from(r.data, 'base64'));
});

const frames = [];
for (let i = 0; i < clicks; i++) {
  const x = setup.lane.x + (i % 3 - 1) * 8;
  const y = setup.lane.y;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
  await sleep(40);
  const during = await cdp.eval(`window.__BB_SAMPLE(${JSON.stringify(points)})`);
  if (i === 0) {
    await cdp.send('Page.captureScreenshot', { format: 'png' }).then((r) => {
      writeFileSync(resolve(dirname(outPath), 'shot-during.png'), Buffer.from(r.data, 'base64'));
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(180);
  const after = await cdp.eval(`window.__BB_SAMPLE(${JSON.stringify(points)})`);
  frames.push({ i, during, after });
  if (i === 0) {
    await cdp.send('Page.captureScreenshot', { format: 'png' }).then((r) => {
      writeFileSync(resolve(dirname(outPath), 'shot-after.png'), Buffer.from(r.data, 'base64'));
    });
  }
}

// Simulate address-bar collapse / expand while playing.
const viewportFrames = [];
for (const h of [844, 760, 844, 720, 844]) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: h, deviceScaleFactor: 2, mobile: true });
  await sleep(120);
  viewportFrames.push({ height: h, sample: await cdp.eval(`window.__BB_SAMPLE(${JSON.stringify(points)})`) });
}

const report = { setup, before, frames, viewportFrames };
writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log('written', outPath);
console.log('setup', JSON.stringify(setup));
console.log('before vp', JSON.stringify(before.viewport), 'overlays', JSON.stringify(before.overlays));
for (const f of frames.slice(0, 3)) {
  console.log('click', f.i, 'mut', f.during.mutationCount, f.after.mutationCount,
    'vpDuring', JSON.stringify(f.during.viewport),
    'top0During', f.during.points[0].stack[0] && f.during.points[0].stack[0].cls,
    'top0After', f.after.points[0].stack[0] && f.after.points[0].stack[0].cls);
}
console.log('viewport frames', viewportFrames.map((v) => `${v.height}:${v.sample.viewport.vvHeight}/${v.sample.viewport.clientHeight}`).join(' '));
child.kill();
process.exit(0);
