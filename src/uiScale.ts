const PORTRAIT_BASE_WIDTH = 390;
const MIN_SCALE = 0.8;
const MAX_SCALE = 1.25;

/**
 * The phone UI is laid out for a 390px-wide portrait canvas. Phones with the
 * same aspect ratio but a different resolution are scaled proportionally
 * (360px wide → 360/390, 430px wide → 430/390), so every component shrinks or
 * grows with the screen instead of keeping fixed pixel sizes. Tablets,
 * desktop layouts and landscape keep the 1:1 scale.
 */
export function computeUiScale(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 1;
  const portraitPhone = width <= 767 && width <= height;
  if (!portraitPhone) return 1;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, width / PORTRAIT_BASE_WIDTH));
}

export function applyUiScale(
  width: number = window.innerWidth,
  height: number = window.innerHeight,
) {
  const scale = computeUiScale(width, height);
  const root = document.documentElement;
  if (Math.abs(scale - 1) < 0.005) {
    root.style.removeProperty("--ui-scale");
  } else {
    root.style.setProperty("--ui-scale", scale.toFixed(4));
  }
  return scale;
}

export function installUiScale() {
  applyUiScale();
  const update = () => applyUiScale();
  window.addEventListener("resize", update);
  window.addEventListener("orientationchange", update);
  return () => {
    window.removeEventListener("resize", update);
    window.removeEventListener("orientationchange", update);
  };
}
