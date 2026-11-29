/**
 * 分析可视化：在波形（频谱通量轮廓）上按标签用不同颜色标出候选点。
 * 纯展示模块，只读 AnalysisData，不参与生成 / 判定 / 渲染；默认关闭。
 */
import type { AnalysisData, OnsetLabel } from './types';

export const LABEL_COLORS: Record<OnsetLabel, string> = {
  'kick/bass': '#8ad8e8',
  'hat/cymbal': '#f3cf92',
  'vocal/melody': '#c2e6a2',
  'snare/percussion': '#f0a9c8',
  other: '#ffffff',
};

export const LABEL_NAMES: Record<OnsetLabel, string> = {
  'kick/bass': '底鼓/贝斯',
  'hat/cymbal': '镲片',
  'vocal/melody': '旋律/人声',
  'snare/percussion': '军鼓/打击',
  other: '其他',
};

/** 把分析结果画到 canvas；空数据时给出占位提示 */
export function drawAnalysisViz(
  canvas: HTMLCanvasElement,
  data: AnalysisData | null,
  legend?: HTMLElement | null,
): void {
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  const width = canvas.clientWidth || 640;
  const height = canvas.clientHeight || 120;
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = 'rgba(10, 18, 32, 0.55)';
  ctx.fillRect(0, 0, width, height);

  if (legend) {
    const counts = data?.analysisStats?.labelCounts;
    legend.textContent = counts
      ? (Object.keys(LABEL_NAMES) as OnsetLabel[])
          .map((label) => `${LABEL_NAMES[label]} ${counts[label]}`)
          .join(' · ')
      : '';
  }

  if (!data || !data.candidates?.length) {
    ctx.fillStyle = 'rgba(238, 247, 255, 0.55)';
    ctx.font = '12px ui-monospace, monospace';
    ctx.fillText('等待分析…', 10, height / 2);
    return;
  }

  const duration = Math.max(0.001, data.duration);
  const xOf = (t: number) => (t / duration) * width;
  const flux = data.flux ?? data.envelope;
  const times = data.frameTimes;

  // 波形底：频谱通量轮廓（半高填充）
  if (flux && flux.length > 1 && times) {
    ctx.beginPath();
    ctx.moveTo(0, height);
    for (let i = 0; i < flux.length; i++) {
      const y = height - 6 - flux[i] * (height - 18);
      ctx.lineTo(xOf(times[i]), y);
    }
    ctx.lineTo(width, height);
    ctx.closePath();
    ctx.fillStyle = 'rgba(138, 216, 232, 0.16)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(138, 216, 232, 0.5)';
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // 强拍网格竖线
  if (data.candidates.length) {
    const beat = 60 / data.bpm;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    for (let t = data.phase; t < duration; t += beat) {
      const x = xOf(t);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
  }

  // 候选点：颜色 = 标签，纵向高度 = 置信度，强拍画实心、弱拍画空心
  for (const c of data.candidates) {
    const x = xOf(c.time);
    const y = height - 6 - c.score * (height - 18);
    ctx.beginPath();
    ctx.arc(x, y, c.isStrongBeat ? 3.5 : 2.4, 0, Math.PI * 2);
    ctx.fillStyle = LABEL_COLORS[c.label] ?? LABEL_COLORS.other;
    if (c.isStrongBeat) {
      ctx.fill();
    } else {
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
  }
}
