/**
 * 云端移动端性能补丁：只在既有页面结构上做定点降级。
 * - CSS：移动端 / 低特效渲染降级，touch-action
 * - 频段响应降频、音效并发与断连、rAF 隐藏暂停、时间文本节流
 * - 粒子数量降级、低特效开关（rhythm.perfLowFx）
 * 不改写生成器、判定窗口、谱面格式或渲染架构。
 */
const PERF_CSS = `
.stage,.lanes,.lane{touch-action:none}
@media (max-width:720px){
  .backdrop-image{filter:blur(16px) brightness(var(--bg-dim)) saturate(112%)}
  .note{backdrop-filter:none;-webkit-backdrop-filter:none;box-shadow:inset 0 1px 0 rgba(255,255,255,.9),0 4px 12px rgba(3,10,24,.3)}
  .note.near{box-shadow:inset 0 1px 0 rgba(255,255,255,1),0 0 14px var(--note-glow)}
  .note::before,.note-core,.note-shine{filter:none}
  .shard,.burst i{box-shadow:0 0 6px var(--note-color)}
  .debug-panel{backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px)}
}
@media (hover:none){.btn:hover,.generate-option:hover{transform:none}}
html.low-fx .backdrop-image{filter:blur(8px) brightness(var(--bg-dim)) saturate(105%)}
html.low-fx .note,html.low-fx .note.near{backdrop-filter:none;-webkit-backdrop-filter:none;transition:none;box-shadow:inset 0 1px 0 rgba(255,255,255,.85),0 2px 8px rgba(3,10,24,.26)}
html.low-fx .note::before,html.low-fx .note-core,html.low-fx .note-shine,html.low-fx .chord-mark,html.low-fx .hold-head-arrow{filter:none;text-shadow:none}
html.low-fx .shard,html.low-fx .burst i,html.low-fx .completion-ring{box-shadow:none}
html.low-fx .glass-panel,html.low-fx .debug-panel,html.low-fx .gr-dialog,html.low-fx .result-overlay,html.low-fx .library-overlay{backdrop-filter:none;-webkit-backdrop-filter:none;background:rgba(10,20,38,.9)}
html.low-fx .stage.shake{animation:none}
.gr-perf-toggle{display:inline-flex;align-items:center;gap:5px;cursor:pointer;white-space:nowrap}
`;

export {};

const KEY = 'rhythm.perfLowFx';
type Api = {
  renderer: any;
  player: any;
  getChart?: () => any;
};
declare global {
  interface Window {
    __glassApi?: Api;
    __glassPerfApi?: { setLowFx: (v: boolean) => void; getLowFx: () => boolean; stats: () => any };
    __GR_PERF_VERSION?: number;
  }
}

const style = document.createElement('style');
style.id = 'glass-rhythm-perf-style';
style.textContent = PERF_CSS;
document.head.appendChild(style);

function defaultLowFx(): boolean {
  const coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  const cores = navigator.hardwareConcurrency || 8;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory || 8;
  return coarse && (cores <= 6 || memory <= 4);
}
function readLowFx(): boolean {
  try {
    const raw = localStorage.getItem(KEY);
    return raw == null ? defaultLowFx() : raw === '1';
  } catch {
    return defaultLowFx();
  }
}
function writeLowFx(v: boolean): void {
  try { localStorage.setItem(KEY, v ? '1' : '0'); } catch { /* ignore */ }
}

let lowFx = readLowFx();
let toggle: HTMLInputElement | null = null;
const perfStats = {
  fftReads: 0, voicesCreated: 0, voicesSkipped: 0, shardsReduced: 0, visibilityPauses: 0,
};

/** 启用开关 UI：挂到“封面呼吸 / 调试”所在面板，不新建布局结构。 */
function mountToggle(): void {
  if (toggle || !document.body) return;
  const anchor = document.getElementById('coverBreath') || document.getElementById('debugToggle');
  if (!anchor) return;
  const label = anchor.closest('label');
  const parent = label && label.parentNode;
  if (!parent) return;
  const wrap = document.createElement('label');
  wrap.className = 'check gr-perf-toggle';
  wrap.title = '移动端默认开启：关闭背景频段响应与实时模糊，减少粒子和阴影';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = 'perfLowFx';
  input.checked = lowFx;
  wrap.appendChild(input);
  wrap.appendChild(document.createTextNode(' 低特效'));
  parent.insertBefore(wrap, document.getElementById('debugToggle') ? label.nextSibling : label);
  toggle = input;
  input.addEventListener('change', () => {
    lowFx = input.checked;
    writeLowFx(lowFx);
    applyLowFx();
  });
}

function applyLowFx(): boolean {
  document.documentElement.classList.toggle('low-fx', lowFx);
  if (toggle) toggle.checked = lowFx;
  return lowFx;
}

/** 音效：常驻 sfxGain + 并发上限 + ended 断连，避免 WebAudio 节点堆积。 */
let sfxGain: GainNode | null = null;
let activeVoices = 0;
const MAX_VOICES = 8;
function voice(ctx: AudioContext, osc: OscillatorNode, env: GainNode, stopAt: number): void {
  if (activeVoices >= MAX_VOICES) { perfStats.voicesSkipped++; return; }
  perfStats.voicesCreated++;
  activeVoices++;
  if (!sfxGain) {
    sfxGain = ctx.createGain();
    sfxGain.gain.value = 1;
    sfxGain.connect(ctx.destination);
  }
  osc.connect(env);
  env.connect(sfxGain);
  osc.onended = () => {
    try { osc.disconnect(); env.disconnect(); } catch { /* ignore */ }
    activeVoices = Math.max(0, activeVoices - 1);
  };
  osc.start();
  osc.stop(stopAt);
}

function patchAudio(player: any): void {
  const ctx = player && player.context;
  if (!ctx) return;
  player.playHitSound = function (grade: string) {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    const strong = grade === 'PERFECT';
    const medium = grade === 'GREAT';
    osc.type = strong ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(strong ? 1180 : medium ? 960 : 780, now);
    osc.frequency.exponentialRampToValueAtTime(strong ? 720 : medium ? 620 : 520, now + 0.06);
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(strong ? 0.2 : medium ? 0.16 : 0.12, now + 0.004);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.09);
    voice(ctx, osc, env, now + 0.1);
  };
  player.playCompletionSound = function () {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1320, now);
    osc.frequency.exponentialRampToValueAtTime(990, now + 0.05);
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.07, now + 0.008);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.07);
    voice(ctx, osc, env, now + 0.08);
  };

  const originalEnergy = player.lowFrequencyEnergy && player.lowFrequencyEnergy.bind(player);
  if (!originalEnergy) return;
  let cached = 0;
  let last = 0;
  player.lowFrequencyEnergy = function () {
    const t = performance.now();
    const interval = lowFx ? 100 : 30;
    if (t - last < interval) return cached;
    last = t;
    perfStats.fftReads++;
    cached = originalEnergy();
    return lowFx ? cached * 0.5 : cached;
  };
}

/** 粒子：低特效下把高粒子等级映射到低等级，只影响 DOM 特效数量。 */
function patchParticles(renderer: any): void {
  for (const name of ['spawnShards', 'spawnBurst']) {
    const fn = renderer && renderer[name];
    if (typeof fn !== 'function') continue;
    renderer[name] = function (...args: any[]) {
      if (lowFx) {
        perfStats.shardsReduced++;
        if (name === 'spawnShards') args[3] = 'GOOD';
        else args[4] = 'GOOD';
      }
      return fn.apply(this, args);
    };
  }
}

/** 隐藏页面时停掉 rAF 调度，恢复时补发；避免后台空转。 */
function patchVisibility(): void {
  const original = window.requestAnimationFrame.bind(window);
  const pending: FrameRequestCallback[] = [];
  window.requestAnimationFrame = function (cb: FrameRequestCallback) {
    if (document.hidden) { pending.push(cb); return 0; }
    return original(cb);
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && pending.length) {
      perfStats.visibilityPauses++;
      const list = pending.splice(0);
      for (const cb of list) original(cb);
    }
  });
}

/** 时间文本只在内容变化时写 DOM（通常 1 秒 1 次，而非每帧）。 */
function patchTimeReadout(): void {
  const el = document.getElementById('timeReadout');
  if (!el) return;
  const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'textContent');
  if (!desc || !desc.set || !desc.get) return;
  let value = desc.get.call(el) as string;
  Object.defineProperty(el, 'textContent', {
    configurable: true,
    get() { return value; },
    set(next: string) {
      const s = String(next);
      if (s === value) return;
      value = s;
      desc.set!.call(el, s);
    },
  });
}

function boot(): boolean {
  const api = window.__glassApi;
  if (!api || !api.renderer || !api.player) return false;
  applyLowFx();
  mountToggle();
  patchAudio(api.player);
  patchParticles(api.renderer);
  patchVisibility();
  patchTimeReadout();
  window.__glassPerfApi = {
    setLowFx(v: boolean) { lowFx = !!v; writeLowFx(lowFx); applyLowFx(); },
    getLowFx() { return lowFx; },
    stats() { return { lowFx, ...perfStats, activeVoices }; },
  };
  window.__GR_PERF_VERSION = 48;
  return true;
}

let tries = 0;
const timer = window.setInterval(() => {
  tries++;
  if (boot() || tries > 200) window.clearInterval(timer);
}, 30);
