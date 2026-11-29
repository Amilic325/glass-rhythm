/** 云端增量注入入口：编译为 IIFE 后以 type="module" 注入发布页。 */
import { AutoPlayController } from '../src/autoPlay';

type AnyWindow = Window & Record<string, unknown>;

const w = window as unknown as AnyWindow;
const api = w.__glassApi as {
  renderer: unknown;
  player: { isPlaying: boolean; musicTimeNow: () => number };
  getChart: () => unknown;
  setChart?: (next: unknown) => unknown;
} | undefined;

if (api && !w.__glassAutoPlay) {
  const controller = new AutoPlayController({
    renderer: api.renderer,
    player: api.player,
    getChart: api.getChart as () => { notes: never[] } | null,
  });
  controller.install();
  w.__glassAutoPlay = controller;
  w.__GR_AUTOPLAY_VERSION = 97;

  // 云端主 bundle 的 frame() 无法整体替换：包装 renderer.update，让自动判定严格早于 missCursor。
  const rendererRef = api.renderer as {
    update?: (now: number) => void;
    loadChart?: (notes: unknown) => void;
    reset?: () => void;
    onResult?: ((result: { noteId: string; source?: string; result: string }) => void) | null;
    markJudged?: (index: number, result: string) => void;
    notes?: { id: string }[];
  };
  // 高密度补丁有独立 Miss 扫描：已由 Auto 判 Perfect 的 note 不再允许被重复写成 Miss。
  // 注意：必须在 callAutoHit 返回时记录，不能在 onResult 里靠 source 判断——本包装位于 source 包装外层。
  const autoDone = new Set<string>();
  (w as Record<string, unknown>).__GR_AUTOPLAY_DONE = autoDone;
  const controllerInternal = controller as unknown as {
    callAutoHit?: (lane: number, musicTime: number) => { noteId: string; result: string } | null;
  };
  const originalCallAutoHit = controllerInternal.callAutoHit?.bind(controller);
  if (originalCallAutoHit) {
    controllerInternal.callAutoHit = (lane, musicTime) => {
      const hit = originalCallAutoHit(lane, musicTime);
      if (hit && hit.result === 'perfect') autoDone.add(hit.noteId);
      return hit;
    };
  }
  const originalResult = rendererRef.onResult;
  rendererRef.onResult = (result) => {
    if (result.result === 'miss' && autoDone.has(result.noteId)) return;
    originalResult?.(result);
  };
  const originalMark = rendererRef.markJudged?.bind(rendererRef);
  if (originalMark) {
    rendererRef.markJudged = (index, result) => {
      const note = rendererRef.notes?.[index];
      if (result === 'MISS' && note && autoDone.has(note.id)) return;
      originalMark(index, result);
    };
  }
  // 关键：renderer.reset() / resetJudgeState() 会重开判定状态但不会通知 Auto 控制器；
  // 若不同步重置游标，重播后 Auto 仍指向上一轮的事件位置，前段 note 会被整体跳过并判 Miss。
  const resetAutoRun = () => {
    autoDone.clear();
    controller.reset();
  };
  const originalReset = rendererRef.reset?.bind(rendererRef);
  if (originalReset) {
    rendererRef.reset = () => {
      resetAutoRun();
      originalReset();
    };
  }
  const originalUpdate = rendererRef.update?.bind(rendererRef);
  if (originalUpdate) {
    rendererRef.update = (now: number) => {
      controller.scan(now);
      return originalUpdate(now);
    };
  }
  // 云端 __glassApi.setChart / renderer.loadChart 不会通知 Auto：换谱时显式重置时间轴游标。
  const setChart = api.setChart as ((next: unknown) => unknown) | undefined;
  if (setChart) {
    (api as unknown as Record<string, unknown>).setChart = (next: unknown) => {
      const result = setChart(next);
      autoDone.clear();
      controller.reset();
      return result;
    };
  }
  const originalLoad = rendererRef.loadChart?.bind(rendererRef);
  if (originalLoad) {
    rendererRef.loadChart = (notes: unknown) => {
      autoDone.clear();
      controller.reset();
      return originalLoad(notes);
    };
  }

  const style = document.createElement('style');
  style.id = 'glass-rhythm-autoplay';
  style.textContent = [
    '.autoplay-btn{color:#9fb6d6;background:rgba(120,150,190,.14);border-color:rgba(159,182,214,.4);box-shadow:inset 0 1px 0 rgba(255,255,255,.24)}',
    '.autoplay-btn .autoplay-label{font-size:13px;font-weight:800;letter-spacing:.06em;line-height:1}',
    '.autoplay-btn.is-auto{color:#8ff5cf;background:rgba(72,200,160,.32);border-color:rgba(143,245,207,.86);box-shadow:inset 0 1px 0 rgba(255,255,255,.42),0 0 16px rgba(72,200,160,.35)}',
    'html.is-game-fullscreen .autoplay-btn{display:inline-flex!important;width:50px;height:50px;min-width:44px;min-height:44px;backdrop-filter:none;-webkit-backdrop-filter:none}',
    'html.is-game-fullscreen .autoplay-btn .autoplay-label{font-size:11px}',
    '#autoPlayToast{position:fixed;right:16px;top:16px;z-index:10000;display:grid;gap:6px;pointer-events:none}',
    '.autoplay-toast-item{padding:7px 12px;color:#d8fff0;background:rgba(12,32,42,.92);border:1px solid rgba(143,245,207,.5);border-radius:10px;font:12px/1.4 system-ui,sans-serif;box-shadow:0 6px 18px rgba(3,10,24,.4)}',
    'html.is-game-fullscreen #autoPlayToast{top:72px;right:12px}',
  ].join('');
  document.body.appendChild(style);

  // 记录来源：结算页写入 rhythm.records 时把 auto / mixed 标记补进最新一条。
  const storeProto = Storage.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const setItem = storeProto.setItem;
  storeProto.setItem = function (key: unknown, value: unknown) {
    let next = value;
    if (key === 'rhythm.records' && typeof value === 'string') {
      try {
        const list = JSON.parse(value) as Record<string, unknown>[];
        if (Array.isArray(list) && list[0] && list[0].source == null) {
          list[0].source = controller.playSource;
          next = JSON.stringify(list);
        }
      } catch { /* 忽略坏数据 */ }
    }
    return setItem.call(this, key, next);
  };

  // 结算面板：补上 Auto 标记（云端主 bundle 不可整体替换，这里只改文本）。
  const judgeMode = document.getElementById('resultJudgeMode');
  if (judgeMode) {
    const decorate = () => {
      const src = controller.playSource;
      if (src === 'manual' || judgeMode.textContent?.includes('Auto Play')) return;
      judgeMode.textContent += src === 'auto'
        ? ' · Auto Play · 不计入最佳成绩'
        : ' · Auto Play 中途切换 · 按实际判定结算';
    };
    try {
      new MutationObserver(decorate).observe(judgeMode, {
        childList: true, subtree: true, characterData: true,
      });
    } catch { /* 老浏览器忽略 */ }
  }

  // 记录页：auto 局保留为观看记录，但不产生 BEST。
  const recordList = document.getElementById('recordList');
  if (recordList) {
    const decorateRecords = () => {
      let records: Record<string, unknown>[] = [];
      try {
        records = JSON.parse(window.localStorage.getItem('rhythm.records') || '[]') as Record<string, unknown>[];
      } catch { return; }
      if (!Array.isArray(records)) return;
      for (const group of recordList.querySelectorAll('.record-group')) {
        const spans = group.querySelectorAll('.record-group-head span');
        if (spans.length < 4) continue;
        const title = (spans[0].textContent || '').trim().toLowerCase();
        const diff = (spans[1].textContent || '').trim().toLowerCase();
        const groupRecords = records.filter((item) =>
          typeof item.chartTitle === 'string' && typeof item.difficulty === 'string' &&
          item.chartTitle.trim().toLowerCase() === title &&
          item.difficulty.trim().toLowerCase() === diff);
        const ranked = groupRecords.filter((item) => item.source !== 'auto');
        if (ranked.length === 0 && groupRecords.length > 0) {
          spans[2].textContent = 'BEST --（仅观看记录）';
          spans[3].textContent = '--';
        }
        const rows = group.querySelectorAll('.library-row-title');
        rows.forEach((row, index) => {
          const source = groupRecords[index]?.source;
          if (source === 'auto' && !row.textContent?.includes('AUTO')) {
            row.textContent += ' · AUTO';
          } else if (source === 'mixed' && !row.textContent?.includes('AUTO')) {
            row.textContent += ' · AUTO 切换';
          }
        });
      }
    };
    try {
      new MutationObserver(decorateRecords).observe(recordList, {
        childList: true, subtree: true, characterData: true,
      });
    } catch { /* 老浏览器忽略 */ }
  }
}
