/**
 * 打击音混音 / 调度探针（raw CDP，无第三方依赖）。
 * 用法：node tests/hitsound/mix-probe.mjs --file=<abs html> [--out=<json>] [--label=before|after] [--mobile]
 *
 * 记录：playHitSound 入口、source.start 前后、增益与 destination 连接、
 * AudioContext.state、默认音 vs 1kHz/50ms 测试音峰值、10 连击、suspend 告警。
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
const outPath = resolve(String(args.out || 'tests/hitsound/mix_report.json'));
const label = String(args.label || 'run');
const mobile = args.mobile === true || args.mobile === 'true';
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGE_CANDIDATES.find((p) => existsSync(p));
if (!edge) throw new Error('Edge executable not found');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fileUrl = pathToFileURL(resolve(String(args.file))).href;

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

/** 在页面任何脚本之前安装原型钩子，用于捕获所有 GainNode / start 调用。 */
const installer = `
(() => {
  window.__MIX = {
    entry: [], starts: [], oscStarts: [], warns: [], errors: [],
    gains: [], connects: [], ramps: [], created: {},
  };
  let gainSeq = 0;
  const ctxCtor = window.AudioContext || window.webkitAudioContext;
  const origCreateGain = ctxCtor.prototype.createGain;
  ctxCtor.prototype.createGain = function () {
    const node = origCreateGain.apply(this, arguments);
    const id = 'g' + (++gainSeq);
    Object.defineProperty(node, '__mixId', { value: id, configurable: true });
    window.__MIX.gains.push({ id, initial: node.gain.value, node });
    return node;
  };
  const origConnect = GainNode.prototype.connect;
  GainNode.prototype.connect = function (dest) {
    try {
      window.__MIX.connects.push({
        from: this.__mixId || null,
        fromInitial: this.gain ? this.gain.value : null,
        toCtor: dest && dest.constructor ? dest.constructor.name : String(dest),
        toId: dest && dest.__mixId || null,
      });
    } catch {}
    return origConnect.apply(this, arguments);
  };
  const origStart = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (when) {
    const rec = {
      when: Number(when || 0), ctxTime: this.context ? this.context.currentTime : 0,
      duration: this.buffer ? this.buffer.duration : 0,
      rate: this.playbackRate ? this.playbackRate.value : 1,
      buffer: !!this.buffer, at: Date.now(), phase: 'before',
    };
    window.__MIX.starts.push(rec);
    try {
      const out = origStart.apply(this, arguments);
      rec.phase = 'after';
      return out;
    } catch (error) {
      rec.error = String(error && error.message || error);
      throw error;
    }
  };
  const origOscStart = OscillatorNode.prototype.start;
  OscillatorNode.prototype.start = function (when) {
    window.__MIX.oscStarts.push({ when: Number(when || 0), at: Date.now() });
    return origOscStart.apply(this, arguments);
  };
  for (const name of ['setValueAtTime', 'linearRampToValueAtTime', 'exponentialRampToValueAtTime']) {
    const orig = AudioParam.prototype[name];
    AudioParam.prototype[name] = function (value, time) {
      window.__MIX.ramps.push({ method: name, value: Number(value), time: Number(time), at: Date.now() });
      return orig.apply(this, arguments);
    };
  }
  const origWarn = console.warn;
  console.warn = function () {
    window.__MIX.warns.push(Array.from(arguments).map(String).join(' '));
    return origWarn.apply(this, arguments);
  };
  const origError = console.error;
  console.error = function () {
    window.__MIX.errors.push(Array.from(arguments).map(String).join(' '));
    return origError.apply(this, arguments);
  };
  window.__MIX_WAV = function (seconds, freq) {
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
  window.__MIX_PEAK = async function (analyser, ms) {
    if (!analyser) return null;
    const data = new Float32Array(analyser.fftSize);
    let peak = 0;
    const end = performance.now() + ms;
    while (performance.now() < end) {
      analyser.getFloatTimeDomainData(data);
      for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
      await new Promise((r) => setTimeout(r, 4));
    }
    return peak;
  };
})();
`;

const profile = mkdtempSync(join(tmpdir(), 'gr-mix-'));
const child = spawn(edge, [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--autoplay-policy=no-user-gesture-required', '--allow-file-access-from-files',
  '--mute-audio', '--hide-scrollbars', '--window-size=390,844', 'about:blank',
], { stdio: 'ignore', windowsHide: true });

let port = 0;
for (let i = 0; i < 100 && !port; i++) {
  const pf = join(profile, 'DevToolsActivePort');
  if (existsSync(pf)) port = Number(readFileSync(pf, 'utf8').split('\n')[0]);
  if (!port) await sleep(100);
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
cdp.events = [];
const originalOnMessage = ws.onmessage;
ws.onmessage = (ev) => {
  try {
    const msg = JSON.parse(ev.data);
    if (!msg.id) cdp.events.push(msg);
  } catch {}
  originalOnMessage(ev);
};
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: installer });
if (mobile) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
}
await cdp.send('Page.navigate', { url: fileUrl });

const report = { label, file: args.file, mobile, checks: {}, detail: {} };
const check = (name, ok, detail) => {
  report.checks[name] = !!ok;
  if (detail !== undefined) report.detail[name] = detail;
};

try {
  let ready = false;
  for (let i = 0; i < 120; i++) {
    ready = await cdp.eval(`Boolean(window.__glassHitSoundApi && window.__MIX &&
      ((window.__glassApi && window.__glassApi.player) || window.__glassHitSoundApi.player))`);
    if (ready) break;
    await sleep(100);
  }
  if (ready) {
    for (let i = 0; i < 80; i++) {
      const status = await cdp.eval(`(() => {
        const info = window.__glassHitSoundApi.manager.getDefaultSoundInfo();
        return info && info.status;
      })()`);
      if (status === 'ready') break;
      await sleep(50);
    }
  }
  check('页面与音效 API 就绪', ready);
  if (!ready) {
    const diag = await cdp.eval(`({
      keys: Object.keys(window).filter((k) => k.startsWith('__')),
      hasMIX: !!window.__MIX,
      hasApi: !!window.__glassApi,
      hasPlayer: !!(window.__glassApi && window.__glassApi.player),
      hasHit: !!window.__glassHitSoundApi,
      readyState: document.readyState,
    })`);
    const events = cdp.events.slice(-12).map((e) => ({
      method: e.method,
      text: e.params?.entry?.text || e.params?.exceptionDetails?.text || null,
      exception: e.params?.exceptionDetails?.exception?.description || null,
    }));
    throw new Error(`hitsound API not ready ${JSON.stringify(diag)} events=${JSON.stringify(events)}`);
  }

  const setup = await cdp.eval(`(() => {
    const hit = window.__glassHitSoundApi;
    const api = window.__glassApi || hit;
    const p = api.player || hit.player;
    const r = hit.renderer || (window.__glassApi && window.__glassApi.renderer);
    window.__MIX_API = { player: p, renderer: r };
    const m = hit.manager;
    const calib = document.getElementById('calibrationOverlay');
    if (calib) calib.hidden = true;
    const gains = window.__MIX.gains;
    const byId = (id) => gains.find((g) => g.id === id);
    const nodes = p.getMixNodes ? p.getMixNodes() : null;
    const wrap = (node, fallbackId) => node ? {
      id: node.__mixId || fallbackId, node, initial: node.gain.value,
    } : null;
    const destLinks = window.__MIX.connects.filter((c) => c.toCtor === 'AudioDestinationNode' && c.from);
    const musicLink = window.__MIX.connects.find((c) => c.toCtor === 'AnalyserNode' && c.from);
    const sfxLink = destLinks.find((c) => byId(c.from) && byId(c.from).initial === 1);
    const musicGain = nodes ? wrap(nodes.musicGain, 'music') : (musicLink ? byId(musicLink.from) : null);
    const sfxGain = nodes ? wrap(nodes.sfxGain, 'sfx') : (sfxLink ? byId(sfxLink.from) : null);
    const musicAnalyser = nodes ? nodes.musicAnalyser : (p.analyser || null);
    const busGain = null;
    const mn = window.__glassHitSoundApi.manager;
    const orig = mn.playHitSound.bind(mn);
    mn.playHitSound = function (result, noteType, options) {
      window.__MIX.entry.push({
        result, noteType,
        slotOptions: options || null,
        ctxTime: mn.context.currentTime,
        ctxState: mn.context.state,
      });
      return orig(result, noteType, options);
    };
    window.__MIX_NODES = { musicGain, sfxGain, busGain, musicAnalyser };
    // 用持续 220Hz 信号模拟背景音乐，保证峰值对比在探针里可复现。
    if (musicGain) {
      const osc = mn.context.createOscillator();
      const inject = mn.context.createGain();
      osc.frequency.value = 220;
      inject.gain.value = 0.7;
      osc.connect(inject);
      inject.connect(musicGain.node);
      osc.start();
      window.__MIX_MUSIC_OSC = { osc, inject };
    }
    window.__MIX_SFX_ANALYSER = (() => {
      if (nodes && nodes.sfxAnalyser) return nodes.sfxAnalyser;
      const target = (sfxGain && sfxGain.node) || null;
      if (!target) return null;
      const an = mn.context.createAnalyser();
      an.fftSize = 2048;
      target.connect(an);
      return an;
    })();
    return {
      state: mn.context.state,
      music: musicGain ? { id: musicGain.id, gain: musicGain.node.gain.value } : null,
      sfx: sfxGain ? { id: sfxGain.id, gain: sfxGain.node.gain.value } : null,
      bus: busGain ? { id: busGain.id, gain: busGain.node.gain.value } : null,
      musicAnalyser: !!musicAnalyser,
      sfxAnalyser: !!window.__MIX_SFX_ANALYSER,
      defaultInfo: mn.getDefaultSoundInfo ? mn.getDefaultSoundInfo() : null,
      mixSnapshot: p.getMixSnapshot ? p.getMixSnapshot() : null,
      managerStatus: mn.getMixStatus ? mn.getMixStatus() : null,
      gainCount: gains.length,
      playerProps: Object.keys(p || {}).map((k) => {
        const v = p[k];
        return { key: k, ctor: v && v.constructor ? v.constructor.name : typeof v };
      }).filter((x) => /Gain|Analyser|Compressor|Biquad|Audio/.test(x.ctor)),
      playerGainProps: Object.keys(p || {}).filter((k) => {
        const v = p[k];
        return !!v && typeof v === 'object' && v.constructor && v.constructor.name === 'GainNode';
      }).map((k) => ({ key: k, value: Number(p[k].gain.value.toFixed(3)) })),
      destLinks: destLinks.map((c) => ({ from: c.from, initial: c.fromInitial })),
    };
  })()`);
  report.detail.setup = setup;
  check('AudioContext.state 为 running', setup.state === 'running', setup.state);
  check('音乐与音效分别连接 destination',
    !!setup.music && !!setup.sfx && setup.musicAnalyser &&
    (setup.mixSnapshot
      ? setup.mixSnapshot.connected.finalToDestination &&
        setup.mixSnapshot.connected.musicToAnalyser && setup.mixSnapshot.connected.sfxToAnalyser
      : setup.destLinks.length >= 1),
    { music: setup.music, sfx: setup.sfx, mix: setup.mixSnapshot, destLinks: setup.destLinks });
  check('存在独立音效分析器', setup.musicAnalyser && setup.sfxAnalyser,
    { music: setup.musicAnalyser, sfx: setup.sfxAnalyser });

  const compare = await cdp.eval(`(async () => {
    const m = window.__glassHitSoundApi.manager;
    const r = window.__MIX_API.renderer;
    const before = { entry: window.__MIX.entry.length, starts: window.__MIX.starts.length };
    // 先量未闪避的音乐基线，再量命中音峰值，避免闪避把音乐读数压低。
    const musicPeakDefault = await window.__MIX_PEAK(window.__MIX_NODES.musicAnalyser, 80);
    m.playHitSound('perfect', 'tap');
    const defaultPeak = await window.__MIX_PEAK(window.__MIX_SFX_ANALYSER, 120);
    await new Promise((r) => setTimeout(r, 260));
    const mid = { entry: window.__MIX.entry.length, starts: window.__MIX.starts.length };
    const toneInfo = m.setDiagnosticTone(true);
    const musicPeakTone = await window.__MIX_PEAK(window.__MIX_NODES.musicAnalyser, 80);
    m.playHitSound('perfect', 'tap');
    const tonePeak = await window.__MIX_PEAK(window.__MIX_SFX_ANALYSER, 120);
    await new Promise((r) => setTimeout(r, 260));
    m.setDiagnosticTone(false);
    return {
      entry: window.__MIX.entry.slice(before.entry),
      toneEntry: window.__MIX.entry.slice(mid.entry),
      starts: window.__MIX.starts.slice(before.starts),
      toneStarts: window.__MIX.starts.slice(mid.starts),
      defaultPeak, tonePeak, musicPeakDefault, musicPeakTone, toneInfo,
      stats: m.getStats(),
      defaultInfo: m.getDefaultSoundInfo ? m.getDefaultSoundInfo() : null,
    };
  })()`, true);
  report.detail.compare = compare;
  check('playHitSound 入口记录 result / noteType / slot / ctxTime',
    compare.entry.length >= 1 && compare.entry[0].result === 'perfect' &&
    compare.entry[0].noteType === 'tap' && Number.isFinite(compare.entry[0].ctxTime), compare.entry);
  check('source.start 前后均有记录',
    compare.starts.length >= 1 && compare.starts[0].phase === 'after' &&
    typeof compare.starts[0].buffer === 'boolean', compare.starts);
  check('默认音资源状态可读',
    !!compare.defaultInfo && ('status' in compare.defaultInfo || 'loaded' in compare.defaultInfo), compare.defaultInfo);
  const db = (a, b) => a > 0 && b > 0 ? 20 * Math.log10(a / b) : null;
  report.detail.mixDb = {
    defaultVsMusic: db(compare.defaultPeak, compare.musicPeakDefault),
    toneVsMusic: db(compare.tonePeak, compare.musicPeakTone),
  };
  check('测试音替代默认音后仍可触发', compare.toneStarts.length >= 1, compare.toneStarts);
  check('打击音峰值高于背景音乐至少 6dB',
    (report.detail.mixDb.defaultVsMusic ?? -99) >= 6 && (report.detail.mixDb.toneVsMusic ?? -99) >= 6,
    report.detail.mixDb);

  const burst = await cdp.eval(`(async () => {
    const m = window.__glassHitSoundApi.manager;
    const r = window.__MIX_API.renderer;
    await m.resumeAudio();
    await new Promise((r) => setTimeout(r, 250));
    const beforeStarts = window.__MIX.starts.length;
    const beforeStats = m.getStats();
    for (let i = 0; i < 10; i++) {
      r.onResult({ result: 'perfect', note: { id: 'mix-' + i, type: 'tap', lane: i % 6, time: 1 + i * 0.03 }, delta: 0 });
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 60));
    const after = m.getStats();
    return {
      starts: window.__MIX.starts.length - beforeStarts,
      osc: window.__MIX.oscStarts.length,
      played: after.played - beforeStats.played,
      skipped: after.skippedByPolyphony - beforeStats.skippedByPolyphony,
      degraded: typeof after.degradedByPolyphony === 'number' ? after.degradedByPolyphony : null,
      entry: window.__MIX.entry.length,
      errors: window.__MIX.errors.slice(),
    };
  })()`, true);
  report.detail.burst = burst;
  check('10 连击不丢音', burst.starts >= 10 && burst.skipped === 0, burst);

  const suspended = await cdp.eval(`(async () => {
    const m = window.__glassHitSoundApi.manager;
    await m.context.suspend();
    const beforeState = m.context.state;
    const originalResume = m.context.resume.bind(m.context);
    // 强制让 resume 失败，验证告警路径，而不是依赖浏览器策略偶然拒绝。
    m.context.resume = async () => { throw new Error('forced-resume-failure'); };
    const before = window.__MIX.warns.length;
    const beforeStarts = window.__MIX.starts.length;
    m.playHitSound('perfect', 'tap');
    await new Promise((r) => setTimeout(r, 60));
    const warns = window.__MIX.warns.slice(before);
    const starts = window.__MIX.starts.slice(beforeStarts);
    await m.resumeAudio();
    const manualWarns = window.__MIX.warns.slice(before);
    m.context.resume = originalResume;
    try { await m.context.resume(); } catch {}
    return { beforeState, state: m.context.state, warns, manualWarns, starts };
  })()`, true);
  report.detail.suspended = suspended;
  check('suspended 时 resume 失败会告警而不静默', suspended.warns.length > 0, suspended);

  const finalSnapshot = await cdp.eval(`(() => {
    const p = window.__MIX_API.player;
    const m = window.__glassHitSoundApi.manager;
    return {
      state: m.context.state,
      mix: p.getMixSnapshot ? p.getMixSnapshot() : null,
      status: m.getMixStatus ? m.getMixStatus() : null,
      trace: window.__HITSOUND_TRACE ? window.__HITSOUND_TRACE.slice(-20) : [],
    };
  })()`);
  report.detail.finalSnapshot = finalSnapshot;
  check('混音快照可读', !!finalSnapshot.mix || !!setup.music, finalSnapshot.mix || setup.music);

  if (args.soak) {
    const durationMs = Number(args.duration || 60000);
    const soak = await cdp.eval(`(async () => {
      const m = window.__glassHitSoundApi.manager;
      const r = window.__MIX_API.renderer;
      await m.resumeAudio();
      const before = m.getStats();
      const t0 = Date.now();
      let ticks = 0;
      while (Date.now() - t0 < ${durationMs}) {
        r.onResult({ result: 'perfect', note: { id: 'soak-' + ticks, type: 'tap', lane: ticks % 6, time: ticks * 0.08 }, delta: 0 });
        ticks++;
        await new Promise((r) => setTimeout(r, 80));
      }
      const after = m.getStats();
      const p = window.__MIX_API.player;
      return {
        ticks, elapsedMs: Date.now() - t0,
        played: after.played - before.played,
        skipped: after.skippedByPolyphony - before.skippedByPolyphony,
        degraded: after.degradedByPolyphony - before.degradedByPolyphony,
        maxActive: Math.max(after.activeTotal, before.activeTotal),
        state: m.context.state,
        errors: window.__MIX.errors.slice(),
        mix: p.getMixSnapshot ? p.getMixSnapshot() : null,
      };
    })()`, true);
    report.detail.soak = soak;
    check(`${Math.round(durationMs / 1000)} 秒移动端连续命中无漏播`,
      soak.skipped === 0 && soak.played >= soak.ticks && soak.errors.length === 0 &&
      soak.state === 'running' && soak.maxActive <= 16, soak);
  }
} catch (error) {
  report.passed = false;
  report.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  report.passed = report.passed ?? Object.values(report.checks).every(Boolean);
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  ws.close();
  child.kill();
}

console.log(JSON.stringify({
  label, checks: report.checks, mixDb: report.detail.mixDb,
  setup: report.setup || report.detail.setup,
  burst: report.detail.burst, error: report.error,
}, null, 2));
console.log(report.passed ? '✅ 混音/调度探针通过' : '❌ 混音/调度探针失败');
