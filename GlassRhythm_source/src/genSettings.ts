/**
 * 生成谱面前的四项设置：校验 + 持久化。
 * 与判定 / 渲染 / 生成核心解耦，只负责"用户确认了什么"。
 */
import { NPM_CONFIG } from './difficulty';
import { getFingerPreset } from './fingering';
import {
  DEFAULT_CUSTOM_WINDOWS,
  JUDGE_PRESETS,
  normalizeJudgePreset,
  normalizeJudgeWindows,
  resolveJudgeWindows,
  validateJudgeWindows,
} from './judgeWindows';
import type { GenSettings, HoldMode, JudgePreset, JudgeWindows } from './types';

export const GEN_SETTINGS_KEY = 'rhythm.genSettings';
/** 判定面板独立持久化：即使尚未点“确认生成”，刷新后也能恢复手动选择与自定义窗口。 */
export const JUDGE_PRESET_KEY = 'rhythm.judgePreset';
export const JUDGE_WINDOWS_KEY = 'rhythm.judgeWindows';
export const JUDGE_MANUAL_KEY = 'rhythm.judgeManuallySet';
export const HOLD_MODE_KEY = 'rhythm.holdMode';
export const HOLD_WINDOW_KEY = 'rhythm.tailWindowMs';
export const DEFAULT_TAIL_WINDOW_MS = 80;
export const MIN_TAIL_WINDOW_MS = 40;
export const MAX_TAIL_WINDOW_MS = 120;

export const GEN_LANE_VALUES = [4, 6] as const;
export const GEN_FINGER_VALUES = ['two', 'standard', 'multi'] as const;
export const GEN_DIFFICULTY_VALUES = ['easy', 'normal', 'hard', 'expert', 'master'] as const;
export const GEN_JUDGE_VALUES = JUDGE_PRESETS;

interface SimpleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): SimpleStorage | null {
  try {
    return typeof window === 'undefined' ? null : (window.localStorage as SimpleStorage | null);
  } catch {
    return null;
  }
}

/** 长条模式与窗口的独立持久化入口；旧值 'full' 视为 with-tail。 */
export function normalizeHoldMode(value: unknown): HoldMode {
  if (value === 'with-tail' || value === 'full') return 'with-tail';
  if (value === 'allow-release') return 'allow-release';
  return 'no-tail';
}

export function normalizeTailWindowMs(value: unknown): number {
  const ms = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(ms)) return DEFAULT_TAIL_WINDOW_MS;
  return Math.min(MAX_TAIL_WINDOW_MS, Math.max(MIN_TAIL_WINDOW_MS, Math.round(ms)));
}

export function describeHoldMode(mode: HoldMode, windowMs: number): string {
  if (mode === 'with-tail') {
    return `有尾判：末尾需在 ±${normalizeTailWindowMs(windowMs)}ms 内松手，松早松晚都会断连。`;
  }
  if (mode === 'allow-release') {
    return `允许中间松手：中间可松开，但结尾必须按住（±${normalizeTailWindowMs(windowMs)}ms 内回按有效）；适合长条较多的谱面。`;
  }
  return '无尾判：按住到结束即可，末尾不需要卡时机松手；中途松手会断连。';
}

/** 不合法时返回明确错误；合法返回 null。生成入口不静默回退。 */
export function validateGenSettings(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return '设置必须是包含四项参数的对象';
  const item = value as Partial<GenSettings>;
  if (!GEN_LANE_VALUES.includes(item.laneCount as 4 | 6)) {
    return `轨数不合法：${String(item.laneCount)}（仅支持 4 或 6）`;
  }
  if (!(GEN_FINGER_VALUES as readonly string[]).includes(item.fingerMode ?? '')) {
    return `指法不合法：${String(item.fingerMode)}`;
  }
  if (!(GEN_DIFFICULTY_VALUES as readonly string[]).includes(item.difficulty ?? '')) {
    return `难度不合法：${String(item.difficulty)}`;
  }
  if (!(GEN_JUDGE_VALUES as readonly string[]).includes(item.judgePreset ?? '')) {
    return `判定不合法：${String(item.judgePreset)}`;
  }
  if (item.judgePreset === 'custom') {
    const windowsError = validateJudgeWindows(item.judgeWindows);
    if (windowsError !== null) return `自定义判定窗口不合法：${windowsError}`;
  }
  return null;
}

export interface JudgeSettings {
  preset: JudgePreset;
  customWindows: JudgeWindows;
  manuallySet: boolean;
}

/** 面板判定状态：独立 key 优先，旧版本从 rhythm.genSettings 迁移。 */
export function readJudgeSettings(
  fallback: JudgeSettings = {
    preset: 'standard', customWindows: { ...DEFAULT_CUSTOM_WINDOWS }, manuallySet: false,
  },
  storage?: SimpleStorage | null,
): JudgeSettings {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return fallback;
  try {
    const presetRaw = store.getItem(JUDGE_PRESET_KEY);
    const windowsRaw = store.getItem(JUDGE_WINDOWS_KEY);
    const manualRaw = store.getItem(JUDGE_MANUAL_KEY);
    if (presetRaw == null && windowsRaw == null && manualRaw == null) {
      const saved = readGenSettings({
        laneCount: 4, fingerMode: 'standard', difficulty: 'normal', judgePreset: fallback.preset,
      }, store);
      const preset = normalizeJudgePreset(saved.judgePreset);
      const customWindows = normalizeJudgeWindows(saved.judgeWindows ?? fallback.customWindows);
      return {
        preset,
        customWindows,
        manuallySet: saved.judgeManuallySet === true || preset === 'custom',
      };
    }
    return {
      preset: normalizeJudgePreset(presetRaw),
      customWindows: normalizeJudgeWindows(
        windowsRaw == null ? fallback.customWindows : JSON.parse(windowsRaw),
      ),
      manuallySet: manualRaw === 'true' || normalizeJudgePreset(presetRaw) === 'custom',
    };
  } catch {
    return fallback;
  }
}

export function writeJudgeSettings(settings: JudgeSettings, storage?: SimpleStorage | null): boolean {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return false;
  try {
    store.setItem(JUDGE_PRESET_KEY, normalizeJudgePreset(settings.preset));
    store.setItem(JUDGE_WINDOWS_KEY, JSON.stringify(normalizeJudgeWindows(settings.customWindows)));
    store.setItem(JUDGE_MANUAL_KEY, String(settings.manuallySet || settings.preset === 'custom'));
    return true;
  } catch {
    return false;
  }
}

/** 设置面板最终生效窗口：预设档用常量，自定义档用玩家输入。 */
export function effectiveJudgeWindows(settings: Pick<JudgeSettings, 'preset' | 'customWindows'>): JudgeWindows {
  return resolveJudgeWindows(settings.preset, settings.customWindows);
}

/** 读取上次确认的设置；仅存储损坏时回退，绝不改写用户当前选择。 */
export function readGenSettings(fallback: GenSettings, storage?: SimpleStorage | null): GenSettings {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return fallback;
  try {
    const raw = store.getItem(GEN_SETTINGS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<GenSettings>;
    if (validateGenSettings(parsed) !== null) return fallback;
    return parsed as GenSettings;
  } catch {
    return fallback;
  }
}

export function writeGenSettings(settings: GenSettings, storage?: SimpleStorage | null): boolean {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return false;
  try {
    store.setItem(GEN_SETTINGS_KEY, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

/**
 * 组合预期：指法决定同时按键上限，难度决定 NPM；判定窗口只来自设置面板。
 * 只展示预期，不改写玩家选择；Master 的多指硬性要求在生成统计里告警。
 */
export function describeCombination(settings: GenSettings): {
  maxConcurrent: number;
  npmRange: string;
  summary: string;
  notes: string[];
} {
  const finger = getFingerPreset(settings.fingerMode, settings.laneCount);
  const maxConcurrent = Math.min(finger.maxConcurrent, settings.laneCount);
  const npm = NPM_CONFIG[settings.difficulty];
  const difficultyLabel = {
    easy: 'Easy', normal: 'Normal', hard: 'Hard', expert: 'Expert', master: 'Master',
  }[settings.difficulty];
  const summary =
    `当前组合：${difficultyLabel} + ${finger.label} · 预计同时按键上限 ≤${maxConcurrent}` +
    ` · 预计 NPM ${npm.minNpm}～${npm.maxNpm}`;
  return {
    maxConcurrent,
    npmRange: `${npm.minNpm}～${npm.maxNpm}`,
    summary,
    notes: genSettingNotes(settings, false),
  };
}

/** 组合提示 + 设置变更提示；只说明，不阻止选择。 */
export function genSettingNotes(settings: GenSettings, chartChanged: boolean): string[] {
  const notes: string[] = [];
  if (chartChanged) notes.push('设置已更改，需要重新生成才能生效。');
  if (['easy', 'normal', 'hard'].includes(settings.difficulty) && settings.fingerMode === 'multi') {
    notes.push('低难度下多指意义有限，谱面仍以单/双键为主。');
  }
  if (settings.laneCount === 4 && settings.fingerMode === 'multi') {
    notes.push('4 轨下多指意义有限，建议双指或标准。');
  }
  if (settings.laneCount === 6 && settings.fingerMode === 'two') {
    notes.push('双指将限制最多同时按 2 键，谱面会较稀疏。');
  }
  if (settings.difficulty === 'expert' && settings.fingerMode === 'two') {
    notes.push('Expert + 双指允许生成，结果严格 ≤2 指；NPM 不可达时会输出实际 NPM 与警告。');
  }
  if ((settings.difficulty === 'expert' || settings.difficulty === 'master') &&
      settings.judgePreset === 'lenient') {
    notes.push('Expert / Master 谱面推荐严格判定；当前宽松判定由你手动设置，不会被覆盖。');
  }
  if (settings.difficulty === 'master' && settings.fingerMode === 'two') {
    notes.push('Master 设计为多指谱面，双指可能无法完整游玩');
  }
  return notes;
}
