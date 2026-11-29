/**
 * 全屏游玩区域缩放探针。
 * 验证：100%/85%/70% 循环、提示与确认条、localStorage 锁定与刷新恢复、
 * 播放中 20 次轨道点击不改缩放、判定线与 note 对齐、resize / 全屏切换保持。
 *
 * Usage: node tests/zoom/probe.mjs --file=<abs html> [--out=<json>] [--width=390] [--height=844]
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
let vw = Number(args.width || 390);
let vh = Number(args.height || 844);

const edge = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => existsSync(p));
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

const fullscreenCss = `
html.is-game-fullscreen, html.is-game-fullscreen body { width:100%; height:100%; margin:0; overflow:hidden; }
html.is-game-fullscreen .app-shell { padding:0 !important; width:100vw; height:100vh; max-width:none; }
html.is-game-fullscreen .glass-panel { width:100vw; height:100vh; max-height:none !important; padding:0 !important; margin:0 !important; overflow:hidden !important; border:0 !important; border-radius:0 !important; box-shadow:none !important; background:transparent !important; gap:0 !important; display:block !important; }
html.is-game-fullscreen .glass-panel > *:not(.stage):not(.transport-bar) { display:none !important; }
html.is-game-fullscreen .transport-bar { position:fixed; left:12px; top:12px; z-index:9998; margin:0 !important; gap:8px; padding:8px; border-radius:18px; background:rgba(16,28,50,.72); border:1px solid rgba(255,255,255,.24); }
html.is-game-fullscreen .transport-btn { width:50px; height:50px; }
html.is-game-fullscreen .stage { position:fixed; inset:0; width:100vw; height:100vh; min-height:0 !important; padding:0 !important; display:flex; align-items:center; justify-content:center; background:transparent; }
html.is-game-fullscreen .lanes { width:calc(100vw / var(--game-scale, 1)); height:calc(100vh / var(--game-scale, 1)); min-height:0 !important; max-width:none; transform:scale(var(--game-scale, 1)); transform-origin:center center; }
html.is-game-fullscreen .judge-line { bottom:60px; }
html.is-game-fullscreen .combo-display { transform:scale(var(--game-scale, 1)); transform-origin:top right; z-index:20; }
html.is-game-fullscreen #fullscreenExit { display:block; position:fixed; top:12px; right:12px; z-index:9999; padding:8px 14px; color:#fff; background:rgba(16,28,50,.82); border:1px solid rgba(255,255,255,.32); border-radius:10px; }
`;

const setupExpr = `(async () => {
  const st = document.createElement('style'); st.id = 'fs-probe-style';
  st.textContent = ${JSON.stringify(fullscreenCss)};
  document.head.appendChild(st);
  // 首次打开会自动弹出校准面板；探针需要先关掉，避免误判为“非游玩弹窗”。
  const cal = document.getElementById('calibrationOverlay');
  if (cal && !cal.hidden) cal.hidden = true;
  if (!document.getElementById('fullscreenBtn')) {
    const enter = document.createElement('button');
    enter.id = 'fullscreenBtn'; enter.type = 'button';
    enter.addEventListener('click', () => {
      const root = document.documentElement;
      const h = window.innerWidth >= window.innerHeight ? 420 : 720;
      root.style.setProperty('--game-scale', (window.innerHeight / h).toFixed(4));
      root.classList.add('is-game-fullscreen');
    });
    document.querySelector('.transport-bar').appendChild(enter);
    const exit = document.createElement('button');
    exit.id = 'fullscreenExit'; exit.type = 'button'; exit.textContent = '退出全屏';
    exit.addEventListener('click', () => document.documentElement.classList.remove('is-game-fullscreen'));
    document.body.appendChild(exit);
    window.addEventListener('resize', () => {
      if (!document.documentElement.classList.contains('is-game-fullscreen')) return;
      const h = window.innerWidth >= window.innerHeight ? 420 : 720;
      document.documentElement.style.setProperty('--game-scale', (window.innerHeight / h).toFixed(4));
    });
  }
  const api = window.__glassApi;
  if (!window.__glassPlayZoomApi || !api) return { error: 'zoom api missing' };
  if (window.__glassMakeTestAudio && api.setChart) {
    const bytes = window.__glassMakeTestAudio();
    const input = document.getElementById('audioInput');
    if (bytes && input) {
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'zoom.wav', { type: 'audio/wav' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 350));
      await api.generate();
      api.setChart(api.getChart());
    }
  }
  return { ok: true, notes: api.getChart()?.notes?.length || 0 };
})()`;

const snapshotExpr = `(() => {
  const api = window.__glassPlayZoomApi;
  const st = api ? api.state() : null;
  const root = document.documentElement;
  const lanes = document.querySelector('.lanes');
  const jl = document.querySelector('.judge-line');
  const lr = lanes && lanes.getBoundingClientRect();
  const jr = jl && jl.getBoundingClientRect();
  const m = lanes && getComputedStyle(lanes).transform && getComputedStyle(lanes).transform.match(/matrix\\(([^)]+)\\)/);
  const scale = m ? Number(m[1].split(',')[0]) : 1;
  const R = window.__glassApi && window.__glassApi.renderer;
  const judgeY = R ? R.judgeY : null;
  const center = jr ? jr.top + jr.height / 2 : null;
  const mapped = lr && judgeY != null ? lr.top + judgeY * scale : null;
  const toast = document.getElementById('playZoomToast');
  const confirm = document.getElementById('playZoomConfirm');
  const surface = document.getElementById('playZoomSurface');
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem('rhythm.playScale') || 'null'); } catch (e) {}
  return {
    ...st,
    cssScale: getComputedStyle(root).getPropertyValue('--game-scale').trim(),
    appliedVar: root.style.getPropertyValue('--play-zoom-applied'),
    transformScale: scale,
    judgeY, judgeVisualY: center == null ? null : +center.toFixed(1),
    mappedJudgeY: mapped == null ? null : +mapped.toFixed(1),
    judgeDelta: center == null || mapped == null ? null : +(mapped - center).toFixed(1),
    toast: toast && { text: toast.textContent, visible: toast.classList.contains('is-visible') },
    confirm: confirm && { text: confirm.querySelector('.play-zoom-confirm-text')?.textContent, visible: confirm.classList.contains('is-visible') },
    surfaceActive: !!surface && surface.classList.contains('is-active'),
    playBtnPlaying: !!document.getElementById('playBtn')?.classList.contains('is-playing'),
    playBtnDisabled: !!document.getElementById('playBtn')?.disabled,
    statusText: document.getElementById('statusText')?.textContent,
    playerPlaying: !!(window.__glassApi && window.__glassApi.player && window.__glassApi.player.isPlaying),
    storage: stored,
    innerWidth: window.innerWidth, innerHeight: window.innerHeight,
  };
})()`;

const profile = mkdtempSync(join(tmpdir(), 'gr-zoom-'));
let child;
const checks = [];
const check = (name, pass, detail) => {
  checks.push({ name, pass: !!pass, detail });
  console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' · ' + JSON.stringify(detail) : ''));
};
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
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 2, mobile: true });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__GR_PROBE_EXPOSE=true;' });
  const fileUrl = pathToFileURL(resolve(String(args.file))).href;
  await cdp.send('Page.navigate', { url: fileUrl });
  await sleep(2500);
  for (let i = 0; i < 60 && !(await cdp.evaluate('!!window.__glassPlayZoomApi && !!window.__glassApi')); i++) await sleep(150);

  const setup = await cdp.evaluate(setupExpr, true);
  if (setup.error) throw new Error(setup.error);

  const toggleFullscreen = async (enter) => {
    await cdp.evaluate(`(() => { const b=document.getElementById('${enter ? 'fullscreenBtn' : 'fullscreenExit'}'); if(b) b.click(); return true; })()`);
    await sleep(250);
  };
  const clickAt = async (x, y) => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  const doubleTap = async (x, y) => {
    await clickAt(x, y);
    await sleep(90);
    await clickAt(x, y);
    await sleep(160);
  };
  const surfacePoint = async () => cdp.evaluate(`(() => {
    const el = document.getElementById('playZoomSurface');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);

  await cdp.evaluate('localStorage.removeItem("rhythm.playScale")');
  await toggleFullscreen(true);
  const initial = await cdp.evaluate(snapshotExpr);
  check('进入全屏后默认 100% 且未锁定', initial.scale === 1 && initial.locked === false, { scale: initial.scale, locked: initial.locked });
  check('未播放时显示双击手势层', initial.surfaceActive === true, { surfaceActive: initial.surfaceActive });

  const pt = await surfacePoint();
  if (!pt) throw new Error('no surface point');
  await doubleTap(pt.x, pt.y);
  const s85 = await cdp.evaluate(snapshotExpr);
  check('双击切换到 85%', s85.scale === 0.85, { scale: s85.scale, applied: s85.applied });
  check('提示显示“缩放 85%”', s85.toast && s85.toast.text === '缩放 85%' && s85.toast.visible, s85.toast);
  check('确认条文案正确且可见', s85.confirm && s85.confirm.visible && s85.confirm.text === '使用 85% 缩放？', s85.confirm);
  check('85% 判定线视觉与映射对齐', Math.abs(s85.judgeDelta ?? 99) <= 2, { delta: s85.judgeDelta, scale: s85.transformScale });
  check('未锁定时不写入 localStorage', s85.storage === null, s85.storage);

  await doubleTap(pt.x, pt.y);
  const s70 = await cdp.evaluate(snapshotExpr);
  check('再次双击切换到 70%', s70.scale === 0.7, { scale: s70.scale, applied: s70.applied });
  check('70% 判定线对齐', Math.abs(s70.judgeDelta ?? 99) <= 2, { delta: s70.judgeDelta });

  await doubleTap(pt.x, pt.y);
  const s100 = await cdp.evaluate(snapshotExpr);
  check('第三次双击循环回 100%', s100.scale === 1, { scale: s100.scale });

  // 切回 85% 并锁定
  await doubleTap(pt.x, pt.y);
  await cdp.evaluate('document.getElementById("playZoomLockBtn").click()');
  await sleep(120);
  const locked = await cdp.evaluate(snapshotExpr);
  check('锁定写入 localStorage', locked.storage && locked.storage.scale === 0.85 && locked.storage.locked === true, locked.storage);
  check('锁定后手势层消失', locked.surfaceActive === false, { surfaceActive: locked.surfaceActive });
  await cdp.evaluate(`(() => {
    const mk = () => new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', clientX: ${pt.x}, clientY: ${pt.y} });
    document.dispatchEvent(mk()); document.dispatchEvent(mk());
  })()`);
  const afterLockedTap = await cdp.evaluate(snapshotExpr);
  check('锁定后双击不再切换档位', afterLockedTap.scale === 0.85, { scale: afterLockedTap.scale });

  // 刷新页面：自动应用已锁定档位
  await cdp.send('Page.navigate', { url: fileUrl });
  await sleep(2200);
  for (let i = 0; i < 60 && !(await cdp.evaluate('!!window.__glassPlayZoomApi && !!window.__glassApi')); i++) await sleep(150);
  const setup2 = await cdp.evaluate(setupExpr, true);
  if (setup2.error) throw new Error(setup2.error);
  await toggleFullscreen(true);
  const restored = await cdp.evaluate(snapshotExpr);
  check('刷新后进入全屏自动应用 85%', restored.scale === 0.85 && restored.locked === true, { scale: restored.scale, locked: restored.locked });
  check('恢复后判定线对齐', Math.abs(restored.judgeDelta ?? 99) <= 2, { delta: restored.judgeDelta });

  // 设置面板解锁入口
  await cdp.evaluate('document.getElementById("playZoomUnlockBtn").click()');
  await sleep(120);
  const unlocked = await cdp.evaluate(snapshotExpr);
  check('设置入口可解锁', unlocked.locked === false && unlocked.surfaceActive === true, { locked: unlocked.locked, surface: unlocked.surfaceActive });
  const pt2 = await surfacePoint();
  await doubleTap(pt2.x, pt2.y);
  const afterUnlockTap = await cdp.evaluate(snapshotExpr);
  check('解锁后可继续双击切换', afterUnlockTap.scale === 0.7, { scale: afterUnlockTap.scale });

  // resize 后保持档位与对齐
  vw = 430; vh = 900;
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 2, mobile: true });
  await sleep(350);
  const resized = await cdp.evaluate(snapshotExpr);
  check('resize 后缩放档位保持', resized.scale === 0.7 && resized.innerWidth === 430, { scale: resized.scale, width: resized.innerWidth });
  check('resize 后判定线对齐', Math.abs(resized.judgeDelta ?? 99) <= 2, { delta: resized.judgeDelta });

  // 全屏退出再进入保持
  await toggleFullscreen(false);
  await toggleFullscreen(true);
  const reentered = await cdp.evaluate(snapshotExpr);
  check('全屏切换后档位保持', reentered.scale === 0.7, { scale: reentered.scale });
  check('全屏切换后判定线对齐', Math.abs(reentered.judgeDelta ?? 99) <= 2, { delta: reentered.judgeDelta });

  // 播放中 20 次轨道点击：缩放与全屏不变
  const playBtnRect = await cdp.evaluate(`(() => {
    const r = document.getElementById('playBtn').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  await clickAt(playBtnRect.x, playBtnRect.y);
  // 云端发布版带 3 秒倒计时，等待真正进入游玩状态。
  for (let i = 0; i < 60; i++) {
    if (await cdp.evaluate('!!document.getElementById("playBtn")?.classList.contains("is-playing")')) break;
    await sleep(100);
  }
  await sleep(150);
  const playAttempt = await cdp.evaluate(`(() => {
    const b = document.getElementById('playBtn');
    const api = window.__glassApi;
    return { after: { playing: b.classList.contains('is-playing'),
      player: !!(api && api.player && api.player.isPlaying) },
      status: document.getElementById('statusText')?.textContent };
  })()`);
  await sleep(150);
  const playing = await cdp.evaluate(snapshotExpr);
  check('播放状态已生效', playing.playBtnPlaying === true, { playing: playing.playBtnPlaying });
  const lanePt = await cdp.evaluate(`(() => {
    const lane = document.querySelector('.lane');
    const r = lane.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height * 0.78) };
  })()`);
  for (let i = 0; i < 20; i++) await clickAt(lanePt.x, lanePt.y);
  await sleep(300);
  const afterPlay = await cdp.evaluate(snapshotExpr);
  const resultDebug = await cdp.evaluate(`(() => {
    const api = window.__glassApi;
    const tracker = api && (api.resultTracker || api.result);
    return { hasApi: !!api, hasResult: !!tracker, snapshotType: typeof (tracker && tracker.snapshot) };
  })()`);
  const resultStats = await cdp.evaluate(`(() => {
    const api = window.__glassApi;
    const tracker = api && (api.resultTracker || api.result);
    if (!tracker || typeof tracker.snapshot !== 'function') return null;
    const chart = api.getChart && api.getChart();
    return tracker.snapshot((chart && chart.notes && chart.notes.length) || 0, (api.combo && api.combo.maxCombo) || 0);
  })()`);
  check('播放中 20 次轨道点击不改变缩放', Math.abs(afterPlay.scale - playing.scale) < 1e-9 && Math.abs(afterPlay.transformScale - playing.transformScale) < 1e-6,
    { before: playing.scale, after: afterPlay.scale, transformBefore: playing.transformScale, transformAfter: afterPlay.transformScale });
  check('播放中手势层与确认条关闭', afterPlay.surfaceActive === false && afterPlay.confirm?.visible === false,
    { surface: afterPlay.surfaceActive, confirm: afterPlay.confirm?.visible });
  check('播放中打击判定链仍可用', !!resultStats, resultStats && Object.keys(resultStats).slice(0, 6));
  check('播放中自动锁定', afterPlay.locked === true, { locked: afterPlay.locked });

  const report = {
    setup, initial, s85, s70, s100, locked, afterLockedTap,
    restored, unlocked, afterUnlockTap, resized, reentered,
    playAttempt, playingSnapshot: playing, afterPlaySnapshot: afterPlay,
    playingScale: playing.scale, afterPlayScale: afterPlay.scale,
    resultStats, resultDebug, checks, passed: checks.filter((c) => c.pass).length, total: checks.length,
  };
  const out = args.out || 'tests/zoom/probe-report.json';
  writeFileSync(resolve(out), JSON.stringify(report, null, 2));
  console.log(`\n${report.passed}/${report.total} checks passed · report ${out}`);
  if (report.passed !== report.total) process.exitCode = 1;
} finally {
  try { child && child.kill(); } catch (_) { /* ignore */ }
}
