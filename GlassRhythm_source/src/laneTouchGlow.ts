/**
 * 判定线触摸柔光：纯反馈层，不参与命中判定。
 *
 * 约束：
 * - 只在 touchstart / touchmove / touchend / touchcancel 里更新目标值；
 * - 亮起 / 熄灭由 CSS transition 完成，JS 不做逐帧插值、不进 rAF 循环；
 * - 同轨多指取最高亮度（不叠加）；最多 MAX_TOUCHES 个触点；
 * - 页面隐藏 / blur 时全清，避免残留高亮。
 */

/** 状态机与视觉参数集中配置，便于调整。 */
export const LANE_TOUCH_GLOW_CONFIG = {
  /** 亮度（光带 opacity）区间 */
  minOpacity: 0.16,
  maxOpacity: 0.62,
  /** 亮起 / 熄灭时长（ms） */
  riseMs: 130,
  fadeMs: 220,
  /** 快速滑过时熄灭的最短时间（ms） */
  fastFadeMs: 180,
  /** 光带长度区间（px，沿判定线向上） */
  minLengthPx: 56,
  maxLengthPx: 190,
  /** 判定线上下感应带半高（px） */
  bandHalfPx: 40,
  /** 最多同时跟踪的触点数 */
  maxTouches: 5,
  /** 无力度设备：停留多久达到稳定亮度（ms） */
  dwellFullMs: 480,
  /** 无力度设备：滑动速度达到该值（px/ms）时按最快滑过处理 */
  speedFullPxPerMs: 1.2,
  /** Touch.radius 归一化参考半径（px） */
  radiusReferencePx: 14,
  /** 低特效模式固定光带长度（px） */
  lowFxLengthPx: 84,
} as const;

interface TouchPoint {
  id: number;
  lane: number;
  intensity: number;
  start: number;
  lastX: number;
  lastY: number;
  lastT: number;
  speed: number;
}

const GLOW_CLASS = 'lane-touch-glow';
const OUT_CLASS = 'glow-out';

let container: HTMLElement | null = null;
let judgeLine: HTMLElement | null = null;
let laneElements: HTMLElement[] = [];
const points = new Map<number, TouchPoint>();
let installed = false;

const clamp = (v: number, min: number, max: number): number =>
  v < min ? min : v > max ? max : v;

function fmt(value: number): string {
  return value.toFixed(3);
}

/** 触点强度：优先力度 / 接触面积，缺失时退化为停留时间 + 滑动速度。 */
function intensityOf(touch: Touch, dwellMs: number, speed: number): number {
  const force = touch.force > 0 ? clamp(touch.force, 0, 1) : 0;
  const radiusX = touch.radiusX || 0;
  const radiusY = touch.radiusY || 0;
  const area = radiusX > 0 && radiusY > 0
    ? clamp(Math.sqrt(radiusX * radiusY) / LANE_TOUCH_GLOW_CONFIG.radiusReferencePx, 0, 1)
    : 0;
  // 部分设备把 force 固定上报为 1（不可信），只在明显非饱和或存在面积数据时使用。
  const hasForce = force > 0 && force < 0.995;
  if (hasForce || area > 0) {
    let sum = 0;
    let count = 0;
    if (hasForce) { sum += force; count++; }
    if (area > 0) { sum += area; count++; }
    return clamp(sum / count, 0.18, 1);
  }
  const dwell = clamp(dwellMs / LANE_TOUCH_GLOW_CONFIG.dwellFullMs, 0, 1);
  const calm = 1 - clamp(speed / LANE_TOUCH_GLOW_CONFIG.speedFullPxPerMs, 0, 1);
  return clamp(0.34 + 0.41 * dwell + 0.25 * calm, 0.2, 1);
}

/** 把触点坐标映射到轨道；不在判定线感应带内时返回 -1。 */
function laneAt(clientX: number, clientY: number): number {
  if (!container || !judgeLine || laneElements.length === 0) return -1;
  const lanesRect = container.getBoundingClientRect();
  const lineRect = judgeLine.getBoundingClientRect();
  const judgeY = lineRect.top + lineRect.height / 2;
  if (clientY < judgeY - LANE_TOUCH_GLOW_CONFIG.bandHalfPx ||
      clientY > judgeY + LANE_TOUCH_GLOW_CONFIG.bandHalfPx) return -1;
  if (clientX < lanesRect.left || clientX >= lanesRect.right) return -1;
  const width = lanesRect.width / laneElements.length;
  if (width <= 0) return -1;
  const index = Math.floor((clientX - lanesRect.left) / width);
  return index >= 0 && index < laneElements.length ? index : -1;
}

/** 每条轨道只写目标值；同轨多指取最高值，绝不叠加。 */
function applyTargets(changedLanes: number[]): void {
  const cfg = LANE_TOUCH_GLOW_CONFIG;
  const lowFx = typeof document !== 'undefined' &&
    document.documentElement.classList.contains('low-fx');
  const seen = new Set<number>();
  for (const lane of changedLanes) {
    if (lane < 0 || lane >= laneElements.length || seen.has(lane)) continue;
    seen.add(lane);
    const glow = laneElements[lane].querySelector<HTMLElement>(`.${GLOW_CLASS}`);
    if (!glow) continue;
    let best = 0;
    let fastest = 0;
    for (const point of points.values()) {
      if (point.lane !== lane) continue;
      if (point.intensity > best) best = point.intensity;
      if (point.speed > fastest) fastest = point.speed;
    }
    if (best > 0) {
      glow.classList.remove(OUT_CLASS);
      const opacity = cfg.minOpacity + (cfg.maxOpacity - cfg.minOpacity) * best;
      glow.style.setProperty('--lane-glow-opacity', fmt(opacity));
      if (!lowFx) {
        const length = cfg.minLengthPx + (cfg.maxLengthPx - cfg.minLengthPx) * best;
        glow.style.setProperty('--lane-glow-length', `${length.toFixed(1)}px`);
      }
    } else {
      glow.classList.add(OUT_CLASS);
      // 快速滑过时熄灭更快；停留/慢速用完整渐暗时长。
      const calm = 1 - clamp(fastest / cfg.speedFullPxPerMs, 0, 1);
      const fade = clamp(cfg.fastFadeMs + (cfg.fadeMs - cfg.fastFadeMs) * calm,
        cfg.fastFadeMs, cfg.fadeMs);
      glow.style.setProperty('--lane-glow-out', `${fade.toFixed(0)}ms`);
      glow.style.setProperty('--lane-glow-opacity', '0');
    }
  }
}

function onStart(event: TouchEvent): void {
  const now = performance.now();
  const changed: number[] = [];
  for (let i = 0; i < event.changedTouches.length; i++) {
    const touch = event.changedTouches[i];
    // 超出上限的新增触点直接忽略，避免极端多点带来额外事件遍历。
    if (points.has(touch.identifier) || points.size >= LANE_TOUCH_GLOW_CONFIG.maxTouches) continue;
    const lane = laneAt(touch.clientX, touch.clientY);
    const point: TouchPoint = {
      id: touch.identifier,
      lane,
      intensity: intensityOf(touch, 0, 0),
      start: now,
      lastX: touch.clientX,
      lastY: touch.clientY,
      lastT: now,
      speed: 0,
    };
    points.set(point.id, point);
    if (lane >= 0) changed.push(lane);
  }
  applyTargets(changed);
}

function onMove(event: TouchEvent): void {
  const now = performance.now();
  const changed: number[] = [];
  for (let i = 0; i < event.changedTouches.length; i++) {
    const touch = event.changedTouches[i];
    const point = points.get(touch.identifier);
    if (!point) continue;
    const dt = Math.max(1, now - point.lastT);
    const dist = Math.hypot(touch.clientX - point.lastX, touch.clientY - point.lastY);
    point.speed = point.speed * 0.6 + (dist / dt) * 0.4;
    point.lastX = touch.clientX;
    point.lastY = touch.clientY;
    point.lastT = now;
    point.intensity = intensityOf(touch, now - point.start, point.speed);
    const lane = laneAt(touch.clientX, touch.clientY);
    if (lane !== point.lane) {
      if (point.lane >= 0) changed.push(point.lane);
      if (lane >= 0) changed.push(lane);
      point.lane = lane;
    } else if (lane >= 0) {
      changed.push(lane);
    }
  }
  applyTargets(changed);
}

function onEnd(event: TouchEvent): void {
  const changed: number[] = [];
  for (let i = 0; i < event.changedTouches.length; i++) {
    const point = points.get(event.changedTouches[i].identifier);
    if (!point) continue;
    if (point.lane >= 0) changed.push(point.lane);
    points.delete(point.id);
  }
  applyTargets(changed);
}

/** 清空所有触点与高亮目标；页面隐藏 / blur / 轨道重建时调用。 */
export function clearLaneTouchGlow(): void {
  const changed: number[] = [];
  for (const point of points.values()) if (point.lane >= 0) changed.push(point.lane);
  points.clear();
  applyTargets(changed);
}

/**
 * 绑定容器并保证每条轨道都有独立柔光层。
 * 可重复调用：事件只绑定一次，轨道重建后重新生成柔光层即可。
 */
export function installLaneTouchGlow(lanes: HTMLElement, judge: HTMLElement | null): void {
  container = lanes;
  judgeLine = judge;
  rebindLaneTouchGlow();
  if (installed) return;
  installed = true;
  lanes.addEventListener('touchstart', onStart, { passive: true });
  lanes.addEventListener('touchmove', onMove, { passive: true });
  lanes.addEventListener('touchend', onEnd, { passive: true });
  lanes.addEventListener('touchcancel', onEnd, { passive: true });
  window.addEventListener('blur', clearLaneTouchGlow);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearLaneTouchGlow();
  });
}

/** 4/6 轨切换后重建柔光层；旧轨道上的残留状态一并清掉。 */
export function rebindLaneTouchGlow(): void {
  if (!container) return;
  points.clear();
  laneElements = Array.from(container.querySelectorAll<HTMLElement>('.lane'));
  for (const lane of laneElements) {
    if (!lane.querySelector(`.${GLOW_CLASS}`)) {
      const glow = document.createElement('div');
      glow.className = GLOW_CLASS;
      glow.setAttribute('aria-hidden', 'true');
      lane.appendChild(glow);
    }
  }
}

/** 探针快照：只暴露状态，不触发任何几何写入。 */
export function laneTouchGlowSnapshot(): {
  config: typeof LANE_TOUCH_GLOW_CONFIG;
  points: { id: number; lane: number; intensity: number; speed: number }[];
  lanes: { lane: number; opacity: string; length: string; fading: boolean }[];
} {
  return {
    config: LANE_TOUCH_GLOW_CONFIG,
    points: [...points.values()].map((p) => ({
      id: p.id, lane: p.lane, intensity: Number(fmt(p.intensity)), speed: Number(fmt(p.speed)),
    })),
    lanes: laneElements.map((lane, index) => {
      const glow = lane.querySelector<HTMLElement>(`.${GLOW_CLASS}`);
      return {
        lane: index,
        opacity: glow?.style.getPropertyValue('--lane-glow-opacity') || '0',
        length: glow?.style.getPropertyValue('--lane-glow-length') || '',
        fading: glow?.classList.contains(OUT_CLASS) ?? true,
      };
    }),
  };
}
