/**
 * 判定延迟校准：节拍调度、异常过滤、中位数与持久化。
 *
 * 符号约定（全项目唯一，勿改）：
 *   delta = 玩家按键的 audioCtx.currentTime - 最近节拍的理论时间
 *   offsetMs = 有效 delta 的中位数
 *   正数 = 玩家平均按晚 → 判定时把输入时间「往前移」：adjusted = raw - offsetMs / 1000
 *   负数 = 玩家平均按早 → 减去负数等于把输入时间「往后移」
 * 判定窗口、note 时间与音频播放时钟都不变，只平移玩家输入。
 */

export const JUDGE_OFFSET_KEY = 'rhythm.judgeOffsetMs';
export const JUDGE_OFFSET_STATUS_KEY = 'rhythm.judgeOffsetStatus';

export type CalibrationStatus = 'calibrated' | 'manual' | 'skipped' | null;
export interface StoredCalibration {
  offsetMs: number;
  status: CalibrationStatus;
  /** localStorage 有 offset 记录即为 true；跳过也会写入 0，下次不再自动弹出 */
  exists: boolean;
}

export const METRONOME_BPM = 120;
export const BEAT_INTERVAL = 60 / METRONOME_BPM; // 500ms
export const TOTAL_BEATS = 16;
export const COUNT_IN_BEATS = 4; // 前 4 拍只提示，不采样
export const MAX_DELTA_MS = 200; // |delta| 超过 200ms 视为无效
export const MIN_VALID_TAPS = 6; // 至少 6 次有效点击才计算
export const OFFSET_LIMIT_MS = 150;

/** 过滤异常点击；返回值保留原始顺序 */
export function filterValidDeltas(deltas: number[]): { valid: number[]; rejected: number } {
  const valid = deltas.filter((value) => Number.isFinite(value) && Math.abs(value) <= MAX_DELTA_MS);
  return { valid, rejected: deltas.length - valid.length };
}

/** 中位数（偶数个取中间两数平均），空数组返回 null */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** 收敛到 ±150ms 并取整；非法值按 0 处理 */
export function normalizeOffsetMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  return Math.round(Math.min(OFFSET_LIMIT_MS, Math.max(-OFFSET_LIMIT_MS, ms)));
}

/** 有效点击不足时返回 null，调用方应提示重测而不是写入一个不可靠的值 */
export function computeOffsetMs(deltas: number[]): number | null {
  const { valid } = filterValidDeltas(deltas);
  if (valid.length < MIN_VALID_TAPS) return null;
  return normalizeOffsetMs(median(valid)!);
}

/** 结果文案：正数为按晚，负数为按早；两者都说明输入时间如何平移 */
export function describeOffset(offsetMs: number): string {
  if (offsetMs > 0) return `+${offsetMs}ms（你按得偏晚，已自动补偿：输入时间前移 ${offsetMs}ms）`;
  if (offsetMs < 0) {
    return `${offsetMs}ms（你按得偏早，已自动补偿：输入时间后移 ${-offsetMs}ms）`;
  }
  return '0ms（无需补偿）';
}

/** 设置区短标签 */
export function formatOffsetLabel(offsetMs: number): string {
  return offsetMs > 0 ? `+${offsetMs}ms` : `${offsetMs}ms`;
}

export function readCalibration(): StoredCalibration {
  try {
    const raw = window.localStorage.getItem(JUDGE_OFFSET_KEY);
    if (raw == null) return { offsetMs: 0, status: null, exists: false };
    const savedStatus = window.localStorage.getItem(JUDGE_OFFSET_STATUS_KEY);
    const status: CalibrationStatus =
      savedStatus === 'calibrated' || savedStatus === 'manual' || savedStatus === 'skipped'
        ? savedStatus
        : 'calibrated';
    return { offsetMs: normalizeOffsetMs(Number(raw)), status, exists: true };
  } catch {
    // 隐私模式 / file:// 下 localStorage 可能不可用
    return { offsetMs: 0, status: null, exists: false };
  }
}

export function writeCalibration(
  offsetMs: number,
  status: Exclude<CalibrationStatus, null>,
): void {
  try {
    window.localStorage.setItem(JUDGE_OFFSET_KEY, String(normalizeOffsetMs(offsetMs)));
    window.localStorage.setItem(JUDGE_OFFSET_STATUS_KEY, status);
  } catch {
    /* 存储不可用时只影响下次恢复，不影响本次游戏 */
  }
}

/** 距离按键时刻最近的理论拍点下标 */
export function nearestBeatIndex(beatTimes: number[], time: number): number {
  let best = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < beatTimes.length; i++) {
    const distance = Math.abs(beatTimes[i] - time);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i;
    }
  }
  return best;
}

export interface BeatSchedule {
  startTime: number;
  beatTimes: number[];
}

/**
 * 用 OscillatorNode 合成 120 BPM / 16 拍节拍音，返回每拍理论时间。
 * 预备拍（前 4 拍）频率较低，采样拍较高，听感上可区分。
 * 全部节点按 audioCtx 时钟提前调度，不依赖任何外部音频文件。
 */
export function scheduleMetronome(context: AudioContext, beats = TOTAL_BEATS): BeatSchedule {
  const startTime = context.currentTime + 0.25;
  const beatTimes: number[] = [];

  for (let i = 0; i < beats; i++) {
    const at = startTime + i * BEAT_INTERVAL;
    beatTimes.push(at);
    const oscillator = context.createOscillator();
    const envelope = context.createGain();
    oscillator.type = 'square';
    oscillator.frequency.setValueAtTime(i < COUNT_IN_BEATS ? 880 : 1320, at);
    envelope.gain.setValueAtTime(0.0001, at);
    envelope.gain.exponentialRampToValueAtTime(i < COUNT_IN_BEATS ? 0.12 : 0.18, at + 0.004);
    envelope.gain.exponentialRampToValueAtTime(0.0001, at + 0.085);
    oscillator.connect(envelope);
    envelope.connect(context.destination);
    oscillator.start(at);
    oscillator.stop(at + 0.1);
  }

  return { startTime, beatTimes };
}
