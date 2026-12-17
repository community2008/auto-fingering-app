import { useEffect, useRef, useState, type ChangeEvent } from "react";
import type { PlaybackEngine } from "../audio/playbackEngine";
import type { LibraryOption, LibraryScore } from "../../shared/scoreLibrary";
import { downloadLibraryScore, libraryRequest, onlineLibraryAvailable } from "../library/libraryClient";
import { exportFile } from "../library/fileExport";
import {
  LOCAL_LIBRARY_EVENT,
  deleteLocalScore,
  getLocalScore,
  listLocalScores,
  saveLocalScore,
  type LocalScoreMeta,
} from "../library/localScoreStore";
import { isMidiBytes, midiToMusicXml } from "../musicxml/midiFileImport";
import { isNativeApp } from "../platform";
import type { MxlContainer } from "../musicxml/mxl";
import type { ExampleScore } from "../musicxml/exampleScores";
import { exportScoreOutput, loadScoreInput, type ExportFormat, type LoadedScoreSession } from "../musicxml/scoreSession";
import { useGuidedSessionStore } from "../store/useGuidedSessionStore";
import { useStudioStore } from "../store/useStudioStore";
import { SolverCancelledError, type SolverClient } from "../workers/solverClient";

/**
 * Content-based score detection.
 *
 * Android's file picker (Capacitor WebChromeClient) resolves the `accept`
 * extensions through MimeTypeMap, which has no mapping for "musicxml"/"mxl",
 * and content providers frequently return display names without extensions.
 * So the extension alone is not a reliable gate — sniff the bytes instead.
 */
function looksLikeScoreFile(bytes: Uint8Array): boolean {
  if (isMidiBytes(bytes)) return true; // .mid / .midi follow-along import
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b &&
      (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)) {
    return true; // zip container (.mxl)
  }
  const head = new TextDecoder("utf-8")
    .decode(bytes.subarray(0, 1024))
    .replace(/^\uFEFF/, "")
    .trimStart();
  return (
    head.startsWith("<?xml") ||
    head.startsWith("<score-partwise") ||
    head.startsWith("<score-timewise") ||
    head.includes("<score-partwise")
  );
}

/** Read a File as bytes, tolerating test doubles / jsdom that only expose text(). */
async function fileBytes(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
  return new TextEncoder().encode(await file.text()).buffer as ArrayBuffer;
}

export interface UseScoreFileActionsOptions {
  solverClientRef: React.RefObject<SolverClient | null>;
  playbackEngineRef: React.RefObject<PlaybackEngine | null>;
  beginScoreOpen: () => number;
  isCurrent: (generation: number) => boolean;
  openScoreSession: (session: LoadedScoreSession, name: string, generation: number) => Promise<void>;
  renderedXml: string | null;
  fileName: string;
  exportFormat: ExportFormat;
  mxlContainer: MxlContainer | undefined;
}

export function useScoreFileActions({
  solverClientRef,
  playbackEngineRef,
  beginScoreOpen,
  isCurrent,
  openScoreSession,
  renderedXml,
  fileName,
  exportFormat,
  mxlContainer,
}: UseScoreFileActionsOptions) {
  const [library, setLibrary] = useState<LibraryOption[]>([]);
  // Scores downloaded from the online library are kept in the on-device shelf
  // so they stay available offline and can be re-exported later.
  const [localLibrary, setLocalLibrary] = useState<LocalScoreMeta[]>([]);
  // Remember the probe result: "v2" is the Cloudflare/R2 library (POST + metadata),
  // "legacy" is the old name-based local library, "none" disables all library requests.
  // Native shells without a configured hosted API origin disable library requests.
  const libraryApiModeRef = useRef<"unknown" | "v2" | "legacy" | "none">(
    onlineLibraryAvailable() ? "unknown" : "none",
  );

  const refreshLibrary = async () => {
    if (libraryApiModeRef.current === "none") return;
    try {
      const res = await libraryRequest("/api/scores?limit=200");
      if (!res.ok) {
        libraryApiModeRef.current = "none";
        setLibrary([]);
        return;
      }
      const data = (await res.json()) as unknown;
      if (Array.isArray(data)) {
        libraryApiModeRef.current = "legacy";
        setLibrary(
          (data as { name: string }[])
            .filter((item) => typeof item?.name === "string")
            .map((item) => ({ id: item.name, label: item.name, fileName: item.name })),
        );
        return;
      }
      if (data && typeof data === "object" && (data as { version?: number }).version === 2) {
        const items = (data as { items?: LibraryScore[] }).items;
        if (!Array.isArray(items)) {
          libraryApiModeRef.current = "none";
          setLibrary([]);
          return;
        }
        libraryApiModeRef.current = "v2";
        setLibrary(items.map((score) => ({ id: score.id, label: score.title, fileName: score.fileName })));
        return;
      }
      libraryApiModeRef.current = "none";
      setLibrary([]);
    } catch {
      libraryApiModeRef.current = "none";
    }
  };

  const refreshLocalLibrary = async () => {
    try {
      setLocalLibrary(await listLocalScores());
    } catch {
      setLocalLibrary([]);
    }
  };

  useEffect(() => {
    void refreshLibrary();
    void refreshLocalLibrary();
    const onLocalChanged = () => {
      void refreshLocalLibrary();
    };
    window.addEventListener(LOCAL_LIBRARY_EVENT, onLocalChanged);
    return () => window.removeEventListener(LOCAL_LIBRARY_EVENT, onLocalChanged);
  }, []);

  /** Best-effort: persist a downloaded score into the app's local score shelf. */
  const rememberDownloadedScore = async (
    score: { id: string; title: string; composer?: string; section?: LibraryScore["section"]; category?: LibraryScore["category"] },
    file: File,
  ) => {
    try {
      await saveLocalScore({
        remoteId: score.id,
        title: score.title,
        composer: score.composer ?? "",
        section: score.section,
        category: score.category,
        source: "online",
        file,
      });
    } catch {
      // Local archiving is best-effort; opening the score still works.
    }
  };

  const loadFile = async (file: File, saveToLibrary: boolean, preloadedBytes?: ArrayBuffer) => {
    if (!solverClientRef.current) return;
    const generation = beginScoreOpen();
    // Only the legacy name-based library auto-saves local imports. Public uploads go
    // through the library dialog so the user can pick a section and category first.
    if (saveToLibrary && libraryApiModeRef.current === "legacy") {
      void fetch(`/api/scores/${encodeURIComponent(file.name)}`, { method: "PUT", body: file })
        .then(() => refreshLibrary())
        .catch(() => undefined);
    }

    playbackEngineRef.current?.stop();
    useGuidedSessionStore.getState().endSession();
    const store = useStudioStore.getState();
    store.setErrorMsg(null);
    store.setStatus("正在解析 MusicXML...");

    try {
      // Always hand over the raw bytes: loadScoreInput detects .mxl (zip)
      // by its magic bytes, so Android content:// URIs whose display name has
      // no usable extension still import correctly.
      const bytes = preloadedBytes ?? await fileBytes(file);
      if (!looksLikeScoreFile(new Uint8Array(bytes))) {
        throw new Error("无法识别的乐谱文件，请选择 .musicxml、.xml、.mxl 或 .mid 格式的文件。");
      }
      // MIDI files are converted to MusicXML in memory, then follow the exact
      // same render/solve/follow-along path as any other imported score.
      const session = isMidiBytes(new Uint8Array(bytes))
        ? await loadScoreInput({ fileName: `${file.name.replace(/\.(mid|midi)$/i, "")}.musicxml`, text: midiToMusicXml(bytes, file.name) })
        : await loadScoreInput({ fileName: file.name, bytes });
      await openScoreSession(session, file.name, generation);
    } catch (err) {
      if (err instanceof SolverCancelledError || !isCurrent(generation)) {
        return;
      }
      store.clearScoreErrorState(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLibrarySelect = async (id: string, fileName?: string) => {
    if (!id) return;
    try {
      if (libraryApiModeRef.current === "legacy") {
        const res = await fetch(`/api/scores/${encodeURIComponent(id)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const file = new File([await res.arrayBuffer()], id);
        await loadFile(file, false);
        return;
      }
      const file = await downloadLibraryScore({ id, fileName: fileName || `${id}.musicxml` });
      const option = library.find((entry) => entry.id === id);
      await rememberDownloadedScore(
        { id, title: option?.label ?? fileName ?? id, section: undefined, category: undefined },
        file,
      );
      await loadFile(file, false);
    } catch (err) {
      useStudioStore.getState().clearScoreErrorState(err instanceof Error ? err.message : String(err));
    }
  };

  const openLibraryScore = async (score: LibraryScore) => {
    try {
      const file = await downloadLibraryScore(score);
      await rememberDownloadedScore(score, file);
      await loadFile(file, false);
    } catch (err) {
      useStudioStore.getState().clearScoreErrorState(err instanceof Error ? err.message : String(err));
    }
  };

  const openLocalScore = async (id: string) => {
    if (!id) return;
    try {
      const record = await getLocalScore(id);
      if (!record) {
        await refreshLocalLibrary();
        throw new Error("本机乐谱不存在或已被移除");
      }
      const file = new File([record.bytes], record.fileName || `${record.title}.musicxml`);
      await loadFile(file, false);
    } catch (err) {
      useStudioStore.getState().clearScoreErrorState(err instanceof Error ? err.message : String(err));
    }
  };

  const removeLocalScore = async (id: string) => {
    if (!id) return;
    try {
      await deleteLocalScore(id);
      await refreshLocalLibrary();
    } catch (err) {
      useStudioStore.getState().setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const exportLocalScore = async (id: string) => {
    if (!id) return;
    try {
      const record = await getLocalScore(id);
      if (!record) {
        await refreshLocalLibrary();
        throw new Error("本机乐谱不存在或已被移除");
      }
      await exportFile({
        fileName: record.fileName || `${record.title}.musicxml`,
        mimeType:
          record.format === "mxl"
            ? "application/vnd.recordare.musicxml"
            : "application/vnd.recordare.musicxml+xml;charset=utf-8",
        bytes: new Uint8Array(record.bytes),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isNativeApp() && typeof window.alert === "function") window.alert(`导出失败：${message}`);
      else throw err;
    }
  };

  const handleUpload = async (file: File) => {
    // Android's picker may hand over a display name with no usable extension
    // (e.g. "1234") or a generic MIME type, so the extension cannot gate the
    // import. Sniff the content up front: invalid files get a friendly error
    // without ever reaching the library PUT, valid MusicXML imports regardless
    // of its name or declared MIME type.
    const bytes = await fileBytes(file);
    if (!looksLikeScoreFile(new Uint8Array(bytes))) {
      useStudioStore.getState().setErrorMsg("无法识别的乐谱文件，请选择 .musicxml、.xml、.mxl 或 .mid 格式的文件。");
      return;
    }
    return loadFile(file, true, bytes);
  };

  const handleExample = ({ title, xml }: ExampleScore) => {
    // Give the built-in studies short titles on the printed score, too.
    const score = xml.replace(/<work-title>.*?<\/work-title>/, `<work-title>${title}</work-title>`);
    return loadFile(new File([score], `${title}.musicxml`, { type: "application/xml" }), false);
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) await handleUpload(file);
  };

  const handleDownload = async () => {
    if (!renderedXml) return;
    const baseName = fileName.replace(/\.(musicxml|xml|mxl)$/i, "") || "score";
    const output = await exportScoreOutput(renderedXml, exportFormat, mxlContainer);
    const bytes = output.bytes
      ? new Uint8Array(output.bytes)
      : new TextEncoder().encode(output.text ?? renderedXml);
    try {
      await exportFile({
        fileName: `${baseName}-fingered.${output.extension}`,
        mimeType: output.mimeType,
        bytes,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isNativeApp() && typeof window.alert === "function") window.alert(`导出失败：${message}`);
      else throw err;
    }
  };

  return {
    library,
    localLibrary,
    handleUpload,
    handleExample,
    handleLibrarySelect,
    openLibraryScore,
    openLocalScore,
    removeLocalScore,
    exportLocalScore,
    refreshLibrary,
    refreshLocalLibrary,
    handleFileChange,
    handleDownload,
  };
}
