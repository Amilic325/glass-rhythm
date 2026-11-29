/**
 * 按住态性能诊断：仅在探针页面显式置位 __GR_HOLD_PROBE 时启用。
 * 生产游玩不分配日志、不写 console、不改变判定和谱面逻辑。
 */

export type HoldDiagCounter =
  | 'laneHighlight'
  | 'holdVisual'
  | 'holdVarWrites'
  | 'holdTransformWrites'
  | 'holdTickChecks'
  | 'domCreates'
  | 'domDestroys'
  | 'soundPlays'
  | 'particleSpawns'
  | 'inputDowns'
  | 'inputUps'
  | 'holdHits';

export interface HoldDiagFrame {
  laneHighlight: number;
  holdVisual: number;
  holdVarWrites: number;
  holdTransformWrites: number;
  holdTickChecks: number;
  domCreates: number;
  domDestroys: number;
  soundPlays: number;
  particleSpawns: number;
  inputDowns: number;
  inputUps: number;
  holdHits: number;
}

export interface HoldDiagInputLog {
  kind: 'down' | 'up';
  lane: number;
  hold: boolean;
  heldMs?: number;
  t: number;
}

interface HoldDiagApi {
  enabled: boolean;
  bump(key: HoldDiagCounter, amount?: number): void;
  down(lane: number, hold: boolean): void;
  up(lane: number): void;
  endFrame(): void;
  snapshotFrame(): HoldDiagFrame & { logs: HoldDiagInputLog[] };
}

declare global {
  interface Window {
    __GR_HOLD_PROBE?: boolean;
    __GR_HOLD_DIAG?: HoldDiagApi;
  }
}

const KEYS: HoldDiagCounter[] = [
  'laneHighlight', 'holdVisual', 'holdVarWrites', 'holdTransformWrites', 'holdTickChecks',
  'domCreates', 'domDestroys', 'soundPlays', 'particleSpawns',
  'inputDowns', 'inputUps', 'holdHits',
];

const current = Object.fromEntries(KEYS.map((key) => [key, 0])) as unknown as HoldDiagFrame;
const lastFrame = Object.fromEntries(KEYS.map((key) => [key, 0])) as unknown as HoldDiagFrame;
const downAt = new Array<number>(8).fill(0);
const logs: HoldDiagInputLog[] = [];
const LOG_LIMIT = 60;
let enabled = false;

function bump(key: HoldDiagCounter, amount = 1): void {
  if (!enabled) return;
  current[key] += amount;
}

function down(lane: number, hold: boolean): void {
  if (!enabled) return;
  current.inputDowns++;
  if (hold) current.holdHits++;
  if (lane >= 0 && lane < downAt.length) downAt[lane] = performance.now();
  if (logs.length >= LOG_LIMIT) logs.shift();
  logs.push({ kind: 'down', lane, hold, t: performance.now() });
}

function up(lane: number): void {
  if (!enabled) return;
  current.inputUps++;
  const started = lane >= 0 && lane < downAt.length ? downAt[lane] : 0;
  downAt[lane] = 0;
  const heldMs = started > 0 ? Math.round(performance.now() - started) : 0;
  if (logs.length >= LOG_LIMIT) logs.shift();
  logs.push({ kind: 'up', lane, hold: false, heldMs, t: performance.now() });
}

function endFrame(): void {
  if (!enabled) return;
  for (const key of KEYS) {
    lastFrame[key] = current[key];
    current[key] = 0;
  }
}

function snapshotFrame(): HoldDiagFrame & { logs: HoldDiagInputLog[] } {
  if (!enabled) {
    return { ...lastFrame, logs: [] };
  }
  return { ...lastFrame, logs: logs.slice() };
}

export const holdDiag: HoldDiagApi = {
  get enabled() { return enabled; },
  bump,
  down,
  up,
  endFrame,
  snapshotFrame,
};

export function initHoldDiag(): void {
  if (!enabled && typeof window !== 'undefined' && window.__GR_HOLD_PROBE === true) {
    enabled = true;
    window.__GR_HOLD_DIAG = holdDiag;
  }
}
