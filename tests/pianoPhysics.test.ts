import { describe, expect, it } from "vitest";
import type { Finger, SpanPreset } from "../src/domain/types";
import { STEP, distance, PianoWorld, Rig, travel } from "../src/physics/piano";
import { HandTrack, PianoMotion, type Stroke } from "../src/physics/trajectory";
import { SPAN_PRESET_SCALE } from "../src/solver/keyboard";

function note(midi: number, finger: Finger, start = 0, end = 0.5): Stroke {
  return { midi, finger, start, end };
}
function motion(rh: Stroke[], lh: Stroke[] = [], preset: SpanPreset = "M") {
  const scale = SPAN_PRESET_SCALE[preset];
  return new PianoMotion(
    { RH: new HandTrack(rh, "RH", scale), LH: new HandTrack(lh, "LH", scale) },
    preset
  );
}

describe("articulated piano simulation", () => {
  it.each(["RH", "LH"] as const)("clears the idle fingers without moving held contacts on the %s", hand => {
    for (const chord of [
      [note(63, 1), note(71, 2)],
      [note(64, 1), note(69, 3), note(70, 5)],
    ]) {
      const notes = hand === "RH" ? chord : chord.map(n => ({ ...n, midi: 124 - n.midi }));
      const play = hand === "RH" ? motion(notes, [], "L") : motion([], notes, "L");
      const track = play.tracks[hand];
      const initial = structuredClone(track.goal(0.2));
      for (const t of [0.04, 0.2, 0.36]) {
        const target = play.goals(t)[hand];
        const world = play.at(t);
        for (const n of notes) {
          expect(target.tips[n.finger]).toEqual(initial.tips[n.finger]);
          expect(world.contacts.some(c => c.hand === hand && c.finger === n.finger &&
            c.tip && c.midi === n.midi && c.force > 0.01)).toBe(true);
        }
        expect(world.maxOverlap).toBeLessThanOrEqual(5);
        expect(play.check(t, world).invalidHands.size).toBe(0);
      }
      expect(track.goal(0.2)).toEqual(initial);
    }
  });

  it("keeps idle fingers in order when clearing a close three-note grip", () => {
    for (const [preset, chord] of [
      ["S", [note(60, 1), note(61, 4), note(64, 5)]],
      ["M", [note(62, 1), note(63, 3), note(69, 5)]],
      ["L", [note(65, 1), note(66, 3), note(68, 5)]],
    ] as const) {
      const play = motion([...chord], [], preset);
      for (const time of [0.04, 0.18]) {
        const result = play.check(time, play.at(time));
        expect(result.overlap).toBeLessThanOrEqual(5);
        expect(result.missing).toHaveLength(0);
        expect(result.extra).toHaveLength(0);
      }
    }
  });

  it("freezes a real contact before the finger lifts for a fast repeat, without retiming playback", () => {
    const play = motion([note(60, 1, 0.3, 0.38), note(60, 1, 0.38, 0.6)]);
    const release = play.at(0.34).keys[39].depth;
    expect(play.check(0.34, play.at(0.34)).missing).toHaveLength(1);
    const still = play.practiceFrame(0.3, 0.08);
    expect(still.time).toBeGreaterThanOrEqual(0.3);
    expect(still.time).toBeLessThan(0.34);
    expect(still.check.invalidHands.size).toBe(0);
    expect(still.world.keys[39].depth).toBeGreaterThanOrEqual(0.6 * travel(false));
    expect(play.at(0.34).keys[39].depth).toBeCloseTo(release, 8);
    expect(play.practiceFrame(0.3, 0.08).time).toBe(still.time);
  });

  it("keeps the reference frame when the grip is stable or the roll is ambiguous", () => {
    const held = motion([note(60, 1, 0.1, 0.5)]);
    expect(held.practiceFrame(0.1, 0.4).time).toBeCloseTo(0.14);
    const roll = motion([note(60, 1, 0, 0.2), { ...note(76, 5, 0.2, 0.6), ambiguous: true }]);
    const still = roll.practiceFrame(0.2, 0.4);
    expect(still.time).toBeCloseTo(0.24);
    expect(still.check.unorderedHands).toEqual(new Set(["RH"]));
    expect(still.check.hiddenHands).toEqual(new Set(["RH"]));
  });

  it.each(["S", "M", "L"] as const)(
    "keeps the middle phalanx open and the striking pad nearly vertical (%s)",
    (preset) => {
      for (const midi of [60, 61]) {
        const play = motion([note(midi, 3)], [note(100 - midi, 3)], preset);
        const world = play.at(0.2);
        expect(play.check(0.2, world).invalidHands.size).toBe(0);
        for (const rig of Object.values(world.hands)) {
          const middle = rig.fingers[2];
          const [, pip, dip, tip] = middle.points;
          expect(pip.y - dip.y).toBeGreaterThan(middle.pad);
          expect(Math.abs(tip.y - dip.y)).toBeLessThan(middle.pad);
          for (const digit of rig.fingers) {
            if (digit !== middle) expect(digit.tip.y).toBeLessThan(digit.points[2].y);
          }
        }
      }
    }
  );

  it("moves the thumb in with the wrist past an index finger on a white key", () => {
    const play = motion([note(83, 2, 0, 0.4), note(82, 1, 0.4, 0.8), note(86, 3, 0.4, 0.8)], [], "S");
    for (const t of [0.44, 0.52, 0.65]) {
      const w = play.at(t);
      expect(play.check(t, w).invalidHands.size).toBe(0);
    }
  });

  it.each(["S", "M", "L"] as const)(
    "keeps the raised ring finger clear of the outgoing middle finger during a shift (%s)",
    (preset) => {
      const play = motion([], [note(51, 3, 0, 0.4), note(58, 1, 0.4, 1)], preset);
      for (let tick = 140; tick <= 215; tick++) {
        const w = play.at(tick * STEP);
        expect(w.maxOverlap).toBeLessThanOrEqual(5);
        const [, , middle, ring] = w.hands.LH.fingers;
        expect(ring.tip.x).toBeLessThan(middle.tip.x);
      }
      expect(play.check(0.45, play.at(0.45)).invalidHands.size).toBe(0);
    }
  );

  it.each([
    {
      preset: "S",
      side: "RH",
      before: [[82, 1], [86, 2], [89, 3], [94, 5]],
      after: [[82, 1], [94, 5]],
      key: 82,
    },
    {
      preset: "L",
      side: "LH",
      before: [[53, 4], [58, 2]],
      after: [[46, 5], [53, 3], [58, 1]],
      key: 58,
    },
  ] as const)("leaves room for a repeated black key to rebound between chords ($preset)", ({
    preset, side, before, after, key,
  }) => {
    const notes = [
      ...before.map(([m, f]) => note(m, f)),
      ...after.map(([m, f]) => note(m, f, 0.5, 1)),
    ];
    const play = side === "RH" ? motion(notes, [], preset) : motion([], notes, preset);
    const depths = [];
    for (let tick = 210; tick <= 264; tick++) {
      depths.push(play.at(tick * STEP).keys[key - 21].depth);
    }
    const threshold = 0.6 * travel(true);
    expect(depths[0]).toBeGreaterThan(threshold);
    expect(Math.min(...depths)).toBeLessThan(threshold);
    expect(depths.at(-1)).toBeGreaterThan(threshold);
    expect(play.check(0.55, play.at(0.55)).invalidHands.size).toBe(0);
  });

  it.each(["RH", "LH"] as const)(
    "transfers tip loads through pitched and turned joints (%s)",
    (side) => {
      const rig = new Rig(side, "M");
      rig.pitch.q = 0.37;
      rig.yaw.q = -0.42;
      for (const finger of rig.fingers) {
        const axes = [rig.pitch, rig.yaw, ...finger.joints];
        for (const axis of axes) axis.torque = 0;
        finger.joints.forEach((axis, i) => (axis.q = [-0.48, 0.24, 1.16, 0.72][i]));
        rig.forward();
        const force = { x: 1.5, y: -0.7, z: 2.3 };
        finger.force(finger.tip, 2, force.x, force.y, force.z);
        // Virtual work: the external torque for each coordinate must agree with
        // the numerical derivative of force dot fingertip displacement.
        function work() {
          rig.forward();
          const p = finger.tip;
          return p.x * force.x + p.y * force.y + p.z * force.z;
        }
        const delta = 1e-6;
        for (const axis of axes) {
          const start = axis.q;
          axis.q = start + delta;
          const plus = work();
          axis.q = start - delta;
          const minus = work();
          axis.q = start;
          expect(axis.torque).toBeCloseTo((plus - minus) / (2 * delta), 5);
        }
      }
    }
  );

  const octaves = [
    [note(60, 1), note(72, 5)],
    [note(70, 1), note(82, 5)],
    [note(82, 1), note(89, 3), note(94, 5)],
    [note(82, 1), note(86, 2), note(94, 5)],
    [note(78, 1), note(86, 3), note(90, 5)],
    [note(82, 1), note(86, 2), note(89, 3), note(94, 5)],
  ];
  it.each(
    (["S", "M", "L"] as const).flatMap((preset) =>
      octaves.map((chord) => ({
        preset,
        chord,
        label: chord.map((n) => n.midi).join("-"),
      }))
    )
  )("holds mirrored octaves across simulation intervals ($preset, $label)", ({ preset, chord }) => {
    const rh = chord.map((n) => ({ ...n, end: 1 }));
    // Reflect around a D to preserve black/white key geometry.
    const axis = rh[0].midi === 60 ? 50 : 62;
    const lh = rh.map((n) => ({ ...n, midi: 2 * axis - n.midi }));
    const play = motion(rh, lh, preset);
    const down = new Map([...rh, ...lh].map((n) => [n.midi, [] as number[]]));
    let peakOverlap = 0;
    const unexpected = new Set<number>();
    for (let tick = -24; tick <= 504; tick++) {
      const world = play.at(tick * STEP);
      peakOverlap = Math.max(peakOverlap, world.maxOverlap);
      for (const hit of world.contacts) {
        const key = world.keys[hit.midi - 21];
        if (key.depth < 0.6 * travel(key.black) || hit.force <= 0.01) continue;
        const note = (hit.hand === "RH" ? rh : lh).find((n) => n.midi === hit.midi);
        if (!note || note.finger !== hit.finger) unexpected.add(hit.midi);
        else if (hit.tip) down.get(hit.midi)!.push(tick);
      }
    }
    expect(peakOverlap).toBeLessThanOrEqual(5);
    expect([...unexpected]).toEqual([]);
    for (const [midi, ticks] of down) {
      expect(Math.abs(ticks[0]), `onset ${midi}`).toBeLessThanOrEqual(1);
      expect(Math.abs(ticks.at(-1)! + 1 - 1 / STEP), `release ${midi}`).toBeLessThanOrEqual(1);
      expect(ticks.length, `uninterrupted pressure ${midi}`).toBe(ticks.at(-1)! - ticks[0] + 1);
    }
  });

  it.each(["S", "M", "L"] as const)("keeps idle thumbs clear between nearby hands (%s)", (preset) => {
    const play = motion([note(70, 2)], [note(66, 2)], preset);
    let peak = 0;
    const failures = [];
    for (let tick = -24; tick <= 264; tick++) {
      const t = tick * STEP;
      const world = play.at(t);
      peak = Math.max(peak, world.maxOverlap);
      if (tick > 1 && tick < 239 && play.check(t, world).invalidHands.size) failures.push(tick);
    }
    expect(peak).toBeLessThanOrEqual(5);
    expect(failures).toEqual([]);
  });

  it("tucks a free thumb clear of the other hand's playing thumb", () => {
    const play = motion([note(66, 2)], [note(65, 1)], "L");
    const world = play.at(0.2);
    expect(play.check(0.2, world).invalidHands.size).toBe(0);
  });

  it.each(["S", "M", "L"] as const)(
    "makes room for the other hand taking over a held black key (%s)",
    (preset) => {
      // zhizhan, bar 16, slice 186. LH 4 holds Ab3 while LH 2 takes Db4 from RH 2.
      const play = motion(
        [note(61, 2, 0, 0.6), note(73, 3, 2.4, 2.7)],
        [
          note(56, 4, 0.3, 0.9),
          note(61, 2, 0.6, 1.2),
          note(63, 1, 0.9, 1.2),
          note(64, 3, 1.2, 1.5),
          note(66, 2, 1.5, 1.8),
          note(64, 1, 1.8, 2.1),
          note(63, 2, 2.1, 2.4),
        ],
        preset
      );
      let rebound = Infinity;
      for (let tick = 120; tick <= 1176; tick++) {
        const t = tick * STEP;
        const world = play.at(t);
        const check = play.check(t, world);
        expect(check.hiddenHands.size, `hidden at ${t}`).toBe(0);
        if (t >= 0.45 && t < 0.6) rebound = Math.min(rebound, world.keys[61 - 21].depth);
        if (t >= 0.62 && t < 0.89) {
          expect(check.invalidHands.size).toBe(0);
          expect(world.keys[56 - 21].depth).toBeGreaterThan(0.6 * travel(true));
          expect(world.keys[61 - 21].depth).toBeGreaterThan(0.6 * travel(true));
        }
      }
      expect(rebound).toBeLessThan(0.6 * travel(true));
      for (const t of [0.4, 0.72, 1.35, 2.45]) {
        expect(play.check(t, play.at(t)).invalidHands.size).toBe(0);
      }
    }
  );

  it.each(["S", "M", "L"] as const)(
    "clears a resting left hand even when the right hand arrives after a gap (%s)",
    (preset) => {
      const play = motion(
        [note(66, 4, 0, 1), note(61, 2, 0.5, 1.25)],
        [note(61, 2, 0, 0.4)],
        preset
      );
      const t = 0.72;
      const world = play.at(t);
      expect(play.check(t, world).invalidHands.size).toBe(0);
      expect(world.hands.LH.wrist.x).toBeLessThan(world.hands.RH.wrist.x);
    }
  );

  it.each(["S", "M", "L"] as const)(
    "prepares alternating octave notes with one wrist position (%s)",
    (preset) => {
      const lh = [
        note(46, 5, 0, 0.125),
        note(58, 1, 0.125, 0.25),
        note(46, 5, 0.25, 0.375),
        note(58, 1, 0.375, 0.5),
      ];
      const play = motion([], lh, preset);
      const track = play.tracks.LH;
      const wrist = track.goal(0);
      for (const n of lh) {
        const t = (n.start + n.end) / 2;
        expect(distance(wrist, track.goal(t))).toBeLessThan(0.01);
        expect(track.poses[track.at(t)].down.size).toBe(1);
        expect(play.check(t, play.at(t)).invalidHands.size).toBe(0);
      }
    }
  );

  it.each(["S", "M", "L"] as const)(
    "clears neighbouring fingers in a chromatic run on a shared wrist (%s)",
    (preset) => {
      const rh = [note(67, 1, 0, 0.1), note(68, 2, 0.1, 0.2), note(69, 3, 0.2)];
      const lh = rh.map((n) => ({ ...n, midi: 100 - n.midi }));
      const play = motion(rh, lh, preset);
      for (let tick = 0; tick < 144; tick++) {
        const t = tick * STEP;
        const world = play.at(t);
        const check = play.check(t, world);
        expect(world.maxOverlap).toBeLessThanOrEqual(5);
        expect(check.hiddenHands.size).toBe(0);
        if (tick % 48 === 24) expect(check.invalidHands.size).toBe(0);
      }
    }
  );

  it.each(["S", "M", "L"] as const)(
    "preserves bone lengths and joint limits throughout a two-hand passage (%s)",
    (preset) => {
      const play = motion(
        [note(60, 1), note(64, 3, 0.25), note(67, 5, 0.25)],
        [note(43, 5), note(46, 4, 0.25)],
        preset
      );
      let maxError = 0,
        maxViolation = 0;
      for (let i = -30; i <= 280; i++) {
        const world = play.at(i * STEP);
        for (const h of Object.values(world.hands)) {
          maxError = Math.max(maxError, Math.abs(distance(h.wrist, h.forearm) - 235 * h.scale));
          for (const d of h.fingers) {
            d.bones.forEach((length, j) => {
              maxError = Math.max(maxError, Math.abs(length - distance(d.points[j], d.points[j + 1])));
            });
            for (const axis of [h.forearmYaw, h.forearmPitch, h.yaw, h.pitch, ...d.joints]) {
              maxViolation = Math.max(
                maxViolation,
                axis.range[0] - axis.q,
                axis.q - axis.range[1],
                Math.abs(axis.motor) - axis.maxTorque
              );
            }
          }
        }
      }
      expect(maxError).toBeLessThan(1e-8);
      expect(maxViolation).toBe(0);
    }
  );

  it("delivers load through fingertip pressure and responds to key stiffness", () => {
    const play = motion([note(60, 2)]);
    const targets = play.goals(-0.08);
    const normal = new PianoWorld(targets, "M");
    const stiff = new PianoWorld(targets, "M", 20);
    for (let i = -38; i <= 80; i++) {
      const goal = play.goals(i * STEP);
      normal.step(goal);
      stiff.step(goal);
    }
    expect(normal.contacts.some((c) => c.tip && c.force > 0 && c.finger === 2 && c.midi === 60)).toBe(
      true
    );
    expect(normal.keys[39].depth).toBeGreaterThan(stiff.keys[39].depth + 1);
    expect(play.check(0.16, stiff).missing).toHaveLength(1);
    expect(play.at(0.72).keys[39].depth).toBeCloseTo(0, 4);
  });

  const groups = [
    [note(70, 1), note(82, 5)],
    [note(69, 4), note(60, 1, 0.25), note(64, 2, 0.25), note(67, 3, 0.25)],
    [note(62, 3), note(60, 2, 0.25), note(64, 4, 0.25), note(67, 5, 0.25)],
  ];
  it.each(groups.map((notes) => ({ notes })))(
    "checks every physical step of a chord, including held fingertips ($notes.0.midi)",
    ({ notes }) => {
      const play = motion(notes);
      const intervals = notes.map(() => [] as number[]);
      const unintended = new Set<number>();
      for (let tick = -30; tick <= 260; tick++) {
        const w = play.at(tick * STEP);
        for (const hit of w.contacts) {
          const k = w.keys[hit.midi - 21];
          if (k.depth < 0.6 * travel(k.black) || hit.force <= 0.01) continue;
          if (!notes.some((n) => n.midi === hit.midi)) unintended.add(hit.midi);
          if (!hit.tip) continue;
          const i = notes.findIndex(
            (n) => n.midi === hit.midi && n.finger === hit.finger && hit.hand === "RH"
          );
          if (i < 0) unintended.add(hit.midi);
          else intervals[i].push(tick);
        }
      }
      expect([...unintended]).toEqual([]);
      for (const [i, n] of notes.entries()) {
        const ticks = intervals[i];
        expect(Math.abs(ticks[0] - n.start / STEP)).toBeLessThanOrEqual(1);
        expect(Math.abs(ticks.at(-1)! + 1 - n.end / STEP)).toBeLessThanOrEqual(1);
        expect(ticks.length).toBe(ticks.at(-1)! - ticks[0] + 1);
      }
    }
  );

  it("clears the adjacent raised keys in a mixed black-white-black octave", () => {
    const play = motion([note(82, 1), note(89, 3), note(94, 5)]);
    for (const t of [0.04, 0.1, 0.15, 0.2, 0.25]) {
      const w = play.at(t);
      expect(play.check(t, w).invalidHands.size).toBe(0);
      expect(w.keys[90 - 21].depth).toBeLessThan(0.6 * travel(true));
    }
  });

  it.each(["S", "M", "L"] as const)(
    "resets the action for same-finger and alternating repetitions (%s)",
    (preset) => {
      for (const midi of [60, 61]) {
        for (const f of [1, 2, 3, 4, 5] as const) {
          const adjacent = (f === 5 ? 4 : f + 1) as Finger;
          for (const g of [f, adjacent]) {
            const rh = [note(midi, f, 0, 0.25), note(midi, g, 0.25)];
            const lh = rh.map((n) => ({ ...n, midi: n.midi - 24 }));
            const play = motion(rh, lh, preset);
            const strikes = { RH: [] as number[], LH: [] as number[] };
            const down = { RH: false, LH: false };
            for (let i = -30; i < 230; i++) {
              const world = play.at(i * STEP);
              for (const side of ["RH", "LH"] as const) {
                const n = (side === "RH" ? rh : lh)[i < 60 ? 0 : 1];
                const key = world.keys[n.midi - 21];
                const depressed = key.depth >= 0.6 * travel(key.black);
                if (!down[side] && depressed) {
                  strikes[side].push(i);
                  expect(
                    world.contacts.some(
                      (c) =>
                        c.hand === side &&
                        c.tip &&
                        c.midi === n.midi &&
                        c.finger === n.finger &&
                        c.force > 0.01
                    )
                  ).toBe(true);
                }
                down[side] = depressed;
              }
            }
            for (const ticks of Object.values(strikes)) {
              expect(ticks, `${midi} ${f}→${g}`).toHaveLength(2);
              expect(Math.abs(ticks[0])).toBeLessThanOrEqual(1);
              expect(Math.abs(ticks[1] - 120)).toBeLessThanOrEqual(1);
            }
          }
        }
      }
    }
  );

  it("brakes a fast left-hand leap and keeps the lift visible as a timing mismatch", () => {
    const t = 0.205;
    const play = motion([], [note(58, 4, 0, t), note(63, 2, 0, t), note(35, 5, t), note(47, 1, t)], "L");
    const landing = play.tracks.LH.goal(t);
    expect(play.tracks.LH.goal(0).x - landing.x).toBeGreaterThan(260);
    const transfer = play.check(t - 0.065, play.at(t - 0.065));
    expect(transfer.invalidHands).toEqual(new Set(["LH"]));
    expect(transfer.hiddenHands.size).toBe(0);
    expect(transfer.missing.length).toBe(2);
    for (let tick = 68; tick <= 140; tick++) {
      const sec = tick * STEP;
      const world = play.at(sec);
      expect(world.hands.LH.wrist.x).toBeGreaterThan(landing.x - 2);
      const check = play.check(sec, world);
      expect(check.extra).toEqual([]);
      if (sec >= t + 0.012) expect(check.invalidHands.size).toBe(0);
    }
  });

  it("shows the descent into a repeat while still reporting the lost pressure", () => {
    const play = motion([note(60, 2, 0, 0.25), note(60, 2, 0.25)]);
    for (let i = 107; i < 120; i++) {
      const t = i * STEP;
      const check = play.check(t, play.at(t));
      expect(check.missing).toHaveLength(1);
      expect(check.invalidHands).toEqual(new Set(["RH"]));
      expect(check.hiddenHands.size).toBe(0);
    }
  });

  it.each([
    ["S", 3],
    ["S", 5],
    ["M", 4],
    ["M", 5],
    ["L", 4],
    ["L", 5],
  ] as const)("keeps both hands visible leaving a sustained black-key octave (%s, LH %i)", (preset, finger) => {
    // zhizhan, bars 8–9. The next LH finger depends on the span and solver mode.
    const play = motion(
      [note(66, 1), note(73, 3, 0.5, 0.8)],
      [note(39, 5), note(51, 1), note(49, finger, 0.5, 0.8)],
      preset
    );
    const hidden = [];
    for (let tick = 180; tick <= 264; tick++) {
      const t = tick * STEP;
      const check = play.check(t, play.at(t));
      if (check.hiddenHands.size) hidden.push([tick, ...check.hiddenHands]);
      // Keep pressure through the hold and land promptly after the transfer.
      if (t <= 0.42 || t >= 0.51) expect(check.invalidHands.size).toBe(0);
    }
    expect(hidden).toEqual([]);
  });

  it("flags an early or lingering fingertip without hiding the hand or excusing wrong keys", () => {
    const planned = motion([note(61, 2, 0.25, 0.5)]);
    const actual = motion([note(61, 2, 0, 0.8)]).at(0.3);
    for (const t of [0.245, 0.505]) {
      const check = planned.check(t, actual);
      expect(check.extra).toEqual([61]);
      expect(check.invalidHands).toEqual(new Set(["RH"]));
      expect(check.hiddenHands.size).toBe(0);
    }
    expect(planned.check(0.1, actual).hiddenHands).toEqual(new Set(["RH"]));
    const wrongKey = motion([note(63, 2)]).at(0.3);
    const wrongFinger = motion([note(61, 3)]).at(0.3);
    for (const world of [wrongKey, wrongFinger]) {
      expect(planned.check(0.245, world).hiddenHands).toEqual(new Set(["RH"]));
    }
  });

  it.each(["S", "M", "L"] as const)(
    "clears the raised key before a thumb re-strike out of a mixed chord (%s)",
    (preset) => {
      for (const chord of [
        [note(75, 1), note(77, 2), note(82, 5)],
        [note(82, 2), note(89, 4)],
      ]) {
        const key = chord[0].midi;
        const notes = [...chord, note(key, 1, 0.5, 1)];
        if (key === 82) notes.push(note(90, 5, 0.5, 1));
        const play = motion(notes, [], preset);
        const strikes: number[] = [];
        let down = false,
          peak = 0;
        const neighbours = new Set<number>();
        for (let tick = -24; tick < 450; tick++) {
          const world = play.at(tick * STEP);
          const depressed = world.keys[key - 21].depth >= 0.6 * travel(true);
          if (!down && depressed) {
            strikes.push(tick);
            const finger = tick < 120 ? chord[0].finger : 1;
            expect(
              world.contacts.some(
                (c) => c.tip && c.midi === key && c.finger === finger && c.force > 0.01
              )
            ).toBe(true);
          }
          down = depressed;
          peak = Math.max(peak, world.maxOverlap);
          for (const c of world.contacts) {
            const k = world.keys[c.midi - 21];
            if (k.depth >= 0.6 * travel(k.black) && !notes.some((n) => n.midi === c.midi)) {
              neighbours.add(c.midi);
            }
          }
        }
        expect([...neighbours]).toEqual([]);
        expect(peak).toBeLessThanOrEqual(5);
        expect(strikes).toHaveLength(2);
        expect(Math.abs(strikes[0])).toBeLessThanOrEqual(1);
        expect(Math.abs(strikes[1] - 240)).toBeLessThanOrEqual(1);
      }
    }
  );

  it("reproduces the same pose and velocity at different frame rates, on seek and loop", () => {
    function sample(rate: number) {
      const play = motion([note(66, 3, 0, 0.5), note(70, 1, 0.5, 1), note(82, 5, 0.5, 1)]);
      for (let i = 0; i < 0.66 * rate; i++) play.at(i / rate);
      const read = () => {
        const w = play.at(0.66);
        return [
          w.keys[49].depth,
          w.keys[49].velocity,
          w.hands.RH.wrist.x,
          ...w.hands.RH.fingers.flatMap((d) => d.joints.flatMap((j) => [j.q, j.velocity])),
        ];
      };
      const snapshot = read();
      expect(read()).toEqual(snapshot);
      play.at(2);
      play.at(0.48);
      expect(read()).toEqual(snapshot);
      return snapshot;
    }
    expect(sample(30)).toEqual(sample(90));
    expect(sample(0)).toEqual(sample(60));
  });

  it("detects wrong keys independently of the controller and isolates ambiguous hands", () => {
    const planned = motion([note(60, 2)]);
    const actual = motion([note(62, 2)]).at(0.25);
    const check = planned.check(0.25, actual);
    expect(check.extra).toEqual([62]);
    expect(check.missing.map((n) => n.midi)).toEqual([60]);
    expect([...check.invalidHands]).toEqual(["RH"]);
    expect([...check.hiddenHands]).toEqual(["RH"]);
    const silent = motion([]).at(0.25);
    expect(planned.check(0.25, silent).hiddenHands).toEqual(new Set(["RH"]));
    const roll = motion(
      [
        { ...note(60, 1), ambiguous: true },
        { ...note(76, 5), ambiguous: true },
      ],
      [note(48, 2)]
    );
    const w = roll.at(0.25);
    expect(roll.check(0.25, w).invalidHands).toEqual(new Set(["RH"]));
    expect(roll.check(0.25, w).hiddenHands).toEqual(new Set(["RH"]));
    expect(w.contacts.every((hit) => hit.hand === "LH")).toBe(true);
    const collision = motion([note(60, 2)], [note(60, 2)]);
    expect(collision.at(0.12).maxOverlap).toBeGreaterThan(0);
  });

  it.each(["S", "M", "L"] as const)(
    "separates close-register active hands without moving pressed contacts (%s)",
    (preset) => {
      const rh = [note(74, 4, 0, 0.25), note(70, 2, 0.25, 0.5)];
      const lh = [note(67, 5, 0, 0.5)];
      const play = motion(rh, lh, preset);
      for (const t of [0.06, 0.14, 0.34, 0.42]) {
        const w = play.at(t);
        const check = play.check(t, w);
        expect(w.maxOverlap).toBeLessThanOrEqual(5);
        expect(check.hiddenHands.size).toBe(0);
        expect(check.invalidHands.size).toBe(0);
      }
    }
  );

  it.each([
    {
      label: "LH over RH",
      rh: [note(74, 3, 0, 0.2), note(70, 2, 0.2, 0.4), note(67, 1, 0.4, 0.6), note(79, 5, 0.6, 1.2)],
      lh: [note(67, 3, 0, 0.35), note(82, 2, 0.6, 1.2)],
      sampleTimes: [0.1, 0.7, 0.9, 1.1],
      expectedOver: "LH" as const,
    },
    {
      label: "RH over LH",
      lh: [note(60, 3, 0, 0.2), note(64, 2, 0.2, 0.4), note(67, 1, 0.4, 0.6), note(55, 5, 0.6, 1.2)],
      rh: [note(67, 3, 0, 0.35), note(52, 2, 0.6, 1.2)],
      sampleTimes: [0.1, 0.7, 0.9, 1.1],
      expectedOver: "RH" as const,
    },
  ])("elevates the crossing hand and forearm cleanly above the under-hand ($label)", ({
    rh, lh, sampleTimes, expectedOver,
  }) => {
    for (const preset of ["S", "M", "L"] as const) {
      const play = motion(rh, lh, preset);
      let maxError = 0;
      let maxViolation = 0;
      for (const t of sampleTimes) {
        const w = play.at(t);
        const check = play.check(t, w);
        expect(w.maxOverlap, `${preset} t=${t}`).toBeLessThanOrEqual(5);
        expect(check.hiddenHands.size, `${preset} t=${t}`).toBe(0);
        expect(check.invalidHands.size, `${preset} t=${t}`).toBe(0);
        expect(check.extra).toEqual([]);
        for (const h of Object.values(w.hands)) {
          maxError = Math.max(maxError, Math.abs(distance(h.wrist, h.forearm) - 235 * h.scale));
          for (const d of h.fingers) {
            d.bones.forEach((length, j) => {
              maxError = Math.max(maxError, Math.abs(length - distance(d.points[j], d.points[j + 1])));
            });
            for (const axis of [h.forearmYaw, h.forearmPitch, h.yaw, h.pitch, ...d.joints]) {
              maxViolation = Math.max(
                maxViolation,
                axis.range[0] - axis.q,
                axis.q - axis.range[1],
                Math.abs(axis.motor) - axis.maxTorque
              );
            }
          }
        }
      }
      const crossedWorld = play.at(0.9);
      const under = expectedOver === "LH" ? "RH" : "LH";
      expect(crossedWorld.hands[expectedOver].wrist.z).toBeGreaterThan(
        crossedWorld.hands[under].wrist.z + 15
      );
      expect(crossedWorld.hands[expectedOver].forearm.z).toBeGreaterThan(
        crossedWorld.hands[under].forearm.z + 40
      );
      expect(maxError).toBeLessThan(1e-8);
      expect(maxViolation).toBe(0);
    }
  });
});
