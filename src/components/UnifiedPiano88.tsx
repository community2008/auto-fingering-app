import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PlaybackFrame } from "../audio/playbackEngine";
import {
  DEFAULT_HAND_SPAN_PROFILE,
  type Hand,
  type HandSpanProfile,
  type PracticeMode,
  type ScoreDocument,
  type SolveResult,
  type TransitionCue,
  type WaitingResetReason,
} from "../domain/types";
import type { BridgeHandPositionPreview } from "../guided/bridgeWindow";
import { isBlackKey, midiToPitchLabel } from "../solver/keyboard";
import { whiteKeyIndexToMidi } from "./dualTrackModel";
import {
  PIANO_MAX_MIDI,
  PIANO_MIN_MIDI,
  PIANO_WHITE_KEY_COUNT,
  buildHandPostureIndex,
  computeDualHandPostureFrameAtTime,
  midiToWhiteUnitX,
  type DualHandPostureFrame,
  type HandPosture,
} from "./handPostureModel";

import {
  PIANO_BLACK_KEY_H,
  PIANO_BLACK_KEY_W,
  PIANO_KEYBED_BOTTOM_Y,
  PIANO_KEYS_Y,
  PIANO_MM_TO_PX,
  PIANO_SVG_H,
  PIANO_WHITE_KEY_H,
  PIANO_WHITE_KEY_W,
} from "../solver/handKinematics";
import { PianoMotion, scoreTracks } from "../physics/trajectory";
import { HandOverlay, FingerLabels, UpcomingMarkers, contactBadges } from "./PianoHands";

export interface PianoCommandBadge {
  label: string;
  disabled?: boolean;
  title?: string;
}

export interface UnifiedPiano88Props {
  scoreDoc: ScoreDocument | null;
  solveResult: SolveResult | null;
  selectedSliceId: string | null;
  handSpanProfile?: HandSpanProfile;
  playbackFrame?: PlaybackFrame | null;
  practiceMode?: PracticeMode;
  showOverhead?: boolean;
  showFullPalm?: boolean;
  /** When true (L2/L3 or hide-keyboard-early), hides target highlights, hand skeleton, and overhead lanes, keeping calm key-press echo only. */
  scaffoldingHideTargets?: boolean;
  wrongMidis?: ReadonlySet<number>;
  hitMidis?: ReadonlySet<number>;
  pressedMidis?: ReadonlySet<number>;
  sustainPedalPressed?: boolean;
  waitingTainted?: boolean;
  waitingResetReason?: WaitingResetReason;
  waitingIsHolding?: boolean;
  waitingHoldProgress?: number;
  commandKeyBadges?: Partial<Record<21 | 22 | 23 | 108, PianoCommandBadge>>;
  bridgeHandPreview?: BridgeHandPositionPreview | null;
  onSelectSlice?: (sliceId: string) => void;
  onAuditionMidi?: (midi: number) => void;
  onVirtualNoteOn?: (midi: number, velocity?: number) => void;
  onVirtualNoteOff?: (midi: number) => void;
}

const WHITE_KEY_W = PIANO_WHITE_KEY_W;
const WHITE_KEY_H = PIANO_WHITE_KEY_H;
const BLACK_KEY_W = PIANO_BLACK_KEY_W;
const BLACK_KEY_H = PIANO_BLACK_KEY_H;
const SVG_W = PIANO_WHITE_KEY_COUNT * WHITE_KEY_W; // 1248

const RH_LANE_Y = 6;
const LH_LANE_Y = 25;
const FALLBOARD_Y = PIANO_KEYS_Y - 4;
const KEYS_Y = PIANO_KEYS_Y;
const SVG_BOTTOM_Y = PIANO_KEYBED_BOTTOM_Y + 2;

function cueColors(severity: TransitionCue["severity"]): { stroke: string; bg: string } {
  if (severity === "danger") return { stroke: "#dc2626", bg: "#fee2e2" };
  if (severity === "warn") return { stroke: "#d97706", bg: "#fef3c7" };
  return { stroke: "#2563eb", bg: "#eff6ff" };
}

function handPalette(hand: Hand) {
  return hand === "RH"
    ? { stroke: "#0f766e", posBg: "rgba(20,184,166,.16)" }
    : { stroke: "#4338ca", posBg: "rgba(99,102,241,.16)" };
}

function OverheadHandLane({
  posture,
  laneY,
  dimmed = false,
  showUpcoming = false,
}: {
  posture: HandPosture;
  laneY: number;
  dimmed?: boolean;
  showUpcoming?: boolean;
}) {
  const pal = handPalette(posture.hand);
  const hp = posture.handPosition;
  const primaryCue = posture.transitionCues[0] ?? null;
  const upcoming = showUpcoming ? (posture.upcomingShift ?? null) : null;

  const hpSpan = useMemo(() => {
    if (!hp) return null;
    const loMidi = whiteKeyIndexToMidi(Math.min(hp.thumbKey, hp.pinkyKey));
    const hiMidi = whiteKeyIndexToMidi(Math.max(hp.thumbKey, hp.pinkyKey));
    const x1 = (midiToWhiteUnitX(loMidi) - 0.5) * WHITE_KEY_W + 2;
    const x2 = (midiToWhiteUnitX(hiMidi) + 0.5) * WHITE_KEY_W - 2;
    return {
      x1,
      x2,
      label: `${midiToPitchLabel(loMidi)}–${midiToPitchLabel(hiMidi)}`,
    };
  }, [hp]);

  const nextHpSpan = useMemo(() => {
    const nextHp = upcoming?.nextHandPosition;
    if (!nextHp) return null;
    if (hp && nextHp.thumbKey === hp.thumbKey && nextHp.pinkyKey === hp.pinkyKey) return null;
    const loMidi = whiteKeyIndexToMidi(Math.min(nextHp.thumbKey, nextHp.pinkyKey));
    const hiMidi = whiteKeyIndexToMidi(Math.max(nextHp.thumbKey, nextHp.pinkyKey));
    const x1 = (midiToWhiteUnitX(loMidi) - 0.5) * WHITE_KEY_W + 2;
    const x2 = (midiToWhiteUnitX(hiMidi) + 0.5) * WHITE_KEY_W - 2;
    return { x1, x2 };
  }, [upcoming, hp]);

  return (
    <g
      data-testid={`overhead-lane-${posture.hand}`}
      data-dimmed={dimmed ? "true" : "false"}
      opacity={dimmed ? 0.3 : 1}
    >
      {nextHpSpan && (
        <rect
          data-testid={`upcoming-hand-span-${posture.hand}`}
          x={nextHpSpan.x1}
          y={laneY + 1}
          width={Math.max(WHITE_KEY_W, nextHpSpan.x2 - nextHpSpan.x1)}
          height={14}
          rx={4}
          fill="none"
          stroke={pal.stroke}
          strokeWidth={1}
          strokeOpacity={0.45}
          strokeDasharray="2,2"
        />
      )}

      {hpSpan && (
        <g>
          <rect
            x={hpSpan.x1}
            y={laneY}
            width={Math.max(WHITE_KEY_W, hpSpan.x2 - hpSpan.x1)}
            height={16}
            rx={4}
            fill={pal.posBg}
            stroke={pal.stroke}
            strokeWidth={1}
            strokeDasharray="3,2"
          />
          <text
            x={(hpSpan.x1 + hpSpan.x2) / 2}
            y={laneY + 11}
            textAnchor="middle"
            fontSize={9}
            fontWeight={600}
            fill={pal.stroke}
          >
            {posture.hand} [{hpSpan.label}]
          </text>
        </g>
      )}

      {primaryCue &&
        (() => {
          const fromX = midiToWhiteUnitX(primaryCue.fromMidi) * WHITE_KEY_W;
          const toX = midiToWhiteUnitX(primaryCue.toMidi) * WHITE_KEY_W;
          const midX = (fromX + toX) / 2;
          const colors = cueColors(primaryCue.cue.severity);
          return (
            <g data-testid={`transition-cue-${posture.hand}`}>
              {Math.abs(toX - fromX) > 4 && (
                <path
                  d={`M ${fromX} ${laneY + 14} Q ${midX} ${Math.max(2, laneY - 3)} ${toX} ${laneY + 14}`}
                  fill="none"
                  stroke={colors.stroke}
                  strokeWidth={1.6}
                  strokeDasharray={primaryCue.isSequential ? undefined : "4,2"}
                />
              )}
              <rect
                x={Math.max(4, Math.min(SVG_W - 110, midX - 48))}
                y={laneY}
                width={96}
                height={15}
                rx={7}
                fill={colors.bg}
                stroke={colors.stroke}
                strokeWidth={0.8}
              />
              <text
                x={Math.max(52, Math.min(SVG_W - 62, midX))}
                y={laneY + 10.5}
                textAnchor="middle"
                fontSize={8.5}
                fontWeight={700}
                fill={colors.stroke}
              >
                {primaryCue.cue.label}
              </text>
            </g>
          );
        })()}

      {upcoming &&
        (() => {
          const fromX = midiToWhiteUnitX(upcoming.fromMidi) * WHITE_KEY_W;
          const toX = midiToWhiteUnitX(upcoming.toMidi) * WHITE_KEY_W;
          const midX = (fromX + toX) / 2;
          const colors = cueColors(upcoming.severity);
          const pillW = 104;
          const rawPillX = primaryCue ? toX - pillW / 2 : midX - pillW / 2;
          const pillX = Math.max(4, Math.min(SVG_W - pillW - 4, rawPillX));
          return (
            <g data-testid={`upcoming-shift-cue-${posture.hand}`}>
              {Math.abs(toX - fromX) > 4 && (
                <path
                  d={`M ${fromX} ${laneY + 14} Q ${midX} ${Math.max(2, laneY - 2)} ${toX} ${laneY + 13}`}
                  fill="none"
                  stroke={colors.stroke}
                  strokeWidth={1.5}
                  strokeDasharray="3.5,2.5"
                  markerEnd={`url(#upcoming-arrow-${upcoming.severity})`}
                />
              )}
              <rect
                x={pillX}
                y={laneY}
                width={pillW}
                height={15}
                rx={7}
                fill={colors.bg}
                fillOpacity={0.94}
                stroke={colors.stroke}
                strokeWidth={0.9}
                strokeDasharray="3,2"
              />
              <text
                x={pillX + pillW / 2}
                y={laneY + 10.5}
                textAnchor="middle"
                fontSize={8.2}
                fontWeight={700}
                fill={colors.stroke}
              >
                → 即将: {upcoming.label}
              </text>
            </g>
          );
        })()}
    </g>
  );
}

/** The score drives target cues. Only validated simulated hands overlay the keys. */
export function UnifiedPiano88({
  scoreDoc,
  solveResult,
  selectedSliceId,
  handSpanProfile = DEFAULT_HAND_SPAN_PROFILE,
  playbackFrame = null,
  practiceMode = "both",
  showOverhead = true,
  showFullPalm = true,
  scaffoldingHideTargets = false,
  wrongMidis,
  hitMidis,
  pressedMidis,
  sustainPedalPressed = false,
  waitingTainted = false,
  waitingResetReason = null,
  waitingIsHolding = false,
  waitingHoldProgress = 0,
  commandKeyBadges,
  bridgeHandPreview = null,
  onSelectSlice,
  onAuditionMidi,
  onVirtualNoteOn,
  onVirtualNoteOff,
}: UnifiedPiano88Props) {
  const dimRh = practiceMode === "lh-only";
  const dimLh = practiceMode === "rh-only";
  const [auditionMidi, setAuditionMidi] = useState<number | null>(null);
  const pointerDownMidisRef = useRef<Set<number>>(new Set());
  const pointerReleaseTimerRef = useRef<number | null>(null);

  const postureIndex = useMemo(() => {
    if (!scoreDoc || !solveResult || scoreDoc.onsetSlices.length === 0) return null;
    return buildHandPostureIndex(scoreDoc, solveResult, handSpanProfile);
  }, [scoreDoc, solveResult, handSpanProfile]);

  const [skin, setSkin] = useState(false);
  const [zoom, setZoom] = useState(false);
  const enlarged = zoom && !scaffoldingHideTargets;
  const scroll = useRef<HTMLDivElement>(null);
  const displayFrame = useMemo<DualHandPostureFrame>(() => {
    const slice =
      postureIndex?.scoreDoc.onsetSlices[postureIndex.sliceIndexById.get(selectedSliceId ?? "") ?? 0];
    const time =
      playbackFrame?.scoreSec ??
      (slice ? slice.onsetSec + Math.min(0.04, ...slice.notes.map((n) => n.durationSec / 2)) : 0);
    return computeDualHandPostureFrameAtTime(postureIndex, time, handSpanProfile.preset);
  }, [playbackFrame?.scoreSec, postureIndex, selectedSliceId, handSpanProfile.preset]);
  const motion = useMemo(
    () =>
      postureIndex && !scaffoldingHideTargets
        ? new PianoMotion(scoreTracks(postureIndex), postureIndex.spanPreset)
        : null,
    [postureIndex, scaffoldingHideTargets]
  );
  const physical = useMemo(() => {
    if (!motion) return null;
    const world = motion.at(displayFrame.scoreSec);
    return { world, check: motion.check(displayFrame.scoreSec, world) };
  }, [motion, displayFrame.scoreSec]);
  const check = physical?.check;
  const badges = contactBadges(displayFrame, physical?.world, check?.invalidHands);
  const dim = { LH: dimLh, RH: dimRh };
  const keyDepth = (midi: number) =>
    physical && !physical.check.extra.includes(midi) ? physical.world.keys[midi - 21].depth : 0;
  const [narrow, setNarrow] = useState(false);
  const [focus, setFocus] = useState({ center: SVG_W / 2, span: 0 });
  const xs = badges.map((b) => b.x);
  const low = xs.length ? Math.min(...xs) : SVG_W / 2;
  const high = xs.length ? Math.max(...xs) : low;
  const targetCenter = (low + high) / 2;
  const toggleZoom = () => {
    setFocus({ center: targetCenter, span: high - low });
    setZoom((value) => !value);
  };
  const centerOnResize = useEffectEvent((box: HTMLDivElement) => {
    const center = enlarged ? focus.center : targetCenter;
    setNarrow(box.clientWidth > 0 && box.clientWidth < 700);
    box.scrollLeft = (box.scrollWidth * center) / SVG_W - box.clientWidth / 2;
  });
  useLayoutEffect(() => {
    const box = scroll.current;
    if (!box) return;
    let width = -1;
    const resize = () => {
      if (width === box.clientWidth) return;
      width = box.clientWidth;
      centerOnResize(box);
    };
    resize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(resize);
    observer.observe(box);
    return () => observer.disconnect();
  }, [enlarged, narrow, scoreDoc, motion]);

  // Freeze the region on zoom. On a phone, fold a wide passage at a key
  // boundary into two adjacent ranges of the same physical keyboard.
  const compact = narrow && enlarged;
  const rows = compact && focus.span > 12 * WHITE_KEY_W ? 2 : 1;
  const bandWidth = compact
    ? Math.min(
        SVG_W / rows,
        WHITE_KEY_W * Math.max(rows === 2 ? 18 : 15, Math.ceil((focus.span / WHITE_KEY_W + 5) / rows))
      )
    : SVG_W;
  const startX = compact
    ? Math.max(
        0,
        Math.min(
          SVG_W - bandWidth * rows,
          Math.round((focus.center - (bandWidth * rows) / 2) / WHITE_KEY_W) * WHITE_KEY_W
        )
      )
    : 0;

  // Precompute fixed physical 88-key layout (52 white + 36 black)
  const keysLayout = useMemo(() => {
    const whites: Array<{ midi: number; x: number; label: string | null }> = [];
    const blacks: Array<{ midi: number; x: number }> = [];

    for (let m = PIANO_MIN_MIDI; m <= PIANO_MAX_MIDI; m++) {
      const unitX = midiToWhiteUnitX(m);
      if (!isBlackKey(m)) {
        const x = (unitX - 0.5) * WHITE_KEY_W;
        const pc = ((m % 12) + 12) % 12;
        const label = pc === 0 || m === PIANO_MIN_MIDI ? midiToPitchLabel(m) : null;
        whites.push({ midi: m, x, label });
      } else {
        const x = unitX * WHITE_KEY_W - BLACK_KEY_W / 2;
        blacks.push({ midi: m, x });
      }
    }
    return { whites, blacks };
  }, []);

  const slices = scoreDoc?.onsetSlices ?? [];
  const currentIdx = useMemo(() => {
    if (!selectedSliceId) return slices.length > 0 ? 0 : -1;
    const idx = slices.findIndex((s) => s.sliceId === selectedSliceId);
    return idx >= 0 ? idx : slices.length > 0 ? 0 : -1;
  }, [slices, selectedSliceId]);
  const selectedSlice = currentIdx >= 0 ? slices[currentIdx] : null;
  const rhHandPos = displayFrame.rh.handPosition;
  const lhHandPos = displayFrame.lh.handPosition;

  const handleKeyPress = (midi: number) => {
    // If pointerDown already triggered this note and pointerUp released it, avoid duplicate click firing
    if (pointerDownMidisRef.current.has(midi)) {
      pointerDownMidisRef.current.delete(midi);
      return;
    }
    if (pointerReleaseTimerRef.current !== null) {
      window.clearTimeout(pointerReleaseTimerRef.current);
      pointerReleaseTimerRef.current = null;
    }
    setAuditionMidi(midi);
    onVirtualNoteOn?.(midi, 96);
    onAuditionMidi?.(midi);
    pointerReleaseTimerRef.current = window.setTimeout(() => {
      pointerReleaseTimerRef.current = null;
      setAuditionMidi((prev) => (prev === midi ? null : prev));
      onVirtualNoteOff?.(midi);
    }, 180);
  };

  const handleKeyPointerDown = (midi: number) => {
    if (pointerReleaseTimerRef.current !== null) {
      window.clearTimeout(pointerReleaseTimerRef.current);
      pointerReleaseTimerRef.current = null;
    }
    pointerDownMidisRef.current.add(midi);
    setAuditionMidi(midi);
    onVirtualNoteOn?.(midi, 96);
    onAuditionMidi?.(midi);
  };

  const handleKeyPointerUp = (midi: number) => {
    if (!pointerDownMidisRef.current.has(midi)) return;
    setAuditionMidi((prev) => (prev === midi ? null : prev));
    onVirtualNoteOff?.(midi);
  };

  const viewBoxTop = scaffoldingHideTargets ? FALLBOARD_Y : showOverhead ? -62 : -16;
  const viewBoxBottom = showFullPalm && !scaffoldingHideTargets ? PIANO_SVG_H : SVG_BOTTOM_Y;
  const viewBoxHeight = viewBoxBottom - viewBoxTop;
  const showUpcomingPreview = !playbackFrame && !scaffoldingHideTargets;

  return (
    <section
      data-testid="unified-piano-88"
      data-scaffolding-hidden={scaffoldingHideTargets ? "true" : "false"}
      aria-label="88键双手钢琴键盘"
      className={`border-t border-slate-300 bg-white px-2.5 pt-1 shadow-[0_-4px_12px_rgba(15,23,42,0.05)] sm:px-3.5 ${
        showFullPalm && !scaffoldingHideTargets ? "pb-1" : "pb-0"
      }`}
    >
      <div className="mx-auto max-w-[1600px]">
        <div className="mb-0.5 flex flex-nowrap items-center justify-between gap-1.5 overflow-x-auto text-xs">
          <div className="flex shrink-0 items-center gap-1.5">
            <span className="shrink-0 whitespace-nowrap font-semibold text-slate-900">
              <span className="hidden xl:inline">88 键钢琴与双手实时模拟</span>
              <span className="xl:hidden">88 键</span>
            </span>
            {!scaffoldingHideTargets && slices.length > 0 && (
              <>
                <button
                  type="button"
                  data-testid="piano-zoom"
                  onClick={toggleZoom}
                  aria-pressed={enlarged}
                  className="shrink-0 rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                >
                  {enlarged ? "88 键全景" : "放大键盘"}
                </button>
                <button
                  type="button"
                  data-testid="piano-skin"
                  onClick={() => setSkin((value) => !value)}
                  aria-pressed={skin}
                  className="shrink-0 rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                >
                  {skin ? "双色手型" : "自然肤色"}
                </button>
                {check && check.invalidHands.size > 0 && (
                  <span
                    data-testid="simulation-unavailable"
                    data-hidden-hands={[...check.hiddenHands].join(" ")}
                    className="shrink-0 text-[11px] text-amber-800"
                  >
                    {[...check.invalidHands]
                      .map(
                        (hand) =>
                          (hand === "LH" ? "左手" : "右手") +
                          (check.unorderedHands.has(hand)
                            ? "琶音顺序未定"
                            : check.hiddenHands.has(hand)
                              ? "仅示目标"
                              : "触键时间有偏差")
                      )
                      .join("、")}
                  </span>
                )}
              </>
            )}
            {scaffoldingHideTargets ? (
              <span
                data-testid="piano-scaffolding-hidden-badge"
                className="shrink-0 whitespace-nowrap rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600"
              >
                撤拐态 · 仅保留平静按键回显（按 B0 / F 瞬时查看指法）
              </span>
            ) : (
              <>
                <span className="hidden shrink-0 items-center gap-1 whitespace-nowrap rounded-full sm:inline-flex bg-indigo-50 px-1.5 py-0.5 text-[11px] font-medium text-indigo-700">
                  <span className="h-2 w-2 rounded-full bg-indigo-600" />
                  左手{" "}
                  {lhHandPos
                    ? `${midiToPitchLabel(whiteKeyIndexToMidi(Math.min(lhHandPos.thumbKey, lhHandPos.pinkyKey)))}–${midiToPitchLabel(whiteKeyIndexToMidi(Math.max(lhHandPos.thumbKey, lhHandPos.pinkyKey)))}`
                    : "休止"}
                </span>
                <span className="hidden shrink-0 items-center gap-1 whitespace-nowrap rounded-full sm:inline-flex bg-teal-50 px-1.5 py-0.5 text-[11px] font-medium text-teal-800">
                  <span className="h-2 w-2 rounded-full bg-teal-600" />
                  右手{" "}
                  {rhHandPos
                    ? `${midiToPitchLabel(whiteKeyIndexToMidi(Math.min(rhHandPos.thumbKey, rhHandPos.pinkyKey)))}–${midiToPitchLabel(whiteKeyIndexToMidi(Math.max(rhHandPos.thumbKey, rhHandPos.pinkyKey)))}`
                    : "休止"}
                </span>
                {selectedSlice && (
                  <span
                    data-testid="piano-slice-summary"
                    className="hidden truncate text-[11px] text-slate-500 md:inline md:max-w-[180px] lg:max-w-[280px]"
                  >
                    第{selectedSlice.measureIndex + 1}小节 ·{" "}
                    {selectedSlice.hand === "RH" ? "右手" : "左手"} ·{" "}
                    {selectedSlice.notes.map((n) => midiToPitchLabel(n.midi)).join("+")}
                  </span>
                )}
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            {waitingIsHolding && (
              <span
                data-testid="waiting-hold-progress-badge"
                data-hold-progress={Math.round(waitingHoldProgress * 100)}
                className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800"
              >
                <span>保持时值 {Math.round(waitingHoldProgress * 100)}%</span>
                <span className="h-1.5 w-12 overflow-hidden rounded-full bg-emerald-200">
                  <span
                    className="block h-full bg-emerald-600 transition-all"
                    style={{ width: `${Math.min(100, Math.round(waitingHoldProgress * 100))}%` }}
                  />
                </span>
              </span>
            )}
            {(waitingTainted || waitingResetReason) && (
              <span
                data-testid="waiting-strict-fault-badge"
                data-fault-reason={waitingResetReason ?? "tainted"}
                className="rounded-full border border-red-300 bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-700"
              >
                {waitingResetReason === "early-release"
                  ? waitingTainted
                    ? "时值不足 · 请松开所有键重弹"
                    : "时值不足 · 请按住直到时值达标"
                  : waitingTainted
                    ? "存在误触 · 请松开所有键重弹"
                    : "误触已重置 · 请重新弹奏"}
              </span>
            )}
            {sustainPedalPressed && (
              <span
                data-testid="midi-sustain-indicator"
                className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800"
              >
                延音踏板
              </span>
            )}
            <span className="hidden whitespace-nowrap text-[11px] text-slate-400 2xl:inline">
              点击琴键或按 Z–M / Q–I 键试听
            </span>
            {slices.length > 0 && (
              <>
                <span className="ml-1 hidden min-[380px]:inline text-[11px] text-slate-500">
                  切片 {currentIdx + 1}/{slices.length}
                </span>
                <button
                  type="button"
                  data-testid="slice-prev-btn"
                  disabled={currentIdx <= 0}
                  onClick={() => {
                    if (currentIdx > 0 && onSelectSlice) {
                      onSelectSlice(slices[currentIdx - 1].sliceId);
                    }
                  }}
                  className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  上一步
                </button>
                <button
                  type="button"
                  data-testid="slice-next-btn"
                  disabled={currentIdx < 0 || currentIdx >= slices.length - 1}
                  onClick={() => {
                    if (currentIdx >= 0 && currentIdx < slices.length - 1 && onSelectSlice) {
                      onSelectSlice(slices[currentIdx + 1].sliceId);
                    }
                  }}
                  className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  下一步
                </button>
              </>
            )}
          </div>
        </div>

        <div ref={scroll} className="overflow-x-auto">
          {bridgeHandPreview && !scaffoldingHideTargets && (
            <div
              data-testid="bridge-hand-position-preview"
              className="mb-1 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50/90 px-2.5 py-1 text-[11px] text-amber-950"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded bg-amber-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                  Bridge 手位预览
                </span>
                <span className="font-medium">{bridgeHandPreview.prepCueLabel}</span>
                <span className="text-amber-800">{bridgeHandPreview.shiftSummary}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[10px] text-amber-900">
                {bridgeHandPreview.beforeRange.rh && (
                  <span>接缝前 RH {bridgeHandPreview.beforeRange.rh.label}</span>
                )}
                {bridgeHandPreview.afterRange.rh && (
                  <span className="font-semibold text-teal-800">
                    → 接缝后 RH {bridgeHandPreview.afterRange.rh.label}
                  </span>
                )}
                {bridgeHandPreview.beforeRange.lh && (
                  <span>接缝前 LH {bridgeHandPreview.beforeRange.lh.label}</span>
                )}
                {bridgeHandPreview.afterRange.lh && (
                  <span className="font-semibold text-indigo-800">
                    → 接缝后 LH {bridgeHandPreview.afterRange.lh.label}
                  </span>
                )}
              </div>
            </div>
          )}
          <svg
            width={bandWidth}
            height={viewBoxHeight * rows}
            viewBox={`0 ${viewBoxTop} ${bandWidth} ${viewBoxHeight * rows}`}
            preserveAspectRatio="xMidYMid meet"
            className={
              compact
                ? "block h-auto w-full select-none"
                : enlarged
                  ? "block h-auto w-[1800px] max-w-none select-none"
                  : `mx-auto block h-auto w-full min-w-[740px] select-none md:min-w-0 ${
                      showOverhead && !scaffoldingHideTargets
                        ? "max-h-[min(260px,24dvh)] xl:max-h-[min(260px,27dvh)]"
                        : showFullPalm && !scaffoldingHideTargets
                          ? "max-h-[min(248px,22dvh)] xl:max-h-[min(248px,25dvh)]"
                          : "max-h-[min(148px,17dvh)] xl:max-h-[min(148px,18dvh)]"
                    }`
            }
          >
            <defs>
              <linearGradient id="key-black" x2="0" y2="1">
                <stop stopColor="#192630" />
                <stop offset="1" stopColor="#334250" />
              </linearGradient>
              <linearGradient id="key-ivory" x2="0" y2="1">
                <stop stopColor="#e9eff2" />
                <stop offset=".84" stopColor="#fdfefe" />
                <stop offset="1" stopColor="#f8fafb" />
              </linearGradient>
              <linearGradient id="piano-dual-overlap" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#818cf8" />
                <stop offset="50%" stopColor="#818cf8" />
                <stop offset="50%" stopColor="#2dd4bf" />
                <stop offset="100%" stopColor="#2dd4bf" />
              </linearGradient>
              {(["info", "warn", "danger"] as const).map((sev) => {
                const c = cueColors(sev).stroke;
                return (
                  <marker
                    key={sev}
                    id={`upcoming-arrow-${sev}`}
                    viewBox="0 0 8 8"
                    refX="6"
                    refY="4"
                    markerWidth="5.5"
                    markerHeight="5.5"
                    orient="auto"
                  >
                    <path d="M 1 1.5 L 7 4 L 1 6.5 z" fill={c} />
                  </marker>
                );
              })}
            </defs>

            {Array.from({ length: rows }, (_, row) => {
              const left = startX + row * bandWidth;
              const inRange = (x: number) => x >= left && x < left + bandWidth;
              return (
                <svg
                  key={row}
                  data-keyboard-row={row}
                  x={0}
                  y={viewBoxTop + row * viewBoxHeight}
                  width={bandWidth}
                  height={viewBoxHeight}
                  viewBox={`${left} ${viewBoxTop} ${bandWidth} ${viewBoxHeight}`}
                  overflow="hidden"
                >
                  {/* Overhead Dual Lanes: RH Top, LH Bottom */}
                  {showOverhead && !scaffoldingHideTargets && (
                    <g transform="translate(0 -62)">
                      <OverheadHandLane
                        posture={displayFrame.rh}
                        laneY={RH_LANE_Y}
                        dimmed={dimRh}
                        showUpcoming={showUpcomingPreview}
                      />
                      <OverheadHandLane
                        posture={displayFrame.lh}
                        laneY={LH_LANE_Y}
                        dimmed={dimLh}
                        showUpcoming={showUpcomingPreview}
                      />
                    </g>
                  )}

                  {/* Fallboard Divider */}
                  <rect x={0} y={FALLBOARD_Y} width={SVG_W} height={4} fill="#1e293b" rx={1} />

                  {/* 52 White Keys */}
                  <g data-layer="white-keys">
                    {keysLayout.whites.map(({ midi, x }) => {
                      if (!inRange(x + WHITE_KEY_W / 2)) return null;
                      const info = scaffoldingHideTargets
                        ? undefined
                        : displayFrame.activeKeyHighlights.get(midi);
                      const isPressed = Boolean(pressedMidis?.has(midi));
                      const isAudition = auditionMidi === midi || isPressed;
                      const isWrong = wrongMidis?.has(midi) ?? false;
                      const isHit = scaffoldingHideTargets ? false : (hitMidis?.has(midi) ?? false);
                      const isAccompanimentOnly = Boolean(
                        (dimLh && info?.lh && !info?.rh) || (dimRh && info?.rh && !info?.lh)
                      );
                      const isBoth = Boolean(info?.rh && info?.lh);
                      const isPedalSustained = Boolean(info?.lhPedalSustained || info?.rhPedalSustained);
                      const isPedalOnly = Boolean(
                        !isBoth &&
                          ((info?.rh === "held" && info?.rhPedalSustained) ||
                            (info?.lh === "held" && info?.lhPedalSustained))
                      );
                      let fill = "url(#key-ivory)";
                      if (isWrong) {
                        fill = "#ef4444";
                      } else if (isHit) {
                        fill = "#86efac";
                      } else if (isPressed) {
                        fill = scaffoldingHideTargets ? "#cbd5e1" : "#fde68a";
                      } else if (isBoth) {
                        fill = "url(#piano-dual-overlap)";
                      } else if (info?.rh === "active") {
                        fill = dimRh ? "#ccfbf1" : "#5eead4";
                      } else if (info?.rh === "held") {
                        fill = info?.rhPedalSustained || dimRh ? "#f0fdfa" : "#ccfbf1";
                      } else if (info?.lh === "active") {
                        fill = dimLh ? "#e0e7ff" : "#a5b4fc";
                      } else if (info?.lh === "held") {
                        fill = info?.lhPedalSustained || dimLh ? "#eef2ff" : "#e0e7ff";
                      } else if (isAudition) {
                        fill = "#fde68a";
                      }

                      const hasPressed = Boolean(info || isAudition || isWrong || isHit);
                      const pressShift = isPressed || isWrong || isHit ? 2 : keyDepth(midi) * 0.2;

                      return (
                        <g
                          key={midi}
                          data-testid={`piano-key-${midi}`}
                          data-midi={midi}
                          data-key-rh={info?.rh}
                          data-key-lh={info?.lh}
                          data-pedal-sustained={isPedalSustained ? "true" : undefined}
                          data-wrong-note={isWrong ? "true" : undefined}
                          data-hit-note={isHit ? "true" : undefined}
                          data-accompaniment-dimmed={isAccompanimentOnly ? "true" : undefined}
                          data-key-pressed={isPressed ? "true" : undefined}
                          onMouseDown={() => handleKeyPointerDown(midi)}
                          onMouseUp={() => handleKeyPointerUp(midi)}
                          onMouseLeave={() => {
                            if (pointerDownMidisRef.current.has(midi)) {
                              handleKeyPointerUp(midi);
                              pointerDownMidisRef.current.delete(midi);
                            }
                          }}
                          onClick={() => handleKeyPress(midi)}
                          className="cursor-pointer"
                        >
                          <rect
                            x={x}
                            y={KEYS_Y}
                            width={WHITE_KEY_W}
                            height={WHITE_KEY_H + pressShift}
                            fill={fill}
                            stroke={isWrong ? "#991b1b" : info?.isRepairedAnchor ? "#dc2626" : "#94a3b8"}
                            strokeWidth={isWrong || info?.isRepairedAnchor ? 1.8 : 0.9}
                            strokeDasharray={
                              isPedalOnly && !isWrong && !info?.isRepairedAnchor ? "3,2" : undefined
                            }
                            rx={2}
                          />
                          {hasPressed && (
                            <rect
                              x={x + 1}
                              y={KEYS_Y + WHITE_KEY_H - 4}
                              width={WHITE_KEY_W - 2}
                              height={5}
                              fill={
                                isWrong
                                  ? "#991b1b"
                                  : isHit
                                    ? "#15803d"
                                    : info?.rh
                                      ? "#0f766e"
                                      : info?.lh
                                        ? "#4338ca"
                                        : "#d97706"
                              }
                              opacity={isAccompanimentOnly ? 0.3 : isPedalOnly ? 0.45 : 0.75}
                            />
                          )}
                          {(() => {
                            const badge =
                              midi === 21 || midi === 23 || midi === 108
                                ? commandKeyBadges?.[midi]
                                : undefined;
                            if (!badge) return null;
                            const badgeY = KEYS_Y + BLACK_KEY_H + 8;
                            return (
                              <g
                                data-testid={`piano-command-badge-${midi}`}
                                data-command-disabled={badge.disabled ? "true" : "false"}
                                opacity={badge.disabled ? 0.55 : 1}
                              >
                                {badge.title && <title>{badge.title}</title>}
                                <rect
                                  x={x + 1.5}
                                  y={badgeY}
                                  width={WHITE_KEY_W - 3}
                                  height={15}
                                  rx={3}
                                  fill={badge.disabled ? "#e2e8f0" : "#0f766e"}
                                />
                                <text
                                  x={x + WHITE_KEY_W / 2}
                                  y={badgeY + 10.5}
                                  textAnchor="middle"
                                  fontSize={6.5}
                                  fontWeight={700}
                                  fill={badge.disabled ? "#475569" : "#ffffff"}
                                >
                                  {badge.label}
                                </text>
                              </g>
                            );
                          })()}
                        </g>
                      );
                    })}
                  </g>

                  {/* 36 Black Keys */}
                  <g data-layer="black-keys">
                    {keysLayout.blacks.map(({ midi, x }) => {
                      if (!inRange(x + BLACK_KEY_W / 2)) return null;
                      const info = scaffoldingHideTargets
                        ? undefined
                        : displayFrame.activeKeyHighlights.get(midi);
                      const isPressed = Boolean(pressedMidis?.has(midi));
                      const isAudition = auditionMidi === midi || isPressed;
                      const isWrong = wrongMidis?.has(midi) ?? false;
                      const isHit = scaffoldingHideTargets ? false : (hitMidis?.has(midi) ?? false);
                      const isAccompanimentOnly = Boolean(
                        (dimLh && info?.lh && !info?.rh) || (dimRh && info?.rh && !info?.lh)
                      );
                      const isBoth = Boolean(info?.rh && info?.lh);
                      const isPedalSustained = Boolean(info?.lhPedalSustained || info?.rhPedalSustained);
                      const isPedalOnly = Boolean(
                        !isBoth &&
                          ((info?.rh === "held" && info?.rhPedalSustained) ||
                            (info?.lh === "held" && info?.lhPedalSustained))
                      );
                      let fill = "url(#key-black)";
                      if (isWrong) {
                        fill = "#dc2626";
                      } else if (isHit) {
                        fill = "#16a34a";
                      } else if (isPressed) {
                        fill = scaffoldingHideTargets ? "#475569" : "#f59e0b";
                      } else if (isBoth) {
                        fill = "url(#piano-dual-overlap)";
                      } else if (info?.rh === "active") {
                        fill = dimRh ? "#5eead4" : "#0d9488";
                      } else if (info?.rh === "held") {
                        fill = dimRh ? "#99f6e4" : "#115e59";
                      } else if (info?.lh === "active") {
                        fill = dimLh ? "#a5b4fc" : "#4f46e5";
                      } else if (info?.lh === "held") {
                        fill = dimLh ? "#c7d2fe" : info?.lhPedalSustained ? "#4338ca" : "#3730a3";
                      } else if (isAudition) {
                        fill = "#d97706";
                      }

                      return (
                        <g
                          key={midi}
                          data-testid={`piano-key-${midi}`}
                          data-midi={midi}
                          data-key-rh={info?.rh}
                          data-key-lh={info?.lh}
                          data-pedal-sustained={isPedalSustained ? "true" : undefined}
                          data-wrong-note={isWrong ? "true" : undefined}
                          data-hit-note={isHit ? "true" : undefined}
                          data-accompaniment-dimmed={isAccompanimentOnly ? "true" : undefined}
                          data-key-pressed={isPressed ? "true" : undefined}
                          onMouseDown={() => handleKeyPointerDown(midi)}
                          onMouseUp={() => handleKeyPointerUp(midi)}
                          onMouseLeave={() => {
                            if (pointerDownMidisRef.current.has(midi)) {
                              handleKeyPointerUp(midi);
                              pointerDownMidisRef.current.delete(midi);
                            }
                          }}
                          onClick={() => handleKeyPress(midi)}
                          className="cursor-pointer"
                        >
                          <rect
                            x={x}
                            y={KEYS_Y}
                            width={BLACK_KEY_W}
                            height={
                              BLACK_KEY_H + (isPressed || isWrong || isHit ? 2 : keyDepth(midi) * 0.25)
                            }
                            rx={2}
                            fill={fill}
                            stroke={isWrong ? "#991b1b" : info?.isRepairedAnchor ? "#f87171" : "#334155"}
                            strokeWidth={isWrong || info?.isRepairedAnchor ? 1.5 : 0.8}
                            strokeDasharray={
                              isPedalOnly && !isWrong && !info?.isRepairedAnchor ? "2,1.5" : undefined
                            }
                          />
                          <path
                            d={`M${x + 2} ${KEYS_Y + 3}v${BLACK_KEY_H - 9}h${BLACK_KEY_W - 4}`}
                            fill="none"
                            stroke="white"
                            opacity=".19"
                            strokeWidth=".85"
                            pointerEvents="none"
                          />
                          {midi === 22 && commandKeyBadges?.[22] && (
                            <g
                              data-testid="piano-command-badge-22"
                              data-command-disabled={commandKeyBadges[22].disabled ? "true" : "false"}
                              opacity={commandKeyBadges[22].disabled ? 0.55 : 1}
                            >
                              {commandKeyBadges[22].title && <title>{commandKeyBadges[22].title}</title>}
                              <rect
                                x={x + 0.5}
                                y={KEYS_Y + 6}
                                width={BLACK_KEY_W - 1}
                                height={14}
                                rx={2}
                                fill={commandKeyBadges[22].disabled ? "#64748b" : "#0f766e"}
                              />
                              <text
                                x={x + BLACK_KEY_W / 2}
                                y={KEYS_Y + 15.5}
                                textAnchor="middle"
                                fontSize={5.5}
                                fontWeight={700}
                                fill="#ffffff"
                              >
                                {commandKeyBadges[22].label}
                              </text>
                            </g>
                          )}
                        </g>
                      );
                    })}
                  </g>

                  {!scaffoldingHideTargets && (
                    <g data-layer="hand-posture-simulation" opacity={0.46} pointerEvents="none">
                      {physical &&
                        [displayFrame.lh, displayFrame.rh]
                          .filter((p) => {
                            if (rows === 1) return true;
                            const x = physical.world.hands[p.hand].wrist.x * PIANO_MM_TO_PX;
                            return x >= left - 140 && x <= left + bandWidth + 140;
                          })
                          .map((p) => (
                            <HandOverlay
                              key={p.hand}
                              posture={p}
                              rig={physical.world.hands[p.hand]}
                              dimmed={dim[p.hand]}
                              skin={skin}
                              zoom={enlarged}
                              visible={!physical.check.hiddenHands.has(p.hand) && !p.isResting}
                            />
                          ))}
                    </g>
                  )}
                  <g pointerEvents="none" fontSize={8} fill="#42556a" textAnchor="middle">
                    {keysLayout.whites.map(
                      ({ midi, x, label }) =>
                        label &&
                        (scaffoldingHideTargets || !displayFrame.activeKeyHighlights.has(midi)) && (
                          <text key={midi} x={x + WHITE_KEY_W / 2} y={KEYS_Y + WHITE_KEY_H - 6}>
                            {label}
                          </text>
                        )
                    )}
                  </g>
                  {showUpcomingPreview && <UpcomingMarkers frame={displayFrame} dim={dim} />}
                  {!scaffoldingHideTargets && <FingerLabels badges={badges} dim={dim} />}

                  {/* Bridge Window Before/After HandPosition Markers */}
                  {bridgeHandPreview && !scaffoldingHideTargets && (
                    <g data-layer="bridge-hand-preview">
                      {(
                        [
                          {
                            side: "before",
                            hand: "RH",
                            span: bridgeHandPreview.beforeRange.rh,
                            color: "#94a3b8",
                            y: KEYS_Y - 12,
                          },
                          {
                            side: "after",
                            hand: "RH",
                            span: bridgeHandPreview.afterRange.rh,
                            color: "#0d9488",
                            y: KEYS_Y - 6,
                          },
                          {
                            side: "before",
                            hand: "LH",
                            span: bridgeHandPreview.beforeRange.lh,
                            color: "#a5b4fc",
                            y: KEYS_Y - 12,
                          },
                          {
                            side: "after",
                            hand: "LH",
                            span: bridgeHandPreview.afterRange.lh,
                            color: "#4338ca",
                            y: KEYS_Y - 6,
                          },
                        ] as const
                      ).map(({ side, hand, span, color, y }) => {
                        if (!span) return null;
                        const x1 = (midiToWhiteUnitX(span.thumbMidi) - 0.45) * WHITE_KEY_W;
                        const x2 = (midiToWhiteUnitX(span.pinkyMidi) + 0.45) * WHITE_KEY_W;
                        const w = Math.max(WHITE_KEY_W, x2 - x1);
                        return (
                          <g
                            key={`${side}-${hand}`}
                            data-testid={`bridge-preview-${side}-marker`}
                            data-hand={hand}
                          >
                            <rect
                              x={x1}
                              y={y}
                              width={w}
                              height={4}
                              rx={2}
                              fill={color}
                              opacity={side === "before" ? 0.65 : 0.95}
                            />
                          </g>
                        );
                      })}
                    </g>
                  )}
                </svg>
              );
            })}
          </svg>
        </div>
        {!scaffoldingHideTargets && badges.length > 0 && (
          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-0.5 py-0.5 text-[11px] text-slate-600">
            {(["LH", "RH"] as const).map((hand) => {
              const entries = badges.filter((b) => b.hand === hand);
              if (!entries.length) return null;
              return (
                <span key={hand} className={hand === "LH" ? "text-indigo-700" : "text-teal-800"}>
                  {hand === "LH" ? "左手" : "右手"}{entries[0].targetOnly ? "目标" : ""}{"　"}
                  {entries
                    .map((b) => `${midiToPitchLabel(b.midi)} · ${b.finger} 指${b.held ? "保持" : ""}`)
                    .join("　")}
                </span>
              );
            })}
            <span className="hidden text-slate-500 md:inline">
              实心新按　双圈保持{showUpcomingPreview ? "　上沿预告下一步" : ""}
              {badges.some((b) => b.targetOnly) && <span className="text-amber-800">　虚线为谱面目标</span>}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
