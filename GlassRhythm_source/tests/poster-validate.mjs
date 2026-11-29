/** 海报渲染/导出链路验证：截图 + SVG foreignObject -> Canvas 像素统计 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => existsSync(p));
if (!EDGE) throw new Error('Edge not found');
const root = resolve(process.argv[2] || '.');
const fileUrl = pathToFileURL(join(root, 'poster.html')).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = mkdtempSync(join(tmpdir(), 'gr-poster-'));
let child, ws;
try {
  child = spawn(EDGE, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--allow-file-access-from-files', '--hide-scrollbars',
    '--window-size=1200,2100', 'about:blank'], { stdio: 'ignore', windowsHide: true });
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
  let id = 0; const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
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
  await send('Emulation.setDeviceMetricsOverride', { width: 1128, height: 2050, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: fileUrl });
  await sleep(2500);

  // 1:1 渲染，隐藏控制台，便于精确截图
  await evaluate(`(() => {
    document.querySelector('.toolbar').style.display='none';
    document.querySelector('.stage').style.padding='24px';
    document.documentElement.style.setProperty('--preview-scale','1');
    const f=document.getElementById('frame');f.style.width='1080px';f.style.height='1920px';
    return getComputedStyle(document.getElementById('poster')).getPropertyValue('--poster-w');
  })()`);
  await sleep(400);
  const shot = await send('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true,
    clip: { x: 24, y: 24, width: 1080, height: 1920, scale: 1 },
  });
  writeFileSync(join(root, 'tests', 'poster-preview.png'), Buffer.from(shot.data, 'base64'));

  // A4 打印版：检查是否有溢出
  await evaluate(`(() => {
    document.getElementById('btnFormat').click();
    document.documentElement.style.setProperty('--preview-scale','1');
    const f=document.getElementById('frame');f.style.width='2480px';f.style.height='3508px';
    return getComputedStyle(document.getElementById('poster')).getPropertyValue('--poster-h');
  })()`);
  await send('Emulation.setDeviceMetricsOverride', { width: 2528, height: 3660, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  const shotA4 = await send('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true,
    clip: { x: 24, y: 24, width: 2480, height: 3508, scale: 1 },
  });
  writeFileSync(join(root, 'tests', 'poster-preview-a4.png'), Buffer.from(shotA4.data, 'base64'));
  const overflow = await evaluate(`(() => {
    const p=document.getElementById('poster');
    return {scrollH:p.scrollHeight,clientH:p.clientHeight,scrollW:p.scrollWidth,clientW:p.clientWidth};
  })()`);
  console.log('A4_OVERFLOW_CHECK', JSON.stringify(overflow));

  // 导出链路：走与页面相同的 SVG foreignObject -> Canvas 流程，统计非背景像素
  const stats = await evaluate(`(async () => {
    const poster=document.getElementById('poster');
    const cs=getComputedStyle(poster);
    const w=parseFloat(cs.getPropertyValue('--poster-w')), h=parseFloat(cs.getPropertyValue('--poster-h'));
    const clone=poster.cloneNode(true);clone.removeAttribute('id');
    clone.style.transform='none';clone.style.position='static';clone.style.margin='0';
    const css=document.getElementById('all-css').textContent;
    const st=document.createElement('style');st.textContent=css+'\\n.poster{transform:none!important;position:static!important}';
    const box=document.createElement('div');box.appendChild(st);box.appendChild(clone);
    const xhtml=new XMLSerializer().serializeToString(box);
    const svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'" viewBox="0 0 '+w+' '+h+'"><foreignObject x="0" y="0" width="'+w+'" height="'+h+'">'+xhtml+'</foreignObject></svg>';
    const url='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
    const img=new Image();
    await new Promise((ok,no)=>{img.onload=ok;img.onerror=()=>no(new Error('svg load fail'));img.src=url});
    const c=document.createElement('canvas');c.width=w;c.height=h;
    const ctx=c.getContext('2d');ctx.drawImage(img,0,0,w,h);
    const px=ctx.getImageData(0,0,w,h).data;
    let bright=0,cyan=0,pink=0;
    for(let i=0;i<px.length;i+=4){
      const r=px[i],g=px[i+1],b=px[i+2];
      if(r+g+b>150) bright++;
      if(g>120&&b>140&&r<180) cyan++;
      if(r>180&&b>140&&g<190) pink++;
    }
    return {w,h,bright,cyan,pink,pngBytes:Math.round(c.toDataURL('image/png').length*0.75)};
  })()`);
  console.log(JSON.stringify(stats));
  if (!stats || stats.bright < 5000 || stats.cyan < 500) throw new Error('导出图疑似空白');
  console.log('POSTER_VALIDATE_OK');
} finally {
  if (ws && ws.readyState === WebSocket.OPEN) ws.close();
  if (child) child.kill();
}
