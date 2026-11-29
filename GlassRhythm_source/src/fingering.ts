/**
 * 指法难度：用简单集合运算计算“同一时刻需要几根手指”，并在谱面过滤阶段执行原子约束。
 * 本模块只读 / 裁剪 note 数组，不接触判定核心。
 * Hold 默认按 [headTime, tailTime] 占满轨；有尾判模式下由生成入口设置 holdTailPaddingMs，
 * 占用延伸到 tailTime + 尾判窗口（最坏情况 = 玩家拖到窗口右边界才松手）。
 */
import { LANE_COUNT, laneRange, type LaneCount } from './lanes';
import type {
  ChartNote,
  ChordNote,
  FingerConfig,
  FingerDifficulty,
  FingerMoment,
  FingerStats,
  FingerWhitelist,
  HoldNote,
  TapNote,
} from './types';

export type { FingerConfig, FingerDifficulty, FingerMoment, FingerStats, FingerWhitelist };

/**
 * Hold 占用的尾部余量（毫秒）。仅由生成入口 / 谱面校验入口在每次调用前设置：
 * - no-tail：0，占满到 tailTime 即结束；
 * - with-tail：尾判窗口半宽，按最坏情况占用到窗口右边界。
 * 默认 0，保证旧调用方与旧谱面行为不变。
 */
let holdTailPaddingMs = 0;

export function setHoldTailPaddingMs(ms: number): void {
  holdTailPaddingMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

export function getHoldTailPaddingMs(): number {
  return holdTailPaddingMs;
}

/** Hold 的指法占用终点，含尾判模式的最坏松手余量。 */
export function holdFingerEnd(note: HoldNote): number {
  return note.tailTime + holdTailPaddingMs / 1000;
}

/**
 * 时间轴事件：生成器与调试面板共用的最小占用快照。
 * heldLanes = 覆盖该时刻的 Hold 轨道；freshLanes = 该时刻新按下且不在 held 中的轨道。
 * Hold 占用 [headTime, holdFingerEnd]，有尾判模式延伸到 tailTime + 尾判窗口（最坏松手）。
 */
export interface FingerTimelineEvent extends FingerMoment {
  holds: HoldNote[];
  notes: ChartNote[];
}

/** 把所有 note 展开为按时间排序的时间轴事件；Hold 头/尾（含尾判窗口）都会产生事件点。 */
export function buildFingerTimeline(notes: readonly ChartNote[]): FingerTimelineEvent[] {
  const stamps = new Set<number>();
  for (const note of notes) {
    stamps.add(note.time);
    if (note.type === 'hold') {
      stamps.add(note.tailTime);
      stamps.add(holdFingerEnd(note));
    }
  }
  const eps = 1e-6;
  return [...stamps].sort((a, b) => a - b).map((time) => {
    const holds = notes.filter((note): note is HoldNote =>
      note.type === 'hold' && time >= note.headTime - eps && time <= holdFingerEnd(note) + eps);
    const heldSet = new Set(holds.map((hold) => hold.lane));
    const atTime = notes.filter((note) => Math.abs(note.time - time) <= eps);
    const freshSet = new Set(atTime.map((note) => note.lane).filter((lane) => !heldSet.has(lane)));
    const lanes = [...new Set([...heldSet, ...freshSet])].sort((a, b) => a - b);
    return {
      time, holds, notes: atTime,
      held: [...heldSet].sort((a, b) => a - b),
      fresh: [...freshSet].sort((a, b) => a - b),
      lanes, fingers: lanes.length,
    };
  });
}

/** 新增候选 note 是否会制造手数超限；所有后置插入点统一走这里，不再各写一套近似检查。 */
export function createsFingerConflict(
  notes: readonly ChartNote[],
  candidate: ChartNote,
  config: FingerConfig,
): boolean {
  return scanFingerConflicts([...notes, candidate], config).total > 0;
}

/** 预设：label / 上限 / 说明 / Chord 规则，全部集中在这里便于调参 */
export interface FingerPreset {
  label: string;
  description: string;
  /** 任意时刻所需手指数上限 */
  maxConcurrent: number;
  /** 单组 Chord 最大轨道数 */
  maxChordSize: number;
  /** 标准档：每 8 小节最多三键 Chord 组数 */
  triplePer8BarsMax: number;
  /** 多指档：全曲四键 Chord 上限 */
  quadMax: number;
  /** 多指档：四键 Chord 是否只允许高潮段 */
  quadClimaxOnly: boolean;
  /** 6 轨 Hard：每 4 小节最多四键 Chord 组数 */
  quadPer4BarsMax?: number;
  /** 6 轨 Expert：全曲五键 Chord 上限 */
  quintPerSongMax?: number;
}

/**
 * 4 轨手型白名单（保留旧谱面兼容）。
 * 双指：1-2 / 2-3 / 3-4 / 1-4（相邻 + 对称），禁 1-3、2-4 跨手型。
 */
export const FOUR_LANE_WHITELIST: FingerWhitelist = {
  pairs: [[0, 1], [1, 2], [2, 3], [0, 3]],
  triples: [[0, 1, 2], [1, 2, 3], [0, 2, 3]],
  quads: [[0, 1, 2, 3]],
  quints: [],
};

/**
 * 6 轨手型白名单（0-based，UI 显示 +1）：
 * 双指优先相邻 0-1/1-2/2-3/3-4/4-5 或对称 0-5/1-4/2-3，禁 0-2、1-3 等跨指；
 * 三键优先相邻三连，其次对称组合；四/五键必须显式列入。
 */
export const FINGER_WHITELIST: FingerWhitelist = {
  pairs: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [0, 5], [1, 4], [2, 3]],
  triples: [
    [0, 1, 2], [1, 2, 3], [2, 3, 4], [3, 4, 5],
    [0, 2, 5], [0, 3, 5], [0, 4, 5], [1, 2, 4], [1, 3, 4],
  ],
  quads: [
    [0, 1, 2, 3], [1, 2, 3, 4], [2, 3, 4, 5],
    [0, 1, 4, 5], [0, 2, 3, 5], [0, 3, 4, 5],
  ],
  quints: [
    [0, 1, 2, 3, 4], [1, 2, 3, 4, 5],
    [0, 1, 2, 4, 5], [0, 1, 3, 4, 5], [0, 2, 3, 4, 5],
  ],
};

/** 6 轨 Expert：跨手型只允许 build / drop，由 chart.ts 的段落规则限制出现位置。 */
export const EXPERT_FINGER_WHITELIST: FingerWhitelist = {
  pairs: [...FINGER_WHITELIST.pairs.map((p) => [...p])],
  triples: [...FINGER_WHITELIST.triples.map((p) => [...p])],
  quads: [...FINGER_WHITELIST.quads.map((p) => [...p])],
  quints: [...(FINGER_WHITELIST.quints ?? []).map((p) => [...p])],
};

/** 4 轨预设：保持旧谱面与既有测试行为 */
const FOUR_LANE_PRESETS: Record<FingerDifficulty, FingerPreset> = {
  two: {
    label: '双指', description: '任意时刻最多同时按两个键',
    maxConcurrent: 2, maxChordSize: 2, triplePer8BarsMax: 0, quadMax: 0, quadClimaxOnly: false,
  },
  standard: {
    label: '标准', description: '最多三个键，三键每 8 小节不超过 2 次',
    maxConcurrent: 3, maxChordSize: 3, triplePer8BarsMax: 2, quadMax: 0, quadClimaxOnly: false,
  },
  multi: {
    label: '多指', description: '最多四键，四键仅高潮且全曲不超过 3 次',
    maxConcurrent: 4, maxChordSize: 4, triplePer8BarsMax: 4, quadMax: 3, quadClimaxOnly: true,
  },
};

/**
 * 6 轨预设：指法选项是硬上限，不随难度漂移。
 * 双指 ≤2 / 标准 ≤3 / 多指 ≤5；Master 的多指硬性要求由 chart.ts 单独执行。
 */
const SIX_LANE_PRESETS: Record<FingerDifficulty, FingerPreset> = {
  two: {
    label: '双指', description: '6 轨：任意时刻最多同时按两个键，禁止三键及以上 Chord',
    maxConcurrent: 2, maxChordSize: 2, triplePer8BarsMax: 0, quadMax: 0, quadClimaxOnly: false,
  },
  standard: {
    label: '标准', description: '6 轨：任意时刻最多同时按三个键，三键 Chord 每 8 小节 ≤2 次',
    maxConcurrent: 3, maxChordSize: 3, triplePer8BarsMax: 2, quadMax: 0, quadClimaxOnly: false,
  },
  multi: {
    label: '多指', description: '6 轨：任意时刻最多同时按五个键，四键 Chord 每 4 小节 ≤1 次',
    maxConcurrent: 5, maxChordSize: 5, triplePer8BarsMax: 4, quadMax: 2, quadClimaxOnly: false,
    quadPer4BarsMax: 1, quintPerSongMax: 1,
  },
};

/** 兼容旧调用的 4 轨预设；UI / 生成器应改用 getFingerPreset(difficulty, laneCount)。 */
export const FINGER_PRESETS: Record<FingerDifficulty, FingerPreset> = FOUR_LANE_PRESETS;

export function getFingerPreset(
  difficulty: FingerDifficulty,
  laneCount: number = LANE_COUNT,
): FingerPreset {
  return (laneCount === 4 ? FOUR_LANE_PRESETS : SIX_LANE_PRESETS)[difficulty];
}

/** 按轨道数选择白名单；不改调用方传入的对象。 */
export function whitelistForLaneCount(
  laneCount: number = LANE_COUNT,
  expert = false,
): FingerWhitelist {
  if (laneCount === 4) return FOUR_LANE_WHITELIST;
  return expert ? EXPERT_FINGER_WHITELIST : FINGER_WHITELIST;
}

export function normalizeFingerDifficulty(value: unknown): FingerDifficulty {
  return value === 'two' || value === 'multi' ? value : 'standard';
}

export function formatShape(lanes: readonly number[]): string {
  return [...lanes].sort((a, b) => a - b).map((lane) => lane + 1).join('-');
}

function sameSet(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort((x, y) => x - y);
  const sb = [...b].sort((x, y) => x - y);
  return sa.every((lane, i) => lane === sb[i]);
}

/** 手型白名单判定；手型约束关闭或只有 1 根手指时恒为 true */
export function isAllowedShape(
  lanes: readonly number[],
  preset: FingerPreset,
  constraint: boolean,
  whitelist: FingerWhitelist = FINGER_WHITELIST,
): boolean {
  const unique = [...new Set(lanes)].sort((a, b) => a - b);
  if (!constraint || unique.length <= 1) return true;
  // 6 键组合默认禁止；5 键需要显式白名单
  if (unique.length > 5) return false;
  const table =
    unique.length === 2 ? whitelist.pairs :
    unique.length === 3 ? whitelist.triples :
    unique.length === 4 ? whitelist.quads :
    unique.length === 5 ? whitelist.quints ?? [] : null;
  if (!table) return false;
  return table.some((entry) => sameSet(entry, unique));
}

/**
 * 某一时刻的指法占用：
 * heldLanes = 持续期覆盖该时刻的 Hold 轨道（含 head 与 tail 的边界，按最坏情况）。
 * fresh = 该时刻新按下且不在 heldLanes 的轨道（Tap / Chord / Hold head）。
 * 所需手指数 = held∪fresh 的集合大小。
 */
export function requiredFingers(
  notes: readonly ChartNote[],
  time: number,
  eps = 1e-6,
): FingerMoment {
  const heldSet = new Set<number>();
  const freshSet = new Set<number>();
  for (const note of notes) {
    // Hold 尾部按严格边界处理，避免相邻毫秒采样把两个不同时刻的 Hold 误判为同时占用。
    // 有尾判模式下占用延伸到窗口右边界（最坏松手时刻）。
    if (note.type === 'hold' && time >= note.headTime - eps && time <= holdFingerEnd(note) + 1e-6) {
      heldSet.add(note.lane);
      continue; // Hold head 已计入 heldLanes，不重复算作新增按键
    }
    if (Math.abs(note.time - time) <= eps) freshSet.add(note.lane);
  }
  for (const lane of heldSet) freshSet.delete(lane);
  const lanes = [...new Set([...heldSet, ...freshSet])].sort((a, b) => a - b);
  return {
    time,
    held: [...heldSet].sort((a, b) => a - b),
    fresh: [...freshSet].sort((a, b) => a - b),
    lanes,
    fingers: lanes.length,
  };
}

/** 事件时刻 = 所有 note 时间 + 所有 Hold 尾部时间（含尾判窗口，尾部释放也要采样） */
export function fingerMoments(notes: readonly ChartNote[]): FingerMoment[] {
  return buildFingerTimeline(notes);
}

/** 生成后统计 + 违规自检；originalCount 用于稀疏提示 */
export function analyzeFingering(
  notes: readonly ChartNote[],
  config: FingerConfig,
  originalCount?: number,
): FingerStats {
  const laneCount = config.laneCount === 4 ? 4 : LANE_COUNT;
  const preset: FingerPreset = {
    ...getFingerPreset(normalizeFingerDifficulty(config.difficulty), laneCount),
    ...(config.maxConcurrent != null ? { maxConcurrent: config.maxConcurrent } : {}),
  };
  // 与最终闸门共用同一套时间轴扫描；双指档没有“稀少例外”，直接采用扫描结果。
  const scanned = scanFingerConflicts(notes, {
    ...config,
    maxConcurrent: Math.min(preset.maxConcurrent, config.maxConcurrent ?? preset.maxConcurrent),
  });
  const moments = fingerMoments(notes);
  const distribution = new Array(Math.max(5, laneCount + 1)).fill(0) as number[];
  let maxConcurrent = 0;
  let violations = 0;
  let forbiddenShapes = 0;

  for (const moment of moments) {
    const fingers = Math.max(0, Math.min(distribution.length - 1, moment.fingers));
    distribution[fingers]++;
    maxConcurrent = Math.max(maxConcurrent, moment.fingers);
    // 稀少例外（三 / 四 / 五键 Chord）由生成器按配额放行，统计时把它们从违例里扣除
    const exception = moment.fingers > preset.maxConcurrent &&
      moment.fingers >= 3 && moment.fingers <= 5 &&
      config.handShapeConstraint &&
      isAllowedShape(moment.lanes, preset, true, config.whitelist ?? whitelistForLaneCount(laneCount));
    if (!exception && moment.fingers > preset.maxConcurrent) violations++;
    if (!isAllowedShape(
      moment.lanes,
      preset,
      config.handShapeConstraint,
      config.whitelist ?? whitelistForLaneCount(laneCount),
    )) {
      forbiddenShapes++;
      console.warn('[finger] forbidden shape', moment.time.toFixed(3), moment.lanes.join('-'),
        'held', moment.held.join(','), 'fresh', moment.fresh.join(','));
    }
  }

  // Chord 原子性：chordSize 必须等于实际成员数，且至少两轨
  const groups = new Map<string, ChartNote[]>();
  for (const note of notes) {
    if (note.type !== 'chord') continue;
    const list = groups.get(note.chordId) ?? [];
    list.push(note);
    groups.set(note.chordId, list);
  }
  let incompleteChords = 0;
  let maxChordSize = 0;
  let quadCount = 0;
  let quintCount = 0;
  for (const members of groups.values()) {
    if (members.length < 2 || members.some((m) => m.type !== 'chord' || m.chordSize !== members.length)) {
      incompleteChords++;
    }
    maxChordSize = Math.max(maxChordSize, members.length);
    if (members.length === 4) quadCount++;
    if (members.length >= 5) quintCount++;
  }

  // Hold 持续期内同轨其他 note（含 Tap / Chord），边界不算
  let holdLaneConflicts = 0;
  for (const note of notes) {
    if (note.type !== 'hold') continue;
    for (const other of notes) {
      if (other === note || other.lane !== note.lane) continue;
      if (other.time > note.headTime + 1e-6 && other.time < holdFingerEnd(note) - 1e-6) {
        holdLaneConflicts++;
      }
    }
  }

  return {
    difficulty: config.difficulty,
    maxConcurrent,
    limit: preset.maxConcurrent,
    distribution,
    violations: normalizeFingerDifficulty(config.difficulty) === 'two' ? scanned.total : violations,
    conflictCounts: scanned.counts,
    forbiddenShapes,
    incompleteChords,
    holdLaneConflicts,
    sparseWarning: originalCount != null && originalCount > 0 && notes.length < originalCount * 0.6,
    maxChordSize,
    quadCount,
    quintCount,
    laneCount,
  };
}

export type FingerConflictCategory = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';

/**
 * 按用户口径的冲突成因：
 * A=闸门没把 Hold 占用与同刻 Tap 组合起来检查；
 * B=Hold 占用区间算错（只算 head / 提前释放 / 漏掉 tailTime+尾判窗口）；
 * C=执行顺序错（先过滤 Tap 后插入 Hold，插入后未重扫）；
 * D=闸门之后的步骤插入 Tap/Chord 绕过了闸门；
 * E=上限按“当前帧新按键数”判断，漏算 heldLanes；
 * F=其它（三键 Chord / 缺轨 Chord / 同轨重叠等）。
 */
export type FingerConflictCause = FingerConflictCategory;

export interface FingerConflictNote {
  id: string;
  lane: number;
  type: ChartNote['type'];
  time: number;
  chordId?: string;
  chordSize?: number;
  reason?: string;
  headTime?: number;
  tailTime?: number;
  duration?: number;
}

export interface FingerConflict {
  time: number;
  fingers: number;
  held: number[];
  fresh: number[];
  notes: FingerConflictNote[];
  /** 旧版兼容分类（Chord / Hold / 后置来源） */
  categories: FingerConflictCategory[];
  primary: FingerConflictCategory;
  /** 按 A–E 成因口径的分类（可多选）与主因 */
  causes: FingerConflictCause[];
  primaryCause: FingerConflictCause;
  /** 涉及 Hold 的 head / tail / 最坏松手时刻与是否处于占用态 */
  holds: {
    id: string; headTime: number; tailTime: number; fingerEnd: number; occupied: boolean;
  }[];
  /** 该时刻新增且不在 heldLanes 中的轨道（Tap / Chord 成员） */
  freshLanes: number[];
}

export interface FingerHoldLaneOverlap {
  time: number;
  lane: number;
  holdId: string;
  noteId: string;
  noteType: ChartNote['type'];
}

export interface FingerConflictReport {
  total: number;
  counts: Record<FingerConflictCategory, number>;
  primaryCounts: Record<FingerConflictCategory, number>;
  causeCounts: Record<FingerConflictCause, number>;
  primaryCauseCounts: Record<FingerConflictCause, number>;
  conflicts: FingerConflict[];
  /** 同轨重叠：Hold 持续期内（含尾判窗口）仍有 Tap/Chord，手数不增加但必须原子处理 */
  holdLaneOverlaps: FingerHoldLaneOverlap[];
}

const CONFLICT_CATEGORIES: FingerConflictCategory[] = ['A', 'B', 'C', 'D', 'E', 'F'];
const CATEGORY_PRIORITY: FingerConflictCategory[] = ['D', 'A', 'B', 'C', 'E', 'F'];

function briefNote(note: ChartNote): FingerConflictNote {
  const brief: FingerConflictNote = {
    id: note.id, lane: note.lane, type: note.type,
    time: note.time, reason: note.reason,
  };
  if (note.type === 'chord') {
    brief.chordId = note.chordId;
    brief.chordSize = note.chordSize;
  }
  if (note.type === 'hold') {
    brief.headTime = note.headTime;
    brief.tailTime = note.tailTime;
    brief.duration = note.duration;
  }
  return brief;
}

const CAUSE_PRIORITY: FingerConflictCause[] = ['D', 'B', 'E', 'C', 'A', 'F'];
const POST_INSERT_REASON =
  /top_up|strength|density|post|final|npm_ceiling|section_keep|hold_guard_relocate/i;

/**
 * 统一时间轴扫描：生成器、后置插入点与调试面板共用同一套占用规则。
 * 输出所有“所需手数 > 上限”的时刻、涉及 note、Hold 占用详情与 A–E 成因，不做任何删除。
 *
 * categories 保留旧口径（Chord/Hold/来源），causes 使用需求口径：
 * A=漏检 Hold+Tap 组合；B=占用区间错；C=插入顺序错；D=闸门后绕过；E=只看新按键数；F=其它。
 */
export function scanFingerConflicts(
  notes: readonly ChartNote[],
  config: FingerConfig,
): FingerConflictReport {
  const laneCount = config.laneCount === 4 ? 4 : LANE_COUNT;
  const preset: FingerPreset = {
    ...getFingerPreset(normalizeFingerDifficulty(config.difficulty), laneCount),
    ...(config.maxConcurrent != null ? { maxConcurrent: config.maxConcurrent } : {}),
  };
  const limit = preset.maxConcurrent;
  const counts = Object.fromEntries(CONFLICT_CATEGORIES.map((key) => [key, 0])) as
    Record<FingerConflictCategory, number>;
  const primaryCounts = { ...counts };
  const causeCounts = { ...counts } as Record<FingerConflictCause, number>;
  const primaryCauseCounts = { ...counts } as Record<FingerConflictCause, number>;
  const conflicts: FingerConflict[] = [];

  for (const moment of buildFingerTimeline(notes)) {
    if (moment.fingers <= limit) continue;
    const atTime = moment.notes;
    const heldNotes = moment.holds;
    const involved = [...atTime, ...heldNotes];
    const categories = new Set<FingerConflictCategory>();
    const causes = new Set<FingerConflictCause>();

    const chordGroups = new Map<string, ChartNote[]>();
    for (const note of atTime) {
      if (note.type !== 'chord') continue;
      const id = note.chordId || `auto-${Math.round(note.time * 1000)}`;
      const list = chordGroups.get(id) ?? [];
      list.push(note);
      chordGroups.set(id, list);
    }
    const maxChord = Math.max(0, ...[...chordGroups.values()].map((members) => members.length));
    if (maxChord >= 3) categories.add('A');
    if ([...chordGroups.values()].some((members) =>
      members.some((member) => member.type === 'chord' && member.chordSize !== members.length))) {
      categories.add('D');
    }
    if (moment.held.length >= 2 && moment.fresh.length >= 1) categories.add('B');
    if (moment.held.length === 1 && maxChord >= 2) categories.add('C');
    if (heldNotes.some((hold) =>
      hold.tailTime < hold.headTime ||
      Math.abs(hold.tailTime - (hold.headTime + hold.duration)) > 0.005)) {
      categories.add('E');
    }
    if (involved.some((note) => /top_up|strength|density|post|final/i.test(note.reason ?? ''))) {
      categories.add('F');
    }
    if (categories.size === 0) categories.add('B');

    // 需求口径：Hold + 同刻新增键（无三键 Chord）说明组合没被检查；
    // 冲突落在 tailTime~tail+窗口 或 Hold 刚插入说明区间/顺序错；
    // 只数新增键就“放得下”是 E（漏算 heldLanes）；后置来源标记归入 D。
    const freshTaps = atTime.filter((note) => note.type === 'tap' && moment.fresh.includes(note.lane));
    if (heldNotes.length > 0 && freshTaps.length > 0 && maxChord < 2) causes.add('A');
    if (heldNotes.some((hold) =>
      moment.time > hold.tailTime + 1e-6 && moment.time <= holdFingerEnd(hold) + 1e-6 ||
      hold.tailTime <= hold.headTime ||
      Math.abs(hold.tailTime - (hold.headTime + hold.duration)) > 0.005)) {
      causes.add('B');
    }
    if (heldNotes.some((hold) => hold.headTime >= moment.time - 1e-3)) causes.add('C');
    if (involved.some((note) => POST_INSERT_REASON.test(note.reason ?? ''))) causes.add('D');
    if (moment.fresh.length <= limit && moment.fingers > limit) causes.add('E');
    if (causes.size === 0) causes.add('F');

    const primary = CATEGORY_PRIORITY.find((key) => categories.has(key)) ?? 'B';
    const primaryCause = CAUSE_PRIORITY.find((key) => causes.has(key)) ?? 'F';
    for (const key of categories) counts[key]++;
    primaryCounts[primary]++;
    for (const key of causes) causeCounts[key]++;
    primaryCauseCounts[primaryCause]++;
    conflicts.push({
      time: moment.time,
      fingers: moment.fingers,
      held: moment.held,
      fresh: moment.fresh,
      freshLanes: moment.fresh,
      notes: involved.map(briefNote),
      categories: [...categories],
      primary,
      causes: [...causes],
      primaryCause,
      holds: heldNotes.map((hold) => ({
        id: hold.id,
        headTime: hold.headTime,
        tailTime: hold.tailTime,
        fingerEnd: holdFingerEnd(hold),
        occupied: true,
      })),
    });
  }

  const holdLaneOverlaps: FingerHoldLaneOverlap[] = [];
  for (const hold of notes) {
    if (hold.type !== 'hold') continue;
    for (const note of notes) {
      if (note === hold || note.lane !== hold.lane) continue;
      // 两条 Hold 同轨重叠时记录“后头”那条，闸门整条删除，绝不留下无头尾巴。
      if (note.type === 'hold' && note.headTime <= hold.headTime) continue;
      if (note.time > hold.headTime + 1e-6 && note.time < holdFingerEnd(hold) - 1e-6) {
        holdLaneOverlaps.push({
          time: note.time, lane: note.lane, holdId: hold.id,
          noteId: note.id, noteType: note.type,
        });
      }
    }
  }

  return {
    total: conflicts.length, counts, primaryCounts,
    causeCounts, primaryCauseCounts, conflicts, holdLaneOverlaps,
  };
}

export interface FingerGateResult extends FingerFilterResult {
  report: FingerConflictReport;
  iterations: number;
  ok: boolean;
}

/** 后置插入的 note 置信度最低；同等级下 Tap < Chord < Hold 优先让路。 */
function removalPriority(note: FingerConflictNote): number {
  if (/top_up|density|ratio|final|relocate/i.test(note.reason ?? '')) return 0;
  return note.type === 'tap' ? 1 : note.type === 'chord' ? 2 : 3;
}

/**
 * 最终双指闸门：在所有补拍 / 比例收口 / 段落修正之后执行。
 * 先按原子规则降级（Chord 整组、Hold 整条），仍冲突则删除该时刻置信度最低的原子单位；
 * 最多迭代 3 次，仍未收敛时返回 ok=false，由生成端拒绝输出该谱面。
 */
export function enforceFingerGate(
  input: readonly ChartNote[],
  config: FingerConfig,
  env: FingerFilterEnv,
): FingerGateResult {
  const laneCount = config.laneCount === 4 ? 4 : LANE_COUNT;
  const preset = getFingerPreset(normalizeFingerDifficulty(config.difficulty), laneCount);
  const strict: FingerConfig = {
    ...config,
    maxConcurrent: config.maxConcurrent ?? preset.maxConcurrent,
    maxChordSize: Math.min(preset.maxChordSize, config.maxChordSize ?? preset.maxChordSize),
  };
  let notes = [...input];
  let dropped = 0;
  let downgraded = 0;
  let log: string[] = [];
  let report = scanFingerConflicts(notes, strict);
  let iterations = 0;

  while ((report.total > 0 || report.holdLaneOverlaps.length > 0) && iterations < 3) {
    iterations++;
    const filtered = applyFingerFilter(notes, strict, env);
    notes = filtered.notes;
    dropped += filtered.dropped;
    downgraded += filtered.downgraded;
    log = log.concat(filtered.log);
    report = scanFingerConflicts(notes, strict);
    if (report.total === 0 && report.holdLaneOverlaps.length === 0) break;

    // 兜底：按冲突时刻删除优先级最低的原子单位（Chord 整组 / Hold 整条 / Tap 单条）。
    const byId = new Map(notes.map((note) => [note.id, note]));
    const dropIds = new Set<string>();
    const dropAtom = (note: ChartNote | undefined, time: number, reason: string): void => {
      if (!note || dropIds.has(note.id)) return;
      if (note.type === 'chord') {
        for (const member of notes) {
          if (member.type === 'chord' && member.chordId === note.chordId) dropIds.add(member.id);
        }
      } else {
        dropIds.add(note.id);
      }
      log.push(`drop@${time.toFixed(2)} ${reason} ${note.id}`);
    };
    for (const conflict of report.conflicts) {
      const involved = conflict.notes
        .map((brief) => byId.get(brief.id))
        .filter((note): note is ChartNote => !!note)
        .sort((a, b) => removalPriority(a as FingerConflictNote) - removalPriority(b as FingerConflictNote));
      dropAtom(involved[0], conflict.time, 'finger_gate_fallback');
    }
    // 同轨重叠不增加手数，但会造成“未松开的 Hold 上又按了一键”；Hold 优先保留，
    // 只删除 / 整组降级覆盖窗口内的 Tap / Chord，绝不删 Hold 头留下尾巴。
    for (const overlap of report.holdLaneOverlaps) {
      dropAtom(byId.get(overlap.noteId), overlap.time, 'finger_gate_hold_lane_overlap');
    }
    if (dropIds.size === 0) break;
    notes = notes.filter((note) => !dropIds.has(note.id));
    dropped += dropIds.size;
    report = scanFingerConflicts(notes, strict);
  }

  return {
    notes, dropped, downgraded, log, report, iterations,
    ok: report.total === 0 && report.holdLaneOverlaps.length === 0,
  };
}

/** 组合枚举（轨道最多 4 条，直接暴力枚举即可） */
function combinations(lanes: readonly number[], size: number): number[][] {
  const result: number[][] = [];
  const walk = (start: number, picked: number[]): void => {
    if (picked.length === size) {
      result.push([...picked]);
      return;
    }
    for (let i = start; i < lanes.length; i++) {
      picked.push(lanes[i]);
      walk(i + 1, picked);
      picked.pop();
    }
  };
  walk(0, []);
  return result;
}

/** 相邻组合优先，其次对称组合；仅用于选择保留哪些轨道时的稳定排序 */
function adjacencyScore(lanes: readonly number[]): number {
  const sorted = [...lanes].sort((a, b) => a - b);
  let score = 0;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - sorted[i - 1] === 1) score += 2;
    else score += 1;
  }
  return score;
}

/** 在“已占用轨道”基础上选出一个合法子集（优先大、相邻），返回空数组表示全删 */
function chooseSubset(
  lanes: readonly number[],
  maxSize: number,
  used: Set<number>,
  preset: FingerPreset,
  constraint: boolean,
  whitelist: FingerWhitelist,
  concurrentLimit = preset.maxConcurrent,
): number[] {
  for (let size = Math.min(maxSize, lanes.length); size >= 1; size--) {
    const combos = combinations(lanes, size).sort(
      (a, b) => adjacencyScore(b) - adjacencyScore(a) || a[0] - b[0],
    );
    for (const combo of combos) {
      const all = [...new Set([...used, ...combo])].sort((a, b) => a - b);
      if (all.length <= concurrentLimit && isAllowedShape(all, preset, constraint, whitelist)) {
        return combo;
      }
    }
  }
  return [];
}

/** 是否高潮段：生成理由含 climax，或位于歌曲中段 35%–85% */
function isClimax(reason: string, bar: number, totalBars: number): boolean {
  return reason.includes('climax') || (bar >= totalBars * 0.35 && bar <= totalBars * 0.85);
}

function toTap(note: ChartNote): TapNote {
  return {
    id: note.id,
    time: note.time,
    lane: note.lane,
    color: note.color,
    accent: note.accent,
    beat: note.beat,
    type: 'tap',
    reason: note.reason,
    judged: note.judged,
    result: note.result,
    status: note.status,
  };
}

export interface FingerFilterEnv {
  /** 第一拍相对音频起点的相位（秒） */
  phase: number;
  /** 一拍时长（秒） */
  period: number;
  /** 音频时长（秒） */
  duration: number;
}

export interface FingerFilterResult {
  notes: ChartNote[];
  dropped: number;
  downgraded: number;
  log: string[];
}

/**
 * 指法原子过滤：
 * - Hold 头是一个原子单位，放不下就整条删除；
 * - Chord 整组处理，保留完整组或按子集降级（两键 / 单键），绝不留下缺轨 Chord；
 * - 单键 Tap 在预算内且手型合法才保留。
 * 多 Hold 各自独立占用轨道，永不超过上限。
 */
export function applyFingerFilter(
  input: readonly ChartNote[],
  config: FingerConfig,
  env: FingerFilterEnv,
): FingerFilterResult {
  const difficulty = normalizeFingerDifficulty(config.difficulty);
  const laneCount = config.laneCount === 4 ? 4 : LANE_COUNT;
  const base = getFingerPreset(difficulty, laneCount);
  const preset: FingerPreset = {
    ...base,
    // 调用方（chart.ts fingerOptions）已按谱面难度与玩家指法取交集；这里尊重该结果，
    // 使 Master 多指硬性要求可以显式放宽到五键，其余档位仍由 fingerOptions 收紧。
    maxConcurrent: config.maxConcurrent ?? base.maxConcurrent,
    maxChordSize: Math.min(base.maxChordSize, config.maxChordSize ?? base.maxChordSize),
    triplePer8BarsMax: Math.min(base.triplePer8BarsMax, config.triplePer8BarsMax ?? base.triplePer8BarsMax),
  };
  const whitelist = config.whitelist ?? whitelistForLaneCount(laneCount);
  const constraint = config.handShapeConstraint;
  const quadMax = config.quadMax ?? preset.quadMax;
  const quadClimaxOnly = config.quadClimaxOnly ?? preset.quadClimaxOnly;
  const quadPer4BarsMax = config.quadPer4BarsMax ?? preset.quadPer4BarsMax ?? 0;
  const quintPerSongMax = config.quintPerSongMax ?? preset.quintPerSongMax ?? 0;
  const barLength = Math.max(0.1, env.period * 4);
  const totalBars = Math.max(1, Math.ceil(env.duration / barLength));
  const barOf = (time: number): number => Math.floor((time - env.phase) / barLength);
  const log: string[] = [];
  let dropped = 0;
  let downgraded = 0;

  const groups = new Map<number, ChartNote[]>();
  for (const note of input) {
    const stamp = Math.round(note.time * 1000);
    const list = groups.get(stamp) ?? [];
    list.push(note);
    groups.set(stamp, list);
  }
  const stamps = [...groups.keys()].sort((a, b) => a - b);

  /** lane → 当前覆盖该时刻的 Hold；尾部边界仍视为占用（最坏情况） */
  const active = new Map<number, HoldNote>();
  const kept: ChartNote[] = [];
  const tripleCounts = new Map<number, number>();
  const quadCounts4 = new Map<number, number>();
  let quadCount = 0;
  let quintCount = 0;

  for (const stamp of stamps) {
    const time = stamp / 1000;
    for (const [lane, hold] of [...active]) {
      if (time > holdFingerEnd(hold) + 1e-6) active.delete(lane);
    }
    const held = [...active.keys()].sort((a, b) => a - b);
    const used = new Set<number>(held);
    const group = groups.get(stamp) ?? [];

    const fits = (lanes: number[]): boolean => {
      const all = [...new Set([...used, ...lanes])].sort((a, b) => a - b);
      return all.length <= preset.maxConcurrent && isAllowedShape(all, preset, constraint, whitelist);
    };
    const commit = (lanes: number[]): void => { for (const lane of lanes) used.add(lane); };

    // 1) Hold head：长条优先保留，时长更长的优先
    const holds = group.filter((n): n is HoldNote => n.type === 'hold')
      .sort((a, b) => b.duration - a.duration);
    const acceptedHolds: HoldNote[] = [];
    for (const hold of holds) {
      if (fits([hold.lane])) {
        acceptedHolds.push(hold);
        kept.push(hold);
        commit([hold.lane]);
      } else {
        dropped++;
        log.push(`dropHoldFinger@${time.toFixed(2)} lane=${hold.lane + 1} reason=over_limit_or_shape`);
      }
    }

    // 2) Chord：成组过滤，必要时降级为两键或单键
    const chordGroups = new Map<string, ChordNote[]>();
    for (const note of group) {
      if (note.type !== 'chord') continue;
      const id = note.chordId || `auto-${stamp}`;
      const list = chordGroups.get(id) ?? [];
      list.push(note);
      chordGroups.set(id, list);
    }
    for (const [id, members] of chordGroups) {
      const lanes = [...new Set(members.map((m) => m.lane))].sort((a, b) => a - b);
      const bar = barOf(time);
      const window = Math.floor(bar / 8);
      const quadWindow = Math.floor(bar / 4);
      const reason = members.map((m) => m.reason ?? '').join('+');

      // 6 轨的“三 / 四 / 五键 Chord”是稀少例外：只有配额未用完且没有 Hold 占轨时，
      // 才允许超过常规手数上限；双指档永远不会获得例外。
      const tripleAllowed = lanes.length >= 3 &&
        (tripleCounts.get(window) ?? 0) < preset.triplePer8BarsMax && difficulty !== 'two';
      const quadAllowed = lanes.length >= 4 &&
        (laneCount === 6
          ? (quadCounts4.get(quadWindow) ?? 0) < quadPer4BarsMax
          : quadCount < quadMax && (!quadClimaxOnly || isClimax(reason, bar, totalBars))) &&
        difficulty === 'multi';
      const quintAllowed = lanes.length >= 5 && quintCount < quintPerSongMax && difficulty === 'multi';
      const quotaAllows = lanes.length >= 5
        ? quintAllowed
        : lanes.length === 4
          ? quadAllowed
          : lanes.length === 3 && tripleAllowed;
      const exceptionRoom = used.size === 0 && quotaAllows ? preset.maxChordSize : 0;
      // 配额用尽时把三 / 四 / 五键 Chord 逐级压回低一档，避免 exceptionRoom=0 后
      // 仍因为 maxChordSize 够大而保留同一组合，绕过配额上限。
      const shapeCap = lanes.length >= 5
        ? (quotaAllows ? preset.maxChordSize : Math.min(preset.maxChordSize, 4))
        : lanes.length === 4
          ? (quotaAllows ? preset.maxChordSize : Math.min(preset.maxChordSize, 3))
          : lanes.length === 3 && !quotaAllows
            ? Math.min(preset.maxChordSize, 2)
            : preset.maxChordSize;
      let maxSize = Math.min(
        shapeCap,
        lanes.length,
        Math.max(preset.maxConcurrent - used.size, exceptionRoom),
      );
      if (difficulty === 'two') maxSize = Math.min(maxSize, 2);

      // 三 / 四 / 五键 Chord 的配额例外只在无 Hold 占轨时生效，允许突破常规手数上限
      const concurrentLimit = exceptionRoom > 0
        ? Math.max(preset.maxConcurrent, exceptionRoom)
        : preset.maxConcurrent;
      const subset = chooseSubset(
        lanes, maxSize, used, preset, constraint, whitelist, concurrentLimit,
      );
      if (subset.length === 0) {
        dropped += members.length;
        log.push(`dropChordFinger@${time.toFixed(2)} ${formatShape(lanes)} reason=over_limit_or_shape`);
        continue;
      }
      const survivors = subset.map((lane) => members.find((m) => m.lane === lane)!);
      if (survivors.length < members.length) {
        const removed = members.length - survivors.length;
        dropped += removed;
        downgraded += removed;
        log.push(`downgrade@${time.toFixed(2)} chord ${formatShape(lanes)}->${formatShape(subset)}`);
      }
      if (survivors.length === 1) {
        kept.push(toTap(survivors[0]));
      } else {
        for (const member of survivors) {
          member.chordId = id;
          member.chordSize = survivors.length;
          kept.push(member);
        }
      }
      commit(subset);
      if (survivors.length === 3 && (difficulty === 'standard' || laneCount === 6)) {
        tripleCounts.set(window, (tripleCounts.get(window) ?? 0) + 1);
      }
      if (survivors.length === 4 && difficulty === 'multi') {
        quadCount++;
        quadCounts4.set(quadWindow, (quadCounts4.get(quadWindow) ?? 0) + 1);
      }
      if (survivors.length >= 5) quintCount++;
    }

    // 3) 单键 Tap：与原轨冲突时先降级到最近的可行轨道，只有无轨可换才删除
    for (const note of group) {
      if (note.type !== 'tap') continue;
      // 同轨 Hold 正在持续时，Tap 不能落在同一轨（fits 用集合去重会漏判重叠）
      if (!used.has(note.lane) && fits([note.lane])) {
        kept.push(note);
        commit([note.lane]);
        continue;
      }
      const alternatives = laneRange(laneCount)
        .filter((lane) => lane !== note.lane && !used.has(lane) && fits([lane]))
        .sort((a, b) => Math.abs(a - note.lane) - Math.abs(b - note.lane));
      if (alternatives.length > 0) {
        const lane = alternatives[0];
        const moved: TapNote = {
          ...note,
          lane,
          reason: `${note.reason ?? ''} finger_relocate`.trim(),
        };
        kept.push(moved);
        commit([lane]);
        downgraded++;
        log.push(`downgrade@${time.toFixed(2)} tap_relocate ${note.lane + 1}->${lane + 1}`);
      } else {
        dropped++;
        log.push(`dropTapFinger@${time.toFixed(2)} lane=${note.lane + 1}`);
      }
    }

    for (const hold of acceptedHolds) active.set(hold.lane, hold);
  }

  kept.sort((a, b) => a.time - b.time || a.lane - b.lane);
  return { notes: kept, dropped, downgraded, log };
}
