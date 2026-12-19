import { App as CapacitorApp } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { isNativeApp } from "../platform";
import { completeNativeLibraryLogin, type NativeLoginResult } from "./libraryClient";

/**
 * Listens for the OAuth deep link (autofingering://auth/callback) while the app is
 * running and for the launch URL when the system browser cold-starts the app.
 * Returns a disposer, or a no-op outside the native shell.
 */
export async function installNativeAuthListener(
  onResult: (result: NativeLoginResult) => void,
): Promise<() => void> {
  if (!isNativeApp()) return () => {};

  const handleUrl = (url?: string | null) => {
    if (!url) return;
    const result = completeNativeLibraryLogin(url);
    if (!result) return;
    void Browser.close().catch(() => undefined);
    onResult(result);
  };

  const listener = await CapacitorApp.addListener("appUrlOpen", (event) => handleUrl(event.url));
  try {
    const launch = await CapacitorApp.getLaunchUrl();
    if (launch?.url) handleUrl(launch.url);
  } catch {
    // No launch URL (normal cold start).
  }
  return () => {
    void listener.remove().catch(() => undefined);
  };
}
