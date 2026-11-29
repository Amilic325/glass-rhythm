/**
 * 生成一段完全自制、无版权的测试音频：120 BPM / 8 小节 / 16 秒 / 44.1kHz 单声道。
 * 鼓组由振荡器与确定性噪声合成：底鼓在每拍，军鼓在第 2/4 拍，踩镲在 8 分反拍，贝斯在小节头。
 * 输出：public/test-beat-120bpm.wav（可直接拖进 Demo，也用于 smoke test）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RATE = 44100;
const BPM = 120;
const BEAT = 60 / BPM;
const BAR = BEAT * 4;
const BARS = 8;
const DURATION = BAR * BARS;
const TOTAL = Math.floor(RATE * DURATION);
const samples = new Float32Array(TOTAL);

// 固定 seed 噪声，保证每次生成的音频字节完全一致
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = mulberry32(20261125);

function addKick(start, amplitude) {
  let phase = 0;
  const length = Math.floor(0.18 * RATE);
  for (let i = 0; i < length && start + i < TOTAL; i++) {
    const t = i / RATE;
    const freq = 125 - 80 * (t / 0.18); // 下滑音
    phase += (2 * Math.PI * freq) / RATE;
    const envelope = Math.exp(-t / 0.055);
    samples[start + i] += Math.sin(phase) * envelope * amplitude;
  }
}

function addSnare(start, amplitude) {
  let phase = 0;
  const length = Math.floor(0.16 * RATE);
  for (let i = 0; i < length && start + i < TOTAL; i++) {
    const t = i / RATE;
    phase += (2 * Math.PI * 185) / RATE;
    const envelope = Math.exp(-t / 0.045);
    const noise = random() * 2 - 1;
    samples[start + i] += (noise * 0.75 + Math.sin(phase) * 0.25) * envelope * amplitude;
  }
}

function addHat(start, amplitude) {
  let previous = 0;
  const length = Math.floor(0.055 * RATE);
  for (let i = 0; i < length && start + i < TOTAL; i++) {
    const t = i / RATE;
    const noise = random() * 2 - 1;
    const highPass = noise - previous; // 简单差分近似高通
    previous = noise;
    samples[start + i] += highPass * Math.exp(-t / 0.014) * amplitude;
  }
}

function addBass(start, frequency, amplitude) {
  let phase = 0;
  const length = Math.floor(0.42 * RATE);
  for (let i = 0; i < length && start + i < TOTAL; i++) {
    const t = i / RATE;
    phase += (2 * Math.PI * frequency) / RATE;
    const envelope = Math.min(1, t / 0.01) * Math.exp(-t / 0.16);
    samples[start + i] += Math.sin(phase) * envelope * amplitude;
  }
}

const bassNotes = [55, 65.41, 73.42, 49]; // A1 / C2 / D2 / G1
for (let bar = 0; bar < BARS; bar++) {
  const barStart = Math.floor(bar * BAR * RATE);
  addBass(barStart, bassNotes[bar % bassNotes.length], 0.22);

  for (let beat = 0; beat < 4; beat++) {
    const beatStart = barStart + Math.floor(beat * BEAT * RATE);
    addKick(beatStart, beat === 0 || beat === 2 ? 0.85 : 0.62);
    if (beat === 1 || beat === 3) addSnare(beatStart, 0.42);

    // 8 分反拍踩镲
    addHat(beatStart + Math.floor(BEAT * 0.5 * RATE), 0.16);
    if (beat === 0 || beat === 2) addHat(beatStart + Math.floor(BEAT * 0.25 * RATE), 0.09);
  }
}

// 归一化并写入 16-bit PCM WAV
let peak = 0;
for (const value of samples) peak = Math.max(peak, Math.abs(value));
const gain = peak > 0 ? 0.88 / peak : 1;
const buffer = Buffer.alloc(44 + TOTAL * 2);
buffer.write('RIFF', 0);
buffer.writeUInt32LE(36 + TOTAL * 2, 4);
buffer.write('WAVE', 8);
buffer.write('fmt ', 12);
buffer.writeUInt32LE(16, 16);
buffer.writeUInt16LE(1, 20); // PCM
buffer.writeUInt16LE(1, 22); // mono
buffer.writeUInt32LE(RATE, 24);
buffer.writeUInt32LE(RATE * 2, 28);
buffer.writeUInt16LE(2, 32);
buffer.writeUInt16LE(16, 34);
buffer.write('data', 36);
buffer.writeUInt32LE(TOTAL * 2, 40);
for (let i = 0; i < TOTAL; i++) {
  const clamped = Math.max(-1, Math.min(1, samples[i] * gain));
  buffer.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
}

const here = dirname(fileURLToPath(import.meta.url));
const output = join(here, '..', 'public', 'test-beat-120bpm.wav');
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, buffer);
console.log(`已生成 ${output} · ${BPM} BPM · ${DURATION}s · ${(buffer.length / 1024).toFixed(0)} KB`);
