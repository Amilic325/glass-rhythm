/**
 * 谱面文件的读写 / 校验 / 迁移：给“我的谱面”与后续“改谱器”共用的独立模块。
 *
 * 设计约束：
 * - 文件只存 meta + notes，绝不嵌入音频；
 * - version 显式校验，未知版本拒绝加载而不是猜测；
 * - v2 文件轨道是 0-based（0..laneCount-1）；v1 的 1-based 4 轨在加载时自动迁移到 6 轨；
 * - note.id 是稳定主键：Tap/Hold 原样保留，Chord 组用组 id、成员派生 `${id}#${lane}`；
 * - 所有错误都是结构化 { path, code, message }，UI 与改谱器都能直接消费。
 */
import { LANE_COLORS, resolveChartConfig } from './chart';
import {
  LANE_COUNT,
  LEGACY_LANE_TO_SIX,
  migrateLegacyLane,
  normalizeLaneCount,
  type LaneCount,
} from './lanes';
import { analyzeFingering, setHoldTailPaddingMs } from './fingering';
import { JUDGE_PRESETS, validateJudgeWindows } from './judgeWindows';
import type {
  ChartConfig,
  ChartNote,
  ChartResult,
  ChartStats,
  ChordNote,
  Difficulty,
  FingerDifficulty,
  HoldMode,
  HoldNote,
  JudgePreset,
  JudgeWindows,
  Lane,
  TapNote,
} from './types';

/** 当前谱面格式版本。未来升级时在这里加入 migrateChart 的分支，不要静默兼容。 */
export const CHART_FORMAT_VERSION = 2;
export const SUPPORTED_VERSIONS = [1, 2] as const;

export type ChartSource = 'auto' | 'manual' | 'edited';
export type FileFingerMode = 'two-finger' | 'standard' | 'multi-finger';
export type FileDifficulty = Difficulty;

const FILE_FINGER_MODES: FileFingerMode[] = ['two-finger', 'standard', 'multi-finger'];
const SOURCES: ChartSource[] = ['auto', 'manual', 'edited'];
const DIFFICULTIES: FileDifficulty[] = ['easy', 'normal', 'hard', 'expert', 'master'];
const VALID_JUDGE_PRESETS: readonly JudgePreset[] = JUDGE_PRESETS;
const HOLD_MODES: HoldMode[] = ['no-tail', 'with-tail', 'allow-release'];
const DEFAULT_TAIL_WINDOW_MS = 80;

export interface ChartFileMeta {
  title: string;
  bpm: number;
  /** 谱面时间偏移（秒）；判定延迟校准是玩家设置，不写入谱面 */
  offset: number;
  difficulty: FileDifficulty;
  fingerMode: FileFingerMode;
  createdAt: string;
  source: ChartSource;
  /** v2 起必填：谱面轨道数 4 / 6 */
  laneCount?: LaneCount;
  /** 设置面板最终判定预设（旧谱缺省，读取时用当前面板值） */
  judgePreset?: JudgePreset;
  /** 最终生效窗口（毫秒）；没有此字段的旧谱按当前面板设置游玩 */
  judgeWindows?: JudgeWindows;
  /** 长条模式；旧谱缺省 no-tail */
  holdMode?: HoldMode;
  /** 有尾判窗口半宽（毫秒）；旧谱缺省 80 */
  tailWindowMs?: number;
  /** v1 4 轨谱面迁移到 v2 时标记，UI 给出提示 */
  migrated?: boolean;
  /** 仅作为重新关联音频时的提示，不是音频数据 */
  audioFileName?: string;
}

export interface ChartFileNoteBase {
  id: string;
  time: number;
  type: 'tap' | 'hold' | 'chord';
}

export interface ChartFileTap extends ChartFileNoteBase {
  type: 'tap';
  lane: number;
}

export interface ChartFileHold extends ChartFileNoteBase {
  type: 'hold';
  lane: number;
  duration: number;
}

export interface ChartFileChord extends ChartFileNoteBase {
  type: 'chord';
  /** 同一时刻按下的轨道，1-based、不重复、至少两条 */
  lanes: number[];
}

export type ChartFileNote = ChartFileTap | ChartFileHold | ChartFileChord;

/** 落盘 / 拖入的统一数据结构 */
export interface ChartFile {
  version: number;
  meta: ChartFileMeta;
  notes: ChartFileNote[];
}

export interface ChartIssue {
  /** 精确到字段的路径，例如 notes[2].duration */
  path: string;
  code: string;
  message: string;
}

export interface ChartValidationResult {
  valid: boolean;
  errors: ChartIssue[];
  warnings: ChartIssue[];
}

export interface ChartMigrationResult {
  chart: ChartFile | null;
  migrations: string[];
  errors: ChartIssue[];
}

export interface ChartLoadResult extends ChartMigrationResult {
  validation: ChartValidationResult;
}

const issue = (path: string, code: string, message: string): ChartIssue => ({ path, code, message });
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
/**
 * v2 文件轨道为 0-based：0–5（6 轨）或 0–3（4 轨）。
 * v1 文件实际使用 1-based 1–4，同时容忍 0–3 的写法，迁移时统一成 0-based 6 轨。
 */
function validLane(value: unknown, version: number, laneCount: LaneCount): boolean {
  if (!Number.isInteger(value)) return false;
  const lane = value as number;
  if (version >= 2) return lane >= 0 && lane < laneCount;
  return (lane >= 1 && lane <= laneCount) || (lane >= 0 && lane < laneCount);
}

function fileLaneRangeLabel(version: number, laneCount: LaneCount): string {
  return version >= 2
    ? `0–${laneCount - 1}（文件使用 0-based 轨道）`
    : `1–${laneCount}（旧版 1-based 轨道；也接受 0–${laneCount - 1}）`;
}

/** 内部三档指法 ↔ 文件字段；同时接受内部短名，方便改谱器直接写 'two'。 */
export function fingerModeToFile(mode: FingerDifficulty): FileFingerMode {
  return mode === 'two' ? 'two-finger' : mode === 'multi' ? 'multi-finger' : 'standard';
}

function normalizeFingerMode(value: unknown): FileFingerMode | null {
  if (value === 'two' || value === 'two-finger') return 'two-finger';
  if (value === 'multi' || value === 'multi-finger') return 'multi-finger';
  if (value === 'standard') return 'standard';
  return null;
}

export function fingerModeFromInput(value: unknown): FingerDifficulty {
  const normalized = normalizeFingerMode(value);
  return normalized === 'two-finger' ? 'two' : normalized === 'multi-finger' ? 'multi' : 'standard';
}

/**
 * 结构化校验。不修改输入，错误按出现顺序收集，UI 可一次展示全部或只展示第一条。
 * 接受 v1 / v2；v1 由 migrateChart 升级后再校验，未知版本拒绝加载。
 */
export function validateChart(value: unknown): ChartValidationResult {
  const errors: ChartIssue[] = [];
  const warnings: ChartIssue[] = [];
  if (!isObject(value)) {
    return {
      valid: false,
      errors: [issue('$', 'NOT_OBJECT', '谱面根节点必须是 JSON 对象')],
      warnings,
    };
  }

  if (!('version' in value)) {
    errors.push(issue('version', 'MISSING_VERSION', '缺少 version 字段：谱面文件必须声明 version: 1 或 2'));
  } else if (!SUPPORTED_VERSIONS.includes(value.version as (typeof SUPPORTED_VERSIONS)[number])) {
    errors.push(
      issue(
        'version',
        'UNSUPPORTED_VERSION',
        `谱面版本不兼容：文件 version=${String(value.version)}，当前支持 version=1 / 2`,
      ),
    );
  }
  const version = typeof value.version === 'number' ? value.version : CHART_FORMAT_VERSION;
  const laneCount = normalizeLaneCount(isObject(value.meta) ? value.meta.laneCount : LANE_COUNT);

  // ---- meta ----
  if (!isObject(value.meta)) {
    errors.push(issue('meta', 'MISSING_META', '缺少 meta 对象（title / bpm / difficulty 等）'));
  } else {
    const meta = value.meta;
    if (typeof meta.title !== 'string') {
      errors.push(issue('meta.title', 'INVALID_TITLE', 'meta.title 必须是字符串'));
    } else if (meta.title.length > 120) {
      warnings.push(issue('meta.title', 'TITLE_TOO_LONG', 'meta.title 超过 120 字符，显示时可能被截断'));
    }
    if (!finite(meta.bpm) || meta.bpm <= 0) {
      errors.push(issue('meta.bpm', 'INVALID_BPM', `meta.bpm 必须是正数，收到 ${String(meta.bpm)}`));
    } else if (meta.bpm < 40 || meta.bpm > 300) {
      warnings.push(issue('meta.bpm', 'BPM_OUT_OF_RANGE', 'meta.bpm 超出 40–300，谱面可能难以游玩'));
    }
    if (!finite(meta.offset)) {
      errors.push(issue('meta.offset', 'INVALID_OFFSET', 'meta.offset 必须是有限数字（秒）'));
    }
    if (typeof meta.difficulty !== 'string' || !DIFFICULTIES.includes(meta.difficulty as Difficulty)) {
      errors.push(
        issue('meta.difficulty', 'INVALID_DIFFICULTY', `meta.difficulty 必须是 easy / normal / hard / expert / master，收到 ${String(meta.difficulty)}`),
      );
    }
    if (normalizeFingerMode(meta.fingerMode) === null) {
      errors.push(
        issue('meta.fingerMode', 'INVALID_FINGER_MODE', `meta.fingerMode 必须是 two-finger / standard / multi-finger，收到 ${String(meta.fingerMode)}`),
      );
    }
    if (typeof meta.createdAt !== 'string' || Number.isNaN(Date.parse(meta.createdAt))) {
      errors.push(issue('meta.createdAt', 'INVALID_DATE', 'meta.createdAt 必须是 ISO 8601 时间字符串'));
    }
    if (typeof meta.source !== 'string' || !SOURCES.includes(meta.source as ChartSource)) {
      errors.push(issue('meta.source', 'INVALID_SOURCE', `meta.source 必须是 auto / manual / edited，收到 ${String(meta.source)}`));
    }
    if (meta.audioFileName != null && typeof meta.audioFileName !== 'string') {
      errors.push(issue('meta.audioFileName', 'INVALID_AUDIO_NAME', 'meta.audioFileName 必须是字符串'));
    }
    if (version >= 2 && meta.laneCount != null && meta.laneCount !== 4 && meta.laneCount !== 6) {
      errors.push(issue('meta.laneCount', 'INVALID_LANE_COUNT', 'meta.laneCount 只能是 4 或 6'));
    }
    if (meta.judgePreset != null && !VALID_JUDGE_PRESETS.includes(meta.judgePreset as JudgePreset)) {
      errors.push(issue('meta.judgePreset', 'INVALID_JUDGE_PRESET',
        `meta.judgePreset 必须是 lenient / standard / strict / expert / custom，收到 ${String(meta.judgePreset)}`));
    }
    if (meta.judgeWindows != null) {
      const error = validateJudgeWindows(meta.judgeWindows);
      if (error !== null) {
        errors.push(issue('meta.judgeWindows', 'INVALID_JUDGE_WINDOWS',
          `meta.judgeWindows ${error}`));
      }
    }
    if (meta.holdMode != null && !HOLD_MODES.includes(meta.holdMode as HoldMode)) {
      errors.push(issue('meta.holdMode', 'INVALID_HOLD_MODE',
        `meta.holdMode 必须是 no-tail / with-tail / allow-release，收到 ${String(meta.holdMode)}`));
    }
    if (meta.tailWindowMs != null) {
      if (!finite(meta.tailWindowMs) || meta.tailWindowMs < 40 || meta.tailWindowMs > 120) {
        errors.push(issue('meta.tailWindowMs', 'INVALID_TAIL_WINDOW',
          `meta.tailWindowMs 必须是 40～120 的毫秒数，收到 ${String(meta.tailWindowMs)}`));
      }
    }
  }

  // ---- notes ----
  if (!Array.isArray(value.notes)) {
    errors.push(issue('notes', 'MISSING_NOTES', '缺少 notes 数组'));
    return { valid: false, errors, warnings };
  }
  if (value.notes.length === 0) {
    errors.push(issue('notes', 'EMPTY_NOTES', 'notes 不能为空：至少需要 1 个 note'));
  }
  if (value.notes.length > 20000) {
    errors.push(issue('notes', 'TOO_MANY_NOTES', 'notes 超过 20000 条，疑似损坏文件'));
  }

  const ids = new Set<string>();
  let previousTime = -Infinity;
  for (let i = 0; i < value.notes.length; i++) {
    const raw = value.notes[i];
    const path = `notes[${i}]`;
    if (!isObject(raw)) {
      errors.push(issue(path, 'NOTE_NOT_OBJECT', `${path} 必须是对象`));
      continue;
    }
    if (typeof raw.id !== 'string' || raw.id.trim() === '') {
      errors.push(issue(`${path}.id`, 'INVALID_ID', `${path}.id 必须是非空字符串，改谱器需要稳定 id`));
    } else if (ids.has(raw.id)) {
      errors.push(issue(`${path}.id`, 'DUPLICATE_ID', `${path}.id="${raw.id}" 重复：id 必须唯一`));
    } else {
      ids.add(raw.id);
    }
    if (!finite(raw.time) || raw.time < 0) {
      errors.push(issue(`${path}.time`, 'INVALID_TIME', `${path}.time 必须是 ≥0 的有限秒数，收到 ${String(raw.time)}`));
    } else if (raw.time < previousTime) {
      errors.push(
        issue(`${path}.time`, 'NOT_SORTED', `${path}.time=${raw.time} 小于前一条 ${previousTime}，notes 必须按 time 升序`),
      );
    } else {
      previousTime = raw.time;
    }
    if (raw.type !== 'tap' && raw.type !== 'hold' && raw.type !== 'chord') {
      errors.push(issue(`${path}.type`, 'INVALID_TYPE', `${path}.type 必须是 tap / hold / chord，收到 ${String(raw.type)}`));
      continue;
    }
    if (raw.type === 'chord') {
      if (raw.lane != null) {
        errors.push(issue(`${path}.lane`, 'CHORD_HAS_LANE', `${path} 是 chord，应使用 lanes 而不是 lane`));
      }
      if (!Array.isArray(raw.lanes) || raw.lanes.length < 2) {
        errors.push(issue(`${path}.lanes`, 'INVALID_CHORD_LANES', `${path}.lanes 必须是至少 2 条轨道的数组`));
      } else {
        const lanes = raw.lanes;
        if (lanes.some((lane) => !validLane(lane, version, laneCount))) {
          errors.push(issue(`${path}.lanes`, 'INVALID_LANE', `${path}.lanes 只能包含 ${fileLaneRangeLabel(version, laneCount)} 的整数`));
        }
        if (new Set(lanes).size !== lanes.length) {
          errors.push(issue(`${path}.lanes`, 'DUPLICATE_LANE', `${path}.lanes 存在重复轨道：同一时刻同一轨不能双押`));
        }
      }
    } else {
      if (!validLane(raw.lane, version, laneCount)) {
        errors.push(issue(`${path}.lane`, 'INVALID_LANE', `${path}.lane 必须是 ${fileLaneRangeLabel(version, laneCount)} 的整数，收到 ${String(raw.lane)}`));
      }
      if (raw.lanes != null) {
        errors.push(issue(`${path}.lanes`, 'NON_CHORD_HAS_LANES', `${path} 不是 chord，不应带 lanes 字段`));
      }
    }
    if (raw.type === 'hold') {
      if (!finite(raw.duration) || raw.duration <= 0) {
        errors.push(issue(`${path}.duration`, 'INVALID_DURATION', `${path}.duration 必须 >0 秒，收到 ${String(raw.duration)}`));
      }
    } else if (raw.duration != null) {
      warnings.push(issue(`${path}.duration`, 'UNEXPECTED_DURATION', `${path} 不是 hold，duration 会被忽略`));
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

/** v1 文件轨道 → 0-based 旧索引 → 6 轨均匀分布索引 */
function migrateFileLane(value: number): number {
  if (!Number.isInteger(value)) return value;
  const index = value >= 1 && value <= 4 ? value - 1 : value;
  return migrateLegacyLane(index);
}

/**
 * 版本迁移入口：v1（含缺失 version 的旧文件）自动迁到 v2 的 6 轨布局；
 * v2 只补默认字段；未知版本拒绝加载。缺失的可选字段在这里补默认值并记录迁移日志。
 */
export function migrateChart(value: unknown): ChartMigrationResult {
  const migrations: string[] = [];
  if (!isObject(value)) {
    return { chart: null, migrations, errors: [issue('$', 'NOT_OBJECT', '谱面根节点必须是 JSON 对象')] };
  }
  const version = typeof value.version === 'number' ? value.version : 1;
  if (version > CHART_FORMAT_VERSION) {
    return {
      chart: null,
      migrations,
      errors: [issue(
        'version',
        'UNSUPPORTED_VERSION',
        `谱面版本不兼容：文件 version=${version}，当前仅支持 version=1 / 2`,
      )],
    };
  }
  if (!isObject(value.meta) || !Array.isArray(value.notes)) {
    return { chart: null, migrations, errors: [issue('meta/notes', 'MISSING_STRUCTURE', '缺少 meta 对象或 notes 数组')] };
  }

  const legacy = version < 2;
  const laneCount = legacy ? LANE_COUNT : normalizeLaneCount(value.meta.laneCount ?? LANE_COUNT);
  const meta: ChartFileMeta = {
    title: typeof value.meta.title === 'string' ? value.meta.title : '',
    bpm: finite(value.meta.bpm) ? value.meta.bpm : 120,
    offset: finite(value.meta.offset) ? value.meta.offset : 0,
    difficulty: (DIFFICULTIES.includes(value.meta.difficulty as Difficulty)
      ? value.meta.difficulty
      : 'normal') as Difficulty,
    fingerMode: normalizeFingerMode(value.meta.fingerMode) ?? 'standard',
    createdAt: typeof value.meta.createdAt === 'string' ? value.meta.createdAt : new Date().toISOString(),
    source: (SOURCES.includes(value.meta.source as ChartSource)
      ? value.meta.source
      : 'auto') as ChartSource,
    laneCount,
  };
  if (typeof value.meta.judgePreset === 'string' && VALID_JUDGE_PRESETS.includes(value.meta.judgePreset as JudgePreset)) {
    meta.judgePreset = value.meta.judgePreset as JudgePreset;
  }
  // 原样透传窗口，非法值交给 validateChart 明确报错，不在迁移阶段静默回退。
  if (value.meta.judgeWindows != null) meta.judgeWindows = value.meta.judgeWindows as JudgeWindows;
  // 旧谱无字段时默认无尾判；窗口仅在有尾判下有实际意义，但仍保留显式默认值。
  meta.holdMode = HOLD_MODES.includes(value.meta.holdMode as HoldMode)
    ? value.meta.holdMode as HoldMode
    : 'no-tail';
  meta.tailWindowMs = finite(value.meta.tailWindowMs)
    ? Math.min(120, Math.max(40, Math.round(value.meta.tailWindowMs)))
    : DEFAULT_TAIL_WINDOW_MS;
  if (value.meta.holdMode == null) migrations.push('meta.holdMode 缺省 → no-tail');
  if (typeof value.meta.audioFileName === 'string') meta.audioFileName = value.meta.audioFileName;
  if (legacy) {
    meta.migrated = true;
    migrations.push(
      `谱面 v${value.version ?? 1} → v2：4 轨按 ${LEGACY_LANE_TO_SIX.join('/')} 均匀映射到 6 轨（已标记 migrated）`,
    );
  } else {
    if (value.meta.laneCount == null) migrations.push('meta.laneCount 缺省 → 6 轨');
    if (value.meta.migrated === true) meta.migrated = true;
  }
  if (meta.offset !== value.meta.offset) migrations.push('meta.offset 缺省 → 0 秒');
  if (!('createdAt' in value.meta)) migrations.push('meta.createdAt 缺省 → 当前时间');
  if (!('source' in value.meta)) migrations.push('meta.source 缺省 → auto');

  const notes = legacy
    ? (value.notes as ChartFileNote[]).map((note) => {
        if (note.type === 'chord') {
          return { ...note, lanes: note.lanes.map(migrateFileLane) };
        }
        return { ...note, lane: migrateFileLane(note.lane) };
      })
    : value.notes as ChartFileNote[];

  return { chart: { version: CHART_FORMAT_VERSION, meta, notes }, migrations, errors: [] };
}

/** 解析文本 → 迁移 → 校验。所有分支都返回结构化结果，不 throw。 */
export function loadChart(input: string | unknown): ChartLoadResult {
  let parsed: unknown;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input) as unknown;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const validation: ChartValidationResult = {
        valid: false,
        errors: [issue('$', 'INVALID_JSON', `JSON 解析失败：${message}`)],
        warnings: [],
      };
      return { chart: null, migrations: [], errors: validation.errors, validation };
    }
  } else {
    parsed = input;
  }
  const migrated = migrateChart(parsed);
  if (!migrated.chart) {
    return { ...migrated, validation: { valid: false, errors: migrated.errors, warnings: [] } };
  }
  const validation = validateChart(migrated.chart);
  return {
    chart: validation.valid ? migrated.chart : null,
    migrations: migrated.migrations,
    errors: [...migrated.errors, ...validation.errors],
    validation,
  };
}

/** 序列化为可读 JSON（保存按钮与导出文件共用） */
export function saveChart(chart: ChartFile): string {
  return `${JSON.stringify(chart, null, 2)}\n`;
}

/** 便于 UI 一次性展示：notes[2].duration: chord 必须 >0 秒 */
export function describeIssues(errors: readonly ChartIssue[]): string {
  return errors.map((item) => `${item.path}: ${item.message}`).join('；');
}

/** 文件名：歌名 + 难度，过滤路径非法字符 */
export function chartFileName(chart: ChartFile): string {
  const safeTitle =
    chart.meta.title
      .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
      .trim()
      .slice(0, 60) || 'untitled';
  return `${safeTitle}.${chart.meta.difficulty}.chart.json`;
}

/** 浏览器下载；无 document 的环境（Node 测试）静默跳过 */
export function downloadChart(chart: ChartFile): string | null {
  if (typeof document === 'undefined') return null;
  const text = saveChart(chart);
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = chartFileName(chart);
  anchor.click();
  URL.revokeObjectURL(url);
  return anchor.download;
}

/** 由运行时谱面构造可落盘文件；Chord 成员按 chordId 合并为一条 lanes 记录。 */
export function toChartFile(input: {
  title: string;
  result: ChartResult;
  source?: ChartSource;
  audioFileName?: string;
  createdAt?: string;
  /** 设置面板最终判定预设；不传时按谱面难度默认值 */
  judgePreset?: JudgePreset;
  /** 最终生效窗口（毫秒）；judgePreset='custom' 时必填 */
  judgeWindows?: JudgeWindows;
  /** 长条模式与窗口；不传时按旧谱默认值写入 */
  holdMode?: HoldMode;
  tailWindowMs?: number;
}): ChartFile {
  const { result } = input;
  const groups = new Map<string, { time: number; lanes: number[] }>();
  const notes: ChartFileNote[] = [];
  const sorted = [...result.notes].sort((a, b) => a.time - b.time || a.lane - b.lane);
  for (const note of sorted) {
    if (note.type === 'chord') {
      const key = note.chordId || `c${Math.round(note.time * 1000)}`;
      const group = groups.get(key) ?? { time: note.time, lanes: [] };
      group.lanes.push(note.lane);
      groups.set(key, group);
      continue;
    }
    if (note.type === 'hold') {
      notes.push({
        id: note.id,
        time: note.time,
        lane: note.lane,
        type: 'hold',
        duration: note.duration,
      });
    } else {
      notes.push({ id: note.id, time: note.time, lane: note.lane, type: 'tap' });
    }
  }
  for (const [id, group] of groups) {
    notes.push({
      id,
      time: group.time,
      lanes: [...new Set(group.lanes)].sort((a, b) => a - b),
      type: 'chord',
    });
  }
  notes.sort((a, b) => a.time - b.time || String(a.id).localeCompare(String(b.id)));

  const meta: ChartFileMeta = {
    title: input.title,
    bpm: result.bpm,
    offset: 0,
    difficulty: result.config.difficulty,
    fingerMode: fingerModeToFile(result.config.fingerDifficulty),
    createdAt: input.createdAt ?? new Date().toISOString(),
    source: input.source ?? (result.manual ? 'manual' : 'auto'),
    laneCount: normalizeLaneCount(result.config.laneCount),
  };
  if (input.judgePreset && VALID_JUDGE_PRESETS.includes(input.judgePreset)) meta.judgePreset = input.judgePreset;
  if (input.judgePreset === 'custom') {
    const error = validateJudgeWindows(input.judgeWindows);
    if (error !== null) throw new Error(`导出谱面判定窗口不合法：${error}`);
    meta.judgeWindows = { ...(input.judgeWindows as JudgeWindows) };
  } else if (input.judgeWindows != null && validateJudgeWindows(input.judgeWindows) === null) {
    meta.judgeWindows = { ...input.judgeWindows };
  }
  meta.holdMode = HOLD_MODES.includes(input.holdMode as HoldMode)
    ? input.holdMode as HoldMode
    : 'no-tail';
  meta.tailWindowMs = finite(input.tailWindowMs)
    ? Math.min(120, Math.max(40, Math.round(input.tailWindowMs)))
    : DEFAULT_TAIL_WINDOW_MS;
  if (input.audioFileName) meta.audioFileName = input.audioFileName;
  return { version: CHART_FORMAT_VERSION, meta, notes };
}

/** 文件 note → 运行时 note。Chord 成员 id 由组 id 稳定派生，改谱器可反查。 */
export function fromChartFile(chart: ChartFile): ChartNote[] {
  const notes: ChartNote[] = [];
  for (const entry of chart.notes) {
    if (entry.type === 'chord') {
      const lanes = [...new Set(entry.lanes)].sort((a, b) => a - b);
      for (const lane of lanes) {
        notes.push({
          id: `${entry.id}#${lane}`,
          time: entry.time,
          lane,
          color: LANE_COLORS[lane],
          accent: false,
          beat: 0,
          type: 'chord',
          chordId: entry.id,
          chordSize: lanes.length,
          judged: false,
          result: null,
          status: 'pending',
        } as ChordNote);
      }
      continue;
    }
    const lane = entry.lane as Lane;
    const base = {
      id: entry.id,
      time: entry.time,
      lane,
      color: LANE_COLORS[lane],
      accent: false,
      beat: 0,
      judged: false,
      result: null,
      status: 'pending' as const,
    };
    if (entry.type === 'hold') {
      notes.push({
        ...base,
        type: 'hold',
        headTime: entry.time,
        duration: entry.duration,
        tailTime: entry.time + entry.duration,
      } as HoldNote);
    } else {
      notes.push({ ...base, type: 'tap' } as TapNote);
    }
  }
  return notes.sort((a, b) => a.time - b.time || a.lane - b.lane);
}

/**
 * 文件 → 运行时谱面：补齐 renderer / 统计面板需要的 config 与 stats。
 * 从文件加载的谱面没有分析数据，只保留与游玩直接相关的统计。
 */
export function toChartResult(chart: ChartFile): ChartResult {
  const notes = fromChartFile(chart);
  const bpm = finite(chart.meta.bpm) ? chart.meta.bpm : 120;
  const period = 60 / Math.max(1, bpm);
  const difficulty = DIFFICULTIES.includes(chart.meta.difficulty) ? chart.meta.difficulty : 'normal';
  const config: ChartConfig = resolveChartConfig(
    {
      difficulty,
      config: {
        laneCount: normalizeLaneCount(chart.meta.laneCount ?? LANE_COUNT),
        fingerDifficulty: fingerModeFromInput(chart.meta.fingerMode),
        handShapeConstraint: true,
      },
    },
    period,
  );
  // 与生成器一致：有尾判谱面的指法占用按最坏松手时刻校验
  setHoldTailPaddingMs(
    chart.meta.holdMode === 'with-tail' ? (chart.meta.tailWindowMs ?? 80) : 0,
  );
  const finger = analyzeFingering(notes, {
    difficulty: config.fingerDifficulty,
    handShapeConstraint: config.handShapeConstraint,
    laneCount: config.laneCount,
  });
  const tap = notes.filter((note) => note.type === 'tap').length;
  const holds = notes.filter((note): note is HoldNote => note.type === 'hold');
  const chordNotes = notes.filter((note) => note.type === 'chord').length;
  const chordGroups = new Set(notes.filter((note) => note.type === 'chord').map((note) => (note as ChordNote).chordId)).size;
  const lastTime = notes.reduce((max, note) => Math.max(max, note.type === 'hold' ? note.tailTime : note.time), 0);
  const quarter = lastTime / 4;
  const holdDistribution = { early: 0, middle: 0, late: 0 };
  for (const hold of holds) {
    if (hold.time < quarter) holdDistribution.early++;
    else if (hold.time < quarter * 3) holdDistribution.middle++;
    else holdDistribution.late++;
  }
  const total = notes.length;
  const barNotes = new Map<number, number>();
  for (const note of notes) {
    const bar = Math.floor(note.time / (period * 4));
    barNotes.set(bar, (barNotes.get(bar) ?? 0) + 1);
  }
  const bars = Math.max(1, Math.ceil(lastTime / (period * 4)));
  const stats: ChartStats = {
    tap,
    hold: holds.length,
    chordGroups,
    chordNotes,
    total,
    holdRatio: total ? holds.length / total : 0,
    holdDistribution,
    holdDetails: holds.map((hold) => ({
      id: hold.id,
      headTime: hold.headTime,
      tailTime: hold.tailTime,
      duration: hold.duration,
      bar: Math.floor(hold.time / (period * 4)),
      reason: 'loaded',
    })),
    chordRatio: total ? chordNotes / total : 0,
    chordPerBarAvg: 0,
    chordPerBarMax: 0,
    barDensityMax: barNotes.size ? Math.max(...barNotes.values()) : 0,
    barDensityAvg: total / bars,
    chordWindowViolations: 0,
    holdOverlapConflicts: 0,
    sameLaneChordConflicts: 0,
    minGapViolations: 0,
    nullHeadTime: 0,
    invalidDuration: 0,
    tailBeforeHead: 0,
    orphanTail: 0,
    duplicateIds: 0,
    dropped: 0,
    downgraded: 0,
    finger,
    log: [
      `从谱面文件加载 v${chart.version} · ${config.laneCount} 轨：${notes.length} notes`,
      ...(chart.meta.migrated ? ['旧版 4 轨谱面已按 0→0 / 1→1 / 2→4 / 3→5 迁移到 6 轨'] : []),
    ],
  };
  return {
    notes,
    bpm,
    phase: 0,
    seed: 0,
    elapsedMs: 0,
    manual: chart.meta.source === 'manual',
    config,
    stats,
    holdMode: chart.meta.holdMode ?? 'no-tail',
    tailWindowMs: chart.meta.tailWindowMs ?? DEFAULT_TAIL_WINDOW_MS,
    judgePreset: chart.meta.judgePreset,
    judgeWindows: chart.meta.judgeWindows ? { ...chart.meta.judgeWindows } : undefined,
  };
}
