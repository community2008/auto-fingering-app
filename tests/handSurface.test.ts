import { expect, it, vi } from "vitest";
import { contactBadges } from "../src/components/PianoHands";
import { computeDualHandPostureFrameAtTime } from "../src/components/handPostureModel";
import { HandSurface, tile } from "../src/components/handSurface";
import { Rig } from "../src/physics/piano";
import { HandTrack, PianoMotion } from "../src/physics/trajectory";
import { PIANO_MM_TO_PX, PIANO_SVG_H } from "../src/solver/handKinematics";

// Read the generated pixels independently of the SVG joint metadata.
// Only the nails are painted on top of the depth-shaded surface.
function canvasAt(zoom: number) {
  const canvas = { width: 0, height: 0 };
  let pixels: Uint8ClampedArray;
  const stroke = vi.fn();
  const nails: number[] = [];
  const ctx = {
    canvas,
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData(image: ImageData) {
      pixels = image.data;
      nails.length = 0;
    },
    createLinearGradient: () => ({ addColorStop() {} }),
    globalAlpha: 1,
    stroke,
    fill() {
      nails.push(this.globalAlpha);
    },
  };
  const mock = new Proxy(ctx, { get: (obj, prop) => Reflect.get(obj, prop) ?? (() => {}) });
  const surface = new HandSurface(mock as unknown as CanvasRenderingContext2D, zoom);
  return (rig: Rig, skin: boolean) => {
    surface.draw(rig, skin);
    function alphaAt({ x, y }: { x: number; y: number }) {
      const col = Math.round((x - rig.wrist.x - tile.left) * zoom);
      const row = Math.round((y - rig.wrist.y - tile.top) * zoom);
      return pixels[4 * (row * canvas.width + col) + 3];
    }
    return { alphaAt, stroke, nails };
  };
}

it.each(["RH", "LH"] as const)("joins the %s phalanges without painting lines across the joints", (side) => {
  const rig = new Rig(side, "M");
  Object.assign(rig.wrist, { x: 390, y: 215, z: 40 });
  rig.yaw.q = rig.dir * 0.28;
  rig.pitch.q = -0.17;
  rig.fingers[0].joints[0].q = -0.96;
  rig.forward();
  for (const zoom of [1, 2]) {
    const { alphaAt, stroke, nails } = canvasAt(zoom)(rig, zoom === 2);
    expect(stroke).not.toHaveBeenCalled();
    for (const digit of rig.fingers) {
      for (const p of digit.points) expect(alphaAt(p)).toBeGreaterThan(230);
    }
    const a = rig.fingers[1].points[2];
    const b = rig.fingers[2].points[2];
    expect(alphaAt({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })).toBe(0);
    expect(nails).toHaveLength(5);
  }
});

it("keeps the knuckles connected when the middle finger curls away from its old tip", () => {
  const rig = new Rig("RH", "M");
  const render = canvasAt(1);
  rig.forward();
  const middle = rig.fingers[2];
  const previous = { ...middle.tip };
  expect(render(rig, false).alphaAt(previous)).toBe(255);
  middle.joints[2].q = 1;
  middle.joints[3].q = 0.65;
  rig.forward();
  const { alphaAt } = render(rig, false);
  expect(alphaAt(previous)).toBe(0);
  for (const joint of middle.points) expect(alphaAt(joint)).toBe(255);
});

it("hides a tucked thumbnail and clears the old silhouette on the next frame", () => {
  const rig = new Rig("RH", "M");
  const thumb = rig.fingers[0];
  const render = canvasAt(1);
  thumb.joints[0].q = -0.96;
  rig.forward();
  const previous = { ...thumb.tip };
  expect(render(rig, true).alphaAt(previous)).toBe(255);
  thumb.joints[0].q = 0;
  thumb.joints[1].q = 0.45;
  rig.forward();
  const { alphaAt, nails } = render(rig, true);
  expect(alphaAt(previous)).toBe(0);
  expect(alphaAt(thumb.tip)).toBe(255);
  expect(nails).toHaveLength(4);
});

it("fades the wrist smoothly before the lower edge of the keyboard preview", () => {
  const rig = new Rig("RH", "M");
  Object.assign(rig.wrist, { x: 390, y: 215, z: 40 });
  rig.forward();
  const { alphaAt } = canvasAt(2)(rig, false);
  const bottom = PIANO_SVG_H / PIANO_MM_TO_PX;
  const opacity = (offset: number) => alphaAt({ x: rig.wrist.x, y: bottom - offset });
  expect(opacity(60)).toBe(255);
  expect(opacity(30)).toBeGreaterThan(opacity(15));
  expect(opacity(30)).toBeLessThan(255);
  expect(opacity(15)).toBeGreaterThan(0);
  expect(opacity(0)).toBe(0);
});

it.each([60, 61])("places a finger number clear of the distal joint on MIDI %i", (midi) => {
  const motion = new PianoMotion({
    RH: new HandTrack([{ midi, finger: 3, start: 0, end: 1 }], "RH", 1),
    LH: new HandTrack([], "LH", 1),
  }, "M");
  const world = motion.at(0.2);
  const frame = computeDualHandPostureFrameAtTime(null, 0.2);
  frame.rh.contacts = [
    { finger: 3, targetMidi: midi, isHeld: true, isRepairedAnchor: false, isBlack: midi === 61 },
  ];
  const [badge] = contactBadges(frame, world, motion.check(0.2, world).invalidHands);
  const finger = world.hands.RH.fingers[2];
  expect(badge.anchorY).toBeCloseTo(finger.tip.y * PIANO_MM_TO_PX);
  expect(badge.y + 10).toBeLessThan(finger.points[2].y * PIANO_MM_TO_PX);
});
