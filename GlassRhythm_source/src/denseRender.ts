/**
 * 高物量渲染的兜底策略（唯一配置）。
 *
 * 只做两件经过测量确认、且不触碰判定窗口 / 谱面生成 / 物量配置的事：
 * 1. 低端设备在高物量谱面上自动进入低特效（玩家显式设置始终优先）；
 * 2. 低特效下收掉 Hold 持续体残留的渐变 / 动画 / 阴影（CSS 由 styles.css 承担）。
 *
 * 当前基线已经实现：活动窗口 0.24s~max(approachTime,1.8s)、同屏上限 72、
 * 远距 Tap 量化 + 隔帧写入、Hold transform 数值早退、粒子池 + 移动端仅 Perfect、
 * 音频复音上限、will-change 仅可见 note、判定线几何缓存。这些不再重复处理。
 */
export const DENSE_RENDER_CONFIG = Object.freeze({
  /** 低核心数 / 低内存设备视为低端；仅在 pointer:coarse 或高物量谱面上生效。 */
  lowEndCores: 4,
  lowEndMemoryGB: 4,
  /** 只有高物量谱面才触发自动兜底，普通谱面不改变玩家既有选择。 */
  highDensityOnly: true,
});

/** 读取设备档位；字段不可用时返回 false，不擅自改变默认体验。 */
export function isLowEndDevice(): boolean {
  try {
    const nav = navigator as Navigator & { deviceMemory?: number };
    const cores = typeof nav.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : 0;
    const memory = typeof nav.deviceMemory === 'number' ? nav.deviceMemory : 0;
    if (cores > 0 && cores <= DENSE_RENDER_CONFIG.lowEndCores) return true;
    if (memory > 0 && memory <= DENSE_RENDER_CONFIG.lowEndMemoryGB) return true;
  } catch (_) { /* 隐私模式或字段缺失时保持默认 */ }
  return false;
}

/** 是否应为当前谱面自动开启低特效；调用方负责尊重玩家的显式设置。 */
export function shouldAutoLowFx(highDensity: boolean, coarsePointer: boolean): boolean {
  if (DENSE_RENDER_CONFIG.highDensityOnly && !highDensity) return false;
  return coarsePointer || isLowEndDevice();
}
