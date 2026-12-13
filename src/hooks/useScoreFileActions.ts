import { useEffect, useState, type ChangeEvent } from "react";
import type { PlaybackEngine } from "../audio/playbackEngine";
import type { MxlContainer } from "../musicxml/mxl";
import type { ExampleScore } from "../musicxml/exampleScores";
import { exportScoreOutput, loadScoreInput, type ExportFormat, type LoadedScoreSession } from "../musicxml/scoreSession";
import { useGuidedSessionStore } from "../store/useGuidedSessionStore";
import { useStudioStore } from "../store/useStudioStore";
import { SolverCancelledError, type SolverClient } from "../workers/solverClient";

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

  const refreshLibrary = async () => {
    try {
      const res = await fetch("/api/scores");
      if (!res.ok) return;
      const items = (await res.json()) as { name: string }[];
      setLibrary(items.map((i) => i.name));
    } catch {
      /* library API unavailable (e.g. static hosting/tests) */
    }
  };

  useEffect(() => {
    void refreshLibrary();
  }, []);

  const loadFile = async (file: File, saveToLibrary: boolean) => {
    if (!solverClientRef.current) return;
    const generation = beginScoreOpen();
    if (saveToLibrary) {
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
      const isMxl = file.name.toLowerCase().endsWith(".mxl");
      const session = isMxl
        ? await loadScoreInput({ fileName: file.name, bytes: await file.arrayBuffer() })
        : await loadScoreInput({ fileName: file.name, text: await file.text() });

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

  const handleUpload = (file: File) => {
    if (!/\.(musicxml|xml|mxl)$/i.test(file.name)) {
      useStudioStore.getState().setErrorMsg("请选择 .musicxml、.xml 或 .mxl 格式的乐谱。");
      return;
    }
    return loadFile(file, true);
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
