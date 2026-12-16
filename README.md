# 钢琴自动指法 · Android 全屏衍生版

> 在浏览器或 Android 设备上读入 MusicXML / MXL 乐谱，推导双手指法，逐步练习，并把确认过的指法无损导出回乐谱。

本项目是 [MusicXML 钢琴自动指法（sunstrikes/auto-fingering）](https://github.com/sunstrikes/auto-fingering) 的 **GitHub Fork / 衍生作品**，由 community2008 维护，在上游基础上增加了 Android 全屏移植与界面/播放优化。本项目并非上游官方仓库，也不代表上游作者认可或维护本项目。

**许可**：沿用上游的 **Apache License 2.0**，全文见 [`LICENSE`](LICENSE)。

![首页](docs/screenshots/app-home.png)

## 界面预览

| 练习界面 | 解释模式 |
| --- | --- |
| ![练习界面](docs/screenshots/app-workspace.png) | ![解释模式](docs/screenshots/app-explain.png) |

## 本衍生版的主要改动

- **Android 全屏应用**：使用 Capacitor 7 打包（`android/`、`capacitor.config.json`），适配状态栏与系统返回键返回上一页；窄屏按 768px 设计宽度缩放。
- **单行乐谱视口**：保持多行分页排版，但乐谱卡片一次只显示当前谱行，并按小节墨迹范围完整显示指法数字；播放时自动切换到当前小节所在谱行，暂停时可用 `‹ n/N ›`、滚轮或上下滑动换行。
- **小节按钮对齐**：小节按钮条仅显示当前谱行的小节，并与实际小节坐标对齐。
- **暖色乐谱纸面**：乐谱背景改为暖色羊皮纸色（`#f8f1e3`），其余界面配色保持上游原样。
- **解释模式**：内置 68 张乐理符号卡片与使用帮助，并提供选段试听。
- **本地钢琴音色**：内置 226 个 Splendid Grand 钢琴采样，可选本地音色并离线试听。
- **导入与播放修复**：按文件内容探测 MusicXML / MXL；修复播放卡顿、键盘跳动与示例试听被打断的问题。
- **性能优化**：Android 原生端跳过 `/api/scores` 请求与保存 PUT；单行视口下解绑多余滚动/指针监听；缓存钢琴按键事件处理器；记忆化常用回调与对象。

上游已有的指法推导、练习模式、科学练琴、组块拆合、声学画像、无损导入导出等功能均保留。

## 安装与运行

### Android

可从仓库的 **Releases** 页面下载 `auto-fingering-fullscreen.apk` 安装，或按下方步骤自行构建。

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

- **上游项目**：[sunstrikes/auto-fingering](https://github.com/sunstrikes/auto-fingering)，Copyright 2026 sunstrikes，Apache License 2.0。
- **解释模式符号卡片与帮助文本**：引用自「此瞬练琴」<https://piano.cishoon.top/>，版权归原站及原作者所有，仅为离线学习与解释引用，**不在本项目许可范围内**；权利人如有异议可通过 Issue 联系删除或替换。
- **Splendid Grand 钢琴采样**：源自 [sfzinstruments/SplendidGrandPiano](https://github.com/sfzinstruments/SplendidGrandPiano)（采样由 AKAI 以公有领域发布，kinwie 转换）。
- **指法模型训练语料**：Mutopia（CC0-1.0）、RANOTE（CC BY 4.0）、PDMX v9（CC BY 4.0）等；可选 Lumikey 先验模型的说明与开关见 [`NOTICE`](NOTICE)。
- **乐谱渲染与音频**：OpenSheetMusicDisplay（BSD-3-Clause）、smplr（MIT）等 npm 依赖遵循各自许可。

完整的来源对照、修改说明与第三方许可见 [`UPSTREAM.md`](UPSTREAM.md) 与 [`NOTICE`](NOTICE)。

## 许可

本项目沿用上游的 **Apache License 2.0**，与上游项目保持一致：

1. **上游原有部分**（来自 `sunstrikes/auto-fingering` 的代码、文档与模型）：Copyright 2026 sunstrikes，按 Apache License 2.0 授权。
2. **本项目新增与修改的部分**：Copyright 2026 community2008，同样按 Apache License 2.0 授权。
3. **第三方内容**（如「此瞬练琴」文本、第三方采样、模型训练数据、npm 依赖）不因本项目而改变其原有授权；使用前请自行确认其条款。

完整许可全文见 [`LICENSE`](LICENSE)，版权与第三方声明见 [`NOTICE`](NOTICE) 与 [`UPSTREAM.md`](UPSTREAM.md)。

## AI 参与声明

本仓库的部分代码、文档、界面文案与脚本由 **AI 参与制作**（AI 辅助编写与修订）；全部内容经维护者审核、修改与整合，由维护者对其准确性与合规性负责。

## 问题反馈

如发现缺陷、许可疑问或第三方内容异议，欢迎通过 GitHub Issues 联系。上游原有功能的设计与文档请同时参考[上游仓库](https://github.com/sunstrikes/auto-fingering)。
