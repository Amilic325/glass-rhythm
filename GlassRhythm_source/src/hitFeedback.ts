/**
 * 命中反馈（粒子 / 轨道闪光 / combo 回弹 / 音效瞬态）的移动端预算。
 *
 * 只控制反馈复杂度，不参与判定窗口、谱面生成、物量配置与 Hold 模式。
 * 本地与云端补丁共用同一份数值口径。
 */
export const HIT_FEEDBACK_CONFIG = {
  /** 粗指针（移动端）同屏粒子硬上限 */
  mobileParticleCap: 24,
  /** 普通桌面同屏粒子硬上限（与 renderer 既有上限叠取更小值） */
  desktopParticleCap: 36,
  /** 低特效模式下粒子总数（0 = 完全关闭） */
  lowFxParticleCap: 0,
  /** 粗指针只对 Perfect 生成粒子 */
  mobilePerfectOnly: true,
  /** 预热对象池数量：避免前几次命中现场 createElement */
  prewarm: { shards: 36, sparks: 24, shatterGroups: 10, burstGroups: 10, gradeLabels: 8 },
  /** 移动端 combo 回弹缩放（桌面 1.12） */
  mobileComboPulseScale: 1.06,
  /** 低特效 combo 回弹缩放（进一步减小） */
  lowFxComboPulseScale: 1.03,
  /** 低特效跳过默认音的 8ms 高频瞬态（少 3 个音频节点/次） */
  lowFxSkipSoundTransient: true,
} as const;

let coarsePointer = false;
if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  try {
    coarsePointer = window.matchMedia('(pointer: coarse)').matches;
  } catch (_) {
    coarsePointer = false;
  }
}

export function isCoarsePointer(): boolean {
  return coarsePointer;
}
