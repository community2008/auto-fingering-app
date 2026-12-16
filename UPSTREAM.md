# 上游项目与来源声明 / Upstream & Provenance

## 1. 上游项目

本仓库是以下开源项目的**衍生作品（derivative work）**，也是其在 GitHub 上的 Fork：

- **项目**：MusicXML 钢琴自动指法（MusicXML Piano Auto-Fingering）
- **上游仓库**：<https://github.com/sunstrikes/auto-fingering>
- **上游基线提交**：`8ad3f101b7745d24e99de2134d9a1827675eff4c`（`master`，2026 年 12 月）
- **上游作者 / 版权**：Copyright 2026 sunstrikes
- **上游许可**：Apache License 2.0（全文见 [`LICENSE`](LICENSE)）
- **上游声明**：见 [`NOTICE`](NOTICE)（保留上游原始声明，并追加本项目来源说明）

本仓库并非上游官方仓库，也不代表上游作者认可或维护本项目。

## 2. 本仓库相对上游的新增与修改

本项目在上游代码基础上主要做了以下改动（版本 `1.3.4`）：

- **Android 全屏移植**：使用 Capacitor 7 打包为全屏 Android 应用（`android/`、`capacitor.config.json`），适配状态栏与系统返回键返回上一页；窄屏按 768px 设计宽度缩放。
- **乐谱界面**：
  - 保持正常多行分页排版，但乐谱卡片改为“单行视口”——一次只显示当前谱行，并按小节墨迹范围完整显示指法数字；
  - 播放时按播放进度自动切换到当前小节所在谱行（一行播完立即翻到下一行）；暂停时支持 `‹ n/N ›` 按钮、滚轮与上下滑动手动换行；
  - 小节按钮条仅显示当前谱行的小节，并与实际小节坐标对齐；
  - 乐谱背景改为暖色羊皮纸色（`#f8f1e3`），其余界面配色保持上游原样。
- **「解释模式」与符号表**：内置 68 张乐理符号卡片与使用帮助原文，并提供选段试听（内容来源见第 3 节）。
- **本地钢琴音色**：内置 226 个 Splendid Grand 钢琴采样（`public/samples/splendid-grand/`），可选本地音色并离线试听。
- **导入与播放修复**：按文件内容探测 MusicXML/MXL；修复播放卡顿、键盘跳动与示例试听被重渲染打断的问题。
- **性能优化**：Android 原生端跳过 `/api/scores` 请求与保存 PUT；单行视口下解绑多余滚动/指针监听；缓存钢琴按键事件处理器；记忆化常用回调与对象。
- **移动端适配与触控修复**：去除固定 768px 画布，按设备屏幕宽度等比缩放手机端组件（适配 16:9 / 18:9 / 20:9 与平板、桌面分辨率，横竖屏自动压缩或滚动）；修复触控点击钢琴键因兼容鼠标事件重复触发、一次弹两下的问题。
- **移动端去 Web 化**：原生端隐藏并禁用 PC 键盘弹奏（QWERTY 输入、键位标签与八度切换）及拖放提示；去掉浏览器、HTTPS、Web MIDI、Shift+点击、Esc/G 键等桌面提示，改用应用内表述；「上传 / 下载」改为「导入 / 导出」。

上游原有功能（指法推导、练习模式、科学练琴、组块、声学画像、无损导入导出等）保持并继续遵循上游文档。

## 3. 来源与第三方内容

| 内容 | 来源 | 位置 | 授权 / 说明 |
| --- | --- | --- | --- |
| 上游项目代码与文档 | <https://github.com/sunstrikes/auto-fingering> | 全仓库基础 | Apache-2.0，Copyright 2026 sunstrikes |
| 解释模式符号卡片（68 张） | 「此瞬练琴」<https://piano.cishoon.top/>（抓取于 2026-12-16，脚本 `scripts/crawl-cishoon-symbols.mjs`） | `src/content/cishoonSymbols.ts` | 版权归原站/原作者所有；仅为离线学习与解释引用，**不在本项目许可范围内** |
| 使用帮助原文 | 「此瞬练琴」<https://piano.cishoon.top/#/help> | `src/content/cishoonHelp.ts` | 同上，版权归原站/原作者所有 |
| Splendid Grand 钢琴采样（226 个 OGG） | <https://github.com/sfzinstruments/SplendidGrandPiano> / <https://smpldsnds.github.io/sfzinstruments-splendid-grand-piano/> | `public/samples/splendid-grand/` | 采样由 AKAI 于 2000 年代初期以公有领域（Public Domain）发布，kinwie 转换；下载脚本 `scripts/download-samples.mjs` |
| 乐句/时序模型训练语料 | Mutopia（CC0-1.0）、RANOTE（CC BY 4.0）、PDMX v9（CC BY 4.0）等 | `public/models/` | 详见 [`NOTICE`](NOTICE) |
| 可选 Lumikey 先验模型 | <https://github.com/lumikey/piano-fingering-model>（MIT） | `public/models/lumikey-prior-*.bin` | 其上游训练数据含 PIG 数据集，PIG 仅限非商业/学术用途；可通过 `VITE_BUNDLE_PRIOR=0` 在构建时排除 |
| 乐谱渲染 | OpenSheetMusicDisplay（BSD-3-Clause） | `package.json` | 依赖自身许可 |
| 音频采样播放 | smplr（MIT） | `package.json` | 依赖自身许可 |

> 若权利人对上述第三方内容的引用有异议，请通过 GitHub Issues 联系，我们会尽快删除或替换相关文件。

## 4. 许可范围

本项目沿用上游的 **Apache License 2.0**，与上游项目保持一致：

1. **上游原有部分**（来自 `sunstrikes/auto-fingering` 的代码、文档与模型）：按 **Apache License 2.0** 授权，版权归 Copyright 2026 sunstrikes 所有，全文见 [`LICENSE`](LICENSE)。
2. **本项目新增与修改的部分**：Copyright 2026 community2008，同样按 **Apache License 2.0** 授权，与上游许可一致；保留上游版权、许可与 NOTICE 声明，并在修改文件上标明变更。
3. **第三方内容**（如 cishoon 文本、第三方采样、模型训练数据、npm 依赖）不因本项目而改变其原有授权；使用前请自行确认其条款。

## 5. 关于测试文件

本公开仓库**不包含**上游及本地开发使用的测试文件、测试语料与浏览器回归脚本（例如 `tests/`、`test-corpus/`、`*.test.*`、`scripts/check-*.mjs`、`scripts/verify-*.mjs` 等）。它们仅保留在私有开发工作区中，因此本仓库不提供 `npm test`。

## 6. AI 参与声明

本仓库的部分代码、文档、界面文案、示例与脚本由 AI 参与制作（AI 辅助编写与修订）；全部内容经维护者审核、修改与整合，由维护者对其准确性与合规性负责。
