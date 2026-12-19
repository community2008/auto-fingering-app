import type { MotorChunk } from "../chunking/types";
import type { PracticeMode } from "../domain/types";
import type { GuidedSessionPhase } from "../guided/pianoCommandKeys";
import type { MidiConnectionState } from "../midi/webMidi";
import { PracticeModeSelector, StudioSettingsButton } from "./StudioHeaderControls";

export interface GuidedSessionHeaderProps {
  pieceTitle: string;
  sessionPhase: GuidedSessionPhase;
  activeChunk: MotorChunk | null;
  queueIndex: number;
  queueLength: number;
  isDynamicPoolLoop?: boolean;
  poolRoundNumber?: number;
  canEnterSummaryEarly?: boolean;
  timeBoxMinutes: number;
  remainingMinutes: number;
  effectivePracticeMode: PracticeMode;
  isSingleStaff: boolean;
  midiState: MidiConnectionState;
  onChangePracticeMode: (mode: PracticeMode) => void;
  onSuspendForFingering: () => void;
  onEndSession: () => void;
  onOpenSettings: () => void;
  onGoHome?: () => void;
}

const PHASE_LABELS: Record<GuidedSessionPhase, string> = {
  idle: "空闲",
  launch: "准备开练",
  stage0: "Stage 0 · Waiting Mode 落键",
  playing: "定速连贯演奏",
  "micro-rest": "Micro-Rest · 清醒微休息",
  audiation: "Audiation · 待命预演",
  "macro-rest": "Macro-Rest",
  paused: "已暂停",
  suspended: "已挂起",
  summary: "本轮小结",
};

/**
 * Slim in-session header strip for Guided Session: collapses heavy editing chrome
 * while retaining orthogonal PracticeMode switching, Suspend-for-Fingering, and End Session.
 */
export function GuidedSessionHeader({
  pieceTitle,
  sessionPhase,
  activeChunk,
  queueIndex,
  queueLength,
  isDynamicPoolLoop = false,
  poolRoundNumber = 1,
  canEnterSummaryEarly = false,
  timeBoxMinutes,
  remainingMinutes,
  effectivePracticeMode,
  isSingleStaff,
  midiState,
  onChangePracticeMode,
  onSuspendForFingering,
  onEndSession,
  onOpenSettings,
  onGoHome,
}: GuidedSessionHeaderProps) {
  const isPracticing = sessionPhase !== "launch" && sessionPhase !== "idle";

  return (
    <header
      data-testid="guided-session-header"
      data-session-phase={sessionPhase}
      className="studio-header px-3.5 py-1.5 text-xs"
    >
      <div className="mx-auto flex max-w-[1572px] flex-wrap items-center justify-between gap-2">
        <div className="flex max-w-full flex-wrap items-center gap-2">
          <img width="30" height="30" src="/piano.svg" alt="" />
          <span
            data-testid="studio-mode-badge"
            className="text-sm font-bold text-teal-900"
          >
            科学练琴
          </span>
          <span className="max-w-48 truncate text-xs font-semibold text-slate-700" title={pieceTitle}>
            {pieceTitle || "当前乐谱"}
          </span>
          <span
            data-testid="guided-phase-badge"
            className="rounded-md bg-teal-50 px-2 py-1 font-medium text-teal-800"
          >
            {PHASE_LABELS[sessionPhase]}
          </span>
          {isPracticing && activeChunk && (
            <span
              data-testid="guided-active-chunk-label"
              className="rounded-md bg-white/90 px-2 py-0.5 text-[11px] font-medium text-slate-700"
            >
              {isDynamicPoolLoop
                ? `第 ${queueIndex + 1} 块 · 池第 ${Math.max(1, poolRoundNumber)} 轮`
                : `块 ${queueIndex + 1}/${Math.max(1, queueLength)}`}{" "}
              · m.{activeChunk.startMeasureIndex + 1}
              {activeChunk.endMeasureIndex > activeChunk.startMeasureIndex
                ? `–${activeChunk.endMeasureIndex + 1}`
                : ""}
            </span>
          )}
          <span className="text-[11px] text-slate-600">
            共 {timeBoxMinutes} 分钟 · 剩余 {Math.max(0, remainingMinutes)} 分钟
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <PracticeModeSelector
            mode={effectivePracticeMode}
            singleStaff={isSingleStaff}
            onChange={onChangePracticeMode}
          />

          {isPracticing && (
            <button
              type="button"
              data-testid="guided-suspend-btn"
              onClick={onSuspendForFingering}
              className="min-h-9 whitespace-nowrap rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100"
            >
              暂离调指法
            </button>
          )}

          <button
            type="button"
            data-testid="guided-end-session-btn"
            onClick={onEndSession}
            className="min-h-9 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            {sessionPhase === "summary"
              ? "返回自由模式"
              : canEnterSummaryEarly
                ? "结束并小结"
                : "结束本次会话"}
          </button>

          {onGoHome && (
            <button
              type="button"
              data-testid="go-home-btn"
              className="nav-action"
              title="返回主页（停止当前播放和练习）"
              aria-label="返回主页"
              onClick={onGoHome}
            >
              <span>返回主页</span>
            </button>
          )}
          <StudioSettingsButton midiState={midiState} onClick={onOpenSettings} />
        </div>
      </div>
    </header>
  );
}

export interface GuidedResumePillProps {
  remainingMinutes: number;
  queueIndex: number;
  queueLength: number;
  onResume: () => void;
  onEndSession: () => void;
}

/**
 * Persistent Free Studio header pill shown whenever a Guided Session is suspended for Finger Anchor edits.
 */
export function GuidedResumePill({
  remainingMinutes,
  queueIndex,
  queueLength,
  onResume,
  onEndSession,
}: GuidedResumePillProps) {
  return (
    <div
      data-testid="guided-resume-banner"
      className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-lg bg-teal-50 p-0.5 text-xs"
    >
      <button
        type="button"
        data-testid="guided-resume-pill"
        onClick={onResume}
        className="min-h-8 rounded-md bg-teal-700 px-2.5 py-1 text-xs font-semibold text-white hover:bg-teal-800"
      >
        恢复科学练琴 · 块 {queueIndex + 1}/{Math.max(1, queueLength)} · 剩 {Math.max(0, remainingMinutes)} min
      </button>
      <button
        type="button"
        data-testid="guided-end-suspended-btn"
        onClick={onEndSession}
        className="rounded-full px-2 py-1 text-[11px] font-medium text-teal-900 hover:bg-teal-100"
      >
        结束本次会话
      </button>
    </div>
  );
}
