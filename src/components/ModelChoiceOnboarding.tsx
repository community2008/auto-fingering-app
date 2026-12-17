import type { PriorMode } from "../prior/types";
import type { OnnxEngineStatus } from "../prior/nativeOnnx";
import { PRIOR_LABELS } from "./priorLabels";

export interface ModelChoiceOption {
  mode: PriorMode;
  title: string;
  badge: string;
  description: string;
  detail: string;
}

export function modelChoiceOptions(nativeOnnx: boolean): ModelChoiceOption[] {
  return [
    {
      mode: "local-service",
      title: nativeOnnx ? "高精度 ONNX（本机离线）" : PRIOR_LABELS["local-service"],
      badge: nativeOnnx ? "四模型集成 · 离线" : "需本机服务",
      description: nativeOnnx
        ? "应用启动时即把 4 个指法模型权重载入本机 ONNX Runtime，结合 CRF 与人体工学联合解码，准确度最高。"
        : "连接电脑端高精度指法服务（FastAPI + 四模型集成），需要另一台电脑或本机后台保持运行。",
      detail: nativeOnnx
        ? "模型权重已随安装包内置，无需联网；首次进入后完成加载即可使用。"
        : "适合电脑端搭配后台服务使用；手机未启动服务时会自动回退到基础算法。",
    },
    {
      mode: "dynamic",
      title: `${PRIOR_LABELS.dynamic}（默认）`,
      badge: "离线 · 推荐",
      description:
        "完整迁移 pianoplayer 的手型档位、速度成本、skip 规则与和弦一致性搜索，再由现有 A* 求解器与人体工学模型联合解码。",
      detail: "无需下载模型，手机上速度最快，适合大多数曲目。",
    },
    {
      mode: "model-assist",
      title: `${PRIOR_LABELS["model-assist"]} 指法模型`,
      badge: "内置权重",
      description: "根据先前的手指位置逐步预测下一个音的指法，贴近已有指法谱例的习惯。",
      detail: "长曲计算相对较慢；首次载入约 790 KB。",
    },
    {
      mode: "sequence",
      title: PRIOR_LABELS.sequence,
      badge: "轻量",
      description: "根据前后音符和已有指法安排换指；锁定一个音后，模型会重新评估附近的指法。",
      detail: "适合先得到稳定、可局部重算的指法底稿。",
    },
    {
      mode: "temporal",
      title: PRIOR_LABELS.temporal,
      badge: "轻量",
      description: "轻量网络参考前后音符预测指法，适合快速浏览长曲。",
      detail: "首次载入约 120 KB，完全离线。",
    },
  ];
}

export interface ModelChoiceOnboardingProps {
  open: boolean;
  currentMode: PriorMode;
  nativeOnnx: boolean;
  onnxStatus?: OnnxEngineStatus | null;
  onChoose: (mode: PriorMode) => void;
  onDismiss: () => void;
}

/**
 * One-time first-launch prompt: introduces the selectable fingering backends
 * (including the bundled offline ONNX ensemble) before the user starts.
 * The choice is persisted by the host; it can always be changed later in
 * 练习设置 → 指法风格.
 */
export function ModelChoiceOnboarding({
  open,
  currentMode,
  nativeOnnx,
  onnxStatus,
  onChoose,
  onDismiss,
}: ModelChoiceOnboardingProps) {
  if (!open) return null;
  const options = modelChoiceOptions(nativeOnnx);

  let onnxLine: string | null = null;
  if (nativeOnnx) {
    if (onnxStatus?.ready) {
      onnxLine = `ONNX 模型已就绪（${onnxStatus.version || "v2.9"} · ${onnxStatus.modelCount} 个模型${
        onnxStatus.totalBytes ? ` · ${Math.round(onnxStatus.totalBytes / 1024 / 1024)} MB` : ""
      }）`;
    } else if (onnxStatus?.loading) {
      onnxLine = "正在后台加载 ONNX 模型权重…";
    } else if (onnxStatus?.error) {
      onnxLine = `ONNX 引擎暂不可用：${onnxStatus.error}`;
    } else {
      onnxLine = "ONNX 模型权重已内置，进入后自动加载";
    }
  }

  return (
    <div
      data-testid="model-choice-onboarding"
      role="dialog"
      aria-modal="true"
      aria-labelledby="model-choice-title"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/45 p-4"
    >
      <div className="flex max-h-[92dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="shrink-0 border-b border-slate-100 px-5 py-4">
          <div className="text-[11px] font-semibold tracking-wide text-teal-700">
            首次使用 · 指法模型
          </div>
          <h2 id="model-choice-title" className="mt-1 text-base font-semibold text-slate-900">
            选择适合你的指法生成模型
          </h2>
          <p className="mt-1 text-xs leading-5 text-slate-600">
            不同模型会在准确度、速度和是否需要联网之间取舍。选一个即可开始，之后可随时在
            「练习设置 → 指法风格」中更换。
          </p>
        </div>

        <div className="flex-1 space-y-2 overflow-y-auto px-4 py-3">
          {options.map((opt) => {
            const active = opt.mode === currentMode;
            const isOnnx = opt.mode === "local-service" && nativeOnnx;
            return (
              <button
                key={opt.mode}
                type="button"
                data-testid={`model-choice-${opt.mode}`}
                aria-pressed={active}
                onClick={() => onChoose(opt.mode)}
                className={`block w-full rounded-xl border p-3 text-left transition ${
                  active
                    ? "border-teal-600 bg-teal-50/60 shadow-xs"
                    : "border-slate-200 bg-white hover:border-teal-300 hover:bg-slate-50"
                }`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900">{opt.title}</span>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                      isOnnx
                        ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                        : "border-slate-200 bg-slate-50 text-slate-600"
                    }`}
                  >
                    {opt.badge}
                  </span>
                  {active && (
                    <span className="ml-auto text-[11px] font-semibold text-teal-700">当前选择</span>
                  )}
                </div>
                <p className="mt-1.5 text-xs leading-5 text-slate-700">{opt.description}</p>
                <p className="mt-1 text-[11px] leading-4 text-slate-500">{opt.detail}</p>
                {isOnnx && onnxLine && (
                  <p
                    data-testid="model-choice-onnx-status"
                    className={`mt-1.5 text-[11px] font-medium ${
                      onnxStatus?.ready
                        ? "text-emerald-700"
                        : onnxStatus?.error
                          ? "text-amber-700"
                          : "text-slate-500"
                    }`}
                  >
                    {onnxLine}
                  </p>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-slate-100 bg-slate-50 px-5 py-3">
          <span className="text-[11px] text-slate-500">所有模型都在本机推导指法，不会上传你的乐谱。</span>
          <button
            type="button"
            data-testid="model-choice-dismiss"
            onClick={onDismiss}
            className="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            先保持默认
          </button>
        </div>
      </div>
    </div>
  );
}
