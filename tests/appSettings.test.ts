// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  APP_SETTINGS_STORAGE_KEY,
  defaultAppSettings,
  hasPromptedModelChoice,
  markModelChoicePrompted,
  readAppSettings,
  sanitizeAppSettings,
  writeAppSettings,
} from "../src/settings/appSettings";
import { DEFAULT_PRIOR_MODE, defaultStrength } from "../src/prior/types";
import { EHS_DEFAULT_GHOST_OPACITY } from "../src/guided/ehsController";

beforeEach(() => {
  localStorage.clear();
});

describe("app-level settings", () => {
  it("defaults to the dynamic backend, strength 1.0, count-in on and 0% ghost opacity (pure white)", () => {
    expect(DEFAULT_PRIOR_MODE).toBe("dynamic");
    expect(defaultStrength("dynamic")).toBe(1);
    expect(EHS_DEFAULT_GHOST_OPACITY).toBe(0);
    expect(defaultAppSettings()).toEqual({
      priorMode: "dynamic",
      priorLambda: 1,
      countInEnabled: true,
      ehsGhostOpacity: 0,
    });
    expect(readAppSettings()).toEqual(defaultAppSettings());
  });

  it("persists partial updates across reads", () => {
    writeAppSettings({ priorMode: "temporal", priorLambda: 1.25 });
    expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!)).toMatchObject({
      priorMode: "temporal",
      priorLambda: 1.25,
    });
    writeAppSettings({ countInEnabled: false, ehsGhostOpacity: 0.06 });
    expect(readAppSettings()).toEqual({
      priorMode: "temporal",
      priorLambda: 1.25,
      countInEnabled: false,
      ehsGhostOpacity: 0.06,
    });
  });

  it("sanitizes corrupt or tampered records back to safe values", () => {
    expect(sanitizeAppSettings(null)).toEqual(defaultAppSettings());
    expect(sanitizeAppSettings({ priorMode: "bogus", priorLambda: -3, countInEnabled: "yes", ehsGhostOpacity: 0.5 })).toEqual({
      priorMode: "dynamic",
      priorLambda: 1,
      countInEnabled: true,
      ehsGhostOpacity: 0,
    });
    localStorage.setItem(APP_SETTINGS_STORAGE_KEY, "{broken");
    expect(readAppSettings()).toEqual(defaultAppSettings());
  });

  it("keeps the dynamic mode when settings are written and read back", () => {
    writeAppSettings({ priorMode: "dynamic", priorLambda: 1 });
    expect(readAppSettings().priorMode).toBe("dynamic");
  });

  it("remembers that the first-launch model chooser was shown", () => {
    expect(hasPromptedModelChoice()).toBe(false);
    markModelChoicePrompted();
    expect(hasPromptedModelChoice()).toBe(true);
  });
});
