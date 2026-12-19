# Android 原生接口现状

Android 安装包采用 Capacitor WebView 作为界面层，但凡是能在 WebView 之外独立运行的模块，都优先接入原生接口；Web 能力只作为浏览器/兼容回退。

## 已接入原生接口的模块

| 模块 | Android 原生实现 | JS 接口 | 说明 |
| --- | --- | --- | --- |
| 指法推理（ONNX 四模型集成） | `FingeringOnnxPlugin` / `OnnxFingeringEngine` / `FingeringFeatureEncoder` / `CrfMath` | `src/prior/nativeOnnx.ts` | 进程启动预热；特征编码、CRF 与人体工学解码都在原生侧完成 |
| 钢琴音频后端、节拍器 | `PianoAudioPlugin` / `NativePianoAudio` | `src/audio/nativePianoAudio.ts`、`src/audio/audioBackend.ts` | 单 `AudioTrack` PCM 混音器；含主总线、限幅、Voice 池与专用音频线程 |
| MIDI 输入（USB / 蓝牙） | `MidiInputPlugin`（Android `MidiManager`） | `src/midi/nativeMidi.ts` | 硬指令/控制变更事件、热插拔、设备选择过滤；无需 Web MIDI |
| 应用内文件读写 / 分享 | Capacitor Filesystem / Share 插件 | `src/library/localScoreStore.ts`、`src/library/fileExport.ts` | 乐谱保存在应用私有目录 |
| 登录令牌与偏好存储 | Capacitor Preferences 插件 | `src/library/libraryClient.ts` | 原生登录令牌的持久化备份 |
| 返回键、状态栏、OAuth 回调深链 | Capacitor App / Browser / StatusBar 插件 | `src/hooks/useAndroidBack.ts`、`src/library/nativeAuth.ts` | 系统级交互 |

## 启动流程与 Kuikly Home

1. **唯一 Android 启动页**是 `ShellRenderActivity` 的 `@Page("Home")`（Manifest 的 MAIN/LAUNCHER 只在这里）。它直接读取本地 `autofingering_home_summary` 轻量摘要（本机乐谱数、在线开关、持久化可用、MIDI 标签），启动时不加载 WebView、不显示 React 欢迎页。
2. `MainActivity`（Capacitor WebView）是内部工作台 Activity，不再是 launcher，也不再有 MAIN/LAUNCHER；它只由 Home 的明确动作或 OAuth 回调启动。Home 的 `browse / options / online / offline / study / backup / settings` 通过 `afHomeAction` 把动作交给 `MainActivity`，React 的 `getLaunchAction` 只消费一次。
3. WebUI 弹窗（设置、在线曲库、备份、练习工具、导入选项）打开时用中性背景；`native-no-score` CSS 隐藏 React 欢迎区。弹窗关闭且没有加载中的乐谱时，React 先停止播放、取消待播事件并结束 guided session，再调用 `NativeShell.returnHome()` 启动全新的 Kotlin Home 并 `finish()` 当前 `MainActivity`——WebView、Workers、定时器随 Activity 一起销毁，不会留在主页后面。
4. 乐谱工作台标题栏和 Guided 标题栏都有“返回主页”；Android 系统返回键也走同一清理路径。`OfflineLibrary` 仍在 `MainActivity` 上以 Activity Result 方式打开；返回或取消时同样返回全新 Home。
5. `HomePager` 根节点不是 `Scroller`。`HomeLayout` 随视口宽高/比例选择横向仪表盘（导入 + 在线 / 离线 + 练习工具）或纵向四段栈；模块均为独立 builder，高度用 `flex` 权重约束在视口内，字号与间距用短边缩放。`ShellRenderActivity` 在旋转/尺寸/密度改变时重建页面，以新视口重新计算模块位置。
6. 虚拟键盘把姿态帧已计算的 `rhFinger / lhFinger` 直接画进目标键（右手青色、左手靛蓝色数字芯片），保持、踏板延音与按下状态仍保留同一手的颜色；`keyFingerDisplay.ts` 负责纯映射，`UnifiedPiano88` 只负责渲染，琴键的 `data-key-rh-finger`/`data-key-lh-finger` 可供自动化核对。

## 音频后端总线与线程

`NativePianoAudio` 的结构：

1. **音频线程**：单个名为 `native-piano-audio` 的守护线程，在 `loadAndStart()` 中加载 PCM 后调用 `Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)`，独占一个 `AudioTrack`。
2. **输出**：48 kHz / 单声道 / 16-bit PCM，256 帧为一块（约 5.33 ms），`PERFORMANCE_MODE_LOW_LATENCY`，`WRITE_BLOCKING` 阻塞写保证由硬件时钟驱动。
3. **无分配混音**：固定 96 个可复用 `Voice` 对象（覆盖快速踏瓣段落的多音叠加）；事件队列用原始类型固定数组，避免渲染循环内产生对象、迭代器或 `PriorityQueue` 操作。JS 端每个调度 tick 的音符/节拍器事件合并为一次 `scheduleEvents` 桥调用，避免逐音回调占用主线程。
4. **时钟与 Voice 调度**：`PianoAudio.getPlaybackTime()` 暴露 AudioTrack 播放头（`getPlaybackHeadPosition / 48000`），原生钢琴后端用它校准 JS 的 `AudioContext.currentTime`，乐谱进度、键盘左右手高亮与调度共用同一时钟。钢琴音和节拍器发送绝对 `atTimeSec`，原生端按 `round(atTimeSec * 48000)` 换算成事件帧号并在 256 帧块内映射到准确起始帧；不再用 JS 桥到达时刻加相对 `delayMs`，避免桥排队造成的音符漂移。混音线程提前写入的约 80 ms 缓冲由播放头时钟天然补偿。线性插值完成音高移调；起音 2 ms，自然余弦释音 0.10–0.35 s。
5. **快速停止**：`stopAllNotes()` / `stopAllClicks()` 通过 epoch 标记 Voice 进入 8 ms 余弦淡出，不再瞬删导致爆音；`cancelPendingClicks()` 只丢弃未开始的点击。
6. **主总线**：voice 求和 × 0.60 → 一阶 DC 阻断（R=0.9985）→ 峰值包络限幅（0.8 ms attack / 120 ms release，阈值 0.92）→ 最终软限幅（0.97）。
7. **采样资源**：与 Web 端相同的 Splendid Grand 本地 OGG 采样集（`public/samples/splendid-grand/*.ogg`，226 个文件，AKAI 公共领域采样）。原生端把同一套原始 OGG 预解码为 60 个 48 kHz 单声道 16-bit PCM 文件（`public/sounds/piano-native/{P,M,F,L}_*.wav`，约 38 MB）：按 smplr 的 PP / MP / MF / FF 四个力度层（阈值 68 / 85 / 101，PPP 共用 PP 采样），每层 15 个最近采样根音锚点，覆盖 MIDI 24–108，保留原始时长与相对动态；按最近锚点内插移调。Web 端仍直接加载原始 OGG，两侧同源。

## 仍依赖 WebView / Web 运行的部分

- React 界面与乐谱渲染（OpenSheetMusicDisplay）
- 指法求解器本体（A* / DP / 动态优化 TS）与静态组块分析 Web Worker
- MusicXML / MXL 解析与导出
- 练习状态机、科学练琴计划与指导逻辑

这些模块需要 DOM/Canvas、OSMD 或大量 Worker 端 TS 代码，当前仍在 WebView 内运行；若以后继续原生化，可按「求解器 → 解析器 → 状态机」的顺序迁移，并保持现有 `PianoAudioEngine` / `WebMidiController` / `NativeOnnx` 的接口边界不变。
