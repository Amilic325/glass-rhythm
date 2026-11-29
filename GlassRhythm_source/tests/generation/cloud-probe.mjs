/**
 * 云端页面生成调度探针：在真实 standalone.html 上触发生成，读取
 * chart.stats.sections.scheduling / breakdown / 分段空白等指标。
 * 用法：node tests/generation/cloud-probe.mjs --file=<abs html> [--out=<json>]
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
const outPath = resolve(String(args.out || 'tests/generation/cloud_report.json'));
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

const profile = mkdtempSync(join(tmpdir(), 'gr-gen-cloud-'));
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
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Page.navigate', { url: pathToFileURL(resolve(args.file)).href });
for (let i = 0; i < 100; i++) {
  const ready = await cdp.eval('Boolean(window.__glassApi && window.__GlassDifficultyV2 && window.__glassMakeTestAudio)');
  if (ready) break;
  await sleep(100);
}

if (args['ui-only']) {
  const ui = await cdp.eval(`({
    densityVersion: window.__GR_DENSITY_VERSION,
    sectionVersion: window.__GR_SECTION_VERSION,
    toggle: {
      api: Boolean(window.__glassDensityApi && window.__glassDensityApi.setEnabled),
      checkbox: Boolean(document.getElementById('genStrengthCorrection')),
    },
    config: window.__glassDensityApi ? window.__glassDensityApi.config : null,
  })`);
  const uiChecks = {
    密度版本标记: ui.densityVersion === 66,
    强度开关存在: ui.toggle.api && ui.toggle.checkbox,
    权重配置存在: Boolean(ui.config && ui.config.weights && ui.config.weights.rmsPercentile === 0.3),
  };
  const uiReport = { file: args.file, ui, checks: uiChecks,
    passed: Object.values(uiChecks).every(Boolean) };
  writeFileSync(outPath, `${JSON.stringify(uiReport, null, 2)}\n`);
  console.log(JSON.stringify(ui));
  console.log(uiReport.passed ? '✅ 密度 UI 探针通过' : '❌ 密度 UI 探针失败', uiChecks);
  child.kill();
  process.exit(uiReport.passed ? 0 : 1);
}

const result = await cdp.eval(`(async () => {
  const bytes = window.__glassMakeTestAudio();
  const input = document.getElementById('audioInput');
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], 'gen.wav', { type: 'audio/wav' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise(r => setTimeout(r, 400));
  await window.__glassApi.generate();
  const chart = window.__glassApi.getChart();
  const stats = chart && chart.stats;
  const sections = stats && stats.sections;
  // Master 档 UI 与生成链路：确认五档设置面板可选，且能实际产出 250～310 NPM 谱面
  const masterButtons = document.querySelectorAll('[data-gr-chart="master"]').length;
  const mainMasterButton = document.querySelectorAll('[data-chart-difficulty="master"]').length;
  if (window.__glassGenApi && masterButtons > 0) {
    window.__glassGenApi.generateWithSettings({
      laneCount: 6, fingerMode: 'multi', difficulty: 'master', judgePreset: 'expert',
    });
    for (let i = 0; i < 120; i++) {
      const c = window.__glassApi.getChart();
      if (c && c.stats && c.stats.npm && c.stats.npm.difficulty === 'master') break;
      await new Promise(r => setTimeout(r, 100));
    }
  }
  const masterChart = window.__glassApi.getChart();
  const masterNpm = masterChart && masterChart.stats && masterChart.stats.npm;
  const masterStats = masterChart && masterChart.stats && masterChart.stats.master;
  const masterRules = window.__GlassDifficultyV2 && window.__GlassDifficultyV2.MASTER_RULES;
  const api2 = window.__GlassDifficultyV2;
  const comboApi = api2 && api2.describeCombination;
  const combos = comboApi ? {
    expertTwo: comboApi({ laneCount: 6, fingerMode: 'two', difficulty: 'expert', judgePreset: 'standard' }),
    normalStandard: comboApi({ laneCount: 6, fingerMode: 'standard', difficulty: 'normal', judgePreset: 'standard' }),
    masterMulti: comboApi({ laneCount: 6, fingerMode: 'multi', difficulty: 'master', judgePreset: 'expert' }),
  } : null;
  // Expert + 双指：实际生成一次，确认后置步骤不会绕过指法闸门。
  let expertTwoStats = null;
  if (window.__glassGenApi && masterButtons > 0) {
    window.__glassGenApi.generateWithSettings({
      laneCount: 6, fingerMode: 'two', difficulty: 'expert', judgePreset: 'standard',
    });
    for (let i = 0; i < 120; i++) {
      const c = window.__glassApi.getChart();
      if (c && c.stats && c.stats.npm && c.stats.npm.difficulty === 'expert' &&
          c.config && c.config.fingerDifficulty === 'two') {
        expertTwoStats = c.stats.finger;
        break;
      }
      await new Promise(r => setTimeout(r, 100));
    }
  }
  // 双指提示只改 UI，不阻止选择，也本轮不重新生成谱面。
  window.__glassApi.applyChartDifficulty("master");
  window.__glassApi.applyFinger("two");
  const twoFingerHint = (document.getElementById("chartDifficultyHint")?.textContent || "") + " " +
    (document.getElementById("fingerHint")?.textContent || "") + " " +
    (document.getElementById("fingerComboHint")?.textContent || "");
  return {
    fingerComboVersion: window.__GR_FINGER_COMBO_VERSION,
    combos,
    capEasyMulti: api2 ? api2.capFingerDifficulty('multi', 'easy') : null,
    expertTwoStats: expertTwoStats ? {
      maxConcurrent: expertTwoStats.maxConcurrent,
      limit: expertTwoStats.limit,
      violations: expertTwoStats.violations,
      conflictCounts: expertTwoStats.conflictCounts,
      incompleteChords: expertTwoStats.incompleteChords,
    } : null,
    masterButtons, mainMasterButton, masterVersion: window.__GR_MASTER_VERSION,
    masterRules: masterRules ? {
      twoFingerNotice: masterRules.twoFingerNotice,
      triplePlusRatio: masterRules.triplePlusRatio,
      quadPlusMin: masterRules.quadPlusMin,
      maxChordsBySize: masterRules.maxChordsBySize,
      crossShapeSections: masterRules.crossShapeSections,
    } : null,
    masterStats: masterStats ? {
      triplePlusRatio: masterStats.triplePlusRatio,
      quadPlusGroups: masterStats.quadPlusGroups,
      quintGroups: masterStats.quintGroups,
      sextGroups: masterStats.sextGroups,
      highTierClimaxOnly: masterStats.highTierClimaxOnly,
      fullBarPairs: masterStats.fullBarPairs,
      gapSlots: masterStats.gapSlots,
      crossShapeBySection: masterStats.crossShapeBySection,
      warnings: masterStats.warnings,
    } : null,
    twoFingerHint,
    masterNpm: masterNpm && masterNpm.difficulty === 'master' ? {
      targetNpm: masterNpm.targetNpm, actualNpm: masterNpm.actualNpm,
      totalNotes: masterNpm.totalNotes, inRange: masterNpm.inRange,
      warnings: masterNpm.warnings,
    } : null,
    notes: chart ? chart.notes.length : 0,
    version: window.__GR_SECTION_VERSION,
    scheduling: sections ? sections.scheduling : null,
    breakdown: sections ? sections.breakdown.map((s) => ({
      label: s.label, candidates: s.candidates, scheduledKept: s.scheduledKept,
      scheduledDropped: s.scheduledDropped, downgraded: s.downgraded,
      deleted: s.deleted, finalNotes: s.finalNotes,
      highScoreDropRate: s.highScoreDropRate, avgCandidateScore: s.avgCandidateScore,
      candidateInsufficientBars: s.candidateInsufficientBars,
      expectedCandidates: s.expectedCandidates, lowConfidenceKept: s.lowConfidenceKept,
    })) : null,
    notesInSilence: sections ? sections.notesInSilence : -1,
    npm: stats && stats.npm ? {
      targetNpm: stats.npm.targetNpm, actualNpm: stats.npm.actualNpm,
      totalNotes: stats.npm.totalNotes, targetNotes: stats.npm.targetNotes,
      inRange: stats.npm.inRange, warnings: stats.npm.warnings,
      highScoreDropRate: stats.npm.highScoreDropRate,
      candidateInsufficientBars: stats.npm.candidateInsufficientBars,
      candidateAvgScoreBySection: stats.npm.candidateAvgScoreBySection,
    } : null,
    npmVersion: window.__GR_NPM_VERSION,
    recallVersion: window.__GR_RECALL_VERSION,
    analysisRecallVersion: window.__GR_RECALL_ANALYSIS_VERSION,
    analysisWeights: window.__GlassAnalysisV2 && window.__GlassAnalysisV2.ANALYSIS_CONFIG
      ? window.__GlassAnalysisV2.ANALYSIS_CONFIG.weights : null,
    dedupeWindowMs: window.__GlassAnalysisV2 && window.__GlassAnalysisV2.ANALYSIS_CONFIG
      ? window.__GlassAnalysisV2.ANALYSIS_CONFIG.dedupeWindowMs : null,
    npmConfig: window.__GlassDifficultyV2 && window.__GlassDifficultyV2.NPM_CONFIG || null,
    densityVersion: window.__GR_DENSITY_VERSION,
    barDensity: sections ? sections.barDensity.map((b) => ({
      bar: b.bar, label: b.label, strength: Number(b.strength.toFixed(3)),
      range: b.range, baseTarget: b.baseTarget, target: b.target,
      retained: b.retained, actual: b.actual, adjustment: b.adjustment,
    })) : null,
    densityValidation: sections ? sections.densityValidation : null,
    curves: window.__glassDensityApi ? window.__glassDensityApi.formatCurves().slice(0, 400) : '',
    toggle: {
      api: Boolean(window.__glassDensityApi && window.__glassDensityApi.setEnabled),
      checkbox: Boolean(document.getElementById('genStrengthCorrection')),
    },
    holdPerfVersion: window.__GR_HOLD_PERF_VERSION || null,
    holdPerfCss: (() => {
      const probe = document.createElement('div');
      probe.className = 'note is-hold';
      probe.innerHTML = '<span class="hold-body"></span>';
      document.body.appendChild(probe);
      const body = probe.querySelector('.hold-body');
      const style = body ? getComputedStyle(body) : null;
      const out = {
        contain: getComputedStyle(probe).contain,
        bodyTop: style ? style.top : null,
        bodyTransform: style ? style.transform : null,
      };
      probe.remove();
      return out;
    })(),
  };
})()`, true);

const checks = {
  版本标记: result.version === 62,
  NPM版本标记: result.npmVersion === 76,
  NPM配置五档: Boolean(result.npmConfig && result.npmConfig.master && result.npmConfig.master.maxNpm === 310),
  密度版本标记: result.densityVersion === 66,
  调度统计存在: Boolean(result.scheduling && result.scheduling.histogram.length === 5),
  生成物量: result.notes > 0,
  实际NPM落在目标区间: Boolean(result.npm && result.npm.inRange &&
    result.npm.totalNotes === result.notes),
  Master按钮存在: result.masterButtons === 1 && result.mainMasterButton >= 1,
  Master实际NPM落在250到310: Boolean(result.masterNpm && result.masterNpm.inRange &&
    result.masterNpm.actualNpm >= 250 && result.masterNpm.actualNpm <= 310),
  Master版本标记: result.masterVersion === 77,
  Master规则配置: Boolean(result.masterRules &&
    result.masterRules.twoFingerNotice === 'Master 设计为多指谱面，双指可能无法完整游玩' &&
    result.masterRules.triplePlusRatio[0] === 0.4 &&
    result.masterRules.triplePlusRatio[1] === 0.6 &&
    result.masterRules.quadPlusMin === 5 &&
    result.masterRules.maxChordsBySize[4] === 8 &&
    result.masterRules.maxChordsBySize[5] === 4 &&
    result.masterRules.maxChordsBySize[6] === 1),
  Master多指与防乱统计: Boolean(result.masterStats &&
    (result.masterStats.triplePlusRatio >= 0.4 - 1e-9 &&
      result.masterStats.triplePlusRatio <= 0.6 + 1e-9 ||
      result.masterStats.warnings.some((line) => /三键及以上 Chord \d+\/\d+，低于 40%/.test(line))) &&
    result.masterStats.quadPlusGroups > 0 &&
    result.masterStats.quintGroups <= 4 && result.masterStats.sextGroups <= 1 &&
    result.masterStats.highTierClimaxOnly &&
    result.masterStats.fullBarPairs === 0 && result.masterStats.gapSlots > 0 &&
    result.masterStats.crossShapeBySection.verse === 0 &&
    result.masterStats.crossShapeBySection.outro === 0),
  Master短音频四键不足时明确告警: Boolean(result.masterStats &&
    (result.masterStats.quadPlusGroups >= 5 ||
      result.masterStats.warnings.some((line) => /四键及以上 Chord \d+ 次，低于 5 次硬下限/.test(line)))),
  Master双指提示存在: result.twoFingerHint.includes('Master 设计为多指谱面，双指可能无法完整游玩'),
  指法组合版本标记: result.fingerComboVersion === 79,
  难度不再收紧指法: result.capEasyMulti === 'multi',
  组合上限与NPM范围提示: Boolean(result.combos &&
    result.combos.expertTwo.maxConcurrent === 2 &&
    result.combos.normalStandard.maxConcurrent === 3 &&
    result.combos.masterMulti.maxConcurrent === 5 &&
    result.combos.expertTwo.npmRange === '180～220' &&
    result.combos.normalStandard.npmRange === '85～115' &&
    result.combos.masterMulti.npmRange === '250～310'),
  面板组合提示显示: result.twoFingerHint.includes('预计同时按键上限') &&
    result.twoFingerHint.includes('预计 NPM'),
  Expert双指不超2指: Boolean(result.expertTwoStats &&
    result.expertTwoStats.maxConcurrent <= 2 &&
    result.expertTwoStats.limit === 2 &&
    result.expertTwoStats.violations === 0 &&
    result.expertTwoStats.incompleteChords === 0),
  静音区无音符: result.notesInSilence === 0,
  分段统计存在: Array.isArray(result.breakdown) && result.breakdown.length > 0,
  逐小节强度与密度存在: Array.isArray(result.barDensity) && result.barDensity.length > 0 &&
    result.barDensity.every((b) => Number.isFinite(b.strength) && Number.isFinite(b.target)),
  四项密度校验通过: Boolean(result.densityValidation &&
    result.densityValidation.strongIntro && result.densityValidation.adjacentDelta &&
    result.densityValidation.highScoreDrop && result.densityValidation.baselineRespect),
  强度文本曲线存在: result.curves.includes('[DENSITY] strength'),
  强度修正开关存在: result.toggle.api && result.toggle.checkbox,
  采音召回版本标记: result.recallVersion === 81 && result.analysisRecallVersion === 81,
  新置信度权重生效: Boolean(result.analysisWeights &&
    result.analysisWeights.flux === 0.30 && result.analysisWeights.energyPercentile === 0.25 &&
    result.analysisWeights.lowImpact === 0.20 && result.analysisWeights.grid === 0.15 &&
    result.analysisWeights.strong === 0.10),
  '80毫秒去重窗口生效': result.dedupeWindowMs === 80,
  分段候选评分输出完整: Boolean(result.breakdown && result.breakdown.every((item) =>
    Number.isFinite(item.avgCandidateScore) && Number.isFinite(item.highScoreDropRate) &&
    Number.isFinite(item.candidateInsufficientBars))),
  '高分丢弃率不超过10%': Boolean(result.npm && result.npm.highScoreDropRate <= 0.1 + 1e-9),
  按住态性能版本标记: result.holdPerfVersion === 83,
  按住态长条走transform: Boolean(result.holdPerfCss &&
    result.holdPerfCss.contain.includes('layout') &&
    result.holdPerfCss.bodyTop === '0px' &&
    result.holdPerfCss.bodyTransform.startsWith('matrix')),
};
const report = { file: args.file, result, checks, passed: Object.values(checks).every(Boolean) };
writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ notes: result.notes, version: result.version, scheduling: result.scheduling }));
console.log(report.passed ? '✅ 云端生成调度探针通过' : '❌ 云端生成调度探针失败', checks);
child.kill();
process.exit(report.passed ? 0 : 1);
