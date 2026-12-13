import { expect, it } from "vitest";
import { contactBadges } from "../src/components/PianoHands";
import { computeDualHandPostureFrameAtTime } from "../src/components/handPostureModel";
import { HandSurface, tile } from "../src/components/handSurface";
import { Rig } from "../src/physics/piano";
import { HandTrack, PianoMotion } from "../src/physics/trajectory";
import { PIANO_MM_TO_PX } from "../src/solver/handKinematics";

// SVG metadata exists even for an occluded joint. Capture the actual
// strokes in the canvas layer, in coordinates relative to the piano.
function visibleJoints(rig: Rig, skin: boolean, zoom: number) {
  const strokes: { x: number; y: number; angle: number }[] = [];
  let x = 0, y = 0, angle = 0;
  const ctx = {
    canvas: {},
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    createLinearGradient: () => ({ addColorStop() {} }),
    globalAlpha: 1,
    translate(dx: number, dy: number) {
      x = dx + tile.left + rig.wrist.x;
      y = dy + tile.top + rig.wrist.y;
    },
    rotate(radians: number) {
      angle = radians;
    },
    stroke() {
      if (this.globalAlpha > 0) strokes.push({ x, y, angle });
    },
  };
  const canvas = new Proxy(ctx, { get: (obj, prop) => Reflect.get(obj, prop) ?? (() => {}) });
  new HandSurface(canvas as unknown as CanvasRenderingContext2D, zoom).draw(rig, skin);
  return rig.fingers.map((d) =>
    d.points.slice(d.finger === 1 ? 1 : 0, 3).filter((p) =>
      strokes.some((at) =>
        Math.hypot(at.x - p.x, at.y - p.y) < 0.01 &&
        Math.abs(at.angle - Math.atan2(d.lateral.y, d.lateral.x)) < 1e-6
      )
    ).length
  );
}

it.each(["RH", "LH"] as const)("shows thumb MCP/IP and four MCP/PIP/DIP chains on a turned %s", (side) => {
  const rig = new Rig(side, "M");
  Object.assign(rig.wrist, { x: 390, y: 215, z: 40 });
  rig.yaw.q = rig.dir * 0.28;
  rig.pitch.q = -0.17;
  rig.fingers[0].joints[0].q = -0.96;
  rig.forward();
  expect(visibleJoints(rig, false, 1)).toEqual([2, 3, 3, 3, 3]);
  expect(visibleJoints(rig, true, 2)).toEqual([2, 3, 3, 3, 3]);
});

it("occludes the thumb folds when it passes underneath the hand", () => {
  const rig = new Rig("RH", "M");
  rig.fingers[0].joints[1].q = 0.45;
  rig.forward();
  expect(visibleJoints(rig, true, 1)).toEqual([0, 3, 3, 3, 3]);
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
