import type { MetronomeBeatEvent } from "../audio/metronome";
import type { BridgeWindowState } from "../guided/bridgeWindow";
import type {
  EhsActiveLookaheadPreset,
  EhsGhostOpacity,
  EhsProgressionPrompt,
} from "../guided/ehsController";
import type { ScaffoldingLevel } from "../guided/fadingScaffolding";
import type { GuidedSessionPhase, PianoCommandAction } from "../guided/pianoCommandKeys";
import type { Stage0State } from "../guided/stage0Controller";
import type { BottomSlotView } from "../store/useGuidedSessionStore";
import { EhsControlStrip } from "./EhsControlStrip";

export interface GuidedControlStripProps {
  sessionPhase: GuidedSessionPhase;
  activeMetronomeBeat: MetronomeBeatEvent | null;
  bridgeWindowState: BridgeWindowState | null;
  scaffoldingLevel: ScaffoldingLevel;
  scaffoldingSteppedDown: boolean;
  l3SilentBeatEnabled: boolean;
  ehsEnabled: boolean;
  ehsLookaheadPreset: EhsActiveLookaheadPreset;
  ehsGhostOpacity: EhsGhostOpacity;
  ehsProgressionPrompt: EhsProgressionPrompt | null;
  dualPitchDisabled: boolean;
  b0PeekDisabled: boolean;
  commandNotice: string | null;
  stage0State: Stage0State | null;
  cuesObscured: boolean;
  peekActive: boolean;
  bottomSlotView: BottomSlotView;
  onToggleL3SilentBeat: (enabled: boolean) => void;
  onToggleEhs: (enabled: boolean) => void;
  onChangePreset: (preset: EhsActiveLookaheadPreset) => void;
  onChangeGhostOpacity: (opacity: EhsGhostOpacity) => void;
  onAcceptProgression: () => void;
  onDismissProgression: () => void;
  onSkipBridgeWindow: () => void;
  onTriggerScaffoldingPeek: () => void;
  onExecuteCommandAction: (action: PianoCommandAction) => void;
}

export function GuidedControlStrip({
  sessionPhase,
  activeMetronomeBeat,
  bridgeWindowState,
  scaffoldingLevel,
  scaffoldingSteppedDown,
  l3SilentBeatEnabled,
  ehsEnabled,
  ehsLookaheadPreset,
  ehsGhostOpacity,
  ehsProgressionPrompt,
  dualPitchDisabled,
  b0PeekDisabled,
  commandNotice,
  stage0State,
  cuesObscured,
  peekActive,
  bottomSlotView,
  onToggleL3SilentBeat,
  onToggleEhs,
  onChangePreset,
  onChangeGhostOpacity,
  onAcceptProgression,
  onDismissProgression,
  onSkipBridgeWindow,
  onTriggerScaffoldingPeek,
  onExecuteCommandAction,
}: GuidedControlStripProps) {
  return (
    <div
      data-testid="guided-control-strip"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-teal-200 bg-white px-3 py-1 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        {sessionPhase === "playing" && activeMetronomeBeat?.isCountIn && (
          <span
            data-testid="guided-count-in-indicator"
            className="rounded border border-sky-300 bg-sky-50 px-2 py-0.5 text-[11px] font-semibold text-sky-900"
          >
            预备拍: {activeMetronomeBeat.countdownRemaining}
          </span>
        )}
        {bridgeWindowState && (
          <span
            data-testid="guided-bridge-status"
            className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-950"
          >
            {bridgeWindowState.phase === "linked-verify"
              ? `双块联排检验 · 恢复原速 ${bridgeWindowState.activeSpeed.toFixed(2)}×`
              : `Bridge Window 接缝桥接 · 顺畅 ${bridgeWindowState.smoothPassesDone}/${bridgeWindowState.requiredSmoothPasses} · ${bridgeWindowState.activeSpeed.toFixed(2)}×`}
          </span>
        )}
        <span
          data-testid="guided-scaffolding-badge"
          className="rounded-full border border-teal-300 bg-teal-50 px-2 py-0.5 text-[11px] font-semibold text-teal-900"
        >
          L{scaffoldingLevel}
          {scaffoldingSteppedDown ? " · 已自动退降1级" : ""}
        </span>
        {scaffoldingLevel === 3 && (
          <label className="inline-flex cursor-pointer items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-700">
            <input
              type="checkbox"
              data-testid="guided-l3-silent-beat-toggle"
              checked={l3SilentBeatEnabled}
              onChange={(e) => onToggleL3SilentBeat(e.target.checked)}
              className="h-3 w-3 accent-teal-600"
            />
            <span>L3 静音跟拍 (仅Count-In)</span>
          </label>
        )}
        <EhsControlStrip
          scaffoldingLevel={scaffoldingLevel}
          sessionPhase={sessionPhase}
          ehsEnabled={ehsEnabled}
          ehsLookaheadPreset={ehsLookaheadPreset}
          ehsGhostOpacity={ehsGhostOpacity}
          progressionPrompt={ehsProgressionPrompt}
          onToggleEhs={onToggleEhs}
          onChangePreset={onChangePreset}
          onChangeGhostOpacity={onChangeGhostOpacity}
          onAcceptProgression={onAcceptProgression}
          onDismissProgression={onDismissProgression}
        />
        {dualPitchDisabled && (
          <span
            data-testid="guided-dual-pitch-notice"
            className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900"
          >
            当前块包含 A0+A#0，已自动禁用双键紧急暂停，请使用触控暂停
          </span>
        )}
        {b0PeekDisabled && (
          <span
            data-testid="guided-b0-conflict-notice"
            className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900"
          >
            当前块包含 B0，已自动禁用演奏态 B0 偷看，请使用触控「偷看指法」
          </span>
        )}
        {commandNotice && (
          <span
            data-testid="guided-command-notice"
            className="rounded bg-teal-50 px-2 py-0.5 text-[11px] font-medium text-teal-900"
          >
            {commandNotice}
          </span>
        )}
        {sessionPhase === "stage0" && stage0State && (
          <span
            data-testid="guided-stage0-progress"
            className="text-[11px] font-medium text-slate-600"
          >
            Stage 0 落键步进: {stage0State.currentStepIndex + 1}/
            {Math.max(1, stage0State.steps.length)} · 尝试 {stage0State.passAttempts + 1}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {bridgeWindowState && (
          <button
            type="button"
            data-testid="guided-skip-bridge-btn"
            onClick={onSkipBridgeWindow}
            className="min-h-[44px] min-w-[44px] rounded-lg border border-amber-400 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-950 hover:bg-amber-100"
          >
            跳过接缝桥接 (C8)
          </button>
        )}
        {sessionPhase === "playing" && cuesObscured && (
          <button
            type="button"
            data-testid="guided-peek-fingerings-btn"
            onClick={onTriggerScaffoldingPeek}
            className="min-h-[44px] min-w-[44px] rounded-lg border border-teal-400 bg-teal-50 px-3 py-1.5 text-xs font-semibold text-teal-900 hover:bg-teal-100"
          >
            {peekActive ? "指法闪现中…" : "偷看指法 1.5s (B0)"}
          </button>
        )}
        {sessionPhase === "stage0" || sessionPhase === "playing" ? (
          <button
            type="button"
            data-testid="guided-cmd-pause-btn"
            onClick={() => onExecuteCommandAction("emergency-pause")}
            className="min-h-[44px] min-w-[44px] rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100"
          >
            暂停 (A0+A#0)
          </button>
        ) : (
          <>
            <button
              type="button"
              data-testid="guided-cmd-replay-btn"
              onClick={() => onExecuteCommandAction("replay-chunk")}
              className="min-h-[44px] min-w-[44px] rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              重练本块 (A0)
            </button>
            <button
              type="button"
              data-testid="guided-cmd-toggle-view-btn"
              onClick={() => onExecuteCommandAction("toggle-view")}
              className="min-h-[44px] min-w-[44px] rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              {bottomSlotView === "piano" ? "查看延迟反馈 (B0)" : "查看指法与 88 键 (B0)"}
            </button>
            <button
              type="button"
              data-testid="guided-cmd-continue-btn"
              onClick={() => onExecuteCommandAction("continue-next")}
              className="min-h-[44px] min-w-[44px] rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-700"
            >
              {sessionPhase === "paused" ? "继续 (C8)" : "下一块 (C8)"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
