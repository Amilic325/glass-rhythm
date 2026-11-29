/**
 * 移动端全屏「游玩区域缩放」：只改游玩容器的 transform，不碰判定窗口、
 * 谱面生成、音频时钟或打击输入。双击检测只在全屏且未播放时生效。
 */
export const PLAY_ZOOM_CONFIG = Object.freeze({
  /** 循环顺序：100% → 85% → 70% → 100% */
  levels: [1, 0.85, 0.7],
  storageKey: 'rhythm.playScale',
  /** 双击间隔与移动容差 */
  doubleTapMs: 300,
  moveTolerancePx: 10,
  /** 确认条自动消失时间 */
  confirmMs: 4200,
  toastMs: 1400,
});

type ZoomState = { scale: number; locked: boolean };

export interface PlayZoomOptions {
  /** 由入口提供真实播放状态；播放中一切缩放手势直接跳过。 */
  isPlaying: () => boolean;
  /** 缩放落地后回调一次，供几何缓存重算。 */
  onScaleChange?: (scale: number, applied: number) => void;
}

export interface PlayZoomSnapshot {
  fullscreen: boolean;
  playing: boolean;
  scale: number;
  index: number;
  locked: boolean;
  applied: number;
  confirmVisible: boolean;
}

export interface PlayZoomApi {
  config: () => { levels: number[]; storageKey: string; doubleTapMs: number; moveTolerancePx: number; confirmMs: number };
  state: () => PlayZoomSnapshot;
  cycle: () => number;
  lock: () => void;
  unlock: () => void;
}

const ROOT_SELECTOR_EXCLUDED = [
  '.lanes',
  '.transport-bar',
  '#fullscreenExit',
  '#fullscreenBtn',
  '#playZoomToast',
  '#playZoomConfirm',
  '#playZoomAdjustBtn',
  'button',
  'input',
  'select',
  'textarea',
  '[contenteditable="true"]',
  '[role="dialog"]',
  '.result-overlay',
  '.library-overlay',
  '.calibration-overlay',
  '.generate-overlay',
  '.drop-overlay',
].join(',');

function nearestLevel(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 1;
  let best = PLAY_ZOOM_CONFIG.levels[0];
  let bestGap = Math.abs(n - best);
  for (const level of PLAY_ZOOM_CONFIG.levels) {
    const gap = Math.abs(n - level);
    if (gap < bestGap) { best = level; bestGap = gap; }
  }
  return best;
}

function readStored(): ZoomState {
  const fallback: ZoomState = { scale: 1, locked: false };
  try {
    const raw = localStorage.getItem(PLAY_ZOOM_CONFIG.storageKey);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'number') return { scale: nearestLevel(parsed), locked: true };
    if (parsed && typeof parsed === 'object') {
      const record = parsed as { scale?: unknown; locked?: unknown };
      return {
        scale: nearestLevel(record.scale ?? 1),
        locked: record.locked === true,
      };
    }
  } catch (_) { /* 存储不可用时使用默认值 */ }
  return fallback;
}

function writeStored(state: ZoomState): void {
  try {
    localStorage.setItem(PLAY_ZOOM_CONFIG.storageKey, JSON.stringify(state));
  } catch (_) { /* 隐私模式下静默降级 */ }
}

function fullscreenActive(): boolean {
  return document.documentElement.classList.contains('is-game-fullscreen');
}

function overlayVisible(): boolean {
  const overlays = document.querySelectorAll<HTMLElement>(
    '.result-overlay, .library-overlay, .calibration-overlay, .generate-overlay, .drop-overlay',
  );
  for (const overlay of overlays) {
    if (overlay.hidden) continue;
    const style = window.getComputedStyle(overlay);
    if (style.display !== 'none' && style.visibility !== 'hidden') return true;
  }
  return false;
}

function ensureElement(id: string, className: string, parent: HTMLElement): HTMLElement {
  let element = document.getElementById(id);
  if (!element) {
    element = document.createElement('div');
    element.id = id;
    element.className = className;
    parent.appendChild(element);
  }
  return element;
}

let installed = false;
let installedApi: PlayZoomApi | null = null;

/**
 * 安装缩放控制器。重复调用只会生效一次；所有监听都保持被动，
 * 不会吞掉轨道上的打击 / 滑动高亮事件。
 */
export function installPlayZoom(options: PlayZoomOptions): PlayZoomApi {
  if (installed) return installedApi!;
  installed = true;

  const root = document.documentElement;
  root.classList.add('is-play-zoom-ready');
  const playBtn = document.getElementById('playBtn');
  const bar = document.querySelector<HTMLElement>('.transport-bar') ?? document.body;

  const toast = ensureElement('playZoomToast', 'play-zoom-toast', document.body);
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');

  // 专用透明手势层：全屏 100% 时轨道铺满视口，留一个不遮挡轨道的空白双击入口。
  // 播放开始 / 锁定 / 任何弹窗出现时立即禁用，不会干扰打击输入。
  const surface = ensureElement('playZoomSurface', 'play-zoom-surface', document.body);
  surface.textContent = '双击调整缩放';

  const confirm = ensureElement('playZoomConfirm', 'play-zoom-confirm', document.body);
  confirm.innerHTML = '<span class="play-zoom-confirm-text"></span>'
    + '<button type="button" id="playZoomLockBtn" class="btn tiny">锁定</button>'
    + '<button type="button" id="playZoomSkipBtn" class="btn tiny">继续调整</button>';
  const confirmText = confirm.querySelector<HTMLElement>('.play-zoom-confirm-text')!;
  const lockBtn = confirm.querySelector<HTMLButtonElement>('#playZoomLockBtn')!;
  const skipBtn = confirm.querySelector<HTMLButtonElement>('#playZoomSkipBtn')!;

  // 设置面板入口：解锁后可在下一次进入全屏时继续双击调整。
  let unlockBtn = document.getElementById('playZoomUnlockBtn') as HTMLButtonElement | null;
  if (!unlockBtn) {
    unlockBtn = document.createElement('button');
    unlockBtn.type = 'button';
    unlockBtn.id = 'playZoomUnlockBtn';
    unlockBtn.className = 'btn tiny';
    unlockBtn.textContent = '解锁缩放调整';
    const anchor = document.querySelector('.lane-settings') ?? document.querySelector('.speed-panel') ?? bar;
    anchor.appendChild(unlockBtn);
  }

  // 全屏内的便捷解锁入口：播放中隐藏，避免任何手势改变缩放。
  const adjustBtn = document.createElement('button');
  adjustBtn.type = 'button';
  adjustBtn.id = 'playZoomAdjustBtn';
  adjustBtn.className = 'transport-btn play-zoom-adjust-btn';
  adjustBtn.title = '解锁游玩区域缩放（仅未播放时可用）';
  adjustBtn.setAttribute('aria-label', '解锁游玩区域缩放');
  adjustBtn.textContent = '缩放';
  bar.appendChild(adjustBtn);

  let stored = readStored();
  let index = Math.max(0, PLAY_ZOOM_CONFIG.levels.indexOf(stored.scale));
  if (index < 0) index = 0;
  let locked = stored.locked;
  let lastApplied = '';
  let lastBase = 0;
  let toastTimer = 0;
  let confirmTimer = 0;
  let applying = false;

  const scale = () => PLAY_ZOOM_CONFIG.levels[index];
  const baseScale = (): number => {
    const raw = window.getComputedStyle(root).getPropertyValue('--game-scale').trim();
    const value = Number.parseFloat(raw);
    return Number.isFinite(value) && value > 0 ? value : 1;
  };

  function showToast(text: string): void {
    toast.textContent = text;
    toast.classList.add('is-visible');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.remove('is-visible'), PLAY_ZOOM_CONFIG.toastMs);
  }

  function hideConfirm(): void {
    confirm.classList.remove('is-visible');
    window.clearTimeout(confirmTimer);
  }

  function showConfirm(): void {
    confirmText.textContent = `使用 ${Math.round(scale() * 100)}% 缩放？`;
    confirm.classList.add('is-visible');
    window.clearTimeout(confirmTimer);
    confirmTimer = window.setTimeout(() => confirm.classList.remove('is-visible'), PLAY_ZOOM_CONFIG.confirmMs);
  }

  function syncVisibility(): void {
    const playing = options.isPlaying();
    const visible = fullscreenActive() && !playing && !overlayVisible();
    confirm.classList.toggle('is-allowed', visible);
    surface.classList.toggle('is-active', visible && !locked);
    adjustBtn.style.display = locked && fullscreenActive() && !playing ? '' : 'none';
    adjustBtn.disabled = playing;
    if (!visible) hideConfirm();
  }

  function apply(notify: boolean): void {
    lastBase = baseScale();
    const applied = +(lastBase * scale()).toFixed(4);
    const text = String(applied);
    if (root.style.getPropertyValue('--play-zoom-applied') !== text) {
      root.style.setProperty('--play-zoom-applied', text);
    }
    lastApplied = text;
    // 只做一次几何重算：渲染器缓存的判定线会在 resize 回调里刷新；
    // 游戏未开始，不存在命中链的额外开销。
    if (!applying) {
      applying = true;
      try { window.dispatchEvent(new Event('resize')); } finally { applying = false; }
    }
    options.onScaleChange?.(scale(), applied);
    if (notify && fullscreenActive() && !options.isPlaying()) {
      showToast(`缩放 ${Math.round(scale() * 100)}%`);
      showConfirm();
    }
  }

  function cycle(): number {
    if (locked || !fullscreenActive() || options.isPlaying() || overlayVisible()) return scale();
    index = (index + 1) % PLAY_ZOOM_CONFIG.levels.length;
    apply(true);
    return scale();
  }

  function lock(): void {
    stored = { scale: scale(), locked: true };
    writeStored(stored);
    locked = true;
    hideConfirm();
    showToast(`已锁定 ${Math.round(scale() * 100)}% 缩放`);
    syncVisibility();
  }

  function unlock(): void {
    stored = { scale: scale(), locked: false };
    writeStored(stored);
    locked = false;
    showToast('已解锁 · 进入全屏后双击空白区域调整');
    syncVisibility();
  }

  function onPointerDown(event: PointerEvent): void {
    if (!fullscreenActive() || options.isPlaying()) { lastTap = 0; return; }
    if (overlayVisible()) { lastTap = 0; return; }
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target;
    if (target instanceof Element && target.closest(ROOT_SELECTOR_EXCLUDED)) { lastTap = 0; return; }
    const now = performance.now();
    const tol = PLAY_ZOOM_CONFIG.moveTolerancePx;
    if (lastTap > 0 && now - lastTap <= PLAY_ZOOM_CONFIG.doubleTapMs
      && Math.abs(event.clientX - lastX) <= tol && Math.abs(event.clientY - lastY) <= tol) {
      lastTap = 0;
      cycle();
      return;
    }
    lastTap = now;
    lastX = event.clientX;
    lastY = event.clientY;
  }

  let lastTap = 0;
  let lastX = 0;
  let lastY = 0;

  document.addEventListener('pointerdown', onPointerDown, { passive: true });
  lockBtn.addEventListener('click', lock);
  skipBtn.addEventListener('click', hideConfirm);
  unlockBtn!.addEventListener('click', unlock);
  adjustBtn.addEventListener('click', unlock);

  // 进入 / 退出全屏、窗口尺寸变化：重新读 base scale 并同步一次显示状态。
  const rootObserver = new MutationObserver(() => {
    syncVisibility();
    if (!fullscreenActive()) {
      hideConfirm();
      toast.classList.remove('is-visible');
    }
    const base = baseScale();
    const baseChanged = Math.abs(base - lastBase) > 1e-6;
    const applied = +(base * scale()).toFixed(4);
    const text = String(applied);
    if (root.style.getPropertyValue('--play-zoom-applied') !== text) {
      root.style.setProperty('--play-zoom-applied', text);
      lastApplied = text;
      options.onScaleChange?.(scale(), applied);
    }
    if (baseChanged) {
      lastBase = base;
      // 视口变化后 --game-scale 由全屏脚本改写；等它落定再让渲染器重算几何。
      if (!applying) {
        applying = true;
        try { window.dispatchEvent(new Event('resize')); } finally { applying = false; }
      }
    }
  });
  rootObserver.observe(root, { attributes: true, attributeFilter: ['class', 'style'] });

  // 弹窗 / 结算界面出现时同步隐藏手势层与确认条。
  if (typeof MutationObserver === 'function') {
    const overlayObserver = new MutationObserver(() => syncVisibility());
    document.querySelectorAll<HTMLElement>(
      '.result-overlay, .library-overlay, .calibration-overlay, .generate-overlay, .drop-overlay',
    ).forEach((overlay) => overlayObserver.observe(overlay, {
      attributes: true,
      attributeFilter: ['hidden', 'style'],
    }));
  }

  // 播放开始即视为锁定：不再允许任何档位切换，也不残留确认条。
  if (playBtn && typeof MutationObserver === 'function') {
    new MutationObserver(() => {
      if (options.isPlaying()) {
        if (!locked || stored.scale !== scale()) {
          stored = { scale: scale(), locked: true };
          writeStored(stored);
          locked = true;
        }
        hideConfirm();
        toast.classList.remove('is-visible');
      }
      syncVisibility();
    }).observe(playBtn, { attributes: true, attributeFilter: ['class'] });
  }

  installedApi = {
    config: () => ({
      levels: [...PLAY_ZOOM_CONFIG.levels],
      storageKey: PLAY_ZOOM_CONFIG.storageKey,
      doubleTapMs: PLAY_ZOOM_CONFIG.doubleTapMs,
      moveTolerancePx: PLAY_ZOOM_CONFIG.moveTolerancePx,
      confirmMs: PLAY_ZOOM_CONFIG.confirmMs,
    }),
    state: () => ({
      fullscreen: fullscreenActive(),
      playing: options.isPlaying(),
      scale: scale(),
      index,
      locked,
      applied: Number.parseFloat(lastApplied) || baseScale() * scale(),
      confirmVisible: confirm.classList.contains('is-visible'),
    }),
    cycle,
    lock,
    unlock,
  };

  apply(false);
  syncVisibility();
  return installedApi;
}
