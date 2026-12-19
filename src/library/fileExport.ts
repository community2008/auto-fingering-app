import { Capacitor } from "@capacitor/core";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import { bytesToBase64 } from "./base64";

export { bytesToBase64 } from "./base64";

/**
 * Export a generated file.
 * - Browser: regular <a download>.
 * - Capacitor (Android/iOS): write into the app cache and open the system share
 *   sheet, so the user can save it to Files/Downloads or send it to another app.
 */
export interface ExportFileInput {
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
}

export type ExportFileOutcome = "downloaded" | "shared";

export function sanitizeExportFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 120);
  return cleaned || "score.musicxml";
}

function downloadInBrowser(fileName: string, mimeType: string, bytes: Uint8Array): void {
  const blob = new Blob([new Uint8Array(bytes)], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export async function exportFile(input: ExportFileInput): Promise<ExportFileOutcome> {
  const fileName = sanitizeExportFileName(input.fileName);
  if (!Capacitor.isNativePlatform()) {
    downloadInBrowser(fileName, input.mimeType, input.bytes);
    return "downloaded";
  }
  const path = `exports/${fileName}`;
  await Filesystem.writeFile({
    path,
    data: bytesToBase64(input.bytes),
    directory: Directory.Cache,
    recursive: true,
  });
  const { uri } = await Filesystem.getUri({ path, directory: Directory.Cache });
  await Share.share({
    title: fileName,
    dialogTitle: "导出乐谱",
    files: [uri],
  });
  return "shared";
}
