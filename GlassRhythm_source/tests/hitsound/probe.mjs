/**
 * 自定义打击音效端到端探针（raw CDP，无第三方依赖）。
 * Usage: node tests/hitsound/probe.mjs --file=<abs standalone.html> [--out=<report.json>]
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
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGE_CANDIDATES.find((p) => existsSync(p));
if (!edge) throw new Error('Edge executable not found');
if (!args.file) throw new Error('--file is required');
const outPath = resolve(String(args.out || 'tests/hitsound/report.json'));
/** --step=1 只验证新默认音接入；--step=2 只验证 Hold 播放规则；默认全部验证。 */
const step = String(args.step || 'all');
const want = (name) => step === 'all' || step === name;
const fileUrl = pathToFileURL(resolve(String(args.file))).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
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

const profile = mkdtempSync(join(tmpdir(), 'gr-hitsound-'));
const child = spawn(edge, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--autoplay-policy=no-user-gesture-required', '--allow-file-access-from-files',
  '--mute-audio', '--window-size=1280,900', 'about:blank',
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

const report = { version: 60, step, file: args.file, checks: {}, detail: {} };
const check = (name, ok, detail) => {
  report.checks[name] = !!ok;
  if (detail !== undefined) report.detail[name] = detail;
};

const installSource = `
  window.__HS = { starts: [], oscStarts: [], ramps: [], warns: [], errors: [] };
  const hsStart = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (when) {
    window.__HS.starts.push({ when: Number(when || 0), duration: this.buffer ? this.buffer.duration : 0,
      rate: this.playbackRate ? this.playbackRate.value : 1, at: Date.now() });
    return hsStart.apply(this, arguments);
  };
  const oscStart = OscillatorNode.prototype.start;
  OscillatorNode.prototype.start = function (when) {
    window.__HS.oscStarts.push({
      when: Number(when || 0), at: Date.now(),
      freq: this.frequency ? Number(this.frequency.value) : 0,
      transient: this.__grTransient === true,
    });
    return oscStart.apply(this, arguments);
  };
  const origWarn = console.warn;
  console.warn = function () {
    window.__HS.warns.push(Array.from(arguments).map(String).join(' '));
    return origWarn.apply(this, arguments);
  };
  const hsRamp = AudioParam.prototype.exponentialRampToValueAtTime;
  AudioParam.prototype.exponentialRampToValueAtTime = function (value, time) {
    window.__HS.ramps.push({ value: Number(value), time: Number(time), at: Date.now() });
    return hsRamp.apply(this, arguments);
  };
  window.__HS_WAV = function (seconds, freq) {
    const rate = 8000;
    const count = Math.floor(seconds * rate);
    const bytes = 44 + count * 2;
    const buffer = new ArrayBuffer(bytes);
    const view = new DataView(buffer);
    const str = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); view.setUint32(4, 36 + count * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, 1, true); view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    str(36, 'data'); view.setUint32(40, count * 2, true);
    for (let i = 0; i < count; i++) {
      const v = Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 14000);
      view.setInt16(44 + i * 2, v, true);
    }
    return new Uint8Array(buffer);
  };
  window.__HS_READY = function () {
    const api = window.__glassHitSoundApi;
    return !!api && !!api.manager && document.querySelectorAll('.hitsound-row').length === 7;
  };
  window.__HS_DB_COUNT = async function () {
    const all = await window.__glassHitSoundApi.store.getAll();
    return Object.keys(all).length;
  };
  window.__HS_RAMP_AFTER = function (beforeIndex, startWhen, maxDelta) {
    return window.__HS.ramps.slice(beforeIndex).filter((r) =>
      r.value === 0.001 && r.time >= startWhen - 0.001 && r.time <= startWhen + maxDelta + 0.001);
  };
`;

async function waitReady() {
  for (let i = 0; i < 80; i++) {
    if (await cdp.eval('!!(window.__HS_READY && window.__HS_READY())')) return true;
    await sleep(100);
  }
  return false;
}

try {
  await cdp.send('Page.navigate', { url: fileUrl });
  await sleep(1200);
  await cdp.eval(`(() => { ${installSource} })()`);
  const ready = await waitReady();
  check('模块与 7 槽位 UI 挂载', ready);
  if (!ready) throw new Error('hitsound API/UI not ready');

  const baseline = await cdp.eval(`(async () => {
    const m = window.__glassHitSoundApi.manager;
    const calib = document.getElementById('calibrationOverlay');
    if (calib) calib.hidden = true;
    const rowCount = document.querySelectorAll('.hitsound-row').length;
    const body = document.getElementById('hitSoundBody');
    const collapsedInitially = !!body && body.hidden;
    const before = m.getStats();
    return { settings: m.getSettings(), ids: Array.from(document.querySelectorAll('.hitsound-row')).map((r) => r.dataset.slot),
      rowCount, collapsedInitially, played: before.played, skipped: before.skippedByPolyphony };
  })()`, true);
  check('默认全局音量 0.9 / 保留原始长度关闭',
    baseline.settings.volume === 0.9 && baseline.settings.keepRawLength === false, baseline.settings);
  check('七槽位 id 与顺序正确',
    JSON.stringify(baseline.ids) === JSON.stringify([
      'tap_perfect', 'tap_great', 'tap_good', 'hold_head', 'hold_tick', 'hold_tail', 'miss',
    ]), baseline.ids);
  check('设置分区默认折叠', baseline.collapsedInitially);

  if (want('1')) {
    const defaults = await cdp.eval(`(async () => {
      const m = window.__glassHitSoundApi.manager;
      await m.resumeAudio();
      const info = m.getDefaultSoundInfo();
      const snap = (fn) => {
        const s = window.__HS.starts.length, o = window.__HS.oscStarts.length, r = window.__HS.ramps.length;
        fn();
        return { start: window.__HS.starts.slice(s), osc: window.__HS.oscStarts.slice(o), ramp: window.__HS.ramps.slice(r) };
      };
      const tap = snap(() => m.playHitSound('perfect', 'tap'));
      const head = snap(() => m.playHitSound('perfect', 'hold_head'));
      const great = snap(() => m.playHitSound('great', 'tap'));
      const good = snap(() => m.playHitSound('good', 'tap'));
      const miss = snap(() => m.playHitSound('miss', 'tap'));
      const tick = snap(() => m.playHitSound('perfect', 'hold_tick'));
      const tail = snap(() => m.playHitSound('perfect', 'hold_tail'));
      return { info, tap, head, great, good, miss, tick, tail };
    })()`, true);
    const tapStart = defaults.tap.start[0];
    const envelope = defaults.tap.ramp.filter((r) => r.value === 0.001 && tapStart &&
      r.time >= tapStart.when - 0.001 && r.time <= tapStart.when + 0.13);
    check('默认 Tap 资源已预加载、解码并裁掉前置静音', defaults.info.loaded &&
      defaults.info.duration > 0.2 && defaults.info.duration < 0.25 &&
      defaults.info.trimmedMs > 60, defaults.info);
    check('Tap 与 Hold Head 默认使用新资源音',
      defaults.tap.start.length === 1 && defaults.head.start.length === 1 &&
      defaults.tap.start[0].duration > 0.2 && defaults.tap.start[0].duration < 0.25 &&
      defaults.head.start[0].duration > 0.2 && defaults.head.start[0].duration < 0.25,
      { tap: defaults.tap.start, head: defaults.head.start });
    check('Great / Good 回退默认音并微调 playbackRate',
      defaults.great.start.length === 1 && defaults.good.start.length === 1 &&
      Math.abs(defaults.great.start[0].rate - 0.95) < 0.01 &&
      Math.abs(defaults.good.start[0].rate - 0.9) < 0.01,
      { great: defaults.great.start, good: defaults.good.start });
    check('Miss 默认仍为合成低音（无资源缓冲）',
      defaults.miss.osc.length === 1 && defaults.miss.start.length === 0, defaults.miss);
    check('默认 hold_tick / hold_tail 静音',
      defaults.tick.start.length === 0 && defaults.tick.osc.length === 0 &&
      defaults.tail.start.length === 0 && defaults.tail.osc.length === 0,
      { tick: defaults.tick, tail: defaults.tail });
    check('新默认资源音套用 120ms 短包络', envelope.length > 0,
      { ramps: envelope.map((r) => +(r.time - tapStart.when).toFixed(4)) });
  }

  const imported = await cdp.eval(`(async () => {
    const m = window.__glassHitSoundApi.manager;
    const wav = window.__HS_WAV(0.25, 880);
    const file = new File([wav], 'short.wav', { type: 'audio/wav' });
    const result = await m.importFile('tap_perfect', file);
    const slot = m.getSlot('tap_perfect');
    return { result, useDefault: slot.useDefault, fileName: slot.fileName,
      hasBuffer: !!slot.buffer, duration: slot.buffer ? slot.buffer.duration : 0,
      dbKeys: await window.__HS_DB_COUNT() };
  })()`, true);
  check('短 WAV 导入 tap_perfect 并解码',
    !imported.useDefault && imported.fileName === 'short.wav' && imported.hasBuffer &&
    Math.abs(imported.duration - 0.25) < 0.02 && !imported.result.warning, imported);
  check('导入写入 IndexedDB', imported.dbKeys >= 1, { dbKeys: imported.dbKeys });

  const mapped = await cdp.eval(`(() => {
    const m = window.__glassHitSoundApi.manager;
    m.playHitSound('perfect', 'tap');
    return { starts: window.__HS.starts.slice(-2), stats: m.getStats() };
  })()`);
  const lastStart = mapped.starts[mapped.starts.length - 1];
  check('Perfect Tap 命中使用导入的 tap_perfect 缓冲',
    !!lastStart && Math.abs(lastStart.duration - 0.25) < 0.02, lastStart);

  if (want('1')) {
    const priority = await cdp.eval(`(async () => {
      const m = window.__glassHitSoundApi.manager;
    // 3 秒长音效测试会留下仍在播放的实例；先等它结束，避免影响 16 并发上限计数
    await new Promise((r) => setTimeout(r, 3200));
      const before = window.__HS.starts.length;
      m.playHitSound('perfect', 'tap');
      m.playHitSound('perfect', 'hold_head');
      return window.__HS.starts.slice(before);
    })()`, true);
    check('自定义 tap_perfect 优先，Hold Head 仍用默认新音',
      priority.length === 2 && Math.abs(priority[0].duration - 0.25) < 0.02 &&
      priority[1].duration > 0.2 && priority[1].duration < 0.25, priority);
  }

  const invalid = await cdp.eval(`(async () => {
    const m = window.__glassHitSoundApi.manager;
    const out = {};
    try { await m.importFile('tap_good', new File(['x'], 'note.txt', { type: 'text/plain' })); out.badType = 'no-error'; }
    catch (e) { out.badType = e.message; }
    try { await m.importFile('tap_good', new File([new Uint8Array(2 * 1024 * 1024 + 16)], 'big.wav', { type: 'audio/wav' })); out.big = 'no-error'; }
    catch (e) { out.big = e.message; }
    try { await m.importFile('tap_good', new File(['not audio'], 'fake.wav', { type: 'audio/wav' })); out.badAudio = 'no-error'; }
    catch (e) { out.badAudio = e.message; }
    return out;
  })()`, true);
  check('非法格式提示明确',
    invalid.badType === '不支持的格式', invalid);
  check('超大文件提示明确',
    invalid.big === '文件过大，请使用短音效（建议 <1 秒）', invalid);
  check('无法解码提示明确',
    invalid.badAudio === '无法解码该音频，请换一个文件', invalid);

  const longClip = await cdp.eval(`(async () => {
    const m = window.__glassHitSoundApi.manager;
    const wav = window.__HS_WAV(3, 440);
    const imported = await m.importFile('tap_good', new File([wav], 'long.wav', { type: 'audio/wav' }));
    m.setKeepRawLength(false);
    await m.resumeAudio();
    const beforeRamp = window.__HS.ramps.length;
    const beforeStart = window.__HS.starts.length;
    m.playHitSound('good', 'tap');
    const starts = window.__HS.starts.slice(beforeStart);
    const ramps = window.__HS_RAMP_AFTER(beforeRamp, starts[starts.length - 1].when, 0.2);
    const switchOff = { ramps: ramps.length, lastTime: ramps.length ? ramps[ramps.length - 1].time - starts[starts.length - 1].when : null };
    document.getElementById('hitSoundKeepRaw').checked = true;
    document.getElementById('hitSoundKeepRaw').dispatchEvent(new Event('change', { bubbles: true }));
    const hints = Array.from(document.querySelectorAll('.hitsound-toast')).map((n) => n.textContent);
    const beforeRamp2 = window.__HS.ramps.length;
    const beforeStart2 = window.__HS.starts.length;
    m.playHitSound('good', 'tap');
    const starts2 = window.__HS.starts.slice(beforeStart2);
    const ramps2 = window.__HS_RAMP_AFTER(beforeRamp2, starts2[starts2.length - 1].when, 3.2);
    const raw = { ramps: ramps2.length, lastTime: ramps2.length ? ramps2[ramps2.length - 1].time - starts2[starts2.length - 1].when : null };
    m.setKeepRawLength(false);
    document.getElementById('hitSoundKeepRaw').checked = false;
    document.getElementById('hitSoundKeepRaw').dispatchEvent(new Event('change', { bubbles: true }));
    return { imported, switchOff, raw, hints, settings: m.getSettings() };
  })()`, true);
  check('3 秒音效保存并给出非阻断警告',
    Math.abs(longClip.imported.durationSec - 3) < 0.02 &&
    longClip.imported.warning === '音效较长，连打时可能糊，建议裁剪到 1 秒内', longClip.imported);
  check('默认包络 120ms 内衰减到 -60dB',
    longClip.switchOff.ramps > 0 && longClip.switchOff.lastTime !== null &&
    longClip.switchOff.lastTime <= 0.13, longClip.switchOff);
  check('保留原始长度时播放长尾不强制裁切',
    longClip.raw.ramps > 0 && longClip.raw.lastTime !== null && longClip.raw.lastTime > 2.5, longClip.raw);
  check('开启保留原始长度有明确提示',
    longClip.hints.some((text) => text === '可能影响连打清晰度'), longClip.hints);

  const tick = await cdp.eval(`(async () => {
    const m = window.__glassHitSoundApi.manager;
    const file = new File([window.__HS_WAV(0.4, 660)], 'tick.wav', { type: 'audio/wav' });
    await m.importFile('hold_tick', file);
    // 新规则：tick 默认静音，复音测试需要显式开启持续音效
    m.setHoldContinuous(true);
    // 等先前测试留下的实例自然结束；headless 下最多等 5 秒。
    for (let i = 0; i < 100 && m.getStats().activeTotal > 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const before = m.getStats();
    const mix = m.getMixStatus().polyphony;
    const capacity = mix.max;
    const soft = mix.soft;
    for (let i = 0; i < 18; i++) m.playHitSound('perfect', 'hold_tick');
    const after = m.getStats();
    const expectedPlayed = Math.max(0, capacity - before.activeTotal);
    const expectedDegraded = Math.max(0, Math.min(18, capacity) - soft);
    return { preActive: before.activeTotal, capacity, soft,
      beforeSkipped: before.skippedByPolyphony, afterSkipped: after.skippedByPolyphony,
      beforeDegraded: before.degradedByPolyphony || 0, afterDegraded: after.degradedByPolyphony || 0,
      active: after.activeBySlot.hold_tick, activeTotal: after.activeTotal,
      playedDelta: after.played - before.played, expectedPlayed, expectedDegraded };
  })()`, true);
  check('复音上限内正常播放、软上限后降音量、超出才跳过',
    tick.activeTotal === tick.capacity && tick.playedDelta === tick.expectedPlayed &&
    tick.afterSkipped - tick.beforeSkipped === 18 - tick.expectedPlayed &&
    tick.afterDegraded - tick.beforeDegraded === tick.expectedDegraded, tick);

  await cdp.send('Page.navigate', { url: fileUrl });
  await sleep(900);
  await cdp.eval(`(() => { ${installSource} })()`);
  const reloaded = await waitReady();
  const persisted = await cdp.eval(`(async () => {
    for (let i = 0; i < 40; i++) {
      const s = window.__glassHitSoundApi.manager.getSlot('tap_perfect');
      if (!s.useDefault) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const m = window.__glassHitSoundApi.manager;
    return { ready: true, tap: { useDefault: m.getSlot('tap_perfect').useDefault,
      fileName: m.getSlot('tap_perfect').fileName, hasBuffer: !!m.getSlot('tap_perfect').buffer },
      tick: m.getSlot('hold_tick').fileName, keys: await window.__HS_DB_COUNT() };
  })()`, true);
  check('刷新后 IndexedDB 音效仍生效', reloaded && !persisted.tap.useDefault &&
    persisted.tap.fileName === 'short.wav' && persisted.tap.hasBuffer, persisted);

  const cleared = await cdp.eval(`(async () => {
    const m = window.__glassHitSoundApi.manager;
    await m.restoreDefault('tap_perfect');
    const afterRestore = { slot: m.getSlot('tap_perfect').useDefault, keys: await window.__HS_DB_COUNT() };
    const beforeClear = await window.__HS_DB_COUNT();
    await m.clearAll();
    const afterClear = { keys: await window.__HS_DB_COUNT(),
      allDefault: ['tap_perfect', 'tap_good', 'hold_tick'].every((id) => m.getSlot(id).useDefault) };
    return { afterRestore, beforeClear, afterClear };
  })()`, true);
  check('恢复默认后槽位回退内置音',
    cleared.afterRestore.slot === true, cleared.afterRestore);
  check('清空所有自定义音效后 IndexedDB 为空',
    cleared.beforeClear >= 1 && cleared.afterClear.keys === 0 && cleared.afterClear.allDefault, cleared);

  if (want('1')) {
    const fallback = await cdp.eval(`(async () => {
      const m = window.__glassHitSoundApi.manager;
      const key = '__DEFAULT_TAP_SOUND_BASE64__';
      const original = window[key];
      window[key] = '@@not-a-wav@@';
      const beforeWarns = window.__HS.warns.length;
      const beforeOsc = window.__HS.oscStarts.length;
      await m.reloadDefaultSound();
      const info = m.getDefaultSoundInfo();
      m.playHitSound('perfect', 'tap');
      const warns = window.__HS.warns.slice(beforeWarns);
      const osc = window.__HS.oscStarts.slice(beforeOsc);
      window[key] = original;
      await m.reloadDefaultSound();
      return { info, warns, osc, restored: m.getDefaultSoundInfo() };
    })()`, true);
    check('默认资源加载失败时回退合成音并告警',
      !fallback.info.loaded && fallback.warns.some((w) => w.includes('默认 Tap 音效加载失败')) &&
      fallback.osc.length === 1, fallback);
    check('恢复资源后默认音重新可用',
      fallback.restored.loaded && fallback.restored.duration > 0.2 &&
      fallback.restored.duration < 0.25, fallback.restored);
  }

  if (want('2')) {
    const hold = await cdp.eval(`(async () => {
      const m = window.__glassHitSoundApi.manager;
      // 本地 standalone 与云端页面的诊断入口略有差异，逐项取可用实现
      const renderer = (window.__glassHitSoundApi && window.__glassHitSoundApi.renderer) ||
        (window.__glassApi && window.__glassApi.renderer);
      const tickHold = (window.__glassHitSoundApi && window.__glassHitSoundApi.tickHold) ||
        (window.__glassApi && window.__glassApi.tickHold);
      const cb = document.getElementById('hitSoundHoldContinuous');
      await m.clearAll();
      await m.restoreAllDefaults();
      m.setHoldContinuous(false);
      const tickRange = document.getElementById('comboTickRange');
      if (tickRange) { tickRange.value = '1'; tickRange.dispatchEvent(new Event('input', { bubbles: true })); }
      if (cb) { cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); }
      await m.resumeAudio();
      const snap = () => ({ starts: window.__HS.starts.length, osc: window.__HS.oscStarts.length });
      const diff = (a) => ({ starts: window.__HS.starts.slice(a.starts), osc: window.__HS.oscStarts.slice(a.osc) });
      const settings = m.getSettings();
      const cbChecked = cb ? cb.checked : null;
      const note1 = { id: 'hs-default-hold', type: 'hold', lane: 0, time: 2, tailTime: 4 };
      let a = snap();
      renderer.onResult({ result: 'perfect', note: note1, delta: 0 });
      const headDefault = diff(a);
      a = snap(); tickHold(3.2); const tickDefault = diff(a);
      a = snap(); renderer.onTailResult({ note: note1, outcome: 'HIT' }); const tailHitDefault = diff(a);
      a = snap(); renderer.onTailResult({ note: { ...note1, id: 'hs-default-hold-miss' }, outcome: 'MISS' });
      const tailMissDefault = diff(a);

      cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true }));
      await m.importFile('hold_tick', new File([window.__HS_WAV(0.2, 660)], 'tick.wav', { type: 'audio/wav' }));
      await m.importFile('hold_tail', new File([window.__HS_WAV(0.2, 770)], 'tail.wav', { type: 'audio/wav' }));
      const note2 = { id: 'hs-custom-hold', type: 'hold', lane: 0, time: 2, tailTime: 4 };
      a = snap(); renderer.onResult({ result: 'perfect', note: note2, delta: 0 }); const headCustom = diff(a);
      a = snap(); tickHold(3.2); const tickCustom = diff(a);
      a = snap(); renderer.onTailResult({ note: note2, outcome: 'HIT' }); const tailCustom = diff(a);
      a = snap(); renderer.onTailResult({ note: { ...note2, id: 'hs-custom-hold-miss' }, outcome: 'MISS' });
      const tailMissCustom = diff(a);

      await m.restoreDefault('hold_tick'); await m.restoreDefault('hold_tail');
      const note3 = { id: 'hs-default-on', type: 'hold', lane: 0, time: 2, tailTime: 4 };
      a = snap();
      renderer.onResult({ result: 'perfect', note: note3, delta: 0 });
      tickHold(3.2);
      renderer.onTailResult({ note: note3, outcome: 'HIT' });
      const defaultOn = diff(a);

      cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true }));
      const note4 = { id: 'hs-off', type: 'hold', lane: 0, time: 2, tailTime: 4 };
      a = snap();
      renderer.onResult({ result: 'perfect', note: note4, delta: 0 });
      tickHold(3.2);
      renderer.onTailResult({ note: note4, outcome: 'HIT' });
      const off = diff(a);
      let stored = {};
      try { stored = JSON.parse(localStorage.getItem('rhythm.hitSoundSettings') || '{}'); } catch {}
      return { settings, cbChecked, headDefault, tickDefault, tailHitDefault, tailMissDefault,
        headCustom, tickCustom, tailCustom, tailMissCustom, defaultOn, off, stored,
        finalSettings: m.getSettings() };
    })()`, true);
    const silent = (v) => v.starts.length === 0 && v.osc.length === 0;
    const mainOsc = (v) => (v?.osc || []).filter((o) => o.transient !== true);
    check('Hold 持续音效开关默认关闭且 UI 同步',
      hold.settings.holdContinuous === false && hold.cbChecked === false,
      { settings: hold.settings, cbChecked: hold.cbChecked });
    check('默认 Hold 只有头部播放一次新 Tap 音',
      hold.headDefault.starts.length === 1 && mainOsc(hold.headDefault).length === 0 &&
      hold.headDefault.starts[0].duration > 0.2 && hold.headDefault.starts[0].duration < 0.25 &&
      silent(hold.tickDefault) && silent(hold.tailHitDefault) && silent(hold.tailMissDefault),
      { head: hold.headDefault, tick: hold.tickDefault, tailHit: hold.tailHitDefault, tailMiss: hold.tailMissDefault });
    check('开启后自定义 tick / tail 才播放',
      hold.headCustom.starts.length === 1 && hold.tickCustom.starts.length === 1 &&
      hold.tailCustom.starts.length === 1 &&
      Math.abs(hold.tickCustom.starts[0].duration - 0.2) < 0.02 &&
      Math.abs(hold.tailCustom.starts[0].duration - 0.2) < 0.02,
      { head: hold.headCustom, tick: hold.tickCustom, tail: hold.tailCustom });
    check('尾判失败始终不播放额外音效', silent(hold.tailMissCustom), hold.tailMissCustom);
    check('开启但槽位为默认时 tick / tail 仍静音',
      hold.defaultOn.starts.length === 1 && mainOsc(hold.defaultOn).length === 0, { defaultOn: hold.defaultOn });
    check('关闭后自定义 tick / tail 立即静音',
      hold.off.starts.length === 1, { off: hold.off });
    check('Hold 持续音效开关持久化',
      hold.finalSettings.holdContinuous === false && hold.stored.holdContinuous === false,
      { final: hold.finalSettings, stored: hold.stored });
  }

  report.passed = Object.values(report.checks).every(Boolean);
} catch (error) {
  report.passed = false;
  report.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  ws.close();
  child.kill();
}

console.log(JSON.stringify(report, null, 2));
console.log(report.passed ? '✅ 自定义打击音效探针通过' : '❌ 自定义打击音效探针失败');
