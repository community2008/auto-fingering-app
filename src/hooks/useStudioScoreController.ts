import { useEffect, useMemo, useRef, useState } from "react";
import { buildMeasureRiskSummaries } from "../components/MarginRiskGutter";
import type { AnchorMarkerInfo } from "../components/ScoreViewer";
import { sortWarningsForNavigation } from "../components/warningUtils";
import type {
  AnchorOverride,
  AnchorOverrideMode,
  Finger,
  Hand,
  HandSpanProfile,
  PriorMode,
  ScoreDocument,
  ScoreRepairOption,
  ScoreRepairSuggestion,
  TransitionCue,
} from "../domain/types";
import type { MxlContainer } from "../musicxml/mxl";
import { parseMusicXml } from "../musicxml/parser";
import {
  applyAllScoreRepairsToXml,
  applyScoreRepairToXml,
  type BatchScoreRepairSelection,
} from "../musicxml/repairWriter";
import type { ExportFormat } from "../musicxml/scoreSession";
import { remapAnchorState, type AnchorState } from "../persistence/anchorDrafts";
import type { PriorLoadProgress } from "../prior/loader";
import { applyAnchorOverridesToSlices, localResolveFingering } from "../solver/localResolve";
import { computeNextAnchorState, useStudioStore } from "../store/useStudioStore";
import { createSolverClient, SolverCancelledError, type SolverClient } from "../workers/solverClient";
import type { PlaybackEngine } from "../audio/playbackEngine";

export interface UseStudioScoreControllerOptions {
  solverClientFactory?: () => SolverClient;
  playbackEngineRef: React.RefObject<PlaybackEngine | null>;
  closePopover: () => void;
}

export function useStudioScoreController({
  solverClientFactory = createSolverClient,
  playbackEngineRef,
  closePopover,
}: UseStudioScoreControllerOptions) {
  const solverClientRef = useRef<SolverClient | null>(null);
  const [isResolving, setIsResolving] = useState<boolean>(false);
  const [priorLoading, setPriorLoading] = useState<boolean>(false);
  const [priorProgress, setPriorProgress] = useState<PriorLoadProgress | null>(null);
  const [priorFallbackReason, setPriorFallbackReason] = useState<string | null>(null);
  const [repairPanelOpen, setRepairPanelOpen] = useState<boolean>(false);
  const [isApplyingRepair, setIsApplyingRepair] = useState<boolean>(false);
  const [dismissedRepairIds, setDismissedRepairIds] = useState<Set<string>>(() => new Set());
  const [warningNavIndex, setWarningNavIndex] = useState<number>(-1);

  const rawXmlText = useStudioStore((s) => s.rawXmlText);
  const isSingleStaff = useStudioStore((s) => s.isSingleStaff);
  const singleStaffHand = useStudioStore((s) => s.singleStaffHand);
  const handSpanProfile = useStudioStore((s) => s.handSpanProfile);
  const ignoreExistingFingerings = useStudioStore((s) => s.ignoreExistingFingerings);
  const scoreDoc = useStudioStore((s) => s.scoreDoc);
  const solveResult = useStudioStore((s) => s.solveResult);
  const anchors = useStudioStore((s) => s.anchors);
  const removedRawAnchorUids = useStudioStore((s) => s.removedRawAnchorUids);
  const selectedNoteUid = useStudioStore((s) => s.selectedNoteUid);

  useEffect(() => {
    const client = solverClientFactory();
    solverClientRef.current = client;
    return () => {
      client.dispose();
      solverClientRef.current = null;
    };
  }, [solverClientFactory]);

  useEffect(() => {
    setWarningNavIndex(-1);
  }, [solveResult]);

  useEffect(() => {
    setDismissedRepairIds(new Set());
  }, [rawXmlText]);

  const solveScore = async (
    score: ScoreDocument,
    profile: HandSpanProfile,
    ignoreAnchors: boolean,
    state: AnchorState,
  ) => {
    const client = solverClientRef.current;
    if (!client) throw new SolverCancelledError();
    const store = useStudioStore.getState();
    store.setStatus("正在计算指法...");
    const slicesToSolve = applyAnchorOverridesToSlices(
      score.onsetSlices,
      state.anchors,
      state.removedRawAnchorUids,
      ignoreAnchors,
    );

    const isModelAssist = store.priorMode === "model-assist";
    if (isModelAssist) {
      setPriorLoading(true);
      setPriorFallbackReason(null);
    }

    let result;
    try {
      result = await client.solve(slicesToSolve, profile, {
        ignoreExistingFingerings: false,
        ...(isModelAssist
          ? {
              priorMode: store.priorMode,
              lambda: store.priorLambda,
              ...(store.customModelBaseUrl ? { customModelBaseUrl: store.customModelBaseUrl } : {}),
              onPriorProgress: (prog) => setPriorProgress(prog),
            }
          : {}),
      });
    } finally {
      if (isModelAssist) {
        setPriorLoading(false);
      }
    }

    if (result.priorFallbackReason) {
      setPriorFallbackReason(result.priorFallbackReason);
    } else if (isModelAssist && result.priorUsed) {
      setPriorFallbackReason(null);
    }

    return result;
  };

  const solveAndRender = async (
    nextDoc: ScoreDocument,
    nextRawXml: string,
    nextFileName: string,
    nextFormat: ExportFormat,
    nextMxl: MxlContainer | undefined,
    profile: HandSpanProfile,
    ignoreAnchors: boolean,
  ) => {
    playbackEngineRef.current?.stop();
    const store = useStudioStore.getState();
    const result = await solveScore(nextDoc, profile, ignoreAnchors, store);
    store.setSolvedScore({
      scoreDoc: nextDoc,
      rawXmlText: nextRawXml,
      mxlContainer: nextMxl,
      fileName: nextFileName,
      exportFormat: nextFormat,
      solveResult: result,
    });
  };

  const reSolveScore = async (
    xmlText: string,
    singleStaff: boolean,
    handOverride: Hand,
    profile: HandSpanProfile,
    ignoreAnchors: boolean,
  ) => {
    const store = useStudioStore.getState();
    store.setErrorMsg(null);
    try {
      const nextDoc = parseMusicXml(
        xmlText,
        singleStaff ? { singleStaffHandOverride: handOverride } : undefined,
      );
      await solveAndRender(
        nextDoc,
        xmlText,
        store.fileName,
        store.exportFormat,
        store.mxlContainer,
        profile,
        ignoreAnchors,
      );
    } catch (err) {
      if (err instanceof SolverCancelledError) {
        return;
      }
      store.setErrorMsg(err instanceof Error ? err.message : String(err));
      store.setStatus("错误");
    }
  };

  const handleSingleStaffHandToggle = async (nextHand: Hand) => {
    if (!rawXmlText || !isSingleStaff || nextHand === singleStaffHand) return;
    useStudioStore.getState().setSingleStaffHand(nextHand);
    await reSolveScore(
      rawXmlText,
      isSingleStaff,
      nextHand,
      handSpanProfile,
      ignoreExistingFingerings,
    );
  };

  const handleProfileChange = (nextProfile: HandSpanProfile) => {
    useStudioStore.getState().setHandSpanProfile(nextProfile);
    if (rawXmlText) {
      void reSolveScore(
        rawXmlText,
        isSingleStaff,
        singleStaffHand,
        nextProfile,
        ignoreExistingFingerings,
      );
    }
  };

  const handleIgnoreExistingToggle = (nextIgnore: boolean) => {
    useStudioStore.getState().setIgnoreExistingFingerings(nextIgnore);
    if (rawXmlText) {
      void reSolveScore(
        rawXmlText,
        isSingleStaff,
        singleStaffHand,
        handSpanProfile,
        nextIgnore,
      );
    }
  };

  const handlePriorModeChange = (nextMode: PriorMode) => {
    useStudioStore.getState().setPriorMode(nextMode);
    setPriorFallbackReason(null);
    if (nextMode === "model-assist" && !rawXmlText && solverClientRef.current?.preloadPrior) {
      setPriorLoading(true);
      void solverClientRef.current
        .preloadPrior({
          customModelBaseUrl: useStudioStore.getState().customModelBaseUrl || undefined,
          onProgress: (prog) => setPriorProgress(prog),
        })
        .catch((err) => {
          setPriorFallbackReason(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          setPriorLoading(false);
        });
      return;
    }
    if (rawXmlText) {
      void reSolveScore(
        rawXmlText,
        isSingleStaff,
        singleStaffHand,
        handSpanProfile,
        ignoreExistingFingerings,
      );
    }
  };

  const handlePriorLambdaChange = (nextLambda: number) => {
    useStudioStore.getState().setPriorLambda(nextLambda);
    if (rawXmlText && useStudioStore.getState().priorMode === "model-assist") {
      void reSolveScore(
        rawXmlText,
        isSingleStaff,
        singleStaffHand,
        handSpanProfile,
        ignoreExistingFingerings,
      );
    }
  };

  const handleCustomModelBaseUrlChange = (nextUrl: string) => {
    useStudioStore.getState().setCustomModelBaseUrl(nextUrl);
    if (rawXmlText && useStudioStore.getState().priorMode === "model-assist") {
      void reSolveScore(
        rawXmlText,
        isSingleStaff,
        singleStaffHand,
        handSpanProfile,
        ignoreExistingFingerings,
      );
    }
  };

  const runLocalAnchorUpdate = async (
    noteUid: string,
    override: AnchorOverride | null,
  ) => {
    const store = useStudioStore.getState();
    if (!store.scoreDoc || !solverClientRef.current) return;
    const targetNote = store.scoreDoc.noteEvents.find((n) => n.noteUid === noteUid);
    if (!targetNote || targetNote.isTieStop) return;

    const { anchors: nextAnchors, removedRawAnchorUids: nextRemoved } = computeNextAnchorState(
      store.anchors,
      store.removedRawAnchorUids,
      targetNote,
      override,
    );

    setIsResolving(true);
    try {
      const isModelAssist = store.priorMode === "model-assist";
      const input = {
        onsetSlices: store.scoreDoc.onsetSlices,
        profile: store.handSpanProfile,
        priorFingerByNoteUid: store.fingerByNoteUid,
        priorReleases: store.solveResult?.earlyReleasesByNoteUid,
        targetNoteUid: noteUid,
        override,
        anchors: nextAnchors,
        removedRawAnchorUids: nextRemoved,
        ignoreExistingFingerings: store.ignoreExistingFingerings,
        ...(isModelAssist
          ? {
              priorMode: store.priorMode,
              lambda: store.priorLambda,
              ...(store.customModelBaseUrl
                ? { customModelBaseUrl: store.customModelBaseUrl }
                : {}),
            }
          : {}),
      };
      const result = solverClientRef.current.resolveLocal
        ? await solverClientRef.current.resolveLocal(input)
        : localResolveFingering(input);

      useStudioStore.getState().commitAnchorResolution({
        targetNoteUid: noteUid,
        override,
        result,
      });
    } catch (err) {
      if (!(err instanceof SolverCancelledError)) {
        useStudioStore.getState().setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setIsResolving(false);
    }
  };

  const handleSetAnchor = (noteUid: string, finger: Finger, mode: AnchorOverrideMode) => {
    void runLocalAnchorUpdate(noteUid, { finger, mode });
  };

  const handleRemoveAnchor = (noteUid: string) => {
    void runLocalAnchorUpdate(noteUid, null);
  };

  const onsetSlices = scoreDoc?.onsetSlices ?? [];
  const noteEvents = scoreDoc?.noteEvents ?? [];
  const measureCount = scoreDoc?.measureCount ?? 0;

  const measureRisks = useMemo(
    () => buildMeasureRiskSummaries(measureCount, onsetSlices, solveResult?.warnings ?? []),
    [measureCount, onsetSlices, solveResult],
  );

  const anchoredNotes = useMemo<AnchorMarkerInfo[]>(() => {
    const repairedSet = new Set(solveResult?.repairedAnchorUids ?? []);
    const removedSet = new Set(removedRawAnchorUids);
    const markers: AnchorMarkerInfo[] = [];
    for (const ev of noteEvents) {
      if (ev.isTieStop) continue;
      const userAnc = anchors[ev.noteUid];
      if (userAnc) {
        markers.push({
          noteUid: ev.noteUid,
          measureIndex: ev.measureIndex,
          midi: ev.midi,
          staff: ev.staff,
          onsetTick: ev.onsetTick,
          hand: ev.hand,
          finger: userAnc.finger,
          isConflict: repairedSet.has(ev.noteUid),
        });
        continue;
      }
      if (ev.anchorFinger === undefined) continue;
      if (removedSet.has(ev.noteUid)) continue;
      if (ignoreExistingFingerings && ev.anchorRawPreserved) continue;
      markers.push({
        noteUid: ev.noteUid,
        measureIndex: ev.measureIndex,
        midi: ev.midi,
        staff: ev.staff,
        onsetTick: ev.onsetTick,
        hand: ev.hand,
        finger: ev.anchorFinger,
        isConflict: repairedSet.has(ev.noteUid),
      });
    }
    return markers;
  }, [noteEvents, solveResult, anchors, removedRawAnchorUids, ignoreExistingFingerings]);

  const sortedWarnings = useMemo(
    () => sortWarningsForNavigation(solveResult?.warnings ?? [], onsetSlices),
    [solveResult?.warnings, onsetSlices],
  );
  const dangerCount = useMemo(
    () => sortedWarnings.filter((w) => w.severity === "danger").length,
    [sortedWarnings],
  );
  const warnCount = sortedWarnings.length - dangerCount;

  const selectedNote = useMemo(() => {
    if (!selectedNoteUid) return null;
    return noteEvents.find((n) => n.noteUid === selectedNoteUid) ?? null;
  }, [selectedNoteUid, noteEvents]);

  const visibleRepairSuggestions = useMemo(
    () =>
      (solveResult?.repairSuggestions ?? []).filter(
        (s) => !dismissedRepairIds.has(s.repairId),
      ),
    [solveResult?.repairSuggestions, dismissedRepairIds],
  );

  const hasHighRiskRepair = useMemo(
    () =>
      visibleRepairSuggestions.some(
        (s) => s.issueKind === "chord-over-octave" || s.issueKind === "held-over-octave",
      ),
    [visibleRepairSuggestions],
  );

  useEffect(() => {
    if (visibleRepairSuggestions.length === 0) {
      setRepairPanelOpen(false);
    }
  }, [visibleRepairSuggestions.length]);

  const handleLocateRepairSuggestion = (suggestion: ScoreRepairSuggestion) => {
    useStudioStore.getState().selectSlice(suggestion.sliceId);
    closePopover();
  };

  const handleDismissRepair = (repairId: string) => {
    setDismissedRepairIds((prev) => {
      const next = new Set(prev);
      next.add(repairId);
      return next;
    });
  };

  const commitRepairedScore = async (
    nextRawXml: string,
    nextDoc: ScoreDocument,
    repairSummary: string,
  ) => {
    const store = useStudioStore.getState();
    if (!solverClientRef.current || !store.scoreDoc) return;

    const remapped = remapAnchorState(store.scoreDoc, nextDoc, store);
    const nextResult = await solveScore(
      nextDoc,
      store.handSpanProfile,
      store.ignoreExistingFingerings,
      remapped,
    );
    store.applyScoreRepair({
      rawXmlText: nextRawXml,
      scoreDoc: nextDoc,
      solveResult: nextResult,
      ...remapped,
      repairSummary,
    });
  };

  const handleApplyRepairOption = async (
    suggestion: ScoreRepairSuggestion,
    option: ScoreRepairOption,
  ) => {
    const store = useStudioStore.getState();
    if (!store.rawXmlText || !store.scoreDoc || !solverClientRef.current) return;

    playbackEngineRef.current?.stop();
    setIsApplyingRepair(true);
    try {
      const nextRawXml = applyScoreRepairToXml(store.rawXmlText, store.scoreDoc, option);
      const nextDoc = parseMusicXml(
        nextRawXml,
        store.isSingleStaff ? { singleStaffHandOverride: store.singleStaffHand } : undefined,
      );
      await commitRepairedScore(nextRawXml, nextDoc, suggestion.summary);
    } catch (err) {
      if (!(err instanceof SolverCancelledError)) {
        store.setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setIsApplyingRepair(false);
    }
  };

  const handleApplyAllRepairs = async (items: BatchScoreRepairSelection[]) => {
    const store = useStudioStore.getState();
    if (!store.rawXmlText || !store.scoreDoc || !solverClientRef.current || items.length === 0) {
      return;
    }

    playbackEngineRef.current?.stop();
    setIsApplyingRepair(true);
    try {
      const { rawXmlText: nextRawXml, scoreDoc: nextDoc, appliedCount } =
        applyAllScoreRepairsToXml(
          store.rawXmlText,
          store.scoreDoc,
          items,
          store.handSpanProfile,
          dismissedRepairIds,
          store.solveResult?.repairSuggestions,
        );
      if (appliedCount > 0) {
        await commitRepairedScore(nextRawXml, nextDoc, `一键修复 ${appliedCount} 处`);
      }
    } catch (err) {
      if (!(err instanceof SolverCancelledError)) {
        store.setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setIsApplyingRepair(false);
    }
  };

  const handleSelectWarning = (cue: TransitionCue) => {
    useStudioStore.getState().selectWarning(cue);
    closePopover();
  };

  const handleStepWarning = (delta: -1 | 1) => {
    if (sortedWarnings.length === 0) return;
    const base = warningNavIndex >= 0 ? warningNavIndex : delta > 0 ? -1 : 0;
    const nextIdx = (base + delta + sortedWarnings.length) % sortedWarnings.length;
    setWarningNavIndex(nextIdx);
    handleSelectWarning(sortedWarnings[nextIdx]);
  };

  return {
    solverClientRef,
    isResolving,
    priorLoading,
    priorProgress,
    priorFallbackReason,
    repairPanelOpen,
    setRepairPanelOpen,
    isApplyingRepair,
    visibleRepairSuggestions,
    hasHighRiskRepair,
    warningNavIndex,
    onsetSlices,
    noteEvents,
    measureCount,
    measureRisks,
    anchoredNotes,
    sortedWarnings,
    dangerCount,
    warnCount,
    selectedNote,
    solveScore,
    handleSingleStaffHandToggle,
    handleProfileChange,
    handleIgnoreExistingToggle,
    handlePriorModeChange,
    handlePriorLambdaChange,
    handleCustomModelBaseUrlChange,
    handleSetAnchor,
    handleRemoveAnchor,
    handleLocateRepairSuggestion,
    handleDismissRepair,
    handleApplyRepairOption,
    handleApplyAllRepairs,
    handleStepWarning,
  };
}
