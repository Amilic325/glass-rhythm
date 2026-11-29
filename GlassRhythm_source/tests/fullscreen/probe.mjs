/**
 * Fullscreen geometry probe for Glass Rhythm Demo.
 * Compares the visual judge line position with the judgeY used by the renderer
 * in normal and fullscreen game mode, including repeated toggles and viewport changes.
 *
 * Usage:
 *   node tests/fullscreen/probe.mjs --file=<abs html> [--out=<json>] [--repeat=5]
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
const vw = Number(args.width || 390);
const vh = Number(args.height || 844);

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
  async evaluate(expression, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) throw new Error('Runtime.evaluate: ' + JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
}

const snapshotExpr = `(() => {
  const R = window.__glassApi && window.__glassApi.renderer;
  const stage = document.getElementById('stage');
  const lines = document.querySelector('.lanes');
  const jl = document.querySelector('.judge-line');
  const lr = lines && lines.getBoundingClientRect();
  const jr = jl && jl.getBoundingClientRect();
  const cs = lines && getComputedStyle(lines);
  const m = cs && cs.transform && cs.transform.match(/matrix\\(([^)]+)\\)/);
  const scale = m ? Number(m[1].split(',')[0]) : 1;
  const judgeY = R ? R.judgeY : null;
  const approachTime = R && R.getApproachTime ? R.getApproachTime() : null;
  const speed = judgeY != null && approachTime ? Math.max(1, judgeY - 24 + 56) / approachTime : null;
  const hitY = R && speed != null && R.timeToY ? R.timeToY(1, 1, speed) : null;
  const center = jr ? jr.top + jr.height / 2 : null;
  const mapped = lr && judgeY != null ? lr.top + judgeY * scale : null;
  const hitVisual = lr && hitY != null ? lr.top + hitY * scale : null;
  const note = document.querySelector('.note');
  const noteTop = note ? note.getBoundingClientRect().top : null;
  return {
    full: document.documentElement.classList.contains('is-game-fullscreen'),
    apiFull: !!(document.fullscreenElement || document.webkitFullscreenElement),
    cssScale: getComputedStyle(document.documentElement).getPropertyValue('--game-scale').trim(),
    transformScale: scale,
    judgeY,
    judgeVisualY: center == null ? null : +center.toFixed(1),
    mappedJudgeY: mapped == null ? null : +mapped.toFixed(1),
    judgeDelta: center == null || mapped == null ? null : +(mapped - center).toFixed(1),
    speedPxPerSec: speed == null ? null : +speed.toFixed(1),
    noteYAtJudge: hitY == null ? null : +hitY.toFixed(1),
    noteVisualYAtJudge: hitVisual == null ? null : +hitVisual.toFixed(1),
    noteVisualTop: noteTop == null ? null : +noteTop.toFixed(1),
    lanes: lr ? {
      top: +lr.top.toFixed(1), height: +lr.height.toFixed(1),
      clientHeight: lines.clientHeight, offsetHeight: lines.offsetHeight,
      offsetTop: lines.offsetTop, offsetParent: lines.offsetParent && lines.offsetParent.className,
    } : null,
    judgeLineOffset: jl ? { top: jl.offsetTop, height: jl.offsetHeight } : null,
    stage: stage ? { clientHeight: stage.clientHeight, height: +stage.getBoundingClientRect().height.toFixed(1) } : null,
    innerHeight: window.innerHeight,
    visualViewportHeight: window.visualViewport && window.visualViewport.height,
    approachTime,
    densityStats: window.__glassDensityPerfApi && window.__glassDensityPerfApi.stats
      ? window.__glassDensityPerfApi.stats() : null,
  };
})()`;

const profile = mkdtempSync(join(tmpdir(), 'gr-fullscreen-'));
let child;
try {
  child = spawn(edge, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--autoplay-policy=no-user-gesture-required', '--enable-precise-memory-info',
    '--allow-file-access-from-files', '--mute-audio', '--hide-scrollbars',
    `--window-size=${vw},${vh}`, 'about:blank',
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
  if (!target) throw new Error('No page target');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const cdp = new CDP(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: vw, height: vh, deviceScaleFactor: 2, mobile: true,
  });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.__GR_PROBE_EXPOSE=true;',
  });
  const fileUrl = pathToFileURL(resolve(String(args.file))).href;
  await cdp.send('Page.navigate', { url: fileUrl });
  await sleep(2500);

  const setup = await cdp.evaluate(`(async () => {
    const bytes = window.__glassMakeTestAudio && window.__glassMakeTestAudio();
    if (!bytes) return { error: 'no test audio generator' };
    const input = document.getElementById('audioInput');
    if (!input) return { error: 'no audio input' };
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'fs.wav', { type: 'audio/wav' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 400));
    await window.__glassApi.generate();
    const chart = window.__glassApi.getChart();
    window.__glassApi.setChart(chart);
    let nativeButton = !!document.getElementById('fullscreenBtn');
    if (!nativeButton) {
      // 本地 standalone 没有云端全屏按钮：按云端同款规则注入最小 CSS-only 全屏，
      // 仅用于验证渲染器几何重算，不改变生产页面。
      const st = document.createElement('style');
      st.id = 'fs-probe-style';
      st.textContent = [
        'html.is-game-fullscreen,html.is-game-fullscreen body{width:100%;height:100%;margin:0;overflow:hidden}',
        'html.is-game-fullscreen .stage{position:fixed;inset:0;width:100vw;height:100vh;min-height:0!important}',
        'html.is-game-fullscreen .lanes{width:calc(100vw / var(--game-scale,1));height:calc(100vh / var(--game-scale,1));min-height:0!important;max-width:none;transform:scale(var(--game-scale,1));transform-origin:center center}',
        'html.is-game-fullscreen .judge-line{bottom:60px}',
      ].join('');
      document.head.appendChild(st);
      const root = document.documentElement;
      const scale = () => root.style.setProperty('--game-scale',
        (window.innerHeight / (window.innerWidth >= window.innerHeight ? 420 : 720)).toFixed(4));
      const enterBtn = document.createElement('button');
      enterBtn.id = 'fullscreenBtn'; enterBtn.type = 'button';
      enterBtn.addEventListener('click', () => { scale(); root.classList.add('is-game-fullscreen'); });
      document.body.appendChild(enterBtn);
      const exitBtn = document.createElement('button');
      exitBtn.id = 'fullscreenExit'; exitBtn.type = 'button';
      exitBtn.addEventListener('click', () => root.classList.remove('is-game-fullscreen'));
      document.body.appendChild(exitBtn);
    }
    return { notes: chart && chart.notes && chart.notes.length,
             fullscreenBtn: nativeButton ? 'cloud' : 'probe-injected' };
  })()`, true);
  if (setup.error) throw new Error(setup.error);

  const normal = await cdp.evaluate(snapshotExpr);
  const toggle = async (enter) => {
    const btn = enter ? 'fullscreenBtn' : 'fullscreenExit';
    await cdp.evaluate(`(() => { const b = document.getElementById('${btn}'); if (!b) return false; b.click(); return true; })()`);
    await sleep(250);
    return cdp.evaluate(snapshotExpr);
  };
  const entries = [], exits = [];
  const repeat = Math.max(1, Number(args.repeat || 5));
  for (let i = 0; i < repeat; i++) {
    entries.push(await toggle(true));
    exits.push(await toggle(false));
  }
  // Emulate address-bar shrink while not fullscreen.
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: vw, height: Math.round(vh * 0.9), deviceScaleFactor: 2, mobile: true,
  });
  await sleep(250);
  const shrunk = await cdp.evaluate(snapshotExpr);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: vw, height: vh, deviceScaleFactor: 2, mobile: true,
  });
  await sleep(250);
  const restored = await cdp.evaluate(snapshotExpr);

  const out = { setup, normal, entries, exits, shrunk, restored,
    consistent: {
      normalDelta: normal.judgeDelta,
      entryDeltas: entries.map((s) => s.judgeDelta),
      exitDeltas: exits.map((s) => s.judgeDelta),
      shrunkDelta: shrunk.judgeDelta,
      restoredDelta: restored.judgeDelta,
    } };
  const path = args.out ? resolve(String(args.out)) : null;
  if (path) writeFileSync(path, JSON.stringify(out, null, 2));
  const brief = (s) => ({
    full: s.full, judgeY: s.judgeY, visual: s.judgeVisualY, mapped: s.mappedJudgeY,
    delta: s.judgeDelta, noteAtJudge: s.noteVisualYAtJudge, speed: s.speedPxPerSec,
    scale: s.transformScale, lanesH: s.lanes && s.lanes.height,
    innerH: s.innerHeight, vvH: s.visualViewportHeight,
  });
  console.log(JSON.stringify({ setup, normal: brief(normal), entry: brief(entries[0]),
    exit: brief(exits[0]), lastEntry: brief(entries[entries.length - 1]),
    shrunk: brief(shrunk), restored: brief(restored) }, null, 2));
  ws.close();
} finally {
  if (child) child.kill();
}
