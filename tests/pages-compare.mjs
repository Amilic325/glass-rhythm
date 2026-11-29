/** 对比本地预览与 GitHub Pages 线上页面：DOM/布局/资源状态/截图 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(process.argv[2] || '.');
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => existsSync(p));
if (!EDGE) throw new Error('Edge not found');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = mkdtempSync(join(tmpdir(), 'gr-pages-compare-'));
let child, ws;
const allCases = [
  { name: 'local-desktop', url: 'http://127.0.0.1:5200/glass-rhythm/', width: 1440, height: 900 },
  { name: 'live-desktop', url: 'https://Amilic325.github.io/glass-rhythm/', width: 1440, height: 900 },
  { name: 'local-mobile', url: 'http://127.0.0.1:5200/glass-rhythm/', width: 390, height: 844, mobile: true },
  { name: 'live-mobile', url: 'https://Amilic325.github.io/glass-rhythm/', width: 390, height: 844, mobile: true },
  { name: 'cloud-desktop', url: 'https://workbuddy.link/p/j3ZmAnBdWFKLW4RHnKJmGg', width: 1440, height: 900 },
  { name: 'cloud-snapshot', url: pathToFileURL(join(root, 'tests', 'allow-release', '_published', 'standalone.html')).href, width: 1440, height: 900 },
];
const onlyArg = process.argv.find((a) => a.startsWith('--only='));
const only = onlyArg ? onlyArg.slice(7) : null;
const cases = only ? allCases.filter((c) => c.name.includes(only)) : allCases;
const out = {};
try {
  child = spawn(EDGE, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--hide-scrollbars',
    '--window-size=1440,900', 'about:blank'], { stdio: 'ignore', windowsHide: true });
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
  let id = 0; const pending = new Map(); let responses = []; let exceptions = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
      responses.push({ url: m.params.response.url, status: m.params.response.status });
    }
    if (m.method === 'Runtime.exceptionThrown') {
      exceptions.push(String(m.params.exceptionDetails.text || '').slice(0, 200));
    }
    if (m.id && pending.has(m.id)) {
      const { ok, no } = pending.get(m.id); pending.delete(m.id);
      m.error ? no(new Error(JSON.stringify(m.error))) : ok(m.result);
    }
  };
  const send = (method, params = {}) => new Promise((ok, no) => {
    const n = ++id; pending.set(n, { ok, no }); ws.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  for (const c of cases) {
    responses = []; exceptions = [];
    await send('Emulation.setDeviceMetricsOverride', {
      width: c.width, height: c.height, deviceScaleFactor: 1, mobile: !!c.mobile,
    });
    await send('Page.navigate', { url: c.url });
    await sleep(3000);
    const info = await evaluate(`(() => {
      const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return {x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height),display:getComputedStyle(el).display}; };
      const fs = document.getElementById('fullscreenBtn');
      const audio = document.getElementById('audioBtn');
      const footer = document.querySelector('.controls');
      const all = Array.from(document.querySelectorAll('button')).map(b => b.textContent.trim());
      return {
        title: document.title,
        fullscreenBtn: !!fs,
        fullscreenRect: rect(fs),
        audioBtnRect: rect(audio),
        controlsRect: rect(footer),
        audioParent: audio ? audio.parentElement.tagName + '.' + audio.parentElement.className : null,
        bodyScrollHeight: document.body.scrollHeight,
        viewport: [innerWidth, innerHeight],
        buttons: all.slice(0, 12),
      };
    })()`);
    let fsTest = null;
    if (info.fullscreenBtn) {
      await evaluate(`document.getElementById('fullscreenBtn').click()`);
      await sleep(300);
      const active = await evaluate(`({cls:document.documentElement.classList.contains('is-game-fullscreen'),exit:getComputedStyle(document.getElementById('fullscreenExit')).display,scale:document.documentElement.style.getPropertyValue('--game-scale')})`);
      await evaluate(`document.getElementById('fullscreenExit').click()`);
      await sleep(200);
      const after = await evaluate(`document.documentElement.classList.contains('is-game-fullscreen')`);
      fsTest = { active, after };
    }
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(join(root, 'tests', `pages-compare-${c.name}.png`), Buffer.from(shot.data, 'base64'));
    out[c.name] = { ...info, fsTest, badResponses: responses, exceptions };
    console.log(c.name, JSON.stringify(out[c.name]));
  }
  writeFileSync(join(root, 'tests', 'pages-compare.json'), JSON.stringify(out, null, 2));
} finally {
  try { ws && ws.close(); } catch {}
  try { child && child.kill(); } catch {}
}
