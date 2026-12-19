# 钢琴自动指法 · Android

 Android 设备上读入 MusicXML / MXL 乐谱，推导双手指法，逐步练习，并把确认过的指法无损导出回乐谱。

本项目是 [MusicXML 钢琴自动指法（sunstrikes/auto-fingering）](https://github.com/sunstrikes/auto-fingering) GitHub Fork，在上游基础上增加了 Android 分发。本项目并非上游官方仓库，也不代表上游作者认可或维护本项目。

许可：Apache License 2.0，全文见 [`LICENSE`](LICENSE)。

## 界面预览

| 练习工作台 | 解释模式 |
| --- | --- |
| ![练习工作台](docs/screenshots/app-workspace.png) | ![解释模式](docs/screenshots/app-explain.png) |

## 改动

适配状态栏与系统返回键返回上一页；窄屏按 768px 设计宽度缩放。内置采样，MIDI 本地发声固定开启。

- **端侧 ONNX 指法集成**：随 APK 打包，Android 端通过 ONNX Runtime 在进程启动时预热加载，无需联网或连接 Python 服务；推理契约与原 `POST /predict` 一致，不可用时自动回退到动态优化 / 启发式先验。
- **原生 MIDI 输入**：Android 端通过系统 `MidiManager` 直接读取 USB / 蓝牙 MIDI 键盘的输入端口，支持设备热插拔与硬件时间戳同步；不需要 WebView 支持 Web MIDI。Web 端仍保留 Web MIDI 适配。
- **首次进入选择指法模型**：首启弹窗说明「动态优化（默认，完全离线）」与「高精度 ONNX 集成（仅安卓端可用）」等后端差异，选择后持久化，可随时在设置中修改。
- **单行乐谱视口**：保持多行分页排版，但乐谱卡片一次只显示当前谱行，并按小节墨迹范围完整显示指法数字；播放时自动切换到当前小节所在谱行，暂停时可上下滑动换行。
- **小节按钮对齐**：小节按钮条仅显示当前谱行的小节，并与实际小节坐标对齐。
- **暖色乐谱纸面**：乐谱背景改为暖色羊皮纸色（`#f8f1e3`），其余界面配色保持上游原样。
- **解释模式**：内置 68 张乐谱符号卡片与「使用帮助」，内容按本应用的界面与练习流程适配；可离线查看符号说明、对比试听与指法推导。
- **离线曲谱库与原生混合页面**：离线曲谱库独立成页，支持曲名/作曲家/文件名/分类检索与来源筛选，列表使用有界滚动；Android 端通过 Capacitor `NativeShell` 插件打开 Kuikly 原生 Home / OfflineLibrary 页面，核心乐谱工作台仍由 WebView 承载。
- **导入与播放修复**：按文件内容探测 MusicXML / MXL；修复播放卡顿、键盘跳动与示例试听被打断的问题。
- **性能优化**：Android 原生端跳过 `/api/scores` 请求与保存 PUT；单行视口下解绑多余滚动 / 指针监听；缓存钢琴按键事件处理器；记忆化常用回调与对象。
- **在线曲谱库**：基于 Cloudflare Pages Functions + R2 的 `/api/*` 接口，按「乐谱」/「AI 乐谱」两大分区与 `ACG`、`练习曲`、`古典`、`流行`、`其他` 子分类筛选和检索；用户通过 GitHub OAuth 登录后上传或删除自己的 MusicXML / MXL 乐谱。App 只通过 Pages 域名访问，R2 存储桶保持私有，部署配置见 [`docs/cloudflare-score-library.md`](docs/cloudflare-score-library.md)。
- **私有共享后端**：托管站用于 App 内乐谱共享，Pages Functions 中间件要求 `X-Share-Key`（构建期 `VITE_SHARE_KEY`）才允许访问，仅放行健康检查与 GitHub OAuth 登录/回调；未配置 Key 时默认拒绝访问。
- **登录状态保持**：会话有效期 365 天并在剩余不足 30 天时自动续期，原生端令牌同时写入 `@capacitor/preferences`，重启 App 后仍保持 GitHub 登录。
- **独立原生音频后端**：Android 端使用单个 AudioTrack 配合原生 PCM 混音线程，播放与 Web 端同源的 **Splendid Grand 原声三角钢琴采样** 与节拍器提示音；原生后端把 `public/samples/splendid-grand` 的原始本地 OGG 预解码为 60 个 48 kHz 单声道 PCM 锚点（PP / MP / MF / FF 四个力度层，与 smplr 采样映射一致），采样级精确调度、自然释音包络与软限幅器共同避免卡顿爆音，进程启动时后台预热，不再依赖 WebView 的 Web Audio / smplr 发声。Web 端保留共享限幅主总线、谐波归一与同一套 Splendid Grand 采样层调度。
- **默认指法后端改为「动态优化」**：完整迁移 [marcomusy/pianoplayer](https://github.com/marcomusy/pianoplayer)（MIT）的指法优化：手型档位几何、手指力度、黑键偏置、姿势记忆与 follow-lag / 指缝 / 跨度约束、`skip` 规则、9 音自动深度前瞻搜索及和弦一致性修复；完整指法建议与速度 / 跳进 / 和弦势能作为结构化先验，再由现有 A* 求解器的硬物理约束和人体工学模型联合解码。完全离线，无需下载模型或连接服务。原 Lumikey、乐句模型、轻量网络与本机高精度服务仍可在「指法风格」中切换。
上游已有的指法推导、练习模式、科学练琴、组块拆合、声学画像、无损导入导出等功能均保留。

## 安装与运行

### Android

可从仓库的 **Releases** 页面下载最新 APK（当前版本 `auto-fingering.apk`）安装，或按下方步骤自行构建。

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
- **解释模式符号卡片与帮助文本**：已按本应用的术语、入口和练习流程整理适配，并随应用离线内置。
- **Splendid Grand 钢琴采样（Web 与 Android 原生后端同源）**：源自 [sfzinstruments/SplendidGrandPiano](https://github.com/sfzinstruments/SplendidGrandPiano)（采样由 AKAI 以公有领域发布，kinwie 转换）。Android 原生 PCM 文件为同一套 `public/samples/splendid-grand` 原始 OGG 的 48 kHz 单声道解码版本，详见 [`NOTICE`](NOTICE)。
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
