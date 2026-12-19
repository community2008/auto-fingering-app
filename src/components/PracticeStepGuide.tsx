import { useMemo } from "react";
import type { PracticePassSummary } from "../practice/practiceAnalytics";
import type { PlaybackState } from "../audio/playbackEngine";
import type { Hand, OnsetSlice, PracticeStep, SolveResult, TransitionCue, WaitingModeState } from "../domain/types";
import { midiToPitchLabel } from "../solver/keyboard";
import { StudioIcon } from "./StudioIcon";
import { movementHint } from "./warningUtils";

interface Props {
  current?: PracticeStep;
  next?: PracticeStep;
  firstIndex: number;
  lastIndex: number;
  slices: OnsetSlice[];
  solution: SolveResult;
  hideFingers: boolean;
  waiting?: WaitingModeState;
  playbackState: PlaybackState;
  completed: boolean;
  lastPass: PracticePassSummary | null;
  lastWrong: number | null;
  loopingMeasure: boolean;
  onMove: (direction: -1 | 1) => void;
  onPreview: () => void;
  previewState: "idle" | "loading" | "failed";
  onLoopMeasure: (measureIndex: number) => void;
  onReplay: () => void;
}

const hands: Hand[] = ["LH", "RH"];
const fingerNames = ["", "拇指", "食指", "中指", "无名指", "小指"];

function feedbackLabel(waiting: WaitingModeState, playback: PlaybackState): string {
  if (playback === "stopped") return "点跟弹开始";
  if (playback === "paused") return "弹对开始";
  if (waiting.tainted) return "松开重弹";
  return waiting.lastResetReason === "early-release" ? "时值不足" : "已弹";
}

export function PracticeStepGuide({
  current, next, firstIndex, lastIndex, slices, solution, hideFingers, waiting, playbackState, completed,
  lastPass, lastWrong, loopingMeasure, onMove, onPreview, previewState, onLoopMeasure, onReplay,
}: Props) {
  const cueByNote = useMemo(() => {
    const bySlice = new Map<string, TransitionCue>();
    const priority = { info: 0, warn: 1, danger: 2 };
    for (const cue of solution.transitionCues) {
      const current = bySlice.get(cue.sliceId);
      if (!current || priority[current.severity] < priority[cue.severity]) bySlice.set(cue.sliceId, cue);
    }
    const byNote = new Map<string, string>();
    for (const slice of slices) {
      const cue = bySlice.get(slice.sliceId);
      if (cue) for (const n of slice.notes) byNote.set(n.noteUid, movementHint(cue));
    }
    return byNote;
  }, [slices, solution]);

  if (!current) return (
    <div className="step-guide" role="status">这段没有需要弹的音，可切换练习手或调整循环范围。</div>
  );
  const retry = lastPass?.retryMeasureIndex;
  if (completed) return (
    <div className="step-guide step-finished" data-testid="step-complete">
      <strong role="status">本遍完成{lastPass && ` · ${lastPass.cleanSteps}/${lastPass.steps} 步一次弹对`}</strong>
      <button type="button" data-testid="step-restart" onClick={onReplay}><StudioIcon name="start" size={14} />再练一遍</button>
      {retry != null && (
        <button type="button" data-testid="step-retry" onClick={() => onLoopMeasure(retry)}>
          <StudioIcon name="repeat" size={14} />重练第 {retry + 1} 小节
        </button>
      )}
    </div>
  );

  const position = current.stepIndex - firstIndex + 1;
  const length = lastIndex - firstIndex + 1;
  const wrap = next && next.stepIndex <= current.stepIndex;
  const targets = (step: PracticeStep, preview: boolean) => hands.map(hand => {
    const notes = step.expectedNotes.filter(n => n.hand === hand);
    if (!notes.length) return null;
    const cue = !hideFingers && preview && !wrap ? cueByNote.get(notes[0].noteUid) : null;
    return (
      <span key={hand} className="step-hand" data-hand={hand}>
        <span>{hand === "LH" ? "左" : "右"}<span className="step-hand-suffix">手</span></span>
        {notes.map(note => {
          const hit = !preview && waiting?.hitMidis.has(note.midi);
          const label = note.writtenPitch ?? midiToPitchLabel(note.midi);
          const finger = hideFingers ? undefined : solution.fingerByNoteUid[note.noteUid];
          return (
            <span key={note.noteUid} className="step-note" data-step-pitch={note.midi} data-hit={hit || undefined}>
              {hit && <span aria-label="已弹">✓</span>}{label}
              {finger && <b title={fingerNames[finger]} aria-label={`${finger} 指，${fingerNames[finger]}`}>{finger}</b>}
            </span>
          );
        })}
        {cue && <em>{cue}</em>}
      </span>
    );
  });
  return (
    <section className="step-guide" aria-label="逐步练习">
      <div className="step-position" data-testid="step-position">
        <strong data-testid="piano-slice-summary">第{current.measureIndex + 1}小节</strong>
        <span>{position}/{length} 步</span>
        <progress max={length} value={position} aria-label="练习位置" />
      </div>
      <div className="step-targets" data-testid="step-current">
        <span className="step-caption" data-grace={current.isGrace || undefined}>{current.isGrace ? "倚音" : "当前"}</span>
        {targets(current, false)}
      </div>
      {waiting && (
        <div className="step-feedback" aria-live="polite">
          {loopingMeasure && lastPass && position === 1 && !waiting.hitMidis.size && lastWrong == null && (
            <span className="step-last-pass" title="上一遍一次弹对的练习步数">
              上遍 {lastPass.cleanSteps}/{lastPass.steps}
            </span>
          )}
          {lastWrong !== null && !waiting.tainted && (
            <span className="step-error" data-testid="step-error">误按 {midiToPitchLabel(lastWrong)}</span>
          )}
          <span data-testid="step-remaining">
            {waiting.isHolding ? `保持 ${Math.round(waiting.holdProgress * 100)}%`
              : `${feedbackLabel(waiting, playbackState)} ${waiting.hitMidis.size}/${current.expectedMidis.length}`}
          </span>
        </div>
      )}
      {next && (
        <div className="step-targets step-next" data-testid="step-next">
          <StudioIcon name="right" size={15} />
          <span className="step-caption">{wrap ? "循环" : "下步"}</span>
          {targets(next, true)}
        </div>
      )}
      <div className="step-actions">
        <button type="button" data-testid="step-preview" onClick={onPreview}
          disabled={previewState === "loading"} aria-live="polite"
          title={previewState === "failed" ? "音频未能启动，点击重试" : "试听当前练习音，不计入练习"}>
          <StudioIcon name="volume" size={15} />
          {{ idle: "听本步", loading: "载入中", failed: "重试" }[previewState]}
        </button>
        <button type="button" data-testid="step-loop" onClick={() => onLoopMeasure(current.measureIndex)}
          title={loopingMeasure ? "取消本小节循环" : "从本小节开头逐步等待，循环练习"} aria-pressed={loopingMeasure}>
          <StudioIcon name="repeat" size={15} />{loopingMeasure ? "取消循环" : "练本节"}
        </button>
        <button type="button" data-testid="slice-prev-btn" onClick={() => onMove(-1)} disabled={position <= 1}
          aria-label="上一步" aria-keyshortcuts="ArrowLeft" title="上一步（←）"><StudioIcon name="left" size={16} /></button>
        <button type="button" data-testid="slice-next-btn" onClick={() => onMove(1)} disabled={position >= length}
          aria-label="下一步" aria-keyshortcuts="ArrowRight" title="下一步（→）"><StudioIcon name="right" size={16} /></button>
      </div>
    </section>
  );
}
