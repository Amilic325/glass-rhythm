/**
 * 判定窗口的单一数据源：四档预设 + 自定义毫秒窗口的解析 / 校验。
 * 难度表只提供推荐档位，生成器与判定模块只消费这里解析出的最终窗口。
 */
import type { JudgePreset, JudgeWindows } from './types';

export type JudgeMode = 'lenient' | 'standard' | 'strict' | 'expert';

export interface JudgeWindowSeconds {
  perfect: number;
  great: number;
  good: number;
  miss: number;
}

/** 四档预设（秒）；顺序为宽松 → 严格，默认标准。 */
export const JUDGE_WINDOW_PRESETS: Readonly<Record<JudgeMode, Readonly<JudgeWindowSeconds>>> = {
  lenient: { perfect: 0.055, great: 0.095, good: 0.14, miss: 0.14 },
  standard: { perfect: 0.04, great: 0.075, good: 0.11, miss: 0.11 },
  strict: { perfect: 0.035, great: 0.065, good: 0.095, miss: 0.095 },
  expert: { perfect: 0.03, great: 0.055, good: 0.085, miss: 0.085 },
};
export const DEFAULT_JUDGE_MODE: JudgeMode = 'standard';
export const DEFAULT_CUSTOM_WINDOWS: Readonly<JudgeWindows> = Object.freeze({
  perfect: 40,
  great: 75,
  good: 110,
});

/** 自定义窗口的合理边界（毫秒半宽） */
export const JUDGE_WINDOW_LIMITS = {
  perfect: { min: 20, max: 60 },
  great: { min: 40, max: 100 },
  good: { min: 60, max: 150 },
} as const;

export const JUDGE_MODES: readonly JudgeMode[] = ['lenient', 'standard', 'strict', 'expert'];
export const JUDGE_PRESETS: readonly JudgePreset[] = [...JUDGE_MODES, 'custom'];

export function normalizeJudgeMode(value: unknown): JudgeMode {
  return JUDGE_MODES.includes(value as JudgeMode) ? value as JudgeMode : DEFAULT_JUDGE_MODE;
}

/** 'custom' 保留；未知值回落到标准，不静默改写成难度推荐。 */
export function normalizeJudgePreset(value: unknown): JudgePreset {
  return JUDGE_PRESETS.includes(value as JudgePreset) ? value as JudgePreset : DEFAULT_JUDGE_MODE;
}

/** 预设档位 → 毫秒窗口；custom 使用面板保存的自定义值。 */
export function presetWindowsMs(mode: JudgeMode): JudgeWindows {
  const preset = JUDGE_WINDOW_PRESETS[normalizeJudgeMode(mode)];
  return {
    perfect: Math.round(preset.perfect * 1000),
    great: Math.round(preset.great * 1000),
    good: Math.round(preset.good * 1000),
  };
}

export function resolveJudgeWindows(preset: JudgePreset, custom?: JudgeWindows): JudgeWindows {
  return normalizeJudgePreset(preset) === 'custom'
    ? { ...(custom ?? DEFAULT_CUSTOM_WINDOWS) }
    : presetWindowsMs(normalizeJudgeMode(preset));
}

/** 严格校验：范围 + Perfect < Great < Good；不合法时给出明确错误。 */
export function validateJudgeWindows(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return '自定义判定窗口必须是对象';
  const item = value as Partial<Record<keyof JudgeWindows, unknown>>;
  for (const key of ['perfect', 'great', 'good'] as const) {
    const ms = typeof item[key] === 'number' ? item[key] : Number(item[key]);
    const { min, max } = JUDGE_WINDOW_LIMITS[key];
    if (!Number.isFinite(ms) || ms < min || ms > max) {
      return `${key} 窗口必须在 ${min}～${max}ms，收到 ${String(item[key])}`;
    }
  }
  const { perfect, great, good } = item as JudgeWindows;
  if (!(perfect < great && great < good)) {
    return `判定窗口必须满足 Perfect < Great < Good，收到 ${perfect} / ${great} / ${good}ms`;
  }
  return null;
}

/** UI 输入兜底：先夹到范围，再保证严格递增；用于展示与存储，不替代生成前校验。 */
export function normalizeJudgeWindows(value: unknown): JudgeWindows {
  const source = typeof value === 'object' && value !== null ? value as Partial<JudgeWindows> : {};
  const pick = (key: keyof JudgeWindows): number => {
    const ms = typeof source[key] === 'number' ? source[key] : Number(source[key]);
    const { min, max } = JUDGE_WINDOW_LIMITS[key];
    return Number.isFinite(ms) ? Math.min(max, Math.max(min, Math.round(ms))) : DEFAULT_CUSTOM_WINDOWS[key];
  };
  const perfect = pick('perfect');
  const great = Math.max(perfect + 1, pick('great'));
  const good = Math.max(great + 1, pick('good'));
  return {
    perfect,
    great: Math.min(JUDGE_WINDOW_LIMITS.great.max, great),
    good: Math.min(JUDGE_WINDOW_LIMITS.good.max, good),
  };
}

export function formatJudgeWindows(windows: JudgeWindows): string {
  return `±${windows.perfect} / ±${windows.great} / ±${windows.good}ms`;
}

export const JUDGE_PRESET_LABELS: Record<JudgePreset, string> = {
  lenient: '宽松',
  standard: '标准',
  strict: '严格',
  expert: 'Expert 严格',
  custom: '自定义',
};
