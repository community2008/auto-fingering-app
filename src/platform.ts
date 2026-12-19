import { Capacitor } from "@capacitor/core";

/** True inside the packaged Android/iOS Capacitor shell, false in regular browsers. */
export function isNativeApp(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}
