import { StudioIcon } from "./StudioIcon";
import { useEffect, useRef, useState } from "react";
import type { MetronomeBeatEvent } from "../audio/metronome";
import {
  DEFAULT_PIANO_TIMBRE,
  getPianoTimbrePreset,
  type AudioEngineStatus,
  type PianoTimbreId,
} from "../audio/pianoAudio";
import {
  clampSpeedMultiplier,
  MAX_SPEED_MULTIPLIER,
  MIN_SPEED_MULTIPLIER,
  SPEED_PRESETS,
  type PlaybackState,
  type SpeedMultiplier,
} from "../audio/playbackEngine";
import {
  createDefaultAbLoopBounds,
  normalizeAbLoopBounds,
  type AbLoopBounds,
  type MeasureTimeline,
} from "../domain/types";
import {
  groupMeasuresIntoSystems,
  type MeasureGeometry,
  type MeasureRiskSummary,
  type RiskSeverity,
} from "./MarginRiskGutter";
import type { MeasureErrorSummary } from "../practice/practiceAnalytics";
import type { PassageCluster, PassageInstance } from "../chunking/types";
import type { AbPickStep, ScoreLayoutMode } from "./ScoreViewer";

export interface TransportPracticeBarProps {
  hasScore: boolean;
  hasSelectedSlice: boolean;
  playbackState: PlaybackState;
  speedMultiplier: SpeedMultiplier;
  baseBpm: number;
  audioStatus: AudioEngineStatus;
  pianoTimbre?: PianoTimbreId;
  measureCount: number;
  measureTimelines: MeasureTimeline[];
  measureRisks?: MeasureRiskSummary[];
  measureErrorsByIndex?: ReadonlyMap<number, MeasureErrorSummary>;
  measureGeometry?: MeasureGeometry[];
  layoutMode?: ScoreLayoutMode;
  activeMeasureIndex: number | null;
  midiStatusLabel?: string;
  onOpenSettings?: () => void;
  metronomeEnabled?: boolean;
  metronomePaused?: boolean;
  activeMetronomeBeat?: MetronomeBeatEvent | null;
  waitingModeEnabled?: boolean;
  abLoop?: AbLoopBounds;
  abPickStep?: AbPickStep;
  abPickStartMeasure?: number | null;
  passageClusters?: PassageCluster[];
  inspectedClusterInstanceId?: string | null;
  onToggleInspectClusterInstance?: (instanceId: string) => void;
  onPlay: () => void;
  onPlayFromSlice: () => void;
  onPause: () => void;
  onStop: () => void;
  onJumpToStart: () => void;
  onJumpToMeasure: (measureIndex: number) => void;
  onChangeSpeed: (speed: SpeedMultiplier) => void;
  onToggleMetronome?: () => void;
  onToggleWaitingMode?: () => void;
  onToggleAbLoop?: () => void;
  onPickAbMeasure?: (measureIndex: number) => void;
  onChangeAbLoopBounds?: (bounds: AbLoopBounds) => void;
  onClearAbLoop?: () => void;
}

interface ClusterPaletteStyle {
  barClass: string;
  dotClass: string;
  chipClass: string;
  activeChipClass: string;
}

// Distinct from amber/red (risk), rose (errors), emerald (mastered), blue (active), indigo (A-B loop), violet (fingering diff)
const CLUSTER_PALETTE: readonly ClusterPaletteStyle[] = [
  {
    barClass: "bg-teal-500 hover:bg-teal-600",
    dotClass: "bg-teal-600",
    chipClass: "border-teal-200 bg-teal-50/70 text-teal-800 hover:bg-teal-100",
    activeChipClass: "border-teal-600 bg-teal-600 text-white",
  },
  {
    barClass: "bg-cyan-500 hover:bg-cyan-600",
    dotClass: "bg-cyan-600",
    chipClass: "border-cyan-200 bg-cyan-50/70 text-cyan-800 hover:bg-cyan-100",
    activeChipClass: "border-cyan-600 bg-cyan-600 text-white",
  },
  {
    barClass: "bg-sky-500 hover:bg-sky-600",
    dotClass: "bg-sky-600",
    chipClass: "border-sky-200 bg-sky-50/70 text-sky-800 hover:bg-sky-100",
    activeChipClass: "border-sky-600 bg-sky-600 text-white",
  },
  {
    barClass: "bg-pink-500 hover:bg-pink-600",
    dotClass: "bg-pink-600",
    chipClass: "border-pink-200 bg-pink-50/70 text-pink-800 hover:bg-pink-100",
    activeChipClass: "border-pink-600 bg-pink-600 text-white",
  },
  {
    barClass: "bg-lime-600 hover:bg-lime-700",
    dotClass: "bg-lime-600",
    chipClass: "border-lime-200 bg-lime-50/70 text-lime-800 hover:bg-lime-100",
    activeChipClass: "border-lime-700 bg-lime-700 text-white",
  },
];

export function formatClusterInstanceLabel(clusterIndex: number, instanceIndex: number, instance: PassageInstance): string {
  const letter = String.fromCharCode(65 + (clusterIndex % 26));
  const prime = instance.variantKind !== "exact" ? "'" : "";
  return `${letter}${instanceIndex + 1}${prime}`;
}

const SPEED_STEP = 0.05;
const SECONDARY_SPEED_PRESETS = new Set<number>([0.25, 0.6, 0.9, 1.25]);

const AUDIO_STATUS_LABELS: Record<AudioEngineStatus, { text: string; badgeClass: string }> = {
  idle: {
    text: "音频: 待机",
    badgeClass: "border-slate-200 bg-slate-50 text-slate-600",
  },
  loading: {
    text: "音频: 加载中...",
    badgeClass: "border-blue-200 bg-blue-50 text-blue-700",
  },
  samples: {
    text: "音频: 钢琴采样",
    badgeClass: "border-emerald-200 bg-emerald-50 text-emerald-700",
  },
  synth: {
    text: "音频: 合成器回退",
    badgeClass: "border-amber-200 bg-amber-50 text-amber-800",
  },
};

function formatSpeedLabel(spd: number): string {
  return `${Number(spd.toFixed(2))}x`;
}

/**
 * Dedicated Transport & Practice Bar placed between the score pane and 88-key keyboard.
 * Houses the interactive measure ruler, transport buttons, continuous Speed Multiplier
 * presets/steppers/BPM editor, audio status badge, and Practice Settings modal shell.
 */
export function TransportPracticeBar({
  hasScore,
  hasSelectedSlice,
  playbackState,
  speedMultiplier,
  baseBpm,
  audioStatus,
  pianoTimbre = DEFAULT_PIANO_TIMBRE,
  measureCount,
  measureTimelines,
  measureRisks = [],
  measureErrorsByIndex,
  measureGeometry = [],
  layoutMode = "page",
  activeMeasureIndex,
  midiStatusLabel,
  onOpenSettings,
  metronomeEnabled = false,
  metronomePaused = false,
  activeMetronomeBeat = null,
  waitingModeEnabled = false,
  abLoop,
  abPickStep = "idle",
  abPickStartMeasure = null,
  passageClusters = [],
  inspectedClusterInstanceId = null,
  onToggleInspectClusterInstance,
  onPlay,
  onPlayFromSlice,
  onPause,
  onStop,
  onJumpToStart,
  onJumpToMeasure,
  onChangeSpeed,
  onToggleMetronome,
  onToggleWaitingMode,
  onToggleAbLoop,
  onPickAbMeasure,
  onChangeAbLoopBounds,
  onClearAbLoop,
}: TransportPracticeBarProps) {
  const [editingBpm, setEditingBpm] = useState(false);
  const [bpmDraft, setBpmDraft] = useState("");
  const [clustersExpanded, setClustersExpanded] = useState(false);

  const safeBaseBpm = baseBpm > 0 ? baseBpm : 100;
  const effectiveBpm = Math.max(1, Math.round(safeBaseBpm * speedMultiplier));
  const timbrePreset = getPianoTimbrePreset(pianoTimbre);
  const statusInfo = AUDIO_STATUS_LABELS[audioStatus];
  const statusBadgeText =
    audioStatus === "samples" ? `音频: ${timbrePreset.shortLabel}` : statusInfo.text;
  const totalMeasureCount =
    measureTimelines.length > 0 ? measureTimelines.length : measureCount;
  const normalizedLoop = normalizeAbLoopBounds(
    abLoop ?? createDefaultAbLoopBounds(totalMeasureCount),
    totalMeasureCount
  );

  const rulerMeasures: Array<{ measureIndex: number; isPickup: boolean; label: string }> =
    measureTimelines.length > 0
      ? measureTimelines.map((m) => ({
          measureIndex: m.measureIndex,
          isPickup: m.isPickup,
          label: m.isPickup
            ? `第${m.measureIndex + 1}小节 (弱起, ${m.timeBeats}/${m.timeBeatType})`
            : `第${m.measureIndex + 1}小节 (${m.timeBeats}/${m.timeBeatType})`,
        }))
      : Array.from({ length: measureCount }, (_, i) => ({
          measureIndex: i,
          isPickup: false,
          label: `第${i + 1}小节`,
        }));

  const riskByMeasure = new Map<number, MeasureRiskSummary>();
  for (const r of measureRisks) {
    riskByMeasure.set(r.measureIndex, r);
  }
  const rulerMeasureByIndex = new Map(rulerMeasures.map((m) => [m.measureIndex, m]));
  const systemGroups = groupMeasuresIntoSystems(totalMeasureCount, measureGeometry, {
    layoutMode,
    fallbackPerRow: 4,
  });

  const rulerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const ruler = rulerRef.current;
    const active = ruler?.querySelector('[aria-current="step"]');
    if (!active || !ruler || ruler.scrollWidth <= ruler.clientWidth) return;
    const area = ruler.getBoundingClientRect();
    const box = active.getBoundingClientRect();
    if (box.left < area.left || box.right > area.right) {
      ruler.scrollLeft += (box.left + box.right - area.left - area.right) / 2;
    }
  }, [activeMeasureIndex, measureGeometry, layoutMode]);

  const clusterByMeasure = new Map<
    number,
    { cluster: PassageCluster; instance: PassageInstance; label: string; palette: ClusterPaletteStyle }
  >();
  const clusterInstancesFlat: Array<{
    cluster: PassageCluster;
    instance: PassageInstance;
    label: string;
    palette: ClusterPaletteStyle;
  }> = [];
  for (let cIdx = 0; cIdx < passageClusters.length; cIdx++) {
    const cluster = passageClusters[cIdx];
    const palette = CLUSTER_PALETTE[cIdx % CLUSTER_PALETTE.length];
    for (let iIdx = 0; iIdx < cluster.instances.length; iIdx++) {
      const instance = cluster.instances[iIdx];
      const label = formatClusterInstanceLabel(cIdx, iIdx, instance);
      const entry = { cluster, instance, label, palette };
      clusterInstancesFlat.push(entry);
      for (let m = instance.startMeasureIndex; m <= instance.endMeasureIndex; m++) {
        if (!clusterByMeasure.has(m)) {
          clusterByMeasure.set(m, entry);
        }
      }
    }
  }

  const RISK_CELL_STYLE: Record<RiskSeverity, string> = {
    none: "bg-slate-100/80 hover:bg-slate-200/80 text-slate-600",
    warn: "bg-amber-200/80 hover:bg-amber-300/80 text-amber-950",
    danger: "bg-red-200/90 hover:bg-red-300/90 text-red-950",
  };

  const abButtonLabel =
    abPickStep === "start"
      ? "选择起点 A"
      : abPickStep === "end"
        ? `选择终点 B${abPickStartMeasure !== null ? ` (A:${abPickStartMeasure + 1})` : ""}`
        : normalizedLoop.enabled
          ? `循环中 ${normalizedLoop.startMeasureIndex + 1}-${normalizedLoop.endMeasureIndex + 1}`
          : "A-B 循环";

  const beginEditBpm = () => {
    setBpmDraft(String(effectiveBpm));
    setEditingBpm(true);
  };

  const commitBpm = () => {
    const parsed = Number.parseFloat(bpmDraft);
    if (Number.isFinite(parsed) && parsed > 0) {
      onChangeSpeed(clampSpeedMultiplier(parsed / safeBaseBpm));
    }
    setEditingBpm(false);
  };

  const hasClusters = clusterInstancesFlat.length > 0 && systemGroups.length > 0;
  const showClusterRibbon =
    hasClusters && (clustersExpanded || inspectedClusterInstanceId !== null);

  return (
    <section
      data-testid="transport-practice-bar"
      aria-label="播放与练习控制栏"
      className="transport shrink-0 border-y border-slate-200 bg-white px-3.5 py-1"
    >
      <div className="mx-auto flex max-w-[1600px] flex-col gap-1">
        {/* Top Row: Full-Width System-Segmented Measure Ruler + Collapsible Cluster Toggle */}
        <div className={hasScore ? "flex w-full items-center gap-1.5" : "hidden"}>
          <div
            ref={rulerRef}
            data-testid="measure-ruler"
            aria-label="谱行与小节进度条"
            className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5"
          >
          {systemGroups.length === 0 ? (
            <div className="flex h-6 w-full items-center rounded-md border border-slate-200 bg-slate-50 px-2.5 text-[11px] text-slate-400">
              加载乐谱后显示谱行与小节进度
            </div>
          ) : (
            systemGroups.map((group) => {
              const containsActive =
                activeMeasureIndex !== null && group.measureIndices.includes(activeMeasureIndex);
              return (
                <div
                  key={`sys-pill-${group.systemIndex}`}
                  data-testid={`system-pill-${group.systemIndex}`}
                  className={`ruler-system relative flex h-6 items-stretch overflow-hidden rounded-md border transition ${
                    containsActive
                      ? "border-blue-500 ring-1 ring-blue-300"
                      : "border-slate-200 bg-slate-100"
                  }`}
                  style={{
                    flexGrow: group.measureIndices.length,
                    flexBasis: 0,
                    minWidth: `${Math.max(28, group.measureIndices.length * 12)}px`,
                  }}
                >
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none flex shrink-0 items-center px-1 text-[10px] font-bold select-none ${
                      containsActive
                        ? "bg-blue-600 text-white"
                        : "bg-slate-200/90 text-slate-600"
                    }`}
                  >
                    {group.systemIndex + 1}
                  </span>

                  <div className="flex min-w-0 flex-1 items-stretch">
                    {group.measureIndices.map((mIdx, posIdx) => {
                      const meta = rulerMeasureByIndex.get(mIdx) ?? {
                        measureIndex: mIdx,
                        isPickup: false,
                        label: `第${mIdx + 1}小节`,
                      };
                      const risk = riskByMeasure.get(mIdx);
                      const errSummary = measureErrorsByIndex?.get(mIdx);
                      const errorCount = errSummary?.totalErrors ?? 0;
                      const isMastered = Boolean(errSummary?.mastered);
                      const fluencyCredit = errSummary?.fluencyCredit ?? 0;
                      const severity: RiskSeverity = risk?.highestSeverity ?? "none";
                      const isActive = activeMeasureIndex === mIdx;
                      const inAbLoop =
                        normalizedLoop.enabled &&
                        mIdx >= normalizedLoop.startMeasureIndex &&
                        mIdx <= normalizedLoop.endMeasureIndex;
                      const isPickStart =
                        abPickStep !== "idle" && abPickStartMeasure === mIdx;
                      const isLastInPill = posIdx === group.measureIndices.length - 1;

                      const riskHint =
                        risk && risk.warningCount > 0
                          ? ` · ${risk.warningCount} 条提示`
                          : "";
                      const errorHint = isMastered
                        ? " · 已流畅 ✓"
                        : errSummary && errorCount > 0
                          ? ` · 练习失误 ${errorCount} 次 (错音 ${errSummary.pitchErrors} / 时值不足 ${errSummary.durationErrors}${
                              fluencyCredit > 0 ? " · 渐趋流畅" : ""
                            })`
                          : "";
                      const actionHint =
                        abPickStep === "start"
                          ? " · 点击设为 A-B 起点"
                          : abPickStep === "end"
                            ? " · 点击设为 A-B 终点"
                            : " · 点击设为 A-B 循环终点";

                      return (
                        <button
                          key={mIdx}
                          type="button"
                          data-testid={`measure-ruler-item-${mIdx}`}
                          data-in-ab-loop={inAbLoop ? "true" : "false"}
                          aria-current={isActive ? "step" : undefined}
                          data-severity={severity}
                          data-practice-errors={
                            errorCount > 0 && !isMastered ? String(errorCount) : undefined
                          }
                          data-practice-mastered={isMastered ? "true" : undefined}
                          title={`${meta.label}${riskHint}${errorHint}${inAbLoop ? " (A-B 循环内)" : ""}${actionHint}`}
                          aria-label={`${meta.label}${inAbLoop ? " (A-B 循环内)" : ""}`}
                          onClick={(e) => {
                            if (abPickStep !== "idle" && onPickAbMeasure) {
                              onPickAbMeasure(mIdx);
                              return;
                            }
                            if (e.shiftKey && onChangeAbLoopBounds) {
                              onChangeAbLoopBounds(
                                normalizeAbLoopBounds(
                                  {
                                    ...normalizedLoop,
                                    endMeasureIndex: mIdx,
                                    enabled: true,
                                  },
                                  totalMeasureCount
                                )
                              );
                              return;
                            }
                            onJumpToMeasure(mIdx);
                          }}
                          className={`relative min-w-[6px] flex-1 transition focus:outline-none ${
                            !isLastInPill ? "border-r border-slate-300/70" : ""
                          } ${
                            isActive
                              ? "bg-blue-600 text-white"
                              : isPickStart
                                ? "bg-indigo-500 text-white"
                                : inAbLoop
                                  ? "bg-indigo-100/95 ring-1 ring-inset ring-indigo-500"
                                  : RISK_CELL_STYLE[severity]
                          }`}
                        >
                          <span className="measure-number" aria-hidden="true">{mIdx + 1}</span>
                          {isMastered && (
                            <span
                              data-testid={`measure-ruler-mastered-dot-${mIdx}`}
                              aria-hidden="true"
                              className={`absolute inset-x-0 top-0 h-1 ${
                                isActive ? "bg-emerald-300" : "bg-emerald-500"
                              }`}
                            />
                          )}
                          {errorCount > 0 && !isMastered && (
                            <span
                              data-testid={`measure-ruler-error-dot-${mIdx}`}
                              aria-hidden="true"
                              className={`absolute inset-x-0 top-0 h-1 ${
                                isActive ? "bg-rose-300" : "bg-rose-600"
                              }`}
                            />
                          )}
                          {severity !== "none" && !isActive && (
                            <span
                              aria-hidden="true"
                              className={`absolute inset-x-0 bottom-0 h-0.5 ${
                                severity === "danger" ? "bg-red-600" : "bg-amber-500"
                              }`}
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
          </div>

          {hasClusters && (
            <button
              type="button"
              data-testid="passage-cluster-toggle"
              aria-expanded={showClusterRibbon}
              title={showClusterRibbon ? "收起重复簇视图" : "展开重复簇视图与变奏对照"}
              onClick={() => {
                if (showClusterRibbon) {
                  setClustersExpanded(false);
                  if (inspectedClusterInstanceId) {
                    onToggleInspectClusterInstance?.(inspectedClusterInstanceId);
                  }
                } else {
                  setClustersExpanded(true);
                }
              }}
              className={`h-6 shrink-0 whitespace-nowrap rounded-md border px-2 text-[11px] font-medium transition ${
                showClusterRibbon
                  ? "border-teal-500 bg-teal-50 text-teal-800 hover:bg-teal-100"
                  : "border-slate-300 bg-white text-slate-600 hover:border-teal-400 hover:bg-teal-50 hover:text-teal-800"
              }`}
            >
              重复簇 ({passageClusters.length})
            </button>
          )}
        </div>

        {/* Independent 4px Passage Cluster Ribbon Track beside the Measure Ruler */}
        {showClusterRibbon && (
          <div
            data-testid="passage-cluster-ribbon"
            aria-label="Passage Cluster 重复乐段轨"
            className="flex flex-col gap-1"
          >
            <div
              data-testid="passage-cluster-track"
              className="flex h-[4px] w-full items-stretch gap-1.5 overflow-x-auto"
            >
              {systemGroups.map((group) => (
                <div
                  key={`cluster-sys-${group.systemIndex}`}
                  style={{
                    flexGrow: group.measureIndices.length,
                    flexBasis: 0,
                    minWidth: `${Math.max(28, group.measureIndices.length * 12)}px`,
                  }}
                  className="flex h-[4px] items-stretch overflow-hidden rounded-full bg-slate-100"
                >
                  {group.measureIndices.map((mIdx) => {
                    const hit = clusterByMeasure.get(mIdx);
                    const isSelected = Boolean(
                      hit && inspectedClusterInstanceId === hit.instance.instanceId,
                    );
                    return (
                      <button
                        key={mIdx}
                        type="button"
                        data-testid={`passage-ribbon-cell-${mIdx}`}
                        data-cluster-id={hit?.cluster.clusterId}
                        data-cluster-instance-id={hit?.instance.instanceId}
                        data-cluster-label={hit?.label}
                        disabled={!hit}
                        onClick={() =>
                          hit && onToggleInspectClusterInstance?.(hit.instance.instanceId)
                        }
                        title={
                          hit
                            ? `${hit.label} (第${hit.instance.startMeasureIndex + 1}-${hit.instance.endMeasureIndex + 1}小节, MotorReuse ${Math.round(hit.instance.motorReuse * 100)}%)`
                            : undefined
                        }
                        className={`h-[4px] min-w-[4px] flex-1 transition ${
                          hit ? hit.palette.barClass : "bg-transparent"
                        } ${isSelected ? "ring-1 ring-slate-900" : ""}`}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
            <div
              data-testid="passage-cluster-list"
              className="flex items-center gap-1 overflow-x-auto whitespace-nowrap pb-0.5 text-[10px] leading-tight"
            >
              <span className="shrink-0 font-medium text-slate-500">重复簇:</span>
              {clusterInstancesFlat.map(({ instance, label, palette }) => {
                const isSelected = inspectedClusterInstanceId === instance.instanceId;
                return (
                  <button
                    key={instance.instanceId}
                    type="button"
                    data-testid={`passage-cluster-instance-${instance.instanceId}`}
                    aria-pressed={isSelected}
                    onClick={() => onToggleInspectClusterInstance?.(instance.instanceId)}
                    className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 font-medium transition ${
                      isSelected ? palette.activeChipClass : palette.chipClass
                    }`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${palette.dotClass}`} />
                    <span>{label}</span>
                    <span className="opacity-75">
                      m.{instance.startMeasureIndex + 1}-{instance.endMeasureIndex + 1}
                    </span>
                    <span className="opacity-70">{Math.round(instance.motorReuse * 100)}%</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Bottom Row: Transport, Speed, Metronome, Waiting Mode, Two-Step A-B Loop & Settings */}
        <div className="transport-row flex flex-wrap items-center justify-between gap-1.5">
          {/* Left: Transport Buttons */}
          <div className={hasScore ? "playback-actions flex items-center gap-1" : "hidden"}>
            <button
              type="button"
              data-testid="transport-jump-start-btn"
              disabled={!hasScore}
              onClick={onJumpToStart}
              title="跳回乐谱开头"
              className="whitespace-nowrap rounded-md border border-slate-300 bg-white px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <StudioIcon name="start" size={15} />开头
            </button>

            <button
              type="button"
              data-testid={playbackState === "playing" ? "audio-pause-btn" : "audio-play-btn"}
              data-playback-state={playbackState}
              disabled={!hasScore}
              onClick={playbackState === "playing" ? onPause : onPlay}
              className={`whitespace-nowrap rounded-md px-2.5 py-0.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                playbackState === "playing"
                  ? "border border-amber-500 bg-amber-500 text-white hover:bg-amber-600"
                  : "bg-teal-700 text-white hover:bg-teal-800"
              }`}
            >
              <StudioIcon name={playbackState === "playing" ? "pause" : "play"} size={14} />
              {playbackState === "playing" ? "暂停" : waitingModeEnabled ? "跟弹" : playbackState === "paused" ? "继续" : "播放"}
            </button>

            <button
              type="button"
              data-testid="audio-play-slice-btn"
              disabled={!hasScore || !hasSelectedSlice}
              onClick={onPlayFromSlice}
              title="从当前选中的音符切片开始播放"
              className="whitespace-nowrap rounded-md border border-slate-300 bg-white px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
            >
              从当前
            </button>

            <button
              type="button"
              data-testid="audio-stop-btn"
              disabled={playbackState === "stopped"}
              onClick={onStop}
              className="whitespace-nowrap rounded-md border border-slate-300 bg-white px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <StudioIcon name="stop" size={14} />停止
            </button>
          </div>

          {/* Right: Speed Multiplier Presets + Steppers + BPM Editor + Audio Status + Practice Modes + A-B Loop */}
          <div className="playback-tools flex flex-wrap items-center gap-1">
          <div className="speed-tools flex items-center gap-0.5 rounded-md border border-slate-200 bg-slate-50 p-0.5">
            <button
              type="button"
              data-testid="speed-step-down-btn"
              disabled={speedMultiplier <= MIN_SPEED_MULTIPLIER + 1e-4}
              onClick={() => onChangeSpeed(clampSpeedMultiplier(speedMultiplier - SPEED_STEP))}
              title="速度降低 0.05x"
              className="rounded px-1.5 py-0.5 text-xs font-semibold text-slate-700 hover:bg-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              -
            </button>

            {SPEED_PRESETS.map((spd) => {
              const isSelected = Math.abs(speedMultiplier - spd) < 1e-4;
              const compactHidden = SECONDARY_SPEED_PRESETS.has(spd) && !isSelected;
              return (
                <button
                  key={spd}
                  type="button"
                  data-testid={`speed-preset-${spd}`}
                  aria-pressed={isSelected}
                  onClick={() => onChangeSpeed(spd)}
                  className={`${compactHidden ? "hidden xl:inline-flex" : "inline-flex"} rounded px-1.5 py-0.5 text-[11px] font-medium ${
                    isSelected
                      ? "bg-teal-700 text-white"
                      : "text-slate-600 hover:bg-white hover:text-slate-900"
                  }`}
                >
                  {formatSpeedLabel(spd)}
                </button>
              );
            })}

            <button
              type="button"
              data-testid="speed-step-up-btn"
              disabled={speedMultiplier >= MAX_SPEED_MULTIPLIER - 1e-4}
              onClick={() => onChangeSpeed(clampSpeedMultiplier(speedMultiplier + SPEED_STEP))}
              title="速度提高 0.05x"
              className="rounded px-1.5 py-0.5 text-xs font-semibold text-slate-700 hover:bg-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              +
            </button>
          </div>

          {editingBpm ? (
            <input
              type="number"
              data-testid="bpm-input"
              aria-label="目标速度 BPM"
              autoFocus
              min={10}
              max={400}
              value={bpmDraft}
              onChange={(e) => setBpmDraft(e.target.value)}
              onBlur={commitBpm}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitBpm();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setEditingBpm(false);
                }
              }}
              className="w-20 rounded-md border border-blue-400 bg-white px-2 py-0.5 text-xs font-semibold text-slate-800 outline-none"
            />
          ) : (
            <button
              type="button"
              data-testid="bpm-readout-btn"
              onClick={beginEditBpm}
              title={`点击输入目标 BPM（原速 ♩=${safeBaseBpm}，当前 ${formatSpeedLabel(speedMultiplier)}）`}
              className="whitespace-nowrap rounded-md border border-slate-300 bg-white px-1.5 py-0.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              ♩={effectiveBpm} ({formatSpeedLabel(speedMultiplier)})
            </button>
          )}

          <span
            data-testid="audio-engine-status"
            title={`当前音色: ${timbrePreset.label}（可在练习设置中切换）`}
            className={`${
              audioStatus === "loading" || audioStatus === "synth"
                ? "inline-flex"
                : "hidden xl:inline-flex"
            } whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusInfo.badgeClass}`}
          >
            {statusBadgeText}
          </span>

          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid="metronome-toggle-btn"
              aria-pressed={metronomeEnabled}
              onClick={onToggleMetronome}
              title="开关节拍器"
              className={`whitespace-nowrap rounded-md border px-2 py-0.5 text-xs font-medium transition ${
                metronomeEnabled
                  ? "border-blue-600 bg-blue-600 text-white hover:bg-blue-700"
                  : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
              }`}
            >
              节拍器
            </button>

            <span
              data-testid="metronome-beat-indicator"
              data-metronome-paused={metronomeEnabled && metronomePaused ? "true" : "false"}
              aria-live="polite"
              className={`${
                !metronomeEnabled && !activeMetronomeBeat ? "hidden" : "inline-flex"
              } min-w-[40px] items-center justify-center rounded-md border px-1.5 py-0.5 text-[11px] font-semibold transition ${
                metronomeEnabled && metronomePaused
                  ? "border-amber-300 bg-amber-50 text-amber-700"
                  : activeMetronomeBeat
                    ? activeMetronomeBeat.isAccent
                      ? "border-amber-500 bg-amber-100 text-amber-900"
                      : "border-blue-400 bg-blue-100 text-blue-900"
                    : "border-slate-200 bg-slate-50 text-slate-400"
              }`}
            >
              {metronomeEnabled && metronomePaused
                ? "暂停"
                : activeMetronomeBeat
                  ? `${activeMetronomeBeat.beatNumber}/${activeMetronomeBeat.totalBeats}`
                  : metronomeEnabled
                    ? "就绪"
                    : "关闭"}
            </span>

            {activeMetronomeBeat?.isCountIn && (
              <span
                data-testid="count-in-indicator"
                className="rounded-md border border-indigo-400 bg-indigo-600 px-2 py-0.5 text-[11px] font-bold text-white"
              >
                预备拍: {activeMetronomeBeat.countdownRemaining}
              </span>
            )}
          </div>

          <button
            type="button"
            data-testid="waiting-mode-toggle-btn"
            aria-pressed={waitingModeEnabled}
            onClick={onToggleWaitingMode}
            title="在每个练习步暂停，直到弹奏出匹配的音高"
            className={`whitespace-nowrap rounded-md border px-2 py-0.5 text-xs font-medium transition ${
              waitingModeEnabled
                ? "border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700"
                : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
            }`}
          >
            等待模式
          </button>

          <div className={hasScore ? "flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 p-0.5" : "hidden"}>
            <button
              type="button"
              data-testid="ab-loop-toggle-btn"
              data-pick-step={abPickStep}
              aria-pressed={normalizedLoop.enabled}
              disabled={!hasScore}
              onClick={onToggleAbLoop}
              title={
                abPickStep === "start"
                  ? "请点击谱面或顶部进度条选择循环起点小节（再次点击取消）"
                  : abPickStep === "end"
                    ? "请点击谱面或顶部进度条选择循环终点小节（再次点击取消）"
                    : normalizedLoop.enabled
                      ? "点击关闭 A-B 循环"
                      : "点击进入两步点选 A-B 循环小节"
              }
              className={`whitespace-nowrap rounded px-2 py-0.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                abPickStep !== "idle"
                  ? "bg-amber-500 text-white hover:bg-amber-600"
                  : normalizedLoop.enabled
                    ? "bg-indigo-600 text-white hover:bg-indigo-700"
                    : "bg-white text-slate-700 hover:bg-slate-100"
              }`}
            >
              {abButtonLabel}
            </button>

            {(normalizedLoop.enabled || abPickStep !== "idle") && (
              <button
                type="button"
                data-testid="ab-loop-clear-btn"
                disabled={!hasScore}
                onClick={onClearAbLoop}
                title="清除并重置 A-B 循环"
                className="whitespace-nowrap rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
              >
                清除
              </button>
            )}
          </div>

          <button
            type="button"
            data-testid="practice-settings-btn"
            title={midiStatusLabel ? `练习设置 · ${midiStatusLabel}` : "练习设置"}
            onClick={() => onOpenSettings?.()}
            className="practice-settings inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-slate-300 bg-white px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            <StudioIcon name="sliders" size={15} /><span>练习设置</span>
            {midiStatusLabel && (
              <span className="sr-only"> · {midiStatusLabel}</span>
            )}
          </button>
          </div>
        </div>
      </div>
    </section>
  );
}
