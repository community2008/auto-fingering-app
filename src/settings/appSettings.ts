import type { EhsGhostOpacity } from "../guided/ehsController";
import { EHS_DEFAULT_GHOST_OPACITY } from "../guided/ehsController";
import type { PriorMode } from "../prior/types";
import { DEFAULT_PRIOR_MODE, defaultStrength } from "../prior/types";

/**
 * App-level settings that survive every launch (stored on the device, not tied
 * to a single score). Opening or restoring a score must not overwrite them.
 *
 * Defaults:
 * - fingering style model: `dynamic` (offline pianoplayer-style optimiser)
 * - influence strength: default strength of the selected model
 * - one-bar count-in: enabled
 * - passed-note ghost opacity: 0% (pure white / no afterimage)
 */
export const APP_SETTINGS_STORAGE_KEY = "auto-fingering:app-settings:v1";
/** First-launch prompt that lets the user pick a fingering model. */
export const MODEL_CHOICE_PROMPTED_STORAGE_KEY = "auto-fingering:model-choice-prompted:v1";

export interface AppSettings {
  priorMode: PriorMode;
  priorLambda: number;
  countInEnabled: boolean;
  ehsGhostOpacity: EhsGhostOpacity;
}

const PRIOR_MODES: readonly PriorMode[] = [
  "local-service",
  "sequence",
  "temporal",
  "model-assist",
  "dynamic",
];
const MAX_PRIOR_LAMBDA = 50;

export function defaultAppSettings(): AppSettings {
  return {
    priorMode: DEFAULT_PRIOR_MODE,
    priorLambda: defaultStrength(DEFAULT_PRIOR_MODE),
    countInEnabled: true,
    ehsGhostOpacity: EHS_DEFAULT_GHOST_OPACITY,
  };
}

export function sanitizeAppSettings(value: unknown): AppSettings {
  const base = defaultAppSettings();
  if (!value || typeof value !== "object") return base;
  const raw = value as Record<string, unknown>;
  const priorMode = PRIOR_MODES.includes(raw.priorMode as PriorMode)
    ? (raw.priorMode as PriorMode)
    : base.priorMode;
  const lambda = raw.priorLambda;
  const priorLambda =
    typeof lambda === "number" && Number.isFinite(lambda) && lambda >= 0
      ? Math.min(MAX_PRIOR_LAMBDA, lambda)
      : defaultStrength(priorMode);
  const countInEnabled =
    typeof raw.countInEnabled === "boolean" ? raw.countInEnabled : base.countInEnabled;
  const ehsGhostOpacity: EhsGhostOpacity = raw.ehsGhostOpacity === 0.06 ? 0.06 : 0;
  return { priorMode, priorLambda, countInEnabled, ehsGhostOpacity };
}

export function readAppSettings(): AppSettings {
  try {
    const text = globalThis.localStorage?.getItem(APP_SETTINGS_STORAGE_KEY);
    if (!text) return defaultAppSettings();
    return sanitizeAppSettings(JSON.parse(text));
  } catch {
    return defaultAppSettings();
  }
}

export function writeAppSettings(patch: Partial<AppSettings>): AppSettings {
  const next = sanitizeAppSettings({ ...readAppSettings(), ...patch });
  try {
    globalThis.localStorage?.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable (private mode / quota): keep the in-memory values for this session.
  }
  return next;
}

/** Whether the first-launch fingering model chooser has already been shown. */
export function hasPromptedModelChoice(): boolean {
  try {
    return globalThis.localStorage?.getItem(MODEL_CHOICE_PROMPTED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function markModelChoicePrompted(): void {
  try {
    globalThis.localStorage?.setItem(MODEL_CHOICE_PROMPTED_STORAGE_KEY, "1");
  } catch {
    // Storage unavailable: the prompt may reappear next launch, which is harmless.
  }
}
