import { useEffect, useRef } from "react";
import { App as CapacitorApp } from "@capacitor/app";

export interface AndroidBackState {
  /** A score is currently open (workspace view). */
  hasScore: boolean;
  /** Any floating panel / popover is open. */
  hasOverlay: boolean;
  /** Focused reading mode is active. */
  readingOnly: boolean;
  /** Close the top-most overlay/panel. */
  dismissOverlay: () => void;
  /** Exit focused reading mode. */
  exitReading: () => void;
  /** Close the score and return to the welcome/library home. */
  goHome: () => void;
}

/**
 * Android hardware back button handling for the fullscreen Capacitor build.
 *
 * Precedence (top-most layer first):
 *   1. an open overlay/popover -> dismiss it
 *   2. focused reading mode    -> leave reading mode
 *   3. an open score           -> close it and return to the library home
 *   4. already at home         -> let the OS exit the app
 *
 * On the web (non-native), this is a no-op.
 */
export function useAndroidBack(state: AndroidBackState) {
  const latest = useRef(state);
  latest.current = state;

  useEffect(() => {
    let remove: (() => void) | undefined;
    let cancelled = false;

    (async () => {
      try {
        const handle = await CapacitorApp.addListener("backButton", () => {
          const s = latest.current;
          if (s.hasOverlay) {
            s.dismissOverlay();
            return;
          }
          if (s.readingOnly) {
            s.exitReading();
            return;
          }
          if (s.hasScore) {
            s.goHome();
            return;
          }
          // At home: exit the app. exitApp is a no-op on web.
          void CapacitorApp.exitApp().catch(() => undefined);
        });
        if (cancelled) { handle.remove(); return; }
        remove = () => handle.remove();
      } catch {
        // Plugin unavailable (browser): ignore.
      }
    })();

    return () => { cancelled = true; remove?.(); };
  }, []);
}
