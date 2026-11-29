/**
 * 本地谱面库与游玩记录：只依赖 localStorage，不碰判定与渲染。
 * - rhythm.charts：最近 20 份谱面（meta 摘要 + 完整 notes）；
 * - rhythm.records：同一谱面最近 10 次成绩，按时间倒序，可筛选与清空。
 * 所有读写都做容错：隐私模式 / file:// / 损坏 JSON 一律回落为空，不打断游戏。
 */
import { validateChart } from './chartIO';
import type { ChartFile } from './chartIO';
import { rankPriority } from './rank';
import type { Rank, ResultCounts } from './result';

export const CHART_STORAGE_KEY = 'rhythm.charts';
export const RECORD_STORAGE_KEY = 'rhythm.records';
export const MAX_STORED_CHARTS = 20;
export const MAX_RECORDS_PER_CHART = 10;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : (window.localStorage as StorageLike | null);
  } catch {
    return null;
  }
}

function readJson<T>(storage: StorageLike | null | undefined, key: string): T | null {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJson(storage: StorageLike | null | undefined, key: string, value: unknown): boolean {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return false;
  try {
    store.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

// ---------- 谱面库 ----------

export interface StoredChart {
  /** 列表主键，供加载 / 删除使用 */
  id: string;
  savedAt: string;
  title: string;
  difficulty: string;
  bpm: number;
  noteCount: number;
  /** 完整 v1 谱面，保存前已通过 validateChart */
  file: ChartFile;
}

export interface ChartLibrary {
  version: 1;
  charts: StoredChart[];
}

let chartSeq = 0;
function nextId(prefix: string): string {
  chartSeq++;
  return `${prefix}-${Date.now().toString(36)}-${chartSeq.toString(36)}`;
}

function isStoredChart(value: unknown): value is StoredChart {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    typeof item.savedAt === 'string' &&
    typeof item.title === 'string' &&
    typeof item.file === 'object' &&
    item.file !== null
  );
}

export function readChartLibrary(storage?: StorageLike | null): ChartLibrary {
  const data = readJson<ChartLibrary>(storage, CHART_STORAGE_KEY);
  if (!data || !Array.isArray(data.charts)) return { version: 1, charts: [] };
  return { version: 1, charts: data.charts.filter(isStoredChart) };
}

export function writeChartLibrary(library: ChartLibrary, storage?: StorageLike | null): boolean {
  return writeJson(storage, CHART_STORAGE_KEY, { version: 1, charts: library.charts });
}

/** 保存一份谱面；同名同创建时间视为更新，超出 20 份淘汰最旧。 */
export function saveChartToLibrary(chart: ChartFile, storage?: StorageLike | null): StoredChart {
  const library = readChartLibrary(storage);
  const savedAt = new Date().toISOString();
  const entry: StoredChart = {
    id: nextId('chart'),
    savedAt,
    title: chart.meta.title,
    difficulty: chart.meta.difficulty,
    bpm: chart.meta.bpm,
    noteCount: chart.notes.length,
    file: chart,
  };
  const same = library.charts.findIndex(
    (item) =>
      item.title === chart.meta.title &&
      item.file.meta.createdAt === chart.meta.createdAt &&
      item.difficulty === chart.meta.difficulty,
  );
  if (same >= 0) {
    entry.id = library.charts[same].id;
    library.charts.splice(same, 1);
  }
  library.charts.unshift(entry);
  library.charts.sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt));
  library.charts = library.charts.slice(0, MAX_STORED_CHARTS);
  writeChartLibrary(library, storage);
  return entry;
}

export function deleteStoredChart(id: string, storage?: StorageLike | null): ChartLibrary {
  const library = readChartLibrary(storage);
  library.charts = library.charts.filter((item) => item.id !== id);
  writeChartLibrary(library, storage);
  return library;
}

/** 加载本地谱面时再校验一次，避免手动改坏 localStorage 后崩溃。 */
export function readStoredChart(id: string, storage?: StorageLike | null): ChartFile | null {
  const found = readChartLibrary(storage).charts.find((item) => item.id === id);
  if (!found) return null;
  return validateChart(found.file).valid ? found.file : null;
}

// ---------- 游玩记录 ----------

export interface PlayRecordInput {
  chartTitle: string;
  difficulty: string;
  bpm: number;
  score: number;
  accuracy: number;
  rank: Rank;
  maxCombo: number;
  counts: ResultCounts;
  /** Rank 判定依据与特殊标签，和结算面板同源 */
  rankReason?: string;
  perfectCombo?: boolean;
  fullCombo?: boolean;
  totalNotes?: number;
  holdMode?: string;
  playedAt?: string;
  /** 可选：与谱面 / 音频重新关联用的提示，不存音频本身 */
  chartId?: string;
  audioFileName?: string;
  /** 结算时最终判定，供游玩记录追溯（可选，旧记录没有该字段） */
  judgePreset?: string;
  judgeWindows?: { perfect: number; great: number; good: number };
  /** 游玩来源：全程 auto 的记录单独归档观看，不参与 BEST；旧记录缺省为 manual */
  source?: 'auto' | 'manual' | 'mixed';
}

export interface PlayRecord extends PlayRecordInput {
  id: string;
  playedAt: string;
}

/** 同一谱面 = 歌名 + 难度，大小写 / 首尾空格归一 */
export function recordKey(record: Pick<PlayRecord, 'chartTitle' | 'difficulty'>): string {
  return `${record.chartTitle.trim().toLowerCase()}|${record.difficulty.trim().toLowerCase()}`;
}

function isPlayRecord(value: unknown): value is PlayRecord {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    typeof item.chartTitle === 'string' &&
    typeof item.rank === 'string' &&
    typeof item.playedAt === 'string' &&
    typeof item.accuracy === 'number' &&
    typeof item.counts === 'object' &&
    item.counts !== null
  );
}

export function readRecords(storage?: StorageLike | null): PlayRecord[] {
  const data = readJson<PlayRecord[]>(storage, RECORD_STORAGE_KEY);
  if (!Array.isArray(data)) return [];
  return data.filter(isPlayRecord).sort((a, b) => Date.parse(b.playedAt) - Date.parse(a.playedAt));
}

export function writeRecords(records: PlayRecord[], storage?: StorageLike | null): boolean {
  return writeJson(storage, RECORD_STORAGE_KEY, records);
}

/** 追加一条成绩；同一谱面只保留最近 10 次，整体仍按游玩时间倒序。 */
export function appendRecord(record: PlayRecordInput, storage?: StorageLike | null): PlayRecord[] {
  const entry: PlayRecord = {
    ...record,
    id: nextId('play'),
    playedAt: record.playedAt ?? new Date().toISOString(),
  };
  const all = [entry, ...readRecords(storage)];
  const kept: PlayRecord[] = [];
  const perChart = new Map<string, number>();
  for (const item of all) {
    const key = recordKey(item);
    const count = perChart.get(key) ?? 0;
    if (count >= MAX_RECORDS_PER_CHART) continue;
    perChart.set(key, count + 1);
    kept.push(item);
  }
  writeRecords(kept, storage);
  return kept;
}

export function clearRecords(storage?: StorageLike | null): void {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store?.removeItem) {
    writeJson(storage, RECORD_STORAGE_KEY, []);
    return;
  }
  try {
    store.removeItem(RECORD_STORAGE_KEY);
  } catch {
    /* 忽略存储不可用 */
  }
}

export function filterRecords(records: readonly PlayRecord[], query: string): PlayRecord[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...records];
  return records.filter(
    (item) => item.chartTitle.toLowerCase().includes(needle) || item.difficulty.toLowerCase().includes(needle),
  );
}

/** 最佳成绩：全程 Auto 局不参与排名；Rank 优先级优先，同 Rank 再比准确率 */
export function bestRecord(records: readonly PlayRecord[]): PlayRecord | null {
  const pool = records.filter((record) => record.source !== 'auto');
  if (pool.length === 0) return null;
  return [...pool].sort((a, b) =>
    rankPriority(b.rank) - rankPriority(a.rank) ||
    b.accuracy - a.accuracy ||
    b.score - a.score ||
    Date.parse(b.playedAt) - Date.parse(a.playedAt),
  )[0];
}

export interface RecordGroup {
  key: string;
  title: string;
  difficulty: string;
  best: PlayRecord;
  /** 该组只有全程 Auto 记录：best 仅作展示占位，不参与排名 */
  bestIsAuto?: boolean;
  records: PlayRecord[];
}

/** 记录页按谱面分组，每组先展示最佳成绩，再按时间倒序列出最近次数 */
export function groupRecords(records: readonly PlayRecord[]): RecordGroup[] {
  const groups = new Map<string, PlayRecord[]>();
  for (const record of records) {
    const key = recordKey(record);
    const list = groups.get(key) ?? [];
    list.push(record);
    groups.set(key, list);
  }
  return [...groups.entries()].map(([key, list]) => {
    const ranked = bestRecord(list);
    return {
      key,
      title: list[0].chartTitle,
      difficulty: list[0].difficulty,
      best: ranked ?? list[0],
      bestIsAuto: !ranked,
      records: [...list].sort((a, b) => Date.parse(b.playedAt) - Date.parse(a.playedAt)),
    };
  });
}
