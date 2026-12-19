# Android 上游手端模拟整合说明

## 来源与策略

- 上游：`sunstrikes/auto-fingering`，`origin/master` 的 `bed800b`。
- 下游基线：`fee030a`（v1.4.5）。
- 上游在共同祖先 `8ad3f10` 之后有 6 个提交。本次整合保留上游的 handSim 协议、流式客户端、Three.js 手模渲染、MuJoCo 服务代码、UP 模型导出/推理优化和上游新增测试；同时保留下游的 Android 启动器、离线乐谱库、原生 MIDI/音频/ONNX 与界面修复。

## 手端模拟的三层路径

1. **MuJoCo / Three.js（上游）**
   - `src/handSim/*`：`HandSimFrame` 协议、窗口优先级流式客户端、缓存与失效、`ThreeHandOverlayCanvas`、`threeHandRuntime`。
   - `services/hand_physics/*`：28-DOF M 手、OSQP IK/PD、触键验证、分窗调度、Blender 视频导出 CLI。
   - 浏览器/本地开发服务可通过 `/api/physics` 使用；Android APK 不内置 Python/MuJoCo 进程，WebView 的 `BackendHandSimulationProvider` 会自动降级，不会阻塞练习。
2. **Android 确定性 2D 手模（下游保留）**
   - 保留 `src/physics/piano.ts`、`src/physics/trajectory.ts`、`src/components/handSurface.ts`。
   - 新增 `LegacyHandOverlay`，仅在 `activeProvider.status !== "ready"` 且用户开启虚拟手时显示，继续使用原有 `PianoMotion`/`HandSurface` 绘制双手。
   - 这样上游手指闪现修复、流式状态和未来服务端能力可用，同时离线 Android 不会退化成只有琴键高亮。
3. **琴键指法对应（下游保留并接到上游新渲染）**
   - 继续在目标琴键内画手指数字（右青/左蓝，保持态白底虚线），并保留 `data-key-rh-finger`/`data-key-lh-finger`。
   - 保留按目标键时的手指颜色、停止后清除静态高亮的修复；上游新增的琴键深度同步（`data-midi` DOM）继续生效。

## 合并要点

- `usePlaybackAndMidi` 同时保留上游 `PlaybackFrameChannel` 和下游 40Hz state 节流：score/handSim 可直接订阅精确帧，App 不因每帧刷新整棵组件树。
- `usePianoKeys` 保留下游触摸防重复攻击与每键 handler 缓存（等价于上游的 handler cache 优化）。
- `prior/remoteService` 采用上游内存 + IndexedDB 先验缓存，并保留原生 ONNX `buildNativeOnnxPriorBundle` 路径与缓存。
- `fingering.worker` 合并上游 `getCachedRemotePriorForScore`/pinOnly 快路径与下游 `nativePrior` 分支。
- Android 的 Capacitor/Gradle/native plugins、Kuikly Home/OfflineLibrary、返回主页销毁 MainActivity 逻辑保持原样。

## Android 上的 PyTorch / ExecuTorch 实测结论（v1.5.x 实验）

### 实验环境

- 导出侧：Python 3.14 + torch 2.15.0+cpu + executorch 1.5.1（`.scratch/etenv`），flatc 26.12.11。
- 运行时对照：设备端现有 `OnnxFingeringEngine`（onnxruntime-android 1.32，ALL_OPT，2–4 intra-op 线程）。

### 结论

1. **动态序列长度目前不可行**：`torch.export`（strict 与 non-strict 均试过）会把 T 特化成导出时的常量——`nn.LSTM` 分解与 `valid_mask.all().item()` 数据依赖控制流触发 guard。XNNPACK 与 portable 后端、`DynamicMemoryPlanningMode.UPPER_BOUND/SYMBOLIC` 都无法在运行期改变张量尺寸（`resize_tensor` 失败）。
2. **静态分桶（bucket）可行**：按 T∈{32,64,128,256,512} 各导出一份 `.pte`，运行时把输入补齐到最近桶。桌面 XNNPACK 实测 v26 模型 T32 单次推理 18.4 ms、T64 41.4 ms。
3. **填充的数值影响（关键实验）**：
   - 零填充直接补齐：BiLSTM argmax 一致率 0.98–1.00，Conformer 只有 0.56–0.81（局部窗口注意力会看到填充行）——不可接受。
   - 引入 `valid` 掩码输入后：BiLSTM 用带掩码的手工 LSTM cell 循环（无效步携带上一状态，等价 `pack_padded_sequence` 语义）达到 **logit 最大差 1e-6、argmax 一致率 100%**；Conformer 的注意力/卷积掩码路径改善到 argmax 0.84–0.98（logit 差 0.08–0.38），在 4 模型 ensemble 中被 1/4 权重与温度平均稀释。
4. **旧 PyTorch Lite 路线已死**：`pytorch_android_lite:2.1.0`（2023 年最后版本）无法加载 torch 2.6 的移动归档（`bytecode.pkl not found`），且探针 APK 体积从 256 MB 涨到 474 MB。PyTorch 官方已把 Android 集成指向 ExecuTorch。

### 若要用 ExecuTorch 替换 ONNX 的完整清单（未实施）

1. 按上述掩码方案为 4 个模型 × 5 个桶导出 20 份 `.pte`（约 20×8–11 MB，需评估只带 2–3 个常用桶）。
2. 新增 `FingeringExecuTorchEngine`（Java/Kotlin，`org.pytorch:executorch-android:1.5.1`）：桶选择、零填充+valid 掩码构造、4 模型温度加权平均、复用现有 `CrfMath` 与 `FingeringFeatureEncoder`。
3. 与 ONNX 引擎做同分指法一致率与设备端延迟 A/B（现有 276 音符全流程 ONNX 约 128.5 ms 可作基线）。
4. BiLSTM 掩码循环会把 LSTM 展开成 T×层数×方向的 cell 图，`.pte` 图规模与加载时间需要实测（桶 512 可能过大，可只对 ≤256 桶启用 ExecuTorch）。

### 现状决策

主版本继续用 ONNX Runtime（已验证、动态长度、体积最小）。ExecuTorch 分桶方案在数值上已被证明可行（BiLSTM 精确、Conformer 轻微扰动），留作后续独立实验分支推进；实验脚本在 `.scratch/export_executorch.py`、`.scratch/et_decisive_tests.py`、`.scratch/et_masked_test.py`（`.scratch` 不入库）。

## （历史记录）Android 上的 PyTorch / 推理效率判断

当前 APK 已经使用 **ONNX Runtime Android 1.32 原生 C++**，不是 JS/WASM：四个 v2.9 模型（BiLSTM/Conformer 集成，约 39 MB）在 `OnnxFingeringEngine` 内以 `ALL_OPT`、2–4 个 intra-op 线程和 1 个 inter-op 线程运行；设备上此前 276 个音符的解析+求解日志约 128.5 ms。直接把完整 PyTorch/LibTorch 打进 APK 通常会增加包体并仍走 CPU，不能假设更快。

建议顺序：

1. 先利用现有 ORT Android 的执行提供器（XNNPACK；新 Android 设备可评估 NNAPI/QNN），做设备内 A/B benchmark，注意 BiLSTM/Conformer/二阶 CRF/成对头对 EP 的支持与数值一致性。
2. 如需要 PyTorch 生态，优先评估 **ExecuTorch**（或 LiteRT），将导出模型改为移动友好的量化图，而不是集成完整 LibTorch。
3. 上游 `9fa0ade` 的 NumPy CRF、ONNX 导出校验、int8 量化与推理缓存可作为服务端基线参考；任何量化/EP 变更必须验证指法后验与设备耗时，不能只以体积或标称加速判断。

Android 手端模拟仍以离线确定性手模为默认降级；MuJoCo/Three.js 作为可选服务能力，不随 APK 强制启动。

## MuJoCo Python 服务本地集成与测试（Windows 实测）

主目录已包含完整的上游 `services/hand_physics`（MuJoCo 4.x + OSQP + FastAPI）与 `src/handSim` 前端。本地复现测试环境：

```powershell
# 复用已有 conda 环境（Python 3.11 + numpy/scipy/fastapi/uvicorn/pydantic/httpx/websockets）
python -m venv --system-site-packages .scratch/physics-use
# 只补装缺失的二进制 wheel（mujoco 4.2.0 拆分为 core/studio 子包）
.scratch/physics-use/Scripts/python.exe -m pip install --only-binary :all: --no-deps `
  mujoco==4.2.0 mujoco-core==4.2.0 mujoco-studio==4.2.0 osqp trimesh pytest pluggy iniconfig
.scratch/physics-use/Scripts/python.exe -m pytest services/hand_physics/tests -q
```

实测结果：**75 passed, 1 skipped**（含 MuJoCo 仿真、IK 规划、触键验证、流式缓存、Blender 导出与 Vite HTTPS 代理 e2e）。此前 3 项失败均已修复：

- `test_blend_provenance`：NOTICE 中一个 em-dash 违反仓库的 ASCII 连字符规范（已替换）。
- `test_vite_https_proxy_*` ×2：下游保留的 `scoreLibrary` dev 中间件把所有 `/api/*` 路由吞掉并回 404「接口不存在」，上游新增的 `/api/physics` 代理永远收不到请求。已把该中间件限定为只处理曲谱库自己的路由（`/api`、`/api/health`、`/api/scores*`、`/api/auth*`），其余放行给 physics/fingering 代理插件。
