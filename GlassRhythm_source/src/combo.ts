/**
 * Combo 系统：只订阅判定结果事件，不参与判定本身。
 * - 判定模块（renderer）输出 HitResult / TailResultEvent；
 * - ComboTracker 把结果翻译成连击变化，并按 AudioContext 音频时间推进 Hold tick；
 * - ComboDisplay 只消费变化事件，负责 DOM 数字与动画。
 *
 * tick 不使用 setInterval：每帧用 currentTime - lastTickTime 计算 floor 倍数，
 * 因此掉帧、后台节流都不会漏计或重复计，也不会依赖帧率。
 */
import { holdDiag } from './holdDiag';
import { HIT_FEEDBACK_CONFIG, isCoarsePointer } from './hitFeedback';
import type { HitResult, TailResultEvent } from './renderer';
import type { HoldMode, HoldNote } from './types';

/** 'full' 兼容别名由 renderer 提供；这里只处理归一化后的两种模式。 */
type LegacyTailMode = HoldMode | 'full';
export const DEFAULT_COMBO_TICK_INTERVAL = 1; // 秒，Hold 每满 1 秒 +1
export const DEFAULT_TAIL_GRACE_MS = 80; // 有尾判窗口半宽，以 tailTime 为中心
const MIN_TICK_INTERVAL = 0.1;
const MAX_TICK_INTERVAL = 10;

export type ComboChangeKind = 'hit' | 'tick' | 'break' | 'settle' | 'reset';

export interface ComboChange {
  kind: ComboChangeKind;
  combo: number;
  maxCombo: number;
  /** 本次变化的增量（断连为负的旧值） */
  delta: number;
}

export interface ActiveHoldSnapshot {
  id: string;
  lane: number;
  /** 已按住时长（毫秒，最多算到 tailTime） */
  heldMs: number;
  /** 距离下一次 tick 的剩余毫秒数 */
  nextTickMs: number;
  /** 已经累计的 tick 数 */
  ticks: number;
  tailTime: number;
  /** allow-release：当前是否按住（松开时 tick 暂停） */
  held: boolean;
}

export interface ComboSnapshot {
  combo: number;
  maxCombo: number;
  tickInterval: number;
  tailGraceMs: number;
  tailMode: HoldMode;
  activeHolds: ActiveHoldSnapshot[];
}

interface ActiveHold {
  note: HoldNote;
  lane: number;
  /** 命中瞬间的（已补偿偏移的）音频时间 */
  startTime: number;
  /** 上一次发 tick 的时间；每发一次就前进整数个 tickInterval */
  lastTickTime: number;
  /** 下次允许处理 tick 的音频时间：未到时整条 Hold 不进入逐帧检查 */
  nextTickAt: number;
  /** 下次需要检查尾判 / 结束的音频时间 */
  nextTailAt: number;
  ticks: number;
  /** allow-release 专用：松开期间暂停 tick，不补算松开时间 */
  held: boolean;
}

/**
 * 连击状态机。
 * 符号约定与普通判定一致：delta = note.time - 按键音频时间，
 * 所以命中时刻 = note.time - delta（delta 已含判定偏移补偿）。
 */
export class ComboTracker {
  onChange?: (change: ComboChange) => void;
  /** Hold 每满一个 tick 间隔触发一次；兼容旧订阅，不影响计连与判定 */
  onTick?: (hold: HoldNote, ticks: number) => void;
  /** 同一帧内所有到期 Hold 合并为一次通知；音效层只读这个，避免多 Hold 重复触发全局更新 */
  onTickBatch?: (ticks: number) => void;

  private comboValue = 0;
  private maxComboValue = 0;
  private readonly active = new Map<string, ActiveHold>();
  private tickInterval = DEFAULT_COMBO_TICK_INTERVAL;
  private tailGraceMs = DEFAULT_TAIL_GRACE_MS;
  private tailMode: HoldMode = 'no-tail';
  /** 所有活跃 Hold 中最早的下一次处理时间；未到时 update 直接返回 */
  private nextWakeAt = Infinity;

  get combo(): number {
    return this.comboValue;
  }

  get maxCombo(): number {
    return this.maxComboValue;
  }

  get config(): { tickInterval: number; tailGraceMs: number; tailMode: HoldMode } {
    return { tickInterval: this.tickInterval, tailGraceMs: this.tailGraceMs, tailMode: this.tailMode };
  }

  /** Hold tick 间隔（秒）。非法值回落到 1 秒并收敛到 0.1–10 秒。 */
  setTickInterval(seconds: number): void {
    this.tickInterval =
      Number.isFinite(seconds) && seconds > 0
        ? Math.min(MAX_TICK_INTERVAL, Math.max(MIN_TICK_INTERVAL, seconds))
        : DEFAULT_COMBO_TICK_INTERVAL;
    for (const hold of this.active.values()) hold.nextTickAt = hold.lastTickTime + this.tickInterval;
    this.recomputeNextWake();
  }

  /** 以当前 BPM 设置“每拍 +1”：60 / bpm 秒 */
  setTickIntervalFromBpm(bpm: number): void {
    if (Number.isFinite(bpm) && bpm > 0) this.setTickInterval(60 / bpm);
  }

  /** 有尾判窗口半宽（毫秒），以 tailTime 为中心；与 renderer 共用同一配置值。 */
  setTailGraceMs(ms: number): void {
    this.tailGraceMs = Number.isFinite(ms) ? Math.min(120, Math.max(40, ms)) : DEFAULT_TAIL_GRACE_MS;
    for (const hold of this.active.values()) hold.nextTailAt = this.tailAt(hold.note);
    this.recomputeNextWake();
  }

  setTailMode(mode: LegacyTailMode): void {
    this.tailMode = mode === 'no-tail' ? 'no-tail' : mode === 'allow-release' ? 'allow-release' : 'with-tail';
    for (const hold of this.active.values()) {
      hold.nextTailAt = this.tailAt(hold.note);
      hold.held = this.tailMode !== 'allow-release' || hold.held;
    }
    this.recomputeNextWake();
  }

  /** 尾判模式等到窗口右边界；allow-release 由 renderer 的尾部事件单一结算。 */
  private tailAt(note: HoldNote): number {
    if (this.tailMode === 'allow-release') return note.tailTime + this.tailGraceMs / 1000;
    return this.tailMode === 'with-tail'
      ? note.tailTime + this.tailGraceMs / 1000
      : note.tailTime;
  }

  /** 重新计算“下一次需要处理任何 Hold”的时间，避免每帧扫描全部活跃 Hold。 */
  private recomputeNextWake(): void {
    let next = Infinity;
    for (const hold of this.active.values()) {
      if (hold.nextTickAt < next) next = hold.nextTickAt;
      if (hold.nextTailAt < next) next = hold.nextTailAt;
    }
    this.nextWakeAt = next;
  }

  /** allow-release：按住状态翻转时重置 tick 基准，松开期间不补算。 */
  setHoldHeld(id: string, held: boolean, now: number): void {
    const hold = this.active.get(id);
    if (!hold || this.tailMode !== 'allow-release' || hold.held === held) return;
    hold.held = held;
    hold.lastTickTime = Math.min(hold.lastTickTime, now);
    hold.nextTickAt = hold.lastTickTime + this.tickInterval;
    this.recomputeNextWake();
  }

  /** 订阅 renderer.onResult：四档结果中只有 miss 断连，其余每 note +1 */
  handleResult(result: HitResult): void {
    if (result.result === 'miss') {
      this.breakCombo();
      return;
    }

    // Chord 的每个成员都是独立 note：一组双押 +2（与判定统计口径一致）
    this.add(1, 'hit');

    if (result.note.type !== 'hold' || this.active.has(result.note.id)) return;
    const note = result.note as HoldNote;
    const startTime = note.time - result.delta;
    this.active.set(note.id, {
      note,
      lane: note.lane,
      startTime,
      // 要求：holdStartTime 与 lastTickTime 都取命中瞬间的音频时间
      lastTickTime: startTime,
      nextTickAt: startTime + this.tickInterval,
      nextTailAt: this.tailAt(note),
      ticks: 0,
      held: true,
    });
    this.recomputeNextWake();
  }

  /** 订阅 renderer.onTailResult：窗口内松开保留，中途松手 / 尾判早晚都断连 */
  handleTail(event: TailResultEvent): void {
    const hold = this.active.get(event.note.id);
    if (!hold) return; // 超时已由 update() 结算，忽略重复事件
    this.active.delete(event.note.id);
    this.recomputeNextWake();
    if (event.outcome === 'MISS') this.breakCombo();
    else this.emit('settle', 0);
  }

  /**
   * 每帧调用，now 必须是 AudioContext 换算出的音乐时间。
   * 多个 Hold 各自独立计时、独立累加，互不影响。
   */
  update(now: number, isHeld?: (id: string) => boolean): void {
    if (!Number.isFinite(now) || this.active.size === 0) return;
    if (this.tailMode === 'allow-release' && isHeld) {
      for (const [id, hold] of this.active) this.setHoldHeld(id, isHeld(id) !== false, now);
    }
    if (now < this.nextWakeAt) return;
    let dueTicks = 0;
    for (const [id, hold] of this.active) {
      holdDiag.bump('holdTickChecks');
      if (!hold.held) continue;
      // 计 tick 只算到 tailTime：到尾后停止累加，不因为继续按键而多给分
      const limit = Math.min(now, hold.note.tailTime);
      if (now >= hold.nextTickAt) {
        const elapsed = limit - hold.lastTickTime;
        const ticks = Math.floor(elapsed / this.tickInterval + 1e-9);
        if (ticks > 0) {
          hold.ticks += ticks;
          hold.lastTickTime += ticks * this.tickInterval;
          hold.nextTickAt = hold.lastTickTime + this.tickInterval;
          // 掉帧补计只发一次音效，避免一帧内补播多个 tick 造成爆音
          dueTicks += ticks;
          this.onTick?.(hold.note, ticks);
          this.add(ticks, 'tick');
        }
      }

      if (now >= hold.nextTailAt && this.tailMode !== 'allow-release') {
        if (this.tailMode === 'with-tail') {
          // 有尾判：越过窗口右边界仍未松手 → 尾判失败，断连
          this.active.delete(id);
          this.breakCombo();
        } else {
          // 无尾判：到 tailTime 正常结束，combo 保留，不要求松开
          this.active.delete(id);
          this.emit('settle', 0);
        }
      }
    }
    if (dueTicks > 0) this.onTickBatch?.(dueTicks);
    this.recomputeNextWake();
  }

  /** 换曲 / 重开 / 停止时清空连击与所有 Hold 计时状态 */
  reset(): void {
    this.comboValue = 0;
    this.maxComboValue = 0;
    this.active.clear();
    this.nextWakeAt = Infinity;
    this.emit('reset', 0);
  }

  /** 调试面板快照：当前连击、每个活跃 Hold 的按住时长与下次 tick 剩余 */
  snapshot(now: number): ComboSnapshot {
    const holds: ActiveHoldSnapshot[] = [];
    for (const hold of this.active.values()) {
      const limit = Math.min(now, hold.note.tailTime);
      holds.push({
        id: hold.note.id,
        lane: hold.lane,
        heldMs: Math.max(0, Math.round((limit - hold.startTime) * 1000)),
        nextTickMs: Math.max(0, Math.round((hold.lastTickTime + this.tickInterval - now) * 1000)),
        ticks: hold.ticks,
        tailTime: hold.note.tailTime,
        held: hold.held,
      });
    }
    return {
      combo: this.comboValue,
      maxCombo: this.maxComboValue,
      tickInterval: this.tickInterval,
      tailGraceMs: this.tailGraceMs,
      tailMode: this.tailMode,
      activeHolds: holds,
    };
  }

  private add(amount: number, kind: ComboChangeKind): void {
    this.comboValue += amount;
    if (this.comboValue > this.maxComboValue) this.maxComboValue = this.comboValue;
    this.emit(kind, amount);
  }

  private breakCombo(): void {
    if (this.comboValue === 0) return;
    const lost = this.comboValue;
    this.comboValue = 0;
    this.emit('break', -lost);
  }

  private emit(kind: ComboChangeKind, delta: number): void {
    this.onChange?.({ kind, combo: this.comboValue, maxCombo: this.maxComboValue, delta });
  }
}

const HIT_PULSE_MS = 140;
const TICK_PULSE_MS = 130;
const BREAK_MS = 240;
const SHARD_MS = 320;

/**
 * Combo 显示组件：只读变化事件，不改判定与计算。
 * 结构由 index.html 提供；data-position="right|top|left" 可切换位置。
 */
const PULSE_CLASSES = ['pulse-hit-a', 'pulse-hit-b', 'pulse-tick-a', 'pulse-tick-b'] as const;

export class ComboDisplay {
  private readonly root: HTMLElement;
  private readonly numberEl: HTMLElement;
  private readonly shardsEl: HTMLElement | null;
  private pulseTimer = 0;
  private breakTimer = 0;
  /** 交替使用两个等价 class 重启 CSS 动画，避免读 offsetWidth 触发强制同步布局。 */
  private pulseParity = 0;
  private lastAriaValue = -1;
  /** 断连碎片在构造时一次性建好并复用，不在命中链路里 createElement。 */
  private readonly pooledShards: HTMLElement[] = [];

  constructor(root: HTMLElement) {
    this.root = root;
    this.numberEl = root.querySelector<HTMLElement>('.combo-number') ?? root;
    this.shardsEl = root.querySelector<HTMLElement>('.combo-shards');
    const scale = isCoarsePointer()
      ? HIT_FEEDBACK_CONFIG.mobileComboPulseScale
      : 1.12;
    this.root.style.setProperty('--combo-pulse-scale', String(scale));
    if (this.shardsEl) {
      for (let i = 0; i < 6; i++) {
        const shard = document.createElement('i');
        shard.className = 'combo-shard is-pooled';
        shard.style.opacity = '0';
        this.shardsEl.appendChild(shard);
        this.pooledShards.push(shard);
      }
    }
  }

  /** 低特效 / 移动端回弹幅度覆盖；只改 CSS 变量，不触发布局读取。 */
  setReducedPulse(lowFx: boolean): void {
    const scale = lowFx
      ? HIT_FEEDBACK_CONFIG.lowFxComboPulseScale
      : isCoarsePointer()
        ? HIT_FEEDBACK_CONFIG.mobileComboPulseScale
        : 1.12;
    this.root.style.setProperty('--combo-pulse-scale', String(scale));
  }

  handleChange(change: ComboChange): void {
    if (change.kind === 'break') {
      this.breakAnimation();
      return;
    }
    if (change.kind === 'reset') {
      window.clearTimeout(this.pulseTimer);
      window.clearTimeout(this.breakTimer);
      this.root.classList.remove('is-broken', ...PULSE_CLASSES);
      this.render(0);
      return;
    }
    if (change.kind === 'settle') return;

    this.render(change.combo);
    const prefix = change.kind === 'tick' ? 'pulse-tick-' : 'pulse-hit-';
    const next = (prefix + (this.pulseParity ? 'b' : 'a')) as (typeof PULSE_CLASSES)[number];
    this.pulseParity ^= 1;
    this.root.classList.remove(...PULSE_CLASSES);
    this.root.classList.add(next);
    window.clearTimeout(this.pulseTimer);
    this.pulseTimer = window.setTimeout(
      () => this.root.classList.remove(next),
      change.kind === 'tick' ? TICK_PULSE_MS : HIT_PULSE_MS,
    );
  }

  /** combo 为 0 / 1 时隐藏数字，避免开局与断连后的闪烁 */
  private render(value: number): void {
    const text = value >= 2 ? String(value) : '';
    if (this.numberEl.textContent !== text) this.numberEl.textContent = text;
    this.root.classList.toggle('is-idle', value < 2);
    if (value !== this.lastAriaValue) {
      this.lastAriaValue = value;
      this.root.setAttribute('aria-label', `连击 ${value}`);
    }
  }

  private breakAnimation(): void {
    this.root.classList.remove(...PULSE_CLASSES);
    this.root.classList.add('is-broken');
    this.render(0);
    this.spawnShards();
    window.clearTimeout(this.breakTimer);
    this.breakTimer = window.setTimeout(() => this.root.classList.remove('is-broken'), BREAK_MS);
  }

  /** 复用构造期预建的碎片：仅写 transform / opacity 变量，不在命中时新增 DOM。 */
  private spawnShards(): void {
    for (let i = 0; i < this.pooledShards.length; i++) {
      const shard = this.pooledShards[i];
      const angle = Math.round(-150 + i * 60);
      const dist = 18 + (i % 3) * 8;
      if (typeof shard.animate === 'function') {
        shard.getAnimations().forEach((animation) => animation.cancel());
        shard.animate(
          [
            { opacity: 1, transform: `translate(0px, 0px) rotate(${angle}deg)` },
            { opacity: 0, transform: `translate(${dist}px, 18px) rotate(${angle}deg)` },
          ],
          { duration: SHARD_MS + i * 12, easing: 'ease-out', fill: 'forwards', delay: i * 12 },
        );
      } else {
        shard.classList.remove('is-pooled');
        window.setTimeout(() => {
          shard.classList.add('is-pooled');
          shard.style.opacity = '0';
        }, SHARD_MS + i * 12);
      }
    }
  }
}
