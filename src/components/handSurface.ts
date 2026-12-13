import { clamp, point, type Digit, type Point, type Rig } from "../physics/piano";

// Orthographic skin over the simulated links. Each pixel keeps the topmost
// dorsal surface, so a thumb can go under another finger without SVG seams.
export const tile = { left: -142, top: -222, width: 284, height: 275 };
const mix = (a: number, b: number, t: number) => a + t * (b - a);
const between = (a: Point, b: Point, t: number) =>
  point(mix(a.x, b.x, t), mix(a.y, b.y, t), mix(a.z, b.z, t));
const unit = (x: number) => clamp(x, 0, 1);

// The first two motor axes share a joint (spread and flexion). The thumb
// starts inside the palm at the CMC, with only MCP and IP on the free digit.
function jointRadii(d: Digit) {
  return d.jointKinds.map((kind, i) => {
    const flex = unit(Math.abs(d.joints[i + 1].q));
    if (kind === "cmc") return d.pad * 1.3;
    if (kind === "mcp") return d.pad * ((d.finger === 1 ? 1.18 : 1.38) + flex * 0.08);
    return d.pad * ((kind === "pip" ? 1.16 : 1.04) + flex * 0.08);
  });
}

// Draw in the frame of the hinge. The broad knuckles, paired PIP folds
// and finer distal folds have different profiles even at the same angle.
function drawJoint(
  ctx: CanvasRenderingContext2D,
  kind: Digit["jointKinds"][number],
  radius: number,
  flexion: number,
  skin: boolean
) {
  const knuckle = kind === "mcp";
  const span = radius * (knuckle ? 0.8 : 0.72);
  const bow = radius * (knuckle ? 0.42 : 0.22);
  const flex = unit(Math.abs(flexion));
  const arc = (y: number, width: number) => {
    ctx.moveTo(-span * width, y);
    ctx.quadraticCurveTo(0, y - bow * width, span * width, y);
  };
  const fold = ctx.createLinearGradient(-span, 0, span, 0);
  const ink = skin ? "#76311c" : "#142c52";
  fold.addColorStop(0, ink + "00");
  fold.addColorStop(0.27, ink + "87");
  fold.addColorStop(0.7, ink + "93");
  fold.addColorStop(1, ink + "00");
  ctx.lineWidth = radius * (0.11 + 0.03 * flex);
  ctx.strokeStyle = fold;
  ctx.beginPath();
  arc(bow * 0.55, 1);
  if (kind === "pip") arc(-radius * (0.12 + 0.06 * flex), 0.76);
  ctx.stroke();
  ctx.lineWidth = radius * 0.1;
  ctx.strokeStyle = "#fff9ee58";
  ctx.beginPath();
  arc(bow * 0.55 + radius * 0.13, 0.61);
  ctx.stroke();
}

// A short, rounded nail within the fingertip. The local unit is one pad
// radius, with the free edge pointing away from the wrist.
function drawNail(ctx: CanvasRenderingContext2D, skin: boolean) {
  ctx.beginPath();
  ctx.moveTo(-0.64, 0.26);
  ctx.bezierCurveTo(-0.66, -0.42, -0.5, -0.75, 0, -0.75);
  ctx.bezierCurveTo(0.5, -0.75, 0.66, -0.42, 0.64, 0.26);
  ctx.lineTo(0.59, 0.78);
  ctx.bezierCurveTo(0.48, 1.34, -0.48, 1.34, -0.59, 0.78);
  ctx.closePath();
  const bed = ctx.createLinearGradient(-0.55, 0, 0.64, 0.12);
  bed.addColorStop(0, skin ? "#edabad" : "#ffffff42");
  bed.addColorStop(0.32, skin ? "#ffd0c7" : "#ffffff99");
  bed.addColorStop(1, skin ? "#d78886" : "#ffffff35");
  ctx.fillStyle = bed;
  ctx.fill();
  ctx.lineWidth = 0.08;
  ctx.strokeStyle = skin ? "#a65d5559" : "#213b562e";
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(-0.52, -0.41);
  ctx.bezierCurveTo(-0.36, -0.75, 0.36, -0.75, 0.52, -0.41);
  ctx.lineWidth = 0.15;
  ctx.strokeStyle = "#fff9eeb3";
  ctx.stroke();
}

export class HandSurface {
  private left = 0;
  private right = 0;
  private top = 0;
  private readonly height: Float32Array;
  private readonly coverage: Float32Array;
  private readonly temp: Float32Array;
  private readonly image: ImageData;
  private readonly width: number;
  private readonly rows: number;
  constructor(
    private ctx: CanvasRenderingContext2D,
    private zoom: number
  ) {
    this.width = ctx.canvas.width = Math.round(tile.width * zoom);
    this.rows = ctx.canvas.height = Math.round(tile.height * zoom);
    const n = this.width * this.rows;
    this.height = new Float32Array(n);
    this.coverage = new Float32Array(n);
    this.temp = new Float32Array(n);
    this.image = ctx.createImageData(this.width, this.rows);
  }

  // Width and dorsal relief are independent. The metacarpals form a
  // shallow arch, while each phalanx has a rounder cross section.
  private segment(a: Point, b: Point, ra: number, rb: number, relief = 1, blend = 0, taper = 0) {
    const { zoom, width, rows, height, coverage } = this;
    const margin = Math.max(4, blend);
    const r = Math.max(ra, rb) + margin;
    const xmin = Math.max(0, Math.floor((Math.min(a.x, b.x) - r) * zoom));
    const xmax = Math.min(width, Math.ceil((Math.max(a.x, b.x) + r) * zoom));
    const ymin = Math.max(0, Math.floor((Math.min(a.y, b.y) - r) * zoom));
    const ymax = Math.min(rows, Math.ceil((Math.max(a.y, b.y) + r) * zoom));
    this.left = Math.min(this.left, xmin);
    this.right = Math.max(this.right, xmax);
    this.top = Math.min(this.top, ymin);
    const dx = b.x - a.x,
      dy = b.y - a.y,
      length = dx * dx + dy * dy || 1;
    for (let j = ymin; j < ymax; j++) {
      const y = j / zoom - a.y;
      for (let i = xmin; i < xmax; i++) {
        const x = i / zoom - a.x,
          t = unit((x * dx + y * dy) / length),
          rad = mix(ra, rb, t) - 4 * t * (1 - t) * taper;
        const d2 = (x - dx * t) ** 2 + (y - dy * t) ** 2;
        const gap = rad - Math.sqrt(d2);
        if (gap < -margin) continue;
        const k = j * width + i;
        // Smooth the contour where the heel of the palm joins the wrist.
        // Keep the fingers independent so the spaces between them stay open.
        const distance = Math.abs(coverage[k] - gap);
        const rounding = distance < blend ? (blend - distance) ** 2 / (4 * blend) : 0;
        coverage[k] = Math.max(coverage[k], gap) + rounding;
        const crown = Math.sqrt(Math.max(0, rad * rad - d2));
        height[k] = Math.max(height[k], mix(a.z, b.z, t) * 0.36 + crown * relief + Math.min(0, gap));
      }
    }
  }
  private blur(field: Float32Array, r: number) {
    // Most frames only occupy half of the tile. Restrict both passes to
    // the padded bounds and write the vertical pass back into the field.
    const { width, rows, temp, left, right, top } = this;
    for (const stride of [1, width]) {
      const horizontal = stride === 1;
      const src = horizontal ? field : temp;
      const dst = horizontal ? temp : field;
      const n = horizontal ? right - left : rows - top;
      const lines = horizontal ? rows - top : right - left;
      for (let line = 0; line < lines; line++) {
        const start = top * width + left + (horizontal ? line * width : line);
        let sum = src[start] * r;
        for (let k = 0; k <= r; k++) sum += src[start + stride * k];
        for (let i = 0; i < n; i++) {
          dst[start + i * stride] = sum / (2 * r + 1);
          sum +=
            src[start + Math.min(n - 1, i + r + 1) * stride] -
            src[start + Math.max(0, i - r) * stride];
        }
      }
    }
  }
  draw(rig: Rig, skin: boolean) {
    const { ctx, zoom, width, height, rows, coverage, image } = this;
    const s = rig.scale;
    this.left = width;
    this.right = 0;
    this.top = rows;
    height.fill(-6);
    coverage.fill(-10);
    const local = (p: Point) => point(p.x - rig.wrist.x - tile.left, p.y - rig.wrist.y - tile.top, p.z);
    const w = local(rig.wrist);
    const joints = rig.fingers.map((f) => f.points.map(local));
    const radii = rig.fingers.map(jointRadii);
    const bases = joints.map(([base]) => base);
    const elbow = local(rig.forearm);
    const arm = between(w, elbow, 0.34);
    this.segment(w, arm, 23 * s, 30 * s, 0.52);
    // Build the palm in the rotating hand frame, not the camera frame.
    const arch = between(bases[1], bases[4], 0.5);
    const center = between(w, arch, 0.62);
    this.segment(w, center, 22 * s, 33 * s, 0.44, 6 * s);
    for (let i = 1; i <= 4; i++) {
      const offset = rig.dir * (i - 2.5) * 7.8 * s;
      const start = point(w.x + rig.across.x * offset, w.y + rig.across.y * offset, w.z);
      const end = bases[i];
      const heel = between(start, end, 0.25);
      const shaft = between(start, end, 0.66);
      this.segment(start, heel, 11 * s, 10 * s, 1, 4 * s);
      this.segment(heel, shaft, 10 * s, 13 * s, 0.93, 5 * s);
      this.segment(shaft, end, 13 * s, 9 * s, 0.97, 4 * s);
      if (i > 1) this.segment(bases[i - 1], end, 9 * s, 8 * s);
    }
    // The web attaches part-way up the proximal phalanges. Its free
    // edge recedes towards the palm as neighbouring fingers spread.
    for (let i = 1; i < 4; i++) {
      const [a, b] = joints[i],
        [c, d] = joints[i + 1];
      const gap = Math.hypot(d.x - b.x, d.y - b.y) / s;
      const reach = clamp(0.23 - (gap - 18) / 200, 0.11, 0.23);
      this.segment(between(a, b, reach), between(c, d, reach), 6.6 * s, 6 * s);
    }
    const thumb = joints[0][1];
    const web = between(bases[0], thumb, 0.55);
    web.z -= 9;
    this.segment(between(w, bases[0], 0.6), web, 14 * s, 11 * s, 0.84, 8 * s);
    this.segment(web, between(bases[1], center, 0.24), 11 * s, 10 * s, 0.84);
    this.segment(between(web, thumb, 0.44), between(bases[1], center, 0.15), 7 * s, 8 * s);

    for (const f of rig.fingers) {
      const p = joints[f.finger - 1],
        r = f.pad;
      // Narrow the shafts between raised joints. Round caps keep the
      // upper joint visible even when the next link projects to a point.
      const [base, bend, last] = radii[f.finger - 1];
      this.segment(p[0], p[1], base, bend, 1, 0, r * 0.18);
      this.segment(p[1], p[2], bend, last, 1, 0, r * 0.13);
      this.segment(p[2], p[3], last, r, 1, 0, r * 0.08);
      for (let i = f.finger === 1 ? 1 : 0; i < 3; i++) {
        const radius = radii[f.finger - 1][i];
        this.segment(p[i], p[i], radius, radius, 1.22);
      }
    }
    this.blur(coverage, Math.round(1.8 * zoom));
    this.blur(coverage, Math.round(1.1 * zoom));
    this.blur(height, Math.round(2.2 * zoom));
    this.blur(height, Math.round(1.25 * zoom));
    const tint = skin ? [221, 163, 144] : rig.side === "RH" ? [67, 186, 164] : [125, 126, 222];
    const rgb = image.data;
    rgb.fill(0);
    for (let y = Math.max(1, this.top); y < rows - 1; y++) {
      const fade = unit((w.y + 43 - y / zoom) / 48);
      for (let x = Math.max(1, this.left); x < Math.min(width - 1, this.right); x++) {
        const k = y * width + x;
        if (coverage[k] < -0.5) continue;
        const dx = (height[k + 1] - height[k - 1]) * zoom * 0.5;
        const dy = (height[k + width] - height[k - width]) * zoom * 0.5;
        const light = (0.53 * dx + 0.36 * dy + 0.78) / Math.sqrt(1 + dx * dx + dy * dy);
        const shade = 78 * (light - 0.62) - 17 * unit((4 - coverage[k]) / 5);
        for (let c = 0; c < 3; c++) rgb[k * 4 + c] = tint[c] + shade;
        rgb[k * 4 + 3] = 255 * fade * unit(coverage[k] * zoom + 0.5);
      }
    }
    ctx.putImageData(image, 0, 0);
    ctx.setTransform(zoom, 0, 0, zoom, 0, 0);
    ctx.globalCompositeOperation = "source-atop";
    // Details on a tucked thumb or a curled fingertip should disappear
    // behind a higher finger, just like its silhouette.
    const exposure = (p: Point, radius: number) => {
      const x = Math.round(p.x * zoom),
        y = Math.round(p.y * zoom);
      if (x < 0 || x >= width || y < 0 || y >= rows) return 0;
      return unit((0.36 * p.z + radius + 4 - height[y * width + x]) / 4);
    };
    for (const f of rig.fingers) {
      const chain = joints[f.finger - 1];
      const [, , last, tip] = chain;
      const angle = Math.atan2(f.lateral.y, f.lateral.x);
      const curl = (tip.x - last.x) * Math.sin(angle) - (tip.y - last.y) * Math.cos(angle);
      for (const [i, kind] of f.jointKinds.entries()) {
        if (kind === "cmc") continue;
        const joint = chain[i];
        const radius = radii[f.finger - 1][i];
        const visibility = exposure(joint, radius * 1.22);
        if (!visibility) continue;
        ctx.save();
        ctx.globalAlpha = visibility;
        ctx.translate(joint.x, joint.y);
        ctx.rotate(angle);
        drawJoint(ctx, kind, radius, f.joints[i + 1].q, skin);
        ctx.restore();
      }
      // The nail rolls over the pad as the last joint bends. Project
      // its length and let the free edge disappear last when tucked.
      const facing = unit(curl / f.bones[2] + 0.16);
      if (!facing) continue;
      const r = f.pad;
      const thumb = f.finger === 1;
      const elevation = (last.z - tip.z) / f.bones[2];
      const forward = (0.62 * elevation - 0.25 * facing) * r;
      const nail = point(tip.x + forward * Math.sin(angle), tip.y - forward * Math.cos(angle), tip.z);
      ctx.save();
      ctx.globalAlpha = exposure(nail, r) * unit(facing * 3);
      ctx.translate(nail.x, nail.y);
      ctx.rotate(angle);
      if (thumb) ctx.translate(-rig.dir * r * 0.36, 0);
      ctx.scale(thumb ? 0.62 * r : r, r * facing);
      drawNail(ctx, skin);
      ctx.restore();
    }
  }
}
