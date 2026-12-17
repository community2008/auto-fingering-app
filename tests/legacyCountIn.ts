import { APP_SETTINGS_STORAGE_KEY } from "../src/settings/appSettings";

/**
 * Legacy end-to-end playback specs were written against immediate transport
 * (no one-bar count-in). The app now defaults count-in on, so those specs
 * opt out through the persisted app setting before mounting <App />.
 */
export function disableCountInForSpec(): void {
  try {
    if (typeof localStorage === "undefined") return;
    const raw = localStorage.getItem(APP_SETTINGS_STORAGE_KEY);
    const current = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ ...current, countInEnabled: false }));
  } catch {
    // Ignore storage restrictions in non-DOM test environments.
  }
}
