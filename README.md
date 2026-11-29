# 冰律 · Glass Rhythm

**一句话简介**：在浏览器里导入任意本地音频，自动分析节拍并生成 4K / 6K 下落式谱面，用玻璃冰块质感与碎裂反馈进行演奏。

这是一个纯前端音乐游戏 Demo：音频、封面与自定义音效都只在本地浏览器中读取和处理，没有账号、后端或联网功能。谱面生成器从音频提取 BPM、onset、段落与频谱特征，按五档难度和指法约束生成 Tap / Hold / Chord，再由 DOM + CSS 渲染下落 note。判定以 `AudioContext.currentTime` 为唯一时间源，流速、缩放和低特效只改变视觉表现，不改判定窗口、谱面数据或物量配置。

## 功能特性

- **音频导入与分析**：支持 MP3 / WAV / OGG 拖拽或选择；Web Audio 解码、150Hz 低通 + 离线 BPM 分析、八度纠错、onset 检测、段落与人声倾向评分，固定 seed 保证同一音频结果可复现。
- **五档难度与 4K / 6K**：Easy / Normal / Hard / Expert / Master，目标 NPM 约 60 / 100 / 150 / 200 / 280；可在 4 轨与 6 轨之间切换，Master 对多指与 Chord 有硬性约束。
- **谱面元素**：Tap、Hold、Chord；Hold 提供「无尾判 / 有尾判 / 允许中间松手」三种模式，段落保率、密度调度与指法冲突降级都在生成阶段完成。
- **完整判定链**：四档窗口（宽松 / 标准 / 严格 / 专家）+ 自定义窗口，判定延迟校准、Combo、Rank（S/A/B/C、Full Combo、Perfect Combo）、结算与本地最佳记录。
- **Auto Play**：独立的自动判定源，按谱面时间自动击打；全程自动的成绩不计入 BEST，中途切换会标记为混合游玩。
- **视觉与交互**：玻璃冰块 note、触摸滑动柔光、粒子与 combo 反馈、对象池与高物量活动窗口；全屏未播放时支持 2/3 档双击缩放，播放中自动锁定。
- **本地持久化**：谱面库（`rhythm.charts`）、游玩记录（`rhythm.records`）、音效（IndexedDB `rhythm-audio`）与设置均保存在浏览器本地。
- **可验证**：`npm run test:smoke` 走完整「分析 → 谱面 → 播放 → 下落 → 命中」链路；另有生成、判定、Rank、Auto、Hold、命中性能、合成层消融等专项探针（`tests/`）。

## 技术栈

| 层次      | 选型                                                                                                                                    |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 语言 / 构建 | TypeScript（strict）、Vite 6、Node.js 18+（推荐 20+）                                                                                         |
| 运行时依赖   | `realtime-bpm-analyzer`（BPM 分析，Apache-2.0）、`jsmediatags`（ID3 APIC 封面，BSD-3-Clause）                                                    |
| 音频      | Web Audio API：`decodeAudioData`、`AudioBufferSourceNode`、`OscillatorNode`、`GainNode`、`AnalyserNode`；`AudioContext.currentTime` 作为唯一时间源 |
| 渲染      | 原生 DOM + CSS `transform: translate3d()` + `requestAnimationFrame`；活动窗口裁剪、对象池、离屏隐藏、量化写入                                                |
| 存储      | `localStorage`（设置 / 谱面库 / 记录）、IndexedDB（自定义音效 Blob）                                                                                   |
| 资源      | 零外链图片与字体；背景噪点为内联 SVG data URI，字体使用系统字体栈                                                                                               |

## 安装流程

```bash
# glass rhythem
git clone https://github.com/Amilic325/glass-rhythm GlassRhythmDemo
cd GlassRhythmDemo

# 安装依赖（需要 Node.js 18+）
npm install
```

> 仓库不提交 `node_modules/`、`dist/`、`standalone.html`、本地音频和录屏。所有生成物用下面的命令重建。

## 运行方式

```bash
npm run dev                # 开发服务器；base 为 /glass-rhythm/，访问 http://localhost:5173/glass-rhythm/
npm run typecheck          # TypeScript 类型检查
npm run build              # 类型检查 + 构建到 dist/（base: '/glass-rhythm/'，用于 GitHub Pages）
npm run preview            # 本地预览 dist/ 构建产物
npm run build:standalone   # 生成单文件 standalone.html（内联 CSS/JS/默认音效）
```

验证与工具命令：

```bash
npm run test:audio         # 重新生成自制无版权测试音频 public/test-beat-120bpm.wav
npm run test:smoke         # 端到端冒烟：分析 → 谱面 → 播放 → 下落 → 命中
node tests/verify-cover-apic.mjs   # 验证真实 jsmediatags 解析带 APIC 的 MP3
```

> 专项性能探针（`tests/perf/*`）仅在开发机使用：它们依赖本地生成的探针页与基线快照，这些文件不入库，因此不属于从零 clone 后的运行链。

`dist/` 与 `standalone.html` 都是构建产物：前者用于静态部署，后者双击即可离线游玩。

## 在线演示（GitHub Pages）

仓库推送到 `main` 分支后，在 GitHub 仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。`.github/workflows/deploy.yml` 会在每次 push 到 `main`（或手动触发）时执行 `npm ci` + `npm run build` 并发布 `dist/`。

部署完成后访问：https://Amilic325.github.io/glass-rhythm/

> 以上地址为按仓库名推导的访问地址，以实际部署地址为准；首次启用 Pages 可能需要几分钟生效。若页面空白，优先确认 `vite.config.ts` 的 `base` 与仓库名完全一致（大小写敏感）。

## 使用说明

### 1. 导入音频

1. 打开页面后点击 **上传音频**，或把 MP3 / WAV / OGG 拖入窗口；可一次导入多首，后续曲目进入「下一首」队列。
2. MP3 会尝试读取 ID3 内嵌封面作为全屏背景；失败时静默回退到程序化渐变 + 噪点，也可手动 **上传封面**。
3. 首次进入会弹出 **判定校准**：按空格或点击跟随 120 BPM 节拍器，Esc 可跳过；之后可在设置里重新校准或手动微调 `-150 ~ +150ms`。

### 2. 生成谱面

1. 在 **谱面难度** 选择 Easy / Normal / Hard / Expert / Master，在 **轨道数** 选择 4 或 6 轨，在 **指法难度** 选择双指 / 标准 / 多指，然后点击 **生成谱面**。
2. 难度决定目标 NPM、间隔与配额；指法难度决定同时按键数上限（4 轨上限 4，6 轨上限 5）。Master 的硬约束不会被手动设置突破。
3. **判定** 下拉框选宽松 / 标准 / 严格 / 专家 / 自定义；难度只给推荐值，手动选择后会保持。自定义窗口限制：Perfect 20–60ms、Great 40–100ms、Good 60–150ms，且需满足 P < GR < G。
4. 可用 **手动 BPM**、**Tap Tempo** 或 **跳过自动分析** 处理识别不准的音频；状态栏会显示 `检测值 X → 采用 Y`。
5. 生成后可 **保存谱面**（JSON，不含音频）；拖入 `.json` 可重玩，页面会提示重新关联音频。

### 3. 游玩与判定

- 播放中用 **D / F / J / K**（6 轨时加 S / L）或点击轨道击打；空格播放/暂停、R 重开、End 结算、Esc 返回菜单。
- 流速只改变 `approachTime`（视觉下落时间），不影响判定与音乐；判定线附近轨道会显示高光，移动端触摸有滑动柔光。
- **尾判模式**：`no-tail`（默认，中途松手断连）、`with-tail`（尾部窗口内松手，失败计 Miss）、`allow-release`（允许中途松手，尾部未按住才结算）。
- 结算显示评级、准确率、最大连击与四档计数；记录按谱面分组保存 BEST，可清空。
- 设置里的 **低特效** 关闭粒子与背景响应、简化 Hold；**简化 Hold 特效** 可单独开关。移动端默认启用性能策略，高物量会自动收紧同屏 note 与粒子上限。

### 4. Auto Play

- 播放控制条上的 **AUTO** 按钮开关自动演奏；自动判定走独立时间源，复用同一判定核心，命中为 Perfect。
- 全程 Auto 的成绩不写入 BEST；中途切换会标记为混合游玩。

### 5. 自定义打击音效

- 展开设置中的 **打击音效**，可为 `tap_perfect / tap_great / tap_good / hold_head / hold_tick / hold_tail / miss` 七个槽位导入短音效（≤2MB，建议 <1 秒）。
- 默认 Tap / Hold Head 使用仓库内的 `public/sounds/tap-default.wav`，其余槽位默认静音或走 Web Audio 合成回退；同一槽位最多 4 个并发实例，声音统一走 4ms attack / 120ms 衰减包络。
- 音效 Blob 只写入 IndexedDB，不上传、不导出、不进入仓库；请只使用自己拥有版权或 CC0 许可的素材。

### 6. 全屏与缩放

- 全屏且未播放时，在空白区域双击可在 100% → 85% → 70% 间循环缩放游玩区域，并有确认条与锁定状态；开始播放后自动锁定，避免缩放影响打击。
- 缩放只写 `--play-zoom-applied` 并触发布局重算，判定数据、音频时间和输入坐标映射保持一致。

## 已知限制

- **移动端帧率**：桌面浏览器在 Easy / Expert / Master 空载与游玩约 59 FPS；Chrome CPU4x 模拟的 Master 空载 / 游玩约 48 / 47 FPS，Expert 约 52 FPS；CPU6x 低端档 Master 约 35–41 FPS，属可玩但不稳定 60 帧。瓶颈在浏览器合成与绘制，受控合成层消融未找到稳定 ≥2 FPS 的单项收益。
- **自动谱面为实验性功能**：不保证与原曲节奏完全契合，也不代表作品的官方内容；请把它当作演示与练习生成器。
- **不内置版权音频**：仓库只有自有的短默认打击音；测试音频需通过 `npm run test:audio` 生成，歌曲与封面全部由用户自行提供。
- **没有网络功能**：无账号、云同步、排行榜或在线曲库；谱面、记录与音效都在本机浏览器里。
- **不支持 Slide / Flick**：仅有 Tap / Hold / Chord；长条模式与判定窗口以本地设置为准，不随难度静默改变。

## 版权与许可

- **代码许可**：代码以 MIT 许可分发，详见仓库根目录 `LICENSE`（Copyright (c) 2026 Amilic Chen）。
- **音效许可**：`public/sounds/tap-default.wav` 为作者使用 AI 工具生成并有权分发的音效，随项目以 MIT 许可分发；请作者确认所用 AI 工具的输出许可条款。`public/test-beat-120bpm.wav` 由 `tests/generate-test-audio.mjs` 脚本合成，不含第三方素材，且默认被 `.gitignore` 排除。用户导入的音效与歌曲一律不入库。
- **依赖许可**：`jsmediatags` BSD-3-Clause；`realtime-bpm-analyzer` Apache-2.0；Vite MIT；TypeScript Apache-2.0。各依赖按其自带许可证分发。
- **字体与图形**：仅使用操作系统字体栈与内联 SVG / CSS 绘制，不加载外部字体或图片。
- **版权歌曲声明**：项目不包含任何版权歌曲、真实歌曲名或真实专辑封面；用户导入的音频仅在本地浏览器处理，不上传、不入库。
- **自动谱面**：自动谱面为实验性功能，不保证与原曲节奏完全契合，仅作演示与练习用途。

## 文件结构（排除生成物）

```text
GlassRhythmDemo/
├── index.html                 页面骨架与设置面板
├── package.json / package-lock.json
├── tsconfig.json / vite.config.ts
├── README.md / .gitignore
├── poster.html                宣传海报页（可导出 PNG）
├── public/
│   └── sounds/tap-default.wav 唯一保留的自有 / 已授权短打击音
├── src/                       32 个 TypeScript / CSS 源文件
│   ├── main.ts                入口编排、DOM 事件、设置与逐帧循环
│   ├── analyzer.ts / sections.ts / chart.ts / difficulty.ts / fingering.ts
│   ├── judgeWindows.ts / rank.ts / autoPlay.ts / combo.ts / result.ts
│   ├── renderer.ts / player.ts / hitSounds.ts / hitSoundsUI.ts / soundStore.ts
│   ├── chartIO.ts / storage.ts / cover.ts / calibration.ts / genSettings.ts
│   ├── hitFeedback.ts / laneTouchGlow.ts / denseRender.ts / playZoom.ts
│   ├── analysis-viz.ts / holdDiag.ts / lanes.ts / random.ts / types.ts / styles.css
│   └── jsmediatags.d.ts
├── tests/                     冒烟测试与专项探针（脚本入库，报告 / 截图不入库）
│   ├── setup.ts / smoke.ts / run-smoke.mjs
│   ├── generate-test-audio.mjs / verify-cover-apic.mjs / build-standalone.mjs
│   ├── poster-validate.mjs
│   ├── generation/ perf/ judge/ rank/ hitsound/ hold-mode/ autoplay/
│   ├── lane-touch/ zoom/ fullscreen/ allow-release/ blackblock/ note-visual/
│   └── _*-cloud-entry.ts 等云端补丁入口
└── dist/ standalone.html      构建产物，不提交（用 npm run build* 生成）
```
