import type { Finger, Hand, SpanPreset } from "../domain/types";
import {
  contactInsetMm,
  getFingerReachMm,
  REAL_WHITE_KEY_WIDTH_MM,
} from "../solver/handKinematics";
import type { HandPostureIndex } from "../components/handPostureModel";
import { getMaxSpan, isBlackKey, keyPos, SPAN_PRESET_SCALE } from "../solver/keyboard";
import {
  MAX_OVERLAP_MM,
  PianoWorld,
  STEP,
  bases,
  clamp,
  digits,
  distance,
  fingerClearanceProbe,
  keyTop,
  keyX,
  point,
  preferredReach,
  radius,
  rearBounds,
  travel,
  wristAcceleration,
  type Collision,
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
  /** Digits sharing this wrist position during a run, including upcoming attacks. */
  runFingers?: ReadonlySet<Finger>;
  ambiguous: boolean;
  conflict?: boolean;
  flight?: { duration: number; rise: number; settle: number; arcZ?: number };
  resetKeys?: Set<number>;
  blackEdges: boolean;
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

// Rise at the knuckle line for the nominal -0.025 rad wrist pitch.
const knuckleRise = 1.8;

// Plan a near-vertical attack and a more open arc while hovering. The
// lateral component of a spread finger already uses some of its reach.
function forwardReach(f: Finger, scale: number, across: number, drop: number, hovering: boolean) {
  const angle = hovering ? (70 * Math.PI) / 180 : Math.PI / 2;
  const reach = preferredReach(f, scale, drop, angle);
  return Math.sqrt(Math.max(0, reach * reach - across * across));
}

function placeHand(
  down: Map<Finger, Stroke>,
  dir: number,
  scale: number,
  time: number,
  prev?: Pose,
  crowdedRun = false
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
  // In a chromatic run the raised fingers need room to uncurl beside
  // the moving ones. Keep the white-key knuckles farther behind the pads.
  const whiteForward = crowdedRun && !blackEdges ? 23 * scale : 13 - 10 * stretch;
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
    // Until the transfer, an outgoing finger still has to reach its old
    // key. Limit the preferred wrist retreat to the far side of its reach
    // sphere. An impossible transfer is handled by the lift planner below.
    let retreatLimit = Infinity;
    if (prev && !mixed) {
      for (const [f, note] of prev.down) {
        if (down.has(f) || pressed.some((n) => n.midi === note.midi)) continue;
        const tip = prev.tips[f];
        const root = bases[f];
        const dx = tip.x - cx - root.x * dir * scale;
        const dz = cz + (root.z + knuckleRise) * scale - tip.z;
        const available = getFingerReachMm(f, scale) ** 2 - dx * dx - dz * dz;
        if (available > 0) {
          const limit = tip.y - root.y * scale + Math.sqrt(available);
          retreatLimit = Math.min(retreatLimit, Math.max(cy, limit));
        }
      }
    }
    const anchors = pressed.map((n) => {
      const f = n.finger;
      const root = bases[f];
      const black = isBlackKey(n.midi);
      const targetX = xFor(n);
      const targetY = yFor(n);
      // The thumb lands on its side. Mixed chords need the knuckles closer
      // to the keys to clear the raised fronts between white notes.
      let preferredY = -Infinity;
      if (f !== 1 && !mixed) {
        const drop = cz + (root.z + knuckleRise - radius[f]) * scale - keyTop(black) + travel(black);
        // Use the neutral palm here so rotating the wrist cannot artificially
        // increase horizontal reach at the expense of the arch.
        const across = targetX - cx - root.x * dir * scale;
        const depth = targetY - root.y * scale + forwardReach(f, scale, across, drop, false);
        preferredY = Math.min(depth, retreatLimit);
      }
      return { f, root, black, targetX, targetY, preferredY };
    });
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
      for (const { f, root, black, targetX, targetY, preferredY } of anchors) {
        const dx = targetX - x - (root.x * dir * c - root.y * r) * scale;
        const forward = y + (root.y * c + root.x * dir * r) * scale - targetY;
        const dz = z + (root.z + knuckleRise) * scale - keyTop(black) - radius[f] * scale + travel(black) + 3;
        const len = getFingerReachMm(f, scale);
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
        cost += Math.max(0, (black ? 7 : whiteForward) - forward) ** 2;
        cost += 1100 * Math.max(0, angle - (f === 1 ? 1.45 : 1.03)) ** 2;
        if (f === 1) cost += 0.04 * Math.max(0, 70 * scale - span) ** 2;
        if (preferredY > y) cost += 0.18 * (1 - reach) * (preferredY - y) ** 2;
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
  const tuckedY = [0, 0, -45, -52, -43, -25],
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
      const height = 25 + 4 * reach + (f === 3 ? 3 : 0) + curl * 13;
      const drop = cz + (bases[f].z + knuckleRise) * scale - height;
      const across = (restX[f] - bases[f].x) * scale;
      const restY = mixed
        ? tuckedY[f]
        : bases[f].y - forwardReach(f, scale, across, drop, true) / scale;
      const y = mix(mix(restY, openY[f], reach), -11, curl);
      tips.push(point(cx + dir * x * scale, cy + y * scale, height));
    }
  }
  return {
    time,
    down,
    blackEdges,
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
      const keys = [...span.values()].map((n) => keyPos(n.midi));
      const crowded = keys.some((x) => keys.some((y) => y > x && y - x < 1));
      const shape = placeHand(span, dir, scale, first.time, undefined, crowded);
      const relaxed = crowded ? placeHand(new Map(), dir, scale, first.time, shape) : null;
      const runFingers = new Set(span.keys());
      for (let k = i; k < j; k++) {
        const { down, time } = poses[k];
        const tips = shape.tips.map((p, f) => {
          if (down.has(f as Finger)) return p;
          // Hover partway back toward the natural finger spacing.
          const x = relaxed ? mix(p.x, relaxed.tips[f].x, 0.5) : p.x;
          return { ...p, x, z: Math.max(25, p.z) };
        });
        poses[k] = { ...shape, time, down, tips, runFingers };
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

// Without a lift the wrist arrives before the outgoing finger releases.
// Check the old contact in the new wrist frame, including the hand's scale.
function canStayDown(tip: Point, f: Finger, wrist: Target, dir: number, scale: number) {
  const dx = tip.x - wrist.x,
    dy = tip.y - wrist.y,
    dz = tip.z - wrist.z;
  const c = Math.cos(wrist.yaw),
    s = Math.sin(wrist.yaw);
  const cp = Math.cos(wrist.pitch),
    sp = Math.sin(wrist.pitch);
  const base = bases[f];
  const back = dy * c - dx * s;
  const across = (dx * c + dy * s) * dir - base.x * scale;
  const forward = (base.y - 73) * scale - (back * cp + dz * sp);
  const drop = base.z * scale - (dz * cp - back * sp);
  return forward >= 0 && Math.hypot(across, forward, drop) <= getFingerReachMm(f, scale);
}

// Budget between a constant-acceleration reversal (4d/t²) and cubic easing
// (6d/t²). The wrist motor still enforces its force limit on short moves.
function wristTransit(distance: number, scale: number) {
  return Math.max(Math.sqrt((4.5 * distance) / wristAcceleration(scale)), distance / 2600);
}

export class HandTrack {
  readonly poses: Pose[] = [];
  private readonly dir: number;
  constructor(
    strokes: Stroke[],
    readonly side: Hand,
    private readonly scale: number
  ) {
    const dir = (this.dir = side === "RH" ? 1 : -1);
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
      const pose = placeHand(down, dir, scale, t, this.poses.at(-1));
      pose.ambiguous = ambiguous;
      pose.conflict = duplicate;
      this.poses.push(pose);
    }
    groupRuns(this.poses, dir, scale);
    for (let i = 1; i < this.poses.length; i++) {
      const a = this.poses[i - 1],
        b = this.poses[i];
      if (!a.down.size || !b.down.size) continue;
      let leap = 0;
      let held = false,
        needsLift = false,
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
        if (!dest && !a.resetKeys?.has(n.midi)) {
          needsLift ||= !canStayDown(a.tips[n.finger], n.finger, b, dir, scale);
        }
      }
      const shift = Math.hypot(b.x - a.x, b.y - a.y);
      // A white-key finger can snag the raised key behind it if the
      // wrist retreats before the raised outer notes have been released.
      const retreat = (a.blackEdges || a.resetKeys) && b.y < a.y - 20;
      const verticalLanding = b.blackEdges && !a.resetKeys;
      if (held || swap || (!needsLift && !verticalLanding && !retreat && leap < 20 && shift < 68)) continue;
      const transit = Math.max(0.023, wristTransit(shift, scale), leap / 3000);
      // For a single new note, let the fingers finish lifting as the wrist accelerates.
      // Repeats need a reset and chords need a steadier vertical landing,
      // particularly with both outer pads on the edges of black keys.
      const single = b.down.size === 1 && !a.resetKeys;
      const rise = single ? 0.005 : 0.01;
      const settle = single ? 0.016 : b.blackEdges ? 0.045 : 0.02;
      const duration = Math.min(0.21, transit + rise + settle, (b.time - a.time) * 0.67);
      a.flight = {
        duration,
        rise: Math.min(rise, duration * 0.16),
        settle: Math.min(settle, duration * 0.45),
      };
    }
    const rest = placeHand(new Map(), dir, scale, -Infinity, this.poses[0]);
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

  goal(
    time: number,
    corrections?: ReadonlyMap<Stroke, number>,
    poses: readonly Pose[] = this.poses,
    fit?: (pose: Pose) => Pose
  ): Target {
    const i = this.at(time);
    const pose = fit ? fit(poses[i]) : poses[i];
    const prev = fit && poses[i - 1] ? fit(poses[i - 1]) : poses[i - 1];
    const next = fit && poses[i + 1] ? fit(poses[i + 1]) : poses[i + 1];
    const goal = this.prepare(time, pose, next, corrections);
    const age = time - pose.time;
    // A planned flight to rest has already lifted the fingers. Otherwise
    // finish lifting before folding the hand into its resting shape.
    // A lateral snap here can bounce a curled finger back onto the key.
    const relax = Math.min(0.065, (next?.time ?? Infinity) - pose.time);
    if (!prev?.down.size || prev.flight || pose.down.size || age >= relax) return goal;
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

  private prepare(
    time: number,
    current: Pose,
    next: Pose | undefined,
    corrections?: ReadonlyMap<Stroke, number>
  ): Target {
    if (!next) return current;
    const dt = next.time - time;
    const flight = current.flight;
    const prep =
      flight?.duration ??
      Math.min(current.down.size && next.down.size ? 0.112 : 0.16, (next.time - current.time) * 0.72);
    if (dt > prep) return current;
    const rise = flight?.rise ?? 0;
    const settle = flight?.settle ?? 0.021;
    const duration = Math.max(0.005, prep - rise - settle);
    const phase = (prep - rise - dt) / duration;
    const shift = ease(phase);
    const arcZ = flight?.arcZ ?? 0;
    const bell = (u: number) => 4 * u * (1 - u);
    const arc = arcZ * bell(shift);
    const goal: Target = {
      ...midpoint(current, next, shift),
      yaw: mix(current.yaw, next.yaw, shift),
      pitch: mix(current.pitch, next.pitch, shift),
      tips: [point()],
    };
    goal.z += arc;
    if (current.forearmPitch !== undefined || next.forearmPitch !== undefined || arcZ > 0) {
      const fp0 = current.forearmPitch ?? 0.02 + current.pitch * 0.35;
      const fp1 = next.forearmPitch ?? 0.02 + next.pitch * 0.35;
      goal.forearmPitch = clamp(
        mix(fp0, fp1, shift) + (arcZ > 0 ? 0.22 * bell(shift) : 0),
        -0.4,
        0.6
      );
    }
    if (current.forearmYaw !== undefined || next.forearmYaw !== undefined) {
      const fy0 = current.forearmYaw ?? this.dir * 0.12 + current.yaw * 0.35;
      const fy1 = next.forearmYaw ?? this.dir * 0.12 + next.yaw * 0.35;
      goal.forearmYaw = clamp(mix(fy0, fy1, shift), -0.84, 0.84);
    }
    if (flight) {
      const before = ease(phase - STEP / duration);
      const earlier = ease(phase - (2 * STEP) / duration);
      const arcBefore = arcZ * bell(before);
      const arcEarlier = arcZ * bell(earlier);
      const velRate = (shift - before) / STEP;
      const accRate = (shift - 2 * before + earlier) / STEP ** 2;
      goal.transport = {
        end: next,
        velocity: point(
          (next.x - current.x) * velRate,
          (next.y - current.y) * velRate,
          (next.z - current.z) * velRate + (arc - arcBefore) / STEP
        ),
        acceleration: point(
          (next.x - current.x) * accRate,
          (next.y - current.y) * accRate,
          (next.z - current.z) * accRate + (arc - 2 * arcBefore + arcEarlier) / STEP ** 2
        ),
      };
    }
    for (const f of digits) {
      const a = current.down.get(f),
        b = next.down.get(f);
      const old = current.tips[f],
        dest = next.tips[f];
      const correction = b ? (corrections?.get(b) ?? 0) : 0;
      if (flight) {
        const p = midpoint(old, dest, shift);
        const raised = a ? mix(old.z, 30, ease((prep - dt) / 0.021)) : old.z;
        const reset = b && current.resetKeys?.has(b.midi);
        const resetDelay = this.scale < 1 ? 0.011 : 0.006;
        const lead = (f === 1 ? 0.046 : 0.035) - (reset ? resetDelay : 0);
        const land = ease((lead + correction - dt) / 0.032);
        p.z = b ? mix(raised, dest.z, land) : mix(raised, dest.z, shift);
        if (arc > 0) p.z += arc * (b ? 1 - land : 1);
        goal.tips.push(p);
        continue;
      }
      if (a && a === b) goal.tips.push(midpoint(old, dest, shift));
      else if (a && b) {
        if (a.midi === b.midi) {
          // Let the action reset, then accelerate toward the very same key.
          const lift = ease((this.liftLead(current, f) - dt) / 0.017);
          const lead = f === 1 ? 0.032 + (this.scale - 1) * 0.032 : 0.024 + (this.scale - 1) * 0.008;
          const land = ease((lead + correction - dt) / 0.022);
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
        p.z = mix(mix(old.z, 28, lift), dest.z, ease((lead + correction - dt) / 0.031));
        goal.tips.push(p);
      } else if (a) {
        const lead = this.liftLead(current, f);
        const lift = ease((lead - dt) / 0.018);
        // On a re-strike, clear the incoming finger as soon as the pad lifts.
        const exit = current.resetKeys?.has(a.midi) ? lead - 0.004 : 0.009;
        const p = next.down.size ? midpoint(old, dest, ease((exit - dt) / 0.018)) : { ...old };
        p.z = mix(old.z, Math.max(33, dest.z), lift);
        goal.tips.push(p);
      } else if (b) {
        const ready = ease((Math.min(0.13, prep) - dt) / Math.max(0.01, Math.min(0.13, prep) - 0.045));
        const p = midpoint(old, dest, ready);
        // When moving in towards the black keys, open the fingers in the
        // wrist frame. Reaching over a held finger before the wrist arrives
        // can wedge the new pad against the side of the neighbouring key.
        p.y += Math.max(0, goal.y - mix(current.y, next.y, ready));
        const lead = f === 1 ? 0.044 : 0.036;
        p.z = mix(Math.max(old.z, 24), dest.z, ease((lead + correction - dt) / 0.032));
        goal.tips.push(p);
      } else goal.tips.push(next.down.size ? midpoint(old, dest, shift) : old);
    }
    // During a legato transfer the wrist can arrive while a pad is still
    // down. Let its idle neighbours follow the releasing finger until they
    // can move with the wrist. Keep both endpoint poses and all contacts.
    if (!flight && next.down.size) {
      for (const f of current.down.keys()) {
        if (next.down.has(f)) continue;
        for (const j of digits) {
          if (Math.abs(f - j) !== 1 || current.down.has(j) || next.down.has(j)) continue;
          const before = current.tips[j].x - current.tips[f].x;
          const after = next.tips[j].x - next.tips[f].x;
          if (before * after <= 0) continue;
          const dir = Math.sign(before);
          const width = (radius[f] + radius[j]) * this.scale * 1.3;
          const gap = Math.min(Math.abs(before), Math.abs(after), width);
          const separation = dir * (goal.tips[j].x - goal.tips[f].x);
          if (separation < gap) goal.tips[j].x += dir * (gap - separation);
        }
      }
    }
    return goal;
  }
}

// Wrist spacing in mm for the M profile. Once the thumbs are fully tucked,
// a resting hand needs to move out of the other hand's path.
const openGap = 140;
const tuckedGap = 91;

function shiftWrist(pose: Pose, dx: number): Pose {
  return {
    ...pose,
    x: pose.x + dx,
    tips: pose.tips.map((p, f) => (pose.down.has(f as Finger) ? p : { ...p, x: p.x + dx })),
  };
}

// Find the other wrist's closest approach during each rest, including
// approaches after a gap. Keep the input tracks and contact times intact.
function planRestClearance(track: HandTrack, other: HandTrack, dir: number, scale: number) {
  const poses = track.poses.slice();
  for (let i = 1; i + 1 < poses.length; i++) {
    const hold = poses[i],
      rest = poses[i + 1];
    if (!hold.down.size || rest.down.size || hold.ambiguous || hold.conflict || rest.ambiguous) continue;
    const until = poses[i + 2]?.time ?? Infinity;
    let gap = Infinity;
    for (let k = other.at(rest.time); k < other.poses.length && other.poses[k].time < until; k++) {
      const p = other.poses[k];
      if (p.down.size) gap = Math.min(gap, dir * (rest.x - p.x));
    }
    if (gap >= tuckedGap * scale) continue;

    // Open the wrist before the handoff only if every held pad can stay on its key.
    const open = shiftWrist(hold, dir * 30 * scale);
    const start = [...hold.down.keys()].every((f) => canStayDown(hold.tips[f], f, open, dir, scale))
      ? open
      : hold;
    const end = shiftWrist(rest, dir * (openGap * scale - gap));
    const transit = wristTransit(Math.abs(end.x - start.x), scale);
    const duration = Math.min(0.21, Math.max(0.055, transit + 0.01), (rest.time - hold.time) * 0.67);
    poses[i] = {
      ...start,
      flight: { duration, rise: duration * 0.16, settle: 0 },
    };
    poses[i + 1] = end;
  }
  return poses;
}

type Probe = ReturnType<typeof fingerClearanceProbe>;

function measurePoseFit(probe: Probe, pose: Pose) {
  probe.pose(pose);
  let maxErr = 0;
  for (const [f] of pose.down) {
    maxErr = Math.max(maxErr, distance(probe.fingers[f - 1].tip, pose.tips[f]));
  }
  let maxOv = 0;
  for (const f of digits) maxOv = Math.max(maxOv, probe.overlap(f));
  return { maxErr, maxOv };
}

function poseFits(
  probe: Probe,
  pose: Pose,
  baseErr: number,
  baseOv: number,
  dir: number,
  scale: number
) {
  for (const [f] of pose.down) {
    if (!canStayDown(pose.tips[f], f, pose, dir, scale)) return false;
  }
  const fit = measurePoseFit(probe, pose);
  return fit.maxErr <= Math.max(1.2, baseErr + 0.35) && fit.maxOv <= Math.max(MAX_OVERLAP_MM, baseOv + 0.2);
}

function nearestNonCrossingX(
  rhPoses: readonly Pose[],
  lhPoses: readonly Pose[],
  rIdx: number,
  lIdx: number,
  scale: number
) {
  let rhRef = rhPoses[rIdx].x;
  let lhRef = lhPoses[lIdx].x;
  for (let d = 1; d < Math.max(rhPoses.length, lhPoses.length); d++) {
    for (const sign of [-1, 1]) {
      const ri = clamp(rIdx + sign * d, 0, rhPoses.length - 1);
      const li = clamp(lIdx + sign * d, 0, lhPoses.length - 1);
      const r = rhPoses[ri],
        l = lhPoses[li];
      if (r.down.size && l.down.size && r.x - l.x >= 40 * scale) {
        return { rhRef: r.x, lhRef: l.x };
      }
    }
  }
  return { rhRef, lhRef };
}

function posesOverlapInRegister(r: Pose, l: Pose, scale: number) {
  if (r.x - l.x < 0) return true;
  if (r.x - l.x >= 24 * scale) return false;
  let maxL = -Infinity;
  for (const n of l.down.values()) maxL = Math.max(maxL, n.midi);
  let minR = Infinity;
  for (const n of r.down.values()) minR = Math.min(minR, n.midi);
  return maxL > minR;
}

function chooseOverHand(
  rhPoses: readonly Pose[],
  lhPoses: readonly Pose[],
  rIdx: number,
  lIdx: number,
  scale: number
): Hand {
  const r = rhPoses[rIdx],
    l = lhPoses[lIdx];
  const { rhRef, lhRef } = nearestNonCrossingX(rhPoses, lhPoses, rIdx, lIdx, scale);
  const rhTravel = Math.abs(r.x - rhRef);
  const lhTravel = Math.abs(l.x - lhRef);
  if (Math.abs(lhTravel - rhTravel) > 12 * scale) {
    return lhTravel > rhTravel ? "LH" : "RH";
  }
  const rBlack = [...r.down.values()].some((n) => isBlackKey(n.midi));
  const lBlack = [...l.down.values()].some((n) => isBlackKey(n.midi));
  if (lBlack !== rBlack) return lBlack ? "LH" : "RH";
  if (r.down.size !== l.down.size) return l.down.size < r.down.size ? "LH" : "RH";
  return "LH";
}

function forEachOverlappingPair(
  rhPoses: readonly Pose[],
  lhPoses: readonly Pose[],
  visit: (ri: number, li: number, r: Pose, l: Pose) => void
) {
  let lStart = 0;
  for (let ri = 0; ri < rhPoses.length; ri++) {
    const r = rhPoses[ri];
    if (!r.down.size || r.ambiguous || r.conflict) continue;
    const rEnd = rhPoses[ri + 1]?.time ?? Infinity;
    while (lStart + 1 < lhPoses.length && (lhPoses[lStart + 1]?.time ?? Infinity) <= r.time) lStart++;
    for (let li = lStart; li < lhPoses.length; li++) {
      const l = lhPoses[li];
      if (l.time >= rEnd) break;
      const lEnd = lhPoses[li + 1]?.time ?? Infinity;
      if (lEnd <= r.time || !l.down.size || l.ambiguous || l.conflict) continue;
      visit(ri, li, r, l);
    }
  }
}

/**
 * Separate active hands that share the same register or cross paths, keeping
 * every assigned fingertip contact intact and staying within joint reach.
 */
function planActiveClearance(
  rhInput: Pose[],
  lhInput: Pose[],
  preset: SpanPreset
): Record<Hand, Pose[]> {
  const rh = rhInput.map((p) => ({ ...p, tips: p.tips.slice(), flight: p.flight ? { ...p.flight } : undefined }));
  const lh = lhInput.map((p) => ({ ...p, tips: p.tips.slice(), flight: p.flight ? { ...p.flight } : undefined }));
  const scale = SPAN_PRESET_SCALE[preset];
  const posesByHand: Record<Hand, Pose[]> = { RH: rh, LH: lh };
  const role: Record<Hand, ("over" | "under" | undefined)[]> = {
    RH: new Array(rh.length),
    LH: new Array(lh.length),
  };
  const closeNeed: Record<Hand, number[]> = {
    RH: new Array(rh.length).fill(0),
    LH: new Array(lh.length).fill(0),
  };

  forEachOverlappingPair(rh, lh, (ri, li, r, l) => {
    const gap = r.x - l.x;
    if (posesOverlapInRegister(r, l, scale)) {
      const over = chooseOverHand(rh, lh, ri, li, scale);
      const under: Hand = over === "LH" ? "RH" : "LH";
      role[over][over === "RH" ? ri : li] = "over";
      const uIdx = under === "RH" ? ri : li;
      if (role[under][uIdx] !== "over") role[under][uIdx] = "under";
    } else if (gap < 105 * scale) {
      const need = 105 * scale - gap;
      closeNeed.RH[ri] = Math.max(closeNeed.RH[ri], need);
      closeNeed.LH[li] = Math.max(closeNeed.LH[li], need);
    }
  });

  // Plan vertical crossing arcs when one hand flies across the other's wrist.
  for (const hand of ["RH", "LH"] as const) {
    const dir = hand === "RH" ? 1 : -1;
    const list = posesByHand[hand];
    const other = posesByHand[hand === "RH" ? "LH" : "RH"];
    const otherRole = role[hand === "RH" ? "LH" : "RH"];
    for (let i = 1; i + 1 < list.length; i++) {
      const a = list[i],
        b = list[i + 1];
      if (!b.down.size || a.ambiguous || b.ambiguous || a.conflict || b.conflict) continue;
      let held = false,
        swap = false;
      for (const n of a.down.values()) {
        if (b.down.get(n.finger) === n) held = true;
        if (n.offsetX !== undefined) swap = true;
      }
      if (held || swap) continue;
      const winStart = Math.max(a.time, b.time - 0.24);
      const crosses =
        Math.abs(b.x - a.x) > 25 * scale &&
        other.some((q, qi) => {
          if (!q.down.size || q.ambiguous || q.conflict) return false;
          const qEnd = other[qi + 1]?.time ?? Infinity;
          return (
            q.time < b.time &&
            qEnd > winStart &&
            ((a.x - q.x) * (b.x - q.x) <= 0 || dir * (a.x - q.x) < 0 || dir * (b.x - q.x) < 0)
          );
        });
      if (!crosses && role[hand][i] !== "over" && role[hand][i + 1] !== "over") continue;
      if (role[hand][i] === "under" && role[hand][i + 1] === "under") continue;

      const shift = Math.hypot(b.x - a.x, b.y - a.y);
      const transit = Math.max(0.025, wristTransit(shift, scale));
      const baseDur = a.flight?.duration ?? Math.min(0.22, transit + 0.03, (b.time - a.time) * 0.67);
      const duration = Math.min(0.24, Math.max(baseDur, 0.115), (b.time - a.time) * 0.72);
      const rise = Math.min(a.flight?.rise ?? 0.008, duration * 0.16);
      const settle = Math.min(Math.max(a.flight?.settle ?? 0.022, 0.022), duration * 0.45);
      a.flight = { duration, rise, settle, arcZ: 28 * scale };

      for (let qi = 0; qi < other.length; qi++) {
        const q = other[qi];
        if (!q.down.size || q.ambiguous || q.conflict) continue;
        const qEnd = other[qi + 1]?.time ?? Infinity;
        if (q.time < b.time && qEnd > b.time - duration && otherRole[qi] !== "over") {
          otherRole[qi] = "under";
        }
      }
    }
  }

  for (const hand of ["RH", "LH"] as const) {
    const dir = hand === "RH" ? 1 : -1;
    const probe = fingerClearanceProbe(hand, preset);
    const list = posesByHand[hand];
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p.down.size || p.ambiguous || p.conflict) continue;
      const r = role[hand][i];
      const base = measurePoseFit(probe, p);

      if (r === "over") {
        let fitted: Pose | null = null;
        outer: for (let candZ = Math.max(p.z, 72 * scale); candZ >= p.z - 0.5; candZ -= 3 * scale) {
          for (const candPitch of [0.12, 0.08, 0.18, p.pitch]) {
            const tips = p.tips.map((t, f) =>
              p.down.has(f as Finger) || f === 0
                ? t
                : { ...t, z: Math.max(t.z, candZ - 16 * scale) }
            );
            const cand: Pose = {
              ...p,
              z: candZ,
              pitch: clamp(candPitch, -0.5, 0.55),
              forearmPitch: clamp(0.36, -0.4, 0.6),
              tips,
            };
            if (poseFits(probe, cand, base.maxErr, base.maxOv, dir, scale)) {
              fitted = cand;
              break outer;
            }
          }
        }
        list[i] = fitted ?? { ...p, forearmPitch: clamp(0.36, -0.4, 0.6) };
        const next = list[i + 1];
        if (next && !next.down.size && next.z < list[i].z) {
          next.z = list[i].z;
          next.forearmPitch = list[i].forearmPitch;
          next.tips = next.tips.map((t) => ({ ...t, z: Math.max(t.z, list[i].z - 16 * scale) }));
        }
      } else if (r === "under") {
        let fitted: Pose | null = null;
        for (const candZ of [clamp(Math.min(p.z, 35 * scale), 31 * scale, p.z), p.z]) {
          for (const candPitch of [Math.min(p.pitch, -0.02), p.pitch]) {
            const tips = p.tips.map((t, f) =>
              p.down.has(f as Finger) || f === 0 ? t : { ...t, z: Math.min(t.z, 26) }
            );
            const cand: Pose = {
              ...p,
              z: candZ,
              pitch: clamp(candPitch, -0.5, 0.55),
              forearmPitch: clamp(-0.16, -0.4, 0.6),
              tips,
            };
            if (poseFits(probe, cand, base.maxErr, base.maxOv, dir, scale)) {
              fitted = cand;
              break;
            }
          }
          if (fitted) break;
        }
        list[i] = fitted ?? { ...p, forearmPitch: clamp(-0.16, -0.4, 0.6) };
      } else if (closeNeed[hand][i] > 0 && !(p.flight && list[i + 1] && !list[i + 1].down.size)) {
        const maxShift = Math.min(54 * scale, closeNeed[hand][i] * 0.65);
        let fitted: Pose | null = null;
        for (let shift = maxShift; shift >= 0; shift -= 4 * scale) {
          for (const yawBoost of [0.06 * dir, 0]) {
            const candYaw = clamp(p.yaw + yawBoost, -0.48, 0.48);
            const candX = p.x + dir * shift;
            const tips = p.tips.map((t, f) =>
              p.down.has(f as Finger) || f === 0 ? t : { ...t, x: t.x + dir * shift }
            );
            const cand: Pose = {
              ...p,
              x: candX,
              yaw: candYaw,
              forearmYaw: clamp(dir * 0.16 + candYaw * 0.35, -0.84, 0.84),
              tips,
            };
            if (poseFits(probe, cand, base.maxErr, base.maxOv, dir, scale)) {
              fitted = cand;
              break;
            }
          }
          if (fitted) break;
        }
        if (fitted) {
          list[i] = fitted;
          const next = list[i + 1];
          if (next && !next.down.size && dir * (next.x - fitted.x) < 0) {
            list[i + 1] = shiftWrist(next, fitted.x - next.x);
          }
          const prev = list[i - 1];
          if (prev && prev.down.size && !prev.flight && !prev.ambiguous && !prev.conflict) {
            let held = false,
              swap = false,
              needsLift = false;
            for (const n of prev.down.values()) {
              if (fitted.down.get(n.finger) === n) held = true;
              if (n.offsetX !== undefined) swap = true;
              if (!fitted.down.has(n.finger) && !prev.resetKeys?.has(n.midi)) {
                needsLift ||= !canStayDown(prev.tips[n.finger], n.finger, fitted, dir, scale);
              }
            }
            if (!held && !swap && needsLift) {
              const shiftDist = Math.hypot(fitted.x - prev.x, fitted.y - prev.y);
              const transit = Math.max(0.023, wristTransit(shiftDist, scale));
              const duration = Math.min(0.21, transit + 0.025, (fitted.time - prev.time) * 0.67);
              prev.flight = {
                duration,
                rise: Math.min(0.006, duration * 0.16),
                settle: Math.min(0.018, duration * 0.45),
              };
            }
          }
        }
      }
    }
  }

  return { RH: rh, LH: lh };
}

// A free fingertip may have room while the proximal phalanx crowds a
// neighbour. Search a small cone above its rest position. Neither the
// wrist nor the fingertips playing the chord are optimization variables.
const hoverDirections = [[0, 0], [-1, 0], [1, 0], [0, 1], [0, -1]];

function planHover(hand: Hand, preset: SpanPreset) {
  const probe = fingerClearanceProbe(hand, preset);
  const cache = new WeakMap<Pose, Pose>();
  function solve(pose: Pose): Pose {
    const assigned = pose.runFingers ?? pose.down;
    if (!assigned.size || assigned.size === 5 || pose.conflict || pose.ambiguous) return pose;
    // A strike aims below the key to generate pressure. Estimate the resting
    // pose with the pad on the depressed key surface, not below it.
    const tips = pose.tips.slice();
    for (const [f, n] of pose.down) {
      const black = isBlackKey(n.midi);
      tips[f] = { ...tips[f], z: keyTop(black) + probe.fingers[f - 1].pad - travel(black) };
    }
    probe.pose({ ...pose, tips });
    let changed = false;
    for (const digit of probe.fingers) {
      const f = digit.finger;
      const tip = pose.tips[f];
      if (assigned.has(f)) {
        tips[f] = tip;
        continue;
      }
      const initial = probe.overlap(f);
      if (initial <= MAX_OVERLAP_MM) continue;
      // Compare fractional pad compression and travel relative to finger length.
      const length = digit.bones[0] + digit.bones[1] + digit.bones[2];
      const weight = (2 * digit.pad / length) ** 2;
      let best = initial ** 2;
      for (let step = 1; step <= 3; step++) {
        const lift = step * digit.pad;
        const effort = weight * lift * lift;
        if (effort >= best) break;
        for (const [x, y] of hoverDirections) {
          const trial = point(tip.x + probe.dir * x * lift, tip.y + y * lift, tip.z + lift);
          // Do not clear a knuckle by crossing an idle finger over a neighbour.
          if (digits.some(other => (other - f) * (tips[other].x - trial.x) * probe.dir < 0)) continue;
          probe.place(f, trial);
          const overlap = probe.overlap(f);
          const cost = effort * (1 + x * x + y * y) + overlap ** 2;
          if (overlap <= MAX_OVERLAP_MM && cost < best) {
            best = cost;
            tips[f] = trial;
          }
        }
      }
      probe.place(f, tips[f]);
      changed ||= tips[f] !== tip;
    }
    // Keep the original motion if the hand as a whole still cannot fit.
    if (!changed || digits.some(f => probe.overlap(f) > MAX_OVERLAP_MM)) return pose;
    return { ...pose, tips };
  }
  return (pose: Pose) => {
    let fit = cache.get(pose);
    if (!fit) {
      fit = solve(pose);
      cache.set(pose, fit);
    }
    return fit;
  };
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

const contactTimingWindow = 0.016;
const strikeDepth = (black: boolean) => 0.6 * travel(black);

function hasTipPressure(world: PianoWorld, hand: Hand, note: Stroke) {
  return world.contacts.some(
    (c) => c.hand === hand && c.finger === note.finger && c.midi === note.midi && c.tip && c.force > 0.01
  );
}

// An early landing or late release is still an extra contact. Keep the
// motion visible only for the assigned fingertip on the adjacent note.
function isMistimedContact(track: HandTrack, time: number, hit: Collision) {
  if (!hit.tip || !hit.finger) return false;
  const i = track.at(time);
  const previous = track.poses[i - 1]?.down.get(hit.finger);
  const next = track.poses[i + 1]?.down.get(hit.finger);
  return (
    (previous?.midi === hit.midi && time - previous.end <= contactTimingWindow) ||
    (next?.midi === hit.midi && next.start - time <= contactTimingWindow)
  );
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
const predictionTicks = Math.round(0.125 / STEP);
const strikeWindowTicks = 6;

function approach(goals: Goals, amount: number) {
  const lift = (target: Target) => ({
    ...target,
    tips: target.tips.map((p) => ({ ...p, z: mix(p.z, Math.max(p.z, 25), amount) })),
  });
  return { RH: lift(goals.RH), LH: lift(goals.LH) };
}

function stepFromRest(world: PianoWorld, goals: Goals, elapsed: number) {
  world.step(elapsed < approachTicks ? approach(goals, ease(1 - elapsed / approachTicks)) : goals);
}

export class PianoMotion {
  // Keep complete simulation states (including velocities and the previous
  // collision samples) for recently visited score intervals.
  private readonly states = new Map<number, { tick: number; world: PianoWorld }>();
  private readonly corrections = new Map<Stroke, number>();
  private readonly poses: Record<Hand, Pose[]>;
  private readonly hover: Record<Hand, (pose: Pose) => Pose>;

  constructor(
    readonly tracks: Record<Hand, HandTrack>,
    readonly preset: SpanPreset
  ) {
    const scale = SPAN_PRESET_SCALE[preset];
    this.hover = { RH: planHover("RH", preset), LH: planHover("LH", preset) };
    this.poses = planActiveClearance(
      planRestClearance(tracks.RH, tracks.LH, 1, scale),
      planRestClearance(tracks.LH, tracks.RH, -1, scale),
      preset
    );
  }

  goals(t: number): Goals {
    // Calibrate once per onset, before the longest possible finger descent.
    for (const track of [this.tracks.RH, this.tracks.LH]) {
      const next = track.poses[track.at(t) + 1];
      if (!next || next.time - t > 0.065) continue;
      for (const n of next.down.values()) {
        if (n.start === next.time && !this.corrections.has(n)) this.predictStrike(n.start);
      }
    }
    return this.targets(t, this.corrections);
  }

  // A short independent simulation measures motor lag and key return for
  // this particular posture. Always sample the uncorrected targets here:
  // a seek must produce the same result as playing through the passage.
  private predictStrike(start: number) {
    const attacks: { hand: Hand; note: Stroke; rebound: number }[] = [];
    for (const hand of ["RH", "LH"] as const) {
      const track = this.tracks[hand];
      const pose = track.poses[track.at(start)];
      for (const note of pose.down.values()) {
        if (note.start !== start) continue;
        this.corrections.set(note, 0);
        if (!note.substitution && !pose.ambiguous && !pose.conflict) {
          attacks.push({ hand, note, rebound: 0 });
        }
      }
    }
    if (!attacks.length) return;
    const onset = Math.ceil(start / STEP - 1e-7);
    const begin = onset - predictionTicks;
    const probe = new PianoWorld(approach(this.targets(begin * STEP), 1), this.preset);
    for (let tick = begin + 1; tick <= onset + strikeWindowTicks; tick++) {
      stepFromRest(probe, this.targets(tick * STEP), tick - begin);
      const error = tick - onset;
      if (error < -strikeWindowTicks) continue;
      for (let i = attacks.length - 1; i >= 0; i--) {
        const attack = attacks[i];
        const { hand, note } = attack;
        const key = probe.keys[note.midi - 21];
        if (!key) continue;
        const threshold = strikeDepth(key.black);
        if (key.depth < threshold) {
          attack.rebound = Math.max(attack.rebound, 1 - key.depth / threshold);
          continue;
        }
        if (!hasTipPressure(probe, hand, note)) continue;
        // Leave one-step quantization alone. Apply a damped correction to
        // descent timing only. Advancing too far on a partly returned key
        // can merge two successive attacks into a single held contact.
        if (Math.abs(error) > 1) {
          const ticks = clamp(0.84 * error, -3, 4 * attack.rebound);
          this.corrections.set(note, ticks * STEP);
        }
        attacks.splice(i, 1);
      }
      if (!attacks.length) break;
    }
  }

  private targets(t: number, corrections?: ReadonlyMap<Stroke, number>): Goals {
    const goals = {
      RH: this.tracks.RH.goal(t, corrections, this.poses.RH, this.hover.RH),
      LH: this.tracks.LH.goal(t, corrections, this.poses.LH, this.hover.LH),
    };
    const s = SPAN_PRESET_SCALE[this.preset];
    const signedGap = goals.RH.x - goals.LH.x;
    const sameLevel = Math.abs(goals.RH.z - goals.LH.z) < 16 * s;
    // Withdraw idle thumbs when both hands converge in the same register without crossing.
    // Never move an assigned contact or pull an elevated crossing hand down into the other hand.
    if (signedGap > 24 * s && signedGap < openGap * s && sameLevel) {
      const close = ease((openGap - signedGap / s) / (openGap - tuckedGap));
      const free = {
        RH: ease((goals.RH.tips[1].z - 15) / 10),
        LH: ease((goals.LH.tips[1].z - 15) / 10),
      };
      for (const hand of ["RH", "LH"] as const) {
        if (!free[hand]) continue;
        const pose = goals[hand],
          thumb = pose.tips[1];
        // With both thumbs free, leave space beside the index knuckles.
        // Tuck more tightly when the opposite thumb needs to play, without folding into palm1.
        const other = free[hand === "RH" ? "LH" : "RH"];
        const inward = mix(30, 35, other) * s;
        if (signedGap < 2 * inward + 8 * s && other > 0.2) continue;
        const tips = pose.tips.slice();
        tips[1] = midpoint(
          thumb,
          point(
            pose.x + (hand === "RH" ? -1 : 1) * inward,
            pose.y - mix(79, 68, other) * s,
            mix(20, 24, other)
          ),
          close * free[hand]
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
      stepFromRest(state.world, goals, elapsed);
    }
    return state.world;
  }

  /** A stopped practice step needs a readable contact, not an in-flight lift. */
  practiceFrame(onset: number, duration: number) {
    const sample = (time: number) => {
      const world = this.at(time);
      return { time, world, check: this.check(time, world) };
    };
    const frame = sample(onset + Math.min(0.04, duration / 2));
    if (!frame.check.invalidHands.size || frame.check.ambiguous) return frame;

    // Only inspect ticks with exactly the same intended contacts on both hands.
    // Never borrow a pose from a previous step, substitution or rolled attack.
    let start = onset;
    for (const hand of ["RH", "LH"] as const) {
      const pose = this.poses[hand][this.tracks[hand].at(frame.time)];
      if (pose.conflict) return frame;
      start = Math.max(start, pose.time);
    }
    const end = Math.floor(frame.time / STEP + 1e-7);
    for (let tick = Math.ceil(start / STEP); tick < end; tick++) {
      const candidate = sample(tick * STEP);
      if (!candidate.check.invalidHands.size) return candidate;
    }
    return frame;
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
        pose = this.poses[hand][index],
        next = this.poses[hand][index + 1];
      if (pose.ambiguous) unorderedHands.add(hand);
      if (pose.ambiguous || pose.conflict || world.overlap[hand] > MAX_OVERLAP_MM) {
        invalidHands.add(hand);
        hiddenHands.add(hand);
      }
      let goal: Target | undefined;
      for (const n of pose.down.values()) {
        expected.add(n.midi);
        const k = world.keys[n.midi - 21];
        if (!k || k.depth < strikeDepth(k.black) || !hasTipPressure(world, hand, n)) {
          missing.push(n);
          invalidHands.add(hand);
          // Keep a real lift/landing visible, flagged as a mismatch. An
          // unexplained loss of pressure during a hold is not a transfer.
          const tip = world.hands[hand].fingers[n.finger - 1].tip;
          const target = pose.tips[n.finger];
          // During a repeat the same finger descends again before the
          // old contact window ends. Show both sides of that approach.
          const landing =
            (time - n.start <= contactTimingWindow && nearLanding(tip, pose, n.finger, world)) ||
            (next?.time === n.end &&
              n.end - time <= contactTimingWindow &&
              nearLanding(tip, next, n.finger, world));
          const lifting =
            next?.time === n.end &&
            (goal ??= track.goal(time, this.corrections, this.poses[hand], this.hover[hand])).tips[n.finger].z > target.z + 1 &&
            tip.z > target.z;
          if (!lifting && !landing) hiddenHands.add(hand);
        }
      }
    }
    for (const k of world.keys) {
      if (expected.has(k.midi) || k.depth < strikeDepth(k.black)) continue;
      const hits = world.contacts.filter((c) => c.midi === k.midi && c.force > 0.01);
      if (hits.length) extra.push(k.midi);
      for (const hit of hits) {
        invalidHands.add(hit.hand);
        if (!isMistimedContact(this.tracks[hit.hand], time, hit)) hiddenHands.add(hit.hand);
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
