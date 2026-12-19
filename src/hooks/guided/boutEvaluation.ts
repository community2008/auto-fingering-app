import type { PlaybackClockAnchor } from "../../audio/playbackEngine";
import type { ChunkJunction, MotorChunk, PassageCluster } from "../../chunking/types";
import type { PracticeMode, PracticeStep, ScoreDocument } from "../../domain/types";
import type { AcousticProfileResult } from "../../guided/acousticProfile";
import { toPracticeEventAcoustic } from "../../guided/acousticProfile";
import type {
  BoundedAttributionResult,
  SwitchPointSpec,
} from "../../guided/boundedAttribution";
import {
  createBridgeWindowState,
  isEmpiricalJunctionFault,
  recordEmpiricalJunctionOutcome,
  resolveBridgeWindowSpan,
  type BridgeWindowState,
  type EmpiricalJunctionTracker,
} from "../../guided/bridgeWindow";
import {
  computeColdProbeIsCrossDay,
  evaluateColdStartProbeOutcome,
} from "../../guided/coldStartProbe";
import {
  recordEhsBoutProgression,
  resolveEffectiveEhsPreset,
  type EhsActiveLookaheadPreset,
  type EhsLookaheadPreset,
  type EhsProgressionPrompt,
  type EhsProgressionState,
} from "../../guided/ehsController";
import {
  deriveScaffoldingPolicy,
  type ScaffoldingLevel,
  type ScaffoldingPolicy,
  type ScaffoldingPreference,
} from "../../guided/fadingScaffolding";
import {
  roundSpeed,
  spanContains,
  type MotorGrade,
  type MotorUnitMemoryState,
  type PiecePracticeState,
} from "../../guided/motorFsrs";
import {
  advanceMotorScheduler,
  recordSchedulerBoutOutcome,
  shouldOfferEarlyMacroRest,
  type MotorSchedulerState,
} from "../../guided/motorScheduler";
import type { PlannedQueueItem } from "../../guided/sessionPlanner";
import type { MidiInputEvent } from "../../midi/webMidi";
import type { PracticeEvent } from "../../persistence/storagePort";

export interface ActiveBoutContext {
  chunk: MotorChunk;
  plannedItem: PlannedQueueItem | null;
  expectedSteps: PracticeStep[];
  startScoreSec: number;
  endScoreSec: number;
  speedMultiplier: number;
  practiceMode: PracticeMode;
  scaffoldingLevel: ScaffoldingLevel;
  ehsLookaheadPreset: EhsLookaheadPreset;
  l3RelaxedDrift: boolean;
  startedAtMs: number;
  anchor: PlaybackClockAnchor | null;
  isLinkedVerify?: boolean;
  switchPointSpec?: SwitchPointSpec;
}

export function resolveBridgeStateForBout(params: {
  scoreDoc: ScoreDocument;
  practiceSteps: PracticeStep[];
  motorChunks: MotorChunk[];
  schedulerState: MotorSchedulerState | null;
  currentBridgeState: BridgeWindowState | null;
  chunk: MotorChunk;
  plannedItem: PlannedQueueItem | null;
  playbackSpeed: number;
  nowMs: number;
}): {
  activeBridge: BridgeWindowState | null;
  shouldPersistToStore: boolean;
} {
  const {
    scoreDoc,
    practiceSteps,
    motorChunks,
    schedulerState,
    currentBridgeState,
    chunk,
    plannedItem,
    playbackSpeed,
    nowMs,
  } = params;

  if (plannedItem?.boutKind === "bridge" && plannedItem.junction) {
    if (
      !currentBridgeState ||
      currentBridgeState.junction.junctionId !== plannedItem.junction.junctionId
    ) {
      const leftChunk =
        motorChunks.find((c) => c.chunkId === plannedItem.junction!.leftChunkId) ?? chunk;
      const rightChunk =
        motorChunks.find((c) => c.chunkId === plannedItem.junction!.rightChunkId) ?? chunk;
      const bSpan = resolveBridgeWindowSpan({
        scoreDoc,
        practiceSteps,
        junction: plannedItem.junction,
        leftChunk,
        rightChunk,
      });
      const unitRt = schedulerState?.units[chunk.chunkId];
      const baseSpeed =
        plannedItem.preBridgeOriginalSpeed ??
        unitRt?.activeRescue?.preRescueSpeed ??
        unitRt?.workingSpeed ??
        playbackSpeed;
      const trigger = plannedItem.itemId.startsWith("switch-bridge-")
        ? "switch-mismatch"
        : plannedItem.itemId.startsWith("mid-bridge-")
          ? "static-prewarm"
          : "empirical-fault";
      const created = createBridgeWindowState({
        trigger,
        junction: plannedItem.junction,
        leftChunk,
        rightChunk,
        span: bSpan,
        originalSpeed: baseSpeed,
        startedAtMs: nowMs,
        ...(plannedItem.targetSpeed && trigger !== "static-prewarm"
          ? { speedFactor: plannedItem.targetSpeed / Math.max(0.25, baseSpeed) }
          : {}),
      });
      return { activeBridge: created, shouldPersistToStore: true };
    }
    return { activeBridge: currentBridgeState, shouldPersistToStore: false };
  }

  if (currentBridgeState && plannedItem?.boutKind !== "bridge") {
    return { activeBridge: null, shouldPersistToStore: true };
  }
  return { activeBridge: currentBridgeState, shouldPersistToStore: false };
}

export function resolveBoutExecutionConfig(params: {
  chunk: MotorChunk;
  plannedItem: PlannedQueueItem | null;
  schedulerState: MotorSchedulerState | null;
  piecePracticeState: PiecePracticeState | null;
  activeBridge: BridgeWindowState | null;
  scaffoldingPreference: ScaffoldingPreference;
  l3SilentBeatEnabled: boolean;
  ehsEnabled: boolean;
  ehsLookaheadPreset: EhsActiveLookaheadPreset;
  sessionStartedAtMs: number | null;
  playbackSpeed: number;
  effectivePracticeMode: PracticeMode;
  resolvedCountInBeats: number | undefined;
}): {
  boutScaffolding: ScaffoldingPolicy;
  ehsPresetForBout: EhsLookaheadPreset;
  speedFromScheduler: number;
  boutPracticeMode: PracticeMode;
  metronomeMode: "full" | "count-in-only";
  countInBeats: number | undefined;
} {
  const {
    chunk,
    plannedItem,
    schedulerState,
    piecePracticeState,
    activeBridge,
    scaffoldingPreference,
    l3SilentBeatEnabled,
    ehsEnabled,
    ehsLookaheadPreset,
    sessionStartedAtMs,
    playbackSpeed,
    effectivePracticeMode,
    resolvedCountInBeats,
  } = params;

  const unitRuntime = schedulerState?.units[chunk.chunkId];
  const chunkPersistedState = piecePracticeState?.chunkStates[chunk.chunkId];
  const boutScaffolding = deriveScaffoldingPolicy(chunkPersistedState, {
    preference: scaffoldingPreference,
    phase: unitRuntime?.phase,
    useWaitingMode: unitRuntime?.activeRescue?.kind === "waiting-rescue" ? true : false,
    circuitBreakerTriggered: Boolean(unitRuntime?.activeRescue),
    l3SilentBeatEnabled,
    ehsOverlayActive: ehsEnabled,
  });
  const ehsPresetForBout = resolveEffectiveEhsPreset({
    enabled: ehsEnabled,
    preset: ehsLookaheadPreset,
    scaffoldingLevel: boutScaffolding.level,
  });
  const hasChunkHistory = Boolean(
    (chunkPersistedState &&
      chunkPersistedState.reviewCount > 0 &&
      (sessionStartedAtMs === null ||
        (chunkPersistedState.lastEventTimestampMs ?? 0) < sessionStartedAtMs)) ||
      plannedItem?.isClusterWarmStart,
  );
  const speedFromScheduler = activeBridge
    ? activeBridge.activeSpeed
    : unitRuntime?.activeRescue
      ? unitRuntime.activeRescue.targetSpeed
      : unitRuntime && (hasChunkHistory || unitRuntime.speedUpgradesThisSession > 0)
        ? unitRuntime.workingSpeed
        : plannedItem && (hasChunkHistory || plannedItem.boutKind !== "chunk")
          ? plannedItem.targetSpeed
          : playbackSpeed;

  const boutPracticeMode: PracticeMode =
    unitRuntime?.activeRescue?.kind === "single-hand-isolation" &&
    unitRuntime.activeRescue.isolatedHand
      ? unitRuntime.activeRescue.isolatedHand === "RH"
        ? "rh-only"
        : "lh-only"
      : effectivePracticeMode;

  const metronomeMode = boutScaffolding.useCountInOnlyMetronome ? "count-in-only" : "full";
  const countInBeats =
    metronomeMode === "count-in-only" && plannedItem?.boutKind !== "bridge"
      ? undefined
      : resolvedCountInBeats;

  return {
    boutScaffolding,
    ehsPresetForBout,
    speedFromScheduler,
    boutPracticeMode,
    metronomeMode,
    countInBeats,
  };
}

export function resolveBoutSwitchPoint(
  passageClusters: PassageCluster[],
  scoreDoc: ScoreDocument,
  ctx: Pick<ActiveBoutContext, "switchPointSpec" | "chunk" | "startScoreSec">,
): SwitchPointSpec | undefined {
  if (ctx.switchPointSpec) return ctx.switchPointSpec;
  for (const cluster of passageClusters) {
    for (const inst of cluster.instances) {
      if (
        inst.switchPoint &&
        inst.switchPoint.alternateBranchMidis.length > 0 &&
        spanContains(inst.startCoord, inst.endCoord, ctx.chunk.startCoord, ctx.chunk.endCoord)
      ) {
        return {
          startScoreSec:
            scoreDoc.measureTimelines[inst.switchPoint.measureIndex]?.startSec ?? ctx.startScoreSec,
          alternateBranches: [
            {
              branchId: inst.switchPoint.alternateBranchLabels[0] ?? inst.switchPoint.switchId,
              stepMidis: inst.switchPoint.alternateBranchMidis,
            },
          ],
        };
      }
    }
  }
  return undefined;
}

export function buildPracticeEventFromBout(params: {
  ctx: ActiveBoutContext;
  attr: BoundedAttributionResult;
  autoGrade: MotorGrade;
  acousticProfile: AcousticProfileResult | undefined;
  prevUnit: MotorUnitMemoryState | undefined;
  isFirstChunkVisitInSession: boolean;
  activeBridgeState: BridgeWindowState | null;
  ehsEnabled: boolean;
  storeEhsLookaheadPreset: EhsLookaheadPreset;
  sessionId: string | null;
  pieceId: string;
  scoreFingerprint: string;
  timestampMs: number;
  localDateKey: string;
  timezoneOffsetMin: number;
  seq: number;
}): {
  newEvent: PracticeEvent;
  boutKind: "chunk" | "bridge" | "cold-probe";
  wasColdFirstPass: boolean;
  effectiveBoutEhsPreset: EhsLookaheadPreset;
} {
  const {
    ctx,
    attr,
    autoGrade,
    acousticProfile,
    prevUnit,
    isFirstChunkVisitInSession,
    activeBridgeState,
    ehsEnabled,
    storeEhsLookaheadPreset,
    sessionId,
    pieceId,
    scoreFingerprint,
    timestampMs,
    localDateKey,
    timezoneOffsetMin,
    seq,
  } = params;

  const boutKind = ctx.plannedItem?.boutKind ?? "chunk";
  const crossedSleepGate =
    Boolean(prevUnit?.lastSleepGateDateKey && prevUnit.lastSleepGateDateKey < localDateKey);
  const wasColdFirstPass =
    boutKind === "cold-probe"
      ? computeColdProbeIsCrossDay(prevUnit, timestampMs, localDateKey)
      : Boolean(ctx.plannedItem?.isColdFirstPass) ||
        (crossedSleepGate && isFirstChunkVisitInSession);

  const isLinkedVerifyBout = Boolean(ctx.isLinkedVerify && activeBridgeState?.phase === "linked-verify");
  const endCoord =
    boutKind === "cold-probe" && ctx.plannedItem?.probeEndCoord
      ? ctx.plannedItem.probeEndCoord
      : isLinkedVerifyBout && activeBridgeState
        ? activeBridgeState.rightChunk.endCoord
        : ctx.chunk.endCoord;
  const startCoord =
    boutKind === "cold-probe" && ctx.plannedItem?.cue
      ? ctx.plannedItem.cue.coord
      : isLinkedVerifyBout && activeBridgeState
        ? activeBridgeState.leftChunk.startCoord
        : ctx.chunk.startCoord;

  const scaffoldingLevel: 0 | 1 | 2 | 3 = ctx.scaffoldingLevel;
  const effectiveBoutEhsPreset: EhsLookaheadPreset =
    ehsEnabled && scaffoldingLevel >= 1
      ? ctx.ehsLookaheadPreset !== "off"
        ? ctx.ehsLookaheadPreset
        : storeEhsLookaheadPreset
      : "off";

  const newEvent: PracticeEvent = {
    eventId: `ev-${sessionId ?? "gs"}-${timestampMs}-${seq}`,
    pieceId,
    scoreFingerprint,
    timestampMs,
    localDateKey,
    timezoneOffsetMin,
    sessionId: sessionId ?? `gs-${timestampMs}`,
    boutKind,
    startCoord,
    endCoord,
    ...(ctx.plannedItem?.junction
      ? { junctionBoundaryCoord: ctx.plannedItem.junction.boundaryCoord }
      : {}),
    ...(ctx.plannedItem?.cue ? { cueCoord: ctx.plannedItem.cue.coord } : {}),
    practiceMode: ctx.practiceMode,
    speedMultiplier: roundSpeed(ctx.speedMultiplier),
    durationSec: Math.max(0.1, (timestampMs - ctx.startedAtMs) / 1000),
    passCount: 1,
    wasColdFirstPass,
    scaffoldingLevel,
    ehsLookaheadPreset: effectiveBoutEhsPreset,
    autoGrade,
    fluency: attr.fluency,
    ...(acousticProfile ? { acoustic: toPracticeEventAcoustic(acousticProfile) } : {}),
    measureFaultCounts: attr.measureFaultCounts,
  };

  return { newEvent, boutKind, wasColdFirstPass, effectiveBoutEhsPreset };
}

export function evaluatePostBoutUpdates(params: {
  ctx: ActiveBoutContext;
  boutKind: "chunk" | "bridge" | "cold-probe";
  wasColdFirstPass: boolean;
  effectiveBoutEhsPreset: EhsLookaheadPreset;
  attr: BoundedAttributionResult;
  autoGrade: MotorGrade;
  clockAnchor: PlaybackClockAnchor;
  midiEvents: MidiInputEvent[];
  hasPlayedNotes: boolean;
  isExemptPeekKey: (ev: MidiInputEvent) => boolean;
  scoreDoc: ScoreDocument;
  motorChunks: MotorChunk[];
  chunkJunctions: ChunkJunction[];
  schedulerState: MotorSchedulerState | null;
  empiricalTracker: EmpiricalJunctionTracker;
  ehsProgressionState: EhsProgressionState;
  probeRetriesByItemId: Record<string, number>;
  timestampMs: number;
  seq: number;
}): {
  nextScheduler: MotorSchedulerState | null;
  nextEmpiricalTracker: EmpiricalJunctionTracker;
  insertRescueItem: PlannedQueueItem | null;
  enterMacroRest: boolean;
  lastProbeResult: ReturnType<typeof evaluateColdStartProbeOutcome> | null;
  pauseForProbeFailure: boolean;
  ehsProgression: {
    nextState: EhsProgressionState;
    prompt: EhsProgressionPrompt | null;
  };
  headlinePrefix: string;
  gradeLabel: "Easy" | "Good" | "Hard" | "Again";
  pct: number;
} {
  const {
    ctx,
    boutKind,
    wasColdFirstPass,
    effectiveBoutEhsPreset,
    attr,
    autoGrade,
    clockAnchor,
    midiEvents,
    hasPlayedNotes,
    isExemptPeekKey,
    scoreDoc,
    motorChunks,
    chunkJunctions,
    schedulerState,
    empiricalTracker,
    ehsProgressionState,
    probeRetriesByItemId,
    timestampMs,
    seq,
  } = params;

  let nextScheduler = schedulerState;
  let insertRescueItem: PlannedQueueItem | null = null;
  let enterMacroRest = false;

  const adjacentJunctions = chunkJunctions.filter(
    (j) => j.leftChunkId === ctx.chunk.chunkId || j.rightChunkId === ctx.chunk.chunkId,
  );
  const faultedAdjacentJunction = hasPlayedNotes
    ? adjacentJunctions.find((junc) =>
        isEmpiricalJunctionFault({
          attribution: attr,
          junction: junc,
          expectedSteps: ctx.expectedSteps,
        }),
      )
    : undefined;

  if (nextScheduler) {
    const faultedSteps: number[] = [];
    for (const missed of attr.missedNotes) faultedSteps.push(missed.stepIndex);
    for (const brk of attr.hesitationBreaks) faultedSteps.push(brk.stepIndex);
    const boundaryFault =
      Boolean(faultedAdjacentJunction) ||
      attr.fluency.junctionHesitationRatio > 1.6 ||
      attr.hesitationBreaks.some((b) => b.isJunction);

    nextScheduler = recordSchedulerBoutOutcome(nextScheduler, {
      chunkId: ctx.chunk.chunkId,
      boutKind,
      junction: ctx.plannedItem?.junction ?? faultedAdjacentJunction,
      practiceMode: ctx.practiceMode,
      speedMultiplier: ctx.speedMultiplier,
      grade: autoGrade,
      pitchAccuracy: attr.fluency.pitchAccuracy,
      stallDetected: attr.fluency.stallDetected,
      interiorHesitationCount: attr.fluency.interiorHesitationCount,
      junctionHesitationRatio: attr.fluency.junctionHesitationRatio,
      dominantHandFaultRatio: attr.fluency.dominantHandFaultRatio,
      faultedSteps,
      boundaryFault,
      isColdFirstPass: wasColdFirstPass,
      durationMs: Math.max(1000, timestampMs - ctx.startedAtMs),
      nowMs: timestampMs,
    });

    const updatedUnit = nextScheduler.units[ctx.chunk.chunkId];
    if (updatedUnit?.activeRescue) {
      const isBridgeRescue = updatedUnit.activeRescue.kind === "bridge";
      const bridgeBaseSpeed = isBridgeRescue
        ? Math.max(updatedUnit.activeRescue.preRescueSpeed, ctx.speedMultiplier)
        : updatedUnit.activeRescue.preRescueSpeed;
      const rescueTargetSpeed = isBridgeRescue
        ? Math.max(0.45, roundSpeed(bridgeBaseSpeed * 0.88))
        : updatedUnit.activeRescue.targetSpeed;
      insertRescueItem = {
        itemId: `rescue-${seq}-${ctx.chunk.chunkId}`,
        segment: "middle-build",
        boutKind: isBridgeRescue ? "bridge" : "chunk",
        chunk: ctx.chunk,
        ...(updatedUnit.activeRescue.junction
          ? { junction: updatedUnit.activeRescue.junction }
          : {}),
        skipStage0: updatedUnit.activeRescue.kind !== "waiting-rescue",
        isColdFirstPass: false,
        targetSpeed: rescueTargetSpeed,
        ...(isBridgeRescue ? { preBridgeOriginalSpeed: bridgeBaseSpeed } : {}),
        estimatedDurationSec: 25,
      };
    } else if (shouldOfferEarlyMacroRest(nextScheduler, timestampMs)) {
      nextScheduler = advanceMotorScheduler(nextScheduler, timestampMs);
      enterMacroRest = nextScheduler.currentDirective.kind === "macro-rest";
    }
  }

  let nextEmpiricalTracker = empiricalTracker;
  if (boutKind === "chunk" && !insertRescueItem && hasPlayedNotes) {
    for (const junc of adjacentJunctions) {
      const empRes = recordEmpiricalJunctionOutcome(nextEmpiricalTracker, {
        junction: junc,
        attribution: attr,
        expectedSteps: ctx.expectedSteps,
      });
      nextEmpiricalTracker = empRes.tracker;
      if (empRes.triggered) {
        const leftChunk = motorChunks.find((c) => c.chunkId === junc.leftChunkId) ?? ctx.chunk;
        const activeSpeed = Math.max(0.45, roundSpeed(ctx.speedMultiplier * 0.88));
        insertRescueItem = {
          itemId: `emp-bridge-${seq}-${junc.junctionId}`,
          segment: "middle-build",
          boutKind: "bridge",
          chunk: leftChunk,
          junction: junc,
          skipStage0: true,
          isColdFirstPass: false,
          targetSpeed: activeSpeed,
          preBridgeOriginalSpeed: ctx.speedMultiplier,
          estimatedDurationSec: 25,
        };
        break;
      }
    }
  }

  let lastProbeResult: ReturnType<typeof evaluateColdStartProbeOutcome> | null = null;
  let pauseForProbeFailure = false;
  if (boutKind === "cold-probe" && ctx.plannedItem?.cue) {
    const retriesUsed = probeRetriesByItemId[ctx.plannedItem.itemId] ?? 0;
    lastProbeResult = evaluateColdStartProbeOutcome({
      attribution: attr,
      clockAnchor,
      expectedSteps: ctx.expectedSteps,
      midiEvents,
      measureTimelines: scoreDoc.measureTimelines,
      cue: ctx.plannedItem.cue,
      chunkJunctions,
      retriesUsed,
      isExemptPeekKey,
    });

    if (!lastProbeResult.passed) {
      pauseForProbeFailure = true;
      if (lastProbeResult.queuedBridgeJunction) {
        const qJunc = lastProbeResult.queuedBridgeJunction;
        const qLeft = motorChunks.find((c) => c.chunkId === qJunc.leftChunkId) ?? ctx.chunk;
        insertRescueItem = {
          itemId: `switch-bridge-${seq}-${qJunc.junctionId}`,
          segment: "middle-build",
          boutKind: "bridge",
          chunk: qLeft,
          junction: qJunc,
          skipStage0: true,
          isColdFirstPass: false,
          targetSpeed: Math.max(0.5, roundSpeed(ctx.speedMultiplier * 0.88)),
          estimatedDurationSec: 25,
        };
      }
    }
  }

  const gradeLabel =
    autoGrade === 4
      ? "Easy"
      : autoGrade === 3
        ? "Good"
        : autoGrade === 2
          ? "Hard"
          : "Again";
  const pct = Math.round(attr.fluency.pitchAccuracy * 100);
  const headlinePrefix =
    boutKind === "cold-probe" && ctx.plannedItem?.cue
      ? `冷启动检索「${ctx.plannedItem.cue.customLabel || ctx.plannedItem.cue.label}」`
      : boutKind === "bridge"
        ? `接缝桥接联排（m.${ctx.chunk.startMeasureIndex + 1}–${ctx.chunk.endMeasureIndex + 1}）`
        : `块 ${ctx.chunk.index + 1}（m.${ctx.chunk.startMeasureIndex + 1}–${ctx.chunk.endMeasureIndex + 1}）`;

  const ehsProgression = recordEhsBoutProgression(ehsProgressionState, {
    ehsActive: effectiveBoutEhsPreset !== "off",
    autoGrade,
    pitchAccuracy: attr.fluency.pitchAccuracy,
    interiorHesitationCount: attr.fluency.interiorHesitationCount,
    stallDetected: attr.fluency.stallDetected,
  });

  return {
    nextScheduler,
    nextEmpiricalTracker,
    insertRescueItem,
    enterMacroRest,
    lastProbeResult,
    pauseForProbeFailure,
    ehsProgression,
    headlinePrefix,
    gradeLabel,
    pct,
  };
}
