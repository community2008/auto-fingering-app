import type {
  ChunkJunction,
  MacroSection,
  MotorChunk,
  PassageCluster,
} from "../chunking/types";
import {
  DEFAULT_MAX_INTERVAL_DAYS,
  diffLocalDateDays,
  timestampToUtcDateKey,
} from "../guided/motorFsrs";
import type { SessionPlan } from "../guided/sessionPlanner";
import type { GuidedTimeBoxMinutes } from "../store/useGuidedSessionStore";

export interface GuidedSessionLaunchCardProps {
  pieceTitle: string;
  macroSections: MacroSection[];
  motorChunks: MotorChunk[];
  passageClusters: PassageCluster[];
  chunkJunctions: ChunkJunction[];
  sessionPlan?: SessionPlan | null;
  timeBoxMinutes: GuidedTimeBoxMinutes;
  selectedMacroSectionId: string | null;
  blindColdProbeEnabled?: boolean;
  performanceDateKey?: string | null;
  currentLocalDateKey?: string;
  onSelectTimeBox: (minutes: GuidedTimeBoxMinutes) => void;
  onSelectMacroSection: (sectionId: string | null) => void;
  onToggleBlindColdProbe?: () => void;
  onStartSession: () => void;
  onStartQuickTriage?: () => void;
  onStartColdProbeDrill?: () => void;
  onBackToFreeStudio: () => void;
  onFocusChunkEditor?: () => void;
}

const TIME_BOX_OPTIONS: readonly GuidedTimeBoxMinutes[] = [15, 25, 40];

/**
 * Single-piece Guided Session launch card: configures time-box preset (15 / 25 / 40 min),
 * MacroSection filter, PassageCluster repetition leverage summary, initial MotorChunk queue
 * preview, and pre-launch chunk/cue editing access without any multi-piece dashboard.
 */
export function GuidedSessionLaunchCard({
  pieceTitle,
  macroSections,
  motorChunks,
  passageClusters,
  chunkJunctions,
  sessionPlan = null,
  timeBoxMinutes,
  selectedMacroSectionId,
  blindColdProbeEnabled = false,
  performanceDateKey = null,
  currentLocalDateKey,
  onSelectTimeBox,
  onSelectMacroSection,
  onToggleBlindColdProbe,
  onStartSession,
  onStartQuickTriage,
  onStartColdProbeDrill,
  onBackToFreeStudio,
  onFocusChunkEditor,
}: GuidedSessionLaunchCardProps) {
  const filteredChunks =
    selectedMacroSectionId !== null
      ? motorChunks.filter((c) => c.sectionId === selectedMacroSectionId)
      : motorChunks;
  const previewChunks =
    sessionPlan && sessionPlan.items.length > 0
      ? sessionPlan.items.slice(0, 6).map((item) => item.chunk)
      : (filteredChunks.length > 0 ? filteredChunks : motorChunks).slice(0, 6);

  const highRiskCount = chunkJunctions.filter((j) => j.isHighRisk).length;
  const totalSavedMeasures = passageClusters.reduce((sum, cluster) => {
    const first = cluster.instances[0];
    const protoMeasures = first ? first.endMeasureIndex - first.startMeasureIndex + 1 : 0;
    return sum + Math.max(0, cluster.totalCoveredMeasures - protoMeasures);
  }, 0);
  const topLeverage = passageClusters.reduce((best, c) => Math.max(best, c.leverageRatio), 1);
  const perfCountdown = (() => {
    if (!performanceDateKey) return null;
    const todayKey =
      currentLocalDateKey ?? timestampToUtcDateKey(Date.now(), new Date().getTimezoneOffset());
    const daysUntil = diffLocalDateDays(todayKey, performanceDateKey);
    if (daysUntil < 0) return null;
    const maxCap =
      daysUntil <= 1
        ? 1
        : Math.min(DEFAULT_MAX_INTERVAL_DAYS, Math.max(1, Math.floor(daysUntil * 0.8)));
    return { daysUntil, maxCap };
  })();

  return (
    <section
      data-testid="guided-launch-card"
      aria-label="科学练琴启动卡"
      className="guided-plan max-h-[44dvh] shrink-0 overflow-y-auto rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
    >
      <div className="plan-heading flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-teal-900">
              <span className="plan-title">{pieceTitle || "当前乐谱"} · </span>练习计划
            </h2>
            {perfCountdown && (
              <span
                data-testid="guided-launch-performance-countdown"
                className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900"
              >
                {perfCountdown.daysUntil === 0
                  ? "今日演出 · 间隔收紧至 1 天"
                  : `距演出 ${perfCountdown.daysUntil} 天 · 上限 ${perfCountdown.maxCap} 天`}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            先逐拍练习，一遍准确率达到 90% 或练满 2 分钟后，进入定速演奏与短暂休息。
          </p>
        </div>

        <div className="flex items-center gap-2">
          {onFocusChunkEditor && (
            <button
              type="button"
              data-testid="guided-launch-edit-chunks-btn"
              onClick={onFocusChunkEditor}
              className="min-h-10 rounded-lg border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              编辑组块与锚点
            </button>
          )}
          <button
            type="button"
            data-testid="guided-launch-back-free-btn"
            onClick={onBackToFreeStudio}
            className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            返回自由练习
          </button>
        </div>
      </div>

      <div className="plan-options mt-3 grid grid-cols-3 gap-2">
        {/* Time-box preset */}
        <div className="rounded-lg bg-slate-50 p-3">
          <div className="text-xs font-semibold text-slate-700">练习时长</div>
          <div className="mt-1.5 flex items-center gap-1.5" role="group" aria-label="练琴时长">
            {TIME_BOX_OPTIONS.map((mins) => {
              const active = timeBoxMinutes === mins;
              return (
                <button
                  key={mins}
                  type="button"
                  data-testid={`guided-timebox-${mins}`}
                  aria-pressed={active}
                  onClick={() => onSelectTimeBox(mins)}
                  className={`min-h-10 flex-1 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition ${
                    active
                      ? "border-teal-600 bg-teal-600 text-white shadow-xs"
                      : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                  }`}
                >
                  {mins} 分钟
                </button>
              );
            })}
          </div>
        </div>

        {/* PassageCluster repetition leverage summary */}
        <div
          data-testid="guided-leverage-summary"
          className="plan-leverage rounded-lg bg-slate-50 p-3"
        >
          <div className="text-xs font-semibold text-slate-700">重复乐段与衔接</div>
          {passageClusters.length > 0 ? (
            <div className="mt-1.5 space-y-1 text-xs text-slate-700">
              <div className="flex items-center justify-between">
                <span>找到 {passageClusters.length} 组重复乐段</span>
                <span className="rounded bg-teal-100 px-1.5 py-0.5 text-[11px] font-semibold text-teal-800">
                  最高 {topLeverage.toFixed(1)}× 复用
                </span>
              </div>
              <div className="text-[11px] text-slate-500">
                可复用约 {totalSavedMeasures} 个重复小节 · 高风险衔接 {highRiskCount} 处
              </div>
            </div>
          ) : (
            <div className="mt-1.5 text-xs text-slate-500">
              无大段重复 · 共 {motorChunks.length} 个组块，高风险衔接 {highRiskCount} 处
            </div>
          )}
        </div>

        {/* MacroSection selector */}
        <div className="rounded-lg bg-slate-50 p-3">
          <label
            htmlFor="guided-macro-section-select"
            className="block text-xs font-semibold text-slate-700"
          >
            练习范围
          </label>
          <select
            id="guided-macro-section-select"
            data-testid="guided-macro-section-select"
            value={selectedMacroSectionId ?? "__all__"}
            onChange={(e) =>
              onSelectMacroSection(e.target.value === "__all__" ? null : e.target.value)
            }
            className="mt-1.5 min-h-10 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
          >
            <option value="__all__">
              全曲（{macroSections.length} 个乐段 / {motorChunks.length} 块）
            </option>
            {macroSections.map((sec) => (
              <option key={sec.sectionId} value={sec.sectionId}>
                {sec.label}（m.{sec.startMeasureIndex + 1}–{sec.endMeasureIndex + 1} ·{" "}
                {sec.chunkIds.length} 块）
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Initial queue preview + primary CTA */}
      <div className="plan-actions mt-3 flex flex-wrap items-center justify-between gap-3">
        <div
          data-testid="guided-queue-preview"
          className="plan-queue flex flex-wrap items-center gap-1.5 text-xs"
        >
          <span className="font-medium text-slate-600">练习顺序</span>
          {previewChunks.length === 0 ? (
            <span className="text-slate-400">正在生成组块队列…</span>
          ) : (
            previewChunks.map((chunk, idx) => (
              <span
                key={`${chunk.chunkId}-${idx}`}
                data-testid={`guided-preview-chunk-${chunk.chunkId}`}
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                  idx === 0
                    ? "border-teal-300 bg-teal-50 text-teal-900"
                    : "border-slate-200 bg-slate-50 text-slate-700"
                }`}
              >
                组块 {chunk.index + 1} · m.{chunk.startMeasureIndex + 1}
                {chunk.endMeasureIndex > chunk.startMeasureIndex
                  ? `–${chunk.endMeasureIndex + 1}`
                  : ""}
              </span>
            ))
          )}
          {filteredChunks.length > previewChunks.length && (
            <span className="text-[11px] text-slate-500">
              +{filteredChunks.length - previewChunks.length} 块
            </span>
          )}
        </div>

        <div className="plan-buttons flex flex-wrap items-center gap-2">
          {onToggleBlindColdProbe && (
            <label
              data-testid="guided-cold-probe-blind-label"
              className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              <input
                type="checkbox"
                data-testid="guided-cold-probe-blind-toggle"
                checked={blindColdProbeEnabled}
                onChange={onToggleBlindColdProbe}
                className="h-3.5 w-3.5 rounded border-slate-300 text-teal-600"
              />
              <span title="隐藏乐谱">盲考<span className="blind-detail">（隐藏乐谱）</span></span>
            </label>
          )}
          {onStartColdProbeDrill && (
            <button
              type="button"
              data-testid="guided-cold-probe-btn"
              disabled={motorChunks.length === 0}
              onClick={onStartColdProbeDrill}
              className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              冷启动专项测验
            </button>
          )}
          {onStartQuickTriage && (
            <button
              type="button"
              data-testid="guided-quick-triage-btn"
              disabled={motorChunks.length === 0}
              onClick={onStartQuickTriage}
              className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              全曲快速分诊
            </button>
          )}
          <button
            type="button"
            data-testid="guided-start-session-btn"
            disabled={previewChunks.length === 0}
            onClick={onStartSession}
            className="plan-start min-h-10 rounded-lg bg-teal-700 px-4 py-2 text-[13px] font-semibold text-white shadow-xs hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            开始 {timeBoxMinutes} 分钟练习 <span className="font-normal text-teal-50">· 按 C8 或弹奏首音</span>
          </button>
        </div>
      </div>

      {sessionPlan && (
        <div
          data-testid="guided-session-plan-summary"
          className="plan-summary mt-2 rounded-lg border border-teal-100 bg-teal-50/50 px-2.5 py-1.5 text-[11px] text-teal-900"
        >
          {sessionPlan.summaryText}
        </div>
      )}
    </section>
  );
}
