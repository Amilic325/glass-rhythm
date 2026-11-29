/**
 * 云端增量补丁：在已有 no-tail / with-tail 双模式之上追加 allow-release。
 * 不替换云端主 bundle；只包装 renderer / combo / result / 生成器 / 设置面板。
 */
(() => {
const w = window as unknown as Record<string, any>;
const api = w.__glassApi;
if (api && api.renderer) {
  const renderer = api.renderer as any;
  const combo = api.combo as any;
  const result = api.result as any;
  const rProto = Object.getPrototypeOf(renderer);
  const cProto = combo ? Object.getPrototypeOf(combo) : null;
  const resProto = result ? Object.getPrototypeOf(result) : null;

  const normalize = (v: unknown): string => {
    if (v === 'with-tail' || v === 'full') return 'with-tail';
    if (v === 'allow-release') return 'allow-release';
    return 'no-tail';
  };
  const clampWindow = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(120, Math.max(40, Math.round(n))) : 80;
  };
  let holdMode = normalize(w.localStorage?.getItem('rhythm.holdMode') ?? 'no-tail');
  let tailWindowMs = clampWindow(w.localStorage?.getItem('rhythm.tailWindowMs') ?? 80);
  const autoHeld = new Set<number>();
  const allowHoldIndex = new Map<string, number>();
  let settlingAllow = false;

  /* ---------- renderer：三态入口，内部继续复用云端 full 枚举 ---------- */
  const origSetTailMode = rProto.setTailMode;
  rProto.setTailMode = function (mode: unknown) {
    holdMode = normalize(mode);
    this.holdMode = holdMode;
    const internal = holdMode === 'allow-release' ? 'with-tail' : holdMode;
    const out = origSetTailMode ? origSetTailMode.call(this, internal) : undefined;
    this.holdMode = holdMode;
    return out;
  };

  rProto.isHoldHeld = function (id: string): boolean {
    if (holdMode !== 'allow-release') return true;
    const index = this.activeHoldIndices?.get?.(id);
    if (index == null) return false;
    const note = this.notes?.[index];
    if (!note || note.type !== 'hold') return false;
    return autoHeld.has(note.lane) || this.pressedLanes?.[note.lane] === true;
  };

  /** Auto Play 专用入口：维持按住位到 tailTime，不写输入缓冲。 */
  rProto.autoHit = function (lane: number, musicTime: number) {
    const hit = rProto.resolveHit
      ? rProto.resolveHit.call(this, lane, musicTime - this.judgeOffsetMs / 1000)
      : null;
    if (hit && hit.type === 'hold' && holdMode === 'allow-release') autoHeld.add(lane);
    return hit;
  };
  rProto.autoRelease = function (lane: number) {
    if (holdMode !== 'allow-release') {
      const origRelease = rProto.release;
      return origRelease ? origRelease.call(this, lane, 0) : undefined;
    }
    // 系统维持到尾部；由 update() 统一结算，不模拟中途松手。
    return undefined;
  };

  const origRelease = rProto.release;
  rProto.release = function (lane: number, now: number) {
    if (holdMode !== 'allow-release') return origRelease ? origRelease.call(this, lane, now) : undefined;
    if (lane >= 0 && lane < (this.laneElements?.length ?? 0)) this.pressedLanes[lane] = false;
    return undefined;
  };

  const origSettleTail = rProto.settleTail;
  rProto.settleTail = function (...args: any[]) {
    settlingAllow = holdMode === 'allow-release';
    try {
      return origSettleTail ? origSettleTail.apply(this, args) : undefined;
    } finally {
      settlingAllow = false;
    }
  };
  const origOnResult = renderer.onResult;
  renderer.onResult = function (result: any) {
    if (holdMode === 'allow-release' && result?.note?.type === 'hold' && result.result !== 'miss') {
      const index = renderer.notes?.findIndex?.((note: any) => note.id === result.noteId) ?? -1;
      if (index >= 0) allowHoldIndex.set(result.noteId, index);
    }
    return origOnResult ? origOnResult.call(this, result) : undefined;
  };
  const origOnTailResult = renderer.onTailResult;
  renderer.onTailResult = function (event: any) {
    const forwarded = settlingAllow && event
      ? { ...event, mode: 'allow-release' }
      : event;
    return origOnTailResult ? origOnTailResult.call(this, forwarded) : undefined;
  };

  const origUpdate = rProto.update;
  rProto.update = function (now: number) {
    if (holdMode === 'allow-release') {
      for (const [id, index] of this.activeHoldIndices ?? []) {
        const note = this.notes?.[index];
        if (!note || note.type !== 'hold') continue;
        if (this.tailResolved?.has(id) || this.holdBreakResolved?.has(id)) continue;
        const held = this.isHoldHeld(id);
        const el = document.querySelector<HTMLElement>(`.note[data-note-id="${id}"]`);
        if (el && now >= note.tailTime - 0.2) {
          el.classList.add('allow-release', 'is-tail-check');
          el.classList.toggle('is-unheld', !held);
        }
        if (now >= note.tailTime) {
          if (held) this.settleTail(note, 'HIT', 'grace', 0);
          else if (now > note.tailTime + tailWindowMs / 1000) {
            this.settleTail(note, 'MISS', 'not-held', (now - note.tailTime) * 1000);
          }
        }
      }
    }
    return origUpdate ? origUpdate.call(this, now) : undefined;
  };

  const origLayout = rProto.layoutHold;
  rProto.layoutHold = function (el: HTMLElement, note: any) {
    if (el && note?.type === 'hold' && holdMode === 'allow-release') {
      el.classList.remove('with-tail');
      el.classList.add('allow-release');
    }
    return origLayout ? origLayout.apply(this, arguments as any) : undefined;
  };

  // 云端高密度补丁把 update / release / settleTail 直接挂在 renderer 实例上；
  // 只改原型不会生效，因此这里再包一层实例方法。
  function scanAllowRelease(now: number): void {
    if (holdMode !== 'allow-release') return;
    // 云端 update 会在越过 tailTime 后提前摘掉 activeHoldIndices；
    // allow-release 仍需保留到窗口右边界，这里按已命中 Hold 的索引补回。
    for (const [id, index] of allowHoldIndex) {
      if (renderer.activeHoldIndices?.has(id)) continue;
      if (renderer.tailResolved?.has(id) || renderer.holdBreakResolved?.has(id)) continue;
      const note = renderer.notes?.[index];
      if (!note || now > note.tailTime + tailWindowMs / 1000 + 0.05) continue;
      renderer.activeHoldIndices?.set(id, index);
    }
    for (const [id, index] of renderer.activeHoldIndices ?? []) {
      const note = renderer.notes?.[index];
      if (!note || note.type !== 'hold') continue;
      if (renderer.tailResolved?.has(id) || renderer.holdBreakResolved?.has(id)) continue;
      const held = renderer.isHoldHeld(id);
      const el = document.querySelector<HTMLElement>(`.note[data-note-id="${id}"]`);
      if (el && now >= note.tailTime - 0.2) {
        el.classList.add('allow-release', 'is-tail-check');
        el.classList.toggle('is-unheld', !held);
      }
      if (now >= note.tailTime) {
        if (held) renderer.settleTail(note, 'HIT', 'grace', 0);
        else if (now > note.tailTime + tailWindowMs / 1000) {
          renderer.settleTail(note, 'MISS', 'not-held', (now - note.tailTime) * 1000);
        }
      }
    }
  }
  const currentRelease = typeof renderer.release === 'function' ? renderer.release.bind(renderer) : null;
  renderer.release = function (lane: number, now: number) {
    if (holdMode !== 'allow-release') return currentRelease ? currentRelease(lane, now) : undefined;
    if (lane >= 0 && lane < (renderer.laneElements?.length ?? 0)) renderer.pressedLanes[lane] = false;
    return undefined;
  };
  const currentSettleTail = typeof renderer.settleTail === 'function' ? renderer.settleTail.bind(renderer) : null;
  renderer.settleTail = function (...args: any[]) {
    settlingAllow = holdMode === 'allow-release';
    try {
      return currentSettleTail ? currentSettleTail(...args) : undefined;
    } finally {
      settlingAllow = false;
    }
  };
  // 实例级 Auto 入口，避免云端 own property 遮蔽原型方法。
  renderer.autoHit = function (lane: number, musicTime: number) {
    const hit = typeof rProto.resolveHit === 'function'
      ? rProto.resolveHit.call(this, lane, musicTime - this.judgeOffsetMs / 1000)
      : null;
    if (hit && hit.type === 'hold' && holdMode === 'allow-release') autoHeld.add(lane);
    return hit;
  };
  renderer.autoRelease = function (lane: number, musicTime: number) {
    // allow-release 下系统维持按住到尾部；其他模式直接走尾判结算，不碰输入缓冲。
    if (holdMode === 'allow-release') return undefined;
    if (holdMode === 'no-tail') return renderer.release(lane, musicTime);
    const adjusted = musicTime - this.judgeOffsetMs / 1000;
    for (const [id, index] of renderer.activeHoldIndices ?? []) {
      const note = renderer.notes?.[index];
      if (!note || note.type !== 'hold' || note.lane !== lane) continue;
      if (renderer.tailResolved?.has(id) || renderer.holdBreakResolved?.has(id)) continue;
      const dt = (adjusted - note.tailTime) * 1000;
      if (dt < -tailWindowMs) renderer.settleTail(note, 'MISS', 'early', dt);
      else if (dt <= tailWindowMs) renderer.settleTail(note, 'HIT', 'grace', dt);
      else renderer.settleTail(note, 'MISS', 'late', dt);
      break;
    }
    return undefined;
  };
  const currentUpdate = typeof renderer.update === 'function' ? renderer.update.bind(renderer) : null;
  renderer.update = function (now: number) {
    // 结算必须在原 update 的 Miss 扫描之前；视觉 class 则在 DOM 创建之后再刷一次。
    scanAllowRelease(now);
    const out = currentUpdate ? currentUpdate(now) : undefined;
    scanAllowRelease(now);
    return out;
  };

  /* ---------- combo：松开期间不补 tick，尾部由 renderer 事件单一结算 ---------- */
  if (cProto) {
    const origComboUpdate = cProto.update;
    cProto.update = function (now: number) {
      if (holdMode !== 'allow-release') return origComboUpdate ? origComboUpdate.call(this, now) : undefined;
      const saved: Array<[any, number]> = [];
      for (const [id, hold] of this.active ?? []) {
        const held = renderer.isHoldHeld(id);
        if (!held) {
          saved.push([hold, hold.lastTickTime]);
          hold.lastTickTime = now;
        }
      }
      const oldMode = this.tailMode;
      const oldGrace = this.tailGraceMs;
      this.tailMode = 'full';
      this.tailGraceMs = 10000;
      try {
        return origComboUpdate ? origComboUpdate.call(this, now) : undefined;
      } finally {
        this.tailMode = oldMode;
        this.tailGraceMs = oldGrace;
        for (const [hold, value] of saved) {
          if (this.active && [...this.active.values()].includes(hold)) hold.lastTickTime = value;
        }
      }
    };
  }

  /* ---------- result：尾按失败单独计数，同时并入 Miss ---------- */
  if (resProto) {
    const origHandleTail = resProto.handleTail;
    resProto.handleTail = function (event: any) {
      if (event?.mode === 'allow-release') {
        if (event.outcome === 'MISS') this.__grTailHoldMisses = (this.__grTailHoldMisses ?? 0) + 1;
        else if (event.outcome === 'HIT' || event.outcome === 'HIT_SILENT') {
          this.__grTailHits = (this.__grTailHits ?? 0) + 1;
        }
        return undefined;
      }
      return origHandleTail ? origHandleTail.call(this, event) : undefined;
    };
    const origSnapshot = resProto.snapshot;
    resProto.snapshot = function (total: number, maxCombo: number) {
      const extra = this.__grTailHoldMisses ?? 0;
      const hits = this.__grTailHits ?? 0;
      this.tailMisses += extra;
      this.tailHits += hits;
      try {
        const snap = origSnapshot ? origSnapshot.call(this, total, maxCombo) : null;
        if (snap) {
          snap.tailHoldMisses = extra;
          snap.tailMisses = Math.max(0, snap.tailMisses - extra);
          snap.tailHits = Math.max(0, snap.tailHits - hits);
        }
        return snap;
      } finally {
        this.tailMisses -= extra;
        this.tailHits -= hits;
      }
    };
    const origReset = resProto.reset;
    resProto.reset = function () {
      this.__grTailHoldMisses = 0;
      this.__grTailHits = 0;
      return origReset ? origReset.apply(this, arguments as any) : undefined;
    };
    const origSetMode = resProto.setHoldMode;
    resProto.setHoldMode = function (mode: unknown) {
      const normalized = normalize(mode);
      return origSetMode
        ? origSetMode.call(this, normalized === 'allow-release' ? 'with-tail' : normalized)
        : undefined;
    };
  }

  /* ---------- 生成器：meta 三态 + 最坏占用到 tailTime（padding=0） ---------- */
  const A = w.__GlassDifficultyV2;
  if (A) {
    const origGenerate = A.generateChart;
    A.generateChart = function (data: any, opts: any = {}) {
      const setPad = w.__GR_SET_HOLD_TAIL_PAD;
      if (setPad) setPad(0);
      const chart = origGenerate ? origGenerate.call(this, data, opts) : null;
      if (chart) {
        chart.holdMode = normalize(opts.holdMode ?? holdMode);
        chart.tailWindowMs = clampWindow(opts.tailWindowMs ?? tailWindowMs);
      }
      return chart;
    };
    const origToFile = A.toChartFile;
    A.toChartFile = function (entry: any) {
      const file = origToFile ? origToFile.call(this, entry) : null;
      if (file?.meta) {
        file.meta.holdMode = normalize(entry?.result?.holdMode ?? holdMode);
        file.meta.tailWindowMs = clampWindow(entry?.result?.tailWindowMs ?? tailWindowMs);
      }
      return file;
    };
    const origToResult = A.toChartResult;
    A.toChartResult = function (file: any) {
      const setPad = w.__GR_SET_HOLD_TAIL_PAD;
      if (setPad) setPad(normalize(file?.meta?.holdMode) === 'with-tail' ? clampWindow(file?.meta?.tailWindowMs ?? tailWindowMs) : 0);
      const runtime = origToResult ? origToResult.call(this, file) : null;
      if (runtime) {
        runtime.holdMode = normalize(file?.meta?.holdMode);
        runtime.tailWindowMs = clampWindow(file?.meta?.tailWindowMs ?? tailWindowMs);
      }
      return runtime;
    };
  }

  /* ---------- 设置面板 ---------- */
  const sel = document.getElementById('tailMode') as HTMLSelectElement | null;
  const range = document.getElementById('comboGraceRange') as HTMLInputElement | null;
  const row = document.getElementById('comboGraceRow') as HTMLElement | null;
  const out = document.getElementById('comboGraceValue');
  const hint = document.getElementById('holdModeHint');
  if (sel && ![...sel.options].some((o) => o.value === 'allow-release')) {
    const option = document.createElement('option');
    option.value = 'allow-release';
    option.textContent = '允许中间松手';
    sel.appendChild(option);
  }

  function applyMode(mode: unknown, windowMs: unknown, opts: { persist?: boolean; fromChart?: boolean } = {}) {
    holdMode = normalize(mode);
    tailWindowMs = clampWindow(windowMs ?? tailWindowMs);
    if (sel) sel.value = holdMode;
    if (range) range.value = String(tailWindowMs);
    if (out) out.textContent = `±${tailWindowMs}ms`;
    if (row) row.hidden = holdMode === 'no-tail';
    if (hint) {
      hint.textContent = holdMode === 'allow-release'
        ? `允许中间松手：中间可松开，但结尾必须按住（±${tailWindowMs}ms 内回按有效）；适合长条较多的谱面。`
        : holdMode === 'with-tail'
          ? `有尾判：末尾需在 ±${tailWindowMs}ms 内松手，松早松晚都会断连。`
          : '无尾判：按住到结束即可，末尾不需要卡时机松手；中途松手会断连。';
      if (opts.fromChart) hint.textContent += ' 当前谱面模式已恢复。';
    }
    renderer.setTailMode(holdMode);
    if (combo) combo.setTailMode(holdMode);
    renderer.setTailGraceMs(tailWindowMs);
    if (combo) combo.setTailGraceMs(tailWindowMs);
    if (result) result.setHoldMode(holdMode);
    document.body.classList.toggle('gr-hold-allow-release', holdMode === 'allow-release');
    if (opts.persist !== false) {
      w.localStorage?.setItem('rhythm.holdMode', holdMode);
      w.localStorage?.setItem('rhythm.tailWindowMs', String(tailWindowMs));
    }
  }

  // 旧双模式脚本也会监听 change 并把 select.value 归一化回 no-tail；
  // 捕获阶段先记下玩家真正选择的第三态，再交给本模块应用。
  let pendingSelectMode: string | null = null;
  document.addEventListener('change', (event) => {
    if (event.target === sel && sel) pendingSelectMode = sel.value;
  }, true);
  sel?.addEventListener('change', () => {
    applyMode(pendingSelectMode ?? sel.value, tailWindowMs, { persist: true });
    pendingSelectMode = null;
  });
  range?.addEventListener('input', () => applyMode(holdMode, range.value, { persist: true }));

  // 云端谱面切换后按 meta 恢复模式，避免玩家面板设置覆盖旧谱。
  const origSetChart = api.setChart;
  api.setChart = function (chart: any) {
    const out = origSetChart ? origSetChart.call(this, chart) : undefined;
    if (chart?.meta?.holdMode) applyMode(chart.meta.holdMode, chart.meta.tailWindowMs, { fromChart: true });
    return out;
  };

  const style = document.createElement('style');
  style.textContent = `
    body.gr-hold-allow-release .note.is-hold.allow-release.is-unheld .hold-body{
      background:rgba(120,150,180,.36);
      box-shadow:inset 0 0 0 1px rgba(220,238,255,.22);
      opacity:.56;
    }
    body.gr-hold-allow-release .note.is-hold.allow-release.is-unheld.is-tail-check .hold-body{
      box-shadow:inset 0 0 0 2px rgba(255,255,255,.78);
      animation:gr-allow-notify .16s ease-in-out infinite alternate;
    }
    @keyframes gr-allow-notify{from{opacity:.5}to{opacity:.78}}
    html.low-fx body.gr-hold-allow-release .note.is-hold.allow-release.is-unheld.is-tail-check .hold-body{
      animation:none;opacity:.62;
    }
  `;
  document.body.appendChild(style);
  applyMode(holdMode, tailWindowMs, { persist: false });

  // 覆盖旧双模式探针入口，确保既有验证脚本也能切到第三态。
  const oldHoldApi = w.__glassHoldModeApi ?? {};
  w.__glassHoldModeApi = {
    ...oldHoldApi,
    config: () => ({ holdMode, tailWindowMs }),
    set: (mode: unknown, ms?: unknown) => applyMode(mode, ms ?? tailWindowMs, { persist: true }),
  };

  w.__GR_ALLOW_RELEASE_VERSION = 101;
  w.__glassAllowReleaseApi = {
    config: () => ({ holdMode, tailWindowMs }),
    set: (mode: unknown, ms?: unknown) => applyMode(mode, ms ?? tailWindowMs, { persist: true }),
    held: (id: string) => renderer.isHoldHeld(id),
    markAuto: (lane: number) => autoHeld.add(lane),
    stats: () => ({
      combo: combo ? combo.snapshot(api.player?.musicTimeNow?.() ?? 0) : null,
      result: result ? result.snapshot(api.getChart()?.notes.length ?? 0, combo?.maxCombo ?? 0) : null,
    }),
  };
}
})();
