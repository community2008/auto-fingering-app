import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { Capacitor } from "@capacitor/core";
import type { PlaybackEngine } from "../audio/playbackEngine";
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
  const [library, setLibrary] = useState<string[]>([]);
  // Static hosting / native shells have no `/api/scores` backend. Remember the
  // first failed probe so uploads never keep sending doomed PUT requests.
  const libraryApiUnavailableRef = useRef(Capacitor.isNativePlatform());
  const canUseLibraryApi = () => !libraryApiUnavailableRef.current;

  const refreshLibrary = async () => {
    if (!canUseLibraryApi()) return;
    try {
      const res = await fetch("/api/scores");
      if (!res.ok) {
        libraryApiUnavailableRef.current = true;
        return;
      }
      const items = (await res.json()) as { name: string }[];
      if (!Array.isArray(items)) {
        libraryApiUnavailableRef.current = true;
        return;
      }
      setLibrary(items.map((i) => i.name));
    } catch {
      libraryApiUnavailableRef.current = true;
    }
  };

  useEffect(() => {
    void refreshLibrary();
  }, []);

  const loadFile = async (file: File, saveToLibrary: boolean, preloadedBytes?: ArrayBuffer) => {
    if (!solverClientRef.current) return;
    const generation = beginScoreOpen();
    if (saveToLibrary && canUseLibraryApi()) {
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
        throw new Error("无法识别的乐谱文件，请选择 .musicxml、.xml 或 .mxl 格式的乐谱。");
      }
      const session = await loadScoreInput({ fileName: file.name, bytes });
      await openScoreSession(session, file.name, generation);
    } catch (err) {
      if (err instanceof SolverCancelledError || !isCurrent(generation)) {
        return;
      }
      store.clearScoreErrorState(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLibrarySelect = async (name: string) => {
    if (!name) return;
    try {
      const res = await fetch(`/api/scores/${encodeURIComponent(name)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const file = new File([await res.arrayBuffer()], name);
      await loadFile(file, false);
    } catch (err) {
      useStudioStore.getState().clearScoreErrorState(err instanceof Error ? err.message : String(err));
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
      useStudioStore.getState().setErrorMsg("无法识别的乐谱文件，请选择 .musicxml、.xml 或 .mxl 格式的乐谱。");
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
    const blobPart: BlobPart = output.bytes
      ? new Uint8Array(output.bytes)
      : output.text ?? renderedXml;
    const blob = new Blob([blobPart], { type: output.mimeType });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${baseName}-fingered.${output.extension}`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  return {
    library,
    handleUpload,
    handleExample,
    handleLibrarySelect,
    handleFileChange,
    handleDownload,
  };
}
