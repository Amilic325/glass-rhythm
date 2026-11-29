/**
 * 云端高物量专项补丁（v70）：只做定点重定向，不覆盖云端既有补丁。
 * - note DOM 预池化 96 + 活动窗口双指针 + 写入去重（替代整谱扫描）
 * - 判定最近 note 二分限窗；粒子/震动限流；音效并发与同槽位合并
 * - judgeY 缓存随 fullscreenchange / CSS-only 全屏 class / resize 失效（v70）
 * - 必须在 hitsound 注入脚本之前执行，让它的 update 包装捕获优化后的实现。
 */
const DENSITY_CSS = `
html.low-fx .backdrop-image{filter:blur(8px) brightness(var(--bg-dim)) saturate(105%)}
html.low-fx .stage.shake{animation:none}
.lanes,.lane{touch-action:none;-webkit-tap-highlight-color:transparent}
`;

interface DensityPerfState {
  highDensity: boolean;
  poolSize: number;
  scanned: number;
  visible: number;
  writes: number;
  poolHits: number;
  particleSkips: number;
  soundMerges: number;
  soundCaps: number;
  audioPatched: boolean;
  judgeInvalidations: number;
}

type CloudNote = {
  time: number; type: string; lane: number; tailTime?: number;
  id: string; color: string; accent?: boolean; result?: string; judged?: boolean;
};

type CloudRenderer = Record<string, unknown> & {
  judgeLine: HTMLElement;
  notes: CloudNote[];
  active: Map<number, HTMLElement>;
  pool: HTMLElement[];
  laneElements: HTMLElement[];
  judged: Uint8Array;
  activeHoldIndices: Map<string, number>;
  tailResolved: Set<string>;
  bonusGiven: Set<string>;
  pressedLanes: boolean[];
  missCursor: number;
  stats: Record<string, number>;
  window: { miss: number };
  approachTime: number;
  holdBarelyMs: number;
  completionBonus: boolean;
  onCompletion?: (note: unknown) => void;
  onResult?: (event: unknown) => void;
  createElement(): HTMLElement;
  clearHoldGeometry(el: HTMLElement): void;
  layoutHold(el: HTMLElement, note: unknown, now: number, speed: number, locked: boolean): void;
  timeToY(time: number, now: number, speed: number): number;
  markJudged(index: number, result: string): void;
  finishElement(el: HTMLElement, grade: string, color: string, index: number): void;
  spawnGrade(grade: string, lane: number, y: number): void;
  spawnCompletion?(lane: number, y: number, color: string): void;
  recordDecision(id: string, lane: number, deltaMs: number, result: string, at: number): void;
  loadChart(notes: unknown[]): void;
  resolveHit?: (lane: number, now: number) => unknown;
  spawnShards?: (...args: unknown[]) => void;
  spawnBurst?: (...args: unknown[]) => void;
};

(() => {
  const win = window as unknown as Record<string, unknown>;
  win.__GR_DENSITY_PERF_VERSION = 70;
  const S: DensityPerfState = {
    highDensity: false, poolSize: 0, scanned: 0, visible: 0,
    writes: 0, poolHits: 0, particleSkips: 0, soundMerges: 0, soundCaps: 0,
    audioPatched: false, judgeInvalidations: 0,
  };
  win.__glassDensityPerfApi = {
    stats: () => ({ ...S }),
    setHighDensity: (enabled: boolean) => { S.highDensity = !!enabled; },
  };

  const NOTE_HEIGHT = 48;
  const EXIT_WINDOW = 0.24;
  const NEAR_WINDOW = 0.08;
  const POOL_SIZE = 96;
  const MAX_PARTICLES = 56;
  const MAX_GROUPS = 14;
  const SOUND_MAX = 10;

  function install(): boolean {
    const api = win.__glassApi as {
      renderer?: CloudRenderer;
      player?: { context: AudioContext; duration?: number };
      getChart?: () => { notes?: unknown[] } | null;
    } | undefined;
    const r = api?.renderer;
    if (!r || !r.judgeLine || !Array.isArray(r.notes)) return false;

    if (!document.getElementById('glass-rhythm-density-style')) {
      const style = document.createElement('style');
      style.id = 'glass-rhythm-density-style';
      style.textContent = DENSITY_CSS;
      document.body.appendChild(style);
    }

    // 判定线几何以轨道容器自身为基准，缓存只在几何变化时失效：
    // 原生全屏、CSS-only 全屏（html.is-game-fullscreen）、转屏与窗口 resize。
    let cachedJudgeY: number | null = null;
    const invalidateJudgeY = () => {
      cachedJudgeY = null;
      S.judgeInvalidations++;
    };
    Object.defineProperty(r, 'judgeY', {
      configurable: true,
      get() {
        if (cachedJudgeY == null) {
          cachedJudgeY = r.judgeLine.offsetTop + r.judgeLine.offsetHeight / 2;
        }
        return cachedJudgeY;
      },
    });
    window.addEventListener('resize', invalidateJudgeY);
    window.addEventListener('orientationchange', () => window.setTimeout(invalidateJudgeY, 120));
    document.addEventListener('fullscreenchange', invalidateJudgeY);
    document.addEventListener('webkitfullscreenchange', invalidateJudgeY);
    // 云端全屏按钮由 CSS class 驱动；CSS-only 模式不会触发 native fullscreenchange。
    if (typeof MutationObserver === 'function') {
      new MutationObserver((records) => {
        if (records.some((record) => record.attributeName === 'class')) invalidateJudgeY();
      }).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    }

    const writeTransform = (el: HTMLElement & { __grY?: number }, y: number) => {
      const rounded = Math.round(y * 10) / 10;
      if (el.__grY === rounded) return;
      el.__grY = rounded;
      el.style.transform = `translate3d(0, ${rounded.toFixed(1)}px, 0)`;
      S.writes++;
    };
    const writeOpacity = (el: HTMLElement & { __grOpacity?: string }, value: string) => {
      if (el.__grOpacity === value) return;
      el.__grOpacity = value;
      el.style.opacity = value;
      S.writes++;
    };
    const setNear = (el: HTMLElement & { __grNear?: boolean }, near: boolean) => {
      if (el.__grNear === near) return;
      el.__grNear = near;
      el.classList.toggle('near', near);
    };

    const prewarm = () => {
      while (r.pool.length < POOL_SIZE) {
        const el = r.createElement();
        el.style.visibility = 'hidden';
        el.style.opacity = '0';
        r.pool.push(el);
      }
      S.poolSize = r.pool.length;
    };
    prewarm();
    const originalLoadChart = r.loadChart;
    r.loadChart = function (...args: unknown[]) {
      const result = originalLoadChart.apply(this, args as never);
      prewarm();
      return result;
    };

    const findFirst = (target: number): number => {
      let lo = 0;
      let hi = r.notes.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (r.notes[mid].time < target) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };

    // 活动窗口：过去 0.24s ~ 未来 max(approachTime, 2.4s)，不再被 tailHorizon 拉回全曲。
    r.update = function (now: number): void {
      if (r.notes.length === 0) return;
      const judgeY = r.judgeY as number;
      const spawnY = -56;
      const hitY = judgeY - NOTE_HEIGHT / 2;
      const span = Math.max(1, hitY - spawnY);
      const speed = span / r.approachTime;
      const from = now - EXIT_WINDOW;
      const to = now + Math.max(r.approachTime, 2.4);
      const candidates: number[] = [];
      const holdingFlags = new Uint8Array(r.notes.length);

      const lo = findFirst(from);
      for (let i = lo; i < r.notes.length; i++) {
        const note = r.notes[i];
        if (note.time > to) break;
        const isHold = note.type === 'hold';
        const holding = isHold && !!r.judged[i] && note.result !== 'MISS' &&
          typeof note.tailTime === 'number' && note.tailTime > now;
        if (r.judged[i] && !holding) continue;
        candidates.push(i);
        if (holding) holdingFlags[i] = 1;
      }
      for (const [id, index] of r.activeHoldIndices) {
        const note = r.notes[index];
        if (!note || note.type !== 'hold' || r.tailResolved.has(id)) continue;
        if (typeof note.tailTime !== 'number' || note.tailTime <= now) continue;
        if (!holdingFlags[index]) {
          candidates.push(index);
          holdingFlags[index] = 1;
        }
      }
      const onScreen = candidates.filter((i) => {
        if (holdingFlags[i]) return true;
        const progress = (r.notes[i].time - now) / r.approachTime;
        return progress <= 1 && progress >= -0.2;
      }).sort((a, b) => Math.abs(r.notes[a].time - now) - Math.abs(r.notes[b].time - now));
      if (onScreen.length > POOL_SIZE) onScreen.length = POOL_SIZE;
      const visible = new Set(onScreen);
      S.scanned = candidates.length;
      S.visible = visible.size;

      for (const i of visible) {
        const note = r.notes[i];
        let element = r.active.get(i);
        if (!element) {
          element = r.pool.pop() ?? r.createElement();
          const cached = element as HTMLElement & { __grY?: number; __grOpacity?: string; __grNear?: boolean };
          cached.__grY = undefined;
          cached.__grOpacity = undefined;
          cached.__grNear = undefined;
          const typeClass = note.type === 'hold' ? ' is-hold' : note.type === 'chord' ? ' is-chord' : '';
          element.className = `note lane-tone-${note.lane}${note.accent ? ' accent' : ''}${typeClass}`;
          element.style.setProperty('--note-color', note.color);
          element.style.setProperty('--note-glow', `${note.color}55`);
          element.dataset.noteId = note.id;
          if (note.type !== 'hold') r.clearHoldGeometry(element);
          element.style.visibility = 'visible';
          const lane = r.laneElements[note.lane];
          if (element.parentElement !== lane) lane.appendChild(element);
          r.active.set(i, element);
          S.poolHits++;
        }
        if (holdingFlags[i] && note.type === 'hold') {
          r.layoutHold(element, note, now, speed, true);
          writeOpacity(element, '0.82');
          setNear(element, false);
          element.classList.add('is-holding');
        } else {
          element.classList.remove('is-holding');
          const delta = note.time - now;
          setNear(element, Math.abs(delta) <= NEAR_WINDOW && !r.judged[i]);
          const progress = delta / r.approachTime;
          if (note.type === 'hold') {
            r.layoutHold(element, note, now, speed, false);
          } else {
            const centerY = r.timeToY(note.time, now, speed);
            writeTransform(element, centerY - NOTE_HEIGHT / 2);
          }
          writeOpacity(element, progress > 1 ? '0.24' : '1');
        }
        if (
          r.completionBonus && note.type === 'hold' && r.judged[i] &&
          note.result !== 'MISS' && !r.bonusGiven.has(note.id) &&
          r.pressedLanes[note.lane] &&
          typeof note.tailTime === 'number' &&
          now >= note.tailTime - r.holdBarelyMs / 1000 &&
          now <= note.tailTime + r.holdBarelyMs / 1000
        ) {
          r.bonusGiven.add(note.id);
          r.spawnCompletion?.(note.lane, judgeY, note.color);
          r.onCompletion?.(note);
        }
      }

      while (r.missCursor < r.notes.length) {
        const index = r.missCursor;
        const note = r.notes[index];
        if (!(note.time < now - r.window.miss)) break;
        r.missCursor++;
        if (r.judged[index]) continue;
        r.markJudged(index, 'MISS');
        r.stats.miss++;
        const element = r.active.get(index);
        if (element) {
          r.active.delete(index);
          r.finishElement(element, 'MISS', note.color, index);
        }
        r.spawnGrade('MISS', note.lane, judgeY);
        r.recordDecision(note.id, note.lane, (now - note.time) * 1000, 'MISS', now);
        r.onResult?.({
          note, noteId: note.id, type: note.type, lane: note.lane,
          delta: note.time - now, deltaMs: (note.time - now) * 1000,
          result: 'miss', grade: 'MISS', decision: 'MISS',
        });
      }

      for (const [id, index] of r.activeHoldIndices) {
        const note = r.notes[index];
        if (!note || note.type !== 'hold' || r.tailResolved.has(id)) {
          r.activeHoldIndices.delete(id);
          continue;
        }
        if (now >= (note.tailTime ?? 0)) r.activeHoldIndices.delete(id);
      }

      for (const [index, element] of r.active) {
        if (visible.has(index)) continue;
        r.active.delete(index);
        writeOpacity(element, '0');
        element.style.visibility = 'hidden';
        writeTransform(element, -200);
        r.clearHoldGeometry(element);
        element.classList.remove('near', 'is-hold', 'is-chord', 'is-holding', 'is-tail-fail');
        delete element.dataset.noteId;
        r.pool.push(element);
      }
    };

    // 最近 note 扫描限定在 miss 窗口内：只把起点前移，判定逻辑仍走原函数。
    const originalResolve = r.resolveHit;
    if (typeof originalResolve === 'function') {
      r.resolveHit = function (lane: number, now: number) {
        const start = Math.max(r.missCursor, findFirst(now - r.window.miss));
        if (start >= r.notes.length || r.notes[start].time > now + r.window.miss) return null;
        return originalResolve.call(this, lane, now);
      };
    }

    // 粒子限流：高物量时最多 56 个粒子 / 14 组，并按命中序号隔次生成。
    let particleTick = 0;
    let activeParticles = 0;
    let activeGroups = 0;
    const wrapParticle = (name: 'spawnShards' | 'spawnBurst') => {
      const original = r[name];
      if (typeof original !== 'function') return;
      r[name] = function (...args: unknown[]) {
        if (activeGroups >= MAX_GROUPS || activeParticles >= MAX_PARTICLES) {
          S.particleSkips++;
          return;
        }
        if (S.highDensity) {
          particleTick++;
          if (particleTick % 2 === 0) { S.particleSkips++; return; }
          if (name === 'spawnShards') args[3] = 'PERFECT';
          if (name === 'spawnBurst') args[4] = 'PERFECT';
        }
        activeGroups++;
        activeParticles += name === 'spawnShards' ? 6 : 4;
        window.setTimeout(() => {
          activeGroups = Math.max(0, activeGroups - 1);
          activeParticles = Math.max(0, activeParticles - (name === 'spawnShards' ? 6 : 4));
        }, 540);
        return original.apply(this, args as never);
      };
    };
    wrapParticle('spawnShards');
    wrapParticle('spawnBurst');

    // 高物量判定：只做视觉/音效限流，不改写谱面与判定窗口。
    window.setInterval(() => {
      const chart = api?.getChart?.();
      const notes = chart?.notes?.length ?? 0;
      const duration = api?.player?.duration ?? 0;
      S.highDensity = notes >= 120 || (duration > 0 && notes / duration >= 2.2);
    }, 500);

    return true;
  }

  // 音效补丁需要等待后加载的 hitsound 模块暴露 manager。
  let audioPatched = false;
  function patchAudio(): boolean {
    if (audioPatched) return true;
    const soundApi = win.__glassHitSoundApi as { manager?: {
      context: AudioContext;
      activeTotal: number;
      skippedByPolyphony: number;
      playHitSound: (...args: unknown[]) => void;
      startVoice?: (...args: unknown[]) => void;
    } } | undefined;
    const manager = soundApi?.manager;
    if (!manager || typeof manager.playHitSound !== 'function') return false;
    audioPatched = true;
    S.audioPatched = true;
    // 诊断快照同步到新的 8/10 并发预算，避免探针仍按旧的 12/16 判定。
    const originalStatus = (manager as unknown as { getMixStatus?: () => Record<string, unknown> })
      .getMixStatus?.bind(manager);
    if (originalStatus) {
      (manager as unknown as { getMixStatus: () => Record<string, unknown> }).getMixStatus = () => {
        const snapshot = originalStatus() as { polyphony?: Record<string, unknown> };
        return {
          ...snapshot,
          polyphony: { ...(snapshot.polyphony ?? {}), soft: 8, max: SOUND_MAX },
        };
      };
    }
    const lastAt: Record<string, number> = {};
    const originalPlay = manager.playHitSound.bind(manager);
    manager.playHitSound = (...args: unknown[]) => {
      const slot = String(args[1] ?? 'tap');
      const at = manager.context.currentTime;
      const playing = !!(win.__glassApi as { player?: { isPlaying?: boolean } } | undefined)
        ?.player?.isPlaying;
      if (S.highDensity && playing && lastAt[slot] !== undefined && at - lastAt[slot] < 0.02) {
        S.soundMerges++;
        return;
      }
      lastAt[slot] = at;
      originalPlay(...args);
    };
    const originalStart = manager.startVoice;
    if (typeof originalStart === 'function') {
        manager.startVoice = function (...args: unknown[]) {
          if (manager.activeTotal >= 8 && manager.activeTotal < SOUND_MAX) {
            const counter = manager as unknown as { degradedByPolyphony?: number };
            counter.degradedByPolyphony = (counter.degradedByPolyphony ?? 0) + 1;
          }
          if (manager.activeTotal >= SOUND_MAX) {
          manager.skippedByPolyphony++;
          S.soundCaps++;
          (args[1] as AudioScheduledSourceNode | undefined)?.disconnect();
          (args[2] as AudioNode | undefined)?.disconnect();
          (args[3] as AudioNode | undefined)?.disconnect();
          return;
        }
        return originalStart.apply(this, args as never);
      };
    }
    return true;
  }

  // 基础模块为 defer 执行；本脚本同为 module，正常已就绪，仍保留短轮询兜底。
  if (!install()) {
    let ticks = 0;
    const timer = window.setInterval(() => {
      if (install() || ++ticks > 200) window.clearInterval(timer);
    }, 30);
  }
  let audioTicks = 0;
  const audioTimer = window.setInterval(() => {
    if (patchAudio() || ++audioTicks > 300) window.clearInterval(audioTimer);
  }, 30);
})();
