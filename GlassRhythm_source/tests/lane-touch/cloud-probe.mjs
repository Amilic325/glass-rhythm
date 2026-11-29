/**
 * 云端发布版触摸柔光探针：不依赖音频 / 谱面，只验证注入脚本的交互与清理。
 * Usage: node tests/lane-touch/cloud-probe.mjs --file=<abs published html> --out=<json>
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
const outPath = resolve(String(args.out || 'tests/lane-touch/cloud-report.json'));
const EDGE = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find(existsSync);
if (!EDGE) throw new Error('Edge executable not found');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.errors = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        this.errors.push(d.exception?.description || d.text + ' @' + (d.url || '') + ':' + d.lineNumber);
      }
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

let child; let ws;
try {
  const profile = mkdtempSync(join(tmpdir(), 'lane-touch-cloud-'));
  child = spawn(EDGE, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--allow-file-access-from-files', '--mute-audio', '--window-size=390,844', 'about:blank'],
  { stdio: 'ignore', windowsHide: true });
  let port = 0;
  for (let i = 0; i < 100; i++) {
    const pf = join(profile, 'DevToolsActivePort');
    if (existsSync(pf)) { port = Number(readFileSync(pf, 'utf8').split('\n')[0]); if (port) break; }
    await sleep(100);
  }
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
  await cdp.send('Page.navigate', { url: pathToFileURL(resolve(String(args.file))).href });
  await sleep(3000);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const evalx = (e) => cdp.evaluate(e);
  await evalx(`for (const id of ['resultOverlay','calibrationOverlay','generateDialog','libraryOverlay','countdownOverlay']) {
    const el = document.getElementById(id); if (el) el.hidden = true;
  }`);

  const geo = await evalx(`(() => { const r = document.querySelector('.lanes').getBoundingClientRect();
    const j = document.querySelector('.judge-line').getBoundingClientRect();
    return { left: r.left, width: r.width, judgeY: j.top + j.height / 2,
      count: document.querySelectorAll('.lane').length,
      glows: document.querySelectorAll('.lane-touch-glow').length }; })()`);
  const pt = (id, lane, extra = {}) => ({ id, x: geo.left + geo.width * (lane + .5) / geo.count,
    y: geo.judgeY, radiusX: 10, radiusY: 10, ...extra });
  const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
  const snap = () => evalx('window.__glassLaneTouchApi.snapshot()');
  const checks = {};
  const data = { geo };

  checks.version114 = await evalx('window.__GR_LANE_TOUCH_VERSION') === 114;
  checks.glowPerLane = geo.glows === geo.count && geo.count >= 4;
  checks.cssAndPointer = await evalx(`(() => { const g = document.querySelector('.lane-touch-glow');
    const cs = getComputedStyle(g); return cs.pointerEvents === 'none' && cs.transitionDuration.includes('0.13s'); })()`);

  await touch('touchStart', [pt(1, 0)]);
  await sleep(200);
  const single = await snap();
  data.single = single.lanes[0];
  checks.singleLights = parseFloat(single.lanes[0].opacity) > 0 && single.points.length === 1;

  await touch('touchMove', [pt(1, 1)]);
  await sleep(260);
  const moved = await snap();
  checks.slideFades = moved.lanes[0].fading === true && parseFloat(moved.lanes[0].opacity) === 0 &&
    parseFloat(moved.lanes[1].opacity) > 0;
  await touch('touchEnd', []);

  await touch('touchStart', [pt(2, 2, { force: .2 }), pt(3, 3, { force: .95 })]);
  await sleep(200);
  const multi = await snap();
  checks.multiIndependent = parseFloat(multi.lanes[2].opacity) > 0 &&
    parseFloat(multi.lanes[3].opacity) > parseFloat(multi.lanes[2].opacity);
  await touch('touchEnd', []);
  await evalx('window.__glassLaneTouchApi.clear()');

  await touch('touchStart', [pt(4, 4), pt(5, 5)]);
  await sleep(150);
  await evalx(`(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange')); })()`);
  const hidden = await snap();
  checks.hiddenClears = hidden.points.length === 0 && hidden.lanes.every((l) => l.fading);
  await evalx(`delete document.hidden; window.__glassLaneTouchApi.clear()`);
  // 云端历史补丁（analysis viz toggle）自带的 insertBefore 异常与本次注入无关，单独记录。
  data.errors = cdp.errors.slice(0, 5);
  data.newErrors = cdp.errors.filter((e) => !e.includes('insertBefore'));
  checks.noNewRuntimeErrors = data.newErrors.length === 0;

  const passed = Object.values(checks).filter((v) => v === true).length;
  const report = { ok: passed === Object.keys(checks).length, passed,
    total: Object.keys(checks).length, checks, data };
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, passed, total: report.total,
    failed: Object.entries(checks).filter(([, v]) => v !== true).map(([k]) => k) }, null, 2));
} finally {
  if (ws) ws.close();
  if (child) child.kill();
}
