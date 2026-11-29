/**
 * 轨道数全局配置与 4/6 轨兼容工具。
 *
 * LANE_COUNT 是默认 / 目标轨道数；运行时允许在 4 与 6 之间切换（谱面 meta.laneCount）。
 * 所有产生或校验轨道的代码都应读取这里的常量 / 工具函数，不要写死轨道数量。
 */
export const LANE_COUNT = 6;
export const LANE_COUNT_OPTIONS = [4, 6] as const;
export type LaneCount = (typeof LANE_COUNT_OPTIONS)[number];

/** 旧版 4 轨 → 6 轨的均匀分布映射：0→0、1→1、2→4、3→5 */
export const LEGACY_LANE_TO_SIX = [0, 1, 4, 5] as const;

/** 默认键位：6 轨 D/F/G/J/K/L；4 轨保留原 D/F/J/K */
export const DEFAULT_LANE_KEYS: Record<LaneCount, readonly string[]> = {
  4: ['KeyD', 'KeyF', 'KeyJ', 'KeyK'],
  6: ['KeyD', 'KeyF', 'KeyG', 'KeyJ', 'KeyK', 'KeyL'],
};

export const LANE_KEYS_STORAGE_KEY = 'rhythm.laneKeys';
export const LANE_COUNT_STORAGE_KEY = 'rhythm.laneCount';

export function normalizeLaneCount(value: unknown): LaneCount {
  return value === 4 ? 4 : LANE_COUNT;
}

export function laneRange(count: LaneCount = LANE_COUNT): number[] {
  return Array.from({ length: count }, (_, i) => i);
}

/** 把旧版 0-based 轨道映射到 6 轨布局；超出旧范围时原样返回，交给校验层报错。 */
export function migrateLegacyLane(lane: number): number {
  return LEGACY_LANE_TO_SIX[lane] ?? lane;
}

/** 把播放键码转换成轨道索引；重复键只保留第一次出现，缺项用默认键补齐。 */
export function resolveLaneKeys(count: LaneCount, stored: unknown): string[] {
  const fallback = [...DEFAULT_LANE_KEYS[count]];
  if (!Array.isArray(stored)) return fallback;
  const used = new Set<string>();
  const result: string[] = [];
  for (let i = 0; i < count; i++) {
    const raw = stored[i];
    const key = typeof raw === 'string' && /^(Key[A-Z]|Digit[0-9])$/.test(raw) ? raw : '';
    if (!key || used.has(key)) {
      result.push(fallback[i]);
      used.add(fallback[i]);
    } else {
      result.push(key);
      used.add(key);
    }
  }
  // 默认键可能与自定义键重复，第二次分配时也要避免撞车
  for (let i = 0; i < result.length; i++) {
    const dup = result.findIndex((key, j) => j !== i && key === result[i]);
    if (dup < 0) continue;
    const replacement = fallback.find((key) => !result.includes(key));
    if (!replacement) break;
    result[dup] = replacement;
  }
  return result;
}

export function laneKeyLabel(code: string): string {
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  return code;
}

/** 读取玩家持久化的键位；存储不可用时返回默认值。 */
export function readLaneKeys(count: LaneCount): string[] {
  try {
    const raw = window.localStorage.getItem(LANE_KEYS_STORAGE_KEY);
    return resolveLaneKeys(count, raw ? JSON.parse(raw) : null);
  } catch {
    return [...DEFAULT_LANE_KEYS[count]];
  }
}

export function writeLaneKeys(keys: readonly string[]): void {
  try {
    window.localStorage.setItem(LANE_KEYS_STORAGE_KEY, JSON.stringify([...keys]));
  } catch {
    /* 存储不可用时只影响下次恢复 */
  }
}

export function readLaneCount(): LaneCount {
  try {
    return normalizeLaneCount(Number(window.localStorage.getItem(LANE_COUNT_STORAGE_KEY)));
  } catch {
    return LANE_COUNT;
  }
}

export function writeLaneCount(count: LaneCount): void {
  try {
    window.localStorage.setItem(LANE_COUNT_STORAGE_KEY, String(count));
  } catch {
    /* 存储不可用时只影响下次恢复 */
  }
}
