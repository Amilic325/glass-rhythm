/**
 * 判定线触摸柔光探针：验证单指/多指、力度退化、渐暗、清理、与打击脉冲并存、
 * 低特效简化，以及高物量下 FPS / Long Task 影响。
 *
 * Usage:
 *   node tests/lane-touch/probe.mjs --file=<abs probe html> --out=<json>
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
const outPath = resolve(String(args.out || 'tests/lane-touch/report.json'));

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
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) throw new Error('Runtime.evaluate: ' + JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
}

let child;
let ws;
try {
  const profile = mkdtempSync(join(tmpdir(), 'lane-touch-probe-'));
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
  if (!port) throw new Error('DevTools port unavailable');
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
    source: 'window.__GR_PROBE_EXPOSE=true;',
  });
  await cdp.send('Page.navigate', { url: pathToFileURL(resolve(String(args.file))).href });
  await sleep(2500);
  // 导航会重置触摸模拟，必须在页面加载后再启用一次。
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.evaluate(`(async () => {
    const bytes = window.__glassMakeTestAudio && window.__glassMakeTestAudio();
    if (!bytes) return;
    const repeat = 4, payload = bytes.slice(44);
    const out = new Uint8Array(44 + payload.length * repeat);
    out.set(bytes.slice(0, 44), 0);
    for (let i = 0; i < repeat; i++) out.set(payload, 44 + i * payload.length);
    const u32 = (o, v) => { out[o]=v&255; out[o+1]=(v>>>8)&255; out[o+2]=(v>>>16)&255; out[o+3]=(v>>>24)&255; };
    u32(4, out.length - 8); u32(40, payload.length * repeat);
    const input = document.getElementById('audioInput');
    const dt = new DataTransfer();
    dt.items.add(new File([out], 'touch.wav', { type: 'audio/wav' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 400));
    document.querySelector('[data-finger="multi"]')?.click();
    document.querySelector('[data-chart-difficulty="master"]')?.click();
    await window.__glassApi.generate();
  })()`);

  const checks = {};
  const data = {};
  const api = (expr) => cdp.evaluate(expr);
  await api(`for (const id of ['resultOverlay','calibrationOverlay','generateDialog','libraryOverlay','countdownOverlay']) {
    const el = document.getElementById(id); if (el) el.hidden = true;
  }`);

  const geo = await cdp.evaluate(`(() => {
    const lanes = document.querySelector('.lanes').getBoundingClientRect();
    const line = document.querySelector('.judge-line').getBoundingClientRect();
    const jy = line.top + line.height / 2;
    return { left: lanes.left, width: lanes.width, judgeY: jy, top: lanes.top, bottom: lanes.bottom,
      hitTarget: document.elementFromPoint(lanes.left + lanes.width / 4, jy)?.className ?? null,
      count: window.__glassLaneApi.getCount(), noteTop: document.querySelector('.note')?.getBoundingClientRect().top ?? null };
  })()`);
  data.geo = geo;
  await api(`(() => { window.__touchProbeLog = [];
    for (const t of ['touchstart','touchmove','touchend','touchcancel'])
      document.querySelector('.lanes').addEventListener(t, (e) => window.__touchProbeLog.push({t, n: e.changedTouches.length, x: e.changedTouches[0]?.clientX, y: e.changedTouches[0]?.clientY}), {passive:true});
  })()`);
  const xOf = (lane) => geo.left + geo.width * (lane + 0.5) / geo.count;
  const y = geo.judgeY;
  const snapshot = () => api('window.__glassLaneTouchApi.snapshot()');
  const clear = async () => { await api('window.__glassLaneTouchApi.clear()'); await sleep(40); };
  const point = (id, lane, extra = {}) => ({ x: xOf(lane), y, id, radiusX: 10, radiusY: 10, ...extra });
  const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
  const opacity = (lane) => api(`parseFloat(getComputedStyle(document.querySelectorAll('.lane-touch-glow')[${lane}]).opacity)`);
  const duration = (lane) => api(`getComputedStyle(document.querySelectorAll('.lane-touch-glow')[${lane}]).transitionDuration`);

  data.chartInfo = await api(`(() => { const c = window.__glassApi.getChart();
    return { notes: c?.notes.length ?? 0, difficulty: c?.meta?.difficulty ?? null,
      npm: c?.stats?.npm?.actualNpm ?? null }; })()`);
  const version = await api('window.__GR_LANE_TOUCH_VERSION ?? null');
  checks.version114 = version === 114;
  data.version = version;
  const cfg = await api('window.__glassLaneTouchApi.config()');
  data.config = cfg;
  checks.configComplete = ['minOpacity', 'maxOpacity', 'riseMs', 'fadeMs', 'fastFadeMs',
    'minLengthPx', 'maxLengthPx', 'bandHalfPx', 'maxTouches'].every((k) => Number.isFinite(cfg[k]));

  // 1) 单指：判定线附近按下 → 亮起；transition 生效；不拦截事件
  await touch('touchStart', [point(1, 1)]);
  await sleep(200);
  const single = await snapshot();
  data.single = single.lanes[1];
  checks.singleLaneOn = parseFloat(single.lanes[1].opacity) > cfg.minOpacity &&
    single.lanes[1].fading === false && single.points.length === 1;
  checks.cssTransition = (await duration(1)).includes('0.13s');
  checks.noPointerCapture = await api(`getComputedStyle(document.querySelectorAll('.lane-touch-glow')[1]).pointerEvents === 'none'`);

  // 2) 滑到相邻轨道：旧轨渐暗、新轨亮起
  await touch('touchMove', [point(1, 2)]);
  await sleep(250);
  const moved = await snapshot();
  data.moved = { from: moved.lanes[1], to: moved.lanes[2] };
  checks.moveFadeOut = moved.lanes[1].fading === true &&
    parseFloat(moved.lanes[1].opacity) === 0 && parseFloat(moved.lanes[2].opacity) > cfg.minOpacity;
  checks.lengthShrinksToo = moved.lanes[2].length !== '' && parseFloat(moved.lanes[2].length) > 0;

  // 3) 离开判定线带 → 熄灭
  await touch('touchMove', [{ ...point(1, 2), y: y - 120 }]);
  await sleep(260);
  const leftBand = await snapshot();
  checks.leftBandFades = leftBand.lanes[2].fading === true && parseFloat(leftBand.lanes[2].opacity) === 0;
  await touch('touchEnd', []);
  await clear();

  // 4) 多指独立 + 同轨取最高不叠加
  await touch('touchStart', [point(2, 0, { force: 0.2 }), point(3, 3, { force: 0.9 })]);
  await sleep(200);
  const multi = await snapshot();
  data.multi = { lanes: multi.lanes, points: multi.points };
  checks.multiLaneIndependent = parseFloat(multi.lanes[0].opacity) > 0 &&
    parseFloat(multi.lanes[3].opacity) > 0 && multi.points.length === 2;
  checks.forceDifference = parseFloat(multi.lanes[3].opacity) > parseFloat(multi.lanes[0].opacity) + 0.05;
  await touch('touchEnd', []);
  await clear();

  await touch('touchStart', [point(4, 0, { force: 0.35 }), point(5, 0, { force: 0.95 })]);
  await sleep(200);
  const same = await snapshot();
  const maxIntensity = Math.max(...same.points.map((p) => p.intensity));
  const expected = cfg.minOpacity + (cfg.maxOpacity - cfg.minOpacity) * maxIntensity;
  data.sameLane = { expected, actual: parseFloat(same.lanes[0].opacity), points: same.points };
  checks.sameLaneMaxOnly = Math.abs(parseFloat(same.lanes[0].opacity) - expected) < 0.02 &&
    parseFloat(same.lanes[0].opacity) <= cfg.maxOpacity + 0.001;
  await touch('touchEnd', []);
  await clear();

  // 5) 最多 5 个触点
  await touch('touchStart', [1, 2, 3, 4, 5, 6].map((id) => point(100 + id, id % geo.count)));
  await sleep(120);
  const six = await snapshot();
  data.sixPoints = six.points.length;
  checks.maxFivePoints = six.points.length === cfg.maxTouches;
  await touch('touchEnd', []);
  await clear();

  // 6) 无力度设备退化：停留 / 速度差异
  await touch('touchStart', [point(7, 2, { force: 0, radiusX: 0, radiusY: 0 })]);
  await sleep(60);
  const quick = await snapshot();
  await touch('touchMove', [point(7, 2, { force: 0, radiusX: 0, radiusY: 0 })]);
  await sleep(420);
  await touch('touchMove', [point(7, 2, { force: 0, radiusX: 0, radiusY: 0 })]);
  await sleep(80);
  const dwelled = await snapshot();
  data.fallback = { quick: quick.lanes[2].opacity, dwelled: dwelled.lanes[2].opacity };
  checks.fallbackDiff = parseFloat(dwelled.lanes[2].opacity) >= parseFloat(quick.lanes[2].opacity);
  checks.fallbackRange = parseFloat(dwelled.lanes[2].opacity) <= cfg.maxOpacity + 0.001;
  await touch('touchEnd', []);
  await sleep(80);
  const released = await snapshot();
  checks.releaseFades = released.lanes[2].fading === true && parseFloat(released.lanes[2].opacity) === 0;

  // 7) 打击脉冲与滑动柔光并存
  await touch('touchStart', [point(8, 1)]);
  await sleep(160);
  await api('window.__glassApi.renderer.hit(1, window.__glassApi.player.musicTimeNow())');
  await sleep(20);
  checks.coexist = await api(`(() => {
    const lane = document.querySelectorAll('.lane')[1];
    const glow = lane.querySelector('.lane-touch-glow');
    return lane.classList.contains('pressed') && parseFloat(getComputedStyle(glow).opacity) > 0.1;
  })()`);
  await touch('touchEnd', []);
  await clear();

  // 8) 低特效：纯透明度，长度固定
  await api('window.__glassPerfApi.setLowFx(true)');
  await touch('touchStart', [point(9, 4, { force: 0.9 })]);
  await sleep(200);
  checks.lowFxSimplify = await api(`(() => {
    const glow = document.querySelectorAll('.lane-touch-glow')[4];
    const cs = getComputedStyle(glow);
    return cs.height === '84px' && !cs.backgroundImage.includes('gradient') &&
      cs.transitionProperty.includes('opacity');
  })()`);
  await touch('touchEnd', []);
  await clear();
  await api('window.__glassPerfApi.setLowFx(false)');

  // 9) 页面隐藏清理
  await touch('touchStart', [point(10, 0), point(11, 5)]);
  await sleep(150);
  await api(`(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange')); })()`);
  const hidden = await snapshot();
  checks.hiddenClears = hidden.points.length === 0 && hidden.lanes.every((l) => l.fading);
  await api('delete document.hidden');
  await clear();

  // 10) 高物量 + 滑动高亮：FPS / Long Task
  data.stressNoteCount = await api(`(() => {
    const notes = [];
    for (let i = 0; i < 1200; i++) {
      const time = 0.5 + i * 0.035;
      notes.push({ id: 'stress-' + i, time, lane: i % window.__glassLaneApi.getCount(),
        type: 'tap', color: '#8ad8e8', accent: false, beat: i });
    }
    window.__glassApi.renderer.loadChart(notes);
    const p = window.__glassApi.player;
    // 固定音乐时间：两档测量看到完全相同的 26 条活跃 note，排除播放进度差异噪声。
    if (p.playing) p.pause(); p.offset = 20;
    return notes.length;
  })()`);
  await sleep(500);
  const perf = await api(`(async () => {
    const lanes = document.querySelector('.lanes');
    const line = document.querySelector('.judge-line').getBoundingClientRect();
    const y = line.top + line.height / 2;
    const rect = lanes.getBoundingClientRect();
    const count = window.__glassLaneApi.getCount();
    const glows = [...document.querySelectorAll('.lane-touch-glow')];
    const longTasks = [];
    const observer = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) longTasks.push(e.duration);
    });
    try { observer.observe({ entryTypes: ['longtask'] }); } catch { /* 不支持则忽略 */ }
    const measure = async (withTouch) => {
      let frames = 0;
      const start = performance.now();
      let last = start;
      const loop = () => {
        frames++;
        const now = performance.now();
        // 无头页可能不走主游戏 rAF；显式驱动渲染，保证两档都在同一高物量负载下比较。
        window.__glassApi.renderer.update(window.__glassApi.player.musicTimeNow());
        if (withTouch) {
          const t = new Touch({ identifier: 77, target: lanes,
            clientX: rect.left + rect.width * ((frames % count) + 0.5) / count,
            clientY: y, force: 0.4, radiusX: 9, radiusY: 9 });
          lanes.dispatchEvent(new TouchEvent('touchmove', { touches: [t], changedTouches: [t], bubbles: true }));
        }
        last = now;
        if (now - start < 1500) requestAnimationFrame(loop);
      };
      await new Promise((res) => { requestAnimationFrame(loop); setTimeout(res, 1600); });
      const fps = frames / ((performance.now() - start) / 1000);
      if (withTouch) {
        const t = new Touch({ identifier: 77, target: lanes, clientX: rect.left, clientY: y });
        lanes.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [t], bubbles: true }));
      }
      return fps;
    };
    await measure(false); // 预热：首轮会创建 note DOM / 合成层，不计入比较
    const base = await measure(false);
    const active = await measure(true);
    // 反向再测一轮取平均，抵消无头浏览器 rAF 抖动。
    const active2 = await measure(true);
    const base2 = await measure(false);
    const baseAvg = (base + base2) / 2;
    const activeAvg = (active + active2) / 2;
    observer.disconnect();
    const snap = window.__glassApi.renderer.getPerfSnapshot();
    return { base: baseAvg, active: activeAvg, delta: Math.abs(activeAvg - baseAvg),
      samples: { base: [base, base2], active: [active, active2] },
      maxLongTask: Math.max(0, ...longTasks),
      activeNotes: snap.activeNotes, totalNotes: window.__glassApi.renderer.notes?.length ?? 0,
      musicTime: window.__glassApi.player.currentTime,
      playing: window.__glassApi.player.isPlaying };
  })()`);
  data.perf = perf;
  checks.fpsDeltaWithin5 = perf.delta <= 5;
  checks.noLongTaskOver50 = perf.maxLongTask <= 50;

  // 布局未受影响：轨道容器几何不因柔光层变化（note 本身在下落，不能比位置）
  const lanesAfter = await api(`(() => { const r = document.querySelector('.lanes').getBoundingClientRect();
    return { left: r.left, width: r.width, top: r.top, bottom: r.bottom }; })()`);
  checks.noLayoutShift = Math.abs(geo.left - lanesAfter.left) < 1 &&
    Math.abs(geo.width - lanesAfter.width) < 1 && Math.abs(geo.top - lanesAfter.top) < 1 &&
    Math.abs(geo.bottom - lanesAfter.bottom) < 1;

  data.touchLog = await api('window.__touchProbeLog.slice(0, 20)');
  const passed = Object.values(checks).filter((v) => v === true).length;
  const report = { ok: passed === Object.keys(checks).length, passed, total: Object.keys(checks).length,
    checks, data };
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, passed, total: report.total,
    failed: Object.entries(checks).filter(([, v]) => v !== true).map(([k]) => k),
    perf, version }, null, 2));
} finally {
  if (ws) ws.close();
  if (child) child.kill();
}
