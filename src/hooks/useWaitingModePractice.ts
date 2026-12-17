import { useEffect, useMemo, useRef, useState } from "react";
import type { MetronomeBeatEvent, ScheduledMetronomeBeat } from "../audio/metronome";
import type { PianoAudioEngine } from "../audio/pianoAudio";
import {
  clampSpeedMultiplier,
  type PlaybackEngine,
  type PlaybackState,
  type SpeedMultiplier,
} from "../audio/playbackEngine";
import type { MeasureRiskSummary } from "../components/MarginRiskGutter";
import type { PopoverAnchorRect } from "../components/NoteAnchorPopover";
import type { AbPickStep } from "../components/ScoreViewer";
import {
  createDefaultAbLoopBounds,
  normalizeAbLoopBounds,
  type AbLoopBounds,
  type OnsetSlice,
  type PracticeMode,
  type PracticeStep,
  type ScoreDocument,
  type SolveResult,
  type WaitingModeState,
} from "../domain/types";
import type { createMidiSessionCapture } from "../midi/midiSessionCapture";
import type { SimulatedMidiHarness, SimulatedMidiStep } from "../midi/simulatedMidiHarness";
import {
  buildMeasureErrorSummaries,
  buildPracticeRepeatRecommendations,
  createPracticeAnalyticsState,
  evaluatePracticeProgression,
  recordPracticeStepCompleted,
  recordPracticeStepFault,
  resetCurrentPracticePass,
  type PracticeAnalyticsState,
  type PracticeRepeatRecommendation,
} from "../practice/practiceAnalytics";
import { useScreenWakeLock } from "../practice/useScreenWakeLock";
import {
  advanceWaitingHoldProgress,
  buildPracticeSteps,
  createWaitingModeState,
  doesNoteOnMatchPausedStep,
  findAbLoopStepRange,
  firstStepAtOrAfterMeasure,
  handleWaitingNoteOffWithResult,
  handleWaitingNoteOn,
  practiceStepAtOrAfter,
  type WaitingStepAdvanceResult,
} from "../practice/waitingMode";
import { useGuidedSessionStore } from "../store/useGuidedSessionStore";
import { useStudioStore } from "../store/useStudioStore";

export interface UseWaitingModePracticeOptions {
  scoreDoc: ScoreDocument | null;
  solveResult: SolveResult | null;
  isSingleStaff: boolean;
  singleStaffHand: "RH" | "LH";
  onsetSlices: OnsetSlice[];
  noteEvents: ScoreDocument["noteEvents"];
  measureCount: number;
  measureRisks: MeasureRiskSummary[];
  selectedSliceId: string | null;
  selectedMeasureIndex: number | null;
  cursorMeasureIndex: number | undefined;
  playbackState: PlaybackState;
  updatePlaybackState: (state: PlaybackState) => void;
  playbackSpeed: SpeedMultiplier;
  setPlaybackSpeed: React.Dispatch<React.SetStateAction<SpeedMultiplier>>;
  metronomeEnabled: boolean;
  setMetronomeEnabled: React.Dispatch<React.SetStateAction<boolean>>;
  setActiveMetronomeBeat: React.Dispatch<React.SetStateAction<MetronomeBeatEvent | null>>;
  abLoop: AbLoopBounds;
  setAbLoop: React.Dispatch<React.SetStateAction<AbLoopBounds>>;
  setAbPickStep: React.Dispatch<React.SetStateAction<AbPickStep>>;
  setAbPickStartMeasure: React.Dispatch<React.SetStateAction<number | null>>;
  sustainPedalPressed: boolean;
  setMidiLocalSound: React.Dispatch<React.SetStateAction<boolean>>;
  audioEngineRef: React.RefObject<PianoAudioEngine | null>;
  playbackEngineRef: React.RefObject<PlaybackEngine | null>;
  midiCapture: ReturnType<typeof createMidiSessionCapture>;
  simulatedMidi: SimulatedMidiHarness | null;
  resetMidiCapture: () => void;
  scoreMetronomeBeats: ScheduledMetronomeBeat[];
  syncToPracticeStep: (step: PracticeStep | null, frameState: PlaybackState) => void;
  guidedControllerRef: React.RefObject<{
    studioMode: "free" | "guided";
    sessionPhase: string;
    handleStage0WrongNote: (midi: number) => void;
    handleStage0StepCompleted: (stepIdx: number) => void;
    activeChunkSteps: PracticeStep[];
  } | null>;
  waitingHandlersRef: React.MutableRefObject<{
    waitingModeEnabled: boolean;
    processWaitingNoteOn: (midi: number) => void;
    processWaitingNoteOff: (midi: number) => void;
  }>;
  setPopoverOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setPopoverAnchorRect: React.Dispatch<React.SetStateAction<PopoverAnchorRect | null>>;
  requestAnimationFrame?: (cb: FrameRequestCallback) => number;
  cancelAnimationFrame?: (id: number) => void;
}

/** Keep selection, input and cue previews on the same hand-specific timeline. */
function practiceWindow(steps: PracticeStep[], loop?: AbLoopBounds) {
  const range = findAbLoopStepRange(steps, loop);
  const first = range?.startStepIndex ?? 0;
  const last = range?.endStepIndex ?? (loop?.enabled ? -1 : steps.length - 1);
  const at = (index: number) => {
    if (last < first) return undefined;
    if (range && (index < first || index > last)) return steps[first];
    return steps[Math.min(index, last)];
  };
  return { first, last, at };
}

export function useWaitingModePractice({
  scoreDoc,
  solveResult,
  isSingleStaff,
  singleStaffHand,
  onsetSlices,
  noteEvents,
  measureCount,
  measureRisks,
  selectedSliceId,
  selectedMeasureIndex,
  cursorMeasureIndex,
  playbackState,
  updatePlaybackState,
  playbackSpeed,
  setPlaybackSpeed,
  metronomeEnabled,
  setMetronomeEnabled,
  setActiveMetronomeBeat,
  abLoop,
  setAbLoop,
  setAbPickStep,
  setAbPickStartMeasure,
  sustainPedalPressed,
  setMidiLocalSound,
  audioEngineRef,
  playbackEngineRef,
  midiCapture,
  simulatedMidi,
  resetMidiCapture,
  scoreMetronomeBeats,
  syncToPracticeStep,
  guidedControllerRef,
  waitingHandlersRef,
  setPopoverOpen,
  setPopoverAnchorRect,
  requestAnimationFrame: customRaf,
  cancelAnimationFrame: customCancelRaf,
}: UseWaitingModePracticeOptions) {
  const [practiceMode, setPracticeMode] = useState<PracticeMode>("both");
  const [waitingModeEnabled, setWaitingModeEnabled] = useState<boolean>(false);
  const setWaitingModeEnabledSync = (enabled: boolean) => {
    midiCapture.setMode(enabled ? "waiting" : "continuous");
    waitingHandlersRef.current.waitingModeEnabled = enabled;
    setWaitingModeEnabled(enabled);
  };
  useScreenWakeLock(playbackState === "playing" || waitingModeEnabled);

  const [skipGraceNotes, setSkipGraceNotes] = useState<boolean>(false);
  const [absoluteStrictnessEnabled, setAbsoluteStrictnessEnabled] = useState(false);
  const [strictHoldDurationEnabled, setStrictHoldDurationEnabled] = useState<boolean>(false);
  const [waitingState, setWaitingState] = useState<WaitingModeState>(() =>
    createWaitingModeState(0),
  );
  const waitingStateRef = useRef<WaitingModeState>(waitingState);
  const [lastWrongMidi, setLastWrongMidi] = useState<number | null>(null);
  const setWaitingStateSync = (next: WaitingModeState) => {
    waitingStateRef.current = next;
    setWaitingState(next);
  };
  const [flashedWrongMidis, setFlashedWrongMidis] = useState<Set<number>>(() => new Set());
  const wrongKeyFlashTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = wrongKeyFlashTimers.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const [practiceAnalytics, setPracticeAnalytics] = useState<PracticeAnalyticsState>(() =>
    createPracticeAnalyticsState(),
  );
  const [practiceReportOpen, setPracticeReportOpen] = useState<boolean>(false);
  const [handsRejoinSpeed, setHandsRejoinSpeed] = useState<{ from: number; to: number } | null>(
    null,
  );
  const waitingLoopGapActiveRef = useRef<boolean>(false);

  const effectivePracticeMode: PracticeMode = isSingleStaff
    ? singleStaffHand === "LH"
      ? "lh-only"
      : "rh-only"
    : practiceMode;

  const practiceSteps = useMemo(
    () =>
      scoreDoc ? buildPracticeSteps(scoreDoc, effectivePracticeMode, { skipGraceNotes }) : [],
    [scoreDoc, effectivePracticeMode, skipGraceNotes],
  );

  const selectedSlice = useMemo(
    () => onsetSlices.find(s => s.sliceId === selectedSliceId),
    [onsetSlices, selectedSliceId],
  );
  const selection = selectedSlice ? practiceStepAtOrAfter(practiceSteps, selectedSlice)
    : firstStepAtOrAfterMeasure(practiceSteps, selectedMeasureIndex ?? 0);
  const rehearsal = practiceWindow(practiceSteps, waitingModeEnabled ? abLoop : undefined);
  const { first: firstStep, last: lastStep } = rehearsal;
  const emptyLoop = lastStep < firstStep;
  const completed = waitingModeEnabled && !abLoop.enabled && playbackState === "stopped" &&
    practiceSteps.length > 0 && waitingState.currentStepIndex === practiceSteps.length;
  const currentStep = rehearsal.at(waitingModeEnabled && playbackState !== "stopped"
    ? waitingState.currentStepIndex : selection);
  const stepIndex = currentStep?.stepIndex ?? firstStep;
  const nextStep = stepIndex < lastStep ? practiceSteps[stepIndex + 1]
    : waitingModeEnabled && abLoop.enabled ? rehearsal.at(firstStep) : undefined;

  const previewGeneration = useRef(0);
  const [previewState, setPreviewState] = useState<"idle" | "loading" | "failed">("idle");
  useEffect(() => {
    setLastWrongMidi(null);
    setPreviewState("idle");
    return () => { previewGeneration.current++; };
  }, [currentStep, waitingModeEnabled, playbackState]);

  const previewStep = async () => {
    const audio = audioEngineRef.current;
    if (!audio || !currentStep || previewState === "loading") return;
    const generation = ++previewGeneration.current;
    setPreviewState("loading");
    try {
      await audio.prepare();
      if (generation !== previewGeneration.current) return;
      const time = audio.getAudioContext().currentTime;
      // Audition the active hand(s) directly without generating practice input.
      const duration = Math.max(0.25, Math.min(1, currentStep.expectedDurationSec / playbackSpeed));
      for (const midi of currentStep.expectedMidis) audio.triggerNote({ midi, time, duration });
      setPreviewState("idle");
    } catch {
      if (generation === previewGeneration.current) setPreviewState("failed");
    }
  };

  const measureErrorsByIndex = useMemo(
    () => buildMeasureErrorSummaries(practiceAnalytics, effectivePracticeMode),
    [practiceAnalytics, effectivePracticeMode],
  );

  const repeatRecommendations = useMemo(
    () =>
      buildPracticeRepeatRecommendations(practiceAnalytics, {
        measureCount,
        currentSpeed: playbackSpeed,
        currentPracticeMode: effectivePracticeMode,
        isSingleStaff,
        warnings: solveResult?.warnings ?? [],
      }),
    [
      practiceAnalytics,
      measureCount,
      playbackSpeed,
      effectivePracticeMode,
      isSingleStaff,
      solveResult?.warnings,
    ],
  );

  const totalPracticeFaults = useMemo(() => {
    let total = 0;
    for (const s of measureErrorsByIndex.values()) {
      total += s.totalErrors;
    }
    return total;
  }, [measureErrorsByIndex]);

  const practiceProgression = useMemo(
    () =>
      evaluatePracticeProgression(practiceAnalytics, {
        measureCount,
        abLoop,
        activeMeasureIndex: cursorMeasureIndex ?? selectedMeasureIndex,
        currentSpeed: playbackSpeed,
        targetSpeed: 1.0,
        currentPracticeMode: effectivePracticeMode,
        isSingleStaff,
      }),
    [
      practiceAnalytics,
      measureCount,
      abLoop,
      cursorMeasureIndex,
      selectedMeasureIndex,
      playbackSpeed,
      effectivePracticeMode,
      isSingleStaff,
    ],
  );

  const resetPracticeProgress = () => {
    setWaitingStateSync(createWaitingModeState());
    setLastWrongMidi(null);
    setPracticeAnalytics(createPracticeAnalyticsState());
    setHandsRejoinSpeed(null);
    setPracticeReportOpen(false);
  };

  const cancelWaitingLoopGapIfActive = (preservePlayingState: boolean) => {
    if (!waitingLoopGapActiveRef.current) return;
    waitingLoopGapActiveRef.current = false;
    playbackEngineRef.current?.stop();
    if (preservePlayingState) {
      updatePlaybackState("playing");
      playbackEngineRef.current?.setMetronomePaused(true);
    }
  };

  const seekWaiting = (index: number) => {
    cancelWaitingLoopGapIfActive(playbackState === "playing");
    const target = rehearsal.at(index);
    setWaitingStateSync(createWaitingModeState(target?.stepIndex));
    setPracticeAnalytics(resetCurrentPracticePass);
    if (playbackState !== "stopped") syncToPracticeStep(target ?? null, playbackState);
    else if (target?.primarySliceId) useStudioStore.getState().selectSlice(target.primarySliceId);
  };

  const stepForMeasure = (measure: number, resume = false) => {
    const index = firstStepAtOrAfterMeasure(practiceSteps, measure);
    return waitingModeEnabled && abLoop.enabled && !resume ? rehearsal.at(index) : practiceSteps[index];
  };

  // The ruler and settings can change the loop while a chord is half played.
  // Reposition before accepting the next note and discard the old partial pass.
  useEffect(() => {
    if (!waitingModeEnabled || guidedControllerRef.current?.studioMode === "guided") return;
    seekWaiting(waitingStateRef.current.currentStepIndex);
  }, [abLoop.enabled, abLoop.startMeasureIndex, abLoop.endMeasureIndex]);

  const movePracticeStep = (delta: -1 | 1) => {
    if (!currentStep || (!waitingModeEnabled && playbackState === "playing")) return;
    const index = stepIndex + delta;
    if (index < firstStep || index > lastStep) return;
    setPopoverOpen(false);
    cancelWaitingLoopGapIfActive(playbackState === "playing");
    if (!waitingModeEnabled && playbackState === "paused") playbackEngineRef.current?.stop();
    const state = waitingModeEnabled ? (playbackState === "playing" ? "playing" : "paused") : "stopped";
    setWaitingStateSync(createWaitingModeState(index));
    setPracticeAnalytics(resetCurrentPracticePass);
    updatePlaybackState(state);
    const target = practiceSteps[index];
    if (state === "stopped") {
      syncToPracticeStep(null, state);
      if (target.primarySliceId) useStudioStore.getState().selectSlice(target.primarySliceId);
    } else {
      syncToPracticeStep(target, state);
    }
  };

  const playAccompanimentNotes = (step: PracticeStep) => {
    if (effectivePracticeMode === "both" || step.accompanimentNotes.length === 0) return;
    const audio = audioEngineRef.current;
    if (!audio) return;
    const fire = () => {
      const ctx = audio.getAudioContext();
      const now = ctx.currentTime;
      for (const note of step.accompanimentNotes) {
        audio.triggerNote({
          midi: note.midi,
          time: now,
          duration: Math.max(0.08, note.durationSec / playbackSpeed),
        });
      }
    };
    const status = audio.getStatus();
    if (status === "samples" || status === "synth") {
      fire();
      return;
    }
    void audio.prepare().then(fire);
  };

  const triggerStepAdvanceMetronome = (step: PracticeStep) => {
    if (!metronomeEnabled || !playbackEngineRef.current) return;
    const beat =
      scoreMetronomeBeats.find(
        (b) => b.measureIndex === step.measureIndex && Math.abs(b.tick - step.onsetTick) < 1e-4,
      ) ?? {
        measureIndex: step.measureIndex,
        beatIndex: 0,
        beatNumber: 1,
        totalBeats: scoreDoc?.measureTimelines[step.measureIndex]?.timeBeats ?? 4,
        isAccent: false,
        isCountIn: false,
      };
    playbackEngineRef.current.setMetronomePaused(false);
    playbackEngineRef.current.triggerMetronomeBeat({
      measureIndex: beat.measureIndex,
      beatIndex: beat.beatIndex,
      beatNumber: beat.beatNumber,
      totalBeats: beat.totalBeats,
      isAccent: beat.isAccent,
      isCountIn: false,
    });
    // Re-pause metronome immediately while waiting on the next step
    playbackEngineRef.current.setMetronomePaused(true);
  };

  const getWaitingClockSec = (): number => {
    const audio = audioEngineRef.current;
    if (audio) {
      try {
        return audio.getAudioContext().currentTime;
      } catch {
        // fallback below
      }
    }
    return (globalThis.performance?.now?.() ?? Date.now()) / 1000;
  };

  const applyWaitingAdvanceSideEffects = (result: WaitingStepAdvanceResult) => {
    if (!result.completedStep) return;

    const passCompleted = result.completedScore || result.loopWrapped;
    const nowSec = getWaitingClockSec();
    setPracticeAnalytics((prev) =>
      recordPracticeStepCompleted(prev, {
        completedStep: result.completedStep,
        passCompleted,
        nowSec,
        speedMultiplier: playbackSpeed,
        practiceMode: effectivePracticeMode,
      }),
    );

    playAccompanimentNotes(result.completedStep);
    if (result.loopWrapped && result.advancedToStep) {
      if (abLoop.loopGap && scoreDoc && playbackEngineRef.current) {
        waitingLoopGapActiveRef.current = true;
        const norm = normalizeAbLoopBounds(abLoop, scoreDoc.measureCount);
        syncToPracticeStep(result.advancedToStep, "playing");
        void playbackEngineRef.current.playCountIn(scoreDoc, norm.startMeasureIndex, () => {
          if (!waitingLoopGapActiveRef.current) return;
          waitingLoopGapActiveRef.current = false;
          playbackEngineRef.current?.setMetronomePaused(true);
        });
      } else {
        triggerStepAdvanceMetronome(result.advancedToStep);
        syncToPracticeStep(result.advancedToStep, "playing");
      }
    } else if (result.advancedToStep) {
      triggerStepAdvanceMetronome(result.advancedToStep);
      syncToPracticeStep(result.advancedToStep, "playing");
    } else if (result.completedScore) {
      updatePlaybackState("stopped");
      playbackEngineRef.current?.setMetronomePaused(false);
      setActiveMetronomeBeat(null);
      syncToPracticeStep(null, "stopped");
    }
  };

  const processWaitingNoteOn = (midi: number) => {
    const guided = guidedControllerRef.current;
    const isGuidedStage0 = guided?.studioMode === "guided" && guided.sessionPhase === "stage0";
    const activeSteps = isGuidedStage0 ? guided.activeChunkSteps : practiceSteps;
    if ((!isGuidedStage0 && (!waitingModeEnabled || emptyLoop)) || activeSteps.length === 0) return;
    if (!isGuidedStage0 && waitingLoopGapActiveRef.current) return;

    const currentWaiting = waitingStateRef.current;
    let isPlayingNow = isGuidedStage0 || playbackState === "playing";
    if (!isGuidedStage0 && playbackState === "paused") {
      const currentStep = activeSteps[currentWaiting.currentStepIndex];
      if (!doesNoteOnMatchPausedStep(currentStep, midi)) {
        // Show the player which pitch they tried, without scoring an idle input.
        setLastWrongMidi(midi);
        return;
      }
      isPlayingNow = true;
      updatePlaybackState("playing");
      playbackEngineRef.current?.setMetronomePaused(true);
      syncToPracticeStep(currentStep, "playing");
    }

    if (!isPlayingNow) return;

    const activeStep = activeSteps[currentWaiting.currentStepIndex];
    const effectiveAbLoop = isGuidedStage0 ? createDefaultAbLoopBounds(0) : abLoop;
    const result = handleWaitingNoteOn(currentWaiting, activeSteps, midi, effectiveAbLoop, {
      absoluteStrictness: isGuidedStage0 ? false : absoluteStrictnessEnabled,
      enforceHoldDuration: isGuidedStage0 ? false : strictHoldDurationEnabled,
      nowSec: getWaitingClockSec(),
      speedMultiplier: playbackSpeed,
    });
    setWaitingStateSync(result.nextState);

    if (!isGuidedStage0) setLastWrongMidi(result.faultReason === "wrong-note" ? midi : null);
    if (result.faultReason === "wrong-note") {
      if (isGuidedStage0 || !absoluteStrictnessEnabled) {
        // Keep quick grazes visible even if NoteOn and NoteOff render together.
        const timers = wrongKeyFlashTimers.current;
        clearTimeout(timers.get(midi));
        setFlashedWrongMidis((prev) => new Set(prev).add(midi));
        timers.set(
          midi,
          setTimeout(() => {
            timers.delete(midi);
            setFlashedWrongMidis((prev) => {
              const next = new Set(prev);
              next.delete(midi);
              return next;
            });
          }, 180),
        );
      }
      if (isGuidedStage0) {
        guided!.handleStage0WrongNote(midi);
      } else {
        setPracticeAnalytics((prev) =>
          recordPracticeStepFault(prev, activeStep, "wrong-note", midi),
        );
      }
    }

    if (isGuidedStage0) {
      if (result.completedStep) {
        playAccompanimentNotes(result.completedStep);
        guided!.handleStage0StepCompleted(currentWaiting.currentStepIndex);
        if (useGuidedSessionStore.getState().sessionPhase === "stage0") {
          if (result.advancedToStep) {
            triggerStepAdvanceMetronome(result.advancedToStep);
            syncToPracticeStep(result.advancedToStep, "playing");
          } else if (result.completedScore) {
            setWaitingStateSync(createWaitingModeState(0));
            syncToPracticeStep(activeSteps[0] ?? null, "playing");
          }
        }
      }
      return;
    }

    applyWaitingAdvanceSideEffects(result);
  };

  const processWaitingNoteOff = (midi: number) => {
    const guided = guidedControllerRef.current;
    const isGuidedStage0 = guided?.studioMode === "guided" && guided.sessionPhase === "stage0";
    const activeSteps = isGuidedStage0 ? guided.activeChunkSteps : practiceSteps;
    if ((!isGuidedStage0 && (!waitingModeEnabled || emptyLoop)) || activeSteps.length === 0) return;
    const currentWaiting = waitingStateRef.current;
    const activeStep = activeSteps[currentWaiting.currentStepIndex];
    const res = handleWaitingNoteOffWithResult(currentWaiting, midi, {
      absoluteStrictness: isGuidedStage0 ? false : absoluteStrictnessEnabled,
      enforceHoldDuration: isGuidedStage0 ? false : strictHoldDurationEnabled,
      sustainPedalPressed,
    });
    setWaitingStateSync(res.nextState);
    if (!isGuidedStage0 && res.faultReason === "early-release") {
      setPracticeAnalytics((prev) =>
        recordPracticeStepFault(prev, activeStep, "early-release", midi),
      );
    }
  };

  waitingHandlersRef.current = {
    waitingModeEnabled,
    processWaitingNoteOn,
    processWaitingNoteOff,
  };

  useEffect(() => {
    if (
      !waitingModeEnabled ||
      playbackState !== "playing" ||
      emptyLoop ||
      !waitingState.isHolding ||
      waitingState.tainted
    ) {
      return;
    }

    const reqRaf =
      customRaf ?? ((cb: FrameRequestCallback) => globalThis.requestAnimationFrame(cb));
    const cancelRaf =
      customCancelRaf ?? ((id: number) => globalThis.cancelAnimationFrame(id));

    let rafId = 0;
    let cancelled = false;

    const tick = () => {
      if (cancelled) return;
      const nowSec = getWaitingClockSec();
      const currentWaiting = waitingStateRef.current;
      const result = advanceWaitingHoldProgress(currentWaiting, practiceSteps, nowSec, abLoop);
      if (result.nextState !== currentWaiting) {
        setWaitingStateSync(result.nextState);
      }
      if (result.completedStep) {
        applyWaitingAdvanceSideEffects(result);
        return;
      }
      rafId = reqRaf(tick);
    };

    rafId = reqRaf(tick);
    return () => {
      cancelled = true;
      if (rafId) cancelRaf(rafId);
    };
  }, [
    waitingModeEnabled,
    playbackState,
    waitingState,
    practiceSteps,
    abLoop,
    customRaf,
    customCancelRaf,
  ]);

  const beginWaiting = (step: PracticeStep | undefined, state: "playing" | "paused" = "playing") => {
    if (!waitingModeEnabled) {
      playbackEngineRef.current?.stop();
      setWaitingModeEnabledSync(true);
      setMidiLocalSound(false);
    }
    setPopoverOpen(false);
    cancelWaitingLoopGapIfActive(false);
    setWaitingStateSync(createWaitingModeState(step?.stepIndex));
    updatePlaybackState(step ? state : "paused");
    playbackEngineRef.current?.setMetronomePaused(true);
    syncToPracticeStep(step ?? null, state);
    setPracticeReportOpen(false);
  };

  const handleAdvanceProgressionMeasures = (
    startMeasureIndex: number,
    endMeasureIndex: number,
    steps = practiceSteps,
  ) => {
    if (!scoreDoc) return;
    const loop = normalizeAbLoopBounds(
      { startMeasureIndex, endMeasureIndex, enabled: true, loopGap: abLoop.loopGap },
      measureCount,
    );
    setAbLoop(loop);
    setAbPickStep("idle");
    setAbPickStartMeasure(null);
    playbackEngineRef.current?.setAbLoop(loop);
    beginWaiting(practiceWindow(steps, loop).at(0));
  };

  const changePracticeMode = (mode: PracticeMode) => {
    if (isSingleStaff || mode === effectivePracticeMode) return;
    if (mode === "both") {
      const compensatedSpeed = clampSpeedMultiplier(playbackSpeed * 0.88);
      setPlaybackSpeed(compensatedSpeed);
      playbackEngineRef.current?.setSpeed(compensatedSpeed);
      setHandsRejoinSpeed({ from: playbackSpeed, to: compensatedSpeed });
    } else {
      setHandsRejoinSpeed(null);
    }
    setPracticeMode(mode);
    setPracticeAnalytics(resetCurrentPracticePass);
  };

  const remapWaitingCursor = (steps: PracticeStep[]) => {
    const index = selectedSlice ? practiceStepAtOrAfter(steps, selectedSlice) : 0;
    const target = practiceWindow(steps, abLoop).at(index);
    cancelWaitingLoopGapIfActive(playbackState === "playing");
    setWaitingStateSync(createWaitingModeState(target?.stepIndex));
    if (playbackState !== "stopped") syncToPracticeStep(target ?? null, playbackState);
  };

  const handlePracticeModeChange = (mode: PracticeMode) => {
    if (mode === effectivePracticeMode || isSingleStaff) return;
    changePracticeMode(mode);
    if (scoreDoc && waitingModeEnabled) {
      remapWaitingCursor(buildPracticeSteps(scoreDoc, mode, { skipGraceNotes }));
    }
  };

  const restartProgression = (steps: PracticeStep[]) => {
    const range = practiceWindow(steps, abLoop);
    const index = abLoop.enabled ? range.first
      : firstStepAtOrAfterMeasure(steps, practiceProgression.startMeasureIndex);
    beginWaiting(range.at(index));
  };

  const handleStepUpProgressionHand = () => {
    if (!scoreDoc) return;
    changePracticeMode("both");
    restartProgression(buildPracticeSteps(scoreDoc, "both", { skipGraceNotes }));
  };

  const handleStepUpProgressionSpeed = () => {
    if (!scoreDoc) return;
    const targetSpd = practiceProgression.recommendedNextSpeedMultiplier ?? 1.0;
    setPlaybackSpeed(targetSpd);
    playbackEngineRef.current?.setSpeed(targetSpd);
    setPracticeAnalytics(resetCurrentPracticePass);
    restartProgression(practiceSteps);
  };

  const handleApplyRepeatRecommendation = (
    rec: PracticeRepeatRecommendation,
    options: { applySpeedAndMode?: boolean } = {},
  ) => {
    if (!scoreDoc) return;
    const nextMode =
      options.applySpeedAndMode && rec.recommendedPracticeMode
        ? rec.recommendedPracticeMode
        : effectivePracticeMode;

    if (options.applySpeedAndMode && rec.recommendedPracticeMode && !isSingleStaff) {
      changePracticeMode(rec.recommendedPracticeMode);
    }
    if (options.applySpeedAndMode && rec.recommendedSpeedMultiplier !== null) {
      setPlaybackSpeed(rec.recommendedSpeedMultiplier);
      playbackEngineRef.current?.setSpeed(rec.recommendedSpeedMultiplier);
    }
    if (options.applySpeedAndMode && rec.recommendMetronome && !metronomeEnabled) {
      setMetronomeEnabled(true);
      playbackEngineRef.current?.setMetronomeEnabled(true);
    }

    const steps = nextMode === effectivePracticeMode || isSingleStaff
      ? practiceSteps : buildPracticeSteps(scoreDoc, nextMode, { skipGraceNotes });
    handleAdvanceProgressionMeasures(rec.startMeasureIndex, rec.endMeasureIndex, steps);
  };

  const handleResetPracticeAnalytics = () => {
    setPracticeAnalytics(createPracticeAnalyticsState());
    setHandsRejoinSpeed(null);
    setPracticeReportOpen(false);
  };

  const handleSelectMeasure = (measureIndex: number) => {
    const summary = measureRisks.find((m) => m.measureIndex === measureIndex);
    useStudioStore
      .getState()
      .selectMeasure(measureIndex, summary?.firstWarningSliceId ?? summary?.firstSliceId ?? null);
    setPopoverOpen(false);
    const currentPlaybackState = waitingModeEnabled
      ? playbackState
      : (playbackEngineRef.current?.getState() ?? playbackState);
    if (waitingModeEnabled) {
      seekWaiting(firstStepAtOrAfterMeasure(practiceSteps, measureIndex));
      return;
    }
    if (currentPlaybackState === "stopped") syncToPracticeStep(null, "stopped");
    if (currentPlaybackState === "playing" && scoreDoc && playbackEngineRef.current) {
      const tl = scoreDoc.measureTimelines[measureIndex];
      if (tl) {
        void playbackEngineRef.current.play(scoreDoc, { fromScoreSec: tl.startSec });
      } else if (summary?.firstSliceId) {
        void playbackEngineRef.current.play(scoreDoc, { fromSliceId: summary.firstSliceId });
      }
    } else if (currentPlaybackState === "paused") {
      playbackEngineRef.current?.stop();
    }
  };

  const handleJumpToStart = () => {
    if (!scoreDoc) return;
    resetMidiCapture();
    setPopoverOpen(false);
    const firstSliceId = onsetSlices[0]?.sliceId ?? null;
    useStudioStore.getState().selectMeasure(0, firstSliceId);
    const currentPlaybackState = waitingModeEnabled
      ? playbackState
      : (playbackEngineRef.current?.getState() ?? playbackState);
    if (
      currentPlaybackState === "playing" ||
      (waitingModeEnabled && currentPlaybackState === "paused")
    ) {
      midiCapture.setTransport(currentPlaybackState, true);
    }
    if (waitingModeEnabled) {
      seekWaiting(firstStep);
      return;
    }
    if (currentPlaybackState === "stopped") syncToPracticeStep(null, "stopped");
    if (currentPlaybackState === "playing" && playbackEngineRef.current) {
      void playbackEngineRef.current.play(scoreDoc, { restart: true });
    } else if (currentPlaybackState === "paused") {
      playbackEngineRef.current?.stop();
    }
  };

  const handleSelectNote = (noteUid: string, anchorRect?: PopoverAnchorRect, seekOnly = false) => {
    const currentPlaybackState = waitingModeEnabled
      ? playbackState
      : (playbackEngineRef.current?.getState() ?? playbackState);
    if (currentPlaybackState !== "stopped" || waitingModeEnabled || seekOnly) {
      setPopoverOpen(false);
      const clickedNote = noteEvents.find((n) => n.noteUid === noteUid);
      const targetSlice =
        onsetSlices.find((s) => s.notes.some((n) => n.noteUid === noteUid)) ??
        (clickedNote
          ? onsetSlices.find(
              (s) =>
                s.measureIndex === clickedNote.measureIndex &&
                s.onsetTick === clickedNote.onsetTick,
            )
          : undefined);
      if (targetSlice) {
        useStudioStore.getState().selectSlice(targetSlice.sliceId);
        if (waitingModeEnabled) {
          seekWaiting(practiceStepAtOrAfter(practiceSteps, targetSlice));
          return;
        }
        if (currentPlaybackState === "playing" && scoreDoc && playbackEngineRef.current) {
          void playbackEngineRef.current.play(scoreDoc, { fromSliceId: targetSlice.sliceId });
        } else if (currentPlaybackState === "paused") {
          playbackEngineRef.current?.stop();
        }
      }
      return;
    }
    syncToPracticeStep(null, "stopped");
    useStudioStore.getState().selectNote(noteUid);
    setPopoverAnchorRect(anchorRect ?? null);
    setPopoverOpen(true);
  };

  const handlePlay = () => {
    if (!scoreDoc || !playbackEngineRef.current) return;
    setPopoverOpen(false);
    if (waitingModeEnabled) {
      if (currentStep) beginWaiting(completed ? practiceSteps[firstStep] : currentStep);
      return;
    }
    const currentPlaybackState = playbackEngineRef.current.getState();
    if (
      currentPlaybackState === "stopped" &&
      selectedMeasureIndex !== null &&
      selectedMeasureIndex > 0
    ) {
      const tl = scoreDoc.measureTimelines[selectedMeasureIndex];
      if (tl) {
        void playbackEngineRef.current.play(scoreDoc, { fromScoreSec: tl.startSec });
        return;
      }
    }
    void playbackEngineRef.current.play(scoreDoc);
  };

  const handlePlayFromSlice = () => {
    if (!scoreDoc || !selectedSliceId || !playbackEngineRef.current) return;
    setPopoverOpen(false);
    if (waitingModeEnabled) {
      setPracticeAnalytics(resetCurrentPracticePass);
      if (!emptyLoop) beginWaiting(rehearsal.at(selection));
      return;
    }
    void playbackEngineRef.current.play(scoreDoc, { fromSliceId: selectedSliceId });
  };

  const handlePause = () => {
    if (waitingModeEnabled) {
      if (playbackState !== "playing") return;
      updatePlaybackState("paused");
      playbackEngineRef.current?.setMetronomePaused(true);
      syncToPracticeStep(practiceSteps[waitingState.currentStepIndex] ?? null, "paused");
      return;
    }
    playbackEngineRef.current?.pause();
  };

  const togglePlayPause = () => {
    if (playbackState === "playing") {
      handlePause();
    } else {
      handlePlay();
    }
  };

  const handleStop = () => {
    if (waitingModeEnabled) setPracticeAnalytics(resetCurrentPracticePass);
    waitingLoopGapActiveRef.current = false;
    setWaitingStateSync(createWaitingModeState(0));
    resetMidiCapture();
    playbackEngineRef.current?.stop();
    playbackEngineRef.current?.setMetronomePaused(false);
    if (waitingModeEnabled) {
      updatePlaybackState("stopped");
      syncToPracticeStep(null, "stopped");
      setActiveMetronomeBeat(null);
    }
  };

  const handleToggleWaitingMode = () => {
    if (!waitingModeEnabled) {
      const playing = playbackEngineRef.current?.getState() === "playing";
      beginWaiting(practiceWindow(practiceSteps, abLoop).at(selection), playing ? "playing" : "paused");
    } else {
      setWaitingModeEnabledSync(false);
      setPracticeAnalytics(resetCurrentPracticePass);
      setWaitingStateSync(createWaitingModeState(0));
      waitingLoopGapActiveRef.current = false;
      playbackEngineRef.current?.stop();
      playbackEngineRef.current?.setMetronomePaused(false);
      updatePlaybackState("stopped");
      syncToPracticeStep(null, "stopped");
      setActiveMetronomeBeat(null);
    }
  };

  const handleToggleSkipGraceNotes = () => {
    setSkipGraceNotes(!skipGraceNotes);
    if (!waitingModeEnabled || !scoreDoc) return;
    setPracticeAnalytics(resetCurrentPracticePass);
    remapWaitingCursor(buildPracticeSteps(scoreDoc, effectivePracticeMode, { skipGraceNotes: !skipGraceNotes }));
  };

  const handleToggleAbsoluteStrictness = () => {
    setAbsoluteStrictnessEnabled((prev) => !prev);
    setWaitingStateSync(createWaitingModeState(waitingStateRef.current.currentStepIndex));
  };

  const handleToggleStrictHoldDuration = () => {
    setStrictHoldDurationEnabled((prev) => !prev);
    setWaitingStateSync(createWaitingModeState(waitingStateRef.current.currentStepIndex));
  };

  const handlePlaySimulatedMidi = () => {
    if (!simulatedMidi) return;
    const guided = guidedControllerRef.current;
    const sourceSteps =
      guided?.studioMode === "guided" && guided.activeChunkSteps.length > 0
        ? guided.activeChunkSteps
        : practiceSteps;
    if (sourceSteps.length === 0) {
      simulatedMidi.play(
        [60, 64, 67, 72].map((midi, stepIndex) => ({
          stepIndex,
          onsetMs: stepIndex * 300,
          notes: [
            { midi, hand: "RH" },
            { midi: 48, hand: "LH" },
          ],
        })),
      );
      return;
    }

    const waitingIndex = waitingStateRef.current.currentStepIndex;
    const useWaitingCursor =
      guided?.studioMode === "guided" ? guided.sessionPhase === "stage0" : waitingModeEnabled;
    const startIndex =
      useWaitingCursor && waitingIndex >= 0 && waitingIndex < sourceSteps.length
        ? waitingIndex
        : 0;
    const startSec = sourceSteps[startIndex].onsetSec;
    const steps: SimulatedMidiStep[] = sourceSteps.slice(startIndex).map((step) => ({
      stepIndex: step.stepIndex,
      onsetMs: (step.onsetSec - startSec) * 1000,
      notes: step.expectedNotes.map((note) => ({
        midi: note.midi,
        hand: note.hand,
        durationMs: Math.max(note.durationSec, step.expectedDurationSec) * 1000,
      })),
    }));
    simulatedMidi.play(steps, { speedMultiplier: playbackSpeed });
  };

  return {
    effectivePracticeMode,
    setPracticeMode,
    waitingModeEnabled,
    skipGraceNotes,
    absoluteStrictnessEnabled,
    setAbsoluteStrictnessEnabled,
    strictHoldDurationEnabled,
    setStrictHoldDurationEnabled,
    waitingState,
    flashedWrongMidis,
    practiceAnalytics,
    practiceReportOpen,
    setPracticeReportOpen,
    handsRejoinSpeed,
    practiceSteps,
    stepForMeasure,
    currentStep,
    nextStep,
    firstStep,
    lastStep,
    completed,
    lastWrongMidi,
    previewStep,
    previewState,
    movePracticeStep,
    measureErrorsByIndex,
    repeatRecommendations,
    totalPracticeFaults,
    practiceProgression,
    resetPracticeProgress,
    getWaitingStep: () => rehearsal.at(waitingStateRef.current.currentStepIndex),
    resetWaitingCursor: (stepIndex = 0) => setWaitingStateSync(createWaitingModeState(stepIndex)),
    handleAdvanceProgressionMeasures,
    handlePracticeModeChange,
    handleStepUpProgressionHand,
    handleStepUpProgressionSpeed,
    handleApplyRepeatRecommendation,
    handleResetPracticeAnalytics,
    handleSelectMeasure,
    handleJumpToStart,
    handleSelectNote,
    handlePlay,
    handlePlayFromSlice,
    handlePause,
    togglePlayPause,
    handleStop,
    handleToggleWaitingMode,
    handleToggleSkipGraceNotes,
    handleToggleAbsoluteStrictness,
    handleToggleStrictHoldDuration,
    handlePlaySimulatedMidi,
  };
}
