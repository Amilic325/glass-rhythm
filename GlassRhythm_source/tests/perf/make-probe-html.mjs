/**
 * Build a performance-probe HTML from any standalone build.
 * Injects the deterministic test-audio generator and the probe-expose flag.
 * Usage: node tests/perf/make-probe-html.mjs <source.html> <out.html>
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const projectDir = resolve(scriptDir, '../..');
const [src, out] = process.argv.slice(2);
if (!src || !out) throw new Error('usage: make-probe-html.mjs <source.html> <out.html>');

let html = readFileSync(resolve(projectDir, src), 'utf8');
const baseline = readFileSync(
  resolve(projectDir, 'tests/_perf_baseline/standalone.html'), 'utf8',
);
const marker = 'window.__glassMakeTestAudio=function(){';
const begin = baseline.indexOf(marker);
if (begin < 0) throw new Error('test audio generator not found in baseline');
const scriptOpen = baseline.lastIndexOf('<script', begin);
const scriptClose = baseline.indexOf('</script>', begin) + '</script>'.length;
const generatorScript = baseline.slice(scriptOpen, scriptClose);
// 探针旗标必须在游戏模块执行前置位；放在 audio generator 之后、模块之前。
const inject = generatorScript + '\n<script>window.__GR_PROBE_EXPOSE=true;</script>';
const headClose = html.indexOf('</head>');
if (headClose < 0) throw new Error('no </head> in source html');
html = html.slice(0, headClose) + inject + '\n' + html.slice(headClose);
const outputPath = resolve(projectDir, out);
mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, html);
console.log(`wrote ${out} (${html.length} chars)`);
