/**
 * 音频分析（多特征融合版）：解码 → 原生采样率逐帧特征 → 频谱通量局部峰值 onset
 * → 频段代理音源标签 → 节拍网格量化 → 加权置信度打分 → 结构化候选事件列表。
 *
 * 设计约束：
 * - 只替换“候选事件”的来源与排序；生成 / 判定 / 渲染完全不依赖本文件的内部实现，
 *   只依赖 AnalysisData 的既有字段（onsets 仍按时间升序，strength = 融合置信度）。
 * - 音源标签是“频段代理”（band proxy），不是真实分轨；不引入重型分轨模型或 DSP 库。
 * - 浏览器本地完成，不发起任何网络请求。
 */
import { analyzeFullBuffer, getBiquadFilter } from 'realtime-bpm-analyzer';
import { clamp } from './random';
import type {
  AnalysisData,
  AnalysisStats,
  BpmDetection,
  Difficulty,
  Onset,
  OnsetCandidate,
  OnsetLabel,
} from './types';

/** 分析参数：所有权重与阈值集中在这里，方便调参与复现 */
export const ANALYSIS_CONFIG = {
  /** 原生采样率下 FFT 窗口与 hop：4096 @44.1k ≈ 93ms 窗，hop 1024 ≈ 23ms */
  frameSize: 4096,
  hopSize: 1024,
  /** 频段代理范围（Hz） */
  bands: { low: [20, 150], mid: [150, 2000], high: [2000, 8000] } as const,
  /** 频谱平坦度低于该值视为谐波性（旋律 / 底鼓），高于则视为噪声性（镲 / 军鼓） */
  flatnessSplit: 0.45,
  /** 最低置信度：候选过量模式下的下限（低于该值才不进入调度） */
  minConfidence: 0.24,
  /**
   * peakPick delta（对齐 @audio/onset 的 peakPick 语义，本地实现不引入依赖）：
   * 1.0 为基准，略大于 1 会降低峰值阈值，使候选数达到最终物量的 1.5~2 倍。
   */
  peakPickDelta: 1.05,
  /** 分频段峰值阈值比全频段更宽松，用于补回底鼓 / 镲片这类单频段起音 */
  bandPeakDelta: 1.0,
  /** 多来源候选在同一击打上的合并窗口（ms） */
  dedupeWindowMs: 80,
  /** 强拍预期位置补点：窗口内能量上升阈值与补点置信度上限 */
  expectedWindowMs: 50,
  expectedRiseThreshold: 0.04,
  /** 附近峰值超过该强度视为真实 onset，不再补预期点 */
  expectedRealOnsetMin: 0.45,
  expectedMaxScore: 0.38,
  /** 量化误差上限（ms）：超过则直接丢弃 */
  maxGridErrorMs: 40,
  /** 中频密集 onset 判为人声“逐字打字”的间隔阈值（ms） */
  vocalDenseGapMs: 150,
  /** 混响尾检测：onset 后该时间内能量没有明显衰减则降权 */
  reverbTailMs: 80,
  /**
   * 置信度权重（合计 1）：频谱通量 / 局部能量全曲分位 / 低频冲击 / 网格对齐 / 强拍。
   * 平坦度只保留为标签一致性提示，不再单独占分，避免强段落被全局归一化压低。
   */
  weights: {
    flux: 0.30,
    energyPercentile: 0.25,
    lowImpact: 0.20,
    grid: 0.15,
    strong: 0.10,
  } as const,
  /**
   * 人声倾向（频段代理，不是真实分轨）：五项可解释特征的加权与阈值。
   * 低频主导 / 高频主导的候选因为中频占比低，vocalScore 会自然偏低，无需额外压制。
   */
  vocal: {
    /** (中频当前值 / 局部均值 - 1) 达到该值即视为显著突出 */
    midProminenceScale: 1.5,
    /** 中频带内检出的稳定谐波峰达到该数量即视为满分 */
    harmonicPeaksFull: 6,
    /** 过零率“适中”梯形区间：[淡入起点, 淡入终点, 淡出起点, 淡出终点] */
    zcrBand: [0.004, 0.02, 0.10, 0.25] as const,
    /** “高人声倾向”判定阈值，统计与段落权重共用 */
    highVocalMin: 0.6,
    /** 低置信度但人声倾向高的候选进入补采池的阈值 */
    weakPoolVocalMin: 0.48,
    /** 补采池中所谓“能量下降点”弱候选与已有 onset 的最小间隔（ms） */
    tailDropMinGapMs: 90,
    weights: {
      midProminence: 0.28,
      harmonicity: 0.22,
      flatness: 0.20,
      zcr: 0.10,
      clarity: 0.20,
    } as const,
  },
  /**
   * score → onset.strength 的单调校准指数（>1 压低中低分）。
   * 用于匹配 chart.ts 既有的三档收录阈值（0.1~1.2）；不改变候选排序，
   * 因此“按 score 取前 N”的语义不变，只是让难度档位的松紧保持一致。
   */
  strengthGamma: 1.5,
  /** 长音频分块：每块 12s，块间重叠 1s 用于频谱通量平滑 */
  chunkSeconds: 12,
  chunkOverlapSeconds: 1,
  /** 超过该耗时的分析会额外显示进度提示 */
  progressWarnMs: 3000,
} as const;

/** 送入 BPM 分析器前的低通截止频率：保留底鼓/贝斯，削弱高频干扰 */
const LOWPASS_HZ = 150;
const MIN_BPM = 60;
const MAX_BPM = 180;

export type ProgressFn = (label: string, ratio: number) => void;

export class AnalysisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnalysisError';
  }
}

/** 让出主线程一帧，保证“分析中”文案和动画能真正被绘制出来 */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/**
 * 八度纠错：把库返回的 BPM 收敛到 60–180，并保留原始值用于 UI 展示。
 */
export function correctBpmOctave(
  rawBpm: number,
  candidates: readonly { bpm: number; relation: string }[] = [],
  confidence: number | null = null,
): BpmDetection {
  const format = (value: number) => String(Math.round(value * 10) / 10);
  let adopted = rawBpm;

  if (adopted > MAX_BPM && adopted / 2 >= MIN_BPM) adopted /= 2;
  else if (adopted < MIN_BPM && adopted * 2 <= MAX_BPM) adopted *= 2;

  const uncertain = confidence === null || confidence < 0.62;
  const nearBoundary = adopted >= 175 || adopted <= 95;
  if (uncertain || nearBoundary) {
    const half = candidates.find((item) => item.relation === 'half' && item.bpm >= MIN_BPM && item.bpm <= MAX_BPM);
    const double = candidates.find((item) => item.relation === 'double' && item.bpm >= MIN_BPM && item.bpm <= MAX_BPM);
    if (half && adopted >= 160) adopted = half.bpm;
    else if (double && adopted <= 100) adopted = double.bpm;
  }

  if (adopted > MAX_BPM) adopted /= 2;
  if (adopted < MIN_BPM) adopted *= 2;
  adopted = clamp(adopted, MIN_BPM, MAX_BPM);

  const corrected = Math.abs(adopted - rawBpm) > 0.5;
  return {
    rawBpm,
    adoptedBpm: adopted,
    confidence,
    corrected,
    source: 'library',
    lowConfidence: uncertain,
    note: corrected ? `检测值 ${format(rawBpm)} → 采用 ${format(adopted)}` : `检测值 ${format(rawBpm)}`,
  };
}

/** 显式插入 BiquadFilterNode(lowpass, 150Hz)，把滤波后的信号再交给离线分析器 */
async function applyLowpass150(buffer: AudioBuffer): Promise<AudioBuffer> {
  if (typeof OfflineAudioContext === 'undefined') return buffer;
  const context = new OfflineAudioContext(1, buffer.length, buffer.sampleRate);
  const source = context.createBufferSource();
  source.buffer = buffer;
  const filter = getBiquadFilter(context, { frequency: LOWPASS_HZ, q: 1 });
  source.connect(filter);
  filter.connect(context.destination);
  source.start(0);
  return context.startRendering();
}

/** 优先路径：库的整文件离线分析（默认 90–180 范围，能拿到经过校准的置信度） */
async function detectBpmWithLibrary(buffer: AudioBuffer): Promise<BpmDetection | null> {
  if (typeof OfflineAudioContext === 'undefined') return null;
  try {
    const filtered = await applyLowpass150(buffer);
    const reading = await analyzeFullBuffer(filtered);
    if (!reading || !Number.isFinite(reading.bpm)) return null;
    return correctBpmOctave(reading.bpm, reading.candidates, reading.confidence);
  } catch {
    return null;
  }
}

/** File API 读取 + Web Audio 解码 */
export async function decodeAudio(context: AudioContext, file: File): Promise<AudioBuffer> {
  try {
    const data = await file.arrayBuffer();
    return await context.decodeAudioData(data.slice(0));
  } catch {
    throw new AnalysisError('音频解码失败：请确认文件是有效的 MP3 / WAV / OGG，或尝试另一个文件。');
  }
}

/** 多声道下混到单声道，保留原生采样率（44.1k / 48k） */
function toMono(buffer: AudioBuffer): Float32Array {
  // 兼容只提供 duration/sampleRate 的轻量 AudioBuffer 桩（如 Node smoke 测试）
  const length = Number.isFinite(buffer.length) && buffer.length > 0
    ? buffer.length
    : Math.floor(buffer.duration * buffer.sampleRate);
  const out = new Float32Array(length);
  const left = buffer.getChannelData(0);
  const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  for (let i = 0; i < length; i++) out[i] = right ? (left[i] + right[i]) * 0.5 : left[i];
  return out;
}

/** 原地 radix-2 FFT（实部/虚部分开的两个数组） */
function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const vr = re[b] * cr - im[b] * ci;
        const vi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - vr; im[b] = im[a] - vi;
        re[a] += vr; im[a] += vi;
        const nextCr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nextCr;
      }
    }
  }
}

/** 逐帧特征数组（与 times 对齐） */
export interface FrameFeatures {
  times: Float32Array;
  /** 全频 RMS，归一化 0~1 */
  rms: Float32Array;
  /** 低/中/高频能量，分别归一化 0~1 */
  low: Float32Array;
  mid: Float32Array;
  high: Float32Array;
  /** 低频占比（兼容旧 lowHighRatio 语义） */
  lowRatio: Float32Array;
  /** 全频频谱通量（正半波整流差分），归一化 0~1 */
  flux: Float32Array;
  /** 低频 20~150Hz 通量，归一化 0~1：底鼓 / 贝斯起音的独立观测 */
  lowFlux: Float32Array;
  /** 高频 2000~8000Hz 通量，归一化 0~1：镲片 / 军鼓起音的独立观测 */
  highFlux: Float32Array;
  /** 频谱平坦度 0~1 */
  flatness: Float32Array;
  /** 过零率 0~1 */
  zcr: Float32Array;
  /** 中频局部突出度 0~1：当前中频相对局部均值的相对抬升 */
  midProminence: Float32Array;
  /** 谐波峰稳定性 0~1：中频带内满足局部显著性的谱峰数量（邻近平滑） */
  harmonicity: Float32Array;
  /** 用于 BPM 自相关的包络（通量为主 + 少量 RMS 抬升） */
  env: Float32Array;
}

/**
 * 分块逐帧计算特征。每块 12s、块间重叠 1s：重叠段只用于重建 prevMag，
 * 保证频谱通量在块边界连续，不写入结果数组，因此不会重复计 onset。
 */
async function computeFeatures(
  mono: Float32Array,
  sampleRate: number,
  progress: ProgressFn,
): Promise<FrameFeatures> {
  const { frameSize, hopSize, bands, chunkSeconds, chunkOverlapSeconds } = ANALYSIS_CONFIG;
  const frameCount = Math.max(1, Math.floor((mono.length - frameSize) / hopSize) + 1);
  const times = new Float32Array(frameCount);
  const rms = new Float32Array(frameCount);
  const low = new Float32Array(frameCount);
  const mid = new Float32Array(frameCount);
  const high = new Float32Array(frameCount);
  const lowRatio = new Float32Array(frameCount);
  const flux = new Float32Array(frameCount);
  const lowFlux = new Float32Array(frameCount);
  const highFlux = new Float32Array(frameCount);
  const flatness = new Float32Array(frameCount);
  const zcr = new Float32Array(frameCount);
  const midProminence = new Float32Array(frameCount);
  const harmonicity = new Float32Array(frameCount);
  const rmsDelta = new Float32Array(frameCount);

  const re = new Float32Array(frameSize);
  const im = new Float32Array(frameSize);
  const window = new Float32Array(frameSize);
  const magBuf = new Float32Array(frameSize / 2);
  let prevMag = new Float32Array(frameSize / 2);
  for (let i = 0; i < frameSize; i++) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frameSize - 1));
  }

  const hzPerBin = sampleRate / frameSize;
  const binMin = Math.max(1, Math.floor(bands.low[0] / hzPerBin));
  const lowMax = Math.min(frameSize / 2 - 1, Math.floor(bands.low[1] / hzPerBin));
  const midMin = lowMax + 1;
  const midMax = Math.min(frameSize / 2 - 1, Math.floor(bands.mid[1] / hzPerBin));
  const highMin = midMax + 1;
  const highMax = Math.min(frameSize / 2 - 1, Math.floor(bands.high[1] / hzPerBin));

  const chunkFrames = Math.max(1, Math.round((chunkSeconds * sampleRate) / hopSize));
  const overlapFrames = Math.round((chunkOverlapSeconds * sampleRate) / hopSize);
  const totalSeconds = mono.length / sampleRate;
  let previousRms = 0;
  let chunkIndex = 0;
  const chunkTotal = Math.ceil(frameCount / chunkFrames);

  for (let chunkStart = 0; chunkStart < frameCount; chunkStart += chunkFrames) {
    const emitEnd = Math.min(frameCount, chunkStart + chunkFrames);
    const calcStart = Math.max(0, chunkStart - overlapFrames);
    // 重叠段重建 prevMag：只在重叠段内累计差分，不写入结果
    prevMag = new Float32Array(frameSize / 2);

    for (let f = calcStart; f < emitEnd; f++) {
      const start = f * hopSize;
      let sumSq = 0;
      let crossings = 0;
      let lastSign = 0;
      for (let i = 0; i < frameSize; i++) {
        const sample = mono[start + i] ?? 0;
        sumSq += sample * sample;
        const sign = sample > 0 ? 1 : sample < 0 ? -1 : 0;
        if (sign !== 0) {
          if (lastSign !== 0 && sign !== lastSign) crossings++;
          lastSign = sign;
        }
        re[i] = sample * window[i];
        im[i] = 0;
      }
      fft(re, im);

      let fluxSum = 0;
      let lowFluxSum = 0;
      let highFluxSum = 0;
      let lowSum = 0;
      let midSum = 0;
      let highSum = 0;
      let magSum = 0;
      let logSum = 0;
      let binCount = 0;
      for (let k = binMin; k <= highMax; k++) {
        const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
        magBuf[k] = mag;
        const diff = mag - prevMag[k];
        const compressed = diff > 0 ? Math.sqrt(diff) : 0; // 半波整流 + 动态压缩
        fluxSum += compressed;
        // 分频段独立累计：同一帧的全频通量会被强频段主导，分频段可保住底鼓 / 镲片起音。
        if (k <= lowMax) lowFluxSum += compressed;
        if (k >= highMin) highFluxSum += compressed;
        prevMag[k] = mag;
        if (k <= lowMax) lowSum += mag;
        else if (k <= midMax) midSum += mag;
        else highSum += mag;
        magSum += mag;
        logSum += Math.log(mag + 1e-6);
        binCount++;
      }
      if (f < chunkStart) continue; // 重叠段仅用于平滑，不写入

      const frameRms = Math.sqrt(sumSq / frameSize);
      const span = Math.max(1, highMax - binMin + 1);
      times[f] = start / sampleRate;
      rms[f] = frameRms;
      rmsDelta[f] = Math.max(0, frameRms - previousRms);
      previousRms = frameRms;
      flux[f] = fluxSum / span;
      lowFlux[f] = lowFluxSum / Math.max(1, lowMax - binMin + 1);
      highFlux[f] = highFluxSum / Math.max(1, highMax - highMin + 1);
      low[f] = lowSum / Math.max(1, lowMax - binMin + 1);
      mid[f] = midSum / Math.max(1, midMax - midMin + 1);
      high[f] = highSum / Math.max(1, highMax - highMin + 1);
      const total = low[f] + mid[f] + high[f];
      lowRatio[f] = total > 0 ? low[f] / total : 0;
      flatness[f] = binCount
        ? clamp(Math.exp(logSum / binCount) / (magSum / binCount + 1e-6), 0, 1)
        : 0;
      zcr[f] = crossings / frameSize;
      // 谐波峰稳定性近似：中频带内数“比左右邻域显著突出”的局部谱峰。
      // 谐波性旋律/人声会有多个稳定峰；噪声型打击只有一个宽峰或没有尖峰。
      const midFloor = (midSum / Math.max(1, midMax - midMin + 1)) * 0.8;
      let peakCount = 0;
      for (let k = midMin + 2; k <= midMax - 2; k++) {
        const m = magBuf[k];
        if (m <= midFloor) continue;
        if (m > magBuf[k - 1] && m >= magBuf[k + 1] &&
            m > magBuf[k - 2] * 1.15 && m > magBuf[k + 2] * 1.15) peakCount++;
      }
      harmonicity[f] = clamp(peakCount / ANALYSIS_CONFIG.vocal.harmonicPeaksFull, 0, 1);
    }

    progress(
      chunkTotal > 1 ? `逐帧特征 · 块 ${chunkIndex + 1}/${chunkTotal}` : '逐帧计算多频带特征…',
      chunkTotal > 1 ? 0.18 + (0.42 * (chunkIndex + 1)) / chunkTotal : 0.34,
    );
    chunkIndex++;
    await nextFrame();
  }

  // 归一化到 0~1：RMS 用峰值，其余用 p95 抑制极端值主导
  const p95 = (arr: Float32Array): number => {
    const sorted = Array.from(arr).sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * 0.95)] || 1;
  };
  const rmsPeak = Array.from(rms).reduce((m, v) => Math.max(m, v), 0) || 1;
  const fluxP95 = p95(flux);
  const lowFluxP95 = p95(lowFlux);
  const highFluxP95 = p95(highFlux);
  const lowP95 = p95(low);
  const midP95 = p95(mid);
  const highP95 = p95(high);
  const rmsDeltaP95 = p95(rmsDelta) || 1;

  const env = new Float32Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    rms[f] = Math.min(1, rms[f] / rmsPeak);
    flux[f] = Math.min(1, flux[f] / fluxP95);
    lowFlux[f] = Math.min(1, lowFlux[f] / lowFluxP95);
    highFlux[f] = Math.min(1, highFlux[f] / highFluxP95);
    low[f] = Math.min(1, low[f] / lowP95);
    mid[f] = Math.min(1, mid[f] / midP95);
    high[f] = Math.min(1, high[f] / highP95);
    // 包络：频谱通量为主，少量 RMS 抬升兜住持续音的起点
    env[f] = Math.min(1, (flux[f] / (flux[f] + 0.02)) * 0.85 + (rmsDelta[f] / rmsDeltaP95) * 0.15);
  }

  // 人声倾向特征：中频相对局部均值（±约 280ms）的突出度 + 谐波峰稳定性的邻域平滑
  const promRadius = 12;
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    let n = 0;
    for (let k = i - promRadius; k <= i + promRadius; k++) {
      if (k < 0 || k >= frameCount) continue;
      sum += mid[k];
      n++;
    }
    const avg = sum / Math.max(1, n);
    midProminence[i] = clamp((mid[i] / (avg + 1e-3) - 1) / ANALYSIS_CONFIG.vocal.midProminenceScale, 0, 1);
  }
  const smoothHarmonicity = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    let n = 0;
    for (let k = i - 1; k <= i + 1; k++) {
      if (k < 0 || k >= frameCount) continue;
      sum += harmonicity[k];
      n++;
    }
    smoothHarmonicity[i] = n ? sum / n : 0;
  }
  harmonicity.set(smoothHarmonicity);

  // 3 帧平滑包络，供自相关 / 相位搜索使用
  const smoothed = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    let n = 0;
    for (let k = -1; k <= 1; k++) {
      const j = i + k;
      if (j >= 0 && j < frameCount) { sum += env[j]; n++; }
    }
    smoothed[i] = n ? sum / n : 0;
  }

  return {
    times, rms, low, mid, high, lowRatio, flux, lowFlux, highFlux,
    flatness, zcr, midProminence, harmonicity, env: smoothed,
  };
}

/** 在特征序列上按时间线性插值取值 */
function sampleSeries(series: Float32Array, times: Float32Array, t: number): number {
  const last = times.length - 1;
  if (last <= 0) return series[0] ?? 0;
  if (t <= times[0]) return series[0];
  if (t >= times[last]) return series[last];
  let lo = 0;
  let hi = last;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  const span = times[hi] - times[lo] || 1;
  const a = (t - times[lo]) / span;
  return series[lo] * (1 - a) + series[hi] * a;
}

/** 局部窗口均值（用于频段突出度与混响尾判定） */
function localMean(series: Float32Array, times: Float32Array, t: number, half: number): number {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < series.length; i++) {
    const dt = times[i] - t;
    if (dt < -half || dt > half) continue;
    sum += series[i];
    n++;
  }
  return n ? sum / n : series[0] ?? 0;
}

/** 对给定 BPM 扫描一个拍周期内的所有相位，取平均 onset 强度最高的相位 */
function findBestPhase(env: Float32Array, times: Float32Array, bpm: number): { phase: number; score: number } {
  const period = 60 / bpm;
  const lastTime = times[times.length - 1] ?? 0;
  const beats = Math.min(600, Math.floor(lastTime / period));
  if (beats < 4) return { phase: 0, score: 0 };

  let bestPhase = 0;
  let bestScore = -1;
  const steps = 24;
  for (let s = 0; s < steps; s++) {
    const phase = (s / steps) * period;
    let sum = 0;
    for (let k = 0; k < beats; k++) {
      const t = phase + k * period;
      if (t > lastTime) break;
      sum += sampleSeries(env, times, t);
    }
    const score = sum / beats;
    if (score > bestScore) { bestScore = score; bestPhase = phase; }
  }
  return { phase: bestPhase, score: bestScore };
}

/**
 * BPM 估算：包络自相关 → 抛物线插值 → half/base/double 消歧 → ±1.5 BPM 细扫。
 */
function estimateTempo(env: Float32Array, times: Float32Array): { bpm: number; phase: number; confidence: number } {
  const fps = 1 / (times[1] - times[0]);
  const minLag = Math.max(2, Math.round((fps * 60) / 200));
  const maxLag = Math.min(env.length - 2, Math.round((fps * 60) / 60));
  const acf = new Float32Array(maxLag + 1);

  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    let count = 0;
    for (let i = 0; i + lag < env.length; i++) { sum += env[i] * env[i + lag]; count++; }
    acf[lag] = count ? sum / count : 0;
  }

  let roughLag = minLag;
  let roughBest = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = (60 * fps) / lag;
    const prior = Math.exp(-Math.pow((bpm - 122) / 58, 2));
    const harmonic = lag * 2 <= maxLag ? acf[lag * 2] : 0;
    const score = acf[lag] + harmonic * 0.3 + prior * 0.04;
    if (score > roughBest) { roughBest = score; roughLag = lag; }
  }

  if (roughLag > minLag && roughLag < maxLag) {
    const a = acf[roughLag - 1];
    const b = acf[roughLag];
    const c = acf[roughLag + 1];
    const denom = a - 2 * b + c;
    if (Math.abs(denom) > 1e-8) roughLag = roughLag + (0.5 * (a - c)) / denom;
  }

  const roughBpm = clamp((60 * fps) / roughLag, 60, 200);
  const candidates = [roughBpm / 2, roughBpm, roughBpm * 2].filter((b) => b >= 60 && b <= 200);

  let chosen = { bpm: roughBpm, phase: 0, score: 0, total: -Infinity };
  for (const candidate of candidates) {
    for (let b = candidate - 1.5; b <= candidate + 1.5; b += 0.25) {
      if (b < 60 || b > 200) continue;
      const found = findBestPhase(env, times, b);
      const prior = Math.exp(-Math.pow((b - 118) / 62, 2));
      const total = found.score * (0.78 + 0.22 * prior);
      if (total > chosen.total) chosen = { bpm: b, phase: found.phase, score: found.score, total };
    }
  }

  const mean = env.reduce((a, b) => a + b, 0) / Math.max(1, env.length);
  const confidence = clamp((chosen.score / Math.max(mean, 1e-4) - 1) / 1.3, 0, 1);
  return { bpm: Math.round(chosen.bpm * 10) / 10, phase: chosen.phase, confidence };
}

type PeakSource = NonNullable<OnsetCandidate['source']>;

interface RawPeak {
  index: number;
  time: number;
  strength: number;
  source: PeakSource;
}

/** 通用局部峰值检测：全频 / 低频 / 高频通量共用同一套可解释阈值 */
function detectPeaks(series: Float32Array, times: Float32Array, source: PeakSource, delta: number): RawPeak[] {
  if (times.length < 3) return [];
  const mean = series.reduce((a, b) => a + b, 0) / Math.max(1, series.length);
  let variance = 0;
  for (let i = 0; i < series.length; i++) variance += (series[i] - mean) ** 2;
  const std = Math.sqrt(variance / Math.max(1, series.length));
  // delta 略高于 1.0：降低峰值门槛与同峰去重间隔，保留密集处的弱候选供后续调度挑选。
  const threshold = Math.max(0.06, mean + std * 0.45 / delta);
  const fps = 1 / Math.max(1e-6, times[1] - times[0]);
  const minGapFrames = Math.max(1, Math.round((0.09 / delta) * fps));
  const peaks: RawPeak[] = [];

  for (let i = 1; i < series.length - 1; i++) {
    const value = series[i];
    if (value <= threshold || value < series[i - 1] || value <= series[i + 1]) continue;
    const last = peaks[peaks.length - 1];
    if (last && times[i] - last.time < minGapFrames / fps) {
      if (value > last.strength) peaks[peaks.length - 1] = { index: i, time: times[i], strength: value, source };
    } else {
      peaks.push({ index: i, time: times[i], strength: value, source });
    }
  }
  return peaks;
}

/** 距给定时间最近的帧下标（预期补点复用已有帧特征） */
function nearestFrameIndex(times: Float32Array, t: number): number {
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(times[lo - 1] - t) < Math.abs(times[lo] - t)) return lo - 1;
  return lo;
}

/**
 * 强拍预期位置补点：如果该拍没有 80ms 内的 onset，但 ±50ms 内有通量 / RMS 上升，
 * 记录一个低置信度候选。只补强拍，避免弱段落被“为了凑数”塞满。
 */
function detectExpectedPeaks(
  features: FrameFeatures,
  bpm: number,
  phase: number,
  peaks: readonly RawPeak[],
): RawPeak[] {
  const { times, flux, lowFlux, highFlux, rms } = features;
  if (times.length < 3) return [];
  const period = 60 / bpm;
  const halfWindow = ANALYSIS_CONFIG.expectedWindowMs / 1000;
  const dedupe = ANALYSIS_CONFIG.dedupeWindowMs / 1000;
  const out: RawPeak[] = [];
  for (let t = phase; t < times[times.length - 1]; t += period) {
    const beatIndex = Math.round((t - phase) / period);
    const beatInBar = ((beatIndex % 4) + 4) % 4;
    if (beatInBar !== 0 && beatInBar !== 2) continue;
    if (out.some((peak) => Math.abs(peak.time - t) <= dedupe)) continue;
    const nearby = peaks.filter((peak) => Math.abs(peak.time - t) <= dedupe);
    // 有真实瞬态就不补点；只有弱能量上升（可能只是渐入 / 呼吸）才转成低置信度预期候选。
    if (nearby.some((peak) => peak.strength >= ANALYSIS_CONFIG.expectedRealOnsetMin)) continue;
    let rise = 0;
    for (let offset = -halfWindow; offset <= halfWindow + 1e-9; offset += 0.02) {
      const sampleTime = t + offset;
      if (sampleTime < times[0] || sampleTime > times[times.length - 1]) continue;
      rise = Math.max(
        rise,
        sampleSeries(flux, times, sampleTime),
        sampleSeries(lowFlux, times, sampleTime),
        sampleSeries(highFlux, times, sampleTime),
      );
    }
    const rmsRise = Math.max(0, sampleSeries(rms, times, t) - sampleSeries(rms, times, t - halfWindow));
    rise = clamp(rise * 0.65 + rmsRise * 0.35, 0, 1);
    if (rise < ANALYSIS_CONFIG.expectedRiseThreshold) continue;
    const nearbyStrength = nearby.reduce((max, peak) => Math.max(max, peak.strength), 0);
    out.push({
      index: nearestFrameIndex(times, t),
      time: t,
      // 合并时压过同一击打的弱频段峰值，统一标记为“预期补点”并受低分上限约束。
      strength: clamp(Math.max(rise, nearbyStrength + 0.01), 0, 1),
      source: 'expected',
    });
  }
  return out;
}

/** 80ms 内多来源峰值合并为一个，保留强度最高的候选（同强度时保留信息来源更全的） */
function mergePeaksByWindow(peaks: readonly RawPeak[]): { peaks: RawPeak[]; merged: number } {
  const priority: Record<PeakSource, number> = { full: 3, low: 2, high: 2, expected: 0 };
  const sorted = [...peaks].sort((a, b) => a.time - b.time || priority[b.source] - priority[a.source]);
  const merged: RawPeak[] = [];
  let duplicates = 0;
  const window = ANALYSIS_CONFIG.dedupeWindowMs / 1000;
  for (const peak of sorted) {
    const last = merged[merged.length - 1];
    if (last && peak.time - last.time <= window + 1e-9) {
      duplicates++;
      if (peak.strength > last.strength + 1e-9 ||
          (Math.abs(peak.strength - last.strength) <= 1e-9 && priority[peak.source] > priority[last.source])) {
        merged[merged.length - 1] = peak;
      }
    } else {
      merged.push(peak);
    }
  }
  return { peaks: merged, merged: duplicates };
}

/** 频段代理标签：不是真实音源分离，只用于采音优先级与可解释性 */
function classifyLabel(low: number, mid: number, high: number, flatness: number): OnsetLabel {
  if (low > mid && low > high) return 'kick/bass';
  if (high > mid && high > low) return 'hat/cymbal';
  if (flatness < ANALYSIS_CONFIG.flatnessSplit) return 'vocal/melody';
  return 'snare/percussion';
}

/** 标签对应的“平坦度一致性”：谐波性标签偏好低平坦度，噪声性标签偏好高平坦度 */
function flatnessConsistency(label: OnsetLabel, flatness: number): number {
  if (label === 'kick/bass' || label === 'vocal/melody') return 1 - flatness;
  if (label === 'hat/cymbal' || label === 'snare/percussion') return flatness;
  return 1 - Math.abs(flatness - 0.5) * 2;
}

/** 采音优先级：0 最高（强拍 kick/bass），4 最低（弱拍杂项） */
function priorityOf(label: OnsetLabel, strong: boolean, onGrid: boolean): number {
  if (strong && label === 'kick/bass') return 0;
  if (strong && label === 'snare/percussion') return 1;
  if (onGrid && (label === 'vocal/melody' || label === 'snare/percussion')) return 2;
  if (label === 'hat/cymbal') return strong ? 2 : 3;
  return 4;
}

interface ScoredCandidate extends OnsetCandidate {
  rawTime: number;
  priority: number;
}

/** score 用到的全曲分位数表：一次排序，逐候选二分查询 */
interface ScoreContext {
  rmsSorted: Float32Array;
  lowSorted: Float32Array;
}

/** 数值在有序数组中的分位位置（0~1），用于把能量 / 通量转成可解释的相对强度 */
function percentileRank(value: number, sorted: Float32Array): number {
  if (sorted.length <= 1) return 0.5;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo / sorted.length;
}

/**
 * 人声倾向近似（不是真实分轨）：中频突出度、频谱平坦度的反面（谐波性）、
 * 中频谐波峰稳定性、过零率适中度、onset 后 50ms 的能量上升清晰度。
 * 低频主导 / 高频主导的候选中频占比低，bandGate 会让其 vocalScore 自然偏低。
 */
function vocalScoreOf(
  f: FrameFeatures,
  i: number,
  t: number,
  low: number,
  mid: number,
  high: number,
  flatness: number,
  source: PeakSource,
): number {
  const { zcrBand, weights } = ANALYSIS_CONFIG.vocal;
  const [zIn, zFull, zOutFrom, zOutTo] = zcrBand;
  const z = f.zcr[i] ?? 0;
  const zcrFit = clamp(
    Math.min(1, Math.max(0, (z - zIn) / Math.max(1e-6, zFull - zIn))) *
    Math.min(1, Math.max(0, (zOutTo - z) / Math.max(1e-6, zOutTo - zOutFrom))),
    0, 1,
  );

  let fluxBefore = 0;
  for (const dt of [0.03, 0.06, 0.09, 0.12]) fluxBefore += sampleSeries(f.flux, f.times, t - dt);
  fluxBefore /= 4;
  const fluxContrast = clamp((f.flux[i] - fluxBefore) / (f.flux[i] + 0.08), 0, 1);
  const preRms = Math.max(sampleSeries(f.rms, f.times, t - 0.03), sampleSeries(f.rms, f.times, t - 0.06));
  let postRms = 0;
  for (let dt = 0.01; dt <= 0.05 + 1e-9; dt += 0.01) {
    postRms = Math.max(postRms, sampleSeries(f.rms, f.times, t + dt));
  }
  const rmsRise = clamp((postRms - preRms) / (preRms + 0.08), 0, 1);
  const clarity = clamp(0.6 * fluxContrast + 0.4 * rmsRise, 0, 1);

  const raw =
    weights.midProminence * (f.midProminence?.[i] ?? 0) +
    weights.harmonicity * (f.harmonicity?.[i] ?? 0) +
    weights.flatness * (1 - flatness) +
    weights.zcr * zcrFit +
    weights.clarity * clarity;
  const midShare = mid / (low + mid + high + 1e-6);
  const bandGate = clamp(midShare * 2.5, 0, 1);
  // 预期补点只有缓升能量，不能当作真实人声起音。
  return clamp(raw * bandGate * (source === 'expected' ? 0.5 : 1), 0, 1);
}

/** 对峰值计算完整特征向量、网格量化与融合置信度 */
function scoreCandidate(
  peak: RawPeak,
  features: FrameFeatures,
  bpm: number,
  phase: number,
  context: ScoreContext,
): ScoredCandidate {
  const { weights, maxGridErrorMs, reverbTailMs, expectedMaxScore } = ANALYSIS_CONFIG;
  const f = features;
  const i = peak.index;
  const t = peak.time;
  const period = 60 / bpm;
  const quarter = period / 4;
  const gridIndex = Math.round((t - phase) / quarter);
  const quantizedTime = phase + gridIndex * quarter;
  const gridErrorMs = Math.abs(t - quantizedTime) * 1000;

  const beatIndex = Math.round((quantizedTime - phase) / period);
  const beatInBar = ((beatIndex % 4) + 4) % 4;
  const isStrongBeat = beatInBar === 0 || beatInBar === 2;
  const onGrid = gridErrorMs <= maxGridErrorMs;

  const low = f.low[i];
  const mid = f.mid[i];
  const high = f.high[i];
  const flatness = f.flatness[i];
  const label = classifyLabel(low, mid, high, flatness);
  const band: OnsetCandidate['band'] = { low, mid, high };

  // 局部能量相对全曲分位：用排序后的 RMS 分布替代单一峰值归一化，
  // 强段落即使整体电平高，也能拿到与弱段落可比的相对分位。
  const energyPercentile = percentileRank(f.rms[i], context.rmsSorted);
  // 低频冲击：低频通量占主要权重，低频能量分位作辅证（底鼓 / 贝斯）。
  const lowImpact = clamp(
    f.lowFlux[i] * 0.65 + percentileRank(f.low[i], context.lowSorted) * 0.35,
    0, 1,
  );

  // 网格对齐度：误差越大越低；半拍网格内线性衰减
  const gridAlignment = clamp(1 - gridErrorMs / ((quarter * 1000) / 2), 0, 1);
  const priority = priorityOf(label, isStrongBeat, onGrid);
  const vocalScore = vocalScoreOf(f, i, t, low, mid, high, flatness, peak.source);

  let score =
    peak.strength * weights.flux +
    energyPercentile * weights.energyPercentile +
    lowImpact * weights.lowImpact +
    gridAlignment * weights.grid +
    (isStrongBeat ? 1 : 0) * weights.strong;

  // 弱拍镲片压到低分：Easy/Normal 的 offbeat 阈值自然过滤，Hard 才纳入
  if (label === 'hat/cymbal' && !isStrongBeat) score = Math.min(score, 0.42);
  // 混响尾：onset 后 80ms 能量没有明显衰减则降权
  const rmsNow = sampleSeries(f.rms, f.times, t);
  const rmsLater = sampleSeries(f.rms, f.times, t + reverbTailMs / 1000);
  if (rmsNow > 0 && rmsLater >= rmsNow * 0.95) score *= 0.78;
  // 优先级附加分，保证“强拍 kick > 强拍 snare > 网格旋律 > 弱拍镲 > 其他”
  score = clamp(score + (4 - priority) * 0.012, 0, 1);
  // 预期补点只是召回兜底，分数必须低于真实峰值候选，避免强拍空位被误判为强 onset。
  if (peak.source === 'expected') score = Math.min(score, expectedMaxScore);

  return {
    time: t,
    rawTime: t,
    quantizedTime,
    score,
    label,
    band,
    flux: peak.strength,
    flatness,
    zcr: f.zcr[i],
    gridErrorMs,
    isStrongBeat,
    priority,
    source: peak.source,
    baseScore: score,
    energyPercentile,
    lowImpact,
    vocalScore,
    expected: peak.source === 'expected',
  };
}

/** 人声弱候选：中频持续后突然下降 / 音高变化（过零率跳变）但没有明显 onset 的位置 */
function detectVocalDropPeaks(features: FrameFeatures, peaks: readonly RawPeak[]): RawPeak[] {
  const { times, mid, flatness, harmonicity } = features;
  if (times.length < 6) return [];
  const gap = ANALYSIS_CONFIG.vocal.tailDropMinGapMs / 1000;
  const out: RawPeak[] = [];
  for (let i = 4; i < times.length - 1; i++) {
    const prev = Math.max(mid[i - 4], mid[i - 3], mid[i - 2]);
    const zJump = (features.zcr[i] ?? 0) > (features.zcr[i - 4] ?? 0) * 1.6;
    if ((prev >= 0.25 && mid[i] < prev * 0.7) || zJump) {
      if ((flatness[i] ?? 1) > 0.5 || (harmonicity[i] ?? 0) < 0.25) continue;
      const t = times[i];
      if (out.some((p) => Math.abs(p.time - t) < gap)) continue;
      if (peaks.some((p) => Math.abs(p.time - t) < gap)) continue;
      out.push({
        index: i, time: t,
        strength: clamp((prev - mid[i]) / (prev + 1e-6), 0, 1),
        source: 'full',
      });
    }
  }
  return out;
}

/** ScoredCandidate → OnsetCandidate，正式候选与弱候选池共用同一转换 */
function toOnsetCandidate(c: ScoredCandidate): OnsetCandidate {
  return {
    time: c.time,
    quantizedTime: c.quantizedTime,
    score: c.score,
    label: c.label,
    band: c.band,
    flux: c.flux,
    flatness: c.flatness,
    zcr: c.zcr,
    gridErrorMs: c.gridErrorMs,
    isStrongBeat: c.isStrongBeat,
    source: c.source,
    baseScore: c.baseScore,
    energyPercentile: c.energyPercentile,
    lowImpact: c.lowImpact,
    vocalScore: c.vocalScore,
    expected: c.expected,
  };
}

/** 避免把人声每个字都采成 note：中频密集且低平坦度时，每小节只留最强的 1~2 个 */
function thinDenseVocals(candidates: ScoredCandidate[], period: number, phase: number): Set<number> {
  const drop = new Set<number>();
  const barLength = period * 4;
  const groups = new Map<number, ScoredCandidate[]>();
  for (const c of candidates) {
    if (c.label !== 'vocal/melody' || c.flatness >= ANALYSIS_CONFIG.flatnessSplit) continue;
    const bar = Math.floor((c.rawTime - phase) / barLength);
    const group = groups.get(bar) ?? [];
    group.push(c);
    groups.set(bar, group);
  }
  const minGap = ANALYSIS_CONFIG.vocalDenseGapMs / 1000;
  for (const group of groups.values()) {
    if (group.length < 3) continue;
    const sorted = [...group].sort((a, b) => b.score - a.score);
    const kept: ScoredCandidate[] = [];
    for (const c of sorted) {
      if (kept.length >= 2) break;
      if (kept.some((k) => Math.abs(k.rawTime - c.rawTime) < minGap)) continue;
      kept.push(c);
    }
    for (const c of group) if (!kept.includes(c)) drop.add(candidates.indexOf(c));
  }
  return drop;
}

/** 生成统计：标签分布、难度可采数估算、丢弃原因、平均置信度 */
function buildStats(
  allPeaks: number,
  candidates: ScoredCandidate[],
  droppedLowScore: number,
  droppedGridError: number,
  droppedDense: number,
  analysisMs: number,
  chunkCount: number,
  peakSources: AnalysisStats['peakSources'],
  mergedDuplicates: number,
  vocal: NonNullable<AnalysisStats['vocal']>,
): AnalysisStats {
  const labelCounts: Record<OnsetLabel, number> = {
    'kick/bass': 0,
    'hat/cymbal': 0,
    'vocal/melody': 0,
    'snare/percussion': 0,
    other: 0,
  };
  for (const c of candidates) labelCounts[c.label]++;

  // 难度可采数：按四档 threshold 对同一批候选打分（强拍 / 正拍 / 反拍）粗算，
  // 实际 note 数仍由 chart.ts 的间隔 / 配额 / 指法过滤决定。
  const thresholds = {
    easy: { down: 0.08, on: 0.18, off: 1 },
    normal: { down: 0.12, on: 0.24, off: 0.6 },
    hard: { down: 0.14, on: 0.26, off: 0.32 },
    expert: { down: 0.06, on: 0.14, off: 0.28 },
    master: { down: 0.04, on: 0.1, off: 0.22 },
  } as const;
  const difficultyPicks: Record<Difficulty, number> = { easy: 0, normal: 0, hard: 0, expert: 0, master: 0 };
  for (const c of candidates) {
    const kind: 'down' | 'on' | 'off' = c.isStrongBeat && c.priority <= 1 ? 'down' : c.priority <= 2 ? 'on' : 'off';
    for (const key of ['easy', 'normal', 'hard', 'expert', 'master'] as const) {
      if (c.score >= thresholds[key][kind]) difficultyPicks[key]++;
    }
  }

  const avgScore = candidates.length
    ? candidates.reduce((sum, c) => sum + c.score, 0) / candidates.length
    : 0;
  return {
    totalPeaks: allPeaks,
    accepted: candidates.length,
    droppedLowScore,
    droppedGridError,
    droppedDense,
    avgScore,
    labelCounts,
    difficultyPicks,
    vocal,
    peakSources,
    mergedDuplicates,
    analysisMs,
    chunkCount,
  };
}

/** 主入口：分阶段 await 一帧，让 UI 有机会显示进度 */
export async function analyzeBuffer(
  buffer: AudioBuffer,
  progress: ProgressFn,
  forcedBpm?: number,
): Promise<AnalysisData> {
  const started = performance.now();

  progress('读取波形并下混单声道…', 0.08);
  await nextFrame();
  const mono = toMono(buffer);

  progress('逐帧计算 RMS / 频段 / 通量 / 平坦度 / ZCR…', 0.16);
  const features = await computeFeatures(mono, buffer.sampleRate, progress);

  let bpm: number;
  let detection: BpmDetection;
  if (forcedBpm != null) {
    bpm = clamp(forcedBpm, MIN_BPM, MAX_BPM);
    detection = {
      rawBpm: forcedBpm,
      adoptedBpm: bpm,
      confidence: null,
      corrected: Math.abs(forcedBpm - bpm) > 0.5,
      source: 'manual',
      lowConfidence: false,
      note: `手动 BPM ${bpm}`,
    };
  } else {
    progress('库离线分析 BPM…', 0.62);
    await nextFrame();
    const fromLibrary = await detectBpmWithLibrary(buffer);
    if (fromLibrary) {
      detection = fromLibrary;
      bpm = fromLibrary.adoptedBpm;
    } else {
      progress('自动分析未检出，自相关兜底…', 0.66);
      await nextFrame();
      const tempo = estimateTempo(features.env, features.times);
      const corrected = correctBpmOctave(tempo.bpm, [], tempo.confidence);
      detection = {
        ...corrected,
        source: 'fallback',
        lowConfidence: true,
        note: `自相关兜底 ${corrected.note}`,
      };
      bpm = corrected.adoptedBpm;
    }
  }

  const phase = findBestPhase(features.env, features.times, bpm).phase;

  progress('全频 / 分频通量峰值 + 强拍预期补点 + 网格量化…', 0.78);
  await nextFrame();
  const fullPeaks = detectPeaks(features.flux, features.times, 'full', ANALYSIS_CONFIG.peakPickDelta);
  const lowPeaks = detectPeaks(features.lowFlux, features.times, 'low', ANALYSIS_CONFIG.bandPeakDelta);
  const highPeaks = detectPeaks(features.highFlux, features.times, 'high', ANALYSIS_CONFIG.bandPeakDelta);
  const expectedPeaks = detectExpectedPeaks(features, bpm, phase, [...fullPeaks, ...lowPeaks, ...highPeaks]);
  const peakSources: AnalysisStats['peakSources'] = {
    full: fullPeaks.length,
    low: lowPeaks.length,
    high: highPeaks.length,
    expected: expectedPeaks.length,
  };
  const merged = mergePeaksByWindow([...fullPeaks, ...lowPeaks, ...highPeaks, ...expectedPeaks]);
  const context: ScoreContext = {
    rmsSorted: Float32Array.from(features.rms).sort(),
    lowSorted: Float32Array.from(features.low).sort(),
  };
  const scored = merged.peaks.map((p) => scoreCandidate(p, features, bpm, phase, context));

  let droppedLowScore = 0;
  let droppedGridError = 0;
  let kept = scored.filter((c) => {
    if (c.gridErrorMs > ANALYSIS_CONFIG.maxGridErrorMs) { droppedGridError++; return false; }
    if (c.score < ANALYSIS_CONFIG.minConfidence) { droppedLowScore++; return false; }
    return true;
  });

  const denseDrop = thinDenseVocals(kept, 60 / bpm, phase);
  const droppedDense = denseDrop.size;
  kept = kept.filter((_, i) => !denseDrop.has(i));

  // 同一网格点只保留最高分候选；保持时间升序供 chart.ts 的 nearestOnset 使用
  const byGrid = new Map<number, ScoredCandidate>();
  for (const c of kept) {
    const key = Math.round(c.quantizedTime * 1000);
    const prev = byGrid.get(key);
    if (!prev || c.score > prev.score) byGrid.set(key, c);
  }
  const selected = [...byGrid.values()].sort((a, b) => a.time - b.time);

  // 人声弱候选池：低置信度但高 vocalScore 的 onset，以及没有明显起音的能量下降点。
  // 不进入正式候选池，只在人声主导段落候选不足时由 sections.ts 补采。
  const weakMin = ANALYSIS_CONFIG.vocal.weakPoolVocalMin;
  const nearGap = ANALYSIS_CONFIG.vocal.tailDropMinGapMs / 1000;
  const dropPeaks = detectVocalDropPeaks(features, merged.peaks);
  const weakRaw = [
    ...scored.filter((c) =>
      c.score < ANALYSIS_CONFIG.minConfidence && (c.vocalScore ?? 0) >= weakMin &&
      c.gridErrorMs <= ANALYSIS_CONFIG.maxGridErrorMs &&
      !selected.some((s) => Math.abs(s.time - c.time) < nearGap)),
    ...dropPeaks.map((p) => scoreCandidate(p, features, bpm, phase, context))
      .filter((c) => (c.vocalScore ?? 0) >= weakMin && c.gridErrorMs <= ANALYSIS_CONFIG.maxGridErrorMs),
  ];
  const seenWeak = new Set<number>();
  const vocalPool: OnsetCandidate[] = weakRaw
    .filter((c) => {
      const key = Math.round(c.time * 1000);
      if (seenWeak.has(key)) return false;
      seenWeak.add(key);
      return true;
    })
    .sort((a, b) => a.time - b.time)
    .map((c) => ({
      ...toOnsetCandidate(c),
      // 低置信度语义：分数封顶在 minConfidence 略上方，不会挤掉正常高分候选。
      score: clamp(ANALYSIS_CONFIG.minConfidence + 0.02 + (c.vocalScore ?? 0) * 0.04, 0, 0.34),
      expected: true,
      source: 'expected' as const,
    }));

  progress('整理候选事件与分析统计…', 0.92);
  await nextFrame();

  const vocalStats: NonNullable<AnalysisStats['vocal']> = {
    avgVocalScore: selected.length
      ? selected.reduce((sum, c) => sum + (c.vocalScore ?? 0), 0) / selected.length : 0,
    highVocalCandidates: selected.filter((c) => (c.vocalScore ?? 0) >= ANALYSIS_CONFIG.vocal.highVocalMin).length,
    weakPool: vocalPool.length,
  };
  const stats = buildStats(
    fullPeaks.length + lowPeaks.length + highPeaks.length + expectedPeaks.length,
    selected,
    droppedLowScore,
    droppedGridError,
    droppedDense,
    Math.round(performance.now() - started),
    Math.ceil(features.times.length / Math.round((ANALYSIS_CONFIG.chunkSeconds * buffer.sampleRate) / ANALYSIS_CONFIG.hopSize)),
    peakSources,
    merged.merged,
    vocalStats,
  );

  // 可解释性：控制台输出一次统计摘要
  console.info(
    `[GlassRhythm][analysis] ${stats.analysisMs}ms · 峰值 ${stats.totalPeaks}（全频=${stats.peakSources.full} ` +
    `低频=${stats.peakSources.low} 高频=${stats.peakSources.high} 预期=${stats.peakSources.expected} ` +
    `80ms合并=${stats.mergedDuplicates}）→ 候选 ${stats.accepted} · ` +
    `标签 kick=${stats.labelCounts['kick/bass']} snare=${stats.labelCounts['snare/percussion']} ` +
    `vocal=${stats.labelCounts['vocal/melody']} hat=${stats.labelCounts['hat/cymbal']} · ` +
    `均分 ${stats.avgScore.toFixed(3)} · 人声倾向均分 ${vocalStats.avgVocalScore.toFixed(3)} ` +
    `高倾向=${vocalStats.highVocalCandidates} 弱候选池=${vocalStats.weakPool} · ` +
    `丢弃 低分=${stats.droppedLowScore} 网格=${stats.droppedGridError} 密集人声=${stats.droppedDense} · ` +
    `估算可采 Easy=${stats.difficultyPicks.easy} Normal=${stats.difficultyPicks.normal} ` +
    `Hard=${stats.difficultyPicks.hard} Expert=${stats.difficultyPicks.expert}` +
    (stats.analysisMs > ANALYSIS_CONFIG.progressWarnMs ? ' · 分析耗时较长' : ''),
  );

  const onsets: Onset[] = selected.map((c) => ({
    time: c.time,
    strength: Math.pow(c.score, ANALYSIS_CONFIG.strengthGamma),
  }));
  const candidates: OnsetCandidate[] = selected.map(toOnsetCandidate);

  return {
    duration: buffer.duration,
    bpm,
    phase,
    confidence: detection.confidence ?? 0,
    onsets,
    envelope: features.flux,
    flux: features.flux,
    frameTimes: features.times,
    rms: features.rms,
    lowHighRatio: features.lowRatio,
    flatness: features.flatness,
    zcr: features.zcr,
    bandLow: features.low,
    bandMid: features.mid,
    bandHigh: features.high,
    harmonicity: features.harmonicity,
    candidates,
    vocalPool,
    analysisStats: stats,
    analysisMs: stats.analysisMs,
    detection,
  };
}
