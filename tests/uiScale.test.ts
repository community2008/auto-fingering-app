import { describe, expect, it } from "vitest";
import { computeUiScale } from "../src/uiScale";

describe("portrait phone proportional UI scale", () => {
  it("keeps the 390px design width at 1:1", () => {
    expect(computeUiScale(390, 844)).toBe(1);
  });

  it("scales components with the width on portrait phones", () => {
    expect(computeUiScale(360, 800)).toBeCloseTo(360 / 390, 5);
    expect(computeUiScale(360, 640)).toBeCloseTo(360 / 390, 5);
    expect(computeUiScale(430, 932)).toBeCloseTo(430 / 390, 5);
  });

  it("scales the same aspect ratio identically", () => {
    expect(computeUiScale(360, 779.3)).toBeCloseTo(computeUiScale(360, 640), 5);
    expect(computeUiScale(430, 930.7)).toBeCloseTo(computeUiScale(430, 932), 5);
  });

  it("clamps extreme phone widths", () => {
    expect(computeUiScale(280, 800)).toBe(0.8);
    expect(computeUiScale(600, 900)).toBe(1.25);
  });

  it("leaves landscape, tablets and desktop at 1:1", () => {
    expect(computeUiScale(844, 390)).toBe(1);
    expect(computeUiScale(768, 1024)).toBe(1);
    expect(computeUiScale(1024, 768)).toBe(1);
    expect(computeUiScale(1280, 800)).toBe(1);
  });
});
