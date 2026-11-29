/**
 * 把 dist/ 构建产物 + 测试音频打包成一个 standalone.html。
 * 双击即可在浏览器打开：无服务器、无 npm、无外部资源请求。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(root, 'dist');

let html = readFileSync(join(distDir, 'index.html'), 'utf8');

const cssTag = html.match(/<link[^>]+href="([^"]+\.css)"[^>]*>/);
const jsTag = html.match(/<script[^>]+src="([^"]+\.js)"[^>]*><\/script>/);
if (!cssTag || !jsTag) throw new Error('未找到 dist 中的 CSS/JS 资源，请先运行 npm run build');

// Vite base 可能是 './' 或 '/glass-rhythm/'；dist 内的实际文件路径不带 base 前缀。
const toDistPath = (ref) => join(distDir, ref.replace(/^\.\//, '').replace(/^.*?(?=assets\/)/, ''));
const css = readFileSync(toDistPath(cssTag[1]), 'utf8');
const js = readFileSync(toDistPath(jsTag[1]), 'utf8');
const wavBase64 = readFileSync(join(root, 'public', 'test-beat-120bpm.wav')).toString('base64');
// 新默认 Tap 音作为静态资源随构建内联；源码不硬编码 base64，浏览器端按全局注入或 fetch 加载。
const tapBase64 = readFileSync(join(root, 'public', 'sounds', 'tap-default.wav')).toString('base64');

// 用函数式 replacer：minified JS 里可能出现 $& / $' 等片段，
// 直接传字符串会被 String.replace 当作替换模式，导致脚本标签被错误地重新插入。
html = html.replace(cssTag[0], () => `<style>\n${css}\n</style>`);
html = html.replace(
  jsTag[0],
  () => `<script>window.__TEST_AUDIO_BASE64__="${wavBase64}";window.__DEFAULT_TAP_SOUND_BASE64__="${tapBase64}";</script>\n  <script type="module">\n${js}\n</script>`,
);

const output = join(root, 'standalone.html');
writeFileSync(output, html, 'utf8');
console.log(`已生成 ${output} · ${(Buffer.byteLength(html) / 1024 / 1024).toFixed(2)} MB · 可直接双击打开`);
