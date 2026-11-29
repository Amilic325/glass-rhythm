/**
 * 云端 standalone 的自定义打击音效增量补丁。
 * 不改判定 / 谱面 / Combo 逻辑：只在 renderer.onResult / update / onTailResult 上挂音效播放。
 */
import {
  HitSoundManager,
  type HitNoteKind,
  type HitResultKind,
} from '../src/hitSounds';
import { mountHitSoundUI } from '../src/hitSoundsUI';
import { SoundStore } from '../src/soundStore';

type LooseWindow = Window & Record<string, any>;
const w = window as LooseWindow;
const VERSION = 64;

const CSS = `
.hitsound-settings{padding:12px 14px;border:1px solid rgba(160,200,255,.16);border-left:2px solid var(--cyan);font-family:"SFMono-Regular",Consolas,"Liberation Mono",Menlo,monospace;background:rgba(255,255,255,var(--glass-bg-alpha));backdrop-filter:blur(var(--glass-blur)) saturate(140%);-webkit-backdrop-filter:blur(var(--glass-blur)) saturate(140%)}
.hitsound-settings-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
.hitsound-settings-title{display:inline-flex;align-items:center;gap:10px;font-size:11px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:rgba(232,246,255,.92)}
.hitsound-status{font-size:10px;font-weight:400;letter-spacing:.04em;color:rgba(190,220,245,.72);border:1px dashed rgba(160,200,255,.32);padding:2px 6px;text-transform:none}
.hitsound-body{margin-top:10px;padding-top:10px;border-top:1px dashed rgba(160,200,255,.22)}
.hitsound-global{display:flex;align-items:center;flex-wrap:wrap;gap:10px 18px;padding-bottom:8px}
.hitsound-global-row{display:grid;grid-template-columns:auto minmax(110px,180px) 44px;align-items:center;gap:8px;font-size:10px;letter-spacing:.06em;color:rgba(214,236,250,.82)}
.hitsound-global-row input[type="range"]{width:100%}
.hitsound-global-row output{text-align:right;font-variant-numeric:tabular-nums;color:var(--cyan)}
.hitsound-slots{display:grid;gap:4px}
.hitsound-row{display:grid;grid-template-columns:96px minmax(110px,1fr) auto auto auto minmax(180px,240px);align-items:center;gap:8px;padding:6px 2px;border-bottom:1px solid rgba(160,200,255,.1)}
.hitsound-row[data-custom="true"]{border-left:2px solid var(--cyan);padding-left:8px}
.hitsound-name{font-size:11px;letter-spacing:.06em;color:rgba(232,246,255,.9)}
.hitsound-state{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;color:rgba(184,212,234,.68)}
.hitsound-state[data-custom="true"]{color:var(--cyan)}
.hitsound-gain{display:grid;grid-template-columns:auto minmax(80px,1fr) 42px;align-items:center;gap:6px;font-size:10px;color:rgba(184,212,234,.72)}
.hitsound-gain input[type="range"]{width:100%}
.hitsound-gain output{text-align:right;font-variant-numeric:tabular-nums}
.hitsound-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:8px}
.hitsound-note{font-size:10px;line-height:1.5;color:rgba(184,212,234,.62)}
.hitsound-toast-stack{position:fixed;right:16px;bottom:16px;z-index:80;display:grid;gap:6px;max-width:min(360px,calc(100vw - 32px));pointer-events:none}
.hitsound-toast{padding:8px 12px;background:rgba(10,20,38,.94);border:1px solid rgba(160,200,255,.2);border-left:2px solid var(--cyan);color:#dcecff;font:11px/1.45 "SFMono-Regular",Consolas,"Liberation Mono",Menlo,monospace;box-shadow:0 6px 18px rgba(3,10,24,.36);animation:hitsound-toast-in 160ms ease-out}
.hitsound-toast.is-ok{border-left-color:var(--lime)}
.hitsound-toast.is-warn{border-left-color:var(--amber)}
.hitsound-toast.is-error{border-left-color:#ff809e}
.hitsound-toast.is-leaving{opacity:0;transform:translateY(4px);transition:opacity .3s ease,transform .3s ease}
@keyframes hitsound-toast-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
@media (max-width:720px){.hitsound-row{grid-template-columns:minmax(0,1fr) auto auto auto;gap:6px}.hitsound-name{grid-column:1}.hitsound-state{grid-column:1;grid-row:2}.hitsound-gain{grid-column:1/-1;grid-row:3}.hitsound-toast-stack{right:10px;bottom:10px}}
html.low-fx .hitsound-toast{animation:none;box-shadow:none}
`;

function injectStyle(): void {
  if (document.getElementById('glass-rhythm-hitsound-style')) return;
  const style = document.createElement('style');
  style.id = 'glass-rhythm-hitsound-style';
  style.textContent = CSS;
  // 云端注入样式都在 body，追加到 head 会被覆盖。
  document.body.appendChild(style);
}

function injectUiMarkup(): void {
  if (document.getElementById('hitSoundSettings')) return;
  const section = document.createElement('section');
  section.className = 'hitsound-settings';
  section.id = 'hitSoundSettings';
  section.setAttribute('aria-labelledby', 'hitSoundTitle');
  section.innerHTML = `
    <div class="hitsound-settings-head">
      <span class="hitsound-settings-title" id="hitSoundTitle">打击音效
        <span class="hitsound-status" id="hitSoundStatus">全部默认</span>
      </span>
      <button class="btn tiny" id="hitSoundToggle" type="button" aria-expanded="false" aria-controls="hitSoundBody">展开</button>
    </div>
    <div class="hitsound-body" id="hitSoundBody" hidden>
      <div class="hitsound-global">
        <label class="hitsound-global-row" for="hitSoundVolume">
          <span>音效音量</span>
          <input id="hitSoundVolume" type="range" min="0" max="100" value="90" aria-label="打击音效全局音量，0 到 100" />
          <output id="hitSoundVolumeValue" for="hitSoundVolume">90%</output>
        </label>
        <label class="check" title="关闭时所有音效统一裁到 120ms；开启后只做淡出">
          <input id="hitSoundKeepRaw" type="checkbox" /> 保留原始长度
        </label>
        <label class="check" title="默认关闭：Hold 只在头部响一次；开启后 tick / tail 仅在导入自定义音效时播放">
          <input id="hitSoundHoldContinuous" type="checkbox" /> Hold 持续音效
        </label>
      </div>
      <div class="hitsound-slots" id="hitSoundSlots"></div>
      <div class="hitsound-actions" role="group" aria-label="打击音效批量操作">
        <button class="btn tiny" id="hitSoundRestoreAll" type="button">一键恢复全部默认</button>
        <button class="btn tiny" id="hitSoundClearAll" type="button">清空所有自定义音效</button>
        <span class="hitsound-note">音频仅存本机浏览器 IndexedDB · 不上传 · Tap 默认音为本地资源，失败时回退合成音</span>
      </div>
    </div>`;
  const footer = document.querySelector('.controls');
  if (footer?.parentNode) footer.parentNode.insertBefore(section, footer);
  else document.querySelector('.glass-panel')?.appendChild(section);
  if (!document.getElementById('toastStack')) {
    const stack = document.createElement('div');
    stack.id = 'toastStack';
    stack.className = 'hitsound-toast-stack';
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }
}

function normalizeResult(grade: unknown): HitResultKind {
  const value = String(grade ?? '').toUpperCase();
  if (value === 'PERFECT') return 'perfect';
  if (value === 'GREAT') return 'great';
  if (value === 'GOOD') return 'good';
  return 'miss';
}

function noteTypeOf(result: any): HitNoteKind {
  const type = result?.note?.type ?? result?.type;
  if (type === 'hold') return 'hold_head';
  if (type === 'chord') return 'chord';
  return 'tap';
}

/**
 * 云端定点混音层：不改动基础播放器结构，只接管它已暴露的 gain / analyser。
 * 音乐和打击音各自独立 GainNode，最后可选经过移动端总压缩器汇入 destination。
 */
function installMixLayer(player: any, manager: any): void {
  if (!player?.context || !player?.gain || !player?.analyser || player.__grMixV64) return;
  const ctx = player.context as AudioContext;
  const mobile = (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) ||
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  const musicGain = player.gain as GainNode;
  const musicAnalyser = player.analyser as AnalyserNode;
  const bus = manager.destination as GainNode;

  const lowpass = ctx.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.frequency.value = 7500;
  lowpass.Q.value = 0.4;
  const highpass = ctx.createBiquadFilter();
  highpass.type = 'highpass';
  highpass.frequency.value = 100;
  highpass.Q.value = 0.5;
  const sfxGain = ctx.createGain();
  const sfxAnalyser = ctx.createAnalyser();
  sfxAnalyser.fftSize = 2048;
  const compressor = mobile ? ctx.createDynamicsCompressor() : null;
  if (compressor) {
    compressor.threshold.value = -12;
    compressor.knee.value = 6;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.003;
    compressor.release.value = 0.12;
    compressor.connect(ctx.destination);
  }
  const out: AudioNode = compressor ?? ctx.destination;
  musicGain.disconnect();
  musicGain.connect(lowpass);
  lowpass.connect(musicAnalyser);
  musicAnalyser.connect(out);
  bus.disconnect();
  bus.connect(highpass);
  highpass.connect(sfxGain);
  sfxGain.connect(sfxAnalyser);
  sfxAnalyser.connect(out);

  const db = (value: number) => Math.pow(10, value / 20);
  const MUSIC = 0.45 * db(mobile ? -3 : 0);
  const SFX = 0.9 * db(mobile ? -2 : 0);
  const DUCK_DB = 2.2;
  const ATTACK = 0.04;
  const RELEASE = 0.1;
  let userVolume = 1;
  let duck = { base: MUSIC, target: MUSIC, start: 0, attackEnd: 0, releaseEnd: 0 };

  const levelAt = (time: number) => {
    if (time >= duck.releaseEnd) return duck.base;
    if (time < duck.start) return duck.base;
    if (time <= duck.attackEnd) {
      const ratio = (time - duck.start) / Math.max(1e-6, duck.attackEnd - duck.start);
      return duck.base + (duck.target - duck.base) * ratio;
    }
    const ratio = (time - duck.attackEnd) / Math.max(1e-6, duck.releaseEnd - duck.attackEnd);
    return duck.target + (duck.base - duck.target) * ratio;
  };
  const applyBase = () => {
    duck = { base: MUSIC * userVolume, target: MUSIC * userVolume, start: 0, attackEnd: 0, releaseEnd: 0 };
    musicGain.gain.cancelScheduledValues(ctx.currentTime);
    musicGain.gain.setTargetAtTime(duck.base, ctx.currentTime, 0.01);
  };
  musicGain.gain.value = MUSIC;
  sfxGain.gain.value = SFX;
  duck.base = MUSIC;
  duck.target = MUSIC;

  player.duckMusic = () => {
    const now = ctx.currentTime;
    const current = levelAt(now);
    const target = Math.min(current, duck.base * db(-DUCK_DB));
    const attackEnd = now + ATTACK;
    const releaseEnd = attackEnd + RELEASE;
    musicGain.gain.cancelScheduledValues(now);
    musicGain.gain.setValueAtTime(current, now);
    musicGain.gain.linearRampToValueAtTime(target, attackEnd);
    musicGain.gain.linearRampToValueAtTime(duck.base, releaseEnd);
    duck = { base: duck.base, target, start: now, attackEnd, releaseEnd };
  };
  player.setVolume = (value: number) => {
    const n = Number(value);
    userVolume = Number.isFinite(n) ? Math.max(0, Math.min(1.25, n / 0.8)) : 1;
    applyBase();
  };
  const originalResume = player.resume?.bind(player);
  player.resume = async () => {
    try {
      const ok = originalResume ? await originalResume() : ctx.state === 'running';
      if (!ok) console.warn('[HITSOUND] AudioContext resume 未成功，请再次点击或触摸页面');
      return ok;
    } catch (error) {
      console.warn('[HITSOUND] AudioContext resume 失败，请再次点击或触摸页面：', error);
      return false;
    }
  };
  const peak = (analyser: AnalyserNode) => {
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    let value = 0;
    for (let i = 0; i < data.length; i++) value = Math.max(value, Math.abs(data[i]));
    return value;
  };
  player.getMixNodes = () => ({ musicGain, sfxGain, musicAnalyser, sfxAnalyser, compressor });
  player.getMixSnapshot = () => {
    const musicPeak = peak(musicAnalyser);
    const sfxPeak = peak(sfxAnalyser);
    return {
      state: ctx.state, mobile,
      musicGain: Number(musicGain.gain.value.toFixed(4)),
      musicBaseGain: Number(duck.base.toFixed(4)),
      sfxGain: Number(sfxGain.gain.value.toFixed(4)),
      musicLowpassHz: lowpass.frequency.value,
      sfxHighpassHz: highpass.frequency.value,
      duckDb: DUCK_DB, duckAttackMs: ATTACK * 1000, duckReleaseMs: RELEASE * 1000,
      compressor: compressor ? { threshold: compressor.threshold.value, ratio: compressor.ratio.value } : null,
      connected: { musicToAnalyser: true, sfxToAnalyser: true, finalToDestination: true },
      peaks: {
        music: Number(musicPeak.toFixed(4)), sfx: Number(sfxPeak.toFixed(4)),
        deltaDb: musicPeak > 0 && sfxPeak > 0
          ? Number((20 * Math.log10(sfxPeak / musicPeak)).toFixed(2)) : null,
      },
      polyphony: {
        active: manager.getStats?.().activeTotal ?? 0,
        max: manager.getStats?.().polyphony?.max ?? 16,
        soft: manager.getStats?.().polyphony?.soft ?? 12,
        degraded: manager.getStats?.().degradedByPolyphony ?? 0,
      },
    };
  };
  player.__grMixV64 = true;

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void player.resume();
  });
  window.addEventListener('touchstart', () => { void player.resume(); }, { passive: true });
}

function boot(): boolean {
  const api = w.__glassApi;
  const player = api?.player;
  const renderer = api?.renderer;
  if (!player?.context || !renderer || !document.querySelector('.controls')) return false;
  if (w.__glassHitSoundApi) return true;

  injectStyle();
  injectUiMarkup();
  const bus = player.context.createGain();
  bus.gain.value = 1;
  bus.connect(player.context.destination);
  const manager = new HitSoundManager(player.context, bus, new SoundStore());
  installMixLayer(player, manager);
  const ui = mountHitSoundUI(manager);
  void manager.init().then(() => ui.refresh());

  let lastNoteType: HitNoteKind = 'tap';
  let lastNow = 0;
  const activeHolds = new Map<string, { nextAt: number; tailTime: number; interval: number }>();

  const origResult = renderer.onResult;
  renderer.onResult = function (result: any) {
    lastNoteType = noteTypeOf(result);
    // 云端性能补丁也会接管 player.playHitSound；判定事件内先静音它，
    // 再由本模块统一发给槽位管理器，保证一次命中只出一声且使用新默认音。
    const previousPlay = player.playHitSound;
    player.playHitSound = () => undefined;
    let out: unknown;
    try {
      out = origResult ? origResult.apply(this, arguments as any) : undefined;
    } finally {
      player.playHitSound = previousPlay;
    }
    try {
      if (result && result.result !== 'miss') {
        // 命中瞬间闪避背景音乐，取当前最小值，不随连击叠加。
        if (typeof player.duckMusic === 'function') player.duckMusic();
        manager.playHitSound(normalizeResult(result.result), lastNoteType);
      } else if (result?.result === 'miss' && manager.hasCustomSounds()) {
        manager.playHitSound('miss', lastNoteType);
      }
      if (result && result.result !== 'miss' && result.note?.type === 'hold') {
        const interval = Number(document.getElementById('comboTickRange')?.getAttribute('value')) ||
          Number((document.getElementById('comboTickRange') as HTMLInputElement | null)?.value) || 1;
        const start = Number(result.note.time ?? 0) - Number(result.delta ?? 0);
        const id = String(result.noteId ?? result.note.id);
        activeHolds.set(id, {
          nextAt: start + interval,
          tailTime: Number(result.note.tailTime ?? start),
          interval,
        });
      }
    } catch (error) {
      console.error('[HITSOUND] 判定扩展失败：', error);
    }
    return out;
  };

  const origCompletion = player.playCompletionSound;
  player.playCompletionSound = function () {
    if (manager.hasCustomSounds()) return;
    return origCompletion ? origCompletion.apply(this, arguments as any) : undefined;
  };

  const origTail = renderer.onTailResult;
  renderer.onTailResult = function (event: any) {
    const out = origTail ? origTail.apply(this, arguments as any) : undefined;
    try {
      if (event?.note?.id) activeHolds.delete(String(event.note.id));
      // 尾判默认不发声；仅开启持续音效且尾判成功时按槽位策略播放。
      if (manager.getHoldContinuous() && event?.outcome === 'HIT') {
        manager.playHitSound('perfect', 'hold_tail');
      }
    } catch (error) {
      console.error('[HITSOUND] 尾判音效扩展失败：', error);
    }
    return out;
  };

  const origUpdate = renderer.update;
  renderer.update = function (now: number) {
    const out = origUpdate ? origUpdate.apply(this, arguments as any) : undefined;
    try {
      if (!Number.isFinite(now)) return out;
      if (now < lastNow - 0.25) activeHolds.clear();
      lastNow = now;
      for (const [id, hold] of activeHolds) {
        if (now < hold.nextAt) continue;
        if (now >= hold.tailTime) {
          activeHolds.delete(id);
          continue;
        }
        const ticks = Math.floor((now - hold.nextAt) / hold.interval + 1e-9) + 1;
        hold.nextAt += ticks * hold.interval;
        // 掉帧补计只发一次音效，和本地版保持一致；默认关闭持续音效时静音。
        if (manager.getHoldContinuous()) manager.playHitSound('perfect', 'hold_tick');
      }
    } catch (error) {
      console.error('[HITSOUND] Hold tick 扩展失败：', error);
    }
    return out;
  };

  w.__glassHitSoundApi = {
    manager,
    store: manager.store,
    player,
    refreshUi: () => ui.refresh(),
    toggleUi: (open?: boolean) => ui.toggle(open),
    setDebugLogging: (enabled: boolean) => manager.setDebugLogging(enabled),
    getTrace: () => manager.getTrace(),
    setDiagnosticTone: (enabled: boolean) => manager.setDiagnosticTone(enabled),
    getMixStatus: () => manager.getMixStatus(),
    /** 诊断入口：驱动 renderer.update 的 Hold tick，不参与游戏主循环 */
    tickHold: (now: number) => renderer.update(now),
    activeHolds,
    get version() { return VERSION; },
  };
  w.__GR_HITSOUND_VERSION = VERSION;
  return true;
}

let tries = 0;
const timer = w.setInterval(() => {
  tries++;
  if (boot() || tries > 300) w.clearInterval(timer);
}, 30);
