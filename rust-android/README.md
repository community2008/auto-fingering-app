# rust-android — Rust 原生 Android 前端（本地重构原型）

> AI 参与制作（AI 辅助编写与修订），经维护者审核并负责。

本项目把原 Web 前端（React + TypeScript + OpenSheetMusicDisplay）重构为 **纯 Rust 原生 Android 应用**：界面使用 `egui`/`eframe`（OpenGL ES），音频使用 `cpal`（Android 走 AAudio），通过 `cargo-apk` 打包为 APK。原 Web 工程与后端服务保持不变；Rust 前端在本地完成交互与绘制，并通过 HTTP 接入现有后台。

## 当前已实现

- **首页**：调性（12 个大调）、类型（音阶/琶音）、八度（1/2）、手（右手/左手/双手）选择，共 48 份双手基本功谱及其单手变体（12×2×2×3 = 144 种组合），暖色主题与中文字体回退（Android 系统 Noto CJK / 桌面 Microsoft YaHei）。
- **练习页**：
  - 自绘五线谱（单谱表/大谱表），音符、升降号、符干、小节线、加线、实时高亮当前步；
  - 指法数字按左右手着色（右手青绿、左手紫色），当前步与已命中音符徽标；
  - 上一步 / 下一步 / 听本步 / 自动播放 / 重置 / BPM 40–160 调节 / 进度条与步骤提示；
  - **跟弹模式（Waiting Mode）**：按亮起的琴键逐步前进，和弦需按齐，按错键红色反馈并提示应弹音；
  - **钢琴键盘**：3 个八度窗口（C2–C6 可切换，自动跟随当前步到高音区），支持 Android 原始多点触控（可同时按和弦）与桌面鼠标拖动，亮起键显示指法徽标，按下即时发声；
  - **复音合成钢琴**：多泛音 + 包络的 24 复音合成器，无需采样资源；自动播放/听本步使用定时释音。
- **后台接入（可选）**：首页「后台连接」可填写现有后台地址（默认模拟器 `http://10.0.2.2:8765`），点击检测后请求 `GET /health` 与 `GET /api/scores` 显示连接状态与乐谱库列表。所有请求走简单 HTTP/1.1（支持 chunked 响应），后台不可用时完全离线可练。

## 尚未迁移（下一阶段）

- MusicXML / MXL 文件导入导出、乐谱修复写回；
- 乐句/TCN/Lumikey 指法模型（当前内置练习使用标准指法表，通用旋律使用启发式指法）；
- 组块拆合、锚点微调、科学练琴（Guided Session）、5 维声学画像与外部教练；
- USB MIDI 输入、练习历史持久化与 JSON 备份、完整 88 键同屏显示（当前为 3 八度聚焦窗口 + 八度平移）。

## 构建与本地测试

环境：Rust `1.98.1`（`rustup override set 1.98.1`）、Android SDK（`ANDROID_HOME`）、NDK `27.2.12479018`（`ANDROID_NDK_ROOT`）、已安装 `cargo-apk` 与 `aarch64-linux-android` 目标。

```bash
cd rust-android
cargo +1.98.1 test --lib          # 23 个单元测试（乐谱生成、指法、合成器、键盘布局、后台客户端）
cargo +1.98.1 run                  # 桌面窗口预览（Windows 直接运行）
ANDROID_HOME=E:/android-tools/sdk \
ANDROID_NDK_ROOT=E:/android-tools/sdk/ndk/27.2.12479018 \
cargo +1.98.1 apk build --lib --release
```

APK 输出：`rust-android/target/release/apk/auto-fingering-rust.apk`（arm64-v8a）。

## 代码结构

```text
rust-android/
├── Cargo.toml            # eframe(glow + android-native-activity)、cpal、cargo-apk 清单
└── src/
    ├── lib.rs            # 主题/中文字体安装、android_main 入口
    ├── main.rs           # 桌面预览入口
    ├── model.rs          # 乐谱/指法数据模型与 48 份基本功生成
    ├── fingering.rs→model（内置指法表 + 启发式指法）
    ├── paint.rs          # 五线谱与键盘自绘、键盘布局与命中测试
    ├── audio.rs          # 复音钢琴合成器 + cpal 输出流
    ├── backend.rs        # 现有后台 HTTP 接口客户端
    └── app.rs            # egui 状态机与首页/练习页界面
```

## 接口复用说明

原前端依赖的后台接口可以直接复用，Rust 前端无需改后台：

| 接口 | 用途 | Rust 侧 |
| --- | --- | --- |
| `GET /health` | 指法服务健康检查 | `backend::probe_health` |
| `GET /api/scores` | 共享乐谱库列表（`[{name, mtime}]`） | `backend::fetch_score_library` |
| `GET /api/scores/{name}` | 下载乐谱原始字节（预留） | `backend::request` |
| `POST /api/fingering/predict` | 远端指法推理（预留，需按 `remoteService.ts` 的 JSON 结构对接） | `backend::request` |

许可：沿用上游 Apache License 2.0；基于 [sunstrikes/auto-fingering](https://github.com/sunstrikes/auto-fingering) 修改。
