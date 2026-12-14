import { useMemo, useState } from "react";
import { movementHint } from "./warningUtils";
import { PRIOR_LABELS, strengthLabel } from "./priorLabels";
import type {
  PriorMode,
  ScoreRepairOption,
  ScoreRepairSuggestion,
  SolveResult,
  TransitionCue,
} from "../domain/types";
import type { FreeAcousticState } from "../hooks/usePlaybackAndMidi";
import type { BatchScoreRepairSelection } from "../musicxml/repairWriter";
import type {
  PracticeAnalyticsState,
  PracticeProgressionEvaluation,
  PracticeRepeatRecommendation,
} from "../practice/practiceAnalytics";
import type { NoteDiffEntry } from "../store/useStudioStore";
import { AcousticProfileSlot } from "./AcousticProfileSlot";
import { PracticeReportDropdown } from "./PracticeReportDropdown";
import { ScoreRepairPanel } from "./ScoreRepairPanel";

export interface StudioStatusBarProps {
  scoreTitle: string;
  isResolving: boolean;
  status: string;
  solveResult: SolveResult | null;
  priorMode: PriorMode;
  priorLambda: number;
  priorFallbackReason: string | null;
  sortedWarnings: TransitionCue[];
  onSelectWarning: (cue: TransitionCue) => void;
  visibleRepairSuggestions: ScoreRepairSuggestion[];
  hasHighRiskRepair: boolean;
  repairPanelOpen: boolean;
  setRepairPanelOpen: React.Dispatch<React.SetStateAction<boolean>>;
  isApplyingRepair: boolean;
  onLocateRepairSuggestion: (suggestion: ScoreRepairSuggestion) => void;
  onApplyRepairOption: (suggestion: ScoreRepairSuggestion, option: ScoreRepairOption) => void;
  onApplyAllRepairs: (items: BatchScoreRepairSelection[]) => void;
  onDismissRepair: (repairId: string) => void;
  isFreeMode: boolean;
  freeAcousticState: FreeAcousticState | null;
  freeAcousticOpen: boolean;
  setFreeAcousticOpen: React.Dispatch<React.SetStateAction<boolean>>;
  freeAcousticCoachTip: string | null;
  onSelectMeasure: (measureIndex: number) => void;
  totalPracticeFaults: number;
  practiceAnalytics: PracticeAnalyticsState;
  handsRejoinSpeed: { from: number; to: number } | null;
  practiceReportOpen: boolean;
  setPracticeReportOpen: React.Dispatch<React.SetStateAction<boolean>>;
  practiceProgression: PracticeProgressionEvaluation;
  repeatRecommendations: PracticeRepeatRecommendation[];
  onResetPracticeAnalytics: () => void;
  onStepUpProgressionHand: () => void;
  onStepUpProgressionSpeed: () => void;
  onAdvanceProgressionMeasures: (startMeasureIndex: number, endMeasureIndex: number) => void;
  onApplyRepeatRecommendation: (
    rec: PracticeRepeatRecommendation,
    options: { applySpeedAndMode?: boolean },
  ) => void;
  lastDiff: NoteDiffEntry[];
  diffDropdownOpen: boolean;
  setDiffDropdownOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onSelectNote: (noteUid: string) => void;
}

export function StudioStatusBar({
  scoreTitle,
  isResolving,
  status,
  solveResult,
  priorMode,
  priorLambda,
  priorFallbackReason,
  sortedWarnings,
  onSelectWarning,
  visibleRepairSuggestions,
  hasHighRiskRepair,
  repairPanelOpen,
  setRepairPanelOpen,
  isApplyingRepair,
  onLocateRepairSuggestion,
  onApplyRepairOption,
  onApplyAllRepairs,
  onDismissRepair,
  isFreeMode,
  freeAcousticState,
  freeAcousticOpen,
  setFreeAcousticOpen,
  freeAcousticCoachTip,
  onSelectMeasure,
  totalPracticeFaults,
  practiceAnalytics,
  handsRejoinSpeed,
  practiceReportOpen,
  setPracticeReportOpen,
  practiceProgression,
  repeatRecommendations,
  onResetPracticeAnalytics,
  onStepUpProgressionHand,
  onStepUpProgressionSpeed,
  onAdvanceProgressionMeasures,
  onApplyRepeatRecommendation,
  lastDiff,
  diffDropdownOpen,
  setDiffDropdownOpen,
  onSelectNote,
}: StudioStatusBarProps) {
  const [activeWarning, setActiveWarning] = useState<TransitionCue | null>(null);
  const dangerCount = useMemo(() => sortedWarnings.filter(w => w.severity === "danger").length, [sortedWarnings]);
  const warnCount = sortedWarnings.length - dangerCount;
  const selected = activeWarning ? sortedWarnings.indexOf(activeWarning) : -1;
  const onStepWarning = (delta: -1 | 1) => {
    const length = sortedWarnings.length;
    if (!length) return;
    const base = selected < 0 && delta === -1 ? 0 : selected;
    const next = sortedWarnings[(base + delta + length) % length];
    setActiveWarning(next);
    onSelectWarning(next);
  };
  return (
    <div
      data-testid="top-status-warning-bar"
      className="studio-status relative flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600"
    >
      <div className="score-summary flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        {scoreTitle && (
          <span
            title={scoreTitle}
            className="max-w-[140px] truncate text-[13px] font-semibold text-slate-800 2xl:max-w-[200px]"
          >
            {scoreTitle}
          </span>
        )}
        {isResolving || status.startsWith("正在") || status === "错误" ? (
          <span className="truncate text-slate-600" title={status}>
            {status}
          </span>
        ) : (
          <span className="hidden truncate text-slate-500 xl:inline" title={status}>
            {status}
          </span>
        )}
        {solveResult && (
          <span className="hidden shrink-0 min-[1650px]:inline">
            <strong>换指提示:</strong> {solveResult.transitionCues.length}
          </span>
        )}
        {solveResult?.priorUsed && priorMode !== "classic" && (
          <span
            data-testid="prior-used-badge"
            title={`模型权重 ${priorLambda.toFixed(2)}`}
            className="hidden shrink-0 rounded-md bg-teal-50 px-2 py-1 text-[11px] font-medium text-teal-800 lg:inline"
          >
            {PRIOR_LABELS[priorMode]} · {strengthLabel(priorMode, priorLambda)}
          </span>
        )}
        {priorFallbackReason && (
          <span
            data-testid="status-prior-fallback-badge"
            className="shrink-0 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800"
          >
            模型不可用，使用经典算法
          </span>
        )}
      </div>

      <div className="status-badges flex max-w-full flex-wrap items-center gap-1.5">
        {solveResult && (
          <div
            data-testid="compact-warning-bar"
            className="inline-flex max-w-full flex-wrap items-center gap-1 whitespace-nowrap text-[11px]"
          >
            <span className={dangerCount ? "font-semibold text-red-700" : "text-slate-500"}>高风险 {dangerCount}</span>
            <span className="text-slate-300">·</span>
            <span className={warnCount ? "font-semibold text-amber-700" : "text-slate-500"}>警告 {warnCount}</span>
            {sortedWarnings.length > 0 && (
              <>
                <button
                  type="button"
                  data-testid="warning-prev-btn"
                  aria-label="上一条警告"
                  onClick={() => onStepWarning(-1)}
                  className="ml-1 rounded border border-slate-300 bg-white px-1.5 py-0.5 text-[10px] font-bold text-slate-700 hover:bg-slate-100"
                >
                  &lt;
                </button>
                <button
                  type="button"
                  data-testid="warning-next-btn"
                  aria-label="下一条警告"
                  onClick={() => onStepWarning(1)}
                  className="rounded border border-slate-300 bg-white px-1.5 py-0.5 text-[10px] font-bold text-slate-700 hover:bg-slate-100"
                >
                  &gt;
                </button>
                {selected >= 0 && activeWarning && (
                  <span
                    data-testid="active-warning-label"
                    title={activeWarning.spanContext === "release" ? activeWarning.label : undefined}
                    className="max-w-32 truncate font-medium text-slate-700"
                  >
                    第{activeWarning.measureIndex + 1}小节 {activeWarning.hand === "LH" ? "左手" : "右手"}{" "}
                    {movementHint(activeWarning)}
                  </span>
                )}
              </>
            )}
          </div>
        )}

        {visibleRepairSuggestions.length > 0 && (
          <div className="relative max-lg:static">
            <button
              type="button"
              data-testid="score-repair-toggle-btn"
              onClick={() => {
                setRepairPanelOpen((v) => !v);
                setDiffDropdownOpen(false);
              }}
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition ${
                hasHighRiskRepair
                  ? "border-red-300 bg-red-50 text-red-700 hover:bg-red-100"
                  : "border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100"
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  hasHighRiskRepair ? "bg-red-500" : "bg-amber-500"
                }`}
              />
              乐谱修复建议 {visibleRepairSuggestions.length}
            </button>
            {repairPanelOpen && (
              <ScoreRepairPanel
                suggestions={visibleRepairSuggestions}
                isApplying={isApplyingRepair}
                onLocateSuggestion={onLocateRepairSuggestion}
                onApplyOption={onApplyRepairOption}
                onApplyAll={onApplyAllRepairs}
                onDismissSuggestion={onDismissRepair}
                onClose={() => setRepairPanelOpen(false)}
              />
            )}
          </div>
        )}

        {isFreeMode && freeAcousticState && (
          <div className="relative max-lg:static">
            <button
              type="button"
              data-testid="free-acoustic-badge-btn"
              aria-expanded={freeAcousticOpen}
              onClick={() => {
                setFreeAcousticOpen((v) => !v);
                setPracticeReportOpen(false);
                setRepairPanelOpen(false);
                setDiffDropdownOpen(false);
              }}
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition ${
                freeAcousticState.profile.troubleMeasures.length > 0
                  ? "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100"
                  : "border-teal-300 bg-teal-50 text-teal-900 hover:bg-teal-100"
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  freeAcousticState.profile.timingEvennessStatus === "red"
                    ? "bg-rose-500"
                    : freeAcousticState.profile.troubleMeasures.length > 0
                      ? "bg-amber-500"
                      : "bg-emerald-500"
                }`}
              />
              声学画像 · m.{freeAcousticState.startMeasureIndex + 1}–{freeAcousticState.endMeasureIndex + 1}
            </button>
            {freeAcousticOpen && (
              <div
                data-testid="free-acoustic-popover"
                className="absolute right-0 top-full mt-1 z-40 w-[360px] max-w-[92vw] rounded-xl border border-slate-200 bg-white p-3 shadow-xl"
              >
                <div className="mb-2 flex items-center justify-between border-b border-slate-100 pb-1.5 text-xs">
                  <div>
                    <span className="font-semibold text-slate-900">
                      A-B Loop 声学画像（纯内存只读）
                    </span>
                    <span className="ml-2 text-[11px] text-slate-500">
                      m.{freeAcousticState.startMeasureIndex + 1}–{freeAcousticState.endMeasureIndex + 1} · 第{" "}
                      {freeAcousticState.passCount} 遍
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setFreeAcousticOpen(false)}
                    className="rounded px-1 text-slate-400 hover:text-slate-700"
                  >
                    ✕
                  </button>
                </div>
                <AcousticProfileSlot
                  profile={freeAcousticState.profile}
                  compact
                  onSelectTroubleMeasure={(mIdx) => {
                    onSelectMeasure(mIdx);
                    setFreeAcousticOpen(false);
                  }}
                />
                {freeAcousticCoachTip && (
                  <div
                    data-testid="free-acoustic-coach-tip"
                    className="mt-2 rounded-lg border border-teal-200 bg-teal-50/70 px-2.5 py-1.5 text-[11px] text-teal-950"
                  >
                    <span className="font-semibold">外部注意提示（0 ms）：</span>
                    <span>{freeAcousticCoachTip}</span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {(totalPracticeFaults > 0 || practiceAnalytics.completedPasses > 0 || handsRejoinSpeed) && (
          <PracticeReportDropdown
            open={practiceReportOpen}
            onToggle={() => {
              setPracticeReportOpen((v) => !v);
              setRepairPanelOpen(false);
              setDiffDropdownOpen(false);
            }}
            onClose={() => setPracticeReportOpen(false)}
            onReset={onResetPracticeAnalytics}
            practiceAnalytics={practiceAnalytics}
            totalPracticeFaults={totalPracticeFaults}
            handsRejoinSpeed={handsRejoinSpeed}
            practiceProgression={practiceProgression}
            repeatRecommendations={repeatRecommendations}
            onStepUpHand={onStepUpProgressionHand}
            onStepUpSpeed={onStepUpProgressionSpeed}
            onAdvanceMeasures={onAdvanceProgressionMeasures}
            onApplyRecommendation={onApplyRepeatRecommendation}
          />
        )}

        {lastDiff.length > 0 && (
          <div className="relative max-lg:static">
            <button
              type="button"
              data-testid="diff-summary-pill"
              onClick={() => {
                setDiffDropdownOpen((v) => !v);
                setRepairPanelOpen(false);
              }}
              className="inline-flex items-center gap-1 rounded-full border border-violet-300 bg-violet-50 px-2.5 py-0.5 text-[11px] font-semibold text-violet-800 hover:bg-violet-100"
            >
              <span className="h-2 w-2 rounded-full bg-violet-600" />
              已更新 {lastDiff.length} 个音符
            </button>
            {diffDropdownOpen && (
              <div
                data-testid="diff-dropdown"
                className="absolute right-0 top-full mt-1 z-40 max-h-56 w-64 overflow-y-auto rounded-lg border border-violet-200 bg-white p-2 shadow-lg"
              >
                <div className="mb-1 flex items-center justify-between text-[11px] font-semibold text-violet-900">
                  <span>指法变更对照</span>
                  <button
                    type="button"
                    onClick={() => setDiffDropdownOpen(false)}
                    className="text-slate-400 hover:text-slate-700"
                  >
                    ✕
                  </button>
                </div>
                <div className="space-y-1">
                  {lastDiff.map((d) => (
                    <button
                      key={d.noteUid}
                      type="button"
                      data-diff-note-uid={d.noteUid}
                      onClick={() => {
                        onSelectNote(d.noteUid);
                        setDiffDropdownOpen(false);
                      }}
                      className="flex w-full items-center justify-between rounded border border-violet-100 bg-violet-50/50 px-2 py-1 text-left text-[11px] text-violet-900 hover:bg-violet-100"
                    >
                      <span>
                        第{d.measureIndex + 1}小节 {d.pitchLabel} ({d.hand === "RH" ? "右手" : "左手"})
                      </span>
                      <span className="font-bold">
                        {d.before ?? "—"} → {d.after ?? "—"}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
