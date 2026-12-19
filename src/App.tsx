import { Capacitor } from "@capacitor/core";
import type { SolveResult } from "./domain/types";
import { useResumePractice } from "./hooks/useResumePractice";
import { ResumePracticeCard } from "./components/ResumePracticeCard";
import { resumeTarget } from "./practice/resumePractice";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { parseMusicXml } from "./musicxml/parser";
import { exampleScores } from "./musicxml/exampleScores";
import {
  createDefaultAbLoopBounds,
  normalizeAbLoopBounds,
} from "./domain/types";
import { timestampToUtcDateKey } from "./guided/motorFsrs";
import { createLocalMidiNoteEvent } from "./midi/webMidi";
import type { PianoAudioDeps } from "./audio/pianoAudio";
import { clampSpeedMultiplier } from "./audio/playbackEngine";
import type { MIDIAccessLike } from "./midi/webMidi";
import type { PracticeStoragePort } from "./persistence/storagePort";
import { useStudioStore } from "./store/useStudioStore";
import { useGuidedSessionStore } from "./store/useGuidedSessionStore";
import type { SolverClient } from "./workers/solverClient";
import type { ChunkingClient } from "./workers/chunkingClient";
import { usePracticePersistence } from "./hooks/usePracticePersistence";
import { useWorkspaceScoreLifecycle } from "./hooks/useWorkspaceScoreLifecycle";
import { useGuidedSessionController } from "./hooks/useGuidedSessionController";
import { useChunkingAnalysis } from "./hooks/useChunkingAnalysis";
import { useExternalFocusCoach } from "./hooks/useExternalFocusCoach";
import { usePlaybackAndMidi } from "./hooks/usePlaybackAndMidi";
import { useStudioScoreController } from "./hooks/useStudioScoreController";
import { useWaitingModePractice } from "./hooks/useWaitingModePractice";
import { useScoreFileActions } from "./hooks/useScoreFileActions";
import { useStudioKeyboardShortcuts } from "./hooks/useStudioKeyboardShortcuts";
import { GuidedSessionLaunchCard } from "./components/GuidedSessionLaunchCard";
import { GuidedSessionHeader } from "./components/GuidedSessionHeader";
import { GuidedControlStrip } from "./components/GuidedControlStrip";
import { ScoreWelcome } from "./components/ScoreWelcome";
import { OfflineLibraryPage } from "./components/OfflineLibraryPage";
import { TechniqueStudyDialog } from "./components/TechniqueStudyDialog";
import { PracticeStepGuide } from "./components/PracticeStepGuide";
import { StudioIcon } from "./components/StudioIcon";
import { FreeStudioHeader } from "./components/FreeStudioHeader";
import { StudioStatusBar } from "./components/StudioStatusBar";
import { GuidedBottomSlot } from "./components/GuidedBottomSlot";
import { EarlyMacroRestVeil } from "./components/EarlyMacroRestVeil";
import { MicroRestVeil } from "./components/MicroRestVeil";
import { PracticeBackupPanel, ScoreOpenChoice } from "./components/PracticeBackupPanel";
import { PracticeModeSelector } from "./components/StudioHeaderControls";
import type { MeasureGeometry } from "./components/MarginRiskGutter";
import { NoteAnchorPopover, type PopoverAnchorRect } from "./components/NoteAnchorPopover";
import { NoteExplainPopover } from "./components/NoteExplainPopover";
import { SymbolTableDialog } from "./components/SymbolTableDialog";
import { ScoreLibraryDialog, type LibraryPreset } from "./components/ScoreLibraryDialog";
import { hydrateLibraryToken, onlineLibraryAvailable } from "./library/libraryClient";
import { listLocalScores } from "./library/localScoreStore";
import { installNativeAuthListener } from "./library/nativeAuth";
import {
  getNativeLaunchAction,
  openNativeShellPage,
  pickNativeScoreFile,
  returnToNativeHome,
  updateNativeHomeSummary,
} from "./shell/nativeShell";
import type { NativePageResult } from "./shell/nativeShell";
import { hasPromptedModelChoice, markModelChoicePrompted, readAppSettings, writeAppSettings } from "./settings/appSettings";
import { ModelChoiceOnboarding } from "./components/ModelChoiceOnboarding";
import { isNativeOnnxAvailable, nativeOnnxStatus, type OnnxEngineStatus } from "./prior/nativeOnnx";
import type { PriorMode } from "./prior/types";
import type { EhsGhostOpacity } from "./guided/ehsController";
import type { EhsActiveLookaheadPreset } from "./guided/ehsController";
import type { ScaffoldingPreference } from "./guided/fadingScaffolding";
import type { SpeedMultiplier } from "./audio/playbackEngine";
import type { PianoTimbreId } from "./audio/pianoAudio";
import type { SpanPreset } from "./domain/types";
import { buildNoteExplain } from "./explain/noteExplain";
import { useAndroidBack } from "./hooks/useAndroidBack";
import { useExamplePlayer } from "./hooks/useExamplePlayer";
import { UnifiedPiano88 } from "./components/UnifiedPiano88";
import type { HandSimulationProvider } from "./handSim/provider";
import { useHandSimulationProvider } from "./handSim/useHandSimulationProvider";
import { SimulatedMidiDebugBar } from "./components/SimulatedMidiDebugBar";
import {
  ScoreViewer,
  type EhsScoreViewerRuntime,
  type ReadingMode,
  type ScoreLayoutMode,
  type ScoreRendererFactory,
} from "./components/ScoreViewer";
import { TransportPracticeBar } from "./components/TransportPracticeBar";
import {
  PracticeSettingsModal,
  formatMidiStatusLabel,
} from "./components/PracticeSettingsModal";

export interface AppAudioDeps extends PianoAudioDeps {
  requestAnimationFrame?: (cb: FrameRequestCallback) => number;
  cancelAnimationFrame?: (id: number) => void;
}

export interface AppMidiDeps {
  requestMIDIAccess?: () => Promise<MIDIAccessLike>;
}

export interface AppClockDeps {
  nowMs?: () => number;
  getTimezoneOffsetMin?: () => number;
}

export interface AppProps {
  solverClientFactory?: () => SolverClient;
  chunkingClientFactory?: () => ChunkingClient;
  scoreRendererFactory?: ScoreRendererFactory;
  audioDeps?: AppAudioDeps;
  midiDeps?: AppMidiDeps;
  practiceStorage?: PracticeStoragePort | null;
  clockDeps?: AppClockDeps;
  coachFetch?: typeof fetch;
  simulationProvider?: HandSimulationProvider | null;
}

export default function App({
  solverClientFactory,
  chunkingClientFactory,
  scoreRendererFactory,
  audioDeps,
  midiDeps,
  practiceStorage,
  clockDeps,
  coachFetch,
  simulationProvider: simulationProviderProp,
}: AppProps) {
  const nowMs = useCallback(() => clockDeps?.nowMs?.() ?? Date.now(), [clockDeps]);
  const nativePlatform = Capacitor.isNativePlatform();
  // The online library is always on the web; in the packaged app it needs a configured
  // hosted API origin (VITE_LIBRARY_API_BASE) and never talks to R2 directly.
  const onlineLibraryEnabled = onlineLibraryAvailable();

  // Normal multi-system engraving (page layout); the score viewport shows one
  // system row at a time and playback advances it when a row finishes.
  const layoutMode: ScoreLayoutMode = "page";
  const [measureGeometry, setMeasureGeometry] = useState<MeasureGeometry[]>([]);
  const [popoverOpen, setPopoverOpen] = useState<boolean>(false);
  const [popoverAnchorRect, setPopoverAnchorRect] = useState<PopoverAnchorRect | null>(null);
  const [diffDropdownOpen, setDiffDropdownOpen] = useState<boolean>(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const optionsId = useId();
  const browse = () => fileInput.current?.click();
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [modelChoiceOpen, setModelChoiceOpen] = useState<boolean>(false);
  const [restorePromptOpen, setRestorePromptOpen] = useState<boolean>(false);
  const [restoreInfo, setRestoreInfo] = useState<{ fileName: string; rawXmlText: string; title: string } | null>(null);
  const [nativeOnnx] = useState<boolean>(() => isNativeOnnxAvailable());
  const [onnxStatus, setOnnxStatus] = useState<OnnxEngineStatus | null>(null);
  const [studyOpen, setStudyOpen] = useState(false);
  const [reading, setReading] = useState<ReadingMode>("normal");
  const [backupOpen, setBackupOpen] = useState<boolean>(false);
  const [symbolTableOpen, setSymbolTableOpen] = useState<boolean>(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [offlineLibraryOpen, setOfflineLibraryOpen] = useState(false);
  // Android starts on the standalone Kotlin Home. MainActivity only opens for a
  // chosen Home action or a score session; nativeHomeTick requests a return to
  // Home after a native library/cancel path finishes.
  const [nativeHomeTick, setNativeHomeTick] = useState(0);
  const [nativeLaunchPending, setNativeLaunchPending] = useState(nativePlatform);
  const [nativeLaunchSettled, setNativeLaunchSettled] = useState(false);
  const [nativeLaunchAction, setNativeLaunchAction] = useState<NativePageResult | null>(null);
  const nativeLaunchRequestedRef = useRef(false);
  const nativeLaunchHandledRef = useRef<NativePageResult | null>(null);
  const nativeLaunchHandlerRef = useRef<(action: NativePageResult) => Promise<void>>(async () => undefined);
  const [nativePagePending, setNativePagePending] = useState(false);
  const [nativeImportOptionsOpen, setNativeImportOptionsOpen] = useState(false);
  const nativeReturningHomeRef = useRef(false);
  const leaveHomeRef = useRef<() => void>(() => undefined);
  // Set as soon as a native page hands off to an async score open. This closes
  // the short gap before useScoreFileActions sets its loading status (notably
  // when a locally saved score is read from storage) where the Home effect
  // could otherwise reopen over the incoming workspace.
  const nativeHomeSuppressedRef = useRef(false);
  const [libraryPreset, setLibraryPreset] = useState<LibraryPreset | null>(null);
  const [libraryNotice, setLibraryNotice] = useState<string | null>(null);
  const openLibrary = useCallback((preset?: LibraryPreset) => {
    setLibraryPreset(preset ?? null);
    setLibraryNotice(null);
    setLibraryOpen(true);
  }, []);
  // Native GitHub login returns through autofingering://auth/callback; reopen the library on return.
  useEffect(() => {
    if (!nativePlatform || !onlineLibraryEnabled) return;
    let disposed = false;
    let dispose: (() => void) | undefined;
    // Bring back the saved GitHub session before the library dialog is opened.
    void hydrateLibraryToken().catch(() => undefined);
    void installNativeAuthListener((result) => {
      if (disposed) return;
      setLibraryPreset(null);
      setLibraryNotice(result.ok ? null : "GitHub 登录未完成，请重试。");
      setLibraryOpen(true);
    })
      .then((fn) => {
        if (disposed) fn();
        else dispose = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [nativePlatform, onlineLibraryEnabled]);
  // GitHub OAuth redirects back with ?library=1 (or ?auth_error=...); reopen the dialog and clean the URL.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const wantsLibrary = params.get("library") === "1";
    const authError = params.get("auth_error");
    if (!wantsLibrary && !authError) return;
    setLibraryPreset(null);
    setLibraryNotice(authError ? "GitHub 登录未完成，请重试。" : null);
    setLibraryOpen(true);
    params.delete("library");
    params.delete("auth_error");
    const search = params.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`);
  }, []);

  // ---- Persistent view settings (survive app restart, restored from
  // a dedicated localStorage key, separate from the existing AppSettings). ----
  const VIEW_SETTINGS_STORAGE_KEY = "auto-fingering:view-settings:v1";
  type ViewSettings = {
    showStatusBar: boolean;
    showPianoOverhead: boolean;
    showFullPalm: boolean;
    showVirtualHands: boolean;
  };
  const defaultViewSettings: ViewSettings = {
    showStatusBar: true,
    showPianoOverhead: false,
    showFullPalm: true,
    showVirtualHands: false,
  };
  const readViewSettings = (): ViewSettings => {
    try {
      const text = globalThis.localStorage?.getItem(VIEW_SETTINGS_STORAGE_KEY);
      if (!text) return defaultViewSettings;
      const raw = JSON.parse(text) as Partial<ViewSettings>;
      return {
        showStatusBar: typeof raw.showStatusBar === "boolean" ? raw.showStatusBar : defaultViewSettings.showStatusBar,
        showPianoOverhead: typeof raw.showPianoOverhead === "boolean" ? raw.showPianoOverhead : defaultViewSettings.showPianoOverhead,
        showFullPalm: typeof raw.showFullPalm === "boolean" ? raw.showFullPalm : defaultViewSettings.showFullPalm,
        showVirtualHands: typeof raw.showVirtualHands === "boolean" ? raw.showVirtualHands : defaultViewSettings.showVirtualHands,
      };
    } catch {
      return defaultViewSettings;
    }
  };
  const persistViewSettings = (patch: Partial<ViewSettings>): void => {
    try {
      const next = { ...readViewSettings(), ...patch };
      globalThis.localStorage?.setItem(VIEW_SETTINGS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage unavailable (private mode / quota): keep in-memory values only.
    }
  };
  const initialView = readViewSettings();
  const [showStatusBar, setShowStatusBar] = useState<boolean>(initialView.showStatusBar);
  const [showPianoOverhead, setShowPianoOverhead] = useState<boolean>(initialView.showPianoOverhead);
  const [showFullPalm, setShowFullPalm] = useState(initialView.showFullPalm);
  const [showVirtualHands, setShowVirtualHands] = useState(initialView.showVirtualHands);

  // Persist on every toggle so the user's choice survives restart.
  useEffect(() => { persistViewSettings({ showStatusBar }); }, [showStatusBar]);
  useEffect(() => { persistViewSettings({ showPianoOverhead }); }, [showPianoOverhead]);
  useEffect(() => { persistViewSettings({ showFullPalm }); }, [showFullPalm]);
  useEffect(() => { persistViewSettings({ showVirtualHands }); }, [showVirtualHands]);

  const fileName = useStudioStore((s) => s.fileName);
  const scoreTitle = useStudioStore((s) => s.scoreTitle);
  const mxlContainer = useStudioStore((s) => s.mxlContainer);
  const exportFormat = useStudioStore((s) => s.exportFormat);
  const isSingleStaff = useStudioStore((s) => s.isSingleStaff);
  const singleStaffHand = useStudioStore((s) => s.singleStaffHand);
  const handSpanProfile = useStudioStore((s) => s.handSpanProfile);
  const ignoreExistingFingerings = useStudioStore((s) => s.ignoreExistingFingerings);
  const priorMode = useStudioStore((s) => s.priorMode);
  const priorLambda = useStudioStore((s) => s.priorLambda);
  const customModelBaseUrl = useStudioStore((s) => s.customModelBaseUrl);
  const scoreDoc = useStudioStore((s) => s.scoreDoc);
  // Loading any score (e.g. from the online library dialog) leaves the offline page.
  useEffect(() => {
    if (scoreDoc) setOfflineLibraryOpen(false);
  }, [scoreDoc]);
  const resume = useResumePractice(scoreDoc, nowMs);
  const renderedXml = useStudioStore((s) => s.renderedXml);
  const solveResult = useStudioStore((s) => s.solveResult);
  const fingerByNoteUid = useStudioStore((s) => s.fingerByNoteUid);
  const anchors = useStudioStore((s) => s.anchors);
  const removedRawAnchorUids = useStudioStore((s) => s.removedRawAnchorUids);
  const lastDiff = useStudioStore((s) => s.lastDiff);
  const history = useStudioStore((s) => s.history);
  const selectedNoteUid = useStudioStore((s) => s.selectedNoteUid);
  const selectedSliceId = useStudioStore((s) => s.selectedSliceId);
  const selectedMeasureIndex = useStudioStore((s) => s.selectedMeasureIndex);
  const explainMode = useStudioStore((s) => s.explainMode);
  const setExplainMode = useStudioStore((s) => s.setExplainMode);
  const status = useStudioStore((s) => s.status);
  // Parsing + fingering solving happen while scoreDoc is still null. If the
  // native Home opens during this window it covers the solver progress and
  // stays on top after the score has loaded (the old "residual Home" path).
  const scoreLoadInProgress =
    status === "正在解析 MusicXML..." ||
    status === "正在计算指法..." ||
    status === "乐谱已恢复，正在重新计算指法...";
  const errorMsg = useStudioStore((s) => s.errorMsg);

  const cc64CommandEnabled = useGuidedSessionStore((s) => s.cc64CommandEnabled);
  const microRestDurationSec = useGuidedSessionStore((s) => s.microRestDurationSec);
  const audiationPreviewMode = useGuidedSessionStore((s) => s.audiationPreviewMode);
  const audiationImageryTimerEnabled = useGuidedSessionStore(
    (s) => s.audiationImageryTimerEnabled,
  );
  const overspeedProbeEnabled = useGuidedSessionStore((s) => s.overspeedProbeEnabled);
  const scaffoldingPreference = useGuidedSessionStore((s) => s.scaffoldingPreference);
  const l3SilentBeatEnabled = useGuidedSessionStore((s) => s.l3SilentBeatEnabled);
  const ehsEnabled = useGuidedSessionStore((s) => s.ehsEnabled);
  const ehsLookaheadPreset = useGuidedSessionStore((s) => s.ehsLookaheadPreset);
  const ehsGhostOpacity = useGuidedSessionStore((s) => s.ehsGhostOpacity);
  const ehsAutoStallFlashEnabled = useGuidedSessionStore((s) => s.ehsAutoStallFlashEnabled);
  const performanceDateKey = useGuidedSessionStore((s) => s.performanceDateKey);

  useEffect(() => {
    return () => {
      useStudioStore.getState().reset();
    };
  }, []);

  // App-level settings are kept on this device and take effect on every launch.
  // Restoring a score never overwrites them.
  useEffect(() => {
    const settings = readAppSettings();
    const studio = useStudioStore.getState();
    if (studio.priorMode !== settings.priorMode) studio.setPriorMode(settings.priorMode);
    if (studio.priorLambda !== settings.priorLambda) studio.setPriorLambda(settings.priorLambda);
    useGuidedSessionStore.getState().setEhsGhostOpacity(settings.ehsGhostOpacity);
    // Restore the first-run finger-model chooser on Android as well. The
    // Kuikly Home is still the launcher; the chooser appears when the WebView
    // workspace opens for the first time and is then remembered.
    if (!hasPromptedModelChoice()) setModelChoiceOpen(true);
  }, []);

  // While the first-launch chooser is open, reflect the native ONNX warm-up
  // state that MainActivity started in onCreate.
  useEffect(() => {
    if (!modelChoiceOpen || !nativeOnnx) return;
    let cancelled = false;
    const refresh = () => {
      void nativeOnnxStatus().then((status) => {
        if (!cancelled) setOnnxStatus(status);
      });
    };
    refresh();
    const timer = globalThis.setInterval(refresh, 700);
    return () => {
      cancelled = true;
      globalThis.clearInterval(timer);
    };
  }, [modelChoiceOpen, nativeOnnx]);

  // --- Last-opened-score persistence & restore prompt ---
  const LAST_SCORE_KEY = "auto-fingering:last-score-info";
  const LAST_XML_KEY = "auto-fingering:last-score-xml";

  // Persist whenever score opens/closes
  useEffect(() => {
    try {
      if (scoreDoc && scoreTitle && fileName) {
        const info = JSON.stringify({ fileName, title: scoreTitle, measureCount: scoreDoc.measureCount });
        localStorage.setItem(LAST_SCORE_KEY, info);
        // rawXmlText lives in store; read it directly
        const raw = useStudioStore.getState().rawXmlText;
        if (raw) localStorage.setItem(LAST_XML_KEY, raw);
      } else if (!scoreDoc) {
        localStorage.removeItem(LAST_SCORE_KEY);
        localStorage.removeItem(LAST_XML_KEY);
      }
    } catch { /* storage full / disabled — silently skip */ }
  }, [scoreDoc, scoreTitle, fileName]);

  // On cold start, check for last-opened score and prompt user
  useEffect(() => {
    if (nativePlatform) return; // Android returns through the native Home, not a Web restore prompt
    if (scoreDoc) return; // already have a score open (e.g. auto-restored by IndexedDB)
    if (modelChoiceOpen) return; // don't stack dialogs with model-choice onboarding
    try {
      const infoStr = localStorage.getItem(LAST_SCORE_KEY);
      const xml = localStorage.getItem(LAST_XML_KEY);
      if (!infoStr || !xml) return;
      const info = JSON.parse(infoStr) as { fileName: string; title: string };
      setRestoreInfo({ fileName: info.fileName, title: info.title, rawXmlText: xml });
      // Wait a tick so ModelChoiceOnboarding is settled first
      const t = globalThis.setTimeout(() => setRestorePromptOpen(true), 1200);
      return () => globalThis.clearTimeout(t);
    } catch { /* ignore */ }
  }, [scoreDoc, modelChoiceOpen]);

  const handleRestoreAccept = useCallback(async () => {
    const info = restoreInfo;
    setRestorePromptOpen(false);
    if (!info) return;
    localStorage.removeItem(LAST_SCORE_KEY);
    localStorage.removeItem(LAST_XML_KEY);
    try {
      const store = useStudioStore.getState();
      const parsed = parseMusicXml(info.rawXmlText);
      // Hand the parsed score off to the existing re-solve effect chain.
      // The onIndexEffect in App.tsx already re-solves whenever solveResult
      // has no finger assignments, so we just need a stub result here.
      store.setSolvedScore({
        scoreDoc: parsed,
        rawXmlText: info.rawXmlText,
        fileName: info.fileName,
        exportFormat: "musicxml",
        solveResult: {
          fingerByNoteUid: {},
          handPositions: [],
          transitionCues: [],
          earlyReleasesByNoteUid: {},
        } as unknown as SolveResult,
        resetHistory: true,
      });
      store.setStatus("乐谱已恢复，正在重新计算指法...");
    } catch (err) {
      useStudioStore.getState().setStatus(err instanceof Error ? err.message : "恢复乐谱失败");
    }
  }, [restoreInfo]);

  const handleRestoreDecline = useCallback(() => {
    setRestorePromptOpen(false);
    setRestoreInfo(null);
    try {
      localStorage.removeItem(LAST_SCORE_KEY);
      localStorage.removeItem(LAST_XML_KEY);
    } catch { /* ignore */ }
  }, []);

  const handleChangeGhostOpacity = useCallback((opacity: EhsGhostOpacity) => {
    useGuidedSessionStore.getState().setEhsGhostOpacity(opacity);
    writeAppSettings({ ehsGhostOpacity: opacity });
  }, []);

  // Opening a score from a scrolled welcome page must not leave the workspace shifted.
  useEffect(() => {
    if (!scoreDoc) return;
    const scroller = document.scrollingElement as HTMLElement | null;
    if (scroller && scroller.scrollTop) scroller.scrollTop = 0;
    if (document.body.scrollTop) document.body.scrollTop = 0;
  }, [scoreDoc]);

  useEffect(() => {
    if (lastDiff.length === 0) {
      setDiffDropdownOpen(false);
    }
  }, [lastDiff]);

  const closePopover = useCallback(() => setPopoverOpen(false), []);

  const playback = usePlaybackAndMidi({
    scoreDoc,
    audioDeps,
    midiDeps,
    nowMs,
    closePopover,
  });

  // Short "对比听一听" previews inside the embedded symbol cards.
  const examplePlayer = useExamplePlayer(() => playback.audioEngineRef.current);
  useEffect(() => {
    if ((!explainMode || !popoverOpen) && !symbolTableOpen) examplePlayer.stop(true);
  }, [explainMode, popoverOpen, symbolTableOpen, examplePlayer.stop]);

  const scoreCtrl = useStudioScoreController({
    solverClientFactory,
    playbackEngineRef: playback.playbackEngineRef,
    closePopover,
  });

  const handleModelChoice = (nextMode?: PriorMode) => {
    markModelChoicePrompted();
    setModelChoiceOpen(false);
    if (nextMode) scoreCtrl.handlePriorModeChange(nextMode);
  };

  const waiting = useWaitingModePractice({
    scoreDoc,
    solveResult,
    isSingleStaff,
    singleStaffHand,
    onsetSlices: scoreCtrl.onsetSlices,
    noteEvents: scoreCtrl.noteEvents,
    measureCount: scoreCtrl.measureCount,
    measureRisks: scoreCtrl.measureRisks,
    selectedSliceId,
    selectedMeasureIndex,
    cursorMeasureIndex: playback.cursorTarget?.measureIndex,
    playbackState: playback.playbackState,
    updatePlaybackState: playback.updatePlaybackState,
    playbackSpeed: playback.playbackSpeed,
    setPlaybackSpeed: playback.setPlaybackSpeed,
    metronomeEnabled: playback.metronomeEnabled,
    setMetronomeEnabled: playback.setMetronomeEnabled,
    setActiveMetronomeBeat: playback.setActiveMetronomeBeat,
    abLoop: playback.abLoop,
    setAbLoop: playback.setAbLoop,
    setAbPickStep: playback.setAbPickStep,
    setAbPickStartMeasure: playback.setAbPickStartMeasure,
    sustainPedalPressed: playback.sustainPedalPressed,
    setMidiLocalSound: playback.setMidiLocalSound,
    audioEngineRef: playback.audioEngineRef,
    playbackEngineRef: playback.playbackEngineRef,
    midiCapture: playback.midiCapture,
    simulatedMidi: playback.simulatedMidi,
    resetMidiCapture: playback.resetMidiCapture,
    scoreMetronomeBeats: playback.scoreMetronomeBeats,
    syncToPracticeStep: playback.syncToPracticeStep,
    guidedControllerRef: playback.guidedControllerRef,
    waitingHandlersRef: playback.waitingHandlersRef,
    setPopoverOpen,
    setPopoverAnchorRect,
    requestAnimationFrame: audioDeps?.requestAnimationFrame,
    cancelAnimationFrame: audioDeps?.cancelAnimationFrame,
  });

  playback.freeLoopContextRef.current = {
    waitingModeEnabled: waiting.waitingModeEnabled,
    practiceSteps: waiting.practiceSteps,
    effectivePracticeMode: waiting.effectivePracticeMode,
    deviceNames: playback.midiDeviceNames,
    nowMs,
  };

  playback.resumeStrikeRef.current = (midi) => {
    const step = waiting.waitingModeEnabled && playback.playbackState !== "stopped" ? waiting.getWaitingStep() : undefined;
    resume.onStrike(midi, useStudioStore.getState().selectedMeasureIndex, waiting.practiceSteps, step,
      !waiting.waitingModeEnabled && playback.playbackState === "stopped", waiting.effectivePracticeMode, playback.playbackSpeed);
  };
  playback.resumePassRef.current = resume.onPass;
  const selectPracticeMeasure = (measure: number, fromResumeCard = false) => {
    const step = waiting.stepForMeasure(measure, fromResumeCard);
    if (fromResumeCard) {
      if (!step) return false;
      playback.suspendLoopForResume();
      waiting.handleStop();
    }
    const start = (fromResumeCard || waiting.waitingModeEnabled) && step ? step.measureIndex : measure;
    waiting.handleSelectMeasure(start);
    const waitForKey = waiting.waitingModeEnabled && (fromResumeCard || playback.playbackState === "stopped");
    if (step && (fromResumeCard || waitForKey)) {
      waiting.resetWaitingCursor(step.stepIndex);
      playback.syncToPracticeStep(step, waitForKey ? "paused" : "stopped");
      if (waitForKey) playback.updatePlaybackState("paused");
    }
    resume.arm(start, waiting.practiceSteps, waiting.effectivePracticeMode, playback.playbackSpeed);
    return true;
  };
  const selectPracticeNote = (noteUid: string, anchorRect?: PopoverAnchorRect) => {
    waiting.handleSelectNote(noteUid, anchorRect, hideFingers);
    const selected = useStudioStore.getState().selectedMeasureIndex;
    if (selected !== null) resume.arm(selected, waiting.practiceSteps, waiting.effectivePracticeMode, playback.playbackSpeed, noteUid);
  };
  const toggleExplainMode = useCallback(() => {
    setExplainMode(!explainMode);
    setPopoverOpen(false);
  }, [explainMode, setExplainMode]);
  const noteExplain = useMemo(() => {
    if (!explainMode || !scoreCtrl.selectedNote) return null;
    return buildNoteExplain({
      note: scoreCtrl.selectedNote,
      scoreDoc,
      fingerByNoteUid,
      solveResult,
      anchors,
      removedRawAnchorUids,
      repairedAnchorUids: solveResult?.repairedAnchorUids ?? [],
      ignoreExistingFingerings,
    });
  }, [explainMode, scoreCtrl.selectedNote, scoreDoc, fingerByNoteUid, solveResult, anchors, removedRawAnchorUids, ignoreExistingFingerings]);
  const suggestedStart = useMemo(
    () => resumeTarget(resume.state, waiting.effectivePracticeMode, playback.playbackSpeed, scoreDoc?.measureCount ?? 0, resume.measureBpms, resume.evidence),
    [resume.state, resume.evidence, resume.measureBpms, waiting.effectivePracticeMode, playback.playbackSpeed, scoreDoc?.measureCount],
  );
  const durablePrefs = useMemo(
    () => ({
      ...(resume.state.fingerprint ? { resumePractice: resume.state } : {}),
      handSpanProfile,
      speedMultiplier: playback.playbackSpeed,
      abLoop: playback.savedAbLoop,
      practiceMode: waiting.effectivePracticeMode,
      singleStaffHand,
      ignoreExistingFingerings,
      absoluteStrictnessEnabled: waiting.absoluteStrictnessEnabled,
      strictHoldDurationEnabled: waiting.strictHoldDurationEnabled,
      cc64CommandEnabled,
      microRestDurationSec,
      audiationPreviewMode,
      audiationImageryTimerEnabled,
      overspeedProbeEnabled,
      scaffoldingPreference,
      l3SilentBeatEnabled,
      ehsEnabled,
      ehsLookaheadPreset,
      ehsGhostOpacity,
      ehsAutoStallFlashEnabled,
      ...(performanceDateKey ? { performanceDateKey } : {}),
    }),
    [
      resume.state,
      handSpanProfile,
      playback.playbackSpeed,
      playback.savedAbLoop,
      waiting.effectivePracticeMode,
      singleStaffHand,
      ignoreExistingFingerings,
      waiting.absoluteStrictnessEnabled,
      waiting.strictHoldDurationEnabled,
      cc64CommandEnabled,
      microRestDurationSec,
      audiationPreviewMode,
      audiationImageryTimerEnabled,
      overspeedProbeEnabled,
      scaffoldingPreference,
      l3SilentBeatEnabled,
      ehsEnabled,
      ehsLookaheadPreset,
      ehsGhostOpacity,
      ehsAutoStallFlashEnabled,
      performanceDateKey,
    ],
  );

  const persistence = usePracticePersistence(
    practiceStorage,
    durablePrefs,
    playback.playbackState === "playing",
  );

  const chunking = useChunkingAnalysis({
    chunkingClientFactory,
    scoreDoc,
    solveResult,
    practiceMode: waiting.effectivePracticeMode,
    updatePieceProfileOverrides: persistence.updatePieceProfileOverrides,
  });

  const resetAllPracticeProgress = () => {
    waiting.resetPracticeProgress();
    chunking.resetAllOverrides();
  };

  const workspaceScores = useWorkspaceScoreLifecycle({
    persistence,
    durablePrefs,
    solveScore: scoreCtrl.solveScore,
    resetPracticeProgress: resetAllPracticeProgress,
    restorePreferences(score, saved, profile, events) {
      resume.restore(score, saved?.resumePractice, profile, events);
      const loop = saved?.abLoop
        ? normalizeAbLoopBounds(saved.abLoop, score.measureCount)
        : createDefaultAbLoopBounds(score.measureCount);
      if (saved?.speedMultiplier !== undefined) {
        const speed = clampSpeedMultiplier(saved.speedMultiplier);
        playback.setPlaybackSpeed(speed);
        playback.playbackEngineRef.current?.setSpeed(speed);
      }
      if (saved?.practiceMode) waiting.setPracticeMode(saved.practiceMode);
      if (saved?.absoluteStrictnessEnabled !== undefined) {
        waiting.setAbsoluteStrictnessEnabled(saved.absoluteStrictnessEnabled);
      }
      if (saved?.strictHoldDurationEnabled !== undefined) {
        waiting.setStrictHoldDurationEnabled(saved.strictHoldDurationEnabled);
      }
      const guidedStore = useGuidedSessionStore.getState();
      if (saved?.cc64CommandEnabled !== undefined) {
        guidedStore.setCc64CommandEnabled(saved.cc64CommandEnabled);
      }
      if (saved?.microRestDurationSec !== undefined) {
        guidedStore.setMicroRestDurationSec(saved.microRestDurationSec);
      }
      if (saved?.audiationPreviewMode !== undefined) {
        guidedStore.setAudiationPreviewMode(saved.audiationPreviewMode);
      }
      if (saved?.audiationImageryTimerEnabled !== undefined) {
        guidedStore.setAudiationImageryTimerEnabled(saved.audiationImageryTimerEnabled);
      }
      if (saved?.overspeedProbeEnabled !== undefined) {
        guidedStore.setOverspeedProbeEnabled(saved.overspeedProbeEnabled);
      }
      if (saved?.scaffoldingPreference !== undefined) {
        guidedStore.setScaffoldingPreference(saved.scaffoldingPreference);
      }
      if (saved?.l3SilentBeatEnabled !== undefined) {
        guidedStore.setL3SilentBeatEnabled(saved.l3SilentBeatEnabled);
      }
      if (saved?.ehsEnabled !== undefined) {
        guidedStore.setEhsEnabled(saved.ehsEnabled);
      }
      if (saved?.ehsLookaheadPreset !== undefined) {
        guidedStore.setEhsLookaheadPreset(saved.ehsLookaheadPreset);
      }
      // Passed-note ghost opacity is an app-level setting; score restore must not overwrite it.
      if (saved?.ehsAutoStallFlashEnabled !== undefined) {
        guidedStore.setEhsAutoStallFlashEnabled(saved.ehsAutoStallFlashEnabled);
      }
      // Always reset per-piece performanceDateKey when switching scores so prior piece dates never leak
      guidedStore.setPerformanceDateKey(saved?.performanceDateKey ?? null);
      playback.setAbLoop(loop);
      playback.setAbPickStep("idle");
      playback.setAbPickStartMeasure(null);
      resetAllPracticeProgress();
      chunking.restoreProfileOverrides(profile);
      playback.playbackEngineRef.current?.setAbLoop(loop);
    },
    stopPlayback() {
      playback.playbackEngineRef.current?.stop();
    },
  });

  const fileActions = useScoreFileActions({
    solverClientRef: scoreCtrl.solverClientRef,
    playbackEngineRef: playback.playbackEngineRef,
    beginScoreOpen: workspaceScores.beginScoreOpen,
    isCurrent: workspaceScores.isCurrent,
    openScoreSession: workspaceScores.openScoreSession,
    renderedXml,
    fileName,
    exportFormat,
    mxlContainer,
  });

  // Android: the offline library is a native Kuikly page opened from the
  // workspace activity; its chosen action is continued in this WebView.
  const bumpNativeHome = useCallback(() => {
    nativeHomeSuppressedRef.current = false;
    setNativeHomeTick((t) => t + 1);
  }, []);

  // Used when "导入乐谱" is tapped on a native Kuikly page: a programmatic
  // <input type=file> click from a Capacitor callback has no user activation,
  // so the native document picker runs first and the chosen file is handed to
  // the regular WebView uploader.
  const pickAndUpload = useCallback(async () => {
    const file = await pickNativeScoreFile();
    if (file) {
      nativeHomeSuppressedRef.current = true;
      await fileActions.handleUpload(file);
    } else {
      bumpNativeHome();
    }
  }, [fileActions, bumpNativeHome]);

  const openOfflineLibrary = useCallback(() => {
    if (!nativePlatform) {
      setOfflineLibraryOpen(true);
      return;
    }
    setNativePagePending(true);
    void (async () => {
      // MainActivity used to be already warm behind the overlay Home, so its
      // localLibrary state had loaded. Now it is opened on demand for this
      // action: read the shelf from disk before launching the native page,
      // otherwise online scores saved earlier arrive as an empty list.
      let localScores = fileActions.localLibrary;
      try {
        localScores = await listLocalScores();
        void fileActions.refreshLocalLibrary();
      } catch {
        // Keep the state snapshot as best-effort fallback.
      }
      const payload = {
        localScores,
        exampleScores: exampleScores.map(({ title, detail, category, section }) => ({
          title,
          detail,
          category,
          section,
        })),
        onlineLibraryEnabled,
      };
      try {
        const result = await openNativeShellPage("OfflineLibrary", payload);
        if (!result) {
          bumpNativeHome();
          return;
        }
        if (Array.isArray(result.deletedIds)) {
          for (const id of result.deletedIds) void fileActions.removeLocalScore(id);
        }
        switch (result.action) {
          case "browse":
            // Keep nativePagePending=true for the whole system picker and
            // upload. Without the await, the dialog auto-return effect used
            // to open Home while the picker was still on screen.
            await pickAndUpload();
            break;
          case "online":
            if (onlineLibraryEnabled) openLibrary();
            break;
          case "export":
            if (result.id) {
              await fileActions.exportLocalScore(result.id).catch(() => undefined);
              bumpNativeHome();
            } else {
              bumpNativeHome();
            }
            break;
          case "open":
            nativeHomeSuppressedRef.current = true;
            if (result.kind === "example") {
              const example = exampleScores.find((item) => item.title === result.title);
              if (example) await fileActions.handleExample(example);
            } else if (result.id) {
              await fileActions.openLocalScore(result.id);
            }
            break;
          default:
            // "back": return to the native home page.
            bumpNativeHome();
            break;
        }
      } finally {
        setNativePagePending(false);
      }
    })();
  }, [nativePlatform, fileActions, onlineLibraryEnabled, openLibrary, pickAndUpload, bumpNativeHome]);

  // Android launcher routing: the Kotlin Home starts this WebView activity with
  // one explicit action. There is no Web start page underneath it.
  useEffect(() => {
    if (!nativePlatform || nativeLaunchRequestedRef.current) return;
    nativeLaunchRequestedRef.current = true;
    void getNativeLaunchAction().then((launched) => {
      if (launched) setNativeLaunchAction(launched);
      else setNativeLaunchPending(false);
    });
  }, [nativePlatform]);

  const handleNativeLaunchAction = async (launched: NativePageResult) => {
    setNativeLaunchSettled(true);
    switch (launched.action) {
      case "browse":
        await pickAndUpload();
        break;
      case "options":
        setNativeImportOptionsOpen(true);
        break;
      case "online":
        if (onlineLibraryEnabled) {
          const preset = launched.section && launched.category
            ? ({ section: launched.section, category: launched.category } as LibraryPreset)
            : null;
          openLibrary(preset ?? undefined);
        } else {
          bumpNativeHome();
        }
        break;
      case "offline":
        openOfflineLibrary();
        break;
      case "study":
        setStudyOpen(true);
        break;
      case "backup":
        setBackupOpen(true);
        persistence.dismissReminder();
        break;
      case "settings":
        openSettings();
        break;
      default:
        bumpNativeHome();
        break;
    }
  };
  nativeLaunchHandlerRef.current = handleNativeLaunchAction;

  useEffect(() => {
    if (!nativePlatform || !nativeLaunchAction) return;
    // A native action is consumed exactly once: re-renders and StrictMode effect
    // replays must not ask the picker/offline page to open twice, nor discard
    // the action while React is re-running effects.
    if (nativeLaunchHandledRef.current === nativeLaunchAction) return;
    nativeLaunchHandledRef.current = nativeLaunchAction;
    void (async () => {
      await nativeLaunchHandlerRef.current(nativeLaunchAction);
      setNativeLaunchPending(false);
    })();
  }, [nativeLaunchAction, nativePlatform]);

  // The standalone Kotlin Home reads this summary from native SharedPreferences.
  useEffect(() => {
    if (!nativePlatform) return;
    void updateNativeHomeSummary({
      localScoreCount: fileActions.localLibrary.length,
      onlineEnabled: onlineLibraryEnabled,
      hasPersistenceStorage: Boolean(persistence.storage),
      midiLabel: formatMidiStatusLabel(playback.midiState),
      status,
      error: errorMsg ?? "",
    });
  }, [nativePlatform, fileActions.localLibrary.length, onlineLibraryEnabled, persistence.storage, playback.midiState, status, errorMsg]);

  // A WebUI dialog opened from the Kotlin Home closes back to the native Home.
  // Returning destroys this activity, so its WebView, timers, workers and audio
  // page services do not linger behind the launcher page.
  useEffect(() => {
    if (!nativePlatform || !nativeLaunchSettled || nativeLaunchPending || nativePagePending) return;
    if (scoreDoc || scoreLoadInProgress || nativeHomeSuppressedRef.current) return;
    if (libraryOpen || settingsOpen || backupOpen || studyOpen || symbolTableOpen || modelChoiceOpen || restorePromptOpen) return;
    if (nativeImportOptionsOpen || offlineLibraryOpen || popoverOpen || diffDropdownOpen || waiting.practiceReportOpen || scoreCtrl.repairPanelOpen) return;
    const timer = globalThis.setTimeout(() => {
      if (nativeReturningHomeRef.current) return;
      nativeReturningHomeRef.current = true;
      void returnToNativeHome();
    }, 140);
    return () => globalThis.clearTimeout(timer);
  }, [
    nativePlatform, nativeLaunchSettled, nativeLaunchPending, nativePagePending,
    scoreDoc, scoreLoadInProgress, libraryOpen, settingsOpen, backupOpen, studyOpen,
    symbolTableOpen, modelChoiceOpen, restorePromptOpen, nativeImportOptionsOpen,
    offlineLibraryOpen, popoverOpen, diffDropdownOpen, waiting.practiceReportOpen,
    scoreCtrl.repairPanelOpen, errorMsg,
  ]);

  useEffect(() => {
    if (scoreDoc) nativeHomeSuppressedRef.current = false;
  }, [scoreDoc]);

  useEffect(() => {
    if (!scoreDoc && errorMsg) nativeHomeSuppressedRef.current = false;
  }, [scoreDoc, errorMsg]);

  const guided = useGuidedSessionController({
    onResumeEvent: resume.onGuidedEvent,
    scoreDoc,
    solveResult,
    anchors,
    removedRawAnchorUids,
    practiceSteps: waiting.practiceSteps,
    motorChunks: chunking.motorChunks,
    macroSections: chunking.macroSections,
    chunkJunctions: chunking.chunkJunctions,
    passageClusters: chunking.passageClusters,
    performanceCues: chunking.performanceCues,
    effectivePracticeMode: waiting.effectivePracticeMode,
    playbackSpeed: playback.playbackSpeed,
    playbackEngineRef: playback.playbackEngineRef,
    playbackFrameRef: playback.playbackFrameRef,
    audioEngineRef: playback.audioEngineRef,
    countInEnabled: playback.countInEnabled,
    practiceStorage: persistence.storage,
    activePieceProfile: persistence.getActive()?.profile ?? null,
    getTimezoneOffsetMin: clockDeps?.getTimezoneOffsetMin,
    onChangePlaybackSpeed: (speed) => playback.setPlaybackSpeed(speed),
    setMidiCaptureMode: (mode) => playback.midiCapture.setMode(mode),
    resetMidiCapture: playback.resetMidiCapture,
    sliceContinuousMidiWindow: playback.sliceContinuousMidiWindow,
    deviceNames: playback.midiDeviceNames,
    syncWaitingToStep: playback.syncToPracticeStep,
    resetWaitingCursor: waiting.resetWaitingCursor,
    nowMs,
  });
  playback.guidedControllerRef.current = guided;

  const ehsRuntime = useMemo<EhsScoreViewerRuntime | null>(() => {
    if (!guided.ehsActive) return null;
    return {
      enabled: guided.ehsEnabled,
      preset: guided.ehsLookaheadPreset,
      ghostOpacity: guided.ehsGhostOpacity,
      autoStallFlashEnabled: guided.ehsAutoStallFlashEnabled,
      scaffoldingLevel: guided.scaffoldingLevel,
      manualPeekActive: guided.peekActive,
      peekActiveRef: guided.peekActiveRef,
      controller: guided.ehsController,
      practiceSteps: guided.activeChunkSteps,
      speedMultiplier: playback.playbackSpeed,
      isPlaying: playback.playbackState === "playing",
      clockAnchorRef: guided.clockAnchorRef,
      playbackFrameRef: playback.playbackFrameRef,
      activeMetronomeBeatRef: playback.activeMetronomeBeatRef,
      nowMs,
      requestAnimationFrame: audioDeps?.requestAnimationFrame,
      cancelAnimationFrame: audioDeps?.cancelAnimationFrame,
    };
  }, [
    guided.ehsActive,
    guided.ehsEnabled,
    guided.ehsLookaheadPreset,
    guided.ehsGhostOpacity,
    guided.ehsAutoStallFlashEnabled,
    guided.scaffoldingLevel,
    guided.peekActive,
    guided.ehsController,
    guided.activeChunkSteps,
    guided.clockAnchorRef,
    playback.playbackSpeed,
    playback.playbackState,
    nowMs,
    audioDeps,
  ]);

  // Native settings page (Kuikly): replaces the React modal on Android.
  // The current snapshot is sent as the payload; the Kotlin page returns the
  // full edited state with action=apply and every change is pushed through
  // the same callbacks the modal used. Non-native keeps the React modal.
  const applyNativeSettings = (ch: Record<string, unknown>) => {
    const bool = (v: unknown, cur: boolean, apply: (next: boolean) => void) => {
      if (typeof v === "boolean" && v !== cur) apply(v);
    };
    if (typeof ch.pianoTimbre === "string" && ch.pianoTimbre !== playback.pianoTimbre) {
      playback.handleChangePianoTimbre(ch.pianoTimbre as PianoTimbreId);
    }
    if (typeof ch.speedMultiplier === "number" && ch.speedMultiplier !== playback.playbackSpeed) {
      playback.handleSpeedChange(clampSpeedMultiplier(ch.speedMultiplier) as SpeedMultiplier);
    }
    bool(ch.countInEnabled, playback.countInEnabled, () => playback.handleToggleCountIn());
    if (typeof ch.metronomeVolume === "number" && ch.metronomeVolume !== playback.metronomeVolume) {
      playback.handleChangeMetronomeVolume(ch.metronomeVolume);
    }
    bool(ch.midiLocalSound, playback.midiLocalSound, (v) => playback.setMidiLocalSound(v));
    bool(ch.loopGapEnabled, playback.abLoop.loopGap, () => playback.handleToggleLoopGap());
    bool(ch.skipGraceNotes, waiting.skipGraceNotes, () => waiting.handleToggleSkipGraceNotes());
    bool(ch.absoluteStrictnessEnabled, waiting.absoluteStrictnessEnabled, () => waiting.handleToggleAbsoluteStrictness());
    bool(ch.strictHoldDurationEnabled, waiting.strictHoldDurationEnabled, () => waiting.handleToggleStrictHoldDuration());
    bool(ch.cc64CommandEnabled, guided.cc64CommandEnabled, (v) => guided.setCc64CommandEnabled(v));
    if (typeof ch.microRestDurationSec === "number" && ch.microRestDurationSec !== guided.microRestDurationSec) {
      guided.setMicroRestDurationSec(ch.microRestDurationSec);
    }
    bool(ch.ehsEnabled, guided.ehsEnabled, (v) => guided.setEhsEnabled(v));
    if (typeof ch.ehsLookaheadPreset === "string" && ch.ehsLookaheadPreset !== guided.ehsLookaheadPreset) {
      guided.setEhsLookaheadPreset(ch.ehsLookaheadPreset as EhsActiveLookaheadPreset);
    }
    if (typeof ch.ehsGhostOpacity === "number" && (ch.ehsGhostOpacity === 0 || ch.ehsGhostOpacity === 0.06) &&
        ch.ehsGhostOpacity !== guided.ehsGhostOpacity) {
      handleChangeGhostOpacity(ch.ehsGhostOpacity as EhsGhostOpacity);
    }
    bool(ch.ehsAutoStallFlashEnabled, guided.ehsAutoStallFlashEnabled, (v) => guided.setEhsAutoStallFlashEnabled(v));
    if (typeof ch.scaffoldingPreference === "string" && ch.scaffoldingPreference !== guided.scaffoldingPreference) {
      guided.setScaffoldingPreference(ch.scaffoldingPreference as ScaffoldingPreference);
    }
    bool(ch.l3SilentBeatEnabled, guided.l3SilentBeatEnabled, (v) => guided.setL3SilentBeatEnabled(v));
    bool(ch.showStatusBar, showStatusBar, () => setShowStatusBar((v) => !v));
    bool(ch.showPianoOverhead, showPianoOverhead, () => setShowPianoOverhead((v) => !v));
    bool(ch.showFullPalm, showFullPalm, () => setShowFullPalm((v) => !v));
    bool(ch.showVirtualHands, showVirtualHands, () => setShowVirtualHands((v) => !v));
    if (typeof ch.handSpanPreset === "string" && ch.handSpanPreset !== handSpanProfile.preset) {
      scoreCtrl.handleProfileChange({ ...handSpanProfile, preset: ch.handSpanPreset as SpanPreset });
    }
    if (typeof ch.priorMode === "string" && ch.priorMode !== priorMode) {
      scoreCtrl.handlePriorModeChange(ch.priorMode as PriorMode);
    }
    if (typeof ch.priorLambda === "number" && ch.priorLambda !== priorLambda) {
      scoreCtrl.handlePriorLambdaChange(ch.priorLambda);
    }
  };

  const openSettings = useCallback(() => {
    if (!nativePlatform) {
      setSettingsOpen(true);
      return;
    }
    const payload = {
      pianoTimbre: playback.pianoTimbre,
      speedMultiplier: playback.playbackSpeed,
      countInEnabled: playback.countInEnabled,
      metronomeVolume: playback.metronomeVolume,
      midiLocalSound: playback.midiLocalSound,
      loopGapEnabled: playback.abLoop.loopGap,
      skipGraceNotes: waiting.skipGraceNotes,
      absoluteStrictnessEnabled: waiting.absoluteStrictnessEnabled,
      strictHoldDurationEnabled: waiting.strictHoldDurationEnabled,
      cc64CommandEnabled: guided.cc64CommandEnabled,
      microRestDurationSec: guided.microRestDurationSec,
      ehsEnabled: guided.ehsEnabled,
      ehsLookaheadPreset: guided.ehsLookaheadPreset,
      ehsGhostOpacity: guided.ehsGhostOpacity,
      ehsAutoStallFlashEnabled: guided.ehsAutoStallFlashEnabled,
      scaffoldingPreference: guided.scaffoldingPreference,
      l3SilentBeatEnabled: guided.l3SilentBeatEnabled,
      showStatusBar,
      showPianoOverhead,
      showFullPalm,
      showVirtualHands,
      handSpanProfile,
      priorMode,
      priorLambda,
      midiLabel: formatMidiStatusLabel(playback.midiState),
      hasScore: Boolean(scoreDoc),
    };
    setNativePagePending(true);
    void openNativeShellPage("Settings", payload)
      .then((result) => {
        if (result?.action === "apply" && result.changes && typeof result.changes === "object") {
          applyNativeSettings(result.changes as Record<string, unknown>);
        }
        if (!useStudioStore.getState().scoreDoc) bumpNativeHome();
      })
      .finally(() => setNativePagePending(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nativePlatform, playback, waiting, guided, showStatusBar, showPianoOverhead,
      showFullPalm, showVirtualHands, handSpanProfile, priorMode, priorLambda,
      scoreDoc, bumpNativeHome, handleChangeGhostOpacity]);

  const coach = useExternalFocusCoach({
    coachFetch,
    scoreDoc,
    solveResult,
    scoreTitle,
    effectivePracticeMode: waiting.effectivePracticeMode,
    studioMode: guided.studioMode,
    sessionPhase: guided.sessionPhase,
    lastBoutSummary: guided.lastBoutSummary,
    lastBoutEventId: guided.lastPersistedEvent?.eventId ?? null,
    onPersistCoachTakeaway: guided.persistCoachTakeaway,
    onUpsertCueOverride: chunking.handleUpsertCueOverride,
  });

  const triggerCoachAction = () => {
    const g = useGuidedSessionStore.getState();
    if (
      g.studioMode !== "guided" ||
      g.sessionPhase === "idle" ||
      g.sessionPhase === "suspended" ||
      g.sessionPhase === "stage0" ||
      g.sessionPhase === "playing" ||
      g.sessionPhase === "micro-rest" ||
      g.sessionPhase === "macro-rest" ||
      !g.lastBoutSummary?.acousticProfile
    ) {
      return false;
    }
    if (g.bottomSlotView !== "feedback") {
      g.setBottomSlotView("feedback");
    }
    coach.triggerCoach();
    return true;
  };

  const freeAcousticCoachTip = useMemo(
    () => coach.buildFreeOfflineTip(playback.freeAcousticState),
    [coach.buildFreeOfflineTip, playback.freeAcousticState],
  );

  const readingOnly = reading !== "normal" && scoreDoc !== null && guided.studioMode === "free";
  const hideFingers = readingOnly && reading === "unmarked";
  const closeAllModals = () => {
    if (readingOnly && !popoverOpen && !settingsOpen && !studyOpen && !backupOpen && !symbolTableOpen) setReading("normal");
    setPopoverOpen(false);
    setDiffDropdownOpen(false);
    scoreCtrl.setRepairPanelOpen(false);
    waiting.setPracticeReportOpen(false);
    setSettingsOpen(false);
    setStudyOpen(false);
    setSymbolTableOpen(false);
    setOfflineLibraryOpen(false);
    setBackupOpen(false);
    setLibraryOpen(false);
    setNativeImportOptionsOpen(false);
  };

  // Explicit "返回主页" (and Android back from a score): stop every workspace
  // page service first, then replace MainActivity with a fresh Kotlin Home.
  // Finishing the activity destroys the WebView, its workers and timers.
  const leaveNativeWorkspace = () => {
    if (nativeReturningHomeRef.current) return;
    nativeReturningHomeRef.current = true;
    playback.playbackEngineRef.current?.stop();
    playback.audioEngineRef.current?.stopAll();
    examplePlayer.stop(true);
    useGuidedSessionStore.getState().endSession();
    waiting.resetPracticeProgress();
    closeAllModals();
    nativeHomeSuppressedRef.current = false;
    setReading("normal");
    useStudioStore.getState().reset();
    if (nativePlatform) {
      void returnToNativeHome();
    } else {
      nativeReturningHomeRef.current = false;
    }
  };
  leaveHomeRef.current = leaveNativeWorkspace;

  // Android hardware back: dismiss the top-most layer instead of exiting.
  const backOverlayOpen =
    popoverOpen || settingsOpen || studyOpen || backupOpen || symbolTableOpen ||
    diffDropdownOpen || waiting.practiceReportOpen || offlineLibraryOpen ||
    libraryOpen || nativeImportOptionsOpen;
  useAndroidBack({
    hasScore: scoreDoc !== null,
    hasOverlay: backOverlayOpen,
    readingOnly,
    dismissOverlay: closeAllModals,
    exitReading: () => setReading("normal"),
    goHome: leaveNativeWorkspace,
  });

  useEffect(() => {
    if (!nativePlatform || nativeHomeTick === 0 || scoreDoc) return;
    leaveHomeRef.current();
  }, [nativeHomeTick, nativePlatform, scoreDoc]);

  const showStepGuide = guided.studioMode === "free" &&
    (waiting.waitingModeEnabled || playback.playbackState !== "playing");
  const activePracticeStep = showStepGuide && !waiting.completed ? waiting.currentStep : undefined;
  const loopingMeasure = playback.abLoop.enabled &&
    playback.abLoop.startMeasureIndex === playback.abLoop.endMeasureIndex &&
    playback.abLoop.startMeasureIndex === waiting.currentStep?.measureIndex;
  const typingRange = useStudioKeyboardShortcuts({
    allowOctaveShift: guided.studioMode === "free" && Boolean(scoreDoc),
    popoverOpen,
    selectedNote: scoreCtrl.selectedNote,
    anchors,
    handleSetAnchor: scoreCtrl.handleSetAnchor,
    closeAllModals,
    routeGuidedKeyboardEvent: guided.routeGuidedKeyboardEvent,
    triggerCoachAction,
    togglePlayPause: waiting.togglePlayPause,
    onStep: showStepGuide && !settingsOpen && !studyOpen && !backupOpen &&
      playback.abPickStep === "idle" && scoreDoc ? waiting.movePracticeStep : undefined,
    handleMidiInputEventRef: playback.handleMidiInputEventRef,
  });

  const canUndo = history.past.length > 0;
  const canRedo = history.future.length > 0;

  // Stable references so memoized/effect-driven children are not fed a new
  // object or callback on every playback frame.
  const abLoopRange = useMemo(
    () =>
      playback.abLoop.enabled
        ? {
            startMeasureIndex: playback.abLoop.startMeasureIndex,
            endMeasureIndex: playback.abLoop.endMeasureIndex,
          }
        : null,
    [
      playback.abLoop.enabled,
      playback.abLoop.startMeasureIndex,
      playback.abLoop.endMeasureIndex,
    ],
  );
  const handleReadingModeChange = useCallback((mode: ReadingMode) => {
    setPopoverOpen(false);
    setReading(mode);
  }, []);
  const openSymbolTable = useCallback(() => setSymbolTableOpen(true), []);
  const closeExplainPopover = useCallback(() => setPopoverOpen(false), []);

  const activeSimulationFocusSec = useMemo(() => {
    if (playback.playbackFrame) return playback.playbackFrame.scoreSec;
    if (activePracticeStep && !activePracticeStep.isGrace) return activePracticeStep.onsetSec;
    if (selectedSliceId) {
      const selected = scoreCtrl.onsetSlices.find((s) => s.sliceId === selectedSliceId);
      if (selected) return selected.onsetSec;
    }
    return scoreCtrl.onsetSlices[0]?.onsetSec;
  }, [playback.playbackFrame, activePracticeStep, selectedSliceId, scoreCtrl.onsetSlices]);

  const activeSimulationProvider = useHandSimulationProvider(
    simulationProviderProp,
    scoreDoc,
    solveResult,
    handSpanProfile,
    activeSimulationFocusSec,
    playback.playbackFrameChannel
  );

  const practiceGuide = showStepGuide && solveResult && (
    <PracticeStepGuide
      current={waiting.currentStep}
      next={waiting.nextStep}
      firstIndex={waiting.firstStep}
      lastIndex={waiting.lastStep}
      solution={solveResult}
      hideFingers={hideFingers}
      slices={scoreCtrl.onsetSlices}
      waiting={waiting.waitingModeEnabled ? waiting.waitingState : undefined}
      playbackState={playback.playbackState}
      lastWrong={waiting.lastWrongMidi}
      completed={waiting.completed}
      lastPass={waiting.practiceAnalytics.lastPass}
      loopingMeasure={loopingMeasure}
      onMove={waiting.movePracticeStep}
      onPreview={waiting.previewStep}
      previewState={waiting.previewState}
      onLoopMeasure={index => {
        if (loopingMeasure) playback.handleClearAbLoop();
        else waiting.handleAdvanceProgressionMeasures(index, index);
      }}
      onReplay={waiting.handlePlay}
    />
  );

  const transport = (
    <TransportPracticeBar
      hasScore={Boolean(scoreDoc && scoreCtrl.onsetSlices.length > 0)}
      hasSelectedSlice={Boolean(selectedSliceId)}
      playbackState={playback.playbackState}
      speedMultiplier={playback.playbackSpeed}
      baseBpm={scoreDoc?.tempoPoints[0]?.bpm ?? 100}
      audioStatus={playback.audioStatus}
      pianoTimbre={playback.pianoTimbre}
      measureCount={scoreCtrl.measureCount}
      measureTimelines={scoreDoc?.measureTimelines ?? []}
      measureRisks={scoreCtrl.measureRisks}
      measureErrorsByIndex={waiting.measureErrorsByIndex}
      measureGeometry={measureGeometry}
      layoutMode={layoutMode}
      activeMeasureIndex={playback.cursorTarget?.measureIndex ?? selectedMeasureIndex}
      midiStatusLabel={formatMidiStatusLabel(playback.midiState)}
      onOpenSettings={() => {
        document.getElementById(optionsId)?.hidePopover?.();
        openSettings();
      }}
      metronomeEnabled={playback.metronomeEnabled}
      metronomePaused={waiting.waitingModeEnabled && playback.playbackState === "playing"}
      activeMetronomeBeat={playback.activeMetronomeBeat}
      waitingModeEnabled={waiting.waitingModeEnabled}
      abLoop={playback.abLoop}
      abPickStep={playback.abPickStep}
      abPickStartMeasure={playback.abPickStartMeasure}
      passageClusters={chunking.passageClusters}
      inspectedClusterInstanceId={chunking.inspectedClusterInstanceId}
      onToggleInspectClusterInstance={chunking.toggleInspectClusterInstance}
      onPlay={waiting.handlePlay}
      onPlayFromSlice={waiting.handlePlayFromSlice}
      onPause={waiting.handlePause}
      onStop={waiting.handleStop}
      onJumpToStart={waiting.handleJumpToStart}
      onJumpToMeasure={selectPracticeMeasure}
      onChangeSpeed={playback.handleSpeedChange}
      onToggleMetronome={playback.handleToggleMetronome}
      onToggleWaitingMode={waiting.handleToggleWaitingMode}
      onToggleAbLoop={playback.handleToggleAbLoop}
      onPickAbMeasure={playback.handlePickAbMeasure}
      onChangeAbLoopBounds={playback.handleChangeAbLoopBounds}
      onClearAbLoop={playback.handleClearAbLoop}
    />
  );

  return (
    <div
      className={`${scoreDoc ? "workspace" : "start-page"}${nativePlatform && !scoreDoc ? " native-no-score" : ""}`}
      data-reading={readingOnly || undefined}
    >
      <input
        type="file"
        ref={fileInput}
        accept={
          nativePlatform
            ? // Android's WebChromeClient resolves accept entries through
              // MimeTypeMap, which has no mapping for "musicxml"/"mxl".
              // Explicit MIME types + a */* fallback keep every score file
              // selectable in the native file picker.
              "application/vnd.recordare.musicxml+xml,application/vnd.recordare.musicxml,application/xml,text/xml,audio/midi,application/octet-stream,.musicxml,.xml,.mxl,.mid,.midi,*/*"
            : ".musicxml,.xml,.mxl,.mid,.midi"
        }
        className="hidden"
        onChange={fileActions.handleFileChange}
      />
      {scoreLoadInProgress && (
        <div
          data-testid="score-loading-overlay"
          className="fixed inset-0 z-[100] flex items-center justify-center bg-white/95 px-6 text-center"
        >
          <div>
            <div className="text-base font-semibold text-slate-700">正在计算指法…</div>
            <div className="mt-2 text-xs text-slate-500">{status}</div>
            <div className="mt-3 text-xs text-slate-500">
              长乐谱会分段推理，首次计算可能需要 1–2 分钟。
            </div>
          </div>
        </div>
      )}
      {offlineLibraryOpen && !scoreDoc && (
        <div className="offline-lib-layer" role="dialog" aria-modal="true" aria-label="离线曲谱库">
          <OfflineLibraryPage
            localScores={fileActions.localLibrary}
            exampleScores={exampleScores}
            onBack={() => setOfflineLibraryOpen(false)}
            onBrowse={browse}
            onOpenOnlineLibrary={onlineLibraryEnabled ? () => openLibrary() : undefined}
            onOpenLocalScore={(id) => {
              setOfflineLibraryOpen(false);
              void fileActions.openLocalScore(id);
            }}
            onOpenExample={(score) => {
              setOfflineLibraryOpen(false);
              fileActions.handleExample(score);
            }}
            onExportLocalScore={(id) => void fileActions.exportLocalScore(id).catch(() => undefined)}
            onDeleteLocalScore={(id) => void fileActions.removeLocalScore(id)}
          />
        </div>
      )}
      {playback.simulatedMidi && (
        <SimulatedMidiDebugBar
          harness={playback.simulatedMidi}
          onPlay={waiting.handlePlaySimulatedMidi}
        />
      )}
      {guided.studioMode === "guided" ? (
        <GuidedSessionHeader
          pieceTitle={scoreTitle || fileName}
          sessionPhase={guided.sessionPhase}
          activeChunk={guided.activeChunk}
          queueIndex={guided.currentQueueIndex}
          queueLength={guided.chunkQueue.length}
          isDynamicPoolLoop={
            guided.sessionMode === "standard" &&
            !guided.closingPhaseStarted &&
            guided.sessionPhase !== "summary"
          }
          poolRoundNumber={guided.schedulerRoundNumber}
          canEnterSummaryEarly={
            guided.completedBoutCount > 0 &&
            guided.sessionPhase !== "launch" &&
            guided.sessionPhase !== "summary" &&
            guided.sessionPhase !== "idle"
          }
          timeBoxMinutes={guided.timeBoxMinutes}
          remainingMinutes={guided.remainingMinutes}
          effectivePracticeMode={waiting.effectivePracticeMode}
          isSingleStaff={isSingleStaff}
          midiState={playback.midiState}
          onChangePracticeMode={waiting.handlePracticeModeChange}
          onSuspendForFingering={guided.handleSuspendForFingering}
          onEndSession={guided.handleEndSession}
          onOpenSettings={openSettings}
          onGoHome={leaveNativeWorkspace}
        />
      ) : (
        <FreeStudioHeader
          hasScore={Boolean(scoreDoc)}
          sessionPhase={guided.sessionPhase}
          suspendedSnapshot={guided.suspendedSnapshot}
          remainingMinutes={guided.remainingMinutes}
          hasPersistenceStorage={Boolean(persistence.storage)}
          effectivePracticeMode={waiting.effectivePracticeMode}
          isSingleStaff={isSingleStaff}
          singleStaffHand={singleStaffHand}
          ignoreExistingFingerings={ignoreExistingFingerings}
          canUndo={canUndo}
          canRedo={canRedo}
          exportFormat={exportFormat}
          renderedXml={renderedXml}
          midiState={playback.midiState}
          onResumeSuspendedSession={guided.handleResumeSuspendedSession}
          onEndSession={guided.handleEndSession}
          onEnterGuidedLaunch={guided.enterGuidedLaunch}
          optionsId={optionsId}
          onBrowse={browse}
          onOpenBackup={() => {
            setBackupOpen(true);
            persistence.dismissReminder();
          }}
          onOpenOnlineLibrary={onlineLibraryEnabled ? () => openLibrary() : undefined}
          onChangePracticeMode={waiting.handlePracticeModeChange}
          onSingleStaffHandToggle={(hand) => void scoreCtrl.handleSingleStaffHandToggle(hand)}
          onIgnoreExistingToggle={scoreCtrl.handleIgnoreExistingToggle}
          onUndo={() => useStudioStore.getState().undo()}
          onRedo={() => useStudioStore.getState().redo()}
          onChangeExportFormat={(fmt) => useStudioStore.getState().setExportFormat(fmt)}
          onDownload={() => void fileActions.handleDownload()}
          onOpenSettings={openSettings}
          onGoHome={leaveNativeWorkspace}
          explainMode={explainMode}
          onToggleExplain={toggleExplainMode}
          onOpenSymbolTable={() => setSymbolTableOpen(true)}
        >
          {!scoreDoc && transport}
        </FreeStudioHeader>
      )}

      <main className={scoreDoc ? "workspace-main" : "welcome-main"}>
        {guided.studioMode === "guided" && guided.sessionPhase === "launch" && (
          <GuidedSessionLaunchCard
            pieceTitle={scoreTitle || fileName}
            macroSections={chunking.macroSections}
            motorChunks={chunking.motorChunks}
            passageClusters={chunking.passageClusters}
            chunkJunctions={chunking.chunkJunctions}
            sessionPlan={guided.sessionPlan}
            timeBoxMinutes={guided.timeBoxMinutes}
            selectedMacroSectionId={guided.selectedMacroSectionId}
            blindColdProbeEnabled={guided.blindColdProbeEnabled}
            performanceDateKey={guided.performanceDateKey}
            currentLocalDateKey={timestampToUtcDateKey(
              nowMs(),
              clockDeps?.getTimezoneOffsetMin?.() ?? new Date(nowMs()).getTimezoneOffset(),
            )}
            onSelectTimeBox={guided.setTimeBoxMinutes}
            onSelectMacroSection={guided.setSelectedMacroSectionId}
            onToggleBlindColdProbe={() =>
              guided.setBlindColdProbeEnabled(!guided.blindColdProbeEnabled)
            }
            onStartSession={guided.handleStartSession}
            onStartQuickTriage={guided.handleStartQuickTriage}
            onStartColdProbeDrill={guided.handleStartColdProbeDrill}
            onFocusChunkEditor={() => {
              const btn = document.querySelector<HTMLButtonElement>(
                '[data-testid="chunk-cue-editor-toggle"]',
              );
              btn?.click();
              btn?.scrollIntoView?.({ block: "center" });
            }}
            onBackToFreeStudio={guided.returnToFreeStudio}
          />
        )}

        {guided.studioMode === "guided" &&
          guided.sessionPhase !== "launch" &&
          guided.sessionPhase !== "idle" &&
          guided.sessionPhase !== "suspended" && (
            <GuidedControlStrip
              sessionPhase={guided.sessionPhase}
              activeMetronomeBeat={playback.activeMetronomeBeat}
              bridgeWindowState={guided.bridgeWindowState}
              scaffoldingLevel={guided.scaffoldingLevel}
              scaffoldingSteppedDown={guided.scaffoldingPolicy.steppedDown}
              l3SilentBeatEnabled={guided.l3SilentBeatEnabled}
              ehsEnabled={guided.ehsEnabled}
              ehsLookaheadPreset={guided.ehsLookaheadPreset}
              ehsGhostOpacity={guided.ehsGhostOpacity}
              ehsProgressionPrompt={guided.ehsProgressionPrompt}
              dualPitchDisabled={guided.dualPitchDisabled}
              b0PeekDisabled={guided.b0PeekDisabled}
              commandNotice={guided.commandNotice}
              stage0State={guided.stage0State}
              cuesObscured={guided.scaffoldingPolicy.cuesObscured}
              peekActive={guided.peekActive}
              bottomSlotView={guided.bottomSlotView}
              onToggleL3SilentBeat={guided.setL3SilentBeatEnabled}
              onToggleEhs={guided.setEhsEnabled}
              onChangePreset={guided.setEhsLookaheadPreset}
              onChangeGhostOpacity={handleChangeGhostOpacity}
              onAcceptProgression={guided.acceptEhsProgressionPrompt}
              onDismissProgression={guided.dismissEhsProgressionPrompt}
              onSkipBridgeWindow={guided.handleSkipBridgeWindow}
              onTriggerScaffoldingPeek={() => guided.triggerScaffoldingPeek()}
              onExecuteCommandAction={guided.executeCommandAction}
            />
          )}

        {persistence.saveError && (
          <p role="status" className="shrink-0 rounded-md bg-amber-50 px-3 py-1 text-xs text-amber-900">
            无法写入本地练习数据，请检查设备存储空间或先备份已有记录。
          </p>
        )}
        {backupOpen && persistence.storage && (
          <PracticeBackupPanel
            storage={persistence.storage}
            onClose={() => setBackupOpen(false)}
            flush={persistence.persistCurrent}
            onImport={workspaceScores.handleBackupImport}
            onArchive={
              scoreDoc && persistence.getActive() ? workspaceScores.handleArchivePiece : undefined
            }
          />
        )}
        {workspaceScores.openChoice && (
          <ScoreOpenChoice
            choice={workspaceScores.openChoice}
            onAnswer={workspaceScores.answerOpenChoice}
          />
        )}

        {scoreDoc && errorMsg && (
          <div
            role="alert"
            className="shrink-0 rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700"
          >
            <strong>无法加载乐谱:</strong> {errorMsg}
          </div>
        )}

        <div className="practice-overview">
          {scoreDoc && showStatusBar && (guided.studioMode === "free" || guided.sessionPhase === "launch") && (
            <StudioStatusBar
              scoreTitle={scoreTitle}
              isResolving={scoreCtrl.isResolving}
              status={status}
              solveResult={solveResult}
              priorMode={priorMode}
              priorLambda={priorLambda}
              priorFallbackReason={scoreCtrl.priorFallbackReason}
              isFreeMode={guided.studioMode === "free"}
              freeAcousticState={playback.freeAcousticState}
              freeAcousticOpen={playback.freeAcousticOpen}
              setFreeAcousticOpen={playback.setFreeAcousticOpen}
              freeAcousticCoachTip={freeAcousticCoachTip}
              onSelectMeasure={selectPracticeMeasure}
              totalPracticeFaults={waiting.totalPracticeFaults}
              practiceAnalytics={waiting.practiceAnalytics}
              handsRejoinSpeed={waiting.handsRejoinSpeed}
              practiceReportOpen={waiting.practiceReportOpen}
              setPracticeReportOpen={waiting.setPracticeReportOpen}
              practiceProgression={waiting.practiceProgression}
              repeatRecommendations={waiting.repeatRecommendations}
              onResetPracticeAnalytics={waiting.handleResetPracticeAnalytics}
              onStepUpProgressionHand={waiting.handleStepUpProgressionHand}
              onStepUpProgressionSpeed={waiting.handleStepUpProgressionSpeed}
              onAdvanceProgressionMeasures={waiting.handleAdvanceProgressionMeasures}
              onApplyRepeatRecommendation={waiting.handleApplyRepeatRecommendation}
              lastDiff={lastDiff}
              diffDropdownOpen={diffDropdownOpen}
              setDiffDropdownOpen={setDiffDropdownOpen}
              onSelectNote={selectPracticeNote}
            />
          )}

          {scoreDoc && guided.studioMode === "free" && scoreDoc.measureCount > 0 && (
            <ResumePracticeCard
              key={resume.visit + ":" + resume.state.fingerprint}
              state={resume.state}
              target={suggestedStart}
              count={scoreDoc.measureCount}
              selected={selectedMeasureIndex ?? 0}
              playingStarted={resume.started}
              onUpdate={change => resume.update(change, true)}
              onDismiss={resume.dismiss}
              onBegin={index => selectPracticeMeasure(index, true)}
            />
          )}
        </div>
        {/* Top Pane: Continuous Scrolling Score Canvas + Inline Note Anchor Popover */}
        <div
          data-testid="top-score-pane"
          className={scoreDoc ? "relative flex min-h-0 flex-1 flex-col overflow-hidden" : undefined}
        >
          <ScoreViewer
            emptyState={
              <ScoreWelcome
                optionsId={optionsId}
                status={status}
                error={errorMsg}
                onBrowse={browse}
                onUpload={fileActions.handleUpload}
                onOpenStudy={() => setStudyOpen(true)}
                onOpenLibrary={onlineLibraryEnabled ? openLibrary : undefined}
                onOpenOfflineLibrary={openOfflineLibrary}
                localScoreCount={fileActions.localLibrary.length}
              />
            }
            xmlString={renderedXml}
            scoreDoc={scoreDoc}
            noteEvents={scoreCtrl.noteEvents}
            measureRisks={scoreCtrl.measureRisks}
            anchoredNotes={scoreCtrl.anchoredNotes}
            diffNotes={lastDiff}
            selectedMeasureIndex={selectedMeasureIndex}
            selectedSliceId={selectedSliceId}
            selectedNoteUid={selectedNoteUid}
            practiceStep={activePracticeStep}
            practiceHits={waiting.waitingModeEnabled ? waiting.waitingState.hitMidis : undefined}
            cursorTarget={playback.cursorTarget}
            playbackFrame={playback.playbackFrame}
            playbackFrameChannel={playback.playbackFrameChannel}
            layoutMode={layoutMode}
            singleSystemView
            readingMode={readingOnly ? reading : "normal"}
            onReadingModeChange={guided.studioMode === "free" ? handleReadingModeChange : undefined}
            abLoopRange={abLoopRange}
            abPickStep={playback.abPickStep}
            spotlightChunk={guided.spotlightChunk}
            fadingScaffolding={guided.fadingScaffoldingVisual}
            ehsRuntime={ehsRuntime}
            motorChunks={chunking.motorChunks}
            chunkJunctions={chunking.chunkJunctions}
            performanceCues={chunking.performanceCues}
            chunkEditingEnabled={
              playback.playbackState !== "playing" &&
              (guided.studioMode === "free" || guided.sessionPhase === "launch")
            }
            hasChunkOverrides={chunking.hasChunkOverrides}
            hasCueOverrides={chunking.hasCueOverrides}
            inspectedClusterInstance={
              playback.playbackState === "playing" ? null : chunking.inspectedClusterInstance
            }
            inspectedClusterLabel={chunking.inspectedClusterLabel}
            blindCurtainActive={guided.blindCurtainActive}
            blindPeeking={guided.blindPeeking}
            blindProbeLabel={guided.blindProbeLabel}
            onTriggerBlindPeek={guided.triggerBlindPeek}
            onSelectMeasure={selectPracticeMeasure}
            onSelectNote={selectPracticeNote}
            onPickAbMeasure={playback.handlePickAbMeasure}
            onMeasureGeometryChange={setMeasureGeometry}
            onSplitChunkAtMeasure={chunking.handleSplitChunkAtMeasure}
            onMergeChunkBoundary={chunking.handleMergeChunkBoundary}
            onResetChunkOverrides={chunking.handleResetChunkOverrides}
            onUpsertCueOverride={chunking.handleUpsertCueOverride}
            onRemoveCueOverride={chunking.handleRemoveCueOverride}
            onResetCueOverrides={chunking.handleResetCueOverrides}
            onPolishCueLabel={coach.polishCueLabel}
            polishingCueId={coach.polishingCueId}
            onCloseInspectCluster={chunking.closeInspectCluster}
            rendererFactory={scoreRendererFactory}
          />

          {popoverOpen && scoreCtrl.selectedNote && explainMode && (
            <NoteExplainPopover
              explain={noteExplain}
              anchorRect={popoverAnchorRect}
              onClose={closeExplainPopover}
              onPlayExample={examplePlayer.play}
              playingExample={examplePlayer.playingKey}
              onOpenSymbolTable={openSymbolTable}
            />
          )}

          {explainMode && scoreDoc && (
            <div className="explain-hint" data-testid="explain-hint">
              <span className="explain-hint-text">解释模式：点击谱面上的符号查看说明</span>
              <button
                type="button"
                className="explain-table-btn"
                onClick={openSymbolTable}
              >
                <StudioIcon name="info" size={14} />
                <span>符号表</span>
              </button>
            </div>
          )}

          {popoverOpen && scoreCtrl.selectedNote && !explainMode && (
            <NoteAnchorPopover
              note={scoreCtrl.selectedNote}
              fingerByNoteUid={fingerByNoteUid}
              anchors={anchors}
              removedRawAnchorUids={removedRawAnchorUids}
              repairedAnchorUids={solveResult?.repairedAnchorUids ?? []}
              ignoreExistingFingerings={ignoreExistingFingerings}
              isResolving={scoreCtrl.isResolving}
              anchorRect={popoverAnchorRect}
              onSetAnchor={scoreCtrl.handleSetAnchor}
              onRemoveAnchor={scoreCtrl.handleRemoveAnchor}
              onPlayFromHere={waiting.handlePlayFromSlice}
              onClose={() => setPopoverOpen(false)}
            />
          )}

          {guided.studioMode === "guided" && guided.sessionPhase === "micro-rest" && (
            <MicroRestVeil
              remainingSec={guided.microRestTick.remainingSec}
              progress={guided.microRestTick.progress}
              reminderMessage={guided.microRestState?.reminderMessage ?? guided.microRestReminder}
              reminderPulseToken={guided.microRestState?.reminderPulseToken ?? 0}
              onSkip={() => guided.executeCommandAction("continue-next")}
            />
          )}

          {guided.studioMode === "guided" && guided.sessionPhase === "macro-rest" && (
            <EarlyMacroRestVeil
              remainingSec={guided.macroRestRemainingSec}
              onSkip={() => guided.executeCommandAction("continue-next")}
            />
          )}
        </div>
      </main>

      {/* Middle Pane: Dedicated Transport & Practice Bar */}
      {scoreDoc && (guided.studioMode === "free" || guided.sessionPhase === "launch") && transport}

      {/* Bottom Pane: Full-Width 88-Key Physical Piano & Dual-Hand Posture Simulation.
          Only the workspace owns the piano. On the start page it used to stay
          mounted underneath native Home, so closing Home (settings/online/...)
          or entering during load could reveal the leftover keyboard. */}
      {scoreDoc && (
      <div data-testid="bottom-piano-pane" className="piano-pane shrink-0">
        {readingOnly ? practiceGuide : guided.studioMode === "guided" &&
        guided.sessionPhase !== "micro-rest" &&
        guided.sessionPhase !== "macro-rest" &&
        guided.bottomSlotView === "feedback" ? (
          <GuidedBottomSlot
            sessionPhase={guided.sessionPhase}
            lastBoutSummary={guided.lastBoutSummary}
            lastProbeResult={guided.lastProbeResult}
            audiationCue={guided.audiationCue}
            audiationState={guided.audiationState}
            imageryRemainingSec={
              guided.audiationImageryTick.active ? guided.audiationImageryTick.remainingSec : null
            }
            coachResult={coach.coachResult}
            coachLoading={coach.coachLoading}
            coachRemoteConfigured={coach.remoteConfigured}
            onTriggerCoach={coach.triggerCoach}
            onTriggerPreview={guided.triggerAudiationPreview}
            onStopPreview={() => guided.stopAudiationPreview("manual-stop")}
            onShowFingerings={() => guided.setBottomSlotView("piano")}
            onContinueNext={() => guided.executeCommandAction("continue-next")}
            onReplayCurrent={() => guided.executeCommandAction("replay-chunk")}
            onSelectTroubleMeasure={(measureIndex) => {
              selectPracticeMeasure(measureIndex);
              guided.setBottomSlotView("piano");
            }}
            onMarkHard={() => void guided.handleMarkLastBoutHard()}
          />
        ) : (
          <UnifiedPiano88
            typingRange={typingRange}
            scoreDoc={scoreDoc}
            solveResult={solveResult}
            selectedSliceId={selectedSliceId}
            handSpanProfile={handSpanProfile}
            playbackFrame={playback.playbackFrame}
            playbackFrameChannel={playback.playbackFrameChannel}
            practiceMode={waiting.effectivePracticeMode}
            practiceGuide={practiceGuide}
            practiceStep={activePracticeStep}
            waitingSound={playback.midiLocalSound}
            waitingModeEnabled={waiting.waitingModeEnabled}
            guidedModeActive={guided.studioMode === "guided"}
            onToggleWaitingSound={showStepGuide && waiting.waitingModeEnabled
              ? () => playback.setMidiLocalSound(enabled => !enabled) : undefined}
            showOverhead={showPianoOverhead}
            showFullPalm={showFullPalm}
            showVirtualHands={showVirtualHands}
            scaffoldingHideTargets={guided.hideKeyboardTargets}
            wrongMidis={
              guided.studioMode === "guided" && guided.sessionPhase === "playing"
                ? undefined
                : (guided.studioMode === "guided" && guided.sessionPhase === "stage0") ||
                    (waiting.waitingModeEnabled && !waiting.absoluteStrictnessEnabled)
                  ? waiting.flashedWrongMidis.size > 0
                    ? new Set([...waiting.waitingState.wrongMidis, ...waiting.flashedWrongMidis])
                    : waiting.waitingState.wrongMidis
                  : waiting.waitingState.wrongMidis
            }
            hitMidis={
              guided.studioMode === "guided" && guided.sessionPhase === "playing"
                ? undefined
                : waiting.waitingState.hitMidis
            }
            pressedMidis={playback.pressedMidis}
            sustainPedalPressed={playback.sustainPedalPressed}
            waitingTainted={
              guided.studioMode === "guided" && guided.sessionPhase === "playing"
                ? false
                : waiting.waitingState.tainted
            }
            waitingResetReason={
              guided.studioMode === "guided" && guided.sessionPhase === "playing"
                ? null
                : waiting.waitingState.lastResetReason
            }
            waitingIsHolding={
              guided.studioMode === "guided" && guided.sessionPhase === "playing"
                ? false
                : waiting.waitingState.isHolding
            }
            waitingHoldProgress={
              guided.studioMode === "guided" && guided.sessionPhase === "playing"
                ? 0
                : waiting.waitingState.holdProgress
            }
            commandKeyBadges={guided.commandKeyBadges}
            bridgeHandPreview={guided.bridgeHandPreview}
            simulationProvider={activeSimulationProvider}
            onVirtualNoteOn={(midi, velocity = 96) =>
              playback.handleMidiInputEvent(createLocalMidiNoteEvent("virtual", midi, velocity))
            }
            onVirtualNoteOff={(midi) =>
              playback.handleMidiInputEvent(createLocalMidiNoteEvent("virtual", midi, 0))
            }
          />
        )}
      </div>
      )}

      {persistence.backupReminder && (
        <aside data-testid="practice-backup-reminder" className="backup-reminder">
          <StudioIcon name="info" size={15} />
          <span>
            {nativePlatform
              ? "清除应用数据或卸载应用会丢失本地练习记录，建议定期备份。"
              : "清理应用数据可能导致本地练习记录丢失，建议定期备份。"}
          </span>
          <button
            type="button"
            className="font-medium text-teal-800 hover:underline"
            onClick={() => {
              setBackupOpen(true);
              persistence.dismissReminder();
            }}
          >
            备份
          </button>
          <button type="button" aria-label="稍后" title="稍后" onClick={persistence.dismissReminder}>
            <StudioIcon name="close" size={15} />
          </button>
        </aside>
      )}

      {studyOpen && (
        <TechniqueStudyDialog
          onClose={() => setStudyOpen(false)}
          onOpen={fileActions.handleExample}
        />
      )}
      {symbolTableOpen && (
        <SymbolTableDialog
          onClose={() => setSymbolTableOpen(false)}
          onPlayExample={examplePlayer.play}
          playingExample={examplePlayer.playingKey}
        />
      )}
      {onlineLibraryEnabled && (
        <ScoreLibraryDialog
          open={libraryOpen}
          preset={libraryPreset}
          notice={libraryNotice}
          onClose={() => setLibraryOpen(false)}
          onOpenScore={fileActions.openLibraryScore}
          onLibraryChanged={fileActions.refreshLibrary}
        />
      )}
      <ModelChoiceOnboarding
        open={modelChoiceOpen}
        currentMode={priorMode}
        nativeOnnx={nativeOnnx}
        onnxStatus={onnxStatus}
        onChoose={(mode) => handleModelChoice(mode)}
        onDismiss={() => handleModelChoice()}
      />

      {/* Restore last-opened score prompt */}
      {restorePromptOpen && restoreInfo && (
        <div
          data-testid="restore-last-score-dialog"
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-[61] flex items-center justify-center bg-slate-900/45 p-4"
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl">
            <h2 className="text-base font-semibold text-slate-900">
              要不要恢复上次的乐谱？
            </h2>
            <p className="mt-1.5 text-xs leading-5 text-slate-600">
              上次你打开了
              <span className="font-medium text-slate-800">「{restoreInfo.title || restoreInfo.fileName}」</span>
              。要不要继续练习？
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={handleRestoreDecline}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
              >
                回到主页
              </button>
              <button
                type="button"
                onClick={handleRestoreAccept}
                className="rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-800"
              >
                恢复乐谱
              </button>
            </div>
          </div>
        </div>
      )}

      {nativeImportOptionsOpen && !scoreDoc && (
        <div
          data-testid="native-import-options-dialog"
          role="dialog"
          aria-modal="true"
          aria-label="导入与练习选项"
          className="fixed inset-0 z-[65] flex items-center justify-center bg-slate-900/35 p-4"
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl">
            <h2 className="text-base font-semibold text-slate-900">导入与练习选项</h2>
            <p className="mt-1 text-xs leading-5 text-slate-600">选择进入乐谱后的默认练习模式，以及是否忽略谱面已有指法。</p>
            <div className="mt-4">
              <div className="mb-1.5 text-xs font-medium text-slate-600">练习模式</div>
              <PracticeModeSelector
                mode={waiting.effectivePracticeMode}
                singleStaff={false}
                onChange={waiting.handlePracticeModeChange}
              />
            </div>
            <label className="mt-4 flex items-start gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                data-testid="native-ignore-existing-toggle"
                checked={ignoreExistingFingerings}
                onChange={(event) => scoreCtrl.handleIgnoreExistingToggle(event.target.checked)}
              />
              <span>忽略原谱已有指法，重新计算全部指法</span>
            </label>
            <div className="mt-5 flex justify-end">
              <button
                type="button"
                data-testid="native-import-options-done"
                onClick={() => setNativeImportOptionsOpen(false)}
                className="rounded-lg bg-teal-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-teal-800"
              >
                完成
              </button>
            </div>
          </div>
        </div>
      )}

      <PracticeSettingsModal
        open={settingsOpen}
        midiState={playback.midiState}
        midiLocalSound={playback.midiLocalSound}
        audioStatus={playback.audioStatus}
        pianoTimbre={playback.pianoTimbre}
        speedMultiplier={playback.playbackSpeed}
        baseBpm={scoreDoc?.tempoPoints[0]?.bpm ?? 100}
        countInEnabled={playback.countInEnabled}
        loopGapEnabled={playback.abLoop.loopGap}
        metronomeVolume={playback.metronomeVolume}
        skipGraceNotes={waiting.skipGraceNotes}
        absoluteStrictnessEnabled={waiting.absoluteStrictnessEnabled}
        strictHoldDurationEnabled={waiting.strictHoldDurationEnabled}
        cc64CommandEnabled={guided.cc64CommandEnabled}
        microRestDurationSec={guided.microRestDurationSec}
        audiationPreviewMode={guided.audiationPreviewMode}
        audiationImageryTimerEnabled={guided.audiationImageryTimerEnabled}
        overspeedProbeEnabled={guided.overspeedProbeEnabled}
        scaffoldingPreference={guided.scaffoldingPreference}
        l3SilentBeatEnabled={guided.l3SilentBeatEnabled}
        ehsEnabled={guided.ehsEnabled}
        ehsLookaheadPreset={guided.ehsLookaheadPreset}
        ehsGhostOpacity={guided.ehsGhostOpacity}
        ehsAutoStallFlashEnabled={guided.ehsAutoStallFlashEnabled}
        ehsDisabledInL0={
          guided.studioMode === "guided" &&
          guided.sessionPhase !== "launch" &&
          guided.sessionPhase !== "idle" &&
          guided.scaffoldingLevel === 0
        }
        performanceDateKey={guided.performanceDateKey}
        currentLocalDateKey={timestampToUtcDateKey(
          nowMs(),
          clockDeps?.getTimezoneOffsetMin?.() ?? new Date(nowMs()).getTimezoneOffset(),
        )}
        showStatusBar={showStatusBar}
        showPianoOverhead={showPianoOverhead}
        showFullPalm={showFullPalm}
        showVirtualHands={showVirtualHands}
        handSpanProfile={handSpanProfile}
        priorMode={priorMode}
        priorLambda={priorLambda}
        priorLoading={scoreCtrl.priorLoading}
        priorProgress={scoreCtrl.priorProgress}
        priorFallbackReason={scoreCtrl.priorFallbackReason}
        customModelBaseUrl={customModelBaseUrl}
        onSelectDevice={(deviceId) => playback.midiControllerRef.current?.setSelectedDeviceId(deviceId)}
        onToggleLocalSound={playback.setMidiLocalSound}
        onChangePianoTimbre={playback.handleChangePianoTimbre}
        onPreviewTimbre={playback.handlePreviewTimbre}
        onToggleCountIn={playback.handleToggleCountIn}
        onToggleLoopGap={playback.handleToggleLoopGap}
        onChangeMetronomeVolume={playback.handleChangeMetronomeVolume}
        onToggleSkipGraceNotes={waiting.handleToggleSkipGraceNotes}
        onToggleAbsoluteStrictness={waiting.handleToggleAbsoluteStrictness}
        onToggleStrictHoldDuration={waiting.handleToggleStrictHoldDuration}
        onToggleCc64Command={() => guided.setCc64CommandEnabled(!guided.cc64CommandEnabled)}
        onChangeMicroRestDurationSec={guided.setMicroRestDurationSec}
        onChangeAudiationPreviewMode={guided.setAudiationPreviewMode}
        onToggleAudiationImageryTimer={() =>
          guided.setAudiationImageryTimerEnabled(!guided.audiationImageryTimerEnabled)
        }
        onToggleOverspeedProbe={() =>
          guided.setOverspeedProbeEnabled(!guided.overspeedProbeEnabled)
        }
        onChangeScaffoldingPreference={guided.setScaffoldingPreference}
        onToggleL3SilentBeat={() =>
          guided.setL3SilentBeatEnabled(!guided.l3SilentBeatEnabled)
        }
        onToggleEhsEnabled={() => guided.setEhsEnabled(!guided.ehsEnabled)}
        onChangeEhsLookaheadPreset={guided.setEhsLookaheadPreset}
        onChangeEhsGhostOpacity={handleChangeGhostOpacity}
        onToggleEhsAutoStallFlash={() =>
          guided.setEhsAutoStallFlashEnabled(!guided.ehsAutoStallFlashEnabled)
        }
        onChangePerformanceDateKey={guided.setPerformanceDateKey}
        onToggleShowStatusBar={() => setShowStatusBar((v) => !v)}
        onToggleShowPianoOverhead={() => setShowPianoOverhead((v) => !v)}
        onToggleShowFullPalm={() => setShowFullPalm((v) => !v)}
        onToggleShowVirtualHands={() => setShowVirtualHands((v) => !v)}
        onChangeHandSpanProfile={scoreCtrl.handleProfileChange}
        onChangePriorMode={scoreCtrl.handlePriorModeChange}
        onChangePriorLambda={scoreCtrl.handlePriorLambdaChange}
        onChangeCustomModelBaseUrl={scoreCtrl.handleCustomModelBaseUrlChange}
        coachSettingsProps={coach.coachSettingsProps}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}
