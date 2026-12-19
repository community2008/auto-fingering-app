import { useCallback, useEffect, useMemo, useRef } from "react";
import type { PianoAudioEngine } from "../audio/pianoAudio";
import type { PlaybackEngine, PlaybackFrame } from "../audio/playbackEngine";
import type {
  ChunkJunction,
  MacroSection,
  MotorChunk,
  PassageCluster,
  PerformanceCue,
} from "../chunking/types";
import type {
  AnchorOverride,
  PracticeMode,
  PracticeStep,
  ScoreDocument,
  SolveResult,
} from "../domain/types";
import type { FadingScaffoldingVisual } from "../components/ScoreViewer";
import type { BridgeHandPositionPreview } from "../guided/bridgeWindow";
import type {
  EhsActiveLookaheadPreset,
  EhsGhostOpacity,
} from "../guided/ehsController";
import {
  collectL2PreservedFingeringTargets,
  deriveScaffoldingPolicy,
  type ScaffoldingPreference,
} from "../guided/fadingScaffolding";
import { timestampToUtcDateKey } from "../guided/motorFsrs";
import { hasB0Collision, hasDualPitchConflict } from "../guided/pianoCommandKeys";
import { planGuidedSession } from "../guided/sessionPlanner";
import {
  createMicroRestState,
  deriveAudiationCue,
  evaluateAudiationImageryTick,
  evaluateMicroRestTick,
  type AudiationPreviewMode,
} from "../guided/transitionFlow";
import type { MidiInputEvent } from "../midi/webMidi";
import type { PieceProfile, PracticeStoragePort } from "../persistence/storagePort";
import { useGuidedSessionStore } from "../store/useGuidedSessionStore";
import type { PianoCommandBadge } from "../components/UnifiedPiano88";
import {
  buildCommandKeyBadges,
  deriveBridgeHandPreview,
  deriveSpotlightChunk,
  getMidisForChunk,
  getStepsForChunk,
} from "./guided/guidedSessionHelpers";
import { useGuidedAudiationAndPeek } from "./guided/useGuidedAudiationAndPeek";
import { useGuidedBoutRunner } from "./guided/useGuidedBoutRunner";
import { useGuidedCommandRouting } from "./guided/useGuidedCommandRouting";
import { useGuidedPracticePersistence } from "./guided/useGuidedPracticePersistence";
import { useGuidedSessionLifecycle } from "./guided/useGuidedSessionLifecycle";

export { getMidisForChunk, getStepsForChunk };

export interface UseGuidedSessionControllerOptions {
  onResumeEvent?: Parameters<typeof useGuidedBoutRunner>[0]["onResumeEvent"];
  scoreDoc: ScoreDocument | null;
  solveResult: SolveResult | null;
  anchors?: Record<string, AnchorOverride>;
  removedRawAnchorUids?: readonly string[];
  practiceSteps: PracticeStep[];
  motorChunks: MotorChunk[];
  macroSections: MacroSection[];
  chunkJunctions?: ChunkJunction[];
  passageClusters?: PassageCluster[];
  performanceCues?: PerformanceCue[];
  effectivePracticeMode: PracticeMode;
  playbackSpeed: number;
  playbackEngineRef: React.RefObject<PlaybackEngine | null>;
  playbackFrameRef?: { current: PlaybackFrame | null };
  audioEngineRef: React.RefObject<PianoAudioEngine | null>;
  countInEnabled: boolean;
  practiceStorage?: PracticeStoragePort | null;
  activePieceProfile?: PieceProfile | null;
  getTimezoneOffsetMin?: () => number;
  onChangePlaybackSpeed?: (speed: number) => void;
  setMidiCaptureMode: (mode: "waiting" | "continuous") => void;
  resetMidiCapture: () => void;
  sliceContinuousMidiWindow?: (fromMs: number, toMs: number) => MidiInputEvent[];
  deviceNames?: readonly string[];
  syncWaitingToStep: (step: PracticeStep | null, state: "playing" | "paused" | "stopped") => void;
  resetWaitingCursor: (stepIndex?: number) => void;
  nowMs: () => number;
}

const EMPTY_ANCHORS: Record<string, AnchorOverride> = {};
const EMPTY_STRING_ARRAY: readonly string[] = [];
const EMPTY_CHUNK_JUNCTIONS: ChunkJunction[] = [];
const EMPTY_PASSAGE_CLUSTERS: PassageCluster[] = [];
const EMPTY_PERFORMANCE_CUES: PerformanceCue[] = [];

/**
 * Coordinates Guided Session lifecycle, Piano Command Keys routing, Stage 0 Waiting Mode
 * auto-graduation, continuous Motor Chunk playback, Micro-Rest timers, and Suspend/Resume.
 */
export function useGuidedSessionController({
  onResumeEvent,
  scoreDoc,
  solveResult,
  anchors = EMPTY_ANCHORS,
  removedRawAnchorUids = EMPTY_STRING_ARRAY,
  practiceSteps,
  motorChunks,
  macroSections,
  chunkJunctions = EMPTY_CHUNK_JUNCTIONS,
  passageClusters = EMPTY_PASSAGE_CLUSTERS,
  performanceCues = EMPTY_PERFORMANCE_CUES,
  effectivePracticeMode,
  playbackSpeed,
  playbackEngineRef,
  playbackFrameRef,
  audioEngineRef,
  countInEnabled,
  practiceStorage = null,
  activePieceProfile = null,
  getTimezoneOffsetMin,
  onChangePlaybackSpeed,
  setMidiCaptureMode,
  resetMidiCapture,
  sliceContinuousMidiWindow,
  deviceNames,
  syncWaitingToStep,
  resetWaitingCursor,
  nowMs,
}: UseGuidedSessionControllerOptions) {
  const studioMode = useGuidedSessionStore((s) => s.studioMode);
  const sessionPhase = useGuidedSessionStore((s) => s.sessionPhase);
  const sessionMode = useGuidedSessionStore((s) => s.sessionMode);
  const closingPhaseStarted = useGuidedSessionStore((s) => s.closingPhaseStarted);
  const completedBoutCount = useGuidedSessionStore((s) => s.completedBoutCount);
  const timeBoxMinutes = useGuidedSessionStore((s) => s.timeBoxMinutes);
  const selectedMacroSectionId = useGuidedSessionStore((s) => s.selectedMacroSectionId);
  const performanceDateKey = useGuidedSessionStore((s) => s.performanceDateKey);
  const chunkQueue = useGuidedSessionStore((s) => s.chunkQueue);
  const plannedQueue = useGuidedSessionStore((s) => s.plannedQueue);
  const currentQueueIndex = useGuidedSessionStore((s) => s.currentQueueIndex);
  const stage0State = useGuidedSessionStore((s) => s.stage0State);
  const schedulerState = useGuidedSessionStore((s) => s.schedulerState);
  const piecePracticeState = useGuidedSessionStore((s) => s.piecePracticeState);
  const lastPersistedEvent = useGuidedSessionStore((s) => s.lastPersistedEvent);
  const overspeedProbeEnabled = useGuidedSessionStore((s) => s.overspeedProbeEnabled);
  const blindColdProbeEnabled = useGuidedSessionStore((s) => s.blindColdProbeEnabled);
  const blindPeekUntilMs = useGuidedSessionStore((s) => s.blindPeekUntilMs);
  const bridgeWindowState = useGuidedSessionStore((s) => s.bridgeWindowState);
  const lastProbeResult = useGuidedSessionStore((s) => s.lastProbeResult);
  const scaffoldingPreference = useGuidedSessionStore((s) => s.scaffoldingPreference);
  const l3SilentBeatEnabled = useGuidedSessionStore((s) => s.l3SilentBeatEnabled);
  const scaffoldingPeekUntilMs = useGuidedSessionStore((s) => s.scaffoldingPeekUntilMs);
  const ehsEnabled = useGuidedSessionStore((s) => s.ehsEnabled);
  const ehsLookaheadPreset = useGuidedSessionStore((s) => s.ehsLookaheadPreset);
  const ehsGhostOpacity = useGuidedSessionStore((s) => s.ehsGhostOpacity);
  const ehsAutoStallFlashEnabled = useGuidedSessionStore((s) => s.ehsAutoStallFlashEnabled);
  const ehsProgressionPrompt = useGuidedSessionStore((s) => s.ehsProgressionPrompt);
  const bottomSlotView = useGuidedSessionStore((s) => s.bottomSlotView);
  const cc64CommandEnabled = useGuidedSessionStore((s) => s.cc64CommandEnabled);
  const microRestDurationSec = useGuidedSessionStore((s) => s.microRestDurationSec);
  const audiationPreviewMode = useGuidedSessionStore((s) => s.audiationPreviewMode);
  const audiationImageryTimerEnabled = useGuidedSessionStore((s) => s.audiationImageryTimerEnabled);
  const sessionStartedAtMs = useGuidedSessionStore((s) => s.sessionStartedAtMs);
  const microRestStartedAtMs = useGuidedSessionStore((s) => s.microRestStartedAtMs);
  const microRestDurationMs = useGuidedSessionStore((s) => s.microRestDurationMs);
  const microRestReminder = useGuidedSessionStore((s) => s.microRestReminder);
  const microRestState = useGuidedSessionStore((s) => s.microRestState);
  const macroRestStartedAtMs = useGuidedSessionStore((s) => s.macroRestStartedAtMs);
  const macroRestDurationMs = useGuidedSessionStore((s) => s.macroRestDurationMs);
  const audiationState = useGuidedSessionStore((s) => s.audiationState);
  const chunkPassCountsById = useGuidedSessionStore((s) => s.chunkPassCountsById);
  const commandNotice = useGuidedSessionStore((s) => s.commandNotice);
  const lastBoutSummary = useGuidedSessionStore((s) => s.lastBoutSummary);
  const suspendedSnapshot = useGuidedSessionStore((s) => s.suspendedSnapshot);

  const eventSeqRef = useRef(0);
  const nextEventSeq = useCallback(() => ++eventSeqRef.current, []);

  const resolveTimezoneOffsetMin = useCallback(
    (tsMs: number) => getTimezoneOffsetMin?.() ?? new Date(tsMs).getTimezoneOffset(),
    [getTimezoneOffsetMin],
  );

  const persistence = useGuidedPracticePersistence({
    scoreDoc,
    motorChunks,
    chunkJunctions,
    practiceStorage,
    activePieceProfile,
    performanceDateKey,
    nowMs,
    resolveTimezoneOffsetMin,
  });

  const sessionPlan = useMemo(() => {
    const t = nowMs();
    const tz = resolveTimezoneOffsetMin(t);
    const localDateKey = timestampToUtcDateKey(t, tz);
    return planGuidedSession({
      timeBoxMinutes,
      macroSections,
      motorChunks,
      chunkJunctions,
      passageClusters,
      performanceCues,
      piecePracticeState,
      selectedMacroSectionId,
      practiceMode: effectivePracticeMode,
      nowTimestampMs: t,
      nowLocalDateKey: localDateKey,
    });
  }, [
    timeBoxMinutes,
    macroSections,
    motorChunks,
    chunkJunctions,
    passageClusters,
    performanceCues,
    piecePracticeState,
    selectedMacroSectionId,
    effectivePracticeMode,
    nowMs,
    resolveTimezoneOffsetMin,
  ]);

  // Reset Guided Session store on unmount to avoid leaking across test renders
  useEffect(() => {
    return () => {
      useGuidedSessionStore.getState().reset();
    };
  }, []);

  const launchFilteredChunks = useMemo(() => {
    if (selectedMacroSectionId === null) return motorChunks;
    const filtered = motorChunks.filter((c) => c.sectionId === selectedMacroSectionId);
    return filtered.length > 0 ? filtered : motorChunks;
  }, [motorChunks, selectedMacroSectionId]);

  const activeChunk = useMemo(() => {
    if (sessionPhase === "launch") {
      return sessionPlan.items[0]?.chunk ?? launchFilteredChunks[0] ?? null;
    }
    return chunkQueue[currentQueueIndex] ?? null;
  }, [sessionPhase, sessionPlan, launchFilteredChunks, chunkQueue, currentQueueIndex]);

  const nextChunk = useMemo(() => {
    if (sessionPhase === "audiation") {
      return chunkQueue[currentQueueIndex + 1] ?? activeChunk;
    }
    return activeChunk;
  }, [sessionPhase, chunkQueue, currentQueueIndex, activeChunk]);

  const activeChunkSteps = useMemo(
    () => getStepsForChunk(scoreDoc, practiceSteps, activeChunk),
    [scoreDoc, practiceSteps, activeChunk],
  );

  const readyChunkSteps = useMemo(
    () => getStepsForChunk(scoreDoc, practiceSteps, nextChunk),
    [scoreDoc, practiceSteps, nextChunk],
  );

  const activeChunkMidis = useMemo(
    () => getMidisForChunk(scoreDoc, activeChunk),
    [scoreDoc, activeChunk],
  );

  const dualPitchDisabled = useMemo(
    () => hasDualPitchConflict(activeChunkMidis),
    [activeChunkMidis],
  );

  const audiationAndPeek = useGuidedAudiationAndPeek({
    scoreDoc,
    audioEngineRef,
    playbackSpeed,
    effectivePracticeMode,
    studioMode,
    sessionPhase,
    audiationState,
    nextChunk,
    nowMs,
  });

  const boutRunner = useGuidedBoutRunner({
    onResumeEvent,
    scoreDoc,
    practiceSteps,
    motorChunks,
    macroSections,
    chunkJunctions,
    passageClusters,
    performanceCues,
    effectivePracticeMode,
    playbackSpeed,
    playbackEngineRef,
    countInEnabled,
    activePieceProfile,
    scoreFingerprint: persistence.scoreFingerprint,
    onChangePlaybackSpeed,
    setMidiCaptureMode,
    resetMidiCapture,
    sliceContinuousMidiWindow,
    deviceNames,
    nowMs,
    resolveTimezoneOffsetMin,
    nextEventSeq,
    commitBoutEvent: persistence.commitBoutEvent,
    clearPeekTimer: audiationAndPeek.clearPeekTimer,
    peekStrikeTimestampsRef: audiationAndPeek.peekStrikeTimestampsRef,
    peekExemptTimestampsRef: audiationAndPeek.peekExemptTimestampsRef,
  });

  const lifecycle = useGuidedSessionLifecycle({
    scoreDoc,
    practiceSteps,
    motorChunks,
    macroSections,
    chunkJunctions,
    passageClusters,
    performanceCues,
    effectivePracticeMode,
    playbackSpeed,
    playbackEngineRef,
    onChangePlaybackSpeed,
    setMidiCaptureMode,
    resetMidiCapture,
    syncWaitingToStep,
    resetWaitingCursor,
    nowMs,
    resolveTimezoneOffsetMin,
    nextEventSeq,
    studioMode,
    sessionPhase,
    audiationImageryTimerEnabled,
    piecePracticeState,
    overspeedProbeEnabled,
    sessionPlan,
    launchFilteredChunks,
    activeChunk,
    startContinuousChunkPlay: boutRunner.startContinuousChunkPlay,
    clearActiveBout: boutRunner.clearActiveBout,
    resetSessionTracking: boutRunner.resetSessionTracking,
    stopAudiationPreview: audiationAndPeek.stopAudiationPreview,
  });

  const activeUnitMemoryState = activeChunk
    ? piecePracticeState?.chunkStates[activeChunk.chunkId]
    : undefined;
  const activeUnitRuntime = activeChunk
    ? schedulerState?.units[activeChunk.chunkId]
    : undefined;

  const scaffoldingPolicy = useMemo(() => {
    const isWaitingPhase =
      sessionPhase === "stage0" ||
      (sessionPhase === "paused" &&
        useGuidedSessionStore.getState().pausedFromPhase === "stage0") ||
      activeUnitRuntime?.activeRescue?.kind === "waiting-rescue";
    const useWaitingMode =
      sessionPhase === "playing"
        ? activeUnitRuntime?.activeRescue?.kind === "waiting-rescue"
        : isWaitingPhase
          ? true
          : undefined;
    return deriveScaffoldingPolicy(activeUnitMemoryState, {
      preference: scaffoldingPreference,
      phase: activeUnitRuntime?.phase,
      useWaitingMode,
      circuitBreakerTriggered: Boolean(activeUnitRuntime?.activeRescue),
      l3SilentBeatEnabled,
      ehsOverlayActive: ehsEnabled,
    });
  }, [
    activeUnitMemoryState,
    activeUnitRuntime,
    scaffoldingPreference,
    l3SilentBeatEnabled,
    ehsEnabled,
    sessionPhase,
  ]);

  const peekActive =
    studioMode === "guided" &&
    sessionPhase === "playing" &&
    scaffoldingPeekUntilMs !== null;

  const b0PeekDisabled =
    studioMode === "guided" &&
    sessionPhase === "playing" &&
    scaffoldingPolicy.cuesObscured &&
    hasB0Collision(activeChunkMidis);

  const hideKeyboardTargets =
    studioMode === "guided" &&
    sessionPhase === "playing" &&
    scaffoldingPolicy.hideKeyboardTargets &&
    !peekActive;

  const l2PreservedTargets = useMemo(
    () =>
      collectL2PreservedFingeringTargets(
        scoreDoc,
        solveResult,
        anchors,
        removedRawAnchorUids,
      ),
    [scoreDoc, solveResult, anchors, removedRawAnchorUids],
  );

  const fadingScaffoldingVisual = useMemo<FadingScaffoldingVisual | null>(() => {
    if (
      studioMode !== "guided" ||
      sessionPhase === "idle" ||
      sessionPhase === "launch" ||
      sessionPhase === "suspended"
    ) {
      return null;
    }
    return {
      level: scaffoldingPolicy.level,
      peekActive,
      preservedNoteUids: l2PreservedTargets.preservedNoteUids,
      preservedMeasureIndices: l2PreservedTargets.preservedMeasureIndices,
    };
  }, [studioMode, sessionPhase, scaffoldingPolicy.level, peekActive, l2PreservedTargets]);

  const commandRouting = useGuidedCommandRouting({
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
    cuesObscured: scaffoldingPolicy.cuesObscured,
    scaffoldingLevel: scaffoldingPolicy.level,
    ehsControllerRef: boutRunner.ehsControllerRef,
    clockAnchorRef: boutRunner.clockAnchorRef,
    activeBoutCtxRef: boutRunner.activeBoutCtxRef,
    peekExemptTimestampsRef: audiationAndPeek.peekExemptTimestampsRef,
    triggerScaffoldingPeek: audiationAndPeek.triggerScaffoldingPeek,
    triggerBlindPeek: audiationAndPeek.triggerBlindPeek,
    stopAudiationPreview: audiationAndPeek.stopAudiationPreview,
    startContinuousChunkPlay: boutRunner.startContinuousChunkPlay,
    beginChunkStage0: lifecycle.beginChunkStage0,
    handleStartSession: lifecycle.handleStartSession,
    handleSkipBridgeWindow: lifecycle.handleSkipBridgeWindow,
    advanceToQueuedChunkOrEnd: lifecycle.advanceToQueuedChunkOrEnd,
  });

  const commandKeyBadges = useMemo<
    Partial<Record<21 | 22 | 23 | 108, PianoCommandBadge>> | undefined
  >(
    () =>
      buildCommandKeyBadges({
        studioMode,
        sessionPhase,
        dualPitchDisabled,
        bottomSlotView,
        cuesObscured: scaffoldingPolicy.cuesObscured,
        b0PeekDisabled,
        peekActive,
      }),
    [
      studioMode,
      sessionPhase,
      dualPitchDisabled,
      bottomSlotView,
      scaffoldingPolicy.cuesObscured,
      b0PeekDisabled,
      peekActive,
    ],
  );

  const spotlightChunk = useMemo(
    () =>
      deriveSpotlightChunk({
        studioMode,
        sessionPhase,
        activeChunk,
        nextChunk,
      }),
    [studioMode, sessionPhase, activeChunk, nextChunk],
  );

  const remainingMinutes = useMemo(() => {
    if (sessionStartedAtMs === null) return timeBoxMinutes;
    const elapsedMin = Math.floor(Math.max(0, nowMs() - sessionStartedAtMs) / 60_000);
    return Math.max(0, timeBoxMinutes - elapsedMin);
  }, [sessionStartedAtMs, timeBoxMinutes, nowMs, sessionPhase, currentQueueIndex]);

  const microRestTick = evaluateMicroRestTick(
    microRestState ??
      createMicroRestState({
        startedAtMs: microRestStartedAtMs ?? nowMs(),
        durationSec: microRestDurationSec,
      }),
    nowMs(),
  );

  const audiationCue = useMemo(
    () =>
      deriveAudiationCue({
        nextChunk: sessionPhase === "audiation" ? nextChunk : null,
        nextChunkSteps: readyChunkSteps,
        solveResult,
        practiceMode: effectivePracticeMode,
        onsetSlices: scoreDoc?.onsetSlices,
        historicalPassCount: nextChunk ? (chunkPassCountsById[nextChunk.chunkId] ?? 0) : 0,
        previewMode: audiationPreviewMode,
        lastCoachTakeaway: nextChunk
          ? piecePracticeState?.chunkStates[nextChunk.chunkId]?.lastCoachTakeaway
          : undefined,
      }),
    [
      sessionPhase,
      nextChunk,
      readyChunkSteps,
      solveResult,
      effectivePracticeMode,
      scoreDoc?.onsetSlices,
      chunkPassCountsById,
      audiationPreviewMode,
      piecePracticeState,
    ],
  );

  const audiationImageryTick = audiationState
    ? evaluateAudiationImageryTick(audiationState, nowMs())
    : { active: false, remainingMs: 0, remainingSec: 0, completed: false };

  const macroRestRemainingSec =
    macroRestStartedAtMs === null
      ? Math.ceil(macroRestDurationMs / 1000)
      : Math.ceil(
          Math.max(0, macroRestDurationMs - Math.max(0, nowMs() - macroRestStartedAtMs)) / 1000,
        );

  const activePlannedItem = plannedQueue[currentQueueIndex] ?? null;

  const bridgeHandPreview = useMemo<BridgeHandPositionPreview | null>(
    () =>
      deriveBridgeHandPreview({
        studioMode,
        scoreDoc,
        sessionPhase,
        bridgeWindowState,
        solveResult,
        effectivePracticeMode,
        activePlannedItem,
        motorChunks,
        activeChunk,
        practiceSteps,
      }),
    [
      studioMode,
      scoreDoc,
      sessionPhase,
      bridgeWindowState,
      solveResult,
      effectivePracticeMode,
      activePlannedItem,
      motorChunks,
      activeChunk,
      practiceSteps,
    ],
  );

  const blindCurtainActive = Boolean(
    studioMode === "guided" &&
      blindColdProbeEnabled &&
      activePlannedItem?.boutKind === "cold-probe" &&
      (sessionPhase === "playing" || sessionPhase === "paused" || sessionPhase === "audiation"),
  );
  const blindPeeking = Boolean(
    blindCurtainActive && blindPeekUntilMs !== null && nowMs() < blindPeekUntilMs,
  );
  const blindProbeLabel = activePlannedItem?.cue
    ? `锚点：${activePlannedItem.cue.customLabel || activePlannedItem.cue.label}（第 ${activePlannedItem.cue.measureIndex + 1} 小节起）`
    : null;

  return {
    studioMode,
    sessionPhase,
    sessionMode,
    closingPhaseStarted,
    completedBoutCount,
    schedulerRoundNumber: schedulerState?.roundNumber ?? 1,
    timeBoxMinutes,
    selectedMacroSectionId,
    performanceDateKey,
    chunkQueue,
    plannedQueue,
    currentQueueIndex,
    activeChunk,
    nextChunk,
    activeChunkSteps,
    activeChunkMidis,
    dualPitchDisabled,
    stage0State,
    piecePracticeState,
    lastPersistedEvent,
    sessionPlan,
    bottomSlotView,
    cc64CommandEnabled,
    microRestDurationSec,
    audiationPreviewMode,
    audiationImageryTimerEnabled,
    overspeedProbeEnabled,
    blindColdProbeEnabled,
    blindCurtainActive,
    blindPeeking,
    blindProbeLabel,
    bridgeWindowState,
    bridgeHandPreview,
    lastProbeResult,
    scaffoldingPreference,
    l3SilentBeatEnabled,
    ehsEnabled,
    ehsLookaheadPreset,
    ehsGhostOpacity,
    ehsAutoStallFlashEnabled,
    ehsActive:
      studioMode === "guided" &&
      sessionPhase === "playing" &&
      ehsEnabled &&
      scaffoldingPolicy.level >= 1,
    ehsProgressionPrompt,
    ehsController: boutRunner.ehsControllerRef.current,
    clockAnchorRef: boutRunner.clockAnchorRef,
    peekActiveRef: audiationAndPeek.peekActiveRef,
    scaffoldingPolicy,
    scaffoldingLevel: scaffoldingPolicy.level,
    peekActive,
    b0PeekDisabled,
    hideKeyboardTargets,
    fadingScaffoldingVisual,
    microRestStartedAtMs,
    microRestDurationMs,
    microRestReminder,
    microRestState,
    microRestTick,
    macroRestRemainingSec,
    audiationState,
    audiationCue,
    audiationImageryTick,
    commandNotice,
    lastBoutSummary,
    suspendedSnapshot,
    commandKeyBadges,
    spotlightChunk,
    remainingMinutes,

    enterGuidedLaunch: () => useGuidedSessionStore.getState().enterGuidedLaunch(),
    returnToFreeStudio: () => {
      audiationAndPeek.stopAudiationPreview("manual-stop");
      useGuidedSessionStore.getState().returnToFreeStudio();
    },
    setTimeBoxMinutes: (m: 15 | 25 | 40) =>
      useGuidedSessionStore.getState().setTimeBoxMinutes(m),
    setSelectedMacroSectionId: (id: string | null) =>
      useGuidedSessionStore.getState().setSelectedMacroSectionId(id),
    setPerformanceDateKey: (dateKey: string | null) =>
      useGuidedSessionStore.getState().setPerformanceDateKey(dateKey),
    setCc64CommandEnabled: (enabled: boolean) =>
      useGuidedSessionStore.getState().setCc64CommandEnabled(enabled),
    setMicroRestDurationSec: (sec: number) =>
      useGuidedSessionStore.getState().setMicroRestDurationSec(sec),
    setAudiationPreviewMode: (mode: AudiationPreviewMode) =>
      useGuidedSessionStore.getState().setAudiationPreviewMode(mode),
    setAudiationImageryTimerEnabled: (enabled: boolean) =>
      useGuidedSessionStore.getState().setAudiationImageryTimerEnabled(enabled),
    setOverspeedProbeEnabled: (enabled: boolean) =>
      useGuidedSessionStore.getState().setOverspeedProbeEnabled(enabled),
    setBlindColdProbeEnabled: (enabled: boolean) =>
      useGuidedSessionStore.getState().setBlindColdProbeEnabled(enabled),
    setScaffoldingPreference: (pref: ScaffoldingPreference) =>
      useGuidedSessionStore.getState().setScaffoldingPreference(pref),
    setL3SilentBeatEnabled: (enabled: boolean) =>
      useGuidedSessionStore.getState().setL3SilentBeatEnabled(enabled),
    setEhsEnabled: (enabled: boolean) =>
      useGuidedSessionStore.getState().setEhsEnabled(enabled),
    setEhsLookaheadPreset: (preset: EhsActiveLookaheadPreset) =>
      useGuidedSessionStore.getState().setEhsLookaheadPreset(preset),
    setEhsGhostOpacity: (opacity: EhsGhostOpacity) =>
      useGuidedSessionStore.getState().setEhsGhostOpacity(opacity),
    setEhsAutoStallFlashEnabled: (enabled: boolean) =>
      useGuidedSessionStore.getState().setEhsAutoStallFlashEnabled(enabled),
    acceptEhsProgressionPrompt: () =>
      useGuidedSessionStore.getState().acceptEhsProgressionPrompt(),
    dismissEhsProgressionPrompt: () =>
      useGuidedSessionStore.getState().dismissEhsProgressionPrompt(),
    triggerScaffoldingPeek: audiationAndPeek.triggerScaffoldingPeek,
    setBottomSlotView: (v: "piano" | "feedback") =>
      useGuidedSessionStore.getState().setBottomSlotView(v),

    handleStartSession: lifecycle.handleStartSession,
    handleStartQuickTriage: lifecycle.handleStartQuickTriage,
    handleStartColdProbeDrill: lifecycle.handleStartColdProbeDrill,
    triggerBlindPeek: audiationAndPeek.triggerBlindPeek,
    handleSkipBridgeWindow: lifecycle.handleSkipBridgeWindow,
    handleMarkLastBoutHard: persistence.handleMarkLastBoutHard,
    persistCoachTakeaway: persistence.persistCoachTakeaway,
    handleSkipCircuitBreaker: lifecycle.handleSkipCircuitBreaker,
    executeCommandAction: commandRouting.executeCommandAction,
    routeGuidedMidiEvent: commandRouting.routeGuidedMidiEvent,
    routeGuidedKeyboardEvent: commandRouting.routeGuidedKeyboardEvent,
    handleStage0WrongNote: lifecycle.handleStage0WrongNote,
    handleStage0StepCompleted: lifecycle.handleStage0StepCompleted,
    handleSuspendForFingering: lifecycle.handleSuspendForFingering,
    handleResumeSuspendedSession: lifecycle.handleResumeSuspendedSession,
    handleEndSession: lifecycle.handleEndSession,
    triggerAudiationPreview: () => audiationAndPeek.triggerAudiationPreview(nextChunk),
    stopAudiationPreview: audiationAndPeek.stopAudiationPreview,
  };
}
