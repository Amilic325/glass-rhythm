/**
 * 云端密度强度修正 UI 注入：给现有生成弹窗追加一个开关，并暴露诊断 API。
 * 不修改基础脚本；只读取 __GlassDifficultyV2 暴露的定点接口。
 */
type CloudDensityApi = {
  setStrengthCorrection: (enabled: boolean) => void;
  formatStrengthCurves: (stats: unknown) => string;
  densityConfig: {
    weights: Record<string, number>;
    swing: Record<string, number>;
    baseRanges: Record<string, readonly [number, number]>;
    rules: { storageKey: string };
  };
};

const w = window as unknown as Record<string, unknown> & {
  __GlassDifficultyV2?: CloudDensityApi;
  __glassApi?: { getChart?: () => { stats?: { sections?: unknown } } };
};

function install(): boolean {
  const A = w.__GlassDifficultyV2;
  if (!A || typeof A.setStrengthCorrection !== 'function') return false;
  const card = document.querySelector<HTMLElement>('.gr-card');
  if (!card || document.getElementById('genStrengthCorrection')) return false;

  const style = document.createElement('style');
  style.textContent =
    '.gr-toggle{display:inline-flex;align-items:center;gap:8px;font-size:12px;line-height:1.5;color:var(--text,#dce8ff);cursor:pointer}' +
    '.gr-toggle input{width:15px;height:15px;accent-color:var(--cyan,#6de2ff)}';
  // 云端既有注入样式都挂在 body 下，必须同样挂到 body 才不会被覆盖
  document.body.appendChild(style);

  const section = document.createElement('section');
  section.className = 'gr-group';
  section.setAttribute('aria-label', '密度强度修正');
  section.innerHTML =
    '<div class="gr-group-head"><span>密度强度修正</span>' +
    '<small>按每小节局部强度动态修正物量；关闭后只按段落基准，便于 A/B 对比</small></div>' +
    '<label class="gr-toggle" for="genStrengthCorrection">' +
    '<input id="genStrengthCorrection" type="checkbox" checked />' +
    '<span>开启强度修正（段落基准作为下限 / 上限）</span></label>';
  const actions = card.querySelector('.gr-actions');
  if (actions) card.insertBefore(section, actions);
  else card.appendChild(section);
  const toggle = document.getElementById('genStrengthCorrection') as HTMLInputElement;

  const isEnabled = (): boolean => {
    try {
      return localStorage.getItem(A.densityConfig.rules.storageKey) !== '0';
    } catch {
      return true;
    }
  };
  toggle.checked = isEnabled();
  toggle.addEventListener('change', () => A.setStrengthCorrection(toggle.checked));

  const dialog = card.closest('.gr-dialog');
  if (dialog) {
    const sync = (): void => { toggle.checked = isEnabled(); };
    new MutationObserver(sync).observe(dialog, { attributes: true, attributeFilter: ['hidden'] });
  }

  const sectionsOf = (): { barDensity?: unknown[]; densityValidation?: unknown } | undefined =>
    w.__glassApi?.getChart?.()?.stats?.sections as
      | { barDensity?: unknown[]; densityValidation?: unknown }
      | undefined;
  w.__glassDensityApi = {
    setEnabled: (enabled: boolean) => { A.setStrengthCorrection(enabled); toggle.checked = enabled; },
    isEnabled,
    config: A.densityConfig,
    getCurves: () => sectionsOf()?.barDensity ?? [],
    formatCurves: () => {
      const sections = sectionsOf();
      return sections ? A.formatStrengthCurves(sections) : '';
    },
    getValidation: () => sectionsOf()?.densityValidation ?? null,
  };
  return true;
}

let tries = 0;
const timer = window.setInterval(() => {
  if (install() || ++tries > 100) window.clearInterval(timer);
}, 50);
