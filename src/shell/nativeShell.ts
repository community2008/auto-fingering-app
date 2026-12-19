import { registerPlugin } from "@capacitor/core";
import { isNativeApp } from "../platform";

/** Result returned by a native Kuikly page when it closes. */
export interface NativePageResult {
  action?: string;
  kind?: "local" | "example";
  id?: string;
  title?: string;
  deletedIds?: string[];
  /** Online library preset chosen on the native home page (category chips). */
  section?: string;
  category?: string;
  /** Full edited settings snapshot returned by the native Settings page. */
  changes?: Record<string, unknown>;
}

/** Result of the native Android score file picker. */
export interface NativePickedFile {
  cancelled?: boolean;
  name?: string;
  mime?: string;
  size?: number;
  base64?: string;
}

interface NativeShellPlugin {
  openPage(options: {
    page: string;
    data?: Record<string, unknown>;
  }): Promise<NativePageResult>;
  pickFile(): Promise<NativePickedFile>;
  getLaunchAction(): Promise<NativePageResult>;
  returnHome(): Promise<void>;
  setHomeSummary(options: {
    localScoreCount?: number;
    onlineEnabled?: boolean;
    hasPersistenceStorage?: boolean;
    midiLabel?: string;
    status?: string;
    error?: string;
  }): Promise<void>;
}

const NativeShell = registerPlugin<NativeShellPlugin>("NativeShell");

/** Action passed by the Kotlin launcher Home when this WebView activity was opened. */
export async function getNativeLaunchAction(): Promise<NativePageResult | null> {
  if (!isNativeApp()) return null;
  try {
    const result = await NativeShell.getLaunchAction();
    return result && typeof result.action === "string" ? result : null;
  } catch {
    return null;
  }
}

/** Destroy the WebView workspace and land on a fresh Kotlin Home. */
export function returnToNativeHome(): Promise<void> {
  if (!isNativeApp()) return Promise.resolve();
  return NativeShell.returnHome().catch(() => undefined);
}

/** Keep the standalone launcher Home's lightweight shelf summary in sync. */
export function updateNativeHomeSummary(options: {
  localScoreCount: number;
  onlineEnabled: boolean;
  hasPersistenceStorage: boolean;
  midiLabel: string;
  status?: string;
  error?: string;
}): Promise<void> {
  if (!isNativeApp()) return Promise.resolve();
  return NativeShell.setHomeSummary(options).catch(() => undefined);
}

/**
 * Opens a non-core WebUI page that has been refactored into a native Kuikly
 * page (e.g. "OfflineLibrary"). The call resolves when the native page closes,
 * carrying the action the user picked there so the WebView can continue the
 * flow (open a score, export, open the online library, ...).
 *
 * Returns null outside the packaged Android app; callers then fall back to the
 * regular React page.
 */
export function openNativeShellPage(
  page: string,
  data: Record<string, unknown> = {},
): Promise<NativePageResult | null> {
  if (!isNativeApp()) return Promise.resolve(null);
  return NativeShell.openPage({ page, data }).catch(() => null);
}

/**
 * Opens the Android document picker for score files and returns the chosen
 * bytes as base64 (used when "导入乐谱" is tapped on a native Kuikly page).
 * Returns null outside the packaged app or on failure.
 */
export async function pickNativeScoreFile(): Promise<File | null> {
  if (!isNativeApp()) return null;
  try {
    const result = await NativeShell.pickFile();
    if (!result || result.cancelled || !result.base64) return null;
    const binary = atob(result.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const name = result.name || "score.musicxml";
    const type = result.mime || "application/octet-stream";
    return new File([bytes], name, { type });
  } catch {
    return null;
  }
}
