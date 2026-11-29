/**
 * Auto Play 运行时探针：验证自动判定源、Hold 接管/释放、播放中切换、
 * 全屏按钮可用性、持久化、结算标记与记录不计 BEST。
 *
 * Usage:
 *   node tests/autoplay/probe.mjs --file=<abs html> --out=<json>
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
const outPath = resolve(String(args.out || 'tests/autoplay/report.json'));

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
  async clickAt(x, y) {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', {
        type, x, y, button: 'left', clickCount: 1,
      });
    }
  }
}

async function setupPage() {
  const bytes = window.__glassMakeTestAudio && window.__glassMakeTestAudio();
  if (!bytes) return { error: 'no test audio generator' };
  const repeat = 3;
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
  dt.items.add(new File([out], 'autoplay.wav', { type: 'audio/wav' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));
  await window.__glassApi.generate();
  const chart = window.__glassApi.getChart();
  return {
    version: window.__GR_AUTOPLAY_VERSION ?? null,
    notes: chart?.notes.length ?? 0,
    hasButton: !!document.getElementById('autoPlayBtn'),
    storedKey: localStorage.getItem('rhythm.autoPlay'),
  };
}

/** 安装可驱动的假音频时钟与结果采集器，并加载指定合成谱面。 */
async function prepare(cfg) {
  const api = window.__glassApi;
  const base = api.getChart();
  const tap = (id, time, lane) => ({ id, time, lane, type: 'tap', color: '#8ad8e8', reason: 'probe' });
  const hold = (id, time, tailTime, lane) => ({
    id, time, headTime: time, tailTime, duration: tailTime - time, lane,
    type: 'hold', color: '#8ad8e8', reason: 'probe',
  });
  const chord = (id, time, lanes) => lanes.map((lane, i) => ({
    id: `${id}-${i}`, time, lane, type: 'chord', chordId: id,
    chordSize: lanes.length, color: '#8ad8e8', reason: 'probe',
  }));
  const notes = cfg.notes === 'full'
    ? [tap('t1', 1, 0), ...chord('c1', 2, [1, 2]), hold('h1', 3, 4, 3), tap('t2', 5, 0)]
    : cfg.notes === 'withTail'
      ? [hold('ht', 1, 2, 2), tap('tt', 3, 0)]
      : [hold('hs', 1, 3, 0), tap('m1', 1.5, 1), tap('m2', 2.5, 2), tap('m3', 3.5, 3)];
  const chart = {
    ...base,
    notes,
    bpm: 120,
    holdMode: cfg.holdMode,
    tailWindowMs: cfg.windowMs,
    config: { ...base.config, difficulty: cfg.difficulty, laneCount: 4 },
  };
  if (window.__glassHoldModeApi) window.__glassHoldModeApi.set(cfg.holdMode, cfg.windowMs);
  api.player.stop();
  api.renderer.reset();
  api.combo.reset();
  api.setChart(chart);

  window.__fakeNow = 0;
  if (window.__glassApi.player) {
    Object.defineProperty(api.player, 'isPlaying', { configurable: true, get: () => true });
    api.player.musicTimeNow = () => window.__fakeNow;
    api.player.tick = () => {};
  }
  window.__autoResults = [];
  window.__autoTails = [];
  const r = api.renderer;
  window.__nowLog = [];
  window.__autoErr = null;
  if (!window.__hitWrapped && r.autoHit) {
    const oldHit = r.autoHit.bind(r);
    r.autoHit = (...args) => { try { return oldHit(...args); } catch (e) { window.__autoErr = String(e && e.stack || e); throw e; } };
    window.__hitWrapped = true;
  }
  if (!window.__updateWrapped) {
    const oldUpdate = r.update.bind(r);
    r.update = (now) => { window.__nowLog.push(now); return oldUpdate(now); };
    window.__updateWrapped = true;
  }
  if (!window.__autoWrapped) {
    const oldResult = r.onResult;
    r.onResult = (item) => {
      oldResult?.(item);
      window.__autoResults.push({
        id: item.noteId, result: item.result, source: item.source,
        deltaMs: item.deltaMs, type: item.type,
      });
    };
    const oldTail = r.onTailResult;
    r.onTailResult = (item) => {
      oldTail?.(item);
      window.__autoTails.push({
        id: item.note.id, outcome: item.outcome, reason: item.reason,
        source: item.source, mode: item.mode,
      });
    };
    window.__autoWrapped = true;
  }
  localStorage.removeItem('rhythm.records');
  if (cfg.auto) {
    if (!window.__ap.snapshot().enabled) document.getElementById('autoPlayBtn').click();
  } else if (window.__ap.snapshot().enabled) {
    document.getElementById('autoPlayBtn').click();
  }
  return {
    enabled: window.__ap.snapshot().enabled,
    notes: notes.length,
    stored: localStorage.getItem('rhythm.autoPlay'),
    playSource: window.__ap.playSource,
  };
}

async function stepTo(time) {
  const before = window.__nowLog ? window.__nowLog.length : 0;
  window.__fakeNow = time;
  // 无头浏览器偶发不发 rAF：等到至少一帧真正推进后再取快照，避免误判 Auto 未扫描。
  const deadline = Date.now() + 900;
  while (Date.now() < deadline && (!window.__nowLog || window.__nowLog.length <= before)) {
    await new Promise((r) => setTimeout(r, 12));
  }
  await new Promise((r) => setTimeout(r, 40));
}

async function snapshot() {
  const api = window.__glassApi;
  const r = api.renderer;
  const s = r.stats;
  return {
    fakeNow: window.__fakeNow,
    perfect: s.perfect, great: s.great, good: s.good, miss: s.miss,
    combo: api.combo.snapshot(window.__fakeNow).combo,
    maxCombo: api.combo.snapshot(window.__fakeNow).maxCombo,
    results: window.__autoResults.slice(),
    tails: window.__autoTails.slice(),
    auto: window.__ap.snapshot(),
    events: (window.__ap.events || []).map((e) => ({ id: e.note.id, time: e.time, kind: e.kind })),
    pending: r.getDebugState(window.__fakeNow).pending.map((n) => ({ id: n.id, time: n.time, type: n.type })),
    nowLog: window.__nowLog.slice(-12),
    htState: r.getNoteState('ht'),
    autoErr: window.__autoErr,
    hsState: r.getNoteState('hs'),
  };
}

async function runFullAuto(cfg) {
  const prepared = await window.__apPrepare({ ...cfg, notes: 'full', auto: true });
  for (const t of [1.05, 2.05, 3.05, 4.05, 5.05, 5.3]) await window.__apStep(t);
  const s = await window.__apSnapshot();
  const states = ['t1', 'c1-0', 'c1-1', 'h1', 't2'].map((id) => ({
    id, ...window.__glassApi.renderer.getNoteState(id),
  }));
  return { prepared, ...s, states };
}

async function runWithTail(cfg) {
  const prepared = await window.__apPrepare({ ...cfg, notes: 'withTail', auto: true });
  const steps = [];
  for (const t of [1.05, 2.05, 2.3, 3.05, 3.3]) { await window.__apStep(t); steps.push(await window.__apSnapshot()); }
  const s = steps[steps.length - 1];
  return { prepared, steps, ...s, tailNote: window.__glassApi.renderer.getNoteState('ht') };
}

async function runToggle(cfg) {
  const prepared = await window.__apPrepare({ ...cfg, notes: 'toggle', auto: true });
  await window.__apStep(1.05);
  const head = await window.__apSnapshot();
  const header = document.getElementById('autoPlayBtn');
  header.click(); // 关闭
  const afterOff = await window.__apSnapshot();
  await window.__apStep(1.5);
  const clockBeforeManual = window.__fakeNow;
  window.__glassApi.renderer.hit(1, 1.5); // 手动输入
  await new Promise((r) => setTimeout(r, 50));
  const manual = await window.__apSnapshot();
  header.click(); // 再开启
  await window.__apStep(2.55);
  await window.__apStep(3.05);
  await window.__apStep(3.55);
  const afterOn = await window.__apSnapshot();
  return {
    prepared, head, afterOff, manual, afterOn,
    clockContinuous: clockBeforeManual === 1.5 && window.__fakeNow === 3.55,
    headState: window.__glassApi.renderer.getNoteState('hs'),
  };
}

async function runResultAndPersistence(cfg) {
  const prepared = await window.__apPrepare({ ...cfg, notes: 'full', auto: true });
  for (const t of [1.05, 2.05, 3.05, 4.05, 5.05, 5.3]) await window.__apStep(t);
  document.getElementById('finishBtn').click();
  await new Promise((r) => setTimeout(r, 120));
  const result = {
    judgeMode: document.getElementById('resultJudgeMode').textContent,
    grade: document.getElementById('resultGrade').textContent,
    records: JSON.parse(localStorage.getItem('rhythm.records') || '[]'),
  };
  const stored = localStorage.getItem('rhythm.autoPlay');
  return { prepared, result, stored };
}

async function checkFullscreen() {
  for (const id of ['resultOverlay', 'calibrationOverlay', 'generateDialog', 'libraryOverlay']) {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  }
  const bar = document.querySelector('.transport-bar');
  let full = document.getElementById('fullscreenBtn');
  let created = false;
  if (!full) {
    // 本地 standalone 无云端全屏脚本：构造同款按钮与 class 规则做几何验证。
    full = document.createElement('button');
    full.id = 'fullscreenBtn';
    full.className = 'transport-btn';
    full.textContent = '⛶';
    bar.appendChild(full);
    created = true;
    window.__GR_AUTOPLAY_FS_CREATED = true;
    window.__ap.placeAfterFullscreen();
    const style = document.createElement('style');
    style.textContent =
      'html.is-game-fullscreen .transport-bar{position:fixed;left:12px;top:12px;z-index:9998;gap:12px}' +
      'html.is-game-fullscreen .transport-btn{width:50px;height:50px;min-width:44px;min-height:44px}' +
      'html.is-game-fullscreen #fullscreenBtn{display:none!important}';
    document.head.appendChild(style);
  }
  const auto = document.getElementById('autoPlayBtn');
  const before = window.__ap.snapshot().enabled;
  if (created) document.documentElement.classList.add('is-game-fullscreen');
  else full.click();
  await new Promise((r) => setTimeout(r, 120));
  const rect = auto.getBoundingClientRect();
  const style = getComputedStyle(auto);
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const hit = document.elementFromPoint(cx, cy);
  const geometry = {
    width: rect.width, height: rect.height,
    display: style.display, visibility: style.visibility, pointerEvents: style.pointerEvents,
    inViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
    topmost: hit === auto || auto.contains(hit),
    hitTag: hit ? hit.tagName + '#' + (hit.id || '') + '.' + (hit.className || '') : null,
    order: [...bar.children].map((el) => el.id),
    fullscreen: document.documentElement.classList.contains('is-game-fullscreen'),
  };
  return { geometry, before, cx, cy, created };
}

const profile = mkdtempSync(join(tmpdir(), 'gr-autoplay-'));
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
    source: 'window.__GR_PROBE_EXPOSE=true;window.__GR_AUTOPLAY_PROBE=true;',
  });
  const fileUrl = pathToFileURL(resolve(String(args.file))).href;
  await cdp.send('Page.navigate', { url: fileUrl });
  await sleep(2200);

  const setup = await cdp.evaluate(`(${setupPage.toString()})()`, true);
  if (!setup.hasButton) throw new Error('Auto button missing: ' + JSON.stringify(setup));
  await cdp.evaluate(`window.__ap = window.__glassApi.autoPlay || window.__glassAutoPlay;`);
  await cdp.evaluate(`window.__apPrepare=${prepare.toString()};window.__apStep=${stepTo.toString()};window.__apSnapshot=${snapshot.toString()};`);

  const cfg = { holdMode: 'no-tail', windowMs: 80, difficulty: 'expert' };
  const full = await cdp.evaluate(`(${runFullAuto.toString()})(${JSON.stringify(cfg)})`, true);
  const withTailCfg = { ...cfg, holdMode: 'with-tail', windowMs: 120 };
  const withTail = await cdp.evaluate(`(${runWithTail.toString()})(${JSON.stringify(withTailCfg)})`, true);
  const toggle = await cdp.evaluate(`(${runToggle.toString()})(${JSON.stringify(cfg)})`, true);
  const result = await cdp.evaluate(`(${runResultAndPersistence.toString()})(${JSON.stringify(cfg)})`, true);

  // 全屏下真实坐标点击 Auto 按钮：不应退出全屏，且状态确实切换。
  const fs = await cdp.evaluate(`(${checkFullscreen.toString()})()`, true);
  await cdp.clickAt(fs.cx, fs.cy);
  await sleep(100);
  const afterClick = await cdp.evaluate(`(() => ({
    enabled: window.__ap.snapshot().enabled,
    fullscreen: document.documentElement.classList.contains('is-game-fullscreen'),
    toast: !!document.querySelector('#autoPlayToast .autoplay-toast-item'),
  }))()`);
  await cdp.evaluate(`(() => {
    const full = document.getElementById('fullscreenBtn');
    if (window.__GR_AUTOPLAY_FS_CREATED) document.documentElement.classList.remove('is-game-fullscreen');
    else full && full.click();
  })()`);

  // 刷新验证 localStorage 持久化（全屏点击可能已切换开关，按当前值比对）。
  const persisted = await cdp.evaluate(`localStorage.getItem('rhythm.autoPlay')`);
  await cdp.send('Page.reload');
  await sleep(1800);
  await cdp.evaluate(`window.__ap = window.__glassApi.autoPlay || window.__glassAutoPlay;`);
  const restored = await cdp.evaluate(`(() => ({
    stored: localStorage.getItem('rhythm.autoPlay'),
    enabled: window.__ap.snapshot().enabled,
    pressed: document.getElementById('autoPlayBtn').getAttribute('aria-pressed'),
    active: document.getElementById('autoPlayBtn').classList.contains('is-auto'),
  }))()`);

  const checks = {
    version: setup.version === 97,
    autoPerfect: full.perfect === 5 && full.great === 0 && full.good === 0 && full.miss === 0 &&
      full.maxCombo >= 5 && full.results.length === 5 &&
      full.results.every((r) => r.result === 'perfect' && r.source === 'auto'),
    withTailPerfect: withTail.perfect === 2 && withTail.miss === 0 &&
      withTail.results.every((r) => r.source === 'auto') &&
      withTail.tails.length === 1 && withTail.tails[0].outcome === 'HIT' &&
      withTail.tails[0].source === 'auto' && withTail.tailNote?.tailResult === 'HIT',
    holdComplete: full.states.find((s) => s.id === 'h1')?.judged === true &&
      full.states.find((s) => s.id === 'h1')?.holdBroken === false,
    toggleNoMiss: toggle.afterOff.miss === 0 && toggle.afterOff.combo === toggle.head.combo &&
      toggle.clockContinuous && toggle.headState?.tailResult === null &&
      toggle.headState?.holdBroken === false,
    manualAfterToggle: toggle.manual.results.some((r) => r.id === 'm1' && r.result === 'perfect' && r.source === 'manual'),
    reenableAuto: toggle.afterOn.miss === 0 && toggle.afterOn.auto.playSource === 'mixed' &&
      toggle.afterOn.results.filter((r) => r.source === 'auto' && (r.id === 'm2' || r.id === 'm3')).length === 2,
    fullscreenButton: fs.geometry.width >= 44 && fs.geometry.height >= 44 &&
      fs.geometry.display !== 'none' && fs.geometry.visibility !== 'hidden' &&
      fs.geometry.pointerEvents !== 'none' && fs.geometry.inViewport && fs.geometry.topmost &&
      fs.geometry.order.indexOf('autoPlayBtn') > fs.geometry.order.indexOf('fullscreenBtn'),
    fullscreenClick: afterClick.enabled === !fs.before && afterClick.fullscreen === true && afterClick.toast,
    resultLabel: result.result.judgeMode.includes('Auto Play · 不计入最佳成绩'),
    recordAuto: result.result.records.length === 1 && result.result.records[0].source === 'auto' &&
      result.result.records[0].rank !== undefined,
    persistence: result.stored === '1' && restored.stored === persisted &&
      restored.enabled === (persisted === '1') && restored.pressed === (persisted === '1' ? 'true' : 'false') &&
      restored.active === (persisted === '1'),
  };
  const report = {
    setup, full, withTail, toggle, result,
    fullscreen: { ...fs, afterClick }, restored, checks,
    passed: Object.values(checks).every(Boolean),
  };
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, checks, outPath }, null, 2));
  if (!report.passed) process.exitCode = 1;
} finally {
  if (ws) ws.close();
  if (child) child.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
}
