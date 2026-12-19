import { useCallback, useEffect, useMemo, useRef } from "react";
import type { ChunkJunction, MotorChunk } from "../../chunking/types";
import type { ScoreDocument } from "../../domain/types";
import {
  reducePiecePracticeState,
  roundSpeed,
  timestampToUtcDateKey,
  type MotorGrade,
  type PiecePracticeState,
} from "../../guided/motorFsrs";
import {
  loadOrReducePiecePracticeState,
  projectPieceStateForScore,
  writeDerivedSnapshot,
} from "../../guided/replayInvalidation";
import { getScoreIdentity } from "../../persistence/fingerprint";
import type {
  PieceProfile,
  PracticeEvent,
  PracticeStoragePort,
} from "../../persistence/storagePort";
import { useGuidedSessionStore } from "../../store/useGuidedSessionStore";
import type { PersistCoachTakeawayParams } from "../useExternalFocusCoach";

export interface UseGuidedPracticePersistenceOptions {
  scoreDoc: ScoreDocument | null;
  motorChunks: MotorChunk[];
  chunkJunctions: ChunkJunction[];
  practiceStorage: PracticeStoragePort | null;
  activePieceProfile: PieceProfile | null;
  performanceDateKey: string | null;
  nowMs: () => number;
  resolveTimezoneOffsetMin: (tsMs: number) => number;
}

export function useGuidedPracticePersistence({
  scoreDoc,
  motorChunks,
  chunkJunctions,
  practiceStorage,
  activePieceProfile,
  performanceDateKey,
  nowMs,
  resolveTimezoneOffsetMin,
}: UseGuidedPracticePersistenceOptions) {
  const eventPersistQueueRef = useRef<Promise<void>>(Promise.resolve());
  const enqueueEventPersist = useCallback((task: () => Promise<void>) => {
    const next = eventPersistQueueRef.current.then(task, task);
    eventPersistQueueRef.current = next.catch(() => undefined);
    return next;
  }, []);

  const scoreIdentity = useMemo(
    () => (scoreDoc ? getScoreIdentity(scoreDoc) : null),
    [scoreDoc],
  );
  const scoreFingerprint = scoreIdentity?.fingerprint ?? "";

  const projectForActiveScore = useCallback(
    (baseState: PiecePracticeState): PiecePracticeState => {
      if (!scoreDoc || !activePieceProfile || !scoreIdentity) {
        return baseState;
      }
      return projectPieceStateForScore(baseState, {
        currentFingerprint: scoreIdentity.fingerprint,
        currentMeasureHashes: scoreIdentity.measureHashes,
        measureHashesByFingerprint: activePieceProfile.measureHashesByFingerprint,
        ...(performanceDateKey ? { performanceDateKey } : {}),
      });
    },
    [scoreDoc, activePieceProfile?.measureHashesByFingerprint, scoreIdentity, performanceDateKey],
  );

  // Load persisted Motor-FSRS PiecePracticeState whenever piece, chunks, or performanceDateKey refresh
  useEffect(() => {
    if (!practiceStorage || !activePieceProfile) return;
    let cancelled = false;
    const t = nowMs();
    const tz = resolveTimezoneOffsetMin(t);
    const localDateKey = timestampToUtcDateKey(t, tz);
    void loadOrReducePiecePracticeState(practiceStorage, activePieceProfile.pieceId, {
      pieceId: activePieceProfile.pieceId,
      chunks: motorChunks,
      junctions: chunkJunctions,
      chunkOverrides: activePieceProfile.chunkOverrides,
      nowTimestampMs: t,
      nowLocalDateKey: localDateKey,
      ...(performanceDateKey ? { performanceDateKey } : {}),
    }).then(({ state }) => {
      if (cancelled) return;
      const store = useGuidedSessionStore.getState();
      const projectedState = projectForActiveScore(state);
      store.setPiecePracticeState(projectedState);
      const passCounts: Record<string, number> = {};
      for (const [id, unit] of Object.entries(projectedState.chunkStates)) {
        if (unit.reviewCount > 0) passCounts[id] = unit.reviewCount;
      }
      store.seedChunkPassCounts(passCounts);
    });
    return () => {
      cancelled = true;
    };
  }, [
    practiceStorage,
    activePieceProfile?.pieceId,
    activePieceProfile?.chunkOverrides,
    motorChunks,
    chunkJunctions,
    performanceDateKey,
    nowMs,
    resolveTimezoneOffsetMin,
    projectForActiveScore,
  ]);

  const reduceAndWriteSnapshot = useCallback(
    async (
      storage: PracticeStoragePort,
      pieceId: string,
      chunkOverrides: PieceProfile["chunkOverrides"],
      events: PracticeEvent[],
      timestampMs: number,
      localDateKey: string,
    ): Promise<PiecePracticeState> => {
      const perfDate = useGuidedSessionStore.getState().performanceDateKey;
      const nextState = reducePiecePracticeState(events, {
        pieceId,
        chunks: motorChunks,
        junctions: chunkJunctions,
        chunkOverrides,
        nowTimestampMs: timestampMs,
        nowLocalDateKey: localDateKey,
        ...(perfDate ? { performanceDateKey: perfDate } : {}),
      });
      await writeDerivedSnapshot(storage, pieceId, nextState);
      return nextState;
    },
    [motorChunks, chunkJunctions],
  );

  const commitBoutEvent = useCallback(
    (params: {
      newEvent: PracticeEvent;
      chunkId: string;
      autoGrade: MotorGrade;
      speedMultiplier: number;
      timestampMs: number;
      localDateKey: string;
    }) => {
      if (!practiceStorage || !activePieceProfile) return;
      const { newEvent, chunkId, autoGrade, speedMultiplier, timestampMs, localDateKey } = params;
      const updatedProfile: PieceProfile = {
        ...activePieceProfile,
        lastPracticedAtMs: timestampMs,
        bestStableSpeed: Math.max(
          activePieceProfile.bestStableSpeed ?? 0,
          autoGrade >= 3 ? roundSpeed(speedMultiplier) : 0,
        ),
      };
      void enqueueEventPersist(async () => {
        await practiceStorage.commit({
          practiceEvents: [newEvent],
          pieceProfiles: [updatedProfile],
        });
        const allEvents = await practiceStorage.listPracticeEvents(activePieceProfile.pieceId);
        const merged = allEvents.some((e) => e.eventId === newEvent.eventId)
          ? allEvents
          : [...allEvents, newEvent];
        const nextState = await reduceAndWriteSnapshot(
          practiceStorage,
          activePieceProfile.pieceId,
          activePieceProfile.chunkOverrides,
          merged,
          timestampMs,
          localDateKey,
        );
        const projected = projectForActiveScore(nextState);
        // Preserve any coach takeaway that may have arrived in memory before commit completed.
        const latestInMemoryTakeaway =
          useGuidedSessionStore.getState().piecePracticeState?.chunkStates[chunkId]
            ?.lastCoachTakeaway;
        const curUnit = projected.chunkStates[chunkId];
        if (latestInMemoryTakeaway && curUnit && !curUnit.lastCoachTakeaway) {
          projected.chunkStates[chunkId] = {
            ...curUnit,
            lastCoachTakeaway: latestInMemoryTakeaway,
          };
        }
        useGuidedSessionStore.getState().setPiecePracticeState(projected);
      }).catch(() => undefined);
    },
    [
      practiceStorage,
      activePieceProfile,
      enqueueEventPersist,
      reduceAndWriteSnapshot,
      projectForActiveScore,
    ],
  );

  const handleMarkLastBoutHard = useCallback(async () => {
    const store = useGuidedSessionStore.getState();
    const ev = store.lastPersistedEvent;
    if (!ev || store.lastBoutSummary?.markedHard) return;

    const updatedEvent: PracticeEvent = { ...ev, userGradeOverride: 2 };
    let nextPieceState = store.piecePracticeState;

    if (practiceStorage) {
      await enqueueEventPersist(async () => {
        await practiceStorage.applyPracticeEventGradeOverride?.(ev.eventId, 2);
        const events = await practiceStorage.listPracticeEvents(ev.pieceId);
        const patchedEvents = events.map((row) =>
          row.eventId === ev.eventId ? { ...row, userGradeOverride: 2 as const } : row,
        );
        const t = nowMs();
        const tz = resolveTimezoneOffsetMin(t);
        nextPieceState = await reduceAndWriteSnapshot(
          practiceStorage,
          ev.pieceId,
          activePieceProfile?.chunkOverrides,
          patchedEvents,
          t,
          timestampToUtcDateKey(t, tz),
        );
      });
    }

    let nextScheduler = store.schedulerState;
    if (nextScheduler && nextScheduler.units[store.lastBoutSummary?.chunkId ?? ""]) {
      const cid = store.lastBoutSummary!.chunkId;
      const unit = nextScheduler.units[cid];
      const lockedSpeed = nextPieceState?.chunkStates[cid]?.stableSpeed ?? ev.speedMultiplier;
      nextScheduler = {
        ...nextScheduler,
        units: {
          ...nextScheduler.units,
          [cid]: {
            ...unit,
            workingSpeed: lockedSpeed,
            stableSpeed: lockedSpeed,
            easyEligible: false,
          },
        },
      };
    }

    store.markLastBoutHardUI(
      updatedEvent,
      nextPieceState ? projectForActiveScore(nextPieceState) : null,
      nextScheduler,
    );
  }, [
    practiceStorage,
    enqueueEventPersist,
    nowMs,
    resolveTimezoneOffsetMin,
    reduceAndWriteSnapshot,
    activePieceProfile?.chunkOverrides,
    projectForActiveScore,
  ]);

  const persistCoachTakeaway = useCallback(
    ({ eventId, chunkId, takeaway }: PersistCoachTakeawayParams) => {
      const trimmed = takeaway.trim();
      if (!trimmed) return;
      useGuidedSessionStore.getState().updateChunkCoachTakeaway(chunkId, eventId, trimmed);
      if (!practiceStorage || !activePieceProfile) return;
      const pieceId = activePieceProfile.pieceId;
      const chunkOverrides = activePieceProfile.chunkOverrides;
      void enqueueEventPersist(async () => {
        await practiceStorage.applyPracticeEventCoachTakeaway?.(eventId, trimmed);
        const allEvents = await practiceStorage.listPracticeEvents(pieceId);
        const patchedEvents = allEvents.map((row) =>
          row.eventId === eventId ? { ...row, coachTakeaway: trimmed } : row,
        );
        const t = nowMs();
        const tz = resolveTimezoneOffsetMin(t);
        const nextState = await reduceAndWriteSnapshot(
          practiceStorage,
          pieceId,
          chunkOverrides,
          patchedEvents,
          t,
          timestampToUtcDateKey(t, tz),
        );
        const projected = projectForActiveScore(nextState);
        const curUnit = projected.chunkStates[chunkId];
        if (curUnit && !curUnit.lastCoachTakeaway) {
          projected.chunkStates[chunkId] = {
            ...curUnit,
            lastCoachTakeaway: trimmed,
          };
        }
        useGuidedSessionStore.getState().setPiecePracticeState(projected);
        useGuidedSessionStore.getState().updateChunkCoachTakeaway(chunkId, eventId, trimmed);
      }).catch(() => undefined);
    },
    [
      practiceStorage,
      activePieceProfile,
      enqueueEventPersist,
      nowMs,
      resolveTimezoneOffsetMin,
      reduceAndWriteSnapshot,
      projectForActiveScore,
    ],
  );

  return {
    scoreFingerprint,
    commitBoutEvent,
    handleMarkLastBoutHard,
    persistCoachTakeaway,
  };
}
