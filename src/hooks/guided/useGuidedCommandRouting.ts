import { useCallback, useRef } from "react";
import type {
  PlaybackClockAnchor,
  PlaybackEngine,
  PlaybackFrame,
} from "../../audio/playbackEngine";
import type { MotorChunk } from "../../chunking/types";
import type { PracticeStep, ScoreDocument } from "../../domain/types";
import type { EhsController } from "../../guided/ehsController";
import {
  createPianoCommandRouter,
  routeKeyboardCommand,
  type KeyboardCommandEventLike,
  type PianoCommandAction,
} from "../../guided/pianoCommandKeys";
import type { PlannedQueueItem } from "../../guided/sessionPlanner";
import type { AudiationInterruptReason } from "../../guided/transitionFlow";
import type { MidiInputEvent } from "../../midi/webMidi";
import { useGuidedSessionStore } from "../../store/useGuidedSessionStore";
import type { ActiveBoutContext } from "./boutEvaluation";
import { getStepsForChunk } from "./guidedSessionHelpers";

export interface UseGuidedCommandRoutingOptions {
  scoreDoc: ScoreDocument | null;
  practiceSteps: PracticeStep[];
  playbackSpeed: number;
  playbackEngineRef: React.RefObject<PlaybackEngine | null>;
  playbackFrameRef?: { current: PlaybackFrame | null };
  setMidiCaptureMode: (mode: "waiting" | "continuous") => void;
  syncWaitingToStep: (step: PracticeStep | null, state: "playing" | "paused" | "stopped") => void;
  nowMs: () => number;
  activeChunkSteps: PracticeStep[];
  readyChunkSteps: PracticeStep[];
  activeChunkMidis: number[];
  cuesObscured: boolean;
  scaffoldingLevel: 0 | 1 | 2 | 3;
  ehsControllerRef: React.RefObject<EhsController>;
  clockAnchorRef: React.RefObject<PlaybackClockAnchor | null>;
  activeBoutCtxRef: React.RefObject<ActiveBoutContext | null>;
  peekExemptTimestampsRef: React.MutableRefObject<Set<number>>;
  triggerScaffoldingPeek: (midiTimeStampMs?: number) => void;
  triggerBlindPeek: () => void;
  stopAudiationPreview: (reason?: AudiationInterruptReason) => void;
  startContinuousChunkPlay: (chunk: MotorChunk, plannedItem?: PlannedQueueItem | null) => void;
  beginChunkStage0: (
    chunk: MotorChunk,
    steps: PracticeStep[],
    plannedItem?: PlannedQueueItem | null,
  ) => void;
  handleStartSession: () => void;
  handleSkipBridgeWindow: () => void;
  advanceToQueuedChunkOrEnd: (speedOverride?: number, onQueueExhausted?: () => void) => void;
}

export function useGuidedCommandRouting({
  scoreDoc,
  practiceSteps,
  playbackSpeed,
  playbackEngineRef,
  playbackFrameRef,
  setMidiCaptureMode,
  syncWaitingToStep,
  nowMs,
  activeChunkSteps,
  readyChunkSteps,
  activeChunkMidis,
  cuesObscured,
  scaffoldingLevel,
  ehsControllerRef,
  clockAnchorRef,
  activeBoutCtxRef,
  peekExemptTimestampsRef,
  triggerScaffoldingPeek,
  triggerBlindPeek,
  stopAudiationPreview,
  startContinuousChunkPlay,
  beginChunkStage0,
  handleStartSession,
  handleSkipBridgeWindow,
  advanceToQueuedChunkOrEnd,
}: UseGuidedCommandRoutingOptions) {
  const routerRef = useRef(createPianoCommandRouter());

  const executeCommandAction = useCallback(
    (action: PianoCommandAction) => {
      const store = useGuidedSessionStore.getState();
      if (action === "none") return;

      if (action === "micro-rest-reminder") {
        store.recordMicroRestAccidentalKey(nowMs());
        return;
      }

      if (action === "peek-reveal") {
        triggerBlindPeek();
        return;
      }

      if (action === "toggle-view") {
        const activeItem = store.plannedQueue[store.currentQueueIndex] ?? null;
        if (
          activeItem?.boutKind === "cold-probe" &&
          store.blindColdProbeEnabled &&
          (store.sessionPhase === "playing" || store.sessionPhase === "paused")
        ) {
          triggerBlindPeek();
          return;
        }
        store.toggleBottomSlotView();
        return;
      }

      if (action === "peek-fingerings") {
        triggerScaffoldingPeek();
        return;
      }

      if (action === "emergency-pause") {
        if (store.sessionPhase === "playing") {
          playbackEngineRef.current?.pause();
        }
        store.pauseActivePlay(nowMs());
        return;
      }

      if (action === "replay-chunk") {
        if (store.sessionPhase === "audiation") {
          stopAudiationPreview("a0");
        }
        const chunk = store.chunkQueue[store.currentQueueIndex];
        if (!chunk) return;
        const plannedItem = store.plannedQueue[store.currentQueueIndex] ?? null;
        if (
          plannedItem?.boutKind === "cold-probe" &&
          store.lastProbeResult &&
          !store.lastProbeResult.passed
        ) {
          if (!store.lastProbeResult.canRetryA0) {
            store.setCommandNotice("冷启动即时重测已用完 1 次，请按 C8 记录薄弱点并继续");
            return;
          }
          store.incrementProbeRetry(plannedItem.itemId);
          store.setLastProbeResult(null);
          const steps = getStepsForChunk(scoreDoc, practiceSteps, chunk);
          store.replayCurrentChunk(steps, plannedItem.targetSpeed, nowMs(), false);
          startContinuousChunkPlay(chunk, plannedItem);
          return;
        }
        if (plannedItem?.boutKind === "bridge") {
          const steps = getStepsForChunk(scoreDoc, practiceSteps, chunk);
          store.replayCurrentChunk(steps, plannedItem.targetSpeed, nowMs(), false);
          startContinuousChunkPlay(chunk, plannedItem);
          return;
        }
        const steps = getStepsForChunk(scoreDoc, practiceSteps, chunk);
        const unitRuntime = store.schedulerState?.units[chunk.chunkId];
        const keepContinuous = Boolean(
          plannedItem?.skipStage0 || (unitRuntime && unitRuntime.phase >= 1),
        );
        if (keepContinuous) {
          store.replayCurrentChunk(
            steps,
            plannedItem?.targetSpeed ?? unitRuntime?.workingSpeed ?? playbackSpeed,
            nowMs(),
            false,
          );
          startContinuousChunkPlay(chunk, plannedItem);
          return;
        }
        store.replayCurrentChunk(steps, playbackSpeed, nowMs(), true);
        beginChunkStage0(chunk, steps, null);
        return;
      }

      if (action === "continue-next" || action === "start-first-note") {
        if (store.sessionPhase === "launch") {
          handleStartSession();
          return;
        }
        if (
          (store.sessionPhase === "playing" || store.sessionPhase === "paused") &&
          store.bridgeWindowState &&
          (store.bridgeWindowState.phase === "bridging" ||
            store.bridgeWindowState.phase === "linked-verify") &&
          action === "continue-next"
        ) {
          handleSkipBridgeWindow();
          return;
        }
        if (store.sessionPhase === "paused") {
          if (store.lastProbeResult && !store.lastProbeResult.passed) {
            // C8 log-and-continue on failed cold-start probe
            store.setLastProbeResult(null);
            advanceToQueuedChunkOrEnd();
            return;
          }
          const resumeTarget = store.pausedFromPhase ?? "playing";
          store.resumePausedPlay(nowMs());
          const chunk = store.chunkQueue[store.currentQueueIndex];
          const plannedItem = store.plannedQueue[store.currentQueueIndex] ?? null;
          if (resumeTarget === "stage0") {
            const steps = getStepsForChunk(scoreDoc, practiceSteps, chunk ?? null);
            const curIdx = store.stage0State?.currentStepIndex ?? 0;
            setMidiCaptureMode("waiting");
            syncWaitingToStep(steps[curIdx] ?? steps[0] ?? null, "playing");
          } else if (chunk) {
            startContinuousChunkPlay(chunk, plannedItem);
          }
          return;
        }
        if (store.sessionPhase === "micro-rest") {
          store.skipMicroRest(nowMs());
          return;
        }
        if (store.sessionPhase === "macro-rest") {
          store.skipMacroRest(nowMs());
          return;
        }
        if (store.sessionPhase === "audiation" || store.sessionPhase === "summary") {
          if (store.sessionPhase === "audiation") {
            stopAudiationPreview(action === "start-first-note" ? "first-note" : "c8");
          }
          advanceToQueuedChunkOrEnd(undefined, () => {
            if (store.sessionPhase === "summary") {
              handleStartSession();
            }
          });
        }
      }
    },
    [
      nowMs,
      playbackEngineRef,
      stopAudiationPreview,
      triggerBlindPeek,
      handleSkipBridgeWindow,
      advanceToQueuedChunkOrEnd,
      scoreDoc,
      practiceSteps,
      playbackSpeed,
      beginChunkStage0,
      handleStartSession,
      setMidiCaptureMode,
      syncWaitingToStep,
      startContinuousChunkPlay,
      triggerScaffoldingPeek,
    ],
  );

  const routeGuidedMidiEvent = useCallback(
    (event: MidiInputEvent): { intercepted: boolean } => {
      const store = useGuidedSessionStore.getState();
      if (store.studioMode !== "guided" || store.sessionPhase === "idle" || store.sessionPhase === "suspended") {
        return { intercepted: false };
      }

      const targetSteps =
        store.sessionPhase === "audiation" ? readyChunkSteps : activeChunkSteps;
      const firstTargetMidis = targetSteps[0]?.expectedMidis ?? [];
      const activeItem = store.plannedQueue[store.currentQueueIndex] ?? null;
      const allowActivePeek = Boolean(
        activeItem?.boutKind === "cold-probe" && store.blindColdProbeEnabled,
      );
      const allowActiveBridgeSkip = Boolean(
        store.bridgeWindowState &&
          (store.bridgeWindowState.phase === "bridging" ||
            store.bridgeWindowState.phase === "linked-verify"),
      );

      const res = routerRef.current.routeMidi(event, {
        phase: store.sessionPhase,
        firstTargetMidis,
        chunkMidis: activeChunkMidis,
        cc64CommandEnabled: store.cc64CommandEnabled,
        allowActivePeek,
        allowActiveBridgeSkip,
        cuesObscured,
      });

      if (res.peekDisabled) {
        store.setCommandNotice("当前检索段落包含 B0，已自动禁用演奏态 B0 偷看（请用 F 键或屏幕按钮）");
      }

      if (res.action === "peek-fingerings") {
        triggerScaffoldingPeek(event.timeStampMs);
        return { intercepted: true };
      }

      if (res.action !== "none") {
        if (res.action === "peek-reveal" && event.type === "noteon") {
          peekExemptTimestampsRef.current.add(event.timeStampMs);
        }
        executeCommandAction(res.action);
        return { intercepted: true };
      }

      if (
        store.sessionPhase === "playing" &&
        event.type === "noteon" &&
        store.ehsEnabled &&
        scaffoldingLevel >= 1
      ) {
        const ctx = activeBoutCtxRef.current;
        const anchor = clockAnchorRef.current ?? ctx?.anchor ?? null;
        const speed = ctx?.speedMultiplier ?? playbackSpeed;
        let scoreSec = playbackFrameRef?.current?.scoreSec ?? anchor?.startScoreSec ?? 0;
        if (anchor && event.timeStampMs >= anchor.t0PerfMs) {
          const anchorSec = Math.min(
            anchor.endScoreSec,
            anchor.startScoreSec + ((event.timeStampMs - anchor.t0PerfMs) / 1000) * anchor.speedMultiplier,
          );
          if (!playbackFrameRef?.current || Math.abs(playbackFrameRef.current.scoreSec - anchorSec) <= 0.05) {
            scoreSec = anchorSec;
          }
        }
        ehsControllerRef.current.recordMidiNoteOn({
          midi: event.midi,
          nowMs: event.timeStampMs,
          scoreSec,
          speedMultiplier: speed,
          practiceSteps: ctx?.expectedSteps ?? activeChunkSteps,
        });
      }

      return { intercepted: false };
    },
    [
      readyChunkSteps,
      activeChunkSteps,
      activeChunkMidis,
      cuesObscured,
      scaffoldingLevel,
      playbackSpeed,
      playbackFrameRef,
      ehsControllerRef,
      clockAnchorRef,
      activeBoutCtxRef,
      peekExemptTimestampsRef,
      triggerScaffoldingPeek,
      executeCommandAction,
    ],
  );

  const routeGuidedKeyboardEvent = useCallback(
    (event: KeyboardCommandEventLike): boolean => {
      const store = useGuidedSessionStore.getState();
      if (store.studioMode !== "guided" || store.sessionPhase === "idle" || store.sessionPhase === "suspended") {
        return false;
      }
      const activeItem = store.plannedQueue[store.currentQueueIndex] ?? null;
      const allowActivePeek = Boolean(
        activeItem?.boutKind === "cold-probe" && store.blindColdProbeEnabled,
      );
      const action = routeKeyboardCommand(event, store.sessionPhase, {
        allowActivePeek,
        cuesObscured,
      });
      if (action === "none") return false;
      executeCommandAction(action);
      return true;
    },
    [cuesObscured, executeCommandAction],
  );

  return {
    executeCommandAction,
    routeGuidedMidiEvent,
    routeGuidedKeyboardEvent,
  };
}
