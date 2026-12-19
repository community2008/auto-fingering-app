import type { Finger, Hand, SpanPreset } from "../domain/types";
import { isBlackKey, keyPos, SPAN_PRESET_SCALE, whiteKeyIndex } from "../solver/keyboard";
import {
  BASE_FINGER_LENGTH_MM,
  METACARPAL_1_LENGTH_MM,
  REAL_WHITE_KEY_WIDTH_MM,
} from "../solver/handKinematics";

// Millimetres, seconds, kilograms, newtons. +Y points toward the pianist,
// +Z up from the white keys. The SVG camera is applied only after integration.
export const STEP = 1 / 480;
export const MAX_OVERLAP_MM = 5;
export const keyX = (midi: number) => (keyPos(midi) - whiteKeyIndex(21)) * REAL_WHITE_KEY_WIDTH_MM;
export const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(x, hi));
export interface Point {
  x: number;
  y: number;
  z: number;
}
export const point = (x = 0, y = 0, z = 0): Point => ({ x, y, z });
const dot = (a: Point, x: number, y: number, z: number) => a.x * x + a.y * y + a.z * z;
export const digits: Finger[] = [1, 2, 3, 4, 5];
export const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
export interface Target extends Point {
  yaw: number;
  pitch: number;
  forearmPitch?: number;
  forearmYaw?: number;
  tips: Point[];
  transport?: { end: Point; velocity: Point; acceleration: Point };
}
export type Goals = Record<Hand, Target>;
export const radius = [0, 8, 6.6, 6.8, 6.4, 5.7];
export const travel = (black: boolean) => (black ? 8 : 10);
const GRAVITY = 9810;
const wristForceLimit = 95;
const wristMass = (scale: number) => 0.49 * scale ** 3;
export const wristAcceleration = (scale: number) => wristForceLimit / (wristMass(scale) * toMetres);
const front = (black: boolean) => (black ? 117 : 159);
export const keyTop = (black: boolean) => (black ? 12 : 0);
const lever = (black: boolean) => (black ? 135 : 175);
const halfWidth = (black: boolean) => (black ? 7 : 11.65);
// White keys narrow behind the front of the adjacent raised keys.
export function rearBounds(midi: number) {
  const x = keyX(midi);
  return {
    left: isBlackKey(midi - 1) ? keyX(midi - 1) + halfWidth(true) : x - halfWidth(false),
    right: isBlackKey(midi + 1) ? keyX(midi + 1) - halfWidth(true) : x + halfWidth(false),
  };
}
const toMetres = 0.001;

export class PianoKey {
  readonly black: boolean;
  readonly x: number;
  readonly arm: number;
  readonly halfWidth: number;
  readonly rear: ReturnType<typeof rearBounds> | null;
  readonly end: number;
  readonly mass: number;
  angle = 0;
  velocity = 0;
  load = 0;
  constructor(
    readonly midi: number,
    public stiffness = 1
  ) {
    this.black = isBlackKey(midi);
    this.x = keyX(midi);
    this.arm = lever(this.black);
    this.halfWidth = halfWidth(this.black);
    this.rear = this.black ? null : rearBounds(midi);
    this.end = front(this.black);
    this.mass = this.black ? 0.038 : 0.052;
  }
  get depth() {
    return this.arm * Math.sin(this.angle);
  }
  step() {
    // Equivalent front mass and return spring at the end of a hinged key.
    const inertia = this.mass * this.arm ** 2;
    const spring = (this.black ? 0.074 : 0.058) * this.stiffness * this.arm ** 2;
    const damper = 0.0028 * this.arm ** 2;
    this.velocity +=
      (STEP * (this.load - spring * this.angle - damper * this.velocity)) / (inertia * toMetres);
    const limit = Math.asin(travel(this.black) / this.arm);
    this.angle = clamp(this.angle + this.velocity * STEP, 0, limit);
    if (this.angle === 0 || this.angle === limit) this.velocity = 0;
    this.load = 0;
  }
}

// Intrinsic yaw and flexion, followed by two hinge flexions. Thumb chain
// starts at CMC, the others at MCP. Limits in radians are model parameters.
const limits = [
  [-1.28, 1.28],
  [-1.04, 1.52],
  [0, 1.95],
  [0, 1.38],
];
const thumbLimits = [
  [-1.85, 0.96],
  [-1.1, 1.48],
  [0, 1.75],
  [-0.15, 1.52],
];

function boneLengths(f: Finger, scale: number) {
  const length = BASE_FINGER_LENGTH_MM[f] * scale;
  return f === 1
    ? [METACARPAL_1_LENGTH_MM * scale, length * 0.56, length * 0.44]
    : [length * 0.46, length * 0.3, length * 0.24];
}

const distalCoupling = (finger: Finger) => (finger === 1 ? 0.82 : 0.65);

// In the flexion plane, prescribe the last link's inclination below the
// horizontal and solve for the bend that accounts for the vertical drop.
// This is a preferred reach for the planner. Digit.aim still solves the
// actual 3D target, including the near-vertical correction for tight chords.
export function preferredReach(f: Finger, scale: number, drop: number, inclination: number) {
  const [a, b, c] = boneLengths(f, scale);
  const ratio = distalCoupling(f);
  const ranges = f === 1 ? thumbLimits : limits;
  let lo = Math.max(0, (inclination - ranges[1][1]) / (1 + ratio));
  let hi = Math.min(ranges[2][1], (inclination - ranges[1][0]) / (1 + ratio));
  const remaining = drop - c * Math.sin(inclination);
  for (let i = 0; i < 10; i++) {
    const bend = (lo + hi) * 0.5;
    const middle = inclination - ratio * bend;
    if (a * Math.sin(middle - bend) + b * Math.sin(middle) > remaining) lo = bend;
    else hi = bend;
  }
  const bend = (lo + hi) * 0.5;
  const middle = inclination - ratio * bend;
  return a * Math.cos(middle - bend) + b * Math.cos(middle) + c * Math.cos(inclination);
}

export class Axis {
  q = 0;
  velocity = 0;
  torque = 0;
  motor = 0;
  constructor(
    readonly range: number[],
    readonly inertia: number,
    readonly stiffness: number,
    readonly maxTorque: number
  ) {}
  advance(goal: number) {
    const [lo, hi] = this.range;
    const damping = 1.75 * Math.sqrt(this.stiffness * this.inertia * toMetres);
    // Implicit spring and damper, explicit contact forces. Torques are N mm.
    const error = clamp(goal, lo, hi) - this.q;
    this.motor = clamp(
      this.stiffness * error - damping * this.velocity,
      -this.maxTorque,
      this.maxTorque
    );
    this.velocity +=
      (STEP * (this.motor + this.torque)) /
      (this.inertia * toMetres + STEP * (damping + STEP * this.stiffness));
    this.q = clamp(this.q + STEP * this.velocity, lo, hi);
    if (this.q === lo || this.q === hi) this.velocity = 0;
    this.torque = 0;
  }
}

export const bases = [
  point(),
  point(-26, 45, -9),
  point(-23, -1, 1),
  point(-2, -4, 3),
  point(18, 0, 0),
  point(37, 10, -5),
];

export class Digit {
  readonly joints: Axis[];
  readonly jointKinds: readonly ["cmc", "mcp", "ip"] | readonly ["mcp", "pip", "dip"];
  readonly bones: number[];
  readonly points = [point(), point(), point(), point()];
  readonly goal = [0, 0, 0, 0];
  readonly masses: number[];
  readonly pad: number;
  private readonly radial = point();
  // Common flexion axis in world space. It stays defined even when a
  // phalanx points straight down and has no projected length.
  readonly lateral = point();
  constructor(
    readonly finger: Finger,
    readonly hand: Rig
  ) {
    const s = hand.scale;
    this.jointKinds = finger === 1 ? ["cmc", "mcp", "ip"] : ["mcp", "pip", "dip"];
    this.bones = boneLengths(finger, s);
    this.pad = radius[finger] * s;
    this.masses = this.bones.map((l) => Math.PI * this.pad ** 2 * l * 1.1e-6);
    this.joints = (finger === 1 ? thumbLimits : limits).map((range, i) => {
      let arm = 0,
        inertia = 0;
      for (let j = Math.max(0, i - 1); j < 3; j++) {
        const l = this.bones[j];
        inertia += this.masses[j] * ((arm + l / 2) ** 2 + (l * l) / 12);
        arm += l;
      }
      return new Axis(
        range,
        inertia,
        [1900, 2500, 1250, 560][i] * s * s,
        [390, 460, 260, 120][i] * s * s
      );
    });
  }
  get tip() {
    return this.points[3];
  }

  place(target: Point) {
    this.aim(target);
    this.joints.forEach((axis, i) => {
      axis.q = clamp(this.goal[i], axis.range[0], axis.range[1]);
    });
    this.forward();
  }

  aim(target: Point) {
    const a = this.points[0],
      x = target.x - a.x,
      y = target.y - a.y,
      dz = target.z - a.z;
    // Solve in the palm frame. Wrist pitch rotates the spread axis too,
    // particularly important when the thumb is abducted for an octave.
    const { across, back, normal } = this.hand;
    const side = dot(across, x, y, dz),
      forward = -dot(back, x, y, dz),
      z = -dot(normal, x, y, dz);
    const planar = Math.hypot(side, forward);
    const [l1, l2, l3] = this.bones;
    const length2 = planar * planar + z * z;
    // Monotone inversion of the three-link reach with coupled distal curl.
    const coupling = distalCoupling(this.finger);
    // For a nearly vertical press keep the distal pad pointing down by
    // transferring some curl to the PIP. Taper the correction to zero at
    // the PIP limit so the same minimum reach remains available.
    const maxBend = this.joints[2].range[1];
    const transfer = this.finger === 1 ? 0 : clamp((2.7 - planar / this.pad) / 1.8, 0, 1);
    const curl = (bend: number) =>
      bend * coupling - transfer * Math.min(0.46 * bend, 5 * (maxBend - bend));
    let lo = 0,
      hi = maxBend;
    for (let i = 0; i < 10; i++) {
      const bend = (lo + hi) * 0.5,
        last = curl(bend);
      const r2 =
        l1 * l1 +
        l2 * l2 +
        l3 * l3 +
        2 * (l1 * l2 * Math.cos(bend) + l2 * l3 * Math.cos(last) + l1 * l3 * Math.cos(bend + last));
      if (r2 > length2) lo = bend;
      else hi = bend;
    }
    const b = (lo + hi) * 0.5,
      d = curl(b);
    // Near a vertical target the bend plane is underdetermined. Bias it
    // along the key instead of swinging the middle joint across a neighbour
    // for a sub-millimetre change in wrist position.
    const bias = this.finger === 1 ? 0 : Math.max(0, this.pad * 2.3 - planar) * 2.5;
    this.goal[0] = Math.atan2(side - bias * across.y, forward + bias * back.y) * this.hand.dir;
    this.goal[1] =
      Math.atan2(z, planar) -
      Math.atan2(l2 * Math.sin(b) + l3 * Math.sin(b + d), l1 + l2 * Math.cos(b) + l3 * Math.cos(b + d));
    this.goal[2] = b;
    this.goal[3] = d;
  }

  forward() {
    const yaw = this.joints[0].q * this.hand.dir;
    const c = Math.cos(yaw),
      s = Math.sin(yaw);
    const { across, back, normal } = this.hand;
    const { radial, lateral } = this;
    radial.x = s * across.x - c * back.x;
    radial.y = s * across.y - c * back.y;
    radial.z = -c * back.z;
    lateral.x = c * across.x + s * back.x;
    lateral.y = c * across.y + s * back.y;
    lateral.z = s * back.z;
    let angle = 0;
    for (let i = 0; i < 3; i++) {
      angle += this.joints[i + 1].q;
      const a = this.points[i],
        b = this.points[i + 1],
        l = this.bones[i],
        r = l * Math.cos(angle),
        down = l * Math.sin(angle);
      b.x = a.x + r * radial.x - down * normal.x;
      b.y = a.y + r * radial.y - down * normal.y;
      b.z = a.z + r * radial.z - down * normal.z;
    }
  }

  // JᵀF transfers a load at any link to every joint upstream and to the wrist.
  force(at: Point, link: number, fx: number, fy: number, fz: number) {
    const h = this.hand;
    const along = dot(this.radial, fx, fy, fz),
      up = dot(h.normal, fx, fy, fz);
    for (let i = 0; i <= link; i++) {
      const a = this.points[i];
      const dx = at.x - a.x,
        dy = at.y - a.y,
        dz = at.z - a.z;
      const reach = dot(this.radial, dx, dy, dz);
      if (i === 0) this.joints[0].torque += h.dir * reach * dot(this.lateral, fx, fy, fz);
      this.joints[i + 1].torque += dot(h.normal, dx, dy, dz) * along - reach * up;
    }
    h.load(at, fx, fy, fz);
  }

  advance(target: Point) {
    this.aim(target);
    for (let i = 0; i < 3; i++) {
      const a = this.points[i],
        b = this.points[i + 1];
      this.force(
        point((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2),
        i,
        0,
        0,
        -this.masses[i] * GRAVITY * toMetres
      );
    }
    for (let i = 0; i < 4; i++) this.joints[i].advance(this.goal[i]);
  }
}

export class Rig {
  readonly scale: number;
  readonly dir: number;
  readonly wrist = point();
  readonly across = point(1, 0, 0);
  readonly back = point(0, 1, 0);
  readonly normal = point(0, 0, 1);
  readonly forearm = point();
  readonly velocity = point();
  readonly force = point();
  readonly yaw = new Axis([-0.55, 0.55], 2300, 45000, 6000);
  readonly pitch = new Axis([-0.5, 0.55], 2100, 47000, 6500);
  readonly forearmYaw: Axis;
  readonly forearmPitch: Axis;
  readonly fingers: Digit[];
  constructor(
    readonly side: Hand,
    preset: SpanPreset
  ) {
    this.dir = side === "RH" ? 1 : -1;
    this.scale = SPAN_PRESET_SCALE[preset];
    // The forearm rotates about the translating wrist. Its centre of mass
    // and collision forces act on the angular coordinates of a rigid rod.
    const inertia = (1.1 * this.scale ** 3 * (235 * this.scale) ** 2) / 3;
    this.forearmYaw = new Axis([-0.84, 0.84], inertia, 64000, 12000);
    this.forearmPitch = new Axis([-0.4, 0.6], inertia, 65000, 13000);
    this.fingers = digits.map((f) => new Digit(f, this));
  }
  load(p: Point, x: number, y: number, z: number) {
    this.force.x += x;
    this.force.y += y;
    this.force.z += z;
    this.yaw.torque += (p.x - this.wrist.x) * y - (p.y - this.wrist.y) * x;
    this.pitch.torque +=
      this.across.x * ((p.y - this.wrist.y) * z - (p.z - this.wrist.z) * y) +
      this.across.y * ((p.z - this.wrist.z) * x - (p.x - this.wrist.x) * z);
  }
  loadArm(p: Point, x: number, y: number, z: number) {
    const a = this.forearmYaw.q;
    const dx = p.x - this.wrist.x,
      dy = p.y - this.wrist.y,
      dz = p.z - this.wrist.z;
    this.force.x += x;
    this.force.y += y;
    this.force.z += z;
    this.forearmYaw.torque += dy * x - dx * y;
    this.forearmPitch.torque += Math.hypot(dx, dy) * z - dz * (Math.sin(a) * x + Math.cos(a) * y);
  }
  forward() {
    const s = this.scale,
      c = Math.cos(this.yaw.q),
      r = Math.sin(this.yaw.q);
    const cp = Math.cos(this.pitch.q),
      sp = Math.sin(this.pitch.q);
    this.across.x = c;
    this.across.y = r;
    this.back.x = -r * cp;
    this.back.y = c * cp;
    this.back.z = sp;
    this.normal.x = r * sp;
    this.normal.y = -c * sp;
    this.normal.z = cp;
    for (const f of this.fingers) {
      const base = bases[f.finger],
        x = base.x * this.dir * s,
        y = (base.y - 73) * s,
        z = base.z * s;
      const root = f.points[0];
      root.x = this.wrist.x + x * c - (y * cp - z * sp) * r;
      root.y = this.wrist.y + x * r + (y * cp - z * sp) * c;
      root.z = this.wrist.z + y * sp + z * cp;
      f.forward();
    }
    const arm = 235 * s * Math.cos(this.forearmPitch.q);
    this.forearm.x = this.wrist.x + arm * Math.sin(this.forearmYaw.q);
    this.forearm.y = this.wrist.y + arm * Math.cos(this.forearmYaw.q);
    this.forearm.z = this.wrist.z + 235 * s * Math.sin(this.forearmPitch.q);
  }
  start(target: Target) {
    Object.assign(this.wrist, { x: target.x, y: target.y, z: target.z });
    this.forearmYaw.q = clamp(
      target.forearmYaw ?? this.dir * 0.12 + target.yaw * 0.35,
      -0.84,
      0.84
    );
    this.forearmPitch.q = clamp(target.forearmPitch ?? 0, -0.4, 0.6);
    this.yaw.q = target.yaw;
    this.pitch.q = target.pitch;
    this.forward();
    for (const f of this.fingers) f.place(target.tips[f.finger]);
  }
  advance(goal: Target) {
    // In flight the fingers form the next shape relative to the arm.
    // Saturation at the wrist must not make the fingers chase the missing
    // translation by extending their joints. Contacts still load the rig.
    const path = goal.transport;
    for (const f of this.fingers) {
      const tip = goal.tips[f.finger];
      f.advance(
        path
          ? point(
              tip.x + this.wrist.x - goal.x + path.velocity.x * STEP,
              tip.y + this.wrist.y - goal.y + path.velocity.y * STEP,
              tip.z
            )
          : tip
      );
    }
    this.forearmPitch.torque -=
      1.1 * this.scale ** 3 * GRAVITY * toMetres * 117.5 * this.scale * Math.cos(this.forearmPitch.q);
    this.forearmPitch.advance(goal.forearmPitch ?? 0.02 + goal.pitch * 0.35);
    this.forearmYaw.advance(goal.forearmYaw ?? this.dir * 0.12 + goal.yaw * 0.35);
    this.yaw.advance(goal.yaw);
    this.pitch.advance(goal.pitch);
    const mass = wristMass(this.scale);
    this.force.z -= mass * GRAVITY * toMetres;
    const inertia = mass * toMetres;
    const compliance = 1 / (1 + (0.16 * STEP) / inertia);
    for (const axis of ["x", "y", "z"] as const) {
      const speed = path?.velocity[axis] ?? 0;
      const acceleration = path?.acceleration[axis] ?? 0;
      // The path is sampled at the end of the step. Compare the current
      // joint state to the beginning of this step and feed forward m*a.
      const error = goal[axis] - speed * STEP - this.wrist[axis];
      const dv = speed - acceleration * STEP - this.velocity[axis];
      const load = this.force[axis];
      let drive =
        inertia * acceleration + compliance * (16 * error + 0.16 * (dv - (load * STEP) / inertia));
      if (path) {
        // Start braking while there is still room to stop. A saturated
        // position servo alone can overshoot by several keys on a leap.
        const gap = path.end[axis] - this.wrist[axis];
        const brake = wristForceLimit / inertia;
        const limit = Math.sqrt(2 * brake * Math.abs(gap) + (brake * STEP) ** 2) - brake * STEP;
        const boundary = ((Math.sign(gap) * limit - this.velocity[axis]) * inertia) / STEP - load;
        drive = gap < 0 ? Math.max(boundary, drive) : Math.min(boundary, drive);
      }
      this.velocity[axis] += (STEP * (clamp(drive, -wristForceLimit, wristForceLimit) + load)) / inertia;
      this.wrist[axis] += STEP * this.velocity[axis];
      this.force[axis] = 0;
    }
    this.forward();
  }
}

interface Collider extends Point {
  rig: Rig;
  digit?: Digit;
  arm?: boolean;
  link: number;
  fraction: number;
  radius: number;
  last: Point;
}
export interface Collision {
  hand: Hand;
  finger?: Finger;
  midi: number;
  force: number;
  tip: boolean;
}
function apply(p: Collider, x: number, y: number, z: number) {
  if (p.digit) p.digit.force(p, p.link, x, y, z);
  else if (p.arm) p.rig.loadArm(p, x, y, z);
  else p.rig.load(p, x, y, z);
}
function sample(p: Collider, init = false) {
  const a = p.digit?.points[p.link] ?? p.rig.wrist;
  const b = p.arm ? p.rig.forearm : (p.digit?.points[p.link + 1] ?? p.rig.fingers[p.link].points[0]);
  const t = p.fraction;
  if (!init) {
    p.last.x = p.x;
    p.last.y = p.y;
    p.last.z = p.z;
  }
  p.x = a.x + (b.x - a.x) * t;
  p.y = a.y + (b.y - a.y) * t;
  p.z = a.z + (b.z - a.z) * t;
  if (init) Object.assign(p.last, point(p.x, p.y, p.z));
}

function digitColliders(digit: Digit): Collider[] {
  const samples: Collider[] = [];
  for (let link = 0; link < 3; link++) {
    const n = Math.ceil(digit.bones[link] / (digit.pad * 1.6));
    for (let j = 1; j <= n; j++) {
      samples.push({
        ...point(), rig: digit.hand, digit, link, fraction: j / n,
        radius: digit.pad * (1 + 0.09 * (2 - link)), last: point(),
      });
    }
  }
  return samples;
}

// The planner uses a separate, load-free rig. Probe the same joint limits
// and tapered links as the simulation without touching its live state.
export function fingerClearanceProbe(hand: Hand, preset: SpanPreset) {
  const rig = new Rig(hand, preset);
  const samples = rig.fingers.map(digitColliders);
  function pose(target: Target) {
    rig.start(target);
    for (const group of samples) for (const p of group) sample(p, true);
  }
  function place(f: Finger, tip: Point) {
    rig.fingers[f - 1].place(tip);
    for (const p of samples[f - 1]) sample(p, true);
  }
  function overlap(f: Finger) {
    const group = samples[f - 1];
    let peak = 0;
    for (const other of samples) {
      if (group === other) continue;
      for (const p of group) for (const q of other) {
        const width = p.radius + q.radius;
        const d2 = (p.x - q.x) ** 2 + (p.y - q.y) ** 2 + (p.z - q.z) ** 2;
        if (d2 < width * width) peak = Math.max(peak, width - Math.sqrt(d2));
      }
    }
    return peak;
  }
  return { pose, place, overlap, fingers: rig.fingers, dir: rig.dir };
}

// Overlapping sphere samples along each tapered link and metacarpal. Adjacent
// links of one digit share a joint and must not repel each other there.
export class PianoWorld {
  readonly keys: PianoKey[];
  readonly hands: Record<Hand, Rig>;
  readonly contacts: Collision[] = [];
  readonly bodies: Collider[] = [];
  maxOverlap = 0;
  readonly overlap = { RH: 0, LH: 0 };
  private readonly byX: PianoKey[][] = [];
  constructor(goals: Goals, preset: SpanPreset, stiffness = 1) {
    this.keys = Array.from({ length: 88 }, (_, i) => new PianoKey(i + 21, stiffness));
    for (const k of this.keys) {
      for (
        let bin = Math.floor((k.x - k.halfWidth - 30) / 12);
        bin <= Math.floor((k.x + k.halfWidth + 30) / 12);
        bin++
      )
        (this.byX[bin] ??= []).push(k);
    }
    this.hands = { RH: new Rig("RH", preset), LH: new Rig("LH", preset) };
    for (const rig of Object.values(this.hands)) {
      rig.start(goals[rig.side]);
      for (let i = 0; i <= 10; i++) {
        this.bodies.push({
          ...point(),
          rig,
          arm: true,
          link: 0,
          fraction: i / 10,
          radius: (16 + i * 0.9) * rig.scale,
          last: point(),
        });
      }
      for (const digit of rig.fingers) {
        this.bodies.push(...digitColliders(digit));
        for (const fraction of [0.25, 0.55, 0.8, 1])
          this.bodies.push({
            ...point(),
            rig,
            link: digit.finger - 1,
            fraction,
            radius: (fraction === 1 ? 8 : 12) * rig.scale,
            last: point(),
          });
      }
    }
    for (const p of this.bodies) sample(p, true);
  }

  private keyContact(p: Collider, k: PianoKey) {
    const r = p.radius;
    if (p.z - r >= keyTop(k.black) || Math.abs(p.x - k.x) >= k.halfWidth + r) return;
    // Rotate into the key frame about the balance pin. The lever arm and
    // relative slip velocity must refer to the same point on the key.
    const c = Math.cos(k.angle),
      s = Math.sin(k.angle);
    const pivot = k.end - k.arm,
      y = p.y - pivot,
      z = p.z - keyTop(k.black);
    const along = c * y - s * z,
      height = s * y + c * z;
    const dz = Math.max(height, 0);
    if (dz >= r) return;
    let dx = p.x - clamp(p.x, k.x - k.halfWidth, k.x + k.halfWidth);
    let dy = along - clamp(along, 15 - pivot, k.arm);
    if (k.rear && along < front(true) - pivot) {
      const rearDX = p.x - clamp(p.x, k.rear.left, k.rear.right);
      const frontDY = along - (front(true) - pivot);
      if (rearDX * rearDX + dy * dy <= dx * dx + frontDY * frontDY) dx = rearDX;
      else dy = frontDY;
    }
    // A black-key side blocks lateral motion even below the key top.
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (length >= r) return;
    const nx = length ? dx / length : 0,
      ny = length ? dy / length : 0,
      nz = length ? dz / length : 1;
    const arm = along - dy,
      elevation = height - dz;
    const worldY = (p.y - p.last.y) / STEP,
      worldZ = (p.z - p.last.z) / STEP;
    const vx = (p.x - p.last.x) / STEP,
      vy = c * worldY - s * worldZ - k.velocity * elevation,
      vz = s * worldY + c * worldZ + k.velocity * arm;
    const vn = vx * nx + vy * ny + vz * nz;
    // Scale the velocity terms with pad mass. Stronger explicit damping
    // causes small digits to bounce off a steadily held key every other step.
    const scale = p.rig.scale ** 3;
    const pressure = clamp((r - length) * 0.94 - vn * 0.00052 * scale, 0, 6);
    if (!pressure) return;
    const tx = vx - vn * nx,
      ty = vy - vn * ny,
      tz = vz - vn * nz;
    const friction = Math.min(
      0.00082 * scale,
      (pressure * 0.42) / (Math.sqrt(tx * tx + ty * ty + tz * tz) + 1e-6)
    );
    const fx = nx * pressure - friction * tx,
      fy = ny * pressure - friction * ty,
      fz = nz * pressure - friction * tz;
    apply(p, fx, c * fy + s * fz, c * fz - s * fy);
    k.load += fz * arm - fy * elevation;
    if (fz <= 0) return;
    this.contacts.push({
      hand: p.rig.side,
      finger: p.digit?.finger,
      tip: !!p.digit && p.link === 2 && p.fraction === 1 && nz > 0,
      midi: k.midi,
      force: fz,
    });
  }

  step(goals: Goals) {
    this.contacts.length = 0;
    this.maxOverlap = 0;
    this.overlap.RH = this.overlap.LH = 0;
    // Sweep along the keyboard to avoid testing all pairs of both hands.
    for (const p of this.bodies) sample(p);
    this.bodies.sort((a, b) => a.x - b.x);
    for (let i = 0; i < this.bodies.length; i++) {
      const p = this.bodies[i];
      if (p.z - p.radius < 12 && p.y < 159 + p.radius) {
        const near = this.byX[Math.floor(p.x / 12)];
        if (near) for (const k of near) this.keyContact(p, k);
      }
      for (let j = i + 1; j < this.bodies.length; j++) {
        const q = this.bodies[j],
          dx = q.x - p.x;
        if (dx > p.radius + 30) break;
        if (p.rig === q.rig && (!p.digit || !q.digit || p.digit === q.digit)) continue;
        const dy = q.y - p.y,
          dz = q.z - p.z,
          r = p.radius + q.radius;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 >= r * r) continue;
        const d = Math.sqrt(d2);
        const pressure = Math.min(3, (r - d) * 0.7) / Math.max(d, 0.001);
        const fx = dx * pressure,
          fy = dy * pressure,
          fz = d > 0.001 ? dz * pressure : 3;
        this.maxOverlap = Math.max(this.maxOverlap, r - d);
        this.overlap[p.rig.side] = Math.max(this.overlap[p.rig.side], r - d);
        this.overlap[q.rig.side] = Math.max(this.overlap[q.rig.side], r - d);
        apply(p, -fx, -fy, -fz);
        apply(q, fx, fy, fz);
      }
    }
    for (const k of this.keys) if (k.load || k.velocity || k.angle) k.step();
    this.hands.RH.advance(goals.RH);
    this.hands.LH.advance(goals.LH);
  }
}
