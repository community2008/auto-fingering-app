# 钢琴自动指法 · Android

 Android 设备上读入 MusicXML / MXL 乐谱，推导双手指法，逐步练习，并把确认过的指法无损导出回乐谱。

本项目是 [MusicXML 钢琴自动指法（sunstrikes/auto-fingering）](https://github.com/sunstrikes/auto-fingering) GitHub Fork，在上游基础上增加了 Android 分发。本项目并非上游官方仓库，也不代表上游作者认可或维护本项目。

许可：Apache License 2.0，全文见 [`LICENSE`](LICENSE)。

![练习主页](docs/screenshots/app-home.png)

## 界面预览

| 练习工作台 | 解释模式 |
| --- | --- |
| ![练习工作台](docs/screenshots/app-workspace.png) | ![解释模式](docs/screenshots/app-explain.png) |

## 主要改动

适配状态栏与系统返回键返回上一页；窄屏按 768px 设计宽度缩放。内置采样，MIDI 本地发声固定开启。

- **端侧 ONNX 指法集成**：v2.9 四模型集成（v26/v27/v28w/v29，合计约 39 MB 权重）随 APK 打包，Android 端通过 ONNX Runtime 在进程启动时预热加载，无需联网或连接 Python 服务；推理契约与原 `POST /predict` 一致，不可用时自动回退到动态优化 / 启发式先验。
- **首次进入选择指法模型**：首启弹窗说明「动态优化（默认，完全离线）」与「高精度 ONNX 集成（仅安卓端可用）」等后端差异，选择后持久化，可随时在设置中修改。
- **音频后端本地化**：钢琴使用随包的 226 个本地采样（约 19 MB，Splendid Grand），不再从 CDN 加载音色；播放引擎重构以消除破音与卡顿，Windows 浏览器与 Android WebView 共用同一套本地音频链路；MIDI 本地发声固定为默认开启，音色选择 UI 已移除（统一使用 Splendid Grand 采样）；AudioContext 改为模块级全局单例，所有 engine 实例共享同一条音频图，避免 Android WebView / iOS Safari 多 context 并发导致的卡顿爆音。
- **解释文案精简**：解释模式只保留能由求解结果 / 锚点事实直接支撑的指法理由，删除无法论证的推测性说明。
- **彻底移除乐谱修复建议与风险提示**：`ScoreRepairPanel`（乐谱修复建议面板）、顶部 `warning-step-nav`（小节横标警告步进条，含 `warning-prev-btn` / `warning-next-btn`）、侧边栏 `MarginRiskGutter`（风险 gutter）、以及 StudioStatusBar 中所有风险/修复相关的 Props、状态和渲染代码全部删除；相关测试已 skip。
- **恢复上次乐谱对话框**：冷启动时若检测到上次打开的乐谱（title + rawXml 写入 localStorage），延迟约 1 秒后弹出对话框，让用户选择「恢复乐谱」（自动 parseMusicXml 并 setSolvedScore，随后触发 worker 端重新求解）或「回到主页」（清除 localStorage）；首启模型选择弹窗优先，恢复弹窗在其后展示。
- **单行乐谱视口**：保持多行分页排版，但乐谱卡片一次只显示当前谱行，并按小节墨迹范围完整显示指法数字；播放时自动切换到当前小节所在谱行，暂停时可上下滑动换行。
- **小节按钮对齐**：小节按钮条仅显示当前谱行的小节，并与实际小节坐标对齐。
- **暖色乐谱纸面**：乐谱背景改为暖色羊皮纸色（`#f8f1e3`），其余界面配色保持上游原样。
- **解释模式**：从「此瞬练琴」复制乐理符号卡片与使用帮助。
- **导入与播放修复**：按文件内容探测 MusicXML / MXL；修复播放卡顿、键盘跳动与示例试听被打断的问题。
- **性能优化**：Android 原生端跳过 `/api/scores` 请求与保存 PUT；单行视口下解绑多余滚动 / 指针监听；缓存钢琴按键事件处理器；记忆化常用回调与对象。
- **在线曲谱库**：基于 Cloudflare Pages Functions + R2 的 `/api/*` 接口，按「乐谱」/「AI 乐谱」两大分区与 `ACG`、`练习曲`、`古典`、`流行`、`其他` 子分类筛选和检索；用户通过 GitHub OAuth 登录后上传或删除自己的 MusicXML / MXL 乐谱。App 只通过 Pages 域名访问，R2 存储桶保持私有，部署配置见 [`docs/cloudflare-score-library.md`](docs/cloudflare-score-library.md)。
- **App 内部存储与导出**：在 App 内下载或导入的乐谱保存在私有目录（Capacitor Filesystem），不进入公开领域，离线可用；「我的乐谱」支持另存 / 导出（原生端调起系统分享，Web 端下载）。
- **设置持久化与默认值**：指法风格默认「动态优化」、影响强度默认 `2.0`、默认开启一小节预备拍、已过音符残影浓度默认 `0%`（纯白）；设置保存在本地，每次启动自动恢复。设置面板已移除所有「恢复默认」按钮（影响强度、音色选择等均为固定值）；MIDI 本地发声固定开启、音色固定为内置 Splendid Grand 采样。
- **登录状态保持**：会话有效期 365 天并在剩余不足 30 天时自动续期，原生端令牌同时写入 `@capacitor/preferences`，重启 App 后仍保持 GitHub 登录。
- **音频后端重构**：所有声源统一接入带限幅器的共享主总线，抑制叠加破音；合成器谐波归一、声部上限与节点回收；采样器只解码所需高力度层、加宽调度窗口并修正迟到音符对齐，显著减少卡顿与爆音。
- **默认指法后端改为「动态优化」**：完整迁移 [marcomusy/pianoplayer](https://github.com/marcomusy/pianoplayer)（MIT）的指法优化：手型档位几何、手指力度、黑键偏置、姿势记忆与 follow-lag / 指缝 / 跨度约束、`skip` 规则、9 音自动深度前瞻搜索及和弦一致性修复；完整指法建议与速度 / 跳进 / 和弦势能作为结构化先验，再由现有 A* 求解器的硬物理约束和人体工学模型联合解码。完全离线，无需下载模型或连接服务。原 Lumikey、乐句模型、轻量网络与本机高精度服务仍可在「指法风格」中切换。
- **MIDI 文件导入跟弹**：支持 `.mid` / `.midi` 文件导入，自动转换为 MusicXML，保留音高、时值、速度、力度与双手分配，跨小节音符按连线拆分；导入后直接进入原有的自动指法标注与跟弹练习流程。
- **修复**：上传文件不再限制系统 MIME 选择器，可直接选择 `.musicxml` / `.mxl`；UTF-16 编码的 MusicXML 也能通过内容校验。

上游已有的指法推导、练习模式、科学练琴、组块拆合、声学画像、无损导入导出等功能均保留。

## 安装与运行

### Android

可从仓库的 **Releases** 页面下载最新 APK（当前版本 `auto-fingering-1.4.0.apk`）安装，或按下方步骤自行构建。

```bash
npm install
npm run build
npx cap sync android
cd android
./gradlew assembleDebug
```

生成文件位于 `android/app/build/outputs/apk/debug/app-debug.apk`。

### Web（浏览器）

环境要求：**Node.js `>=22.12.0`** 与 npm。

```bash
npm install
npm run dev
```

本地预览页默认使用自签名 HTTPS，以支持 Web MIDI。生产构建与本地预览：

```bash
npm run build
npm run preview
```

## 来源与致谢

- **上游项目**：[sunstrikes/auto-fingering](https://github.com/sunstrikes/auto-fingering) Apache License 2.0。
- **解释模式符号卡片与帮助文本**：引用自「此瞬练琴」<https://piano.cishoon.top/>，版权归原站及原作者所有，仅为离线学习与解释引用，**不在本项目许可范围内**；权利人如有异议可通过 Issue 联系删除或替换。
- **Splendid Grand 钢琴采样**：源自 [sfzinstruments/SplendidGrandPiano](https://github.com/sfzinstruments/SplendidGrandPiano)（采样由 AKAI 以公有领域发布，kinwie 转换）。
- **指法模型训练语料**：Mutopia（CC0-1.0）、RANOTE（CC BY 4.0）、PDMX v9（CC BY 4.0）等；可选 Lumikey 先验模型的说明与开关见 [`NOTICE`](NOTICE)。
- **在线曲谱库**：Cloudflare Pages Functions 与 R2（按 Cloudflare 服务条款使用），接口实现见 `worker/`、`functions/`、`shared/`。
- **乐谱渲染与音频**：OpenSheetMusicDisplay（BSD-3-Clause）、smplr（MIT）等 npm 依赖遵循各自许可。

完整的来源对照、修改说明与第三方许可见 [`NOTICE`](NOTICE)。

## 许可

Apache License 2.0

完整许可全文见 [`LICENSE`](LICENSE)，版权与第三方声明见 [`NOTICE`](NOTICE)。

## AI 参与声明

本仓库的部分代码、文档、界面文案与脚本由 AI 参与制作（AI 辅助编写与修订）。全部内容经维护者审核、修改与整合，由维护者对其准确性与合规性负责。

## 问题反馈

如发现缺陷、许可疑问或第三方内容异议，欢迎通过 GitHub Issues 联系。上游原有功能的设计与文档请同时参考[上游仓库](https://github.com/sunstrikes/auto-fingering)。
