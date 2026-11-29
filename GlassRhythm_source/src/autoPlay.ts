/**
 * Auto Play：独立自动判定源。
 *
 * 设计约束：
 * - 不伪造键盘 / 触摸事件，不写 renderer 的输入缓冲，不改判定窗口与谱面生成；
 * - 所有命中仍走 renderer.onResult / onTailResult 统一出口，Combo / Rank / 音效 / 粒子无需区分来源；
 * - 时间轴用游标 + 二分定位，每帧只处理越过游标的少量事件，不遍历全谱；
 * - 播放中切换只接管 / 释放 Hold，不暂停音乐、不重置谱面、不清理 combo。
 */

import type { ChartNote } from './types';
import type { HitResult, TailResultEvent } from './renderer';

export type JudgeSource = 'auto' | 'manual';
/** 整局来源：全程自动 / 全程手动 / 中途切换（中途切换按实际判定结算） */
export type PlaySource = 'manual' | 'auto' | 'mixed';

const AUTO_PLAY_KEY = 'rhythm.autoPlay';
const TOAST_ID = 'autoPlayToast';
const LOOKAHEAD_MAX = 0.1;

interface AutoEvent {
  time: number;
  lane: number;
  note: ChartNote;
  kind: 'hit' | 'release';
}

interface HoldOccupation {
  id: string;
  lane: number;
  tailTime: number;
}

interface RendererInternals {
  notes?: ChartNote[];
  missCursor?: number;
  activeHoldIndices?: Map<string, number>;
  tailResolved?: Set<string>;
  holdBreakResolved?: Set<string>;
  tailMode?: 'no-tail' | 'with-tail';
  tailWindowMs?: number;
  laneElements?: unknown[];
  autoHit?: (lane: number, musicTime: number) => HitResult | null;
  autoRelease?: (lane: number, musicTime: number) => void;
  resolveHit?: (lane: number, adjustedTime: number) => HitResult | null;
  settleHoldComplete?: (note: ChartNote, now: number) => void;
  settleHoldBreak?: (note: ChartNote, deltaMs: number) => void;
  settleTail?: (note: ChartNote, outcome: 'HIT' | 'MISS', reason: 'grace' | 'early' | 'late', deltaMs: number) => void;
  getJudgeOffsetMs: () => number;
  getJudgeWindow: () => { miss: number };
  getNoteState?: (id: string) => { judged?: boolean } | null;
  onResult?: ((result: HitResult) => void) | null;
  onTailResult?: ((event: TailResultEvent) => void) | null;
  hit: (lane: number, now: number) => HitResult | null;
  release: (lane: number, now: number) => void;
}

export interface AutoPlayDeps {
  renderer: unknown;
  player: { isPlaying: boolean; musicTimeNow: () => number };
  getChart: () => { notes: ChartNote[] } | null;
}

export interface AutoPlaySnapshot {
  enabled: boolean;
  /** 当前整局来源标记，与结算 / 记录共用 */
  playSource: PlaySource;
  startedAuto: boolean;
  switchedToAuto: boolean;
  switchedToManual: boolean;
  events: number;
  cursor: number;
  autoHits: number;
  autoReleases: number;
  autoHeld: { id: string; lane: number; tailTime: number }[];
  lastNow: number;
}

function readStored(): boolean {
  try {
    const raw = window.localStorage.getItem(AUTO_PLAY_KEY);
    return raw === '1' || raw === 'true';
  } catch {
    return false;
  }
}

function writeStored(enabled: boolean): void {
  try {
    window.localStorage.setItem(AUTO_PLAY_KEY, enabled ? '1' : '0');
  } catch {
    /* 隐私模式下忽略存储失败 */
  }
}

function showToast(message: string): void {
  let stack = document.getElementById(TOAST_ID) as HTMLElement | null;
  if (!stack) {
    stack = document.createElement('div');
    stack.id = TOAST_ID;
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }
  const node = document.createElement('div');
  node.className = 'autoplay-toast-item';
  node.textContent = message;
  stack.appendChild(node);
  window.setTimeout(() => node.remove(), 1400);
}

/** 二分定位第一个 time >= target 的事件，避免每次重开从 0 扫描整谱。 */
function lowerBound(events: readonly AutoEvent[], target: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].time < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class AutoPlayController {
  enabled = false;
  private readonly renderer: RendererInternals;
  private readonly player: AutoPlayDeps['player'];
  private readonly getChart: AutoPlayDeps['getChart'];

  private events: AutoEvent[] = [];
  private notesRef: ChartNote[] | null = null;
  private noteIndex = new Map<string, number>();
  private cursor = 0;
  private readonly held = new Map<string, HoldOccupation>();
  private emittingAuto = false;
  private installed = false;
  private button: HTMLButtonElement | null = null;

  private runStarted = false;
  private startedAuto = false;
  private switchedToAuto = false;
  private switchedToManual = false;
  private autoHits = 0;
  private autoReleases = 0;
  private lastNow = -1;

  constructor(deps: AutoPlayDeps) {
    this.renderer = deps.renderer as RendererInternals;
    this.player = deps.player;
    this.getChart = deps.getChart;
    this.enabled = readStored();
  }

  /** 安装按钮、状态包装与持久化；可重复调用但只生效一次。 */
  install(): void {
    if (this.installed) return;
    this.installed = true;
    this.wrapRenderer();
    this.mountButton();
    this.applyButtonState();
  }

  private wrapRenderer(): void {
    const r = this.renderer;
    const originalResult = r.onResult;
    r.onResult = (result: HitResult) => {
      if (!result.source) result.source = this.emittingAuto || result.result === 'miss' && this.enabled ? 'auto' : 'manual';
      originalResult?.(result);
    };
    const originalTail = r.onTailResult;
    r.onTailResult = (event: TailResultEvent) => {
      if (!event.source) event.source = this.emittingAuto ? 'auto' : 'manual';
      originalTail?.(event);
    };

    // 自动模式下手动输入不再生效；Auto 自身走 autoHit/autoRelease，不受这两个包装影响。
    const originalHit = r.hit.bind(r);
    r.hit = (lane: number, now: number) => (this.enabled ? null : originalHit(lane, now));
    const originalRelease = r.release.bind(r);
    r.release = (lane: number, now: number) => {
      if (this.enabled) return;
      originalRelease(lane, now);
    };
  }

  private mountButton(): void {
    let button = document.getElementById('autoPlayBtn') as HTMLButtonElement | null;
    if (!button) {
      button = document.createElement('button');
      button.id = 'autoPlayBtn';
      button.type = 'button';
      button.className = 'transport-btn autoplay-btn';
      button.title = 'Auto Play：自动演奏（当前谱面判定全部为 Perfect）';
      button.setAttribute('aria-label', 'Auto Play');
      button.innerHTML = '<span class="autoplay-label">AUTO</span>';
      document.querySelector('.transport-bar')?.appendChild(button);
    }
    this.button = button;
    // 云端全屏键由后置脚本追加到控制栏末尾；Auto 固定排在它右侧。
    this.placeAfterFullscreen();
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.toggle();
      button.blur();
    });
  }

  private placeAfterFullscreen(): void {
    if (!this.button) return;
    const fullscreen = document.getElementById('fullscreenBtn');
    if (fullscreen && fullscreen.nextElementSibling !== this.button) {
      fullscreen.insertAdjacentElement('afterend', this.button);
    }
  }

  private applyButtonState(): void {
    if (!this.button) return;
    this.button.classList.toggle('is-auto', this.enabled);
    this.button.setAttribute('aria-pressed', this.enabled ? 'true' : 'false');
    this.button.title = this.enabled
      ? 'Auto Play：开启（自动演奏，Perfect）'
      : 'Auto Play：关闭（手动演奏）';
  }

  /** 当前整局的来源标记，结算与记录共用。 */
  get playSource(): PlaySource {
    if (this.startedAuto && !this.switchedToManual) return 'auto';
    if (this.switchedToAuto || this.switchedToManual) return 'mixed';
    return 'manual';
  }

  toggle(force?: boolean): boolean {
    const next = force == null ? !this.enabled : !!force;
    if (next === this.enabled) return this.enabled;
    if (next) this.enable();
    else this.disable();
    return this.enabled;
  }

  private enable(): void {
    this.enabled = true;
    writeStored(true);
    this.applyButtonState();
    showToast('已切换为自动');
    if (!this.player.isPlaying) return;
    const now = this.player.musicTimeNow();
    const midPlay = this.runStarted && now > 0.2;
    if (midPlay) this.switchedToAuto = true;
    // 中途接管：已经过的 note 不回溯补判；开局就开启时不跳过刚过去的一帧。
    this.syncChart(midPlay);
    if (midPlay) this.cursor = lowerBound(this.events, now);
    this.takeOverActiveHolds(now);
  }

  private disable(): void {
    this.enabled = false;
    writeStored(false);
    this.applyButtonState();
    showToast('已切换为手动');
    if (this.runStarted) this.switchedToManual = true;
    // 系统接管的 Hold 立即以 tailTime 补偿释放：dt=0，不判 Miss、不断连。
    const offset = this.renderer.getJudgeOffsetMs() / 1000;
    for (const hold of [...this.held.values()]) {
      this.emittingAuto = true;
      this.callAutoRelease(hold.lane, hold.tailTime + offset);
      this.emittingAuto = false;
      this.held.delete(hold.id);
    }
  }

  /** 手动按住中的 Hold 在开启 Auto 时由系统接管：只需屏蔽手动松开，尾部仍走时间轴。 */
  private takeOverActiveHolds(now: number): void {
    const active = this.renderer.activeHoldIndices;
    if (!active) return;
    const notes = this.notesRef ?? [];
    for (const [id, index] of active) {
      const note = notes[index];
      if (!note || note.type !== 'hold') continue;
      if (this.renderer.tailResolved?.has(id) || this.renderer.holdBreakResolved?.has(id)) continue;
      this.held.set(id, { id, lane: note.lane, tailTime: note.tailTime });
      // 切换瞬间已越过尾部窗口的极端情况：立刻补偿收尾，避免下一帧超时 Miss。
      if (note.tailTime <= now + LOOKAHEAD_MAX) {
        this.emittingAuto = true;
        this.callAutoRelease(note.lane, note.tailTime + this.renderer.getJudgeOffsetMs() / 1000);
        this.emittingAuto = false;
        this.held.delete(id);
      }
    }
  }

  /** 换谱 / 重开时重置本局状态；持久化开关保持不变。 */
  reset(): void {
    this.events = [];
    this.notesRef = null;
    this.cursor = 0;
    this.held.clear();
    this.runStarted = false;
    this.startedAuto = false;
    this.switchedToAuto = false;
    this.switchedToManual = false;
    this.autoHits = 0;
    this.autoReleases = 0;
    this.lastNow = -1;
  }

  private syncChart(skipPast = false): void {
    const notes = this.getChart()?.notes ?? null;
    if (!notes || notes === this.notesRef) {
      if (notes && skipPast) this.cursor = lowerBound(this.events, this.player.musicTimeNow());
      return;
    }
    this.notesRef = notes;
    this.noteIndex.clear();
    (this.renderer.notes ?? []).forEach((note, index) => this.noteIndex.set(note.id, index));
    const events: AutoEvent[] = [];
    for (const note of notes) {
      events.push({ time: note.time, lane: note.lane, note, kind: 'hit' });
      if (note.type === 'hold') {
        events.push({ time: note.tailTime, lane: note.lane, note, kind: 'release' });
      }
    }
    events.sort((a, b) => a.time - b.time || (a.kind === 'hit' ? -1 : 1) - (b.kind === 'hit' ? -1 : 1));
    this.events = events;
    this.cursor = skipPast ? lowerBound(events, this.player.musicTimeNow()) : 0;
    this.held.clear();
    this.runStarted = false;
    this.startedAuto = false;
    this.switchedToAuto = false;
    this.switchedToManual = false;
  }

  /** 每帧调用，必须早于 renderer.update()，否则 missCursor 会抢先消耗 note。 */
  scan(now: number): void {
    if (!this.enabled || !this.player.isPlaying) return;
    // 换谱后第一次扫描：中途开始才跳过已过去的 note，开局自动则从 0 建游标。
    if (!this.notesRef) this.syncChart(this.runStarted);
    if (!this.runStarted) {
      this.runStarted = true;
      this.startedAuto = this.enabled;
    }
    this.lastNow = now;
    const offset = this.renderer.getJudgeOffsetMs() / 1000;
    const miss = this.renderer.getJudgeWindow().miss;
    const lookahead = Math.min(LOOKAHEAD_MAX, Math.max(0.04, miss * 0.8));
    const until = now + lookahead;

    while (this.cursor < this.events.length && this.events[this.cursor].time <= until) {
      const event = this.events[this.cursor++];
      if (event.kind === 'hit') {
        // 已由手动输入判定（或切换前已处理）的 note 不再重复送进判定核心。
        if (this.renderer.getNoteState?.(event.note.id)?.judged) continue;
        this.emittingAuto = true;
        const hit = this.callAutoHit(event.lane, event.time + offset);
        this.emittingAuto = false;
        if (hit) {
          // 已自动命中的 note 不再进入任何 Miss 扫描（云端高密度补丁有独立扫描循环）。
          const index = this.noteIndex.get(hit.noteId) ?? -1;
          if (index >= 0 && (this.renderer.missCursor ?? 0) <= index) {
            this.renderer.missCursor = index + 1;
          }
          if (event.note.type === 'hold') {
            this.held.set(event.note.id, {
              id: event.note.id, lane: event.lane, tailTime: event.note.tailTime,
            });
          }
        }
        this.autoHits++;
      } else {
        this.emittingAuto = true;
        this.callAutoRelease(event.lane, event.time + offset);
        this.emittingAuto = false;
        this.held.delete(event.note.id);
        this.autoReleases++;
      }
    }
  }

  private callAutoHit(lane: number, musicTime: number): HitResult | null {
    const r = this.renderer;
    if (typeof r.autoHit === 'function') return r.autoHit(lane, musicTime);
    // 兼容尚未内建 autoHit 的云端旧 bundle：直接进判定核心，不碰输入缓冲。
    return typeof r.resolveHit === 'function'
      ? r.resolveHit(lane, musicTime - r.getJudgeOffsetMs() / 1000)
      : null;
  }

  private callAutoRelease(lane: number, musicTime: number): void {
    const r = this.renderer;
    if (typeof r.autoRelease === 'function') {
      r.autoRelease(lane, musicTime);
      return;
    }
    // 云端旧 bundle：复用其已有结算方法，跳过按键映射与输入缓冲。
    const adjusted = musicTime - r.getJudgeOffsetMs() / 1000;
    for (const [id, index] of r.activeHoldIndices ?? []) {
      const note = r.notes?.[index];
      if (!note || note.type !== 'hold' || note.lane !== lane ||
          r.tailResolved?.has(id) || r.holdBreakResolved?.has(id)) continue;
      const dtMs = (adjusted - note.tailTime) * 1000;
      if (r.tailMode === 'no-tail') {
        if (dtMs < 0) r.settleHoldBreak?.(note, dtMs);
        else r.settleHoldComplete?.(note, adjusted);
      } else if (dtMs < -(r.tailWindowMs ?? 0)) {
        r.settleTail?.(note, 'MISS', 'early', dtMs);
      } else if (dtMs <= (r.tailWindowMs ?? 0)) {
        r.settleTail?.(note, 'HIT', 'grace', dtMs);
      } else {
        r.settleTail?.(note, 'MISS', 'late', dtMs);
      }
      break;
    }
  }

  snapshot(): AutoPlaySnapshot {
    return {
      enabled: this.enabled,
      playSource: this.playSource,
      startedAuto: this.startedAuto,
      switchedToAuto: this.switchedToAuto,
      switchedToManual: this.switchedToManual,
      events: this.events.length,
      cursor: this.cursor,
      autoHits: this.autoHits,
      autoReleases: this.autoReleases,
      autoHeld: [...this.held.values()].map((h) => ({ ...h })),
      lastNow: this.lastNow,
    };
  }
}
