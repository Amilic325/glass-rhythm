/**
 * 下落渲染 + 判定状态机。Hold 是原子对象：头 / 体 / 尾一起存在，一起消失。
 * - 时间：所有判定使用 AudioContext 换算出的音乐时间，按键事件里立即结算；
 * - 状态：pending → judged(HIT/BARELY/MISS) → resolved，判定后永久移出可判定列表；
 * - 无尾判（默认）：Hold 命中后必须按住到 tailTime，提前松手判 Miss；到 tail 后无需卡时机松手；
 * - 有尾判：命中 head 后还需在 tailTime ± 窗口内松手，早晚都会断连；tail 位置复用 hold-tail 显示尾巴 note；
 * - 调试：最近判定、当前可判定列表与重复判定异常都可通过 getDebugState() 读取。
 */
import { holdDiag } from './holdDiag';
import { HIT_FEEDBACK_CONFIG, isCoarsePointer } from './hitFeedback';
import {
  JUDGE_WINDOW_PRESETS,
  DEFAULT_JUDGE_MODE,
  normalizeJudgeMode,
  resolveJudgeWindows,
  type JudgeMode,
  type JudgeWindowSeconds,
} from './judgeWindows';
import type {
  ChartNote, HoldMode, HoldNote, JudgePreset, JudgeWindows,
  NoteResult, NoteStatus, NoteType, TailResult,
} from './types';

export { JUDGE_WINDOW_PRESETS, DEFAULT_JUDGE_MODE };
export type { JudgeMode };

export type Grade = 'PERFECT' | 'GREAT' | 'GOOD' | 'MISS';
/** 四档判定的规范结果：事件里的小写 result 字段，供 Combo / 结算订阅 */
export type Judgement = 'perfect' | 'great' | 'good' | 'miss';
/** 'full' 是历史设置值，入口处归一化为 'with-tail'。 */
export type TailMode = HoldMode | 'full';
export type DecisionResult = 'HIT' | 'BARELY' | 'MISS' | 'PERFECT' | 'GREAT' | 'GOOD' | 'ANOMALY';

/**
 * 判定结果事件：在原有视觉字段（grade / delta / decision）上扩展规范字段。
 * - result 为四档小写枚举，noteId / lane / type / deltaMs 直接供结算与 Combo 使用；
 * - decision 保留旧的大写判定枚举，只用于调试面板与既有视觉逻辑；
 * - delta 仍为秒，deltaMs 为毫秒，二者同源，不重复计算。
 */
export interface HitResult {
  note: ChartNote;
  noteId: string;
  type: NoteType;
  lane: number;
  delta: number;
  deltaMs: number;
  result: Judgement;
  grade: Grade;
  decision: DecisionResult;
  /** 判定来源：手动输入 / Auto Play 自动判定源（旧事件缺省为 manual） */
  source?: 'auto' | 'manual';
}

/**
 * 尾部 / 按住失败事件。只通知外部（Combo / 结算），不改动 note 的头判结果。
 * mode='no-tail' 且 outcome=MISS 表示中途松手；'with-tail' 是尾判失败；
 * 'allow-release' 的 MISS 表示 tailTime 时未按住。
 * reason: grace = 窗口内完成；early = 早于窗口；late = 超时；not-held = 尾部未按住。
 */
export interface TailResultEvent {
  note: HoldNote;
  lane: number;
  outcome: 'HIT' | 'MISS';
  reason: 'grace' | 'early' | 'late' | 'not-held';
  deltaMs: number;
  mode: HoldMode;
  /** 判定来源：手动松手 / Auto Play 系统接管（旧事件缺省为 manual） */
  source?: 'auto' | 'manual';
}

export interface DecisionRecord {
  noteId: string;
  lane: number;
  deltaMs: number;
  result: DecisionResult;
  at: number;
}

export interface DebugSnapshot {
  recent: DecisionRecord[];
  pending: { id: string; time: number; lane: number; type: NoteType; tailTime?: number }[];
  anomalies: number;
  /** headY < tailY 的方向反转次数（正常渲染应为 0） */
  directionReversals: number;
  tailMode: HoldMode;
  tailWindowMs: number;
  holdHitMs: number;
  holdBarelyMs: number;
}

export interface NoteStateSnapshot {
  status: NoteStatus;
  result: NoteResult;
  judged: boolean;
  tailResult: TailResult;
  holdBroken: boolean;
}

/** Hold 持续体基准高度（px）：几何只写 transform，高度用 scaleY 表达，避免每帧改 CSS 变量触发布局 */
export const HOLD_BODY_BASE_HEIGHT = 100;
/** 视口裁剪余量：只绘制接近轨道的片段，长 Hold 不再生成数千像素高的合成层 */
const HOLD_VIEW_TOP_PAD = 80;
const HOLD_VIEW_BOTTOM_PAD = 56;

/** 池化 note 元素上的写入缓存：同值不重复写 DOM。 */
type CachedNoteElement = HTMLElement & {
  __grY?: number;
  __grOpacity?: string;
  __grNear?: boolean;
  __grHolding?: boolean;
  __grTailNear?: boolean;
  __grUnheld?: boolean;
  __grTailCheck?: boolean;
  __grHoldTop?: string;
  __grHoldHeight?: string;
  __grHoldTailTop?: string;
  __grHoldBody?: HTMLElement;
  __grHoldTail?: HTMLElement;
  __grBodyTransform?: string;
  __grTailTransform?: string;
  __grBodyTopQ?: number;
  __grBodyHeightQ?: number;
  __grTailTopQ?: number;
};

/** 命中闪光独立的合成层：一次创建、常驻复用，命中时只切 class。 */
type CachedLaneElement = HTMLElement & {
  __grFlash?: HTMLElement;
  __grPressParity?: number;
  __grStrongParity?: number;
};

/** 判定窗口配置（秒）。miss 为可命中的最外边界，超出即未击中。 */
export type JudgeWindow = JudgeWindowSeconds;

/**
 * 四档窗口预设与解析集中在 judgeWindows.ts；难度不再提供强制窗口。
 * 面板最终档位（含 custom）由 setJudgeWindows() 写入，分档逻辑保持原样。
 */

/** 按毫秒绝对值分档；窗口边界闭合，Perfect / Great / Good 不会重叠。 */
export function classifyJudgement(absMs: number, window: JudgeWindow): Judgement {
  if (absMs <= window.perfect * 1000) return 'perfect';
  if (absMs <= window.great * 1000) return 'great';
  if (absMs <= window.good * 1000) return 'good';
  return 'miss';
}

/** 流速：approachTime 是 note 从出现到判定线的真实秒数（只影响视觉映射） */
export const DEFAULT_APPROACH_TIME = 0.8;
export const MIN_APPROACH_TIME = 0.35;
export const MAX_APPROACH_TIME = 1.6;

/** 把任意输入收敛到合法的 approachTime；非法值回落到默认值 */
export function clampApproachTime(seconds: number): number {
  if (!Number.isFinite(seconds)) return DEFAULT_APPROACH_TIME;
  return Math.min(MAX_APPROACH_TIME, Math.max(MIN_APPROACH_TIME, seconds));
}

/** UI 倍率 → approachTime：0.80 / 倍率，再 clamp 到 0.35–1.60s */
export function multiplierToApproachTime(multiplier: number): number {
  if (!Number.isFinite(multiplier) || multiplier <= 0) return DEFAULT_APPROACH_TIME;
  return clampApproachTime(DEFAULT_APPROACH_TIME / multiplier);
}

/** approachTime → UI 倍率（用于从 localStorage 恢复滑块位置） */
export function approachTimeToMultiplier(seconds: number): number {
  return Math.round((DEFAULT_APPROACH_TIME / clampApproachTime(seconds)) * 10) / 10;
}

const NOTE_HEIGHT = 48; // 与 styles.css 的 .note height 一致：以冰块中心对齐判定线
const NOTE_EXIT_WINDOW = 0.24; // 判定后仍保留一小段视觉余量
/** 高物量专项：预创建 96 个 note DOM 循环复用，运行时不再 createElement/remove。 */
const NOTE_POOL_SIZE = 96;
const MAX_VISIBLE_NOTES = 96; // 与对象池容量一致；超出部分按离判定线最近筛选
const MAX_VISIBLE_NOTES_DENSE = 72; // 高物量档更紧的同屏上限，仍远高于实际活动窗口
/** 远处 note 的双帧量化窗口：离开判定线 300ms 以上才允许减半写入，近处保持精确。 */
const FAR_QUANT_WINDOW = 0.3;
/** 活动窗口上限：1.8s 覆盖最大 approachTime(1.6s) 并留 0.2s 余量，比旧 2.4s 少扫描 25%。 */
const ACTIVE_WINDOW_FUTURE = 1.8;
/** 同屏粒子总量硬上限（用户要求 40～60），超出时直接跳过新粒子。 */
const MAX_ACTIVE_PARTICLES = 56;
const MAX_EFFECT_GROUPS = 14;
const NEAR_WINDOW = 0.08; // 以判定线为中心的 ±80ms 高光窗口（只提亮，不放大）
const TAIL_PULSE_LEAD = 0.1; // 有尾判尾巴 note 提前 100ms 开始脉冲提示
const PRESS_POP_WINDOW = 0.12; // 按键反应窗口：以判定线为中心 ±120ms
const PRESS_POP_MS = 140; // 按键提亮脉冲持续时间
const INPUT_BUFFER_MAX = 8; // 输入缓冲上限，防止异常连点堆积
const RECENT_DECISIONS = 5; // 调试面板展示最近 5 次判定

/**
 * 时间 → 纵坐标的唯一约定：dt = musicTime - currentMusicTime，
 * y = judgeY - dt * speed。dt > 0（还没到）在判定线上方，dt = 0 正好落在判定线。
 * 上浮式只需把 speed 取负值，调用方不需要任何方向分支。
 * 导出为纯函数，流速预览区也复用同一公式，不另写一套坐标换算。
 */
export function mapTimeToY(
  musicTime: number,
  currentMusicTime: number,
  judgeY: number,
  speed: number,
): number {
  return judgeY - (musicTime - currentMusicTime) * speed;
}

export class RhythmRenderer {
  /** 当前 DOM 中的轨道元素；数量可随 4/6 轨设置变化 */
  laneElements: HTMLElement[];
  readonly stats = { perfect: 0, great: 0, good: 0, miss: 0, inputs: 0 };

  onResult?: (result: HitResult) => void;
  /** 有尾判的尾部结果事件；Combo 通过它处理宽限保留 / 失败断连 */
  onTailResult?: (event: TailResultEvent) => void;
  /** 完整度奖励回调仅保留兼容入口；尾判本身不触发额外音效 */
  onCompletion?: (note: ChartNote) => void;

  private readonly stage: HTMLElement;
  private readonly judgeLine: HTMLElement;
  private notes: ChartNote[] = [];
  private judged: Uint8Array = new Uint8Array(0);
  private readonly active = new Map<number, HTMLElement>();
  private readonly pool: HTMLElement[] = [];
  private readonly shardPool: HTMLElement[] = [];
  private readonly inputBuffer: { lane: number; time: number }[] = [];
  private readonly tapTimers = new WeakMap<HTMLElement, number>();
  private readonly judgedIds = new Set<string>();
  private readonly tailResolved = new Set<string>();
  private readonly tailResults = new Map<string, TailResult>();
  private readonly holdBreakResolved = new Set<string>();
  /** 无尾判自然结束后的短暂淡出窗口，仍复用同一 note DOM */
  private readonly holdCompleteUntil = new Map<string, number>();
  /** 已判定的 Hold：即使 missCursor 越过头部，尾判仍能按 id 找到对应 index */
  private readonly activeHoldIndices = new Map<string, number>();
  /** allow-release：Auto 系统维持的按住轨道（不写输入缓冲、不伪造键盘事件） */
  private readonly autoHeldLanes = new Set<number>();
  /** allow-release：tailTime 时是否未按住；窗口内回按会改写为 false */
  private readonly allowReleaseUnheldAtTail = new Map<string, boolean>();
  private readonly bonusGiven = new Set<string>();
  private readonly warnedHolds = new Set<string>();
  private readonly warnedDirections = new Set<string>();
  private directionReversals = 0;
  private decisions: DecisionRecord[] = [];
  private anomalies = 0;
  private window: JudgeWindow = { ...JUDGE_WINDOW_PRESETS[DEFAULT_JUDGE_MODE] };
  private judgeMode: JudgeMode = DEFAULT_JUDGE_MODE;
  /** 面板最终档位；custom 时基础档位仍是 standard，但窗口来自面板自定义值。 */
  private judgePreset: JudgePreset = DEFAULT_JUDGE_MODE;
  private tailMode: HoldMode = 'no-tail';
  private completionBonus = false;
  private holdHitMs = 80;
  private holdBarelyMs = 150;
  /** 有尾判窗口半宽（毫秒），以 tailTime 为中心，默认 ±80ms */
  private tailWindowMs = 80;
  private tailHorizon = 0;
  private missCursor = 0;
  /** 简化 Hold 特效：按住期间不生成碎片/爆发粒子，只保留判定文字与基础形状 */
  private holdFxOff = false;
  /** 判定日志默认关闭（调试面板开启时才输出），高物量下避免逐 hit 的 console 开销 */
  private judgeLog = true;
  private pressedLanes: boolean[] = [];
  private approachTime = DEFAULT_APPROACH_TIME;
  private judgeOffsetMs = 0;
  /**
   * 判定线 y 以轨道容器（.lanes）自身为基准，只在几何变化时重算：
   * resize / fullscreenchange / CSS-only 全屏 class 切换 / 切轨 / 转屏。
   * 避免每帧 offsetTop 触发布局读取，同时保证全屏后 note 与视觉判定线重合。
   */
  private cachedJudgeY = 0;
  private lowFx = false;
  /** 高物量谱面：只影响视觉限流，不改变判定 / 谱面 / 音效逻辑 */
  private highDensity = false;
  /** 空载优化：玩家尚未按过键时，自动 Miss 只记判定与统计，不做粒子 / 控制台输出。 */
  private hasPlayerInput = false;

  // 复用容器：每帧不再新建数组 / Set / 对象，避免热路径分配。
  private readonly candidates: number[] = [];
  private readonly onScreen: number[] = [];
  private readonly visibleScratch = new Set<number>();
  private holdingFlags = new Uint8Array(0);
  private readonly inputSlots: { lane: number; time: number }[] = Array.from(
    { length: INPUT_BUFFER_MAX }, () => ({ lane: 0, time: 0 }),
  );
  private readonly freeInputSlots: { lane: number; time: number }[] = [...this.inputSlots];
  private readonly perf = {
    scanned: 0, visible: 0, writes: 0, created: 0, recycled: 0,
    /** 空载探针用累计计数：每帧瞬时值无法反映一段区间内的平均工作量 */
    scannedTotal: 0, visibleTotal: 0, frames: 0,
    skippedTransforms: 0, detached: 0,
  };
  /** 位移量子：60Hz 下单帧移动不足 1px 时隔帧写 transform，减少样式重算。 */
  private frameParity = 0;
  private noteQuantum = 1;
  private readonly laneTimers: number[] = [];
  private readonly laneStrongTimers: number[] = [];

  private activeParticles = 0;
  private activeGroups = 0;
  private particleTick = 0;
  private readonly effectPools: Record<'shatter' | 'burst' | 'grade' | 'ring' | 'spark', HTMLElement[]> = {
    shatter: [], burst: [], grade: [], ring: [], spark: [],
  };

  constructor(stage: HTMLElement) {
    this.stage = stage;
    this.laneElements = [];
    this.judgeLine = stage.querySelector<HTMLElement>('.judge-line')!;
    this.refreshLanes();
    this.prewarmEffects();
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('resize', () => this.measureGeometry());
      window.addEventListener('orientationchange', () => {
        window.setTimeout(() => this.measureGeometry(), 120);
      });
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const invalidate = () => this.measureGeometry();
      document.addEventListener('fullscreenchange', invalidate);
      document.addEventListener('webkitfullscreenchange', invalidate);
      // CSS-only 全屏（无原生 Fullscreen API）只切换 html 上的 class，
      // 不会触发 resize / fullscreenchange，必须在这里兜住几何缓存失效。
      if (typeof MutationObserver === 'function' && document.documentElement) {
        new MutationObserver(invalidate).observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['class'],
        });
      }
    }
  }

  /**
   * 预热粒子池：命中瞬间不再现场 createElement。
   * 只创建游离元素并放入池，未插入 DOM，不会触发布局或合成层。
   */
  private prewarmEffects(): void {
    const prewarm = HIT_FEEDBACK_CONFIG.prewarm;
    for (let i = 0; i < prewarm.shards; i++) {
      const shard = document.createElement('i');
      shard.className = '';
      this.shardPool.push(shard);
    }
    for (let i = 0; i < prewarm.sparks; i++) {
      const spark = document.createElement('i');
      this.effectPools.spark.push(spark);
    }
    for (let i = 0; i < prewarm.shatterGroups; i++) {
      this.effectPools.shatter.push(document.createElement('div'));
    }
    for (let i = 0; i < prewarm.burstGroups; i++) {
      this.effectPools.burst.push(document.createElement('div'));
    }
    for (let i = 0; i < prewarm.gradeLabels; i++) {
      this.effectPools.grade.push(document.createElement('div'));
    }
  }

  /** 低特效模式：只减少视觉粒子数量，不改变判定 / Hold / Combo 逻辑 */
  setLowFx(enabled: boolean): void {
    this.lowFx = enabled;
  }

  /** 简化 Hold 特效：仅关闭碎片/爆发粒子与命中光柱，不改任何判定与几何。 */
  setHoldFxOff(off: boolean): void {
    this.holdFxOff = off;
  }

  /** 判定日志只由调试面板控制，不影响判定流程。 */
  setJudgeLogging(enabled: boolean): void {
    this.judgeLog = enabled;
  }

  private logJudge(...args: unknown[]): void {
    if (this.judgeLog) console.log(...args);
  }

  /**
   * 高物量视觉限流开关：只减少粒子 / 震动频率，判定窗口与谱面数据完全不变。
   */
  setHighDensity(enabled: boolean): void {
    this.highDensity = enabled;
  }

  /** 性能探针快照：全部为预分配计数器，不会因读取产生新对象分配。 */
  getPerfSnapshot(): {
    poolSize: number; activeNotes: number; scanned: number; visible: number;
    writes: number; created: number; recycled: number;
    scannedTotal: number; visibleTotal: number; frames: number;
    skippedTransforms: number; detached: number;
    activeParticles: number; activeGroups: number; highDensity: boolean;
    noteQuantum: number;
  } {
    return {
      poolSize: this.pool.length,
      activeNotes: this.active.size,
      scanned: this.perf.scanned,
      visible: this.perf.visible,
      writes: this.perf.writes,
      created: this.perf.created,
      recycled: this.perf.recycled,
      scannedTotal: this.perf.scannedTotal,
      visibleTotal: this.perf.visibleTotal,
      frames: this.perf.frames,
      skippedTransforms: this.perf.skippedTransforms,
      detached: this.perf.detached,
      activeParticles: this.activeParticles,
      activeGroups: this.activeGroups,
      highDensity: this.highDensity,
      noteQuantum: this.noteQuantum,
    };
  }

  private measureGeometry(): void {
    this.cachedJudgeY = this.judgeLine.offsetTop + this.judgeLine.offsetHeight / 2;
  }

  /** 玩家是否已经有过按键 / 触摸；供 UI 跳过纯空跑时的逐 Miss 反馈。 */
  get hasInput(): boolean {
    return this.hasPlayerInput;
  }

  /** 当前轨道数（由 DOM 中的 .lane 元素数量决定） */
  get laneCount(): number {
    return this.laneElements.length;
  }

  /**
   * 4/6 轨切换后重新绑定轨道元素。判定核心不依赖轨道数，
   * 只需要同步按键状态数组与 DOM 引用。
   */
  refreshLanes(): void {
    this.laneElements = Array.from(this.stage.querySelectorAll<HTMLElement>('.lane'));
    this.pressedLanes = new Array(this.laneElements.length).fill(false);
    this.measureGeometry();
  }

  /**
   * 切换 4/6 轨时清空旧布局残留：note DOM、对象池、判定状态全部重置，
   * 但保留 approachTime / 判定窗口等玩家设置。调用后重新 loadChart 即可。
   */
  resetForLaneCount(): void {
    this.notes = [];
    this.judged = new Uint8Array(0);
    this.tailHorizon = 0;
    // 命中动画的元素已从 active 移出，但仍挂在旧 lane 上等定时器回收，必须一起清掉
    for (const lane of this.laneElements) {
      lane.querySelectorAll('.note').forEach((element) => element.remove());
    }
    this.resetJudgeState();
    this.refreshLanes();
  }

  /** 判定线中心坐标，供特效定位；位置映射本身只走 timeToY。 */
  private get judgeY(): number {
    return this.cachedJudgeY;
  }

  /**
   * 全文件唯一的时间→坐标映射。speed 为 px/s（下落式为正，上浮式传负值）。
   * Tap 的冰块中心、Hold 的 head / tail 都必须通过这里取值，禁止另行手算。
   */
  private timeToY(musicTime: number, currentMusicTime: number, speed: number): number {
    return mapTimeToY(musicTime, currentMusicTime, this.judgeY, speed);
  }

  /**
   * 实时切换下落速度。只改写视觉映射用的 approachTime，判定窗口、
   * AudioContext 时钟与谱面数据都不受影响；下一帧即按新坐标重算。
   */
  setApproachTime(seconds: number): void {
    this.approachTime = clampApproachTime(seconds);
  }

  getApproachTime(): number {
    return this.approachTime;
  }

  /**
   * 判定偏移（毫秒）。符号约定：正数 = 玩家平均按晚 → 输入时间前移。
   * 判定时统一用 adjustedTime = rawTime - judgeOffsetMs / 1000；
   * 判定窗口、note 时间与音频时钟都不变，只平移玩家输入。
   */
  setJudgeOffsetMs(offsetMs: number): void {
    this.judgeOffsetMs = Number.isFinite(offsetMs)
      ? Math.min(150, Math.max(-150, offsetMs))
      : 0;
  }

  getJudgeOffsetMs(): number {
    return this.judgeOffsetMs;
  }

  /**
   * 切换判定档位；默认标准（±40 / ±75 / ±110ms）。
   * 可传入局部覆盖以微调窗口，但不会改写预设常量。
   */
  setJudgeMode(mode: JudgeMode, override?: Partial<JudgeWindow>): void {
    this.judgeMode = normalizeJudgeMode(mode);
    this.judgePreset = this.judgeMode;
    const preset = JUDGE_WINDOW_PRESETS[this.judgeMode];
    const next = { ...preset, ...(override ?? {}) };
    // 保证 perfect ⊆ great ⊆ good ⊆ miss，避免出现空档或互相重叠
    next.perfect = Math.max(0, next.perfect);
    next.great = Math.max(next.perfect, next.great);
    next.good = Math.max(next.great, next.good);
    next.miss = Math.max(next.good, next.miss);
    this.window = next;
  }

  /**
   * 应用设置面板最终判定：custom 时仍用标准档做基础枚举，但三档窗口全部由面板值决定。
   * 判定分档逻辑 classifyJudgement() 不变。
   */
  setJudgeWindows(preset: JudgePreset, windowsMs: JudgeWindows): void {
    const windows = resolveJudgeWindows(preset, windowsMs);
    const base = preset === 'custom' ? DEFAULT_JUDGE_MODE : normalizeJudgeMode(preset);
    this.setJudgeMode(base, {
      perfect: windows.perfect / 1000,
      great: windows.great / 1000,
      good: windows.good / 1000,
      miss: windows.good / 1000,
    });
    this.judgePreset = preset === 'custom' ? 'custom' : base;
  }

  /** 当前生效的四档窗口（秒）与档位名，UI / 测试可读取配置 */
  getJudgeWindow(): Readonly<JudgeWindow> & { mode: JudgeMode; preset: JudgePreset } {
    return { ...this.window, mode: this.judgeMode, preset: this.judgePreset };
  }

  private normalizeTailMode(mode: TailMode): HoldMode {
    if (mode === 'no-tail') return 'no-tail';
    if (mode === 'allow-release') return 'allow-release';
    return 'with-tail';
  }

  /** no-tail / with-tail（含旧值 full）/ allow-release 三态；只切状态，不改判定窗口 */
  setTailMode(mode: TailMode): void {
    this.tailMode = this.normalizeTailMode(mode);
    this.syncTailModeClass();
  }

  /** 有尾判窗口半宽（毫秒）：以 tailTime 为中心，限制 ±40～±120ms。 */
  setTailGraceMs(ms: number): void {
    this.tailWindowMs = Number.isFinite(ms) ? Math.min(120, Math.max(40, ms)) : 80;
  }

  getTailGraceMs(): number {
    return this.tailWindowMs;
  }

  getTailWindowMs(): number {
    return this.tailWindowMs;
  }

  /** 模式切换时同步已有 note 的尾巴外观，避免中途切换后新旧混用。 */
  private syncTailModeClass(): void {
    const withTail = this.tailMode === 'with-tail';
    for (const [index, element] of this.active) {
      if (this.notes[index]?.type === 'hold') element.classList.toggle('with-tail', withTail);
      else element.classList.remove('with-tail');
      if (!withTail && this.tailMode !== 'allow-release') {
        this.setTailNear(element, false);
        this.setAllowReleaseVisual(element, false, false);
      }
    }
  }

  /** 完整度奖励默认关闭；开启后按住到尾部附近只给非惩罚性反馈 */
  setCompletionBonus(enabled: boolean): void {
    this.completionBonus = enabled;
  }

  /**
   * 旧版 Hold 专用窗口参数。Hold 头部现在与其他 note 一样走四档窗口，
   * 这里只保留兼容入口（调试面板仍展示两个数值），不再改变命中分档。
   */
  setHoldJudgeWindows(options: { hitMs?: number; barelyMs?: number }): void {
    if (options.hitMs != null && Number.isFinite(options.hitMs)) {
      this.holdHitMs = Math.max(20, Math.min(options.hitMs, options.barelyMs ?? this.holdBarelyMs));
    }
    if (options.barelyMs != null && Number.isFinite(options.barelyMs)) {
      this.holdBarelyMs = Math.max(this.holdHitMs, options.barelyMs);
    }
  }

  loadChart(notes: ChartNote[]): void {
    const prepared: ChartNote[] = [];
    for (const raw of [...notes].sort((a, b) => a.time - b.time)) {
      const note = {
        ...raw,
        id: raw.id || `${raw.type}-${Math.round(raw.time * 1000)}-${raw.lane}`,
        judged: false,
        result: null,
        status: 'pending' as NoteStatus,
        ...(raw.type === 'hold'
          ? { tailResult: null as TailResult, holdBroken: false }
          : {}),
      } as ChartNote;
      // 渲染兜底：缺少 head / tail 的 Hold 整条不进入谱面
      if (note.type === 'hold' && !this.isValidHold(note)) {
        this.warnHold(note);
        continue;
      }
      // 轨道数兜底：越界 note（例如未迁移的旧谱）不进入渲染，避免找不到轨道元素
      if (!Number.isInteger(note.lane) || note.lane < 0 || note.lane >= this.laneElements.length) {
        console.error(`[GlassRhythm] note 轨道越界已忽略：lane=${note.lane} id=${note.id}`);
        continue;
      }
      prepared.push(note);
    }

    this.notes = prepared;
    this.judged = new Uint8Array(prepared.length);
    this.holdingFlags = new Uint8Array(prepared.length);
    this.tailHorizon = prepared.reduce(
      (max, note) => (note.type === 'hold' ? Math.max(max, note.tailTime) : max),
      0,
    );
    this.resetJudgeState();
    this.prewarmNotePool();
  }

  /** 一次性预创建固定池；后续只复用，不再为 note 运行 createElement/remove。 */
  private prewarmNotePool(): void {
    while (this.pool.length < NOTE_POOL_SIZE) {
      const element = this.createElement();
      element.style.visibility = 'hidden';
      element.style.opacity = '0';
      this.pool.push(element);
    }
  }

  reset(): void {
    for (const note of this.notes) {
      note.judged = false;
      note.result = null;
      note.status = 'pending';
      if (note.type === 'hold') {
        note.tailResult = null;
        note.holdBroken = false;
      }
    }
    this.resetJudgeState();
  }

  private resetJudgeState(): void {
    this.missCursor = 0;
    // 必须同步清空位图，否则重开后 note.judged=false 但仍被当作已判定
    this.judged.fill(0);
    this.stats.perfect = 0;
    this.stats.great = 0;
    this.stats.good = 0;
    this.stats.miss = 0;
    this.stats.inputs = 0;
    this.inputBuffer.length = 0;
    this.freeInputSlots.length = 0;
    this.freeInputSlots.push(...this.inputSlots);
    for (const timer of this.laneTimers) window.clearTimeout(timer);
    for (const timer of this.laneStrongTimers) window.clearTimeout(timer);
    this.laneTimers.length = 0;
    this.laneStrongTimers.length = 0;
    this.perf.scanned = 0;
    this.perf.visible = 0;
    this.perf.writes = 0;
    this.perf.created = 0;
    this.perf.recycled = 0;
    this.perf.scannedTotal = 0;
    this.perf.visibleTotal = 0;
    this.perf.frames = 0;
    this.perf.skippedTransforms = 0;
    this.perf.detached = 0;
    this.particleTick = 0;
    this.hasPlayerInput = false;
    this.frameParity = 0;
    this.judgedIds.clear();
    this.tailResolved.clear();
    this.tailResults.clear();
    this.holdBreakResolved.clear();
    this.holdCompleteUntil.clear();
    this.activeHoldIndices.clear();
    this.autoHeldLanes.clear();
    this.allowReleaseUnheldAtTail.clear();
    this.bonusGiven.clear();
    this.decisions = [];
    this.anomalies = 0;
    this.directionReversals = 0;
    this.warnedDirections.clear();
    this.pressedLanes = new Array(this.laneElements.length).fill(false);
    this.clearVisuals();
  }

  /** 每帧调用：now 为音频播放位置（秒） */
  update(now: number): void {
    if (this.notes.length === 0) return;

    const judgeY = this.judgeY;
    const spawnY = -56;
    // 判定落在判定线上：note.time 时刻让冰块中心（而非顶边）与判定线重合
    const hitY = judgeY - NOTE_HEIGHT / 2;
    const span = Math.max(1, hitY - spawnY);
    // px/s。下落式为正；若改为上浮式，只需把 speed 取负，timeToY 自动反转方向。
    // 每帧从当前 approachTime 重算，因此播放中改流速无需重启，Tap 与 Hold 同步生效。
    const speed = span / this.approachTime;
    // 空载专项：仅高物量 / 低特效谱面启用量化与隔帧写入，低密度谱面保持 0.1px 精确几何。
    // 60Hz 下单帧位移不足 1px 时按 1px 量化，视觉差异不可察觉。
    const quantize = this.highDensity || this.lowFx;
    this.noteQuantum = quantize ? Math.max(1, Math.round(speed / 60 * 10) / 10) : 0.1;
    this.frameParity++;
    // 低特效模式进一步把 Tap 位置刷新降到 30Hz（Hold / 判定线附近仍保持 60Hz 精度）。
    const skipTapTransform =
      (this.lowFx || (quantize && this.noteQuantum <= 1)) && this.frameParity % 2 === 1;
    // 高物量专项：活动窗口固定为「过去 0.24s ~ 未来 max(approachTime, 1.8s)」。
    // 二分定位窗口起点；长 Hold 由 activeHoldIndices 单独补进窗口，不按尾部时刻放宽全谱扫描。
    const from = now - NOTE_EXIT_WINDOW;
    const to = now + Math.max(this.approachTime, ACTIVE_WINDOW_FUTURE);
    const candidates = this.candidates;
    candidates.length = 0;
    const holdingFlags = this.holdingFlags;
    holdingFlags.fill(0);

    // 二分找到窗口内第一个 note；窗口外的元素完全不遍历。
    let lo = 0;
    let hi = this.notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.notes[mid].time < from) lo = mid + 1;
      else hi = mid;
    }

    for (let i = lo; i < this.notes.length; i++) {
      const note = this.notes[i];
      if (note.time > to) break;
      const isHold = note.type === 'hold';
      const holding =
        isHold && this.judged[i] && note.result !== 'MISS' && note.tailTime > now;
      if (this.judged[i] && !holding) continue;
      candidates.push(i);
      if (holding) holdingFlags[i] = 1;
    }

    // 已命中但尾巴仍未结束的 Hold：头部时间可能早已离开活动窗口，按 id 索引补回。
    for (const [id, index] of this.activeHoldIndices) {
      const note = this.notes[index];
      if (!note || note.type !== 'hold' || this.tailResolved.has(id) || this.holdBreakResolved.has(id)) continue;
      // 无尾判自然结束后保留一小段淡出窗口；除此之外只补回仍在尾部的 Hold。
      const completeUntil = this.holdCompleteUntil.get(id);
      if (note.tailTime <= now && (!completeUntil || now > completeUntil)) continue;
      if (!holdingFlags[index]) {
        candidates.push(index);
        // 淡出阶段也占用同一元素，但渲染分支会改走 is-tail-complete 而非按住态。
        holdingFlags[index] = 1;
      }
    }

    // 同屏数量上限：只显示落在轨道内、且最接近判定线的 note；复用数组避免分配。
    const onScreen = this.onScreen;
    onScreen.length = 0;
    for (const i of candidates) {
      const note = this.notes[i];
      const progress = (note.time - now) / this.approachTime;
      if (holdingFlags[i] || (progress <= 1 && progress >= -0.2)) onScreen.push(i);
    }
    onScreen.sort((a, b) => Math.abs(this.notes[a].time - now) - Math.abs(this.notes[b].time - now));
    const visibleLimit = this.highDensity ? MAX_VISIBLE_NOTES_DENSE : MAX_VISIBLE_NOTES;
    if (onScreen.length > visibleLimit) onScreen.length = visibleLimit;
    const visible = this.visibleScratch;
    visible.clear();
    for (const i of onScreen) visible.add(i);
    this.perf.scanned = candidates.length;
    this.perf.visible = visible.size;
    this.perf.scannedTotal += candidates.length;
    this.perf.visibleTotal += visible.size;
    this.perf.frames++;

    // 只给真正进入可视窗口的 note 创建 DOM；窗口外元素在回收阶段统一移除。
    // 这样不会出现“提前创建但隐藏，某一帧突然 opacity=1”的闪现。
    for (const i of visible) {
      const note = this.notes[i];
      let element = this.active.get(i);
      const createdNow = !element;
      if (!element) {
        element = this.pool.pop() ?? this.createElement();
        const cached = element as CachedNoteElement;
        cached.__grY = undefined;
        cached.__grOpacity = undefined;
        cached.__grNear = undefined;
        cached.__grHolding = undefined;
        cached.__grTailNear = undefined;
        const typeClass =
          note.type === 'hold'
            ? ` is-hold${this.tailMode === 'with-tail' ? ' with-tail' : ''}${this.tailMode === 'allow-release' ? ' allow-release' : ''}`
            : note.type === 'chord' ? ' is-chord' : '';
        element.className = `note is-visible lane-tone-${note.lane}${note.accent ? ' accent' : ''}${typeClass}`;
        element.style.setProperty('--note-color', note.color);
        element.style.setProperty('--note-glow', `${note.color}55`);
        element.dataset.noteId = note.id;
        if (note.type !== 'hold') this.clearHoldGeometry(element);
        element.style.visibility = 'visible';
        const lane = this.laneElements[note.lane];
        if (element.parentElement !== lane) lane.appendChild(element);
        this.active.set(i, element);
        this.perf.created++;
      }

      if (holdingFlags[i] === 1 && note.type === 'hold') {
        // 头部已判定：头固定在判定线，tail 仍按真实时间向判定线靠近。
        const fadingOut = this.holdCompleteUntil.has(note.id);
        const pressActive = this.tailMode === 'allow-release' ? this.isHoldHeld(note.id) : true;
        this.layoutHold(element, note, now, speed, true);
        this.writeOpacity(element, fadingOut ? '0.24' : pressActive ? '0.82' : '0.34');
        this.setNear(element, false);
        this.setHolding(element, !fadingOut && pressActive);
        if (fadingOut) element.classList.add('is-tail-complete');
        // 有尾判尾巴 note：tailTime 前 100ms 开始脉冲提示。
        this.setTailNear(
          element,
          !fadingOut &&
            this.tailMode === 'with-tail' &&
            now >= note.tailTime - TAIL_PULSE_LEAD &&
            now <= note.tailTime + this.tailWindowMs / 1000,
        );
        // allow-release：未按住时持续体变暗；尾部 200ms 脉冲提醒，最后 100ms 末端高亮。
        this.setAllowReleaseVisual(
          element,
          this.tailMode === 'allow-release' && !fadingOut && !pressActive,
          this.tailMode === 'allow-release' && !fadingOut && now >= note.tailTime - 0.1,
        );
      } else {
        this.setHolding(element, false);
        this.setTailNear(element, false);
        this.setAllowReleaseVisual(element, false, false);
        const delta = note.time - now;
        // 判定线附近必须保持 0.1px 精度：量化只作用于远离判定线的下落段。
        const nearJudge = Math.abs(delta) <= NEAR_WINDOW;
        // 高光窗口以判定线为中心（±80ms），只提亮不放大；位置仍只由 translate3d 决定
        this.setNear(element, nearJudge && !this.judged[i]);
        const progress = delta / this.approachTime;
        if (note.type === 'hold') {
          this.layoutHold(element, note, now, speed, false);
        } else {
          // Tap / Chord 的冰块中心同样来自 timeToY，常量 -NOTE_HEIGHT/2 只做中心→顶边换算
          if (skipTapTransform && !createdNow && !nearJudge) {
            this.perf.skippedTransforms++;
          } else {
            const centerY = this.timeToY(note.time, now, speed);
            // 远离判定线（>300ms）时用双倍步进写入，60fps 下约每 2 帧写一次；
            // 判定线附近与刚创建的 note 仍用 0.1px 精度，不影响命中观感。
            const far = quantize && !createdNow && Math.abs(delta) > FAR_QUANT_WINDOW;
            const quantum = nearJudge ? 0.1 : far ? this.noteQuantum * 2 : this.noteQuantum;
            this.writeTransform(element, centerY - NOTE_HEIGHT / 2, quantum);
          }
        }
        // 进入可视窗口后 progress 始终 <= 1；不再每帧重复写同一个 opacity 值。
        if (progress > 1) this.writeOpacity(element, '0.24');
        else this.writeOpacity(element, '1');
      }

      // 完整度奖励（默认关闭）：按住到 tail 附近给一次非惩罚性反馈
      if (
        this.completionBonus &&
        note.type === 'hold' &&
        this.judged[i] &&
        note.result !== 'MISS' &&
        !this.bonusGiven.has(note.id) &&
        this.pressedLanes[note.lane] &&
        now >= note.tailTime - this.holdBarelyMs / 1000 &&
        now <= note.tailTime + this.holdBarelyMs / 1000
      ) {
        this.bonusGiven.add(note.id);
        this.spawnCompletion(note.lane, judgeY, note.color);
        this.onCompletion?.(note);
      }
    }

    // 越过四档窗口仍未按下 → 自动 Miss；Hold 头部与 Tap / Chord 使用同一个外边界
    while (this.missCursor < this.notes.length) {
      const index = this.missCursor;
      const note = this.notes[index];
      const missAfter = this.window.miss;
      if (!(note.time < now - missAfter)) break;
      this.missCursor++;
      if (this.judged[index]) continue;
      this.markJudged(index, 'MISS');
      this.stats.miss++;
      const element = this.active.get(index);
      if (element) {
        this.active.delete(index);
        this.finishElement(element, 'MISS', note.color, index);
      }
      // 全自动空跑时逐条反馈会产生持续主线程开销；探针环境保留日志供测试断言。
      const probeMode = typeof window !== 'undefined' &&
        (window as unknown as { __GR_PROBE_EXPOSE?: boolean }).__GR_PROBE_EXPOSE === true &&
        (window as unknown as { __GR_IDLE_PROBE?: boolean }).__GR_IDLE_PROBE !== true;
      if (this.hasPlayerInput || probeMode) {
        this.spawnGrade('MISS', note.lane, judgeY);
        this.recordDecision(note.id, note.lane, (now - note.time) * 1000, 'MISS', now);
      }
      if (this.hasPlayerInput || probeMode) {
        this.logJudge(
          `[Judge] noteId=${note.id} lane=${note.lane} delta=${((now - note.time) * 1000).toFixed(1)}ms result=MISS`,
        );
      }
      const delta = now - note.time;
      this.onResult?.({
        note,
        noteId: note.id,
        type: note.type,
        lane: note.lane,
        delta,
        deltaMs: delta * 1000,
        result: 'miss',
        grade: 'MISS',
        decision: 'MISS',
      });
    }

    // 尾部结算：用 id 索引而不是 missCursor 区间；长 Hold 的头部早已被游标越过时仍能找到。
    for (const [id, index] of this.activeHoldIndices) {
      const note = this.notes[index];
      if (!note || note.type !== 'hold' || this.tailResolved.has(id) || this.holdBreakResolved.has(id)) {
        this.activeHoldIndices.delete(id);
        this.holdCompleteUntil.delete(id);
        this.allowReleaseUnheldAtTail.delete(id);
        continue;
      }
      if (this.tailMode === 'allow-release') {
        if (now >= note.tailTime) {
          const heldAtTail = this.isHoldHeld(id);
          if (heldAtTail && !this.allowReleaseUnheldAtTail.has(id)) {
            this.allowReleaseUnheldAtTail.set(id, false);
            this.settleTail(note, 'HIT', 'grace', 0);
          } else {
            if (!this.allowReleaseUnheldAtTail.has(id)) this.allowReleaseUnheldAtTail.set(id, true);
            if (heldAtTail && now <= note.tailTime + this.tailWindowMs / 1000) {
              this.allowReleaseUnheldAtTail.set(id, false);
              this.settleTail(note, 'HIT', 'grace', (now - note.tailTime) * 1000);
            } else if (now > note.tailTime + this.tailWindowMs / 1000) {
              this.settleTail(note, 'MISS', 'not-held', (now - note.tailTime) * 1000);
            }
          }
        }
      } else if (this.tailMode === 'with-tail') {
        // 未松手且已越过窗口右边界 → 尾判失败（combo 由事件订阅方清零）
        if (now > note.tailTime + this.tailWindowMs / 1000) {
          this.settleTail(note, 'MISS', 'late', (now - note.tailTime) * 1000);
        }
      } else {
        const completeUntil = this.holdCompleteUntil.get(id);
        if (completeUntil != null && now > completeUntil) {
          // 淡出结束：正常完成不产生 Miss，也不要求松手时机。
          this.activeHoldIndices.delete(id);
          this.holdCompleteUntil.delete(id);
        } else if (now >= note.tailTime && completeUntil == null) {
          this.settleHoldComplete(note, now);
        }
      }
    }

    // 回收离开可视窗口的元素（包括早先因流速变化留在窗口外的 note）
    for (const [index, element] of this.active) {
      if (visible.has(index)) continue;
      this.active.delete(index);
      this.recycle(element);
    }
  }

  /** 统一 transform 写入口：按量子（默认 0.1px）取整，同值不写 DOM。 */
  private writeTransform(element: HTMLElement, y: number, quantum = 0.1): void {
    const cached = element as CachedNoteElement;
    const rounded = Math.round((Math.round(y / quantum) * quantum) * 10) / 10;
    if (cached.__grY === rounded) return;
    cached.__grY = rounded;
    element.style.transform = `translate3d(0, ${rounded.toFixed(1)}px, 0)`;
    this.perf.writes++;
  }

  /** 统一 opacity 写入口：跳过重复值，降低每帧样式重算量。 */
  private writeOpacity(element: HTMLElement, value: string): void {
    const cached = element as CachedNoteElement;
    if (cached.__grOpacity === value) return;
    cached.__grOpacity = value;
    element.style.opacity = value;
    this.perf.writes++;
  }

  /** near 高光只在状态翻转时操作 classList。 */
  private setNear(element: HTMLElement, near: boolean): void {
    const cached = element as CachedNoteElement;
    if (cached.__grNear === near) return;
    cached.__grNear = near;
    element.classList.toggle('near', near);
  }

  /**
   * Hold 专用布局：head / tail 都调用 timeToY，矩形用 min/max 覆盖两端之间。
   * headLocked=true 时 head 以 note.headTime 为“当前时间”取值（判定后冻结在判定线），
   * tail 仍跟随真实播放时间，因此长条会随剩余时间自然缩短。
   */
  private layoutHold(
    element: HTMLElement,
    note: HoldNote,
    currentMusicTime: number,
    speed: number,
    headLocked: boolean,
  ): void {
    const headY = this.timeToY(note.headTime, headLocked ? note.headTime : currentMusicTime, speed);
    const tailY = this.timeToY(note.tailTime, currentMusicTime, speed);

    let drawHeadY = headY;
    let drawTailY = tailY;
    // 无尾判自然结束后的淡出阶段，tail 会越过判定线落到 head 下方，这是预期行为。
    const fadingOut = this.holdCompleteUntil.has(note.id);
    if (headY < tailY && !fadingOut) {
      // 方向反转保护：正常下落式 headY 必然大于 tailY；反了就交换矩形两端并告警。
      this.warnDirection(note, headY, tailY);
      drawHeadY = tailY;
      drawTailY = headY;
    }

    const top = Math.min(drawHeadY, drawTailY);
    const height = Math.max(0, Math.abs(drawHeadY - drawTailY));
    const headTop = headY - NOTE_HEIGHT / 2; // 元素 transform 的 y：让头部中心落在 headY
    this.writeTransform(element, headTop);
    // 长 Hold 的几何可能长达数千像素，但只有可视窗口内的一小段需要绘制。
    // 先按视口裁剪，再把有限的矩形面积交给 transform/scaleY，避免巨大合成层。
    const absTop = Math.max(top, -HOLD_VIEW_TOP_PAD);
    const absBottom = Math.min(top + height, this.judgeY + HOLD_VIEW_BOTTOM_PAD);
    const visibleHeight = Math.max(0, absBottom - absTop);
    const tailAbsY = Math.min(Math.max(drawTailY, absTop), absBottom);
    // 按住态关键：持续体 / 尾巴只写子元素 transform，不再每帧写 --hold-* 变量或 height。
    // 高物量或多 Hold 时，自定义属性会让整条 note 子树反复做样式重算并触发布局。
    this.writeHoldTransforms(element, absTop - headTop, visibleHeight, tailAbsY - headTop - 3.5);
    holdDiag.bump('holdVisual');
  }

  /** 持续体几何：body 固定基准高度 + scaleY；tail 只改 translate。同值不写 DOM。 */
  private writeHoldTransforms(
    element: HTMLElement,
    topOffset: number,
    height: number,
    tailTop: number,
  ): void {
    const cached = element as CachedNoteElement;
    const body = cached.__grHoldBody;
    const tail = cached.__grHoldTail;
    // 先按量化后的数值早退，避免每帧无谓地拼接 transform 字符串（降低 GC 压力）。
    const topQ = Math.round(topOffset * 10) / 10;
    const scaleQ = Math.round((height / HOLD_BODY_BASE_HEIGHT) * 10000) / 10000;
    if (body && (cached.__grBodyTopQ !== topQ || cached.__grBodyHeightQ !== scaleQ)) {
      cached.__grBodyTopQ = topQ;
      cached.__grBodyHeightQ = scaleQ;
      const bodyValue =
        `translate3d(0, ${topQ.toFixed(1)}px, 0) scaleY(${scaleQ.toFixed(4)})`;
      cached.__grBodyTransform = bodyValue;
      body.style.transform = bodyValue;
      this.perf.writes++;
      holdDiag.bump('holdTransformWrites');
    }
    const tailQ = Math.round(tailTop * 10) / 10;
    if (tail && cached.__grTailTopQ !== tailQ) {
      cached.__grTailTopQ = tailQ;
      const withTail = element.classList.contains('with-tail');
      const tailValue = `translate3d(${withTail ? '-50%' : '0'}, ${tailQ.toFixed(1)}px, 0)`;
      cached.__grTailTransform = tailValue;
      tail.style.transform = tailValue;
      this.perf.writes++;
      holdDiag.bump('holdTransformWrites');
    }
  }

  /** 按住高亮只在状态翻转时改 class，避免每帧重启 transition / 动画。 */
  private setHolding(element: HTMLElement, holding: boolean): void {
    const cached = element as CachedNoteElement;
    if (cached.__grHolding === holding) return;
    cached.__grHolding = holding;
    element.classList.toggle('is-holding', holding);
  }

  /** 尾巴 note 的脉冲高亮只在状态翻转时改 class。 */
  private setTailNear(element: HTMLElement, near: boolean): void {
    const cached = element as CachedNoteElement;
    if (cached.__grTailNear === near) return;
    cached.__grTailNear = near;
    element.classList.toggle('is-tail-near', near);
  }

  /** allow-release 视觉只在状态翻转时改 class，不增加逐帧样式写入。 */
  private setAllowReleaseVisual(element: HTMLElement, unheld: boolean, tailCheck: boolean): void {
    const cached = element as CachedNoteElement;
    if (cached.__grUnheld !== unheld) {
      cached.__grUnheld = unheld;
      element.classList.toggle('is-unheld', unheld);
    }
    if (cached.__grTailCheck !== tailCheck) {
      cached.__grTailCheck = tailCheck;
      element.classList.toggle('is-tail-check', tailCheck);
    }
  }

  /** 方向反转只告警一次，计入调试快照，不影响任何判定字段 */
  private warnDirection(note: HoldNote, headY: number, tailY: number): void {
    if (this.warnedDirections.has(note.id)) return;
    this.warnedDirections.add(note.id);
    this.directionReversals++;
    console.warn(
      `[GlassRhythm] Hold 方向反转，已交换绘制 head/tail：id=${note.id} ` +
      `headTime=${note.headTime.toFixed(3)} tailTime=${note.tailTime.toFixed(3)} ` +
      `headY=${headY.toFixed(1)} tailY=${tailY.toFixed(1)}`,
    );
  }

  private clearHoldGeometry(element: HTMLElement): void {
    // 旧版 CSS 变量仅在兼容旧缓存时清理；按住态不再逐帧写入。
    element.style.removeProperty('--hold-top');
    element.style.removeProperty('--hold-height');
    element.style.removeProperty('--hold-tail-top');
    const cached = element as CachedNoteElement;
    cached.__grHoldTop = undefined;
    cached.__grHoldHeight = undefined;
    cached.__grHoldTailTop = undefined;
    cached.__grBodyTransform = undefined;
    cached.__grTailTransform = undefined;
    cached.__grBodyTopQ = undefined;
    cached.__grBodyHeightQ = undefined;
    cached.__grTailTopQ = undefined;
  }

  /**
   * 键盘 / 点击轨道入口。now 必须是调用瞬间由 AudioContext.currentTime 换算的音乐时间。
   * 每次调用都立刻入缓冲并同步结算，因此同一帧内的多次按键都会被逐条处理。
   */
  hit(lane: number, now: number): HitResult | null {
    this.hasPlayerInput = true;
    // 无论是否命中，先给轨道一个 120ms 的即时高光，确认按键已被接收
    holdDiag.down(lane, false);
    // 按下只产生一次轨道高光；命中后不再二次 flash，避免高物量下 classList 反复重设。
    this.flashLane(lane, true);
    // 冰块提亮是视觉反馈，按「屏幕上此刻看到的位置」取原始时间，不参与判定
    this.pulseNearNote(lane, now);
    if (lane < 0 || lane >= this.laneElements.length) return null;
    this.pressedLanes[lane] = true;

    // 唯一判定时间入口：正 offset（按晚）→ 减去它把输入前移；负 offset 反之
    const adjustedTime = now - this.judgeOffsetMs / 1000;
    // 复用 8 个预分配槽位；缓冲满时丢弃最旧输入，不在热路径创建对象。
    const slot = this.freeInputSlots.pop() ?? this.inputBuffer.shift()!;
    slot.lane = lane;
    slot.time = adjustedTime;
    this.inputBuffer.push(slot);
    // 同一帧多次按键按音频时间排序，保证判定顺序与真实输入顺序一致
    this.inputBuffer.sort((a, b) => a.time - b.time);
    return this.drainInputBuffer();
  }

  /**
   * 松开轨道键。
   * - 无尾判：tailTime 之前松手 = 中途断连 Miss；tailTime 之后松手不影响已完成结果。
   * - 有尾判：tailTime ± 窗口内松手 = 尾判成功；松早 / 松晚都断连。
   */
  release(lane: number, now: number): void {
    holdDiag.up(lane);
    if (lane >= 0 && lane < this.laneElements.length) this.pressedLanes[lane] = false;
    // 与 hit() 相同的符号约定：松开时刻也先平移输入时间
    this.settleRelease(lane, now - this.judgeOffsetMs / 1000);
  }

  /**
   * Auto Play 专用判定入口：直接进入判定核心，不经过输入缓冲、轨道高光与按键映射。
   * 传入的是音乐时间；offset 与手动输入使用完全相同的唯一入口。
   */
  autoHit(lane: number, musicTime: number): HitResult | null {
    const hit = this.resolveHit(lane, musicTime - this.judgeOffsetMs / 1000);
    if (hit && hit.type === 'hold' && this.tailMode === 'allow-release') {
      this.autoHeldLanes.add(lane);
    }
    return hit;
  }

  /** Auto Play 系统接管的 Hold 松手：复用与手动松手完全相同的结算，不写按键状态。 */
  autoRelease(lane: number, musicTime: number): void {
    this.settleRelease(lane, musicTime - this.judgeOffsetMs / 1000);
    if (this.tailMode !== 'allow-release') this.autoHeldLanes.delete(lane);
  }

  /** allow-release 用：手动按住或 Auto 系统维持都算“当前按住”。 */
  isHoldHeld(id: string): boolean {
    if (this.tailMode !== 'allow-release') return true;
    const index = this.activeHoldIndices.get(id);
    if (index == null) return false;
    const note = this.notes[index];
    if (!note || note.type !== 'hold') return false;
    return this.autoHeldLanes.has(note.lane) || this.pressedLanes[note.lane] === true;
  }

  private settleRelease(lane: number, adjustedTime: number): void {
    if (this.tailMode === 'allow-release') {
      // 中途松手不是最终判定：只更新按住状态，tick 与 combo 由 ComboTracker 暂停。
      // Auto 在 tailTime 发出的系统松手不清除按住位，交给尾部扫描判“尾部按住成功”。
      let withinTailWindow = false;
      for (const [id, index] of this.activeHoldIndices) {
        const note = this.notes[index];
        if (!note || note.type !== 'hold' || note.lane !== lane) continue;
        if (this.tailResolved.has(id) || this.holdBreakResolved.has(id)) continue;
        withinTailWindow = adjustedTime <= note.tailTime + this.tailWindowMs / 1000;
        break;
      }
      if (!withinTailWindow) this.autoHeldLanes.delete(lane);
      return;
    }
    for (const [id, index] of this.activeHoldIndices) {
      const note = this.notes[index];
      if (
        !note || note.type !== 'hold' || note.lane !== lane ||
        this.tailResolved.has(id) || this.holdBreakResolved.has(id)
      ) continue;
      const dtMs = (adjustedTime - note.tailTime) * 1000;
      if (this.tailMode === 'no-tail') {
        if (dtMs < 0) this.settleHoldBreak(note, dtMs);
        else this.settleHoldComplete(note, adjustedTime);
      } else if (dtMs < -this.tailWindowMs) {
        this.settleTail(note, 'MISS', 'early', dtMs);
      } else if (dtMs <= this.tailWindowMs) {
        this.settleTail(note, 'HIT', 'grace', dtMs);
      } else {
        this.settleTail(note, 'MISS', 'late', dtMs);
      }
      break;
    }
  }

  /** 找到仍在场上的 Hold note DOM，供尾判成功 / 失败复用现有收尾动画。 */
  private findHoldEntry(id: string): { index: number; element: HTMLElement } | null {
    for (const [index, element] of this.active) {
      if (this.notes[index]?.id === id) return { index, element };
    }
    return null;
  }

  /** 无尾判自然到 tailTime：只收尾淡出，不产生尾部判定，也不要求松手时机。 */
  private settleHoldComplete(note: HoldNote, now: number): void {
    if (this.tailResolved.has(note.id) || this.holdBreakResolved.has(note.id)) return;
    if (!this.holdCompleteUntil.has(note.id)) {
      this.holdCompleteUntil.set(note.id, Math.max(note.tailTime, now) + NOTE_EXIT_WINDOW);
      const entry = this.findHoldEntry(note.id);
      if (entry) {
        entry.element.classList.add('is-tail-complete');
        this.setHolding(entry.element, false);
      }
    }
  }

  /** 无尾判提前松手：头判保留，但本次 Hold 记一次 Miss、断 combo、碎裂暗沉。 */
  private settleHoldBreak(note: HoldNote, deltaMs: number): void {
    if (this.holdBreakResolved.has(note.id) || this.tailResolved.has(note.id)) return;
    this.holdBreakResolved.add(note.id);
    note.holdBroken = true;
    this.activeHoldIndices.delete(note.id);
    this.holdCompleteUntil.delete(note.id);
    this.stats.miss++;
    this.logJudge(
      `[Judge] noteId=${note.id} lane=${note.lane} delta=${deltaMs.toFixed(1)}ms ` +
      `result=HOLD_BREAK reason=early`,
    );
    this.onTailResult?.({
      note, lane: note.lane, outcome: 'MISS', reason: 'early', deltaMs, mode: 'no-tail',
    });
    this.failHoldVisual(note);
  }

  /** 有尾判统一写入尾部结果并广播事件；只改 tailResult，不覆盖 head 判定 */
  private settleTail(
    note: HoldNote,
    outcome: 'HIT' | 'MISS',
    reason: TailResultEvent['reason'],
    deltaMs: number,
  ): void {
    if (this.tailResolved.has(note.id)) return;
    this.tailResolved.add(note.id);
    this.tailResults.set(note.id, outcome);
    note.tailResult = outcome;
    this.activeHoldIndices.delete(note.id);
    this.allowReleaseUnheldAtTail.delete(note.id);
    if (this.tailMode === 'allow-release') this.autoHeldLanes.delete(note.lane);
    if (outcome === 'MISS') this.stats.miss++;
    this.logJudge(
      `[Judge] noteId=${note.id} lane=${note.lane} delta=${deltaMs.toFixed(1)}ms ` +
      `result=${outcome === 'HIT' ? 'TAIL_HIT' : 'TAIL_MISS'} reason=${reason}`,
    );
    this.onTailResult?.({
      note, lane: note.lane, outcome, reason, deltaMs, mode: this.tailMode,
    });
    const entry = this.findHoldEntry(note.id);
    if (!entry) return;
    this.active.delete(entry.index);
    if (outcome === 'HIT') {
      // Tap 同款闪白碎裂；尾判成功不再播放额外音效。
      this.finishElement(entry.element, 'PERFECT', '#ffffff', entry.index);
      this.spawnBurst(note.lane, this.judgeY, note.color, entry.index, 'PERFECT');
      this.spawnGrade('PERFECT', note.lane, this.judgeY);
    } else {
      this.failHoldVisual(note, entry);
    }
  }

  /** 尾判 / 按住失败：长条碎裂暗沉，并补一次短促碎片与 MISS 标签 */
  private failHoldVisual(note: HoldNote, known?: { index: number; element: HTMLElement }): void {
    const entry = known ?? this.findHoldEntry(note.id);
    if (entry) {
      this.active.delete(entry.index);
      this.finishElement(entry.element, 'MISS', note.color, entry.index);
    }
    this.spawnShards(note.lane, this.judgeY, note.color, 'MISS', note.lane);
    this.spawnGrade('MISS', note.lane, this.judgeY);
  }

  /** 调试面板数据：最近判定 + 当前可判定 note + 异常次数 */
  getDebugState(now: number): DebugSnapshot {
    const pending: DebugSnapshot['pending'] = [];
    for (let i = Math.max(0, this.missCursor); i < this.notes.length; i++) {
      const note = this.notes[i];
      if (note.time > now + 4) break;
      if (this.judged[i]) continue;
      pending.push({
        id: note.id,
        time: note.time,
        lane: note.lane,
        type: note.type,
        ...(note.type === 'hold' ? { tailTime: note.tailTime } : {}),
      });
    }
    return {
      recent: [...this.decisions],
      pending,
      anomalies: this.anomalies,
      directionReversals: this.directionReversals,
      tailMode: this.tailMode,
      tailWindowMs: this.tailWindowMs,
      holdHitMs: this.holdHitMs,
      holdBarelyMs: this.holdBarelyMs,
    };
  }

  /** 单条 note 的状态快照，供调试与测试断言使用 */
  getNoteState(id: string): NoteStateSnapshot | null {
    const note = this.notes.find((n) => n.id === id);
    if (!note) return null;
    return {
      status: note.status,
      result: note.result,
      judged: note.judged,
      tailResult: this.tailResults.get(id) ?? (note.type === 'hold' ? note.tailResult ?? null : null),
      holdBroken: note.type === 'hold' ? note.holdBroken === true : false,
    };
  }

  /** 同步排空输入缓冲；每次按键事件都会调用，判定不依赖 rAF */
  private drainInputBuffer(): HitResult | null {
    let last: HitResult | null = null;
    while (this.inputBuffer.length > 0) {
      const input = this.inputBuffer.shift()!;
      this.stats.inputs++;
      const result = this.resolveHit(input.lane, input.time);
      if (this.freeInputSlots.length < INPUT_BUFFER_MAX) this.freeInputSlots.push(input);
      if (result) last = result;
    }
    return last;
  }

  /** 有序 note 数组上的下界二分：返回第一个 time >= target 的索引。 */
  private findFirstAtOrAfter(target: number): number {
    let lo = 0;
    let hi = this.notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.notes[mid].time < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * 在按键时间戳上寻找窗口内最近、且尚未判定的同轨 note。
   * 顺序固定：hit() 已先平移 offset → 这里按 |delta| 取最近 → 最后才分档。
   */
  private resolveHit(lane: number, now: number): HitResult | null {
    const upper = now + this.window.miss;
    let targetIndex = -1;
    let bestDelta = Infinity;

    // 只扫描 miss 窗口内的 note（约 110ms），不再从谱面起点遍历。
    const start = Math.max(this.missCursor, this.findFirstAtOrAfter(now - this.window.miss));
    for (let i = start; i < this.notes.length; i++) {
      const note = this.notes[i];
      if (note.time > upper) break;
      if (note.lane !== lane) continue;
      const delta = note.time - now;
      if (Math.abs(delta) > this.window.miss) continue;

      // 已判定的 note 仍可能被下一次输入“碰到”：高亮为异常，绝不重复结算
      if (this.judged[i] || this.judgedIds.has(note.id)) {
        this.anomalies++;
        this.recordDecision(note.id, lane, delta * 1000, 'ANOMALY', now);
        console.warn(
          `[Judge] noteId=${note.id} lane=${lane} delta=${(delta * 1000).toFixed(1)}ms result=ANOMALY(已判定)`,
        );
        continue;
      }

      if (Math.abs(delta) < Math.abs(bestDelta)) {
        bestDelta = delta;
        targetIndex = i;
      }
    }
    if (targetIndex < 0) return null; // 空击只保留轨道高光，不消耗 note

    const note = this.notes[targetIndex];
    const judgement = classifyJudgement(Math.abs(bestDelta) * 1000, this.window);
    if (judgement === 'miss') return null; // 双保险：分档为 Miss 时不消耗 note
    const grade: Grade = judgement.toUpperCase() as Grade;
    // 旧字段保持兼容：Hold 仍写 HIT / BARELY，Tap / Chord 写四档大写
    const legacy: DecisionResult = note.type === 'hold'
      ? judgement === 'good' ? 'BARELY' : 'HIT'
      : grade;
    const noteResult: NoteResult = note.type === 'hold'
      ? judgement === 'good' ? 'BARELY' : 'HIT'
      : judgement === 'perfect' ? 'PERFECT' : 'GOOD';

    this.markJudged(targetIndex, noteResult);
    // 尾部结算按 id 索引，避免长 Hold 的头部被 missCursor 越过后找不到
    if (note.type === 'hold') {
      this.activeHoldIndices.set(note.id, targetIndex);
      holdDiag.bump('holdHits');
    }
    if (judgement === 'perfect') this.stats.perfect++;
    else if (judgement === 'great') this.stats.great++;
    else this.stats.good++;

    const judgeY = this.judgeY;
    const element = this.active.get(targetIndex);
    if (element) {
      this.active.delete(targetIndex);
      this.finishElement(element, grade, note.color, targetIndex);
    }
    this.spawnShards(lane, judgeY, note.color, grade, targetIndex);
    this.spawnBurst(lane, judgeY, note.color, targetIndex, grade);
    this.spawnGrade(grade, lane, judgeY);

    // 轨道高光已在 hit() 入口一次性给出；这里只保留判定线/震屏反馈。
    if (grade === 'PERFECT' && !this.holdFxOff) {
      this.pulseJudgeLine();
      this.shakeScreen();
    }

    this.recordDecision(note.id, lane, bestDelta * 1000, legacy, now);
    this.logJudge(
      `[Judge] noteId=${note.id} lane=${lane} delta=${(bestDelta * 1000).toFixed(1)}ms result=${judgement}`,
    );
    const hit: HitResult = {
      note,
      noteId: note.id,
      type: note.type,
      lane,
      delta: bestDelta,
      deltaMs: bestDelta * 1000,
      result: judgement,
      grade,
      decision: legacy,
    };
    this.onResult?.(hit);
    return hit;
  }

  /** 判定后立刻移出可判定列表，并写入 note 自身的状态字段 */
  private markJudged(index: number, result: NoteResult): void {
    const note = this.notes[index];
    note.judged = true;
    note.result = result;
    note.status = 'judged';
    this.judged[index] = 1;
    this.judgedIds.add(note.id);
  }

  private recordDecision(
    noteId: string,
    lane: number,
    deltaMs: number,
    result: DecisionResult,
    at: number,
  ): void {
    this.decisions.unshift({ noteId, lane, deltaMs: Math.round(deltaMs), result, at });
    if (this.decisions.length > RECENT_DECISIONS) this.decisions.length = RECENT_DECISIONS;
  }

  private isValidHold(note: HoldNote): boolean {
    return (
      Number.isFinite(note.headTime) &&
      note.headTime >= 0 &&
      Number.isFinite(note.duration) &&
      note.duration > 0 &&
      Number.isFinite(note.tailTime) &&
      note.tailTime > note.headTime &&
      Math.abs(note.time - note.headTime) < 1e-6
    );
  }

  /** 缺头 / 缺尾 / 非法时长的 Hold 整条不渲染，只警告一次 */
  private warnHold(note: ChartNote): void {
    if (this.warnedHolds.has(note.id)) return;
    this.warnedHolds.add(note.id);
    console.warn('[GlassRhythm] Hold 缺少 head/tail 数据，已整条跳过渲染与判定', note.id, note);
  }

  private createElement(): HTMLElement {
    const element = document.createElement('div');
    holdDiag.bump('domCreates');
    // 裂纹默认隐藏，只在 Good 命中时显示；碎片不放在 note 内部，避免被 overflow 裁掉
    element.innerHTML =
      '<span class="hold-body"></span><span class="hold-tail"></span>' +
      '<span class="hold-head-arrow"></span>' +
      '<span class="note-core"></span><span class="note-shine"></span>' +
      '<span class="chord-mark"></span>' +
      '<i class="crack c1"></i><i class="crack c2"></i><i class="crack c3"></i>';
    const cached = element as CachedNoteElement;
    cached.__grHoldBody = element.querySelector<HTMLElement>('.hold-body') ?? undefined;
    cached.__grHoldTail = element.querySelector<HTMLElement>('.hold-tail') ?? undefined;
    return element;
  }

  private recycle(element: HTMLElement): void {
    this.writeOpacity(element, '0');
    element.style.visibility = 'hidden';
    this.writeTransform(element, -200);
    element.style.removeProperty('translate');
    this.clearHoldGeometry(element);
    element.classList.remove(
      'near', 'is-visible', 'is-hold', 'is-chord', 'is-holding',
      'with-tail', 'is-tail-near', 'is-tail-complete', 'is-tail-fail',
    );
    const cached = element as CachedNoteElement;
    cached.__grNear = undefined;
    cached.__grHolding = undefined;
    cached.__grTailNear = undefined;
    delete element.dataset.noteId;
    this.clearTapPop(element);
    // 空载关键：高物量 / 低特效下离开活动窗口的 note 直接从 DOM 摘除，
    // 避免隐藏元素继续占用合成层；低密度谱面保留原有隐藏复用路径。
    if (this.highDensity || this.lowFx) {
      element.remove();
      this.perf.detached++;
    }
    this.pool.push(element);
    this.perf.recycled++;
  }

  /** 按判定结果收尾：Perfect 炸裂、Great 中等级、Good 裂纹淡出、Miss 暗沉下坠 */
  private finishElement(element: HTMLElement, grade: Grade, color: string, index: number): void {
    element.style.visibility = 'visible';
    element.style.setProperty('--note-color', color);
    element.classList.remove('near', 'is-holding', 'is-tail-near', 'is-tail-complete', 'is-tail-fail');
    this.clearTapPop(element); // 命中收尾动画优先于按键脉冲
    const visualClass =
      grade === 'PERFECT' ? 'is-perfect'
        : grade === 'GREAT' ? 'is-great'
          : grade === 'GOOD' ? 'is-good' : 'is-miss';
    element.classList.add(visualClass);
    const lifetime = grade === 'PERFECT' ? 440 : grade === 'GREAT' ? 360 : grade === 'GOOD' ? 320 : 420;
    window.setTimeout(() => {
      const note = this.notes[index];
      if (note && note.status === 'judged') note.status = 'resolved';
      // 留在原轨道但移除 .note class 并隐藏：避免每次命中都 remove/insert DOM 节点。
      element.className = '';
      this.writeOpacity(element, '0');
      element.style.visibility = 'hidden';
      this.writeTransform(element, -200);
      element.style.removeProperty('translate');
      this.clearHoldGeometry(element);
      delete element.dataset.noteId;
      this.clearTapPop(element);
      if (this.highDensity || this.lowFx) {
        element.remove();
        this.perf.detached++;
      }
      this.pool.push(element);
      this.perf.recycled++;
    }, lifetime);
  }

  /**
   * 按键/点击时，给该轨道判定线附近的冰块一次短暂提亮（不放大）：
   * 取离判定线最近、尚未判定的冰块，命中后由 finishElement 接管收尾动画。
   */
  private pulseNearNote(lane: number, now: number): void {
    if (lane < 0 || lane >= this.laneElements.length) return;

    let targetIndex = -1;
    let bestDelta = Infinity;
    const start = Math.max(this.missCursor, this.findFirstAtOrAfter(now - PRESS_POP_WINDOW));
    for (let i = start; i < this.notes.length; i++) {
      const note = this.notes[i];
      if (note.time > now + PRESS_POP_WINDOW) break;
      if (note.lane !== lane || this.judged[i]) continue;
      const delta = note.time - now;
      if (delta < -PRESS_POP_WINDOW) continue; // 判定线两侧对称，越过较多的不再响应
      if (Math.abs(delta) < Math.abs(bestDelta)) {
        bestDelta = delta;
        targetIndex = i;
      }
    }
    if (targetIndex < 0) return;

    const element = this.active.get(targetIndex);
    if (!element) return; // 还未进入渲染窗口的冰块没有可提亮的元素
    this.clearTapPop(element);
    element.classList.add('is-tapped');
    const timer = window.setTimeout(() => {
      element.classList.remove('is-tapped');
      this.tapTimers.delete(element);
    }, PRESS_POP_MS);
    this.tapTimers.set(element, timer);
  }

  /** 清掉某个冰块上尚未结束的按键脉冲，防止池化复用后残留 */
  private clearTapPop(element: HTMLElement): void {
    const timer = this.tapTimers.get(element);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.tapTimers.delete(element);
    }
    element.classList.remove('is-tapped');
  }

  /**
   * 命中闪光专用层：一次性创建、常驻在轨道内，z-index 低于 note。
   * 只在初始化时写样式；命中时不触碰 note 树，也不改会触发布局的 width/height/top/left。
   */
  private ensureLaneFlash(element: CachedLaneElement): HTMLElement {
    if (element.__grFlash) return element.__grFlash;
    const flash = document.createElement('div');
    flash.className = 'lane-flash';
    element.appendChild(flash);
    element.__grFlash = flash;
    return flash;
  }

  /**
   * 轨道按键脉冲：未命中也触发，Perfect 时使用更强的光柱。
   * 视觉改由 .lane-flash 的 opacity 动画承担；.pressed / .lane-hit-strong 仅保留状态语义给其它模块。
   * 交替 class 重启动画，避免读取 offsetWidth 造成强制同步布局。
   */
  private flashLane(lane: number, strong = false): void {
    const element = this.laneElements[lane] as CachedLaneElement | undefined;
    if (!element) return;
    const flash = this.ensureLaneFlash(element);
    if (!element.classList.contains('pressed')) {
      element.classList.add('pressed');
      holdDiag.bump('laneHighlight');
      window.clearTimeout(this.laneTimers[lane]);
      this.laneTimers[lane] = window.setTimeout(() => element.classList.remove('pressed'), 120);
      element.__grPressParity = (element.__grPressParity ?? 0) ^ 1;
      const cls = element.__grPressParity ? 'flash-press-b' : 'flash-press-a';
      flash.classList.remove('flash-press-a', 'flash-press-b');
      flash.classList.add(cls);
      window.setTimeout(() => flash.classList.remove(cls), 130);
    }
    if (!strong) return;
    element.classList.add('lane-hit-strong');
    holdDiag.bump('laneHighlight');
    window.clearTimeout(this.laneStrongTimers[lane]);
    this.laneStrongTimers[lane] = window.setTimeout(
      () => element.classList.remove('lane-hit-strong'), 120,
    );
    element.__grStrongParity = (element.__grStrongParity ?? 0) ^ 1;
    const cls = element.__grStrongParity ? 'flash-strong-b' : 'flash-strong-a';
    flash.classList.remove('flash-strong-a', 'flash-strong-b');
    flash.classList.add(cls);
    window.setTimeout(() => flash.classList.remove(cls), 150);
  }

  private pulseJudgeLine(): void {
    if (this.lowFx) return; // 低特效只保留闪光层 + 数字 + 音效
    this.judgeLine.classList.add('pulse');
    window.setTimeout(() => this.judgeLine.classList.remove('pulse'), 180);
  }

  /** 1–2px 屏幕震动，80ms 内衰减；高物量 / 低特效下关闭，避免连续布局抖动。 */
  private shakeScreen(): void {
    if (this.lowFx || this.highDensity) return;
    this.stage.classList.add('shake');
    window.setTimeout(() => this.stage.classList.remove('shake'), 80);
  }

  /** 多 Hold / 移动端 / 低特效叠加时收紧粒子预算，避免命中瞬间 DOM 与样式洪峰。 */
  private particleCeiling(): number {
    let cap = this.activeHoldIndices.size > 1 ? 36 : MAX_ACTIVE_PARTICLES;
    if (isCoarsePointer()) cap = Math.min(cap, HIT_FEEDBACK_CONFIG.mobileParticleCap);
    else cap = Math.min(cap, HIT_FEEDBACK_CONFIG.desktopParticleCap);
    if (this.lowFx) cap = Math.min(cap, HIT_FEEDBACK_CONFIG.lowFxParticleCap);
    return cap;
  }

  /** 高物量/移动/低特效下只允许 Perfect 出粒子，且隔次生成；总量与组数都有硬上限。 */
  private canSpawnEffect(grade: Grade): boolean {
    // 简化 Hold 特效：按住期间不生成碎片/光点，只保留判定文字。
    if (this.holdFxOff) return false;
    // 低特效命中反馈：只留音效 + 轨道闪光 + 数字变化，彻底关闭粒子。
    if (this.lowFx && HIT_FEEDBACK_CONFIG.lowFxParticleCap <= 0) return false;
    if (this.activeGroups >= MAX_EFFECT_GROUPS) return false;
    if (isCoarsePointer() && HIT_FEEDBACK_CONFIG.mobilePerfectOnly && grade !== 'PERFECT') return false;
    if (this.highDensity) {
      if (grade !== 'PERFECT') return false;
      this.particleTick++;
      if (this.particleTick % 2 === 0) return false;
    }
    return true;
  }

  private takeEffect(pool: HTMLElement[], className: string): HTMLElement {
    const pooled = pool.pop();
    const element = pooled ?? document.createElement('div');
    if (!pooled) holdDiag.bump('domCreates');
    holdDiag.bump('particleSpawns');
    element.className = className;
    element.style.cssText = '';
    this.activeGroups++;
    return element;
  }

  private releaseEffect(pool: HTMLElement[], element: HTMLElement): void {
    holdDiag.bump('domDestroys');
    element.className = '';
    element.style.cssText = '';
    element.remove();
    pool.push(element);
    this.activeGroups = Math.max(0, this.activeGroups - 1);
  }

  /** 完整度奖励 / 尾部命中：轨道上出现一圈柔和光环，不改判定分数 */
  private spawnCompletion(lane: number, y: number, color: string): void {
    const laneElement = this.laneElements[lane];
    if (!laneElement) return;
    const ring = this.takeEffect(this.effectPools.ring, 'completion-ring');
    ring.style.top = `${y}px`;
    ring.style.setProperty('--note-color', color);
    laneElement.appendChild(ring);
    const pool = this.effectPools.ring;
    ring.addEventListener('animationend', () => this.releaseEffect(pool, ring), { once: true });
  }

  /**
   * 冰片碎片：Perfect 6–10 片，Great 4–6 片，Good 2–3 片；
   * 方向从冰块中心向外并略微向下，元素全部来自对象池。
   */
  private spawnShards(lane: number, y: number, color: string, grade: Grade, index: number): void {
    if (!this.canSpawnEffect(grade)) return;
    const laneElement = this.laneElements[lane];
    const room = this.particleCeiling() - this.activeParticles;
    if (!laneElement || room <= 0) return;
    const isPerfect = grade === 'PERFECT';
    const isGreat = grade === 'GREAT';
    const rawCount = isPerfect ? 6 + (index % 5) : isGreat ? 4 + (index % 3) : 2 + (index % 2);
    const budget = this.lowFx || this.highDensity ? 3 : 10;
    const count = Math.min(room, budget, rawCount);
    this.activeParticles += count;
    const container = this.takeEffect(this.effectPools.shatter, `shatter shatter-${grade.toLowerCase()}`);
    container.style.top = `${y}px`;
    container.style.setProperty('--note-color', color);

    for (let i = 0; i < count; i++) {
      const shard = this.shardPool.pop() ?? document.createElement('i');
      shard.className = 'shard';
      // 角度铺开在 0–180 度（正值向下），形成“向外、略向下”的扇形
      const angle = Math.round((178 / Math.max(1, count - 1)) * i + ((index + i) % 5) * 4);
      const distance = (isPerfect ? 26 : 14) + ((index + i) % 3) * (isPerfect ? 8 : 4);
      const life = (isPerfect ? 300 : 200) + ((index + i * 3) % 5) * 50;
      shard.style.setProperty('--angle', `${angle}deg`);
      shard.style.setProperty('--dist', `${distance}px`);
      shard.style.setProperty('--life', `${life}ms`);
      shard.style.setProperty('--size', `${(isPerfect ? 6 : 4) + (i % 3)}px`);
      shard.style.setProperty('--rot', `${(index + i) % 2 === 0 ? -24 : 28}deg`);
      container.appendChild(shard);
      window.setTimeout(() => {
        shard.remove();
        shard.className = '';
        this.shardPool.push(shard);
        this.activeParticles = Math.max(0, this.activeParticles - 1);
      }, life + 40);
    }

    laneElement.appendChild(container);
    const pool = this.effectPools.shatter;
    window.setTimeout(() => this.releaseEffect(pool, container), isPerfect ? 540 : 320);
  }

  /** 细小光点：Perfect 3–6 个，Good 2–3 个，数量随 note 位置确定 */
  private spawnBurst(lane: number, y: number, color: string, index: number, grade: Grade): void {
    if (!this.canSpawnEffect(grade)) return;
    const laneElement = this.laneElements[lane];
    const room = this.particleCeiling() - this.activeParticles;
    if (!laneElement || room <= 0) return;
    const rawCount = grade === 'PERFECT' ? 3 + (index % 4) : 2 + (index % 2);
    const count = Math.min(room, this.lowFx || this.highDensity ? 2 : rawCount);
    this.activeParticles += count;
    const burst = this.takeEffect(this.effectPools.burst, 'burst');
    burst.style.top = `${y}px`;
    burst.style.setProperty('--note-color', color);
    burst.style.setProperty('--note-glow', `${color}88`);
    for (let i = 0; i < count; i++) {
      const spark = this.effectPools.spark.pop() ?? document.createElement('i');
      spark.className = '';
      spark.style.cssText = '';
      spark.style.setProperty('--angle', `${Math.round((360 / count) * i + (index % 5) * 7)}deg`);
      spark.style.setProperty('--dist', `${18 + (i % 3) * 7}px`);
      spark.style.animationDelay = `${i * 9}ms`;
      burst.appendChild(spark);
      const sparkPool = this.effectPools.spark;
      window.setTimeout(() => {
        spark.remove();
        spark.className = '';
        spark.style.cssText = '';
        sparkPool.push(spark);
        this.activeParticles = Math.max(0, this.activeParticles - 1);
      }, 420);
    }
    laneElement.appendChild(burst);
    const pool = this.effectPools.burst;
    burst.addEventListener('animationend', () => this.releaseEffect(pool, burst), { once: true });
  }

  private spawnGrade(grade: Grade, lane: number, y: number): void {
    const laneElement = this.laneElements[lane];
    if (!laneElement || this.activeGroups >= MAX_EFFECT_GROUPS) return;
    const label = this.takeEffect(this.effectPools.grade, `grade-float grade-${grade.toLowerCase()}`);
    label.textContent = grade;
    label.style.top = `${y - 22}px`;
    laneElement.appendChild(label);
    const pool = this.effectPools.grade;
    label.addEventListener('animationend', () => this.releaseEffect(pool, label), { once: true });
  }

  private clearVisuals(): void {
    for (const element of this.active.values()) {
      this.clearTapPop(element);
      element.remove();
    }
    this.active.clear();
    for (const element of this.pool) {
      this.clearTapPop(element);
      element.remove();
    }
    this.pool.length = 0;
    for (const shard of this.shardPool) shard.remove();
    this.shardPool.length = 0;
    for (const key of Object.keys(this.effectPools) as (keyof typeof this.effectPools)[]) {
      for (const element of this.effectPools[key]) element.remove();
      this.effectPools[key].length = 0;
    }
    this.activeParticles = 0;
    this.activeGroups = 0;
    this.judgeLine.classList.remove('pulse');
    this.stage.classList.remove('shake');
    for (const lane of this.laneElements) {
      lane.querySelectorAll('.burst, .grade-float, .shatter, .completion-ring').forEach((node) => node.remove());
    }
  }
}
