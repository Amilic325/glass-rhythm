/**
 * 自定义打击音效管理器：只增加音效层，不触碰判定 / 谱面生成。
 * - 七个独立槽位，用户文件存 IndexedDB，解码后的 AudioBuffer 只在内存；
 * - tap / hold_head 的默认音来自 public/sounds/tap-default.wav（standalone 由构建脚本内联）；
 * - hold_tick / hold_tail 默认静音；Miss 保留原有合成低沉短音；
 * - 统一入口 playHitSound(result, noteType, options)；
 * - 所有声音（资源默认 / 合成回退 / 用户导入）共用短包络。
 */
import { clamp } from './random';
import { HIT_FEEDBACK_CONFIG } from './hitFeedback';
import { SoundStore, type StoredSound, type StoredSoundMap } from './soundStore';

export const HIT_SOUND_SLOT_IDS = [
  'tap_perfect',
  'tap_great',
  'tap_good',
  'hold_head',
  'hold_tick',
  'hold_tail',
  'miss',
] as const;
export type HitSoundSlotId = (typeof HIT_SOUND_SLOT_IDS)[number];

export type HitResultKind = 'perfect' | 'great' | 'good' | 'miss';
export type HitNoteKind = 'tap' | 'chord' | 'hold_head' | 'hold_tick' | 'hold_tail';

export interface HitSoundSlot {
  id: HitSoundSlotId;
  name: string;
  blob: Blob | null;
  buffer: AudioBuffer | null;
  fileName: string;
  /** 线性增益，默认 0.9；UI 用 -12dB～+6dB 相对该基准显示 */
  gain: number;
  useDefault: boolean;
}

export interface HitSoundSettings {
  volume: number;
  keepRawLength: boolean;
  /** 默认关闭：Hold 只在头部响一次；开启后 tick / tail 仅在导入自定义音时播放 */
  holdContinuous: boolean;
}

export interface HitSoundPlayOptions {
  /** 调试 / 统计用，不参与判定 */
  noteId?: string;
  /** 覆盖解析出的 playbackRate */
  rate?: number;
  /** 本次附加增益（dB），例如 Hold tick 默认比 hold_head 低 4.5dB */
  gainDb?: number;
}

export interface ImportSoundResult {
  durationSec: number;
  warning?: string;
}

export interface HitSoundStats {
  played: number;
  skippedByPolyphony: number;
  degradedByPolyphony: number;
  activeBySlot: Record<HitSoundSlotId, number>;
  activeTotal: number;
  lastPlayed: { slot: HitSoundSlotId; atMs: number } | null;
}

export interface DefaultSoundInfo {
  loaded: boolean;
  source: string;
  duration: number;
  status: 'loading' | 'ready' | 'failed';
  error: string | null;
  /** AudioBuffer 解码后的原始峰值，供混音预算核对。 */
  peak: number;
  /** 默认资源被裁掉的前置静音毫秒数。 */
  trimmedMs: number;
}

export interface HitSoundTraceEntry {
  phase: 'entry' | 'start:before' | 'start:after' | 'start:error' | 'skip' | 'merge' | 'degrade' | 'resume:fail' | 'error';
  slot?: HitSoundSlotId;
  result?: HitResultKind;
  noteType?: HitNoteKind;
  hasBuffer?: boolean;
  ctxTime?: number;
  ctxState?: string;
  error?: string;
  atMs: number;
}

const SETTINGS_KEY = 'rhythm.hitSoundSettings';
/** 音效侧响度预算：槽位 0.9 × 全局 0.9；音乐侧 0.45，差 6dB。 */
const DEFAULT_GAIN = 0.9;
const DEFAULT_VOLUME = 0.9;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 高物量专项：8 个以内原音量，8～10 降 3dB，超过 10 才跳过，避免节点爆炸。 */
const SOFT_POLYPHONY = 8;
const MAX_POLYPHONY = 10;
/** 高物量下同槽位 20ms 内的相邻触发合并，避免叠成噪音与 CPU 峰值。 */
const MERGE_WINDOW_SEC = 0.02;
const TRACE_LIMIT = 240;
/** 默认资源音前面叠 8ms 极短高频瞬态，增强起音脆感。 */
const TRANSIENT_HZ = 2400;
const TRANSIENT_END_HZ = 1800;
const TRANSIENT_SEC = 0.008;
const TRANSIENT_RATIO = 0.18;
const ALLOWED_EXT = ['mp3', 'wav', 'ogg', 'm4a'] as const;
const LONG_SOUND_WARNING = '音效较长，连打时可能糊，建议裁剪到 1 秒内';
const RAW_LENGTH_HINT = '可能影响连打清晰度';
/** 默认使用新资源音的槽位；其余槽位保持合成音或静音策略。 */
const DEFAULT_BUFFER_SLOTS: ReadonlySet<HitSoundSlotId> = new Set([
  'tap_perfect',
  'tap_great',
  'tap_good',
  'hold_head',
]);
/** 默认静音：只有在用户导入自定义音效且显式开启持续音效时才发声。 */
const SILENT_BY_DEFAULT_SLOTS: ReadonlySet<HitSoundSlotId> = new Set(['hold_tick', 'hold_tail']);
/** 构建脚本 / 云端页面注入的内联资源；源码本身不硬编码 base64。 */
const EMBEDDED_DEFAULT_KEY = '__DEFAULT_TAP_SOUND_BASE64__';
const DEFAULT_RESOURCE_PATH = 'sounds/tap-default.wav';

const SLOT_NAMES: Record<HitSoundSlotId, string> = {
  tap_perfect: 'Tap Perfect',
  tap_great: 'Tap Great',
  tap_good: 'Tap Good',
  hold_head: 'Hold Head',
  hold_tick: 'Hold Tick',
  hold_tail: 'Hold Tail',
  miss: 'Miss',
};

interface DefaultVoice {
  waveform: OscillatorType;
  startHz: number;
  endHz: number;
  /** 进入总线前的峰值，最终还会乘槽位增益 × 全局音量 */
  peak: number;
  /** 合成音的虚拟时长，短包络会把它裁到 120ms */
  duration: number;
}

const DEFAULT_VOICES: Record<HitSoundSlotId, DefaultVoice> = {
  tap_perfect: { waveform: 'triangle', startHz: 1180, endHz: 720, peak: 0.2, duration: 0.1 },
  tap_great: { waveform: 'sine', startHz: 960, endHz: 620, peak: 0.16, duration: 0.1 },
  tap_good: { waveform: 'sine', startHz: 780, endHz: 520, peak: 0.12, duration: 0.1 },
  hold_head: { waveform: 'triangle', startHz: 880, endHz: 620, peak: 0.15, duration: 0.12 },
  hold_tick: { waveform: 'sine', startHz: 560, endHz: 480, peak: 0.08, duration: 0.08 },
  hold_tail: { waveform: 'sine', startHz: 1320, endHz: 990, peak: 0.09, duration: 0.09 },
  miss: { waveform: 'sine', startHz: 165, endHz: 92, peak: 0.11, duration: 0.14 },
};

function makeDefaultSlot(id: HitSoundSlotId): HitSoundSlot {
  return {
    id,
    name: SLOT_NAMES[id],
    blob: null,
    buffer: null,
    fileName: '',
    gain: DEFAULT_GAIN,
    useDefault: true,
  };
}

function normalizeGain(value: unknown): number {
  const gain = Number(value);
  if (!Number.isFinite(gain) || gain <= 0) return DEFAULT_GAIN;
  return clamp(gain, 0.05, 2);
}

function dbToGain(db: number): number {
  return DEFAULT_GAIN * Math.pow(10, clamp(db, -12, 6) / 20);
}

function gainToDb(gain: number): number {
  const safe = Number.isFinite(gain) && gain > 0 ? gain : DEFAULT_GAIN;
  return clamp(Math.round(20 * Math.log10(safe / DEFAULT_GAIN)), -12, 6);
}

function defaultStored(id: HitSoundSlotId): StoredSound {
  return { blob: null, fileName: '', gain: DEFAULT_GAIN, useDefault: true };
}

function isAllowedSoundFile(file: File): boolean {
  const ext = (file.name.split('.').pop() ?? '').toLowerCase();
  const extOk = (ALLOWED_EXT as readonly string[]).includes(ext);
  const type = file.type.toLowerCase();
  const mimeOk = !type || type.startsWith('audio/') || type === 'application/ogg';
  return extOk && mimeOk;
}

/** 统一短包络：4ms attack，120ms 内指数衰减到 -60dB；保留原始长度时只在尾部淡出。 */
function applyEnvelope(param: AudioParam, now: number, duration: number, keepRaw: boolean): number {
  const safeDuration = Math.max(0.012, duration);
  const attack = Math.min(0.004, safeDuration / 2);
  param.cancelScheduledValues(now);
  param.setValueAtTime(0.0001, now);
  param.exponentialRampToValueAtTime(1, now + attack);
  if (keepRaw) {
    const fadeStart = now + Math.max(attack, safeDuration - 0.08);
    param.setValueAtTime(1, fadeStart);
    param.exponentialRampToValueAtTime(0.001, now + safeDuration);
    return safeDuration;
  }
  const end = Math.min(safeDuration, 0.12);
  if (end > attack) param.exponentialRampToValueAtTime(0.001, now + end);
  return end;
}

function readSettings(): HitSoundSettings {
  const fallback: HitSoundSettings = {
    volume: DEFAULT_VOLUME,
    keepRawLength: false,
    holdContinuous: false,
  };
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<HitSoundSettings>;
    const volume = Number(parsed.volume);
    return {
      volume: Number.isFinite(volume) ? clamp(volume, 0, 1) : DEFAULT_VOLUME,
      keepRawLength: parsed.keepRawLength === true,
      // 旧配置没有该字段 → 默认关闭，保持原有“Hold 只响头”听感
      holdContinuous: parsed.holdContinuous === true,
    };
  } catch {
    return fallback;
  }
}

export class HitSoundManager {
  readonly context: AudioContext;
  readonly store: SoundStore;
  private readonly destination: AudioNode;
  private readonly slots: Record<HitSoundSlotId, HitSoundSlot>;
  private settings: HitSoundSettings;
  private readonly activeBySlot: Record<HitSoundSlotId, number>;
  private activeTotal = 0;
  private played = 0;
  private skippedByPolyphony = 0;
  private degradedByPolyphony = 0;
  private lastPlayed: { slot: HitSoundSlotId; atMs: number } | null = null;
  private readonly lastSlotAt: Partial<Record<HitSoundSlotId, number>> = {};
  private highDensity = false;
  private lowFx = false;
  private mergedByDensity = 0;
  private initialized = false;
  /** 启动时预解码的新默认 Tap 音；加载失败时为 null，回退合成默认音。 */
  private defaultTapBuffer: AudioBuffer | null = null;
  private defaultTapSource: 'embedded' | 'fetch' | 'none' | 'diagnostic' = 'none';
  private defaultStatus: DefaultSoundInfo['status'] = 'loading';
  private defaultError: string | null = null;
  private defaultPeak = 0;
  private defaultTrimmedMs = 0;
  private testToneBackup: { buffer: AudioBuffer | null; source: string; trimmedMs: number } | null = null;
  private debugLogging = false;
  private readonly trace: HitSoundTraceEntry[] = [];

  constructor(context: AudioContext, destination: AudioNode, store: SoundStore = new SoundStore()) {
    this.context = context;
    this.destination = destination;
    this.store = store;
    this.settings = readSettings();
    this.slots = {} as Record<HitSoundSlotId, HitSoundSlot>;
    this.activeBySlot = {} as Record<HitSoundSlotId, number>;
    for (const id of HIT_SOUND_SLOT_IDS) {
      this.slots[id] = makeDefaultSlot(id);
      this.activeBySlot[id] = 0;
    }
  }

  /** 启动时从 IndexedDB 读取所有槽位并预解码；解码失败只回退该槽位，不阻断游戏。 */
  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await this.reloadDefaultSound();
    const stored: StoredSoundMap = await this.store.getAll();
    for (const id of HIT_SOUND_SLOT_IDS) {
      const record = stored[id];
      if (!record) continue;
      const slot = this.slots[id];
      slot.gain = normalizeGain(record.gain);
      if (record.useDefault === false && record.blob) {
        try {
          slot.buffer = await this.decode(record.blob);
          slot.blob = record.blob;
          slot.fileName = record.fileName || '自定义音效';
          slot.useDefault = false;
        } catch (error) {
          console.warn(`[GlassRhythm] 音效槽位 ${id} 解码失败，已回退默认音：`, error);
          this.resetSlot(id);
          await this.store.set(id, defaultStored(id));
        }
      } else {
        this.resetSlot(id);
        slot.gain = normalizeGain(record.gain);
      }
    }
  }

  /** 诊断用：新默认音是否已预解码、来源、时长与加载状态。 */
  getDefaultSoundInfo(): Readonly<DefaultSoundInfo> {
    return {
      loaded: !!this.defaultTapBuffer,
      source: this.defaultTapSource,
      duration: this.defaultTapBuffer?.duration ?? 0,
      status: this.defaultStatus,
      error: this.defaultError,
      peak: Number(this.defaultPeak.toFixed(4)),
      trimmedMs: Number(this.defaultTrimmedMs.toFixed(1)),
    };
  }

  /**
   * 裁掉资源音开头超过 5ms 的静音。默认 tap-default.wav 前方约 170ms 静音，
   * 不裁切会被 120ms 短包络整个截掉，表现就是“偶尔完全不响”。
   */
  private static trimLeadingSilence(buffer: AudioBuffer, context: AudioContext): {
    buffer: AudioBuffer;
    trimmedMs: number;
  } {
    const window = Math.max(1, Math.floor(buffer.sampleRate * 0.005));
    const rmsThreshold = 0.02;
    let first = buffer.length;
    for (let start = 0; start + window <= buffer.length; start += window) {
      let sum = 0;
      for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const data = buffer.getChannelData(channel);
        for (let i = start; i < start + window; i++) sum += data[i] * data[i];
      }
      const rms = Math.sqrt(sum / (window * buffer.numberOfChannels));
      if (rms > rmsThreshold) {
        first = start;
        break;
      }
    }
    if (first === 0 || first + window > buffer.length) {
      return { buffer, trimmedMs: 0 };
    }
    const frames = buffer.length - first;
    const trimmed = context.createBuffer(buffer.numberOfChannels, frames, buffer.sampleRate);
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      trimmed.copyToChannel(buffer.getChannelData(channel).slice(first), channel);
    }
    return { buffer: trimmed, trimmedMs: (first / buffer.sampleRate) * 1000 };
  }

  private static bufferPeak(buffer: AudioBuffer | null): number {
    if (!buffer) return 0;
    let peak = 0;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const data = buffer.getChannelData(channel);
      for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
    }
    return peak;
  }

  /** 重新加载默认资源；启动与探针模拟加载失败时都走这里。失败只警告，不阻断游戏。 */
  async reloadDefaultSound(): Promise<void> {
    this.defaultTapBuffer = null;
    this.defaultTapSource = 'none';
    this.defaultStatus = 'loading';
    this.defaultError = null;
    try {
      const embedded = (window as unknown as Record<string, unknown>)[EMBEDDED_DEFAULT_KEY];
      let blob: Blob;
      if (typeof embedded === 'string' && embedded.length > 0) {
        const binary = atob(embedded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        blob = new Blob([bytes], { type: 'audio/wav' });
        this.defaultTapSource = 'embedded';
      } else {
        const response = await fetch(new URL(DEFAULT_RESOURCE_PATH, document.baseURI).href);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        blob = await response.blob();
        this.defaultTapSource = 'fetch';
      }
      const decoded = await this.decode(blob);
      const trimmed = HitSoundManager.trimLeadingSilence(decoded, this.context);
      this.defaultTapBuffer = trimmed.buffer;
      this.defaultTrimmedMs = trimmed.trimmedMs;
      this.defaultPeak = HitSoundManager.bufferPeak(this.defaultTapBuffer);
      this.defaultStatus = 'ready';
    } catch (error) {
      this.defaultTapBuffer = null;
      this.defaultPeak = 0;
      this.defaultTrimmedMs = 0;
      this.defaultTapSource = 'none';
      this.defaultStatus = 'failed';
      this.defaultError = error instanceof Error ? error.message : String(error);
      console.warn('[HITSOUND] 默认 Tap 音效加载失败，已回退合成默认音：', error);
    }
  }

  getSlot(id: HitSoundSlotId): Readonly<HitSoundSlot> {
    return this.slots[id];
  }

  getSettings(): Readonly<HitSoundSettings> {
    return { ...this.settings };
  }

  getStats(): HitSoundStats {
    return {
      played: this.played,
      skippedByPolyphony: this.skippedByPolyphony,
      degradedByPolyphony: this.degradedByPolyphony,
      activeBySlot: { ...this.activeBySlot },
      activeTotal: this.activeTotal,
      lastPlayed: this.lastPlayed ? { ...this.lastPlayed } : null,
    };
  }

  /** 探针开关：开启后把每个关键节点同时输出到 console.debug。 */
  setDebugLogging(enabled: boolean): void {
    this.debugLogging = enabled === true;
  }

  getTrace(): readonly HitSoundTraceEntry[] {
    return this.trace.slice();
  }

  private pushTrace(entry: Omit<HitSoundTraceEntry, 'atMs'>): void {
    const full: HitSoundTraceEntry = { ...entry, atMs: Date.now() };
    this.trace.push(full);
    if (this.trace.length > TRACE_LIMIT) this.trace.splice(0, this.trace.length - TRACE_LIMIT);
    if (this.debugLogging) console.debug('[HITSOUND]', full);
  }

  /**
   * 诊断用：把默认 Tap 缓冲换成 1kHz / 50ms 正弦，验证“测试音能否听见”。
   * 关闭时恢复原资源，不改变 IndexedDB 中的自定义音效。
   */
  setDiagnosticTone(enabled: boolean): Readonly<DefaultSoundInfo> {
    if (enabled) {
      if (!this.testToneBackup) {
        this.testToneBackup = {
          buffer: this.defaultTapBuffer,
          source: this.defaultTapSource,
          trimmedMs: this.defaultTrimmedMs,
        };
        const rate = this.context.sampleRate;
        const frames = Math.max(1, Math.floor(rate * 0.05));
        const buffer = this.context.createBuffer(1, frames, rate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < frames; i++) data[i] = Math.sin((2 * Math.PI * 1000 * i) / rate) * 0.85;
        this.defaultTapBuffer = buffer;
        this.defaultTrimmedMs = 0;
        this.defaultPeak = HitSoundManager.bufferPeak(buffer);
        this.defaultTapSource = 'diagnostic';
        this.defaultStatus = 'ready';
        this.defaultError = null;
      }
    } else if (this.testToneBackup) {
      this.defaultTapBuffer = this.testToneBackup.buffer;
      this.defaultPeak = HitSoundManager.bufferPeak(this.defaultTapBuffer);
      this.defaultTrimmedMs = this.testToneBackup.trimmedMs;
      this.defaultTapSource = this.testToneBackup.source as typeof this.defaultTapSource;
      this.defaultStatus = this.defaultTapBuffer ? 'ready' : 'failed';
      this.testToneBackup = null;
    }
    return this.getDefaultSoundInfo();
  }

  /** 高物量音效限流：只影响同槽位合并，不改变默认音与包络。 */
  setHighDensity(enabled: boolean): void {
    this.highDensity = enabled;
  }

  /**
   * 低特效命中音：默认音仍走预解码 AudioBuffer，只跳过 8ms 高频瞬态，
   * 每次命中少创建 1 个振荡器 + 2 个 GainNode。不改变音量与判定。
   */
  setLowFx(enabled: boolean): void {
    this.lowFx = enabled;
  }

  /** 混音 / 调度诊断快照，不改变播放状态。 */
  getMixStatus(): Readonly<Record<string, unknown>> {
    return {
      contextState: this.context.state,
      defaultSound: this.getDefaultSoundInfo(),
      gains: {
        slotDefault: DEFAULT_GAIN,
        globalVolume: this.settings.volume,
        effective: DEFAULT_GAIN * this.settings.volume,
      },
      polyphony: {
        active: this.activeTotal,
        soft: SOFT_POLYPHONY,
        max: MAX_POLYPHONY,
        skipped: this.skippedByPolyphony,
        degraded: this.degradedByPolyphony,
        mergedByDensity: this.mergedByDensity,
      },
      destination: this.destination?.constructor?.name ?? 'unknown',
      traceCount: this.trace.length,
    };
  }

  hasCustomSounds(): boolean {
    return HIT_SOUND_SLOT_IDS.some((id) => !this.slots[id].useDefault && !!this.slots[id].buffer);
  }

  get warningText(): string {
    return RAW_LENGTH_HINT;
  }

  async resumeAudio(): Promise<boolean> {
    try {
      if (this.context.state !== 'running') await this.context.resume();
      return this.context.state === 'running';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[HITSOUND] AudioContext resume 失败，请再次点击或触摸页面：', message);
      this.pushTrace({ phase: 'resume:fail', ctxState: this.context.state, error: message });
      return false;
    }
  }

  async importFile(id: HitSoundSlotId, file: File): Promise<ImportSoundResult> {
    await this.resumeAudio();
    if (!isAllowedSoundFile(file)) throw new Error('不支持的格式');
    if (file.size > MAX_FILE_BYTES) {
      throw new Error('文件过大，请使用短音效（建议 <1 秒）');
    }
    let buffer: AudioBuffer;
    try {
      buffer = await this.decode(file);
    } catch {
      throw new Error('无法解码该音频，请换一个文件');
    }
    const slot = this.slots[id];
    slot.blob = file;
    slot.buffer = buffer;
    slot.fileName = file.name;
    slot.useDefault = false;
    await this.persist(id);
    return {
      durationSec: buffer.duration,
      warning: buffer.duration > 2 ? LONG_SOUND_WARNING : undefined,
    };
  }

  async restoreDefault(id: HitSoundSlotId): Promise<void> {
    this.resetSlot(id);
    await this.store.set(id, defaultStored(id));
  }

  async restoreAllDefaults(): Promise<void> {
    for (const id of HIT_SOUND_SLOT_IDS) this.resetSlot(id);
    for (const id of HIT_SOUND_SLOT_IDS) await this.store.set(id, defaultStored(id));
  }

  async clearAll(): Promise<void> {
    await this.store.clear();
    for (const id of HIT_SOUND_SLOT_IDS) this.resetSlot(id);
  }

  setVolume(value: number): void {
    this.settings.volume = Number.isFinite(value) ? clamp(value, 0, 1) : DEFAULT_VOLUME;
    this.persistSettings();
  }

  setKeepRawLength(enabled: boolean): void {
    this.settings.keepRawLength = enabled === true;
    this.persistSettings();
  }

  /** Hold 持续音效开关：关闭时 tick / tail 静音；开启时仍只对已导入的自定义音生效。 */
  setHoldContinuous(enabled: boolean): void {
    this.settings.holdContinuous = enabled === true;
    this.persistSettings();
  }

  getHoldContinuous(): boolean {
    return this.settings.holdContinuous;
  }

  /** dB 滑块值（-12～+6，0dB 对应默认线性增益 0.8）；实时写入槽位与 IndexedDB。 */
  async setGainDb(id: HitSoundSlotId, db: number): Promise<number> {
    const value = dbToGain(db);
    this.slots[id].gain = value;
    await this.persist(id);
    return gainToDb(value);
  }

  getGainDb(id: HitSoundSlotId): number {
    return gainToDb(this.slots[id].gain);
  }

  async preview(id: HitSoundSlotId): Promise<void> {
    await this.resumeAudio();
    this.playSlot(id, { rate: 1, gainDb: 0 });
  }

  /**
   * 统一播放接口。result 使用小写四档；noteType 区分 Tap/Chord/Hold 各阶段。
   * options.rate / gainDb 用于内部覆盖，不参与任何判定计算。
   */
  playHitSound(result: HitResultKind, noteType: HitNoteKind, options: HitSoundPlayOptions = {}): void {
    try {
      const resolved = this.resolve(result, noteType, options);
      if (!resolved) {
        this.pushTrace({ phase: 'skip', result, noteType, ctxTime: this.context.currentTime });
        return;
      }
      const playAt = this.context.currentTime;
      if (this.highDensity) {
        const last = this.lastSlotAt[resolved.slot];
        if (last !== undefined && playAt - last < MERGE_WINDOW_SEC) {
          this.mergedByDensity++;
          this.pushTrace({ phase: 'merge', slot: resolved.slot, ctxTime: playAt });
          return;
        }
        this.lastSlotAt[resolved.slot] = playAt;
      }
      const slot = this.slots[resolved.slot];
      const hasBuffer = !slot.useDefault && !!slot.buffer
        ? true
        : DEFAULT_BUFFER_SLOTS.has(resolved.slot) && !!this.defaultTapBuffer;
      this.pushTrace({
        phase: 'entry', slot: resolved.slot, result, noteType, hasBuffer,
        ctxTime: this.context.currentTime, ctxState: this.context.state,
      });
      if (this.context.state !== 'running') void this.resumeAudio();
      if (!hasBuffer && this.defaultStatus !== 'ready') {
        console.warn('[HITSOUND] 默认音未就绪，本次使用合成兜底音：', this.getDefaultSoundInfo());
      }
      this.playSlot(resolved.slot, { rate: resolved.rate, gainDb: resolved.gainDb, noteId: options.noteId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[GlassRhythm] 打击音效播放失败：', { result, noteType, options, error: message });
      this.pushTrace({ phase: 'error', result, noteType, error: message });
    }
  }

  private resolve(
    result: HitResultKind,
    noteType: HitNoteKind,
    options: HitSoundPlayOptions,
  ): { slot: HitSoundSlotId; rate: number; gainDb: number } | null {
    const rate = options.rate ?? 1;
    const gainDb = options.gainDb ?? 0;
    if (SILENT_BY_DEFAULT_SLOTS.has(noteType as HitSoundSlotId)) {
      const id = noteType as HitSoundSlotId;
      // 默认静音；只有显式开启持续音效且用户导入了该槽位才发声。
      // tick 比 hold_head 低 4.5dB（约 0.6 倍），避免与头部音叠成噪音。
      if (!this.settings.holdContinuous || this.slots[id].useDefault) return null;
      return { slot: id, rate, gainDb: gainDb - (id === 'hold_tick' ? 4.5 : 0) };
    }
    if (result === 'miss') return { slot: 'miss', rate, gainDb };
    if (noteType === 'hold_head') {
      // Hold 头只有一个槽位；Great/Good 用 playbackRate 微调，不改变判定结果
      const headRate = result === 'great' ? 0.95 : result === 'good' ? 0.9 : 1;
      return { slot: 'hold_head', rate: options.rate ?? headRate, gainDb };
    }
    if (result === 'great' || result === 'good') {
      const dedicated = result === 'great' ? 'tap_great' : 'tap_good';
      // 用户单独导入了该判定槽位 → 原速播放；否则回退 tap_perfect 并微调音高
      if (!this.slots[dedicated].useDefault) return { slot: dedicated, rate, gainDb };
      return { slot: 'tap_perfect', rate: options.rate ?? (result === 'great' ? 0.95 : 0.9), gainDb };
    }
    return { slot: 'tap_perfect', rate, gainDb };
  }

  private playSlot(id: HitSoundSlotId, options: HitSoundPlayOptions): void {
    const slot = this.slots[id];
    const rate = clamp(options.rate ?? 1, 0.5, 2);
    const busGain = slot.gain * this.settings.volume * Math.pow(10, (options.gainDb ?? 0) / 20);
    const now = this.context.currentTime;

    // 用户自定义优先；未导入时 tap / hold_head 使用预解码的新默认资源音。
    if (!slot.useDefault && slot.buffer) {
      this.playBuffer(slot.buffer, id, rate, busGain, now, false);
      return;
    }
    if (slot.useDefault && DEFAULT_BUFFER_SLOTS.has(id) && this.defaultTapBuffer) {
      this.playBuffer(this.defaultTapBuffer, id, rate, busGain, now, true);
      return;
    }

    const voice = DEFAULT_VOICES[id];
    const oscillator = this.context.createOscillator();
    oscillator.type = voice.waveform;
    oscillator.frequency.setValueAtTime(voice.startHz * rate, now);
    oscillator.frequency.exponentialRampToValueAtTime(voice.endHz * rate, now + voice.duration);
    const envelope = this.context.createGain();
    const amp = this.context.createGain();
    amp.gain.value = busGain * voice.peak;
    const playDuration = applyEnvelope(envelope.gain, now, voice.duration, this.settings.keepRawLength);
    this.startVoice(id, oscillator, envelope, amp, now, now + playDuration + 0.002);
  }

  /** 资源音（用户导入或新默认音）统一接入同一条短包络链路。 */
  private playBuffer(
    buffer: AudioBuffer,
    id: HitSoundSlotId,
    rate: number,
    busGain: number,
    now: number,
    addTransient: boolean,
  ): void {
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    const envelope = this.context.createGain();
    const amp = this.context.createGain();
    amp.gain.value = busGain;
    const naturalDuration = buffer.duration / rate;
    const playDuration = applyEnvelope(envelope.gain, now, naturalDuration, this.settings.keepRawLength);
    this.startVoice(id, source, envelope, amp, now, now + playDuration + 0.002);
    if (addTransient && !(this.lowFx && HIT_FEEDBACK_CONFIG.lowFxSkipSoundTransient)) {
      this.playTransient(id, busGain, now);
    }
  }

  /** 8ms 高频瞬态：只给默认资源音加“脆感”，自定义音效保持用户原貌。 */
  private playTransient(id: HitSoundSlotId, busGain: number, now: number): void {
    const osc = this.context.createOscillator();
    // 探针据此排除瞬态振荡器，避免把“脆感”误判成重复命中音。
    (osc as unknown as { __grTransient?: boolean }).__grTransient = true;
    osc.type = 'sine';
    osc.frequency.setValueAtTime(TRANSIENT_HZ, now);
    osc.frequency.exponentialRampToValueAtTime(TRANSIENT_END_HZ, now + TRANSIENT_SEC);
    const envelope = this.context.createGain();
    const amp = this.context.createGain();
    amp.gain.value = busGain * TRANSIENT_RATIO;
    envelope.gain.setValueAtTime(0.0001, now);
    envelope.gain.exponentialRampToValueAtTime(1, now + 0.001);
    envelope.gain.exponentialRampToValueAtTime(0.001, now + TRANSIENT_SEC);
    this.startVoice(id, osc, envelope, amp, now, now + TRANSIENT_SEC + 0.002);
  }

  /**
   * 12 个以内原音量；12～16 降 3dB 继续播；超过 16 才跳过。
   * 每个音独立 source，start 前后都有日志，start 抛错时清理节点并计数。
   */
  private startVoice(
    id: HitSoundSlotId,
    source: AudioScheduledSourceNode,
    envelope: GainNode,
    amp: GainNode,
    now: number,
    stopAt: number,
  ): void {
    if (this.activeTotal >= MAX_POLYPHONY) {
      this.skippedByPolyphony++;
      this.pushTrace({ phase: 'skip', slot: id, ctxTime: now, ctxState: this.context.state });
      source.disconnect();
      envelope.disconnect();
      amp.disconnect();
      return;
    }
    if (this.activeTotal >= SOFT_POLYPHONY) {
      amp.gain.value *= 0.7;
      this.degradedByPolyphony++;
      this.pushTrace({ phase: 'degrade', slot: id, ctxTime: now, ctxState: this.context.state });
    }
    this.activeBySlot[id]++;
    this.activeTotal++;
    this.played++;
    this.lastPlayed = { slot: id, atMs: Date.now() };
    source.connect(envelope);
    envelope.connect(amp);
    amp.connect(this.destination);
    source.onended = () => {
      source.disconnect();
      envelope.disconnect();
      amp.disconnect();
      this.activeBySlot[id] = Math.max(0, this.activeBySlot[id] - 1);
      this.activeTotal = Math.max(0, this.activeTotal - 1);
    };
    this.pushTrace({ phase: 'start:before', slot: id, ctxTime: now, ctxState: this.context.state });
    try {
      source.start(now);
      this.pushTrace({ phase: 'start:after', slot: id, ctxTime: now, ctxState: this.context.state });
      source.stop(stopAt);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.pushTrace({ phase: 'start:error', slot: id, ctxTime: now, ctxState: this.context.state, error: message });
      console.error('[GlassRhythm] 音效节点 start 失败：', { slot: id, error: message });
      source.disconnect();
      envelope.disconnect();
      amp.disconnect();
      this.activeBySlot[id] = Math.max(0, this.activeBySlot[id] - 1);
      this.activeTotal = Math.max(0, this.activeTotal - 1);
    }
  }

  private resetSlot(id: HitSoundSlotId): void {
    const slot = this.slots[id];
    slot.blob = null;
    slot.buffer = null;
    slot.fileName = '';
    slot.gain = DEFAULT_GAIN;
    slot.useDefault = true;
  }

  private async decode(blob: Blob): Promise<AudioBuffer> {
    const data = await blob.arrayBuffer();
    return await this.context.decodeAudioData(data);
  }

  private async persist(id: HitSoundSlotId): Promise<void> {
    const slot = this.slots[id];
    const record: StoredSound = {
      blob: slot.useDefault ? null : slot.blob,
      fileName: slot.useDefault ? '' : slot.fileName,
      gain: slot.gain,
      useDefault: slot.useDefault,
    };
    await this.store.set(id, record);
  }

  private persistSettings(): void {
    try {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
    } catch {
      // 隐私模式 / file:// 下静默忽略，功能仍可在本次会话使用
    }
  }
}

/** 供测试与诊断使用：不需要真实文件时也能验证槽位映射与包络统计。 */
export function resolveHitSoundSlot(
  result: HitResultKind,
  noteType: HitNoteKind,
  customSlots: readonly HitSoundSlotId[] = [],
  holdContinuous = false,
): HitSoundSlotId | null {
  const flags = new Set(customSlots);
  if (noteType === 'hold_tick' || noteType === 'hold_tail') {
    return holdContinuous && flags.has(noteType) ? noteType : null;
  }
  if (result === 'miss') return 'miss';
  if (noteType === 'hold_head') return 'hold_head';
  if (result === 'great' && flags.has('tap_great')) return 'tap_great';
  if (result === 'good' && flags.has('tap_good')) return 'tap_good';
  return 'tap_perfect';
}
