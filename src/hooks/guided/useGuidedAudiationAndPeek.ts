import { useCallback, useEffect, useRef } from "react";
import type { PianoAudioEngine } from "../../audio/pianoAudio";
import type { MotorChunk } from "../../chunking/types";
import type { PracticeMode, ScoreDocument } from "../../domain/types";
import { SCAFFOLDING_PEEK_DURATION_MS } from "../../guided/fadingScaffolding";
import type { GuidedSessionPhase } from "../../guided/pianoCommandKeys";
import {
  completeAudiationPreview,
  interruptAudiationPreview,
  markAudiationPreviewPlaying,
  shouldAutoTriggerAudiationPreview,
  type AudiationInterruptReason,
  type AudiationPrimingState,
} from "../../guided/transitionFlow";
import { useGuidedSessionStore } from "../../store/useGuidedSessionStore";
import { resolveChunkBounds } from "./guidedSessionHelpers";

export interface UseGuidedAudiationAndPeekOptions {
  scoreDoc: ScoreDocument | null;
  audioEngineRef: React.RefObject<PianoAudioEngine | null>;
  playbackSpeed: number;
  effectivePracticeMode: PracticeMode;
  studioMode: "free" | "guided";
  sessionPhase: GuidedSessionPhase;
  audiationState: AudiationPrimingState | null;
  nextChunk: MotorChunk | null;
  nowMs: () => number;
}

export function useGuidedAudiationAndPeek({
  scoreDoc,
  audioEngineRef,
  playbackSpeed,
  effectivePracticeMode,
  studioMode,
  sessionPhase,
  audiationState,
  nextChunk,
  nowMs,
}: UseGuidedAudiationAndPeekOptions) {
  const previewTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const peekTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const peekActiveRef = useRef(false);
  const peekExemptTimestampsRef = useRef<Set<number>>(new Set());
  const peekStrikeTimestampsRef = useRef<number[]>([]);
  const previewTokenRef = useRef(0);
  const autoPreviewFiredKeyRef = useRef<string | null>(null);

  const clearPreviewTimer = useCallback(() => {
    if (previewTimerRef.current !== null) {
      globalThis.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
  }, []);

  const clearPeekTimer = useCallback(() => {
    peekActiveRef.current = false;
    if (peekTimerRef.current !== null) {
      globalThis.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
    }
  }, []);

  const triggerScaffoldingPeek = useCallback(
    (midiTimeStampMs?: number) => {
      const store = useGuidedSessionStore.getState();
      if (store.studioMode !== "guided" || store.sessionPhase !== "playing") return;
      if (typeof midiTimeStampMs === "number" && Number.isFinite(midiTimeStampMs)) {
        peekStrikeTimestampsRef.current.push(midiTimeStampMs);
      }
      clearPeekTimer();
      peekActiveRef.current = true;
      const untilMs = nowMs() + SCAFFOLDING_PEEK_DURATION_MS;
      store.setScaffoldingPeekUntilMs(untilMs);
      peekTimerRef.current = globalThis.setTimeout(() => {
        peekTimerRef.current = null;
        peekActiveRef.current = false;
        useGuidedSessionStore.getState().setScaffoldingPeekUntilMs(null);
      }, SCAFFOLDING_PEEK_DURATION_MS);
    },
    [clearPeekTimer, nowMs],
  );

  const triggerBlindPeek = useCallback(() => {
    clearPeekTimer();
    const t = nowMs();
    useGuidedSessionStore.getState().setBlindPeekUntilMs(t + 1500);
    peekTimerRef.current = globalThis.setTimeout(() => {
      peekTimerRef.current = null;
      useGuidedSessionStore.getState().setBlindPeekUntilMs(null);
    }, 1500);
  }, [clearPeekTimer, nowMs]);

  useEffect(() => {
    return () => {
      previewTokenRef.current += 1;
      clearPreviewTimer();
      clearPeekTimer();
      peekStrikeTimestampsRef.current = [];
    };
  }, [clearPreviewTimer, clearPeekTimer]);

  const stopAudiationPreview = useCallback(
    (reason: AudiationInterruptReason = "manual-stop") => {
      previewTokenRef.current += 1;
      clearPreviewTimer();
      audioEngineRef.current?.stopAll();
      const store = useGuidedSessionStore.getState();
      if (store.audiationState) {
        const next = interruptAudiationPreview(store.audiationState, reason);
        if (next !== store.audiationState) {
          store.setAudiationState(next);
        }
      }
    },
    [audioEngineRef, clearPreviewTimer],
  );

  const triggerAudiationPreview = useCallback(
    (targetChunk: MotorChunk | null = nextChunk) => {
      const engine = audioEngineRef.current;
      if (!scoreDoc || !targetChunk || !engine) return;
      clearPreviewTimer();
      engine.stopAll();

      const { startTick, endTick, startScoreSec } = resolveChunkBounds(scoreDoc, targetChunk);
      const previewNotes = scoreDoc.noteEvents.filter(
        (ev) =>
          !ev.isTieStop &&
          ev.onsetTick >= startTick - 1e-6 &&
          ev.onsetTick < endTick - 1e-6,
      );
      if (previewNotes.length === 0) return;

      const token = ++previewTokenRef.current;
      const store = useGuidedSessionStore.getState();
      if (store.audiationState) {
        store.setAudiationState(markAudiationPreviewPlaying(store.audiationState));
      }

      const chunkStartSec = Math.min(startScoreSec, previewNotes[0].onsetSec);
      const scheduleNotes = () => {
        if (previewTokenRef.current !== token) return;
        const activeEngine = audioEngineRef.current;
        if (!activeEngine) return;
        const ctx = activeEngine.getAudioContext();
        const baseTime = ctx.currentTime + 0.02;
        const safeSpeed = Number.isFinite(playbackSpeed) && playbackSpeed > 0 ? playbackSpeed : 1;
        let maxRelEndSec = 0.2;

        for (const note of previewNotes) {
          const relStartSec = Math.max(0, (note.onsetSec - chunkStartSec) / safeSpeed);
          const durSec = Math.max(0.08, Math.min(1.5, note.durationSec / safeSpeed));
          maxRelEndSec = Math.max(maxRelEndSec, relStartSec + durSec);
          const isTargetHand =
            effectivePracticeMode === "both" ||
            (effectivePracticeMode === "rh-only" && note.hand === "RH") ||
            (effectivePracticeMode === "lh-only" && note.hand === "LH");
          activeEngine.triggerNote({
            midi: note.midi,
            time: baseTime + relStartSec,
            duration: durSec,
            velocity: isTargetHand ? 50 : 36,
          });
        }

        previewTimerRef.current = globalThis.setTimeout(() => {
          if (previewTokenRef.current !== token) return;
          previewTimerRef.current = null;
          const curStore = useGuidedSessionStore.getState();
          if (curStore.audiationState) {
            curStore.setAudiationState(completeAudiationPreview(curStore.audiationState));
          }
        }, Math.ceil(maxRelEndSec * 1000) + 60);
      };

      const status = engine.getStatus();
      if (status === "samples" || status === "synth") {
        scheduleNotes();
      } else {
        void engine.prepare().then(scheduleNotes);
      }
    },
    [scoreDoc, nextChunk, audioEngineRef, clearPreviewTimer, playbackSpeed, effectivePracticeMode],
  );

  useEffect(() => {
    if (studioMode !== "guided" || sessionPhase !== "audiation" || !audiationState) {
      autoPreviewFiredKeyRef.current = null;
      return;
    }
    const key = `${audiationState.enteredAtMs}:${audiationState.chunkId ?? ""}`;
    if (autoPreviewFiredKeyRef.current === key) return;
    if (shouldAutoTriggerAudiationPreview(audiationState)) {
      autoPreviewFiredKeyRef.current = key;
      triggerAudiationPreview(nextChunk);
    }
  }, [studioMode, sessionPhase, audiationState, nextChunk, triggerAudiationPreview]);

  return {
    peekActiveRef,
    peekStrikeTimestampsRef,
    peekExemptTimestampsRef,
    clearPeekTimer,
    triggerScaffoldingPeek,
    triggerBlindPeek,
    triggerAudiationPreview,
    stopAudiationPreview,
  };
}
