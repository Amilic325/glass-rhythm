/**
 * 判定优先级运行时探针：设置面板是唯一来源，难度只提供推荐值。
 * 覆盖 Expert + 宽松、Master + 自定义、切难度保留手动值、未手动时跟随推荐、旧谱 / 新谱 meta。
 *
 * Usage:
 *   node tests/judge/probe.mjs --file=<abs html> --out=<json>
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
const outPath = resolve(String(args.out || 'tests/judge/report.json'));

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
}

async function setupPage() {
  const bytes = window.__glassMakeTestAudio && window.__glassMakeTestAudio();
  if (!bytes) return { error: 'no test audio generator' };
  const repeat = 4;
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
  dt.items.add(new File([out], 'judge-probe.wav', { type: 'audio/wav' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 500));
  await window.__glassApi.generate();
  const api = window.__glassJudgeApi;
  return {
    version: window.__GR_JUDGE_VERSION ?? null,
    generatedNotes: window.__glassApi.getChart()?.notes.length ?? 0,
    initial: api ? api.config() : null,
  };
}

async function judgeScenario(cfg) {
  const api = window.__glassJudgeApi;
  api.setDifficulty(cfg.difficulty);
  const afterDifficulty = api.config();
  if (cfg.preset === 'custom') api.setCustom(cfg.windows);
  else api.setPreset(cfg.preset, cfg.windows);
  const config = api.config();
  const results = [40, 50, 51, 90, 91, 130, 131].map((ms) => [ms, api.classify(ms)]);
  await window.__glassApi.generate();
  return {
    afterDifficulty,
    config,
    rendererWindow: api.rendererWindow(),
    classify: results,
    chartMeta: api.chartMeta(),
    debugLog: api.debugLog(),
    stored: api.stored(),
    ui: {
      select: document.getElementById('difficulty').value,
      customRowHidden: document.getElementById('customJudgeRow').hidden,
      hint: document.getElementById('judgePresetHint').textContent,
      effective: document.getElementById('judgeWindowValue').textContent,
    },
  };
}

async function checkUi() {
  const judgeOptions = [...document.querySelectorAll('#difficulty option')]
    .filter((o) => !o.hidden).map((o) => o.value);
  const difficulties = [...document.querySelectorAll('[data-chart-difficulty]')].map((b) => b.dataset.chartDifficulty);
  const genJudge = [...document.querySelectorAll('[data-gen-judge], [data-gr-judge]')]
    .map((b) => b.dataset.genJudge || b.dataset.grJudge);
  const disabled = [...document.querySelectorAll('#difficulty option, [data-gen-judge], [data-gr-judge]')]
    .filter((el) => el.disabled).length;
  const before = document.getElementById('customJudgeRow').hidden;
  const select = document.getElementById('difficulty');
  select.value = 'custom';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  const after = document.getElementById('customJudgeRow').hidden;
  select.value = 'strict';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  return { judgeOptions, difficulties, genJudge, disabled, before, after };
}

async function dropChart(withWindows) {
  const api = window.__glassJudgeApi;
  const chart = window.__glassApi.getChart();
  const meta = {
    title: 'judge-probe-chart', bpm: chart.bpm, offset: 0, difficulty: 'master',
    fingerMode: 'multi-finger', createdAt: new Date().toISOString(), source: 'auto',
    laneCount: chart.config.laneCount, holdMode: 'no-tail', tailWindowMs: 80,
  };
  if (withWindows) {
    meta.judgePreset = 'custom';
    meta.judgeWindows = { perfect: 50, great: 90, good: 130 };
  } else {
    meta.judgePreset = 'strict'; // 旧谱只有 preset、没有 windows
  }
  const file = {
    version: 2,
    meta,
    // 只保留 Tap / Hold，避免探针构造的单成员 Chord 触发谱面结构校验。
    notes: chart.notes.filter((note) => note.type !== 'chord').map((note) => note.type === 'hold'
      ? { id: note.id, time: note.time, lane: note.lane, type: 'hold', duration: note.duration }
      : { id: note.id, time: note.time, lane: note.lane, type: 'tap' }),
  };
  const dt = new DataTransfer();
  dt.items.add(new File([JSON.stringify(file)], 'judge-probe.json', { type: 'application/json' }));
  window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
  await new Promise((r) => setTimeout(r, 600));
  return {
    config: api.config(),
    detectionNote: document.getElementById('detectionNote').textContent,
  };
}

const profile = mkdtempSync(join(tmpdir(), 'gr-judge-'));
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
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.__GR_PROBE_EXPOSE=true;',
  });
  const fileUrl = pathToFileURL(resolve(String(args.file))).href;
  await cdp.send('Page.navigate', { url: fileUrl });
  await sleep(2500);

  const setup = await cdp.evaluate(`(${setupPage.toString()})()`, true);
  if (!setup.generatedNotes) throw new Error('setup failed: ' + JSON.stringify(setup));

  const scenarios = {
    expertLenient: await cdp.evaluate(`(${judgeScenario.toString()})(${JSON.stringify({
      difficulty: 'expert', preset: 'lenient',
    })})`, true),
    masterCustom: await cdp.evaluate(`(${judgeScenario.toString()})(${JSON.stringify({
      difficulty: 'master', preset: 'custom', windows: { perfect: 50, great: 90, good: 130 },
    })})`, true),
  };
  // 手动判定后切难度：不能被推荐覆盖
  const afterSwitch = await cdp.evaluate(`(() => {
    const api = window.__glassJudgeApi;
    const easy = api.setDifficulty('easy');
    const hard = api.setDifficulty('hard');
    return { easy, hard, hint: document.getElementById('judgePresetHint').textContent };
  })()`, true);
  // 旧谱无 judgeWindows → 当前面板值；新谱有 judgeWindows → 谱面值复现
  const oldChart = await cdp.evaluate(`(${dropChart.toString()})(false)`, true);
  const newChart = await cdp.evaluate(`(${dropChart.toString()})(true)`, true);
  const ui = await cdp.evaluate(`(${checkUi.toString()})()`, true);

  // 清除手动标记后刷新：难度切换应只自动填入推荐值
  await cdp.evaluate(`(() => {
    localStorage.removeItem('rhythm.judgePreset');
    localStorage.removeItem('rhythm.judgeWindows');
    localStorage.removeItem('rhythm.judgeManuallySet');
    localStorage.removeItem('rhythm.genSettings');
    location.reload();
    return true;
  })()`, true);
  await sleep(2200);
  const followRecommendation = await cdp.evaluate(`(() => {
    const api = window.__glassJudgeApi;
    const expert = api.setDifficulty('expert');
    const easy = api.setDifficulty('easy');
    const master = api.setDifficulty('master');
    return { initial: api.config(), expert, easy, master };
  })()`, true);

  const el = scenarios.expertLenient;
  const mc = scenarios.masterCustom;
  const checks = {
    version: setup.version === 91,
    expertLenientApplied: el.config.preset === 'lenient' && el.config.recommended === 'strict' &&
      el.config.effective.perfect === 55 && el.rendererWindow.perfect === 0.055 &&
      el.classify.find(([ms]) => ms === 50)?.[1] === 'perfect' &&
      el.chartMeta.judgePreset === 'lenient' && el.chartMeta.judgeWindows?.good === 140,
    masterCustomApplied: mc.config.preset === 'custom' && mc.config.effective.good === 130 &&
      mc.rendererWindow.good === 0.13 &&
      mc.classify.find(([ms]) => ms === 130)?.[1] === 'good' &&
      mc.classify.find(([ms]) => ms === 131)?.[1] === 'miss' &&
      mc.chartMeta.judgeWindows?.perfect === 50 &&
      mc.debugLog.some((line) => line.includes('判定被用户覆盖')),
    manualNotOverridden: afterSwitch.easy.preset === 'custom' &&
      afterSwitch.easy.effective.good === 130 && afterSwitch.hard.preset === 'custom' &&
      afterSwitch.hint.includes('手动设置') && afterSwitch.hint.includes('推荐'),
    oldChartUsesPanel: oldChart.detectionNote.includes('已使用当前判定设置'),
    newChartUsesMeta: newChart.config.preset === 'custom' &&
      newChart.config.effective.good === 130 &&
      newChart.detectionNote.includes('已使用谱面自带判定设置'),
    uiVisible: ui.judgeOptions.join(',') === 'lenient,standard,strict,custom' &&
      ui.genJudge.join(',') === 'lenient,standard,strict,custom' &&
      ui.difficulties.length === 5 && ui.disabled === 0 && ui.after === false,
    recommendationFollow: followRecommendation.expert.preset === 'strict' &&
      followRecommendation.easy.preset === 'lenient' &&
      followRecommendation.master.preset === 'strict' &&
      followRecommendation.master.effective.good === 95,
    persisted: el.stored.preset === 'lenient' && mc.stored.preset === 'custom' &&
      mc.stored.manual === 'true' && JSON.parse(mc.stored.windows).good === 130,
  };
  const report = {
    setup, scenarios, afterSwitch, oldChart, newChart, ui, followRecommendation,
    checks, ok: Object.values(checks).every(Boolean),
  };
  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ok: report.ok, checks, file: outPath }, null, 2));
  if (!report.ok) process.exitCode = 1;
} finally {
  if (ws) ws.close();
  if (child) child.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* keep temp dir */ }
}
