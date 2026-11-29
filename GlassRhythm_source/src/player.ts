/**
 * 播放控制：单个 AudioContext 同时承担解码与播放；
 * 首次播放必须由用户点击/按键触发 resume()，以满足浏览器自动播放策略。
 */
import { holdDiag } from './holdDiag';
import { clamp } from './random';

type AudioContextConstructor = typeof AudioContext;

/** 桌面响度预算：音乐 0.45、音效 0.9，增益差正好 6dB。 */
const DESKTOP_MUSIC_GAIN = 0.45;
const DESKTOP_SFX_GAIN = 0.9;
/** 旧音量滑杆默认值；新预算下 80% 仍对应基准增益，不需要用户重调。 */
const DEFAULT_UI_VOLUME = 0.8;
/** 移动端两条通路各留余量：音乐 -3dB、音效 -2dB，再由总压缩器兜底。 */
const MOBILE_MUSIC_DB = -3;
const MOBILE_SFX_DB = -2;
/** 命中闪避：2.2dB / 40ms 下降 / 100ms 恢复，取当前最小值不叠加。 */
const DUCK_DB = 2.2;
const DUCK_ATTACK_SEC = 0.04;
const DUCK_RELEASE_SEC = 0.1;
const SOFT_POLYPHONY = 8;
const MAX_POLYPHONY = 10;

function isMobileAudioDevice(): boolean {
  const coarse = typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;
  return coarse || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

export class AudioPlayer {
  readonly context: AudioContext;
  /** 背景音乐专属增益（闪避只作用在这里）。 */
  private readonly gain: GainNode;
  /** 打击音效专属增益；与音乐增益完全分开，最后各自汇入 destination / 总压缩器。 */
  private readonly sfxGain: GainNode;
  private readonly sfxHighpass: BiquadFilterNode;
  private readonly musicLowpass: BiquadFilterNode;
  private readonly finalCompressor: DynamicsCompressorNode | null;
  private readonly analyser: AnalyserNode;
  private readonly sfxAnalyser: AnalyserNode;
  private readonly mobile: boolean;
  private musicBaseGain: number;
  private sfxBaseGain: number;
  private userVolume = 1;
  private duckState = { base: DESKTOP_MUSIC_GAIN, target: DESKTOP_MUSIC_GAIN, start: 0, attackEnd: 0, releaseEnd: 0 };
  private activeVoices = 0;
  private degradedVoices = 0;
  private readonly maxVoices = MAX_POLYPHONY;
  private fftIntervalMs = 0;
  private lastFftRead = 0;
  private cachedEnergy = 0;
  private readonly lowBins: Uint8Array<ArrayBuffer>;
  private buffer: AudioBuffer | null = null;
  private source: AudioBufferSourceNode | null = null;
  private startedAt = 0;
  private offset = 0;
  private playing = false;

  onEnded?: () => void;

  /** 打击音效层的输入节点：先过 100Hz highpass，再进独立 sfxGain。 */
  get sfxBus(): AudioNode {
    return this.sfxHighpass;
  }

  /** 供探针读取音效独立增益节点。 */
  get sfxGainNode(): GainNode {
    return this.sfxGain;
  }

  constructor() {
    const Ctor: AudioContextConstructor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext: AudioContextConstructor }).webkitAudioContext;
    this.context = new Ctor();
    this.mobile = isMobileAudioDevice();

    this.gain = this.context.createGain();
    this.musicBaseGain = DESKTOP_MUSIC_GAIN * dbToGain(this.mobile ? MOBILE_MUSIC_DB : 0);
    this.gain.gain.value = this.musicBaseGain;
    this.duckState.base = this.musicBaseGain;
    this.duckState.target = this.musicBaseGain;

    // 轻微低通让出高频打击空间；不影响判定使用的音频时钟。
    this.musicLowpass = this.context.createBiquadFilter();
    this.musicLowpass.type = 'lowpass';
    this.musicLowpass.frequency.value = 7500;
    this.musicLowpass.Q.value = 0.4;

    this.sfxHighpass = this.context.createBiquadFilter();
    this.sfxHighpass.type = 'highpass';
    this.sfxHighpass.frequency.value = 100;
    this.sfxHighpass.Q.value = 0.5;
    this.sfxGain = this.context.createGain();
    this.sfxBaseGain = DESKTOP_SFX_GAIN * dbToGain(this.mobile ? MOBILE_SFX_DB : 0);
    this.sfxGain.gain.value = this.sfxBaseGain;

    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = 512;
    this.analyser.smoothingTimeConstant = 0.82;
    this.lowBins = new Uint8Array(this.analyser.frequencyBinCount);
    this.sfxAnalyser = this.context.createAnalyser();
    this.sfxAnalyser.fftSize = 2048;

    // 移动端只在最终输出前放一个总压缩器；桌面直接汇入 destination。
    this.finalCompressor = this.mobile ? this.context.createDynamicsCompressor() : null;
    if (this.finalCompressor) {
      this.finalCompressor.threshold.value = -12;
      this.finalCompressor.knee.value = 6;
      this.finalCompressor.ratio.value = 4;
      this.finalCompressor.attack.value = 0.003;
      this.finalCompressor.release.value = 0.12;
      this.finalCompressor.connect(this.context.destination);
    }
    const out: AudioNode = this.finalCompressor ?? this.context.destination;
    this.gain.connect(this.musicLowpass);
    this.musicLowpass.connect(this.analyser);
    this.analyser.connect(out);
    this.sfxHighpass.connect(this.sfxGain);
    this.sfxGain.connect(this.sfxAnalyser);
    this.sfxAnalyser.connect(out);
  }

  /** 在用户手势中调用；失败不再静默。 */
  async resume(): Promise<boolean> {
    try {
      if (this.context.state !== 'running') await this.context.resume();
      return this.context.state === 'running';
    } catch (error) {
      console.warn('[HITSOUND] AudioContext resume 失败，请再次点击或触摸页面：', error);
      return false;
    }
  }

  load(buffer: AudioBuffer): void {
    this.stop();
    this.buffer = buffer;
  }

  get duration(): number {
    return this.buffer?.duration ?? 0;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  /**
   * 把任意 AudioContext 时间戳换算成音乐时间（秒）。
   * 这是全局唯一的时间源：逐帧渲染与按键判定都走这里，绝不使用 Date.now / rAF 时间戳。
   */
  musicTimeAt(contextTime: number): number {
    if (!this.playing) return this.offset;
    return Math.min(this.duration, this.offset + (contextTime - this.startedAt));
  }

  /** 当前音乐时间：以 start() 记录的 startedAt 为基准 */
  musicTimeNow(): number {
    return this.musicTimeAt(this.context.currentTime);
  }

  /** 当前播放位置（秒）。暂停时返回暂停点。 */
  get currentTime(): number {
    return this.musicTimeNow();
  }

  setVolume(value: number): void {
    // 旧滑杆 0.8 对应新预算的 1.0 倍，用户无需重调音量。
    this.userVolume = clamp(value / DEFAULT_UI_VOLUME, 0, 1.25);
    this.musicBaseGain = DESKTOP_MUSIC_GAIN * this.userVolume * dbToGain(this.mobile ? MOBILE_MUSIC_DB : 0);
    this.duckState.base = this.musicBaseGain;
    this.duckState.target = this.musicBaseGain;
    this.gain.gain.cancelScheduledValues(this.context.currentTime);
    this.gain.gain.setTargetAtTime(this.musicBaseGain, this.context.currentTime, 0.01);
  }

  /** 计算当前调度时间点上的音乐增益（含正在进行的闪避）。 */
  private duckLevelAt(time: number): number {
    const state = this.duckState;
    if (time >= state.releaseEnd) return state.base;
    if (time < state.start) return state.base;
    if (time <= state.attackEnd) {
      const ratio = (time - state.start) / Math.max(1e-6, state.attackEnd - state.start);
      return state.base + (state.target - state.base) * ratio;
    }
    const ratio = (time - state.attackEnd) / Math.max(1e-6, state.releaseEnd - state.attackEnd);
    return state.target + (state.base - state.target) * ratio;
  }

  /**
   * 命中闪避：40ms 降 2.2dB、100ms 恢复。多次命中取当前最小值，
   * 不累加，避免高密度段落把音乐压到静音。
   */
  duckMusic(): void {
    const now = this.context.currentTime;
    const current = this.duckLevelAt(now);
    const target = Math.min(current, this.musicBaseGain * dbToGain(-DUCK_DB));
    const attackEnd = now + DUCK_ATTACK_SEC;
    const releaseEnd = attackEnd + DUCK_RELEASE_SEC;
    const param = this.gain.gain;
    param.cancelScheduledValues(now);
    param.setValueAtTime(current, now);
    param.linearRampToValueAtTime(target, attackEnd);
    param.linearRampToValueAtTime(this.musicBaseGain, releaseEnd);
    this.duckState = { base: this.musicBaseGain, target, start: now, attackEnd, releaseEnd };
  }

  private readPeak(analyser: AnalyserNode): number {
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
    return peak;
  }

  /** 诊断用节点出口：探针可直接挂分析器，无需猜测压缩器后的连接链。 */
  getMixNodes(): Readonly<{
    musicGain: GainNode;
    sfxGain: GainNode;
    musicAnalyser: AnalyserNode;
    sfxAnalyser: AnalyserNode;
    compressor: DynamicsCompressorNode | null;
  }> {
    return {
      musicGain: this.gain,
      sfxGain: this.sfxGain,
      musicAnalyser: this.analyser,
      sfxAnalyser: this.sfxAnalyser,
      compressor: this.finalCompressor,
    };
  }

  /** 诊断快照：增益、连接、闪避参数、峰值与 AudioContext 状态。 */
  getMixSnapshot(): Readonly<Record<string, unknown>> {
    const musicPeak = this.readPeak(this.analyser);
    const sfxPeak = this.readPeak(this.sfxAnalyser);
    return {
      state: this.context.state,
      mobile: this.mobile,
      musicGain: Number(this.gain.gain.value.toFixed(4)),
      musicBaseGain: Number(this.musicBaseGain.toFixed(4)),
      sfxGain: Number(this.sfxGain.gain.value.toFixed(4)),
      musicLowpassHz: this.musicLowpass.frequency.value,
      sfxHighpassHz: this.sfxHighpass.frequency.value,
      duckDb: DUCK_DB,
      duckAttackMs: DUCK_ATTACK_SEC * 1000,
      duckReleaseMs: DUCK_RELEASE_SEC * 1000,
      compressor: this.finalCompressor ? {
        threshold: this.finalCompressor.threshold.value,
        ratio: this.finalCompressor.ratio.value,
      } : null,
      connected: {
        musicToAnalyser: true,
        sfxToAnalyser: true,
        finalToDestination: true,
      },
      peaks: {
        music: Number(musicPeak.toFixed(4)),
        sfx: Number(sfxPeak.toFixed(4)),
        deltaDb: musicPeak > 0 && sfxPeak > 0
          ? Number((20 * Math.log10(sfxPeak / musicPeak)).toFixed(2)) : null,
      },
      polyphony: {
        active: this.activeVoices,
        max: this.maxVoices,
        soft: SOFT_POLYPHONY,
        degraded: this.degradedVoices,
      },
    };
  }

  /**
   * 低频能量（0..1），供封面背景做极轻微呼吸。
   * 44.1kHz / fftSize 512 下每个 bin 约 86Hz，前 5 个 bin 覆盖 0–430Hz；
   * 暂停或未播放时返回 0，背景会平滑回到基础缩放。
   */
  /** intervalMs > 0 时降频读取 FFT（低特效模式用 100ms），其余帧复用上次能量。 */
  setFftInterval(intervalMs: number): void {
    this.fftIntervalMs = Math.max(0, intervalMs);
  }

  lowFrequencyEnergy(): number {
    if (!this.playing) return 0;
    const now = performance.now();
    if (this.fftIntervalMs && now - this.lastFftRead < this.fftIntervalMs) return this.cachedEnergy;
    this.lastFftRead = now;
    this.analyser.getByteFrequencyData(this.lowBins);
    const bins = Math.min(5, this.lowBins.length);
    let sum = 0;
    for (let i = 0; i < bins; i++) sum += this.lowBins[i];
    this.cachedEnergy = sum / (bins * 255);
    return this.cachedEnergy;
  }

  /** 短音效统一收口：12 个以内原音量、12～16 降音量、超过 16 才跳过。 */
  private startVoice(oscillator: OscillatorNode, envelope: GainNode, stopAt: number): void {
    if (this.activeVoices >= this.maxVoices) return;
    this.activeVoices++;
    oscillator.connect(envelope);
    envelope.connect(this.sfxHighpass);
    oscillator.onended = () => {
      oscillator.disconnect();
      envelope.disconnect();
      this.activeVoices = Math.max(0, this.activeVoices - 1);
    };
    try {
      oscillator.start();
      oscillator.stop(stopAt);
    } catch (error) {
      console.warn('[GlassRhythm] 内置打击音启动失败：', error);
      oscillator.disconnect();
      envelope.disconnect();
      this.activeVoices = Math.max(0, this.activeVoices - 1);
    }
  }

  /**
   * 命中音效：没有外部素材，用振荡器即时合成一段短促、清脆的“冰击”声。
   * Perfect 使用高频三角波，Great 略柔和，Good 使用正弦波，均不经过音乐音量 gain。
   */
  playHitSound(grade: 'PERFECT' | 'GREAT' | 'GOOD'): void {
    holdDiag.bump('soundPlays');
    const now = this.context.currentTime;
    const oscillator = this.context.createOscillator();
    const envelope = this.context.createGain();
    const strong = grade === 'PERFECT';
    const medium = grade === 'GREAT';

    oscillator.type = strong ? 'triangle' : 'sine';
    oscillator.frequency.setValueAtTime(strong ? 1180 : medium ? 960 : 780, now);
    oscillator.frequency.exponentialRampToValueAtTime(strong ? 720 : medium ? 620 : 520, now + 0.06);

    envelope.gain.setValueAtTime(0.0001, now);
    envelope.gain.exponentialRampToValueAtTime(strong ? 0.2 : medium ? 0.16 : 0.12, now + 0.004);
    envelope.gain.exponentialRampToValueAtTime(0.0001, now + 0.09);

    this.startVoice(oscillator, envelope, now + 0.1);
  }

  /**
   * 完整度奖励 / Hold 尾部轻响：比命中音更柔、更短，只作非惩罚性提示。
   * 只在用户开启“完整度奖励”或实验性有尾判尾部命中时调用。
   */
  playCompletionSound(): void {
    holdDiag.bump('soundPlays');
    const now = this.context.currentTime;
    const oscillator = this.context.createOscillator();
    const envelope = this.context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(1320, now);
    oscillator.frequency.exponentialRampToValueAtTime(990, now + 0.05);

    envelope.gain.setValueAtTime(0.0001, now);
    envelope.gain.exponentialRampToValueAtTime(0.07, now + 0.008);
    envelope.gain.exponentialRampToValueAtTime(0.0001, now + 0.07);

    this.startVoice(oscillator, envelope, now + 0.08);
  }

  play(): void {
    if (!this.buffer || this.playing) return;
    if (this.offset >= this.duration - 0.02) this.offset = 0;

    const source = this.context.createBufferSource();
    source.buffer = this.buffer;
    source.connect(this.gain);
    source.start(0, this.offset);
    this.source = source;
    this.startedAt = this.context.currentTime;
    this.playing = true;
  }

  pause(): void {
    if (!this.playing) return;
    this.offset = this.currentTime;
    this.stopSource();
    this.playing = false;
  }

  /** 停止并回到 0 秒 */
  stop(): void {
    this.stopSource();
    this.playing = false;
    this.offset = 0;
  }

  /** 在 requestAnimationFrame 中调用，统一处理自然结束 */
  tick(): void {
    if (this.playing && this.currentTime >= this.duration - 0.005) {
      this.stopSource();
      this.playing = false;
      // 停在末尾而不是回到 0，避免下一帧 note 又倒流；play() 会自动从头开始
      this.offset = this.duration;
      this.onEnded?.();
    }
  }

  private stopSource(): void {
    if (!this.source) return;
    try {
      this.source.stop();
    } catch {
      // 已经停止，忽略
    }
    this.source.disconnect();
    this.source = null;
  }
}
