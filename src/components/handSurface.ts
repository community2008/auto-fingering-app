import { clamp, point, type Point, type Rig } from "../physics/piano";
import { PIANO_MM_TO_PX, PIANO_SVG_H } from "../solver/handKinematics";

// Orthographic skin over the simulated links. Each pixel keeps the topmost
// dorsal surface, so a thumb can go under another finger without SVG seams.
export const tile = { left: -142, top: -222, width: 284, height: 275 };
const mix = (a: number, b: number, t: number) => a + t * (b - a);
const between = (a: Point, b: Point, t: number) =>
  point(mix(a.x, b.x, t), mix(a.y, b.y, t), mix(a.z, b.z, t));
const unit = (x: number) => clamp(x, 0, 1);
const smooth = (t: number) => t * t * (3 - 2 * t);
const depthScale = 0.36;

// Colour travels from the back of the hand to a softer, brighter fingertip.
const palettes = {
  RH: { palm: [5, 147, 142], tip: [57, 201, 180] },
  LH: { palm: [93, 83, 197], tip: [133, 145, 243] },
  skin: { palm: [220, 162, 140], tip: [235, 167, 152] },
};

// A short, rounded nail within the fingertip. The local unit is one pad
// radius, with the free edge pointing away from the wrist.
function drawNail(ctx: CanvasRenderingContext2D, skin: boolean) {
  ctx.beginPath();
  ctx.moveTo(0, -0.65);
  ctx.bezierCurveTo(0.54, -0.65, 0.62, -0.31, 0.57, 0.46);
  ctx.bezierCurveTo(0.52, 1.12, -0.52, 1.12, -0.57, 0.46);
  ctx.bezierCurveTo(-0.62, -0.31, -0.54, -0.65, 0, -0.65);
  const bed = ctx.createLinearGradient(-0.15, -0.65, 0.25, 0.92);
  bed.addColorStop(0, skin ? "#fff2deca" : "#ffffff96");
  bed.addColorStop(0.22, skin ? "#ffd5c8c0" : "#ffffff6e");
  bed.addColorStop(1, skin ? "#edaaa660" : "#ffffff20");
  ctx.fillStyle = bed;
  ctx.fill();
}

export class HandSurface {
  private left = 0;
  private right = 0;
  private top = 0;
  private readonly height: Float32Array;
  private readonly coverage: Float32Array;
  private readonly temp: Float32Array;
  private readonly columnSums: Float64Array;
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
    this.columnSums = new Float64Array(this.width);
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
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const invLength2 = 1 / (dx * dx + dy * dy || 1);
    const pixel = 1 / zoom;
    for (let j = ymin; j < ymax; j++) {
      const y = j * pixel - a.y;
      for (let i = xmin; i < xmax; i++) {
        const x = i * pixel - a.x,
          t = unit((x * dx + y * dy) * invLength2),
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
        const dorsal = mix(a.z, b.z, t) * depthScale + crown * relief;
        height[k] = Math.max(height[k], dorsal + Math.min(0, gap));
      }
    }
  }
  private blur(field: Float32Array, r: number) {
    // Read contiguous rows in both passes, including the vertical one.
    // Extend the edge pixels of the padded hand bounds.
    const { width, rows, temp, columnSums, left, right, top } = this;
    const norm = 1 / (2 * r + 1);
    for (let y = top; y < rows; y++) {
      const start = y * width + left;
      const end = y * width + right;
      let sum = field[start] * r;
      for (let k = 0; k <= r; k++) sum += field[start + k];
      for (let i = start; i < end; i++) {
        temp[i] = sum * norm;
        sum += field[Math.min(end - 1, i + r + 1)] - field[Math.max(start, i - r)];
      }
    }
    for (let x = left; x < right; x++) {
      let sum = temp[top * width + x] * r;
      for (let k = 0; k <= r; k++) sum += temp[(top + k) * width + x];
      columnSums[x] = sum;
    }
    for (let y = top; y < rows; y++) {
      const add = Math.min(rows - 1, y + r + 1) * width;
      const sub = Math.max(top, y - r) * width;
      for (let x = left; x < right; x++) {
        field[y * width + x] = columnSums[x] * norm;
        columnSums[x] += temp[add + x] - temp[sub + x];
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
    const bases = joints.map(([base]) => base);
    const elbow = local(rig.forearm);
    const arm = between(w, elbow, 0.34);
    this.segment(w, arm, 25 * s, 29 * s, 0.48);
    // Build the palm in the rotating hand frame, not the camera frame.
    const arch = between(bases[1], bases[4], 0.5);
    const center = between(w, arch, 0.62);
    this.segment(w, center, 22 * s, 34 * s, 0.45, 9 * s);
    for (let i = 1; i <= 4; i++) {
      const offset = rig.dir * (i - 2.5) * 7.8 * s;
      const start = point(w.x + rig.across.x * offset, w.y + rig.across.y * offset, w.z);
      const end = bases[i];
      const shaft = between(start, end, 0.72);
      this.segment(start, shaft, 10 * s, 12 * s, 1, 8 * s);
      this.segment(shaft, end, 12 * s, 8 * s, 1, 6 * s, -1.3 * s);
      if (i > 1) this.segment(bases[i - 1], end, 9 * s, 8 * s);
    }
    // The web attaches part-way up the proximal phalanges. Its free
    // edge recedes towards the palm as neighbouring fingers spread.
    for (let i = 1; i < 4; i++) {
      const [a, b] = joints[i],
        [c, d] = joints[i + 1];
      const gap = Math.hypot(d.x - b.x, d.y - b.y) / s;
      const reach = clamp(0.25 - (gap - 18) / 160, 0.1, 0.25);
      this.segment(between(a, b, reach), between(c, d, reach), 5.4 * s, 4.8 * s);
    }
    const thumb = joints[0][1];
    const web = between(bases[0], thumb, 0.55);
    web.z -= 9;
    this.segment(between(w, bases[0], 0.75), web, 14 * s, 12.5 * s, 0.84, 8 * s);
    this.segment(web, between(bases[1], center, 0.24), 11 * s, 10 * s, 0.84);
    this.segment(between(web, thumb, 0.82), between(bases[1], center, 0.08), 7 * s, 8 * s, 0.9, 4 * s);

    for (const f of rig.fingers) {
      const p = joints[f.finger - 1],
        r = f.pad;
      // A continuous taper and small changes of volume carry the bend.
      // A raised joint should catch light without a separate painted seam.
      const base = f.finger === 1 ? 1.32 : 1.35;
      const bend = 1.12 + 0.055 * unit(f.joints[2].q);
      const last = 1.02 + 0.045 * unit(f.joints[3].q);
      this.segment(p[0], p[1], base * r, bend * r, 1, 4 * s, r * 0.13);
      this.segment(p[1], p[2], bend * r, last * r, 1, 0, r * 0.08);
      this.segment(p[2], p[3], last * r, r);
    }
    this.blur(coverage, Math.round(2.7 * zoom));
    this.blur(coverage, Math.round(1.6 * zoom));
    this.blur(height, Math.round(2.8 * zoom));
    this.blur(height, Math.round(1.8 * zoom));
    const { palm, tip } = palettes[skin ? "skin" : rig.side];
    // Fade before either the forearm or the full-palm viewport ends.
    const end = w.y + Math.min(42, PIANO_SVG_H / PIANO_MM_TO_PX - rig.wrist.y);
    const rgb = image.data;
    rgb.fill(0);
    for (let y = Math.max(1, this.top); y < rows - 1; y++) {
      const fade = smooth(unit((end - y / zoom) / 58));
      if (!fade) break;
      for (let x = Math.max(1, this.left); x < Math.min(width - 1, this.right); x++) {
        const k = y * width + x;
        if (coverage[k] < -0.5) continue;
        const dx = (height[k + 1] - height[k - 1]) * zoom * 0.5;
        const dy = (height[k + width] - height[k - width]) * zoom * 0.5;
        const along = (w.x - x / zoom) * rig.back.x + (w.y - y / zoom) * rig.back.y;
        const distal = smooth(unit((along / s - 34) / 100));
        const light = (0.46 * dx + 0.4 * dy + 0.79) / Math.sqrt(1 + dx * dx + dy * dy);
        const bevel = unit(1 - coverage[k] / (4 * s));
        const rim = unit(1 - coverage[k] / (1.35 * s));
        const shade = 109 * (light - 0.62) - 31 * bevel + (skin ? 18 : 54) * rim;
        for (let c = 0; c < 3; c++) rgb[k * 4 + c] = mix(palm[c], tip[c], distal) + shade;
        rgb[k * 4 + 3] = 255 * fade * unit(coverage[k] * zoom + 0.5);
      }
    }
    ctx.putImageData(image, 0, 0);
    ctx.setTransform(zoom, 0, 0, zoom, 0, 0);
    ctx.globalCompositeOperation = "source-atop";
    // Details on a tucked thumb or a curled fingertip should disappear
    // behind a higher finger, just like its silhouette.
    const exposure = (p: Point, radius: number) => {
      // Sample between pixels so highlights fade smoothly at an occluding edge.
      const x = p.x * zoom;
      const y = p.y * zoom;
      if (x < 0 || x >= width - 1 || y < 0 || y >= rows - 1) return 0;
      const ix = Math.floor(x);
      const iy = Math.floor(y);
      const k = iy * width + ix;
      const surface = mix(
        mix(height[k], height[k + 1], x - ix),
        mix(height[k + width], height[k + width + 1], x - ix),
        y - iy
      );
      return smooth(unit((depthScale * p.z + radius + 4 - surface) / 4));
    };
    for (const f of rig.fingers) {
      const [, , last, tip] = joints[f.finger - 1];
      const angle = Math.atan2(f.lateral.y, f.lateral.x);
      const sin = Math.sin(angle);
      const cos = Math.cos(angle);
      const curl = (tip.x - last.x) * sin - (tip.y - last.y) * cos;
      // The nail rolls over the pad as the last joint bends. Project
      // its length and let the free edge disappear last when tucked.
      const facing = unit(curl / f.bones[2] + 0.16);
      if (!facing) continue;
      const r = f.pad;
      const thumb = f.finger === 1;
      const elevation = (last.z - tip.z) / f.bones[2];
      const forward = (0.62 * elevation - 0.25 * facing) * r;
      const offset = thumb ? -rig.dir * r * 0.36 : 0;
      const nail = point(
        tip.x + forward * sin + offset * cos,
        tip.y - forward * cos + offset * sin,
        tip.z
      );
      const alpha = exposure(nail, r) * smooth(unit(facing * 3));
      if (!alpha) continue;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(nail.x, nail.y);
      ctx.rotate(angle);
      ctx.scale(thumb ? 0.62 * r : r, r * facing);
      drawNail(ctx, skin);
      ctx.restore();
    }
  }
}
