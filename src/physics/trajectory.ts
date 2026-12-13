import type { Finger, Hand, SpanPreset } from "../domain/types";
import {
  BASE_FINGER_LENGTH_MM,
  contactInsetMm,
  METACARPAL_1_LENGTH_MM,
  REAL_WHITE_KEY_WIDTH_MM,
} from "../solver/handKinematics";
import type { HandPostureIndex } from "../components/handPostureModel";
import { getMaxSpan, isBlackKey, keyPos, SPAN_PRESET_SCALE } from "../solver/keyboard";
import {
  PianoWorld,
  STEP,
  bases,
  clamp,
  digits,
  keyTop,
  keyX,
  point,
  radius,
  rearBounds,
  travel,
  wristAcceleration,
  type Goals,
  type Point,
  type Target,
} from "./piano";

export interface Stroke {
  finger: Finger;
  midi: number;
  start: number;
  end: number;
  ambiguous?: boolean;
  substitution?: boolean;
  // Off-centre contacts give the outgoing and incoming pads room to share
  // the same key during a silent substitution.
  offsetX?: number;
  offsetY?: number;
}
interface Pose extends Target {
  time: number;
  down: Map<Finger, Stroke>;
  ambiguous: boolean;
  conflict?: boolean;
  flight?: number;
  resetKeys?: Set<number>;
  blackEdges: boolean;
  wide: boolean;
}
const ease = (x: number) => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const midpoint = (a: Point, b: Point, t: number) =>
  point(mix(a.x, b.x, t), mix(a.y, b.y, t), mix(a.z, b.z, t));
const spread = [0, -54, -26, -3, 20, 45];
const whiteY = [0, 149, 143, 143, 143, 145],
  blackY = [0, 107, 95, 89, 96, 105];

function placeHand(
  down: Map<Finger, Stroke>,
  dir: number,
  scale: number,
  time: number,
  prev?: Pose
): Pose {
  const pressed = [...down.values()];
  const low = Math.min(...pressed.map((n) => keyX(n.midi)));
  const high = Math.max(...pressed.map((n) => keyX(n.midi)));
  const reach = clamp(((high - low) / scale - 92) / 72, 0, 1);
  const inward = pressed.some((n) => isBlackKey(n.midi));
  const mixed = inward && pressed.some((n) => !isBlackKey(n.midi));
  let yaw = dir * (0.025 + 0.12 * reach);
  const centers = pressed.map((n) => keyX(n.midi) - dir * scale * spread[n.finger]);
  let cx = centers.length
    ? centers.reduce((a, b) => a + b) / centers.length
    : prev
      ? prev.x + Math.sin(prev.yaw) * 73 * scale
      : keyX(dir === 1 ? 76 : 48);
  // Allow the hand to fan out before translating the wrist. The little
  // finger has much less reach than the opposed thumb.
  let cy = (mixed ? 157 : inward ? 124 : 169) + (scale - 1) * 21;
  let cz = (inward ? 42 : 40) * scale - 6 * reach;
  if (prev && !pressed.length) {
    yaw = prev.yaw;
    cy = prev.y - 73 * scale * Math.cos(yaw);
    cz = prev.z;
  }
  const blackEdges =
    mixed && pressed.every((n) => (keyX(n.midi) !== low && keyX(n.midi) !== high) || isBlackKey(n.midi));
  // When the two outer fingers play black keys, the white contacts in
  // between move towards the narrower part of the key as reach runs out.
  const stretch = clamp(((high - low) / scale - 164) / 36, 0, 1);
  const inner = pressed.filter((n) => !isBlackKey(n.midi));
  const dense = blackEdges && inner.length > 1;
  // With little room between the index and thumb, a tightly constrained
  // index MCP can pull the opposite end of the hand off the outside key.
  const tight =
    blackEdges &&
    stretch > 0.5 &&
    inner.some((n) => Math.abs(keyX(n.midi) - (dir === 1 ? low : high)) < 2 * REAL_WHITE_KEY_WIDTH_MM);
  const innerY =
    dense || tight ? Math.round(137 + 42 * (scale - 1)) : mix(146 + (scale - 1) * 32, 124, stretch);
  const yFor = (n: Stroke) => {
    const black = isBlackKey(n.midi);
    let depth = (black ? blackY : whiteY)[n.finger];
    if (blackEdges) depth = black ? (dense || tight ? 114 : 114 + stretch) : innerY;
    else if (mixed && black) depth = n.finger === 1 ? 114 : 110;
    else if (mixed) depth = Math.max(depth, 144 + (scale - 1) * 34);
    return depth + (n.offsetY ?? 0);
  };
  // A stretched hand can use the inside of a key face instead of trying to
  // reach its centre. The pad must remain on its own key.
  const xFor = (n: Stroke) => {
    const x = keyX(n.midi);
    if (blackEdges && !isBlackKey(n.midi)) {
      const { left, right } = rearBounds(n.midi);
      return mix(x, (left + right) / 2, clamp((151 - innerY) / 7, 0, 1)) + (n.offsetX ?? 0);
    }
    const inset = blackEdges
      ? clamp(((high - low) / scale - 145) / 8, 0, 4.5)
      : contactInsetMm(n.midi, high - low, scale);
    const towardCentre = x === low ? 1 : x === high ? -1 : 0;
    return x + (n.offsetX ?? towardCentre * inset);
  };
  // Fit the wrist, not the bones. Penalize unreachable tips and knuckles
  // in front of their white-key targets (the middle link can snag a black key).
  if (pressed.length) {
    const anchors = pressed.map((n) => ({
      f: n.finger,
      root: bases[n.finger],
      black: isBlackKey(n.midi),
      targetX: xFor(n),
      targetY: yFor(n),
    }));
    const holding = prev && pressed.some((n) => prev.down.get(n.finger) === n);
    const homeX = cx,
      homeY = cy,
      homeZ = cz,
      homeAngle = yaw;
    function residual(x: number, y: number, z: number, a: number) {
      const c = Math.cos(a),
        r = Math.sin(a);
      let cost =
        0.025 * ((x - homeX) ** 2 + (y - homeY) ** 2) +
        0.1 * (z - homeZ) ** 2 +
        140 * (a - homeAngle) ** 2;
      if (prev && holding) {
        cost += 0.032 * ((x - r * 73 * scale - prev.x) ** 2 + (y + c * 73 * scale - prev.y) ** 2);
      }
      for (const { f, root, black, targetX, targetY } of anchors) {
        const dx = targetX - x - (root.x * dir * c - root.y * r) * scale;
        const forward = y + (root.y * c + root.x * dir * r) * scale - targetY;
        const dz = z + (root.z + 1.8) * scale - keyTop(black) - radius[f] * scale + travel(black) + 3;
        const len = (BASE_FINGER_LENGTH_MM[f] + (f === 1 ? METACARPAL_1_LENGTH_MM : 0)) * scale;
        const span = Math.sqrt(dx * dx + forward * forward + dz * dz);
        const angle = Math.abs(Math.atan2(dx, forward) - a);
        if (blackEdges && !black) {
          // Align the curled distal phalanx down the length of the white
          // key. A laterally skewed knuckle can depress the black key beside it.
          cost +=
            5 * Math.max(0, 13 - 10 * stretch - forward) ** 2 +
            (tight ? 0.3 : 3 + stretch * 3) * Math.max(0, Math.abs(dx) - 2 * (1 - stretch)) ** 2;
          if (!tight) cost += 1800 * Math.max(0, angle - 0.58) ** 2;
        }
        cost += 8 * Math.max(0, span - len * 0.96) ** 2;
        cost += Math.max(0, (black ? 7 : 13 - 10 * stretch) - forward) ** 2;
        cost += 1100 * Math.max(0, angle - (f === 1 ? 1.45 : 1.03)) ** 2;
        if (f === 1) cost += 0.04 * Math.max(0, 70 * scale - span) ** 2;
      }
      return cost;
    }
    let best = residual(cx, cy, cz, yaw);
    for (const step of [12, 8, 6, 4, 4, 2, 2, 1, 1, 0.5, 0.5]) {
      for (const sign of [-1, 1]) {
        // Visit equivalent anatomical directions in the same order on both
        // sides. Opposite world-space order can select a different local fit.
        const delta = step * sign;
        for (const [x, y, z, a] of [
          [cx + delta * dir, cy, cz, yaw],
          [cx, cy + delta, cz, yaw],
          [cx, cy, cz + delta, yaw],
          [cx, cy, cz, yaw + (delta * dir) / 65],
        ]) {
          if (z < 29 * scale || Math.abs(a) > 0.48) continue;
          const cost = residual(x, y, z, a);
          if (cost < best) {
            cx = x;
            cy = y;
            cz = z;
            yaw = a;
            best = cost;
          }
        }
      }
    }
  }
  const tips = [point()];
  const restX = [0, -54, -29, -6, 18, 44],
    openX = [0, -87, -8, 30, 55, 80];
  const restY = [0, 0, -45, -52, -43, -25],
    openY = [0, -8, -68, -71, -51, -16];
  for (const f of digits) {
    const n = down.get(f);
    if (n) {
      const black = isBlackKey(n.midi);
      // Leave clearance between the middle joint and the raised keys.
      const depth = yFor(n);
      const root = bases[f];
      const knuckleX = cx + (root.x * dir * Math.cos(yaw) - root.y * Math.sin(yaw)) * scale;
      const target = xFor(n);
      const x =
        dense && !black
          ? target + clamp(target - knuckleX, -1, 1) * clamp((scale - 1) * 17, 0, 3)
          : blackEdges && !black
            ? clamp(knuckleX, target - 2 + stretch, target + 2 - stretch)
            : target;
      tips.push(
        point(
          x,
          depth,
          keyTop(black) + radius[f] * scale - travel(black) - 3 - (scale < 1 && f === 1 ? 2 : 0)
        )
      );
    } else {
      let x = mix(restX[f], openX[f], reach);
      // Keep unoccupied inner fingers in the gap between played notes.
      let min = -100,
        max = 100;
      for (const a of pressed) {
        const relative = ((keyX(a.midi) - cx) * dir) / scale;
        // As the ring finger lifts, its proximal link swings outwards
        // beside the shorter middle phalanx of the little finger.
        const gap = f === 5 && a.finger === 4 ? 28 : 20;
        if (a.finger < f) min = Math.max(min, relative + gap * (f - a.finger));
        if (a.finger > f) max = Math.min(max, relative - 20 * (a.finger - f));
      }
      x = clamp(x, min, max);
      // Curl an idle outer digit over its knuckle when its inner neighbour
      // reaches laterally. A fully extended finger sweeps through the PIP.
      const curl = f >= 4 ? ease((x - bases[f].x - 30) / 22) : 0;
      tips.push(
        point(
          cx + dir * x * scale,
          cy + mix(mix(restY[f], openY[f], reach), -11, curl) * scale,
          25 + 4 * reach + (f === 3 ? 3 : 0) + curl * 13
        )
      );
    }
  }
  return {
    time,
    down,
    blackEdges,
    wide: high - low > 140,
    ambiguous: pressed.some((n) => n.ambiguous),
    tips,
    x: cx - 73 * scale * Math.sin(yaw),
    y: cy + 73 * scale * Math.cos(yaw),
    z: cz,
    yaw,
    pitch: -0.025,
  };
}

// Neighbouring notes can share a wrist position even when the fingers do
// not play together. This avoids making the arm chase alternating notes.
function groupRuns(poses: Pose[], dir: number, scale: number) {
  for (let i = 0; i < poses.length; i++) {
    const first = poses[i];
    if (first.down.size !== 1 || first.ambiguous || first.conflict) continue;
    const span = new Map(first.down);
    let j = i + 1;
    for (; j < poses.length; j++) {
      const p = poses[j];
      if (p.down.size !== 1 || p.ambiguous || p.conflict || p.time - poses[j - 1].time > 0.16) break;
      const [n] = p.down.values();
      if (
        n.offsetX !== undefined ||
        [...span.values()].some((a) => {
          if (a.offsetX !== undefined) return true;
          if (a.finger === n.finger) return a.midi !== n.midi;
          const gap = dir * (keyPos(n.midi) - keyPos(a.midi));
          const width = Math.abs(gap) * REAL_WHITE_KEY_WIDTH_MM;
          const contactGap =
            width - contactInsetMm(a.midi, width, scale) - contactInsetMm(n.midi, width, scale);
          return (
            gap * (n.finger - a.finger) <= 0 ||
            Math.abs(n.midi - a.midi) > 12 ||
            contactGap > getMaxSpan(a.finger, n.finger, scale) * REAL_WHITE_KEY_WIDTH_MM
          );
        })
      )
        break;
      span.set(n.finger, n);
    }
    if (span.size > 1) {
      const shape = placeHand(span, dir, scale, first.time);
      for (let k = i; k < j; k++) {
        const { down, time } = poses[k];
        const tips = shape.tips.map((p, f) =>
          down.has(f as Finger) ? p : { ...p, z: Math.max(25, p.z) }
        );
        poses[k] = { ...shape, time, down, tips };
      }
      // A following rest was fitted to the last isolated note. Refit it
      // too, so the wrist stays over the run until the last finger lifts.
      const next = poses[j];
      if (next && !next.down.size) {
        const rest = placeHand(next.down, dir, scale, next.time, poses[j - 1]);
        poses[j] = { ...rest, ambiguous: next.ambiguous, conflict: next.conflict };
      }
    }
    i = j - 1;
  }
}

const landingTime = (pose: Pose) => (pose.blackEdges ? 0.045 : 0.02);

export class HandTrack {
  readonly poses: Pose[] = [];
  constructor(
    strokes: Stroke[],
    side: Hand,
    private readonly scale: number
  ) {
    const changes = new Map<number, Stroke[]>();
    for (const n of strokes) {
      if (n.end <= n.start) continue;
      if (!changes.has(n.start)) changes.set(n.start, []);
      if (!changes.has(n.end)) changes.set(n.end, []);
      changes.get(n.start)!.push(n);
    }
    const active = new Set<Stroke>();
    for (const t of [...changes.keys()].sort((a, b) => a - b)) {
      for (const n of active) if (n.end <= t) active.delete(n);
      for (const n of changes.get(t)!) active.add(n);
      const down = new Map<Finger, Stroke>();
      let duplicate = false,
        ambiguous = false;
      for (const n of active) {
        if (n.ambiguous) {
          ambiguous = true;
          continue;
        }
        duplicate ||= down.has(n.finger);
        down.set(n.finger, n);
      }
      const pose = placeHand(down, side === "RH" ? 1 : -1, scale, t, this.poses.at(-1));
      pose.ambiguous = ambiguous;
      pose.conflict = duplicate;
      this.poses.push(pose);
    }
    groupRuns(this.poses, side === "RH" ? 1 : -1, scale);
    for (let i = 1; i < this.poses.length; i++) {
      const a = this.poses[i - 1],
        b = this.poses[i];
      if (!a.down.size || !b.down.size) continue;
      let leap = 0;
      let held = false,
        swap = false;
      for (const n of a.down.values()) {
        const dest = b.down.get(n.finger);
        if (dest === n) held = true;
        if (n.offsetX !== undefined) swap = true;
        // A re-strike with a different finger still needs the key to
        // return. Only a substitution on the same note should sustain it.
        if (
          dest !== n &&
          [...b.down.values()].some((other) => other.midi === n.midi && !other.substitution)
        ) {
          (a.resetKeys ??= new Set()).add(n.midi);
        }
        if (dest && n.midi !== dest.midi) {
          leap = Math.max(leap, Math.abs(keyX(n.midi) - keyX(dest.midi)));
        }
      }
      const shift = Math.hypot(b.x - a.x, b.y - a.y);
      // A white-key finger can snag the raised key behind it if the
      // wrist retreats before the raised outer notes have been released.
      const retreat = (a.blackEdges || a.resetKeys) && b.y < a.y - 20;
      const verticalLanding = b.blackEdges && !a.resetKeys;
      if (held || swap || (!verticalLanding && !retreat && leap < 20 && shift < 68)) continue;
      // Budget the movement between a constant-acceleration reversal
      // (4 * distance / duration²) and cubic easing (6 * distance / duration²).
      // The motor still enforces the force limit for short, infeasible gaps.
      const accel = wristAcceleration(scale);
      const duration = Math.max(0.023, Math.sqrt((4.5 * shift) / accel), shift / 2600, leap / 3000);
      // Land vertically when both outer pads need the narrow exposed
      // surfaces of black keys. A lateral arrival can catch the front edge.
      a.flight = Math.min(0.21, duration + 0.01 + landingTime(b), (b.time - a.time) * 0.67);
    }
    const rest = placeHand(new Map(), side === "RH" ? 1 : -1, scale, -Infinity, this.poses[0]);
    if (!this.poses.length) {
      rest.y += 240;
      rest.tips.forEach((p) => (p.y += 240));
    }
    this.poses.unshift(rest);
  }

  at(time: number) {
    let i = 0,
      hi = this.poses.length;
    while (i + 1 < hi) {
      const mid = (i + hi) >> 1;
      if (this.poses[mid].time <= time) i = mid;
      else hi = mid;
    }
    return i;
  }

  goal(time: number): Target {
    const i = this.at(time);
    const goal = this.prepare(time, i);
    const pose = this.poses[i],
      prev = this.poses[i - 1];
    const age = time - pose.time;
    // Finish lifting before folding the hand into its resting shape.
    // A lateral snap here can bounce a curled finger back onto the key.
    const relax = Math.min(0.065, (this.poses[i + 1]?.time ?? Infinity) - pose.time);
    if (!prev?.down.size || pose.down.size || age >= relax) return goal;
    const tips = goal.tips.slice();
    const delay = Math.min(0.009, relax * 0.2);
    const u = ease((age - delay) / (relax - delay));
    for (const f of digits) {
      const old = prev.tips[f],
        rest = tips[f];
      if (!prev.down.has(f)) {
        // Keep the spaces between the played fingers open until they
        // clear the key. Closing an idle digit early crosses its neighbour.
        tips[f] = midpoint(old, rest, ease((u - 0.25) / 0.75));
        continue;
      }
      const p = midpoint(old, rest, u);
      p.z = mix(mix(old.z, 33, ease((this.liftLead(prev, f) + age) / 0.018)), rest.z, u);
      tips[f] = p;
    }
    return { ...goal, tips };
  }

  private liftLead(pose: Pose, f: Finger) {
    if (pose.resetKeys?.has(pose.down.get(f)!.midi)) {
      // A white key has a heavier, slower action. Include enough time
      // for the pad to disengage before the spring starts returning it.
      return (isBlackKey(pose.down.get(f)!.midi) ? 0.046 : 0.054) + (f === 1 ? 0.004 : 0);
    }
    if (f !== 1 || pose.down.size === 1) return 0.008;
    return isBlackKey(pose.down.get(f)!.midi) ? 0.01 : 0.009;
  }

  private prepare(time: number, i: number): Target {
    const current = this.poses[i],
      next = this.poses[i + 1];
    if (!next) return current;
    const dt = next.time - time;
    const flight = current.flight;
    const prep =
      flight ??
      Math.min(current.down.size && next.down.size ? 0.112 : 0.16, (next.time - current.time) * 0.72);
    if (dt > prep) return current;
    const rise = flight ? Math.min(0.01, flight * 0.16) : 0;
    const settle = flight ? Math.min(landingTime(next), flight * 0.45) : 0.021;
    const duration = Math.max(0.005, prep - rise - settle);
    const phase = (prep - rise - dt) / duration;
    const shift = ease(phase);
    const goal: Target = {
      ...midpoint(current, next, shift),
      yaw: mix(current.yaw, next.yaw, shift),
      pitch: mix(current.pitch, next.pitch, shift),
      tips: [point()],
    };
    if (flight) {
      const before = ease(phase - STEP / duration);
      const earlier = ease(phase - (2 * STEP) / duration);
      const delta = (rate: number) =>
        point((next.x - current.x) * rate, (next.y - current.y) * rate, (next.z - current.z) * rate);
      goal.transport = {
        end: next,
        velocity: delta((shift - before) / STEP),
        acceleration: delta((shift - 2 * before + earlier) / STEP ** 2),
      };
    }
    for (const f of digits) {
      const a = current.down.get(f),
        b = next.down.get(f);
      const old = current.tips[f],
        dest = next.tips[f];
      if (flight) {
        const p = midpoint(old, dest, shift);
        const raised = a ? mix(old.z, 30, ease((flight - dt) / 0.021)) : old.z;
        const reset = b && current.resetKeys?.has(b.midi);
        const resetDelay = this.scale < 1 ? 0.011 : 0.006;
        const lead = (f === 1 ? 0.046 : 0.035) - (reset ? resetDelay : 0);
        p.z = b ? mix(raised, dest.z, ease((lead - dt) / 0.032)) : mix(raised, dest.z, shift);
        goal.tips.push(p);
        continue;
      }
      if (a && a === b) goal.tips.push(midpoint(old, dest, shift));
      else if (a && b) {
        if (a.midi === b.midi) {
          // Let the action reset, then accelerate toward the very same key.
          const lift = ease((this.liftLead(current, f) - dt) / 0.017);
          const lead = f === 1 ? 0.032 + (this.scale - 1) * 0.032 : 0.024 + (this.scale - 1) * 0.008;
          const land = ease((lead - dt) / 0.022);
          const p = midpoint(old, dest, lift);
          p.z += 23 * lift * (1 - land);
          goal.tips.push(p);
          continue;
        }
        // For a leap let the finger travel with the wrist after lift-off.
        // Sliding a low fingertip after the wrist has arrived can wedge the
        // pad against the side of a black key.
        const transit = Math.min(prep, 0.055 + 0.00022 * Math.abs(dest.x - old.x));
        const lift = ease((transit - dt) / 0.022);
        const u = ease((transit - 0.009 - dt) / Math.max(0.008, transit - 0.042));
        const p = midpoint(old, dest, u);
        const lead = f === 1 ? 0.045 : 0.035;
        p.z = mix(mix(old.z, 28, lift), dest.z, ease((lead - dt) / 0.031));
        goal.tips.push(p);
      } else if (a) {
        const lift = ease((this.liftLead(current, f) - dt) / 0.018);
        const exit = current.resetKeys?.has(a.midi) ? this.liftLead(current, f) - 0.01 : 0.009;
        const p = next.down.size ? midpoint(old, dest, ease((exit - dt) / 0.018)) : { ...old };
        p.z = mix(old.z, Math.max(33, dest.z), lift);
        goal.tips.push(p);
      } else if (b) {
        const p = midpoint(
          old,
          dest,
          ease((Math.min(0.13, prep) - dt) / Math.max(0.01, Math.min(0.13, prep) - 0.045))
        );
        // Compensate for actuator lag until the key crosses its strike
        // threshold. The shorter fingers accelerate faster than the thumb.
        const thumbDelay =
          next.down.size >= 4 ? (current.down.size ? -4 : -2) : next.down.size > 1 ? 0 : 1;
        const black = isBlackKey(b.midi);
        let offset = f === 1 ? (black ? 2 : thumbDelay) : black ? 7 : 6;
        if (black && next.down.size === 1) {
          if (f === 1) offset += this.scale < 1 ? 4 : 2;
          if (f === 5) offset += 1;
        }
        if (black && f === 2 && this.scale < 1 && next.down.size === 2 && !next.wide) offset--;
        // The incoming finger has less key travel left after a partial
        // return than after a full rest.
        if (current.resetKeys?.has(b.midi)) {
          offset += 1.6;
          if (black && f === 1 && next.down.size > 1) offset += 2;
        }
        if (next.blackEdges) {
          if (f === 1) offset -= 3 * clamp((this.scale - 0.82) / 0.18, 0, 1);
          else offset += black ? -1 : 1;
          if (next.down.size >= 4) {
            if (f === 1 && this.scale < 1) offset += 2;
            if (!black) offset--;
          }
        } else if (!black && next.wide && (f === 1 || f === 5)) offset--;
        p.z = mix(Math.max(old.z, 24), dest.z, ease((0.048 - offset * STEP - dt) / 0.032));
        goal.tips.push(p);
      } else goal.tips.push(next.down.size ? midpoint(old, dest, shift) : old);
    }
    return goal;
  }
}

export function scoreTracks(index: HandPostureIndex) {
  const forHand = (hand: Hand) => {
    const data = hand === "RH" ? index.rh : index.lh;
    const notes: Stroke[] = data.windows.map((w) => ({
      finger: w.finger,
      midi: w.ev.midi,
      start: w.onsetSec,
      end: w.fingerEndSec,
      ambiguous: w.ambiguousRoll,
    }));
    const prior = new Map<string, Stroke>();
    for (const [i, w] of data.windows.entries()) {
      const a = prior.get(w.ev.noteUid),
        b = notes[i];
      if (a && b.start === a.end && b.finger !== a.finger) {
        b.substitution = true;
        const side = (hand === "RH" ? 1 : -1) * Math.sign(b.finger - a.finger);
        const offset = isBlackKey(b.midi) ? 2 : 4;
        a.offsetX = -side * offset;
        b.offsetX = side * offset;
        const front = a.finger < b.finger ? a : b;
        const back = a.finger < b.finger ? b : a;
        front.offsetY = 4;
        back.offsetY = -10;
      }
      prior.set(w.ev.noteUid, b);
    }
    return new HandTrack(notes, hand, SPAN_PRESET_SCALE[index.spanPreset]);
  };
  return { RH: forHand("RH"), LH: forHand("LH") };
}

export interface Validation {
  invalidHands: Set<Hand>;
  /** Only the display may retain a mistimed but recognisable transfer. */
  hiddenHands: Set<Hand>;
  unorderedHands: Set<Hand>;
  missing: Stroke[];
  extra: number[];
  ambiguous: boolean;
  overlap: number;
}

function nearLanding(tip: Point, pose: Pose, finger: Finger, world: PianoWorld) {
  const note = pose.down.get(finger);
  if (!note) return false;
  const key = world.keys[note.midi - 21];
  const target = pose.tips[finger];
  return (
    !!key &&
    Math.abs(tip.x - target.x) <= key.halfWidth &&
    Math.abs(tip.y - target.y) < 12 &&
    Math.abs(tip.z - target.z) < 20
  );
}

const warmupTicks = Math.round(0.3 / STEP);
const approachTicks = Math.round(0.05 / STEP);

function approach(goals: Goals, amount: number) {
  const lift = (target: Target) => ({
    ...target,
    tips: target.tips.map((p) => ({ ...p, z: mix(p.z, Math.max(p.z, 25), amount) })),
  });
  return { RH: lift(goals.RH), LH: lift(goals.LH) };
}

export class PianoMotion {
  // Keep complete simulation states (including velocities and the previous
  // collision samples) for recently visited score intervals.
  private readonly states = new Map<number, { tick: number; world: PianoWorld }>();
  constructor(
    readonly tracks: Record<Hand, HandTrack>,
    readonly preset: SpanPreset
  ) {}
  goals(t: number): Goals {
    const goals = { RH: this.tracks.RH.goal(t), LH: this.tracks.LH.goal(t) };
    const s = SPAN_PRESET_SCALE[this.preset];
    const gap = Math.abs(goals.RH.x - goals.LH.x);
    // Withdraw idle thumbs when both hands converge in the same register.
    // Never move an assigned contact to resolve interference.
    if (gap < 140 * s) {
      for (const hand of ["RH", "LH"] as const) {
        const pose = goals[hand],
          thumb = pose.tips[1];
        if (thumb.z < 15) continue;
        const weight = ease((140 - gap / s) / 49) * ease((thumb.z - 15) / 10);
        const tips = pose.tips.slice();
        tips[1] = midpoint(
          thumb,
          point(pose.x + (hand === "RH" ? -30 : 30) * s, pose.y - 63 * s, 20),
          weight
        );
        goals[hand] = { ...pose, tips };
      }
    }
    return goals;
  }
  // Canonical overlapping simulation intervals make a seek independent of
  // RAF history. Allow for a 50 ms approach plus up to 210 ms of preparation.
  at(time: number) {
    const end = Math.floor(time / STEP + 1e-7);
    const start = Math.floor((end + 60) / 240) * 240 - 60;
    let state = this.states.get(start);
    if (!state || state.tick > end) {
      const tick = start - warmupTicks;
      const goals = this.goals(tick * STEP);
      // At a random seek all keys start at rest. Placing already flexed
      // fingers inside them creates an unphysical impulse and can wedge
      // a pad against a raised key for the rest of the held note.
      state = { tick, world: new PianoWorld(approach(goals, 1), this.preset) };
      this.states.set(start, state);
      if (this.states.size > 12) this.states.delete(this.states.keys().next().value!);
    }
    while (state.tick < end) {
      const goals = this.goals(++state.tick * STEP);
      const elapsed = state.tick - (start - warmupTicks);
      state.world.step(
        elapsed < approachTicks ? approach(goals, ease(1 - elapsed / approachTicks)) : goals
      );
    }
    return state.world;
  }
  check(time: number, world: PianoWorld): Validation {
    const missing: Stroke[] = [],
      extra: number[] = [];
    const expected = new Set<number>();
    const invalidHands = new Set<Hand>();
    const hiddenHands = new Set<Hand>();
    const unorderedHands = new Set<Hand>();
    for (const hand of ["RH", "LH"] as const) {
      const track = this.tracks[hand],
        index = track.at(time),
        pose = track.poses[index],
        next = track.poses[index + 1];
      if (pose.ambiguous) unorderedHands.add(hand);
      if (pose.ambiguous || pose.conflict || world.overlap[hand] > 5) {
        invalidHands.add(hand);
        hiddenHands.add(hand);
      }
      let goal: Target | undefined;
      for (const n of pose.down.values()) {
        expected.add(n.midi);
        const k = world.keys[n.midi - 21];
        if (
          !k ||
          k.depth < 0.6 * travel(k.black) ||
          !world.contacts.some(
            (c) =>
              c.hand === hand && c.finger === n.finger && c.midi === n.midi && c.tip && c.force > 0.01
          )
        ) {
          missing.push(n);
          invalidHands.add(hand);
          // Keep a real lift/landing visible, flagged as a mismatch. An
          // unexplained loss of pressure during a hold is not a transfer.
          const tip = world.hands[hand].fingers[n.finger - 1].tip;
          const target = pose.tips[n.finger];
          // During a repeat the same finger descends again before the
          // old contact window ends. Show both sides of that approach.
          const landing =
            (time - n.start <= 0.016 && nearLanding(tip, pose, n.finger, world)) ||
            (next?.time === n.end && n.end - time <= 0.016 && nearLanding(tip, next, n.finger, world));
          const lifting =
            next?.time === n.end &&
            (goal ??= track.goal(time)).tips[n.finger].z > target.z + 1 &&
            tip.z > target.z;
          if (!lifting && !landing) hiddenHands.add(hand);
        }
      }
    }
    for (const k of world.keys) {
      if (expected.has(k.midi) || k.depth < 0.6 * travel(k.black)) continue;
      const hits = world.contacts.filter((c) => c.midi === k.midi && c.force > 0.01);
      if (hits.length) extra.push(k.midi);
      for (const hit of hits) {
        invalidHands.add(hit.hand);
        hiddenHands.add(hit.hand);
      }
    }
    return {
      missing,
      extra,
      ambiguous: unorderedHands.size > 0,
      overlap: world.maxOverlap,
      invalidHands,
      hiddenHands,
      unorderedHands,
    };
  }
}
