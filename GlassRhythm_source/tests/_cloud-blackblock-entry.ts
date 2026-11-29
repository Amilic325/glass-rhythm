/**
 * Cloud-only patch: non-fullscreen mobile black-block fix.
 * Injected as a self-contained module script into the published standalone.html.
 * Scope: backdrop / overlays / viewport height / touch repaint only.
 */
export {};

const CSS = `
/* 根画布与背景同色，overscroll 不再露出纯黑 */
html,body{background:#0b1426;overscroll-behavior:none;overscroll-behavior-y:none}
/* 背景层只用 inset:0；补兜底底色，避免封面重绘瞬间透黑 */
.backdrop{background-color:#1b2b45}
.app-shell{min-height:100vh;min-height:100dvh}
.glass-panel,.library-card,.calibration-card,.result-card,.gr-card{
  max-height:calc(100vh - 40px);
  max-height:calc(var(--app-height,100dvh) - 40px)
}
.stage,.lanes,.lane,.backdrop{
  -webkit-tap-highlight-color:transparent;
  outline:none;
  overscroll-behavior:none;
  touch-action:none
}
@media (max-width:820px),(pointer:coarse){
  /* 保留背景层 translateZ(0) 合成提升：实测移除会让主线程耗时翻倍。
     黑块改由根画布同色 + backdrop 兜底底色 + overscroll/viewport 修复兜住。 */
  /* 倒计时遮罩在非全屏下减弱，避免被误认为黑块 */
  .countdown-overlay{background:rgba(6,12,26,.12)}
}
`;

function syncAppHeight(): void {
  const height = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  document.documentElement.style.setProperty('--app-height', `${Math.round(height)}px`);
}

function boot(): void {
  if (document.getElementById('glass-rhythm-blackblock-style')) return;
  const style = document.createElement('style');
  style.id = 'glass-rhythm-blackblock-style';
  style.textContent = CSS;
  // 云端注入的移动端/倒计时样式位于 body，必须追加在 body 末尾才能覆盖它们
  document.body.appendChild(style);
  syncAppHeight();
  if (window.visualViewport) window.visualViewport.addEventListener('resize', syncAppHeight);
  window.addEventListener('resize', syncAppHeight);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
