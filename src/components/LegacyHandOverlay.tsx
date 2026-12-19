import type { HandPosture } from "./handPostureModel";
import type { Rig } from "../physics/piano";
import { PIANO_MM_TO_PX } from "../solver/handKinematics";

/**
 * Downstream Android offline fallback. Upstream's new handSim renders via a
 * MuJoCo/Three/WebGL service; when that service is unreachable the deterministic
 * kinematics from the fork keep a 2D translucent hand visible over the keys.
 *
 * The old implementation drew the skin into a <canvas> inside an SVG
 * <foreignObject>. Android WebView can composite that canvas into a different
 * layer (or drop it), leaving a DOM node that is present but invisible. This
 * version draws plain SVG primitives from the same rig points, which always
 * paint in the keyboard's SVG paint pass.
 */
export function LegacyHandOverlay({
  posture,
  rig,
  dimmed,
  visible,
}: {
  posture: HandPosture;
  rig: Rig;
  dimmed: boolean;
  zoom: boolean;
  visible: boolean;
}) {
  const { hand } = posture;
  const s = rig.scale;
  const w = rig.wrist;
  const bases = rig.fingers.map((f) => f.points[0]);
  const palm = [w, bases[0], bases[1], bases[2], bases[3], bases[4]]
    .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(" ");
  const fill = hand === "RH" ? "#12998d" : "#6259c8";
  const stroke = hand === "RH" ? "#0d756d" : "#4d45a6";
  return (
    <g
      data-testid={`legacy-hand-overlay-${hand}`}
      data-crossing-style={posture.crossingStyle}
      data-resting={posture.isResting}
      data-dimmed={dimmed}
      data-renderer="svg-primitives"
      opacity={!visible ? 0 : dimmed ? 0.35 : posture.isResting ? 0.55 : 0.95}
      transform={`scale(${PIANO_MM_TO_PX})`}
      pointerEvents="none"
    >
      <polygon points={palm} fill={fill} opacity={0.55} stroke={stroke} strokeWidth={1.4 * s} strokeLinejoin="round" />
      <line
        x1={w.x}
        y1={w.y}
        x2={rig.forearm.x}
        y2={rig.forearm.y}
        stroke={fill}
        strokeWidth={40 * s}
        strokeLinecap="round"
        opacity={0.45}
      />
      {rig.fingers.map((digit) => {
        const pts = digit.points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
        return (
          <g key={digit.finger}>
            <polyline
              points={pts}
              fill="none"
              stroke={stroke}
              strokeWidth={digit.pad * 2.3}
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity={0.85}
            />
            <polyline
              points={pts}
              fill="none"
              stroke={fill}
              strokeWidth={digit.pad * 1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity={0.85}
            />
          </g>
        );
      })}
      {rig.fingers.map((digit) =>
        digit.points.slice(1).map((p, i) => (
          <circle key={`${digit.finger}-${i}`} cx={p.x} cy={p.y} r={digit.pad * 0.55} fill="#b8fff1" opacity={0.4} />
        ))
      )}
    </g>
  );
}
