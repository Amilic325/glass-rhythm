/**
 * Rank 运行时探针：特殊 Rank 优先、准确率分档兜底、结算 DOM、记录一致性。
 * 覆盖八个验收场景 + 最佳成绩 Rank 优先 + 旧记录不参与重算。
 *
 * Usage:
 *   node tests/rank/probe.mjs --file=<abs html> --out=<json>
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
const outPath = resolve(String(args.out || 'tests/rank/report.json'));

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

const CASES = [
  {
    name: 'allPerfect',
    input: { total: 10, counts: { perfect: 10, great: 0, good: 0, miss: 0 }, maxCombo: 10 },
    rank: 'SSS', reason: 'SSS: Perfect Combo', pc: true, fc: true,
    detail: '准确率 100.0% · 最大连击 10/10', tag: 'Perfect Combo',
  },
  {
    name: 'fullComboWithGreatGood',
    input: { total: 10, counts: { perfect: 8, great: 1, good: 1, miss: 0 }, maxCombo: 10 },
    rank: 'SS', reason: 'SS: Full Combo', pc: false, fc: true,
    detail: '准确率 93.0% · 最大连击 10/10', tag: 'Full Combo',
  },
  {
    name: 'accuracy96WithMiss',
    input: { total: 100, counts: { perfect: 94, great: 4, good: 1, miss: 1 }, accuracy: 0.96, maxCombo: 20 },
    rank: 'S', reason: 'S: accuracy 96.0%', pc: false, fc: false,
    detail: '准确率 96.0% · 最大连击 20/100', tag: '',
  },
  {
    name: 'accuracy92NoMiss',
    input: { total: 100, counts: { perfect: 90, great: 10, good: 0, miss: 0 }, accuracy: 0.92, maxCombo: 100 },
    rank: 'SS', reason: 'SS: Full Combo', pc: false, fc: true,
    detail: '准确率 92.0% · 最大连击 100/100', tag: 'Full Combo',
  },
  {
    name: 'accuracy85WithBreak',
    input: { total: 100, counts: { perfect: 80, great: 10, good: 10, miss: 0 }, accuracy: 0.85, comboBroke: true, maxCombo: 30 },
    rank: 'B', reason: 'B: accuracy 85.0%', pc: false, fc: false,
    detail: '准确率 85.0% · 最大连击 30/100', tag: '',
  },
  {
    name: 'noNotes',
    input: { total: 0, counts: { perfect: 0, great: 0, good: 0, miss: 0 } },
    rank: 'NONE', reason: '无有效 note', pc: false, fc: false,
    detail: '准确率 0.0% · 最大连击 0/0', tag: '',
  },
  {
    name: 'tailFailPerfects',
    input: {
      total: 10, counts: { perfect: 10, great: 0, good: 0, miss: 1 }, accuracy: 0.95,
      tailMisses: 1, tailHits: 0, holdHeads: 1, holdMode: 'with-tail', maxCombo: 10,
    },
    rank: 'S', reason: 'S: accuracy 95.0%', pc: false, fc: false,
    detail: '准确率 95.0% · 最大连击 10/10', tag: '',
  },
  {
    name: 'tailAllComplete',
    input: {
      total: 10, counts: { perfect: 10, great: 0, good: 0, miss: 0 },
      tailHits: 2, holdHeads: 2, holdMode: 'with-tail', maxCombo: 10,
    },
    rank: 'SSS', reason: 'SSS: Perfect Combo', pc: true, fc: true,
    detail: '准确率 100.0% · 最大连击 10/10', tag: 'Perfect Combo',
  },
];

async function runScenarios() {
  const api = window.__glassRankApi;
  const out = {};
  for (const item of window.__rankCases) {
    api.reset();
    const result = api.calculate(item.input);
    api.show(item.input);
    const ui = api.ui();
    api.reset();
    out[item.name] = { result, ui };
  }
  api.reset();
  return out;
}

async function checkRecords() {
  const api = window.__glassRankApi;
  api.clearRecords();
  const stored = [];
  for (const item of window.__rankCases) {
    const result = api.record(item.input, `rank-${item.name}`);
    const record = api.records(`rank-${item.name}`)[0];
    stored.push({
      name: item.name, result,
      record: record && {
        rank: record.rank, accuracy: record.accuracy, rankReason: record.rankReason,
        perfectCombo: record.perfectCombo, fullCombo: record.fullCombo,
        maxCombo: record.maxCombo, counts: record.counts, totalNotes: record.totalNotes,
      },
    });
  }
  // 同 Rank 先比准确率；跨 Rank 时高优先级胜出（即使准确率更低）
  api.record(window.__rankCases[0].input, 'rank-priority');
  api.record({
    total: 10, counts: { perfect: 0, great: 10, good: 0, miss: 0 }, accuracy: 0.8,
    comboBroke: true, maxCombo: 4,
  }, 'rank-priority');
  const best = api.best('rank-priority');
  // 旧记录不应影响重新计算：先算，再写入不同 Rank 记录，再算
  const before = api.calculate(window.__rankCases[2].input);
  api.record({ total: 1, counts: { perfect: 0, great: 0, good: 0, miss: 1 }, accuracy: 0 }, 'rank-stale');
  const after = api.calculate(window.__rankCases[2].input);
  return { stored, best, replay: { before: before.rank, after: after.rank } };
}

const profile = mkdtempSync(join(tmpdir(), 'gr-rank-'));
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
  await cdp.evaluate(`(() => { window.__rankCases = ${JSON.stringify(CASES)}; return true; })()`);

  const version = await cdp.evaluate('window.__GR_RANK_VERSION ?? null');
  const config = await cdp.evaluate('window.__glassRankApi.config()');
  const scenarios = await cdp.evaluate(`(${runScenarios.toString()})()`, true);
  const records = await cdp.evaluate(`(${checkRecords.toString()})()`, true);

  const checks = { version: version === 93 };
  for (const item of CASES) {
    const s = scenarios[item.name];
    checks[item.name] = !!s &&
      s.result.rank === item.rank && s.result.reason === item.reason &&
      s.result.perfectCombo === item.pc && s.result.fullCombo === item.fc &&
      s.ui.grade === (item.rank === 'NONE' ? '无有效 note' : item.rank) &&
      s.ui.detail === item.detail && s.ui.tag === item.tag &&
      s.ui.tagHidden === (item.tag === '') && s.ui.reason === item.reason &&
      s.ui.counts === `P ${item.input.counts.perfect} · GR ${item.input.counts.great} · G ${item.input.counts.good} · M ${item.input.counts.miss}` &&
      s.ui.revealed === true;
  }
  checks.config = config.weights.perfect === 1 && config.weights.great === 0.8 &&
    config.weights.good === 0.5 && config.tiers.S === 0.95 && config.tiers.A === 0.9 &&
    config.tiers.B === 0.8 && config.tiers.C === 0.7 &&
    config.priority.join(',') === 'SSS,SS,S,A,B,C,D,NONE';
  checks.recordsConsistent = records.stored.every((entry, i) => {
    const item = CASES[i];
    const r = entry.record;
    return !!r &&
      r.rank === item.rank &&
      r.rankReason === item.reason &&
      r.perfectCombo === item.pc &&
      r.fullCombo === item.fc &&
      r.maxCombo === Math.max(0, Math.round(item.input.maxCombo ?? 0)) &&
      r.totalNotes === item.input.total &&
      JSON.stringify(r.counts) === JSON.stringify(item.input.counts);
  });
  checks.bestRankFirst = records.best !== null && records.best.rank === 'SSS' &&
    Math.abs(records.best.accuracy - 1) < 1e-9;
  checks.staleRecordIgnored = records.replay.before === 'S' && records.replay.after === 'S';

  const report = { file: args.file, version, config, scenarios, records, checks, ok: Object.values(checks).every(Boolean) };
  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ok: report.ok, checks, file: outPath }, null, 2));
  if (!report.ok) process.exitCode = 1;
} finally {
  if (ws) ws.close();
  if (child) child.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* keep temp dir */ }
}
