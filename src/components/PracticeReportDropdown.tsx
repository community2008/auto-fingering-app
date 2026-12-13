import type {
  PracticeAnalyticsState,
  PracticeProgressionEvaluation,
  PracticeRepeatRecommendation,
} from "../practice/practiceAnalytics";

export interface PracticeReportDropdownProps {
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  onReset: () => void;
  practiceAnalytics: PracticeAnalyticsState;
  totalPracticeFaults: number;
  handsRejoinSpeed: { from: number; to: number } | null;
  practiceProgression: PracticeProgressionEvaluation;
  repeatRecommendations: PracticeRepeatRecommendation[];
  onStepUpHand: () => void;
  onStepUpSpeed: () => void;
  onAdvanceMeasures: (startMeasureIndex: number, endMeasureIndex: number) => void;
  onApplyRecommendation: (
    rec: PracticeRepeatRecommendation,
    options: { applySpeedAndMode?: boolean },
  ) => void;
}

export function PracticeReportDropdown({
  open,
  onToggle,
  onClose,
  onReset,
  practiceAnalytics,
  totalPracticeFaults,
  handsRejoinSpeed,
  practiceProgression,
  repeatRecommendations,
  onStepUpHand,
  onStepUpSpeed,
  onAdvanceMeasures,
  onApplyRecommendation,
}: PracticeReportDropdownProps) {
  const { totalStepsCompleted, firstTryCleanSteps } = practiceAnalytics;
  const accuracy = totalStepsCompleted > 0
    ? `一次准确率 ${Math.round(100 * firstTryCleanSteps / totalStepsCompleted)}%`
    : "尚未完成第一步";
  return (
    <div className="relative max-lg:static">
      <button
        type="button"
        data-testid="practice-report-toggle-btn"
        aria-expanded={open}
        onClick={onToggle}
        className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition ${
          repeatRecommendations.length > 0
            ? "border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100"
            : "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
        }`}
      >
        <span
          className={`h-2 w-2 rounded-full ${
            repeatRecommendations.length > 0 ? "bg-rose-500" : "bg-emerald-500"
          }`}
        />
        <span>
          练习状态 · 已练 {practiceAnalytics.completedPasses} 遍 · {accuracy}
          {handsRejoinSpeed && " · 合手调速"}
          {practiceProgression.isFluent ? " · 已流畅" : ""}
          {repeatRecommendations.length > 0 ? ` · ${repeatRecommendations.length} 处易错段` : ""}
        </span>
      </button>

      {open && (
        <div
          data-testid="practice-report-dropdown"
          className="absolute right-0 top-full mt-1 z-40 w-96 max-h-[70dvh] overflow-y-auto rounded-xl border border-slate-200 bg-white p-3 shadow-xl"
        >
          <div className="mb-2 flex items-center justify-between border-b border-slate-100 pb-1.5">
            <div>
              <div className="text-xs font-semibold text-slate-900">练习进展与建议</div>
              <div className="text-[11px] text-slate-500">
                已完成 {practiceAnalytics.completedPasses} 遍（{totalStepsCompleted} 步） · 累计失误 {totalPracticeFaults} 次 · {accuracy}
              </div>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="practice-report-reset-btn"
                onClick={onReset}
                className="rounded border border-slate-200 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 hover:bg-slate-100"
              >
                重置统计
              </button>
              <button
                type="button"
                data-testid="practice-report-close-btn"
                aria-label="关闭练习报告"
                onClick={onClose}
                className="rounded px-1 text-slate-400 hover:text-slate-700"
              >
                ✕
              </button>
            </div>
          </div>

          {handsRejoinSpeed && (
            <p className="mb-2 rounded-lg bg-slate-50 p-2 text-[11px] text-slate-700">
              切回双手时自动补偿 −12%：{Number(handsRejoinSpeed.from.toFixed(2))}x →{" "}
              {Number(handsRejoinSpeed.to.toFixed(2))}x（受最低速度限制）。
            </p>
          )}

          {/* Optional suggestions for the active exercise range */}
          <div
            data-testid="practice-progression-card"
            data-progression-stage={practiceProgression.stage}
            className={`mb-2.5 rounded-lg border p-2.5 text-[11px] ${
              practiceProgression.isFluent
                ? "border-emerald-300 bg-emerald-50/80 text-emerald-950"
                : "border-indigo-200 bg-indigo-50/60 text-slate-800"
            }`}
          >
            <div className="font-semibold">{practiceProgression.headline}</div>
            <p className="mt-1 leading-relaxed opacity-90">{practiceProgression.detail}</p>

            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {practiceProgression.stage === "step-up-hand" && (
                <button
                  type="button"
                  data-testid="progression-restore-hands-btn"
                  onClick={onStepUpHand}
                  className="rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700"
                >
                  一键切回「双手合练」
                </button>
              )}
              {practiceProgression.stage === "step-up-speed" && (
                <button
                  type="button"
                  data-testid="progression-restore-speed-btn"
                  onClick={onStepUpSpeed}
                  className="rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700"
                >
                  一键提速至{" "}
                  {Number((practiceProgression.recommendedNextSpeedMultiplier ?? 1).toFixed(2))}x
                </button>
              )}
              {practiceProgression.canAdvanceToNextMeasure &&
                practiceProgression.nextStartMeasureIndex !== null &&
                practiceProgression.nextEndMeasureIndex !== null && (
                  <>
                    <button
                      type="button"
                      data-testid="progression-next-measure-btn"
                      onClick={() =>
                        onAdvanceMeasures(
                          practiceProgression.nextStartMeasureIndex!,
                          practiceProgression.nextEndMeasureIndex!,
                        )
                      }
                      className={`rounded-md px-2.5 py-1 text-[11px] font-medium ${
                        practiceProgression.stage === "ready-next-measure"
                          ? "bg-emerald-600 text-white hover:bg-emerald-700"
                          : "border border-emerald-300 bg-white text-emerald-800 hover:bg-emerald-100"
                      }`}
                    >
                      进入第 {practiceProgression.nextStartMeasureIndex + 1}
                      {practiceProgression.nextEndMeasureIndex >
                      practiceProgression.nextStartMeasureIndex
                        ? `–${practiceProgression.nextEndMeasureIndex + 1}`
                        : ""}{" "}
                      小节 →
                    </button>
                    {practiceProgression.bridgeStartMeasureIndex !== null &&
                      practiceProgression.bridgeEndMeasureIndex !== null && (
                        <button
                          type="button"
                          data-testid="progression-bridge-measure-btn"
                          onClick={() =>
                            onAdvanceMeasures(
                              practiceProgression.bridgeStartMeasureIndex!,
                              practiceProgression.bridgeEndMeasureIndex!,
                            )
                          }
                          className="rounded-md border border-emerald-300 bg-white px-2 py-1 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100"
                        >
                          跨小节衔接 (第 {practiceProgression.bridgeStartMeasureIndex + 1}–
                          {practiceProgression.bridgeEndMeasureIndex + 1} 小节)
                        </button>
                      )}
                  </>
                )}
            </div>
          </div>

          {practiceProgression.sectionPaceSuggestions.length > 0 && (
            <div className="mb-2.5 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-[11px] text-slate-700">
              <div className="font-semibold">分段速度建议</div>
              <ul className="mt-1 max-h-24 space-y-0.5 overflow-y-auto">
                {practiceProgression.sectionPaceSuggestions.map((section) => (
                  <li key={section.startMeasureIndex}>
                    第 {section.startMeasureIndex + 1}
                    {section.endMeasureIndex > section.startMeasureIndex
                      ? `–${section.endMeasureIndex + 1}`
                      : ""}
                    小节可从 {section.practicedSpeed}x 试着提至 {section.suggestedSpeed}x
                  </li>
                ))}
              </ul>
            </div>
          )}

          {repeatRecommendations.length === 0 ? (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-2.5 text-[11px] text-emerald-800">
              目前没有需要单独重练的易错段。
            </div>
          ) : (
            <div className="max-h-72 space-y-2 overflow-y-auto">
              {repeatRecommendations.map((rec, idx) => (
                <div
                  key={rec.id}
                  data-testid={`practice-recommendation-${idx}`}
                  className="rounded-lg border border-rose-200 bg-rose-50/40 p-2.5 text-[11px]"
                >
                  <div className="flex items-center justify-between gap-2 font-semibold text-slate-900">
                    <span>
                      #{idx + 1} {rec.headline}
                    </span>
                  </div>
                  <p className="mt-1 leading-relaxed text-slate-600">{rec.prescription}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid={`practice-rec-loop-btn-${idx}`}
                      onClick={() =>
                        onApplyRecommendation(rec, {
                          applySpeedAndMode: false,
                        })
                      }
                      className="rounded-md bg-indigo-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-indigo-700"
                    >
                      循环第 {rec.startMeasureIndex + 1}
                      {rec.endMeasureIndex > rec.startMeasureIndex
                        ? `–${rec.endMeasureIndex + 1}`
                        : ""}{" "}
                      小节
                    </button>
                    {(rec.recommendedSpeedMultiplier !== null ||
                      rec.recommendedPracticeMode !== null ||
                      rec.recommendMetronome) && (
                      <button
                        type="button"
                        data-testid={`practice-rec-guided-btn-${idx}`}
                        onClick={() =>
                          onApplyRecommendation(rec, {
                            applySpeedAndMode: true,
                          })
                        }
                        className="rounded-md border border-rose-300 bg-white px-2 py-1 text-[11px] font-medium text-rose-800 hover:bg-rose-100"
                      >
                        一键应用建议并循环
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
