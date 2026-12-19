import { useEffect, useState } from "react";
import { isNativeApp } from "../platform";
import priorNotice from "../../NOTICE?raw";
import { train as trainingSet } from "../../scripts/fingering/dataset-v1.json";
import { DEFAULT_PRIOR_MODE, defaultStrength, isBundledPriorDisabled } from "../prior/types";
import {
  getPianoTimbrePreset,
  type AudioEngineStatus,
  type PianoTimbreId,
} from "../audio/pianoAudio";
import type { SpeedMultiplier } from "../audio/playbackEngine";
import type { HandSpanProfile, PriorMode, SpanPreset } from "../domain/types";
import type { EhsActiveLookaheadPreset, EhsGhostOpacity } from "../guided/ehsController";
import type { ScaffoldingPreference } from "../guided/fadingScaffolding";
import {
  DEFAULT_MAX_INTERVAL_DAYS,
  diffLocalDateDays,
  timestampToUtcDateKey,
} from "../guided/motorFsrs";
import type { MidiConnectionState } from "../midi/webMidi";
import type { PriorLoadProgress } from "../prior/loader";
import { PRIOR_LABELS, strengthLabel } from "./priorLabels";
import {
  CoachSettingsSection,
  type CoachSettingsSectionProps,
} from "./CoachSettingsSection";

const SPAN_PRESETS: Array<{ preset: SpanPreset; label: string; title: string }> = [
  { preset: "S", label: "小", title: "小手型（偏保守跨度，0.82×）" },
  { preset: "M", label: "中", title: "标准手型（1.00×）" },
  { preset: "L", label: "大", title: "大手型（上限纯八度，放宽八度内内指跨度，1.18×）" },
];

const NOTICE_URL = `data:text/plain;charset=utf-8,${encodeURIComponent(priorNotice)}`;

// Counts after overlap masking. See docs/fingering/training-data.md.
const { labelsBySource } = trainingSet;
const TRAINING_SOURCES = [
  { name: "Mutopia", count: labelsBySource.mutopia, url: "https://github.com/MutopiaProject/MutopiaProject/tree/af5f362f7544c78691b66f72d1529ffa68c7e6cb/ftp" },
  { name: "RANOTE", count: labelsBySource.ranote, url: "https://ranote.zzxxccvv.com/en/about/sources" },
  { name: "PDMX v9", count: labelsBySource.pdmx, url: "https://zenodo.org/records/15571083" },
];

function PriorSources() {
  return (
    <details data-testid="prior-sources" className="text-xs leading-5 text-slate-600">
      <summary className="cursor-pointer py-2 font-medium text-teal-800">模型与数据来源</summary>
      <p>
        乐句模型使用 {trainingSet.labels.toLocaleString("en-US")} 个谱面指号训练。同一乐句可以有多种合理指法，
        练习时以自己能放松、连贯地弹奏为准。
      </p>
      <ul className="my-2 grid grid-cols-3 gap-2">
        {TRAINING_SOURCES.map(({ name, count, url }) => (
          <li key={name}>
            <a
              className="block rounded-md border border-slate-200 py-1.5 text-center hover:bg-teal-50"
              href={url}
              target="_blank"
              rel="noreferrer"
            >
              <span className="font-medium text-teal-800 underline underline-offset-2">{name}</span>
              <span className="block tabular-nums">{count.toLocaleString("en-US")} 个指号</span>
            </a>
          </li>
        ))}
      </ul>
      <p>轻量网络使用 Mutopia 乐谱和经典算法补充的指法。Lumikey 使用独立的预训练权重。</p>
      <a
        href={NOTICE_URL}
        data-testid="prior-notice"
        download="NOTICE.txt"
        className="inline-block py-2 text-teal-800 underline underline-offset-2"
      >
        下载署名与许可说明
      </a>
    </details>
  );
}

function PriorStrength({ mode, value, onChange }: {
  mode: PriorMode;
  value: number;
  onChange?: (strength: number) => void;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const shown = draft ?? value;
  const label = strengthLabel(mode, shown);
  return (
    <div>
      <div className="flex items-center gap-2">
        <label htmlFor="prior-lambda-slider" className="font-medium text-slate-900">
          模型影响程度
        </label>
        <span data-testid="prior-lambda-label" className="text-xs font-semibold tabular-nums text-teal-800">
          {label} · {shown.toFixed(2)}
        </span>
      </div>
      <input
        id="prior-lambda-slider"
        data-testid="prior-lambda-slider"
        type="range"
        min={mode === "sequence" ? 0.5 : 0.1}
        max={mode === "sequence" ? 12 : 2}
        step={mode === "sequence" ? 0.5 : 0.05}
        value={shown}
        aria-valuetext={`${label}，权重 ${shown}`}
        onPointerDown={e => {
          e.currentTarget.setPointerCapture?.(e.pointerId);
          setDraft(value);
        }}
        onChange={e => {
          const next = e.currentTarget.valueAsNumber;
          if (draft === null) onChange?.(next);
          else setDraft(next);
        }}
        onPointerUp={e => {
          const next = e.currentTarget.valueAsNumber;
          setDraft(null);
          if (next !== value) onChange?.(next);
        }}
        onPointerCancel={() => setDraft(null)}
        onLostPointerCapture={() => setDraft(null)}
        className="block h-10 w-full accent-teal-700"
      />
      <div className="flex justify-between text-[11px] text-slate-600">
        <span>更看重手指移动的舒适度</span>
        <span>更多参考模型建议</span>
      </div>
    </div>
  );
}

export interface PracticeSettingsModalProps {
  open: boolean;
  midiState: MidiConnectionState;
  midiLocalSound: boolean;
  audioStatus?: AudioEngineStatus;
  pianoTimbre?: PianoTimbreId;
  speedMultiplier: SpeedMultiplier;
  baseBpm: number;
  countInEnabled: boolean;
  loopGapEnabled?: boolean;
  metronomeVolume: number;
  skipGraceNotes?: boolean;
  absoluteStrictnessEnabled?: boolean;
  strictHoldDurationEnabled?: boolean;
  cc64CommandEnabled?: boolean;
  microRestDurationSec?: number;
  audiationPreviewMode?: "auto-unfamiliar" | "manual";
  audiationImageryTimerEnabled?: boolean;
  overspeedProbeEnabled?: boolean;
  scaffoldingPreference?: ScaffoldingPreference;
  l3SilentBeatEnabled?: boolean;
  ehsEnabled?: boolean;
  ehsLookaheadPreset?: EhsActiveLookaheadPreset;
  ehsGhostOpacity?: EhsGhostOpacity;
  ehsAutoStallFlashEnabled?: boolean;
  ehsDisabledInL0?: boolean;
  performanceDateKey?: string | null;
  currentLocalDateKey?: string;
  showStatusBar?: boolean;
  showPianoOverhead?: boolean;
  showFullPalm?: boolean;
  showVirtualHands?: boolean;
  handSpanProfile?: HandSpanProfile;
  priorMode?: PriorMode;
  priorLambda?: number;
  priorLoading?: boolean;
  priorProgress?: PriorLoadProgress | null;
  priorFallbackReason?: string | null;
  customModelBaseUrl?: string;
  onSelectDevice: (deviceId: string | null) => void;
  onToggleLocalSound: (enabled: boolean) => void;
  onChangePianoTimbre?: (timbre: PianoTimbreId) => void;
  onPreviewTimbre?: () => void;
  onToggleCountIn: () => void;
  onToggleLoopGap?: () => void;
  onChangeMetronomeVolume: (volume: number) => void;
  onToggleSkipGraceNotes?: () => void;
  onToggleAbsoluteStrictness?: () => void;
  onToggleStrictHoldDuration?: () => void;
  onToggleCc64Command?: () => void;
  onChangeMicroRestDurationSec?: (sec: number) => void;
  onChangeAudiationPreviewMode?: (mode: "auto-unfamiliar" | "manual") => void;
  onToggleAudiationImageryTimer?: () => void;
  onToggleOverspeedProbe?: () => void;
  onChangeScaffoldingPreference?: (preference: ScaffoldingPreference) => void;
  onToggleL3SilentBeat?: () => void;
  onToggleEhsEnabled?: () => void;
  onChangeEhsLookaheadPreset?: (preset: EhsActiveLookaheadPreset) => void;
  onChangeEhsGhostOpacity?: (opacity: EhsGhostOpacity) => void;
  onToggleEhsAutoStallFlash?: () => void;
  onChangePerformanceDateKey?: (dateKey: string | null) => void;
  onToggleShowStatusBar?: () => void;
  onToggleShowPianoOverhead?: () => void;
  onToggleShowFullPalm?: () => void;
  onToggleShowVirtualHands?: () => void;
  onChangeHandSpanProfile?: (profile: HandSpanProfile) => void;
  onChangePriorMode?: (mode: PriorMode) => void;
  onChangePriorLambda?: (lambda: number) => void;
  onChangeCustomModelBaseUrl?: (url: string) => void;
  coachSettingsProps?: CoachSettingsSectionProps;
  onClose: () => void;
}

export function formatMidiStatusLabel(midiState: MidiConnectionState): string {
  switch (midiState.status) {
    case "connected":
      return `MIDI: 已连接 ${midiState.devices.length} 台`;
    case "no-devices":
      return "MIDI: 未检测到设备";
    case "requesting":
      return "MIDI: 连接中...";
    case "denied":
      return "MIDI: 权限被拒绝";
    case "error":
      return "MIDI: 错误";
    case "unsupported":
    default:
      return "MIDI: 不支持";
  }
}

export function getMidiStatusBadgeClass(midiState: MidiConnectionState): string {
  switch (midiState.status) {
    case "connected":
      return "border-emerald-200 bg-emerald-50 text-emerald-700";
    case "no-devices":
    case "requesting":
      return "border-amber-200 bg-amber-50 text-amber-700";
    case "denied":
    case "error":
      return "border-red-200 bg-red-50 text-red-700";
    case "unsupported":
    default:
      return "border-slate-200 bg-slate-100 text-slate-600";
  }
}

export function PracticeSettingsModal({
  open,
  midiState,
  speedMultiplier,
  baseBpm,
  countInEnabled,
  loopGapEnabled = false,
  metronomeVolume,
  skipGraceNotes = false,
  absoluteStrictnessEnabled = false,
  strictHoldDurationEnabled = false,
  cc64CommandEnabled = false,
  microRestDurationSec = 12,
  audiationPreviewMode = "auto-unfamiliar",
  audiationImageryTimerEnabled = false,
  overspeedProbeEnabled = false,
  scaffoldingPreference = "auto-fade",
  l3SilentBeatEnabled = true,
  ehsEnabled = false,
  ehsLookaheadPreset = "2-beats",
  ehsGhostOpacity = 0,
  ehsAutoStallFlashEnabled = true,
  ehsDisabledInL0 = false,
  performanceDateKey = null,
  currentLocalDateKey,
  showStatusBar = true,
  showPianoOverhead = true,
  showFullPalm = true,
  showVirtualHands = false,
  pianoTimbre,
  onPreviewTimbre,
  handSpanProfile,
  priorMode = DEFAULT_PRIOR_MODE,
  priorLambda = defaultStrength(priorMode),
  priorLoading = false,
  priorProgress = null,
  priorFallbackReason = null,
  customModelBaseUrl = "",
  onSelectDevice,
  onToggleCountIn,
  onToggleLoopGap,
  onChangeMetronomeVolume,
  onToggleSkipGraceNotes,
  onToggleAbsoluteStrictness,
  onToggleStrictHoldDuration,
  onToggleCc64Command,
  onChangeMicroRestDurationSec,
  onChangeAudiationPreviewMode,
  onToggleAudiationImageryTimer,
  onToggleOverspeedProbe,
  onChangeScaffoldingPreference,
  onToggleL3SilentBeat,
  onToggleEhsEnabled,
  onChangeEhsLookaheadPreset,
  onChangeEhsGhostOpacity,
  onToggleEhsAutoStallFlash,
  onChangePerformanceDateKey,
  onToggleShowStatusBar,
  onToggleShowPianoOverhead,
  onToggleShowFullPalm,
  onToggleShowVirtualHands,
  onChangeHandSpanProfile,
  onChangePriorMode,
  onChangePriorLambda,
  onChangeCustomModelBaseUrl,
  coachSettingsProps,
  onClose,
}: PracticeSettingsModalProps) {
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const statusLabel = formatMidiStatusLabel(midiState);
  const badgeClass = getMidiStatusBadgeClass(midiState);
  const nativeApp = isNativeApp();
  const timbreLabel = getPianoTimbrePreset(pianoTimbre ?? "grand-splendid").label;

  return (
    <div
      data-testid="practice-settings-modal"
      role="dialog"
      aria-modal="true"
      aria-label="练习设置"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
    >
      <div className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex shrink-0 items-center justify-between border-b border-slate-100 px-4 py-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900">练习设置</h2>
            <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${badgeClass}`}>
              {statusLabel}
            </span>
          </div>
          <button
            type="button"
            data-testid="practice-settings-close-btn"
            onClick={onClose}
            className="rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100"
          >
            关闭
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3 text-xs text-slate-700">
          {/* MIDI Device Selector */}
          <div className="space-y-1.5">
            <label htmlFor="midi-device-select" className="block font-semibold text-slate-800">
              MIDI 输入设备
            </label>
            <select
              id="midi-device-select"
              data-testid="midi-device-select"
              aria-label="MIDI 输入设备"
              value={midiState.selectedDeviceId ?? "all"}
              disabled={midiState.status === "unsupported" || midiState.status === "denied"}
              onChange={(e) => onSelectDevice(e.target.value === "all" ? null : e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400"
            >
              <option value="all">
                全部已连接设备（合并）
                {midiState.devices.length > 0 ? ` — ${midiState.devices.length} 台已连接` : ""}
              </option>
              {midiState.devices.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.name}
                  {device.manufacturer ? ` (${device.manufacturer})` : ""}
                </option>
              ))}
            </select>
          </div>

          {/* Unsupported / Denied / USB Connection Guide */}
          <div
            data-testid="midi-usb-guide"
            className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-[11px] text-slate-600"
          >
            {midiState.status === "unsupported" && (
              <p className="mb-2 font-medium text-amber-800">
                当前环境不支持 MIDI 输入。您仍可点击屏幕上的 88 键钢琴或使用键盘键位（Z–M 与 Q–I）进行练习。
              </p>
            )}
            {midiState.status === "denied" && (
              <p className="mb-2 font-medium text-red-700">
                MIDI 权限被拒绝。请在系统设置中允许访问 MIDI 设备后重试，或使用屏幕琴键 / 键盘键位练习。
              </p>
            )}
            {midiState.status === "error" && midiState.errorMessage && (
              <p className="mb-2 font-medium text-red-700">{midiState.errorMessage}</p>
            )}
            <div className="font-semibold text-slate-800">
              USB MIDI 连接指南
            </div>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              <li>
                通过 USB-B/USB-C 数据线（或系统蓝牙 MIDI）连接电钢琴并开机，{nativeApp ? "应用会自动识别设备。" : "设备将自动热插拔识别。"}
              </li>
              <li>
                未连接 MIDI 键盘时，可直接点击屏幕上的 88 键琴键，或使用键盘键位{" "}
                <span className="font-mono">Z–M</span> / <span className="font-mono">Q–I</span> 进行练习或试听。
              </li>
            </ul>
          </div>

          <div
            data-testid="piano-timbre-info"
            className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 p-2.5"
          >
            <div>
              <div className="font-medium text-slate-900">钢琴音色 · {timbreLabel}</div>
              <div className="text-[11px] text-slate-500">
                {nativeApp
                  ? "原生 AudioTrack PCM 混音，使用与 Web 端同源的 Splendid Grand 三角钢琴采样"
                  : "内置原声三角钢琴采样"}
              </div>
            </div>
            {onPreviewTimbre && (
              <button
                type="button"
                data-testid="piano-timbre-preview"
                onClick={onPreviewTimbre}
                className="min-h-8 shrink-0 rounded-md border border-teal-300 bg-white px-2.5 py-1 text-xs font-medium text-teal-800 hover:bg-teal-50"
              >
                试听
              </button>
            )}
          </div>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
            <div>
              <div className="font-medium text-slate-900">一小节预备拍</div>
              <div className="text-[11px] text-slate-500">
                在乐谱开始播放前先播放一整小节节拍器提示音
              </div>
            </div>
            <input
              type="checkbox"
              data-testid="count-in-toggle"
              aria-label="一小节预备拍"
              checked={countInEnabled}
              onChange={onToggleCountIn}
              className="h-4 w-4 accent-blue-600"
            />
          </div>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
            <div>
              <div className="font-medium text-slate-900">循环间隔（一小节预备拍）</div>
              <div className="text-[11px] text-slate-500">
                每次 A-B 循环回到起点前，按 A 小节拍号插入一整小节预备拍
              </div>
            </div>
            <input
              type="checkbox"
              data-testid="loop-gap-toggle"
              aria-label="循环间隔（一小节预备拍）"
              checked={loopGapEnabled}
              onChange={() => onToggleLoopGap?.()}
              className="h-4 w-4 accent-blue-600"
            />
          </div>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
            <div>
              <div className="font-medium text-slate-900">等待模式自动跳过装饰音</div>
              <div className="text-[11px] text-slate-500">
                自动跳过倚音/装饰音，仅在主拍音符处等待弹奏
              </div>
            </div>
            <input
              type="checkbox"
              data-testid="skip-grace-notes-toggle"
              aria-label="等待模式自动跳过装饰音"
              checked={skipGraceNotes}
              onChange={() => onToggleSkipGraceNotes?.()}
              className="h-4 w-4 accent-blue-600"
            />
          </div>

          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
            <div>
              <div className="font-medium text-slate-900">等待模式绝对严格重置</div>
              <div className="text-[11px] text-slate-500">
                默认保留已弹对的音。开启后，弹错音会清空当前和弦的命中，需松开所有键重弹。
              </div>
            </div>
            <input
              type="checkbox"
              data-testid="absolute-strictness-toggle"
              aria-label="等待模式绝对严格重置"
              checked={absoluteStrictnessEnabled}
              onChange={() => onToggleAbsoluteStrictness?.()}
              className="h-4 w-4 accent-blue-600"
            />
          </label>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
            <div>
              <div className="font-medium text-slate-900">等待模式严格时值保持验证</div>
              <div className="text-[11px] text-slate-500">
                按下正确琴键后需按住达到音符理论时值的 80% 才推进下一步；提前松手需松开所有键重弹。
              </div>
            </div>
            <input
              type="checkbox"
              data-testid="strict-hold-duration-toggle"
              aria-label="等待模式严格时值保持验证"
              checked={strictHoldDurationEnabled}
              onChange={() => onToggleStrictHoldDuration?.()}
              className="h-4 w-4 accent-blue-600"
            />
          </div>

          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
            <div>
              <div className="font-medium text-slate-900">Guided Session 允许 CC64 延音踏板触发继续</div>
              <div className="text-[11px] text-slate-500">
                默认关闭（防乐句延音误触）。开启后在非演奏空窗踩下 CC64 踏板可等价 C8 继续/下一块。
              </div>
            </div>
            <input
              type="checkbox"
              data-testid="cc64-command-toggle"
              aria-label="Guided Session 允许 CC64 延音踏板触发继续"
              checked={cc64CommandEnabled}
              onChange={() => onToggleCc64Command?.()}
              className="h-4 w-4 accent-teal-600"
            />
          </label>

          {/* Guided Session Transition Gap (Micro-Rest + Audiation Priming) */}
          <div className="space-y-2.5 rounded-lg border border-teal-200/80 bg-teal-50/40 p-2.5">
            <div className="font-semibold text-teal-950">科学练琴过渡间隙（Micro-Rest &amp; Audiation）</div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <label htmlFor="micro-rest-duration-slider" className="font-medium text-slate-900">
                  清醒微休息（Micro-Rest）时长
                </label>
                <span
                  data-testid="micro-rest-duration-value"
                  className="text-[11px] font-semibold text-teal-800"
                >
                  {microRestDurationSec} s
                </span>
              </div>
              <input
                id="micro-rest-duration-slider"
                data-testid="micro-rest-duration-slider"
                type="range"
                min={10}
                max={15}
                step={1}
                value={microRestDurationSec}
                onChange={(e) => onChangeMicroRestDurationSec?.(Number.parseInt(e.target.value, 10))}
                className="w-full accent-teal-600"
              />
              <div className="mt-0.5 text-[11px] text-slate-500">
                默认 12 s（可调 10–15 s），休息期间严格零数据，按 C8 可随时跳过。
              </div>
            </div>

            <div className="space-y-1 border-t border-teal-200/60 pt-2">
              <label htmlFor="audiation-preview-mode-select" className="block font-medium text-slate-900">
                Audiation Priming 音频范奏触发
              </label>
              <select
                id="audiation-preview-mode-select"
                data-testid="audiation-preview-mode-select"
                aria-label="Audiation Priming 音频范奏触发"
                value={audiationPreviewMode}
                onChange={(e) =>
                  onChangeAudiationPreviewMode?.(e.target.value as "auto-unfamiliar" | "manual")
                }
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
              >
                <option value="auto-unfamiliar">生疏块（&lt; 2 遍）自动轻声范奏（击键即停）</option>
                <option value="manual">仅手动点击试听</option>
              </select>
            </div>

            <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-teal-200/60 pt-2">
              <div>
                <div className="font-medium text-slate-900">开启 10 s 进阶意象引导计时（非阻塞）</div>
                <div className="text-[11px] text-slate-500">
                  默认关闭。开启后在就绪窗显示 10 s 默听与手位意象计时参考，随时可按 C8 或首音打断开始。
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="audiation-imagery-timer-toggle"
                aria-label="开启 10 s 进阶意象引导计时"
                checked={audiationImageryTimerEnabled}
                onChange={() => onToggleAudiationImageryTimer?.()}
                className="h-4 w-4 shrink-0 accent-teal-600"
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-teal-200/60 pt-2">
              <div>
                <div className="font-medium text-slate-900">开启 1.05x 亚超速安全探针</div>
                <div className="text-[11px] text-slate-500">
                  默认关闭。仅对已连续跨夜巩固 2 晚且达到 1.00x 的短技术组块偶发开放 1.05x 裕度验证。
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="overspeed-probe-toggle"
                aria-label="开启 1.05x 亚超速安全探针"
                checked={overspeedProbeEnabled}
                onChange={() => onToggleOverspeedProbe?.()}
                className="h-4 w-4 shrink-0 accent-teal-600"
              />
            </label>

            {/* Per-piece Performance Date Interval Tightening */}
            <div className="space-y-1.5 border-t border-teal-200/60 pt-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor="performance-date-input" className="font-medium text-slate-900">
                  当前曲目演出 / 考核日期（可选）
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    id="performance-date-input"
                    data-testid="performance-date-input"
                    aria-label="当前曲目演出日期"
                    type="date"
                    value={performanceDateKey ?? ""}
                    onChange={(e) => {
                      const val = e.target.value.trim();
                      onChangePerformanceDateKey?.(val ? val : null);
                    }}
                    className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800"
                  />
                  {performanceDateKey && (
                    <button
                      type="button"
                      data-testid="performance-date-clear-btn"
                      onClick={() => onChangePerformanceDateKey?.(null)}
                      className="rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
                    >
                      清除
                    </button>
                  )}
                </div>
              </div>
              <div
                data-testid="performance-date-status"
                className="text-[11px] text-slate-600"
              >
                {(() => {
                  if (!performanceDateKey) {
                    return "未设置（常规维护上限 21–30 天，仅对当前曲目生效）";
                  }
                  const todayKey =
                    currentLocalDateKey ??
                    timestampToUtcDateKey(Date.now(), new Date().getTimezoneOffset());
                  const daysUntil = diffLocalDateDays(todayKey, performanceDateKey);
                  if (daysUntil < 0) {
                    return "演出日期已过，已自动恢复常规复习间隔（可点击清除）";
                  }
                  if (daysUntil <= 1) {
                    return daysUntil === 0
                      ? "演出就在今天：最大复习间隔已收紧至 1 天"
                      : "距演出还有 1 天：最大复习间隔已收紧至 1 天";
                  }
                  const tightenedCap = Math.min(
                    DEFAULT_MAX_INTERVAL_DAYS,
                    Math.max(1, Math.floor(daysUntil * 0.8)),
                  );
                  return `距演出还有 ${daysUntil} 天：最大复习间隔已收紧至 ${tightenedCap} 天`;
                })()}
              </div>
            </div>

            <div className="space-y-1.5 border-t border-teal-200/60 pt-2">
              <div className="font-medium text-slate-900">渐进撤拐策略（Fading Scaffolding · L0–L3）</div>
              <div
                data-testid="scaffolding-preference-group"
                role="group"
                aria-label="渐进撤拐策略"
                className="grid grid-cols-3 gap-1"
              >
                {(
                  [
                    { id: "auto-fade" as const, label: "Auto-Fade (推荐)" },
                    { id: "always-full" as const, label: "始终显示完整辅助" },
                    { id: "hide-keyboard-early" as const, label: "提前隐去底部琴键" },
                  ] as const
                ).map((item) => {
                  const active = scaffoldingPreference === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`scaffolding-pref-${item.id}`}
                      aria-pressed={active}
                      onClick={() => onChangeScaffoldingPreference?.(item.id)}
                      className={`rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ${
                        active
                          ? "border-teal-600 bg-teal-600 text-white shadow-xs"
                          : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
              <div className="text-[11px] text-slate-500">
                L2 隐去键盘高亮与常规指法（仅留高危 Transition Cue 与 Finger Anchor），L3 仅留稀疏 Performance Cue。遭遇 Again 或连错熔断自动退降 1 级。
              </div>
            </div>

            <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-teal-200/60 pt-2">
              <div>
                <div className="font-medium text-slate-900">L3 净谱级仅保留 Count-In 后静音跟拍</div>
                <div className="text-[11px] text-slate-500">
                  开启后在 L3 仅播放 1 小节预备拍，随后静音连续演奏并适度放宽局部拍漂移容差。
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="settings-l3-silent-beat-toggle"
                aria-label="L3 净谱级仅保留 Count-In 后静音跟拍"
                checked={l3SilentBeatEnabled}
                onChange={() => onToggleL3SilentBeat?.()}
                className="h-4 w-4 shrink-0 accent-teal-600"
              />
            </label>

            <div className="space-y-2 border-t border-teal-200/60 pt-2">
              <label className="flex cursor-pointer items-center justify-between gap-3">
                <div>
                  <div className="font-medium text-slate-900">
                    Eye-Hand Span Overlay（L1+ 视奏前瞻渐隐）
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {ehsDisabledInL0
                      ? "仅在 L1+ 定速连续演奏可用（当前为 L0 Stage 0 落键阶段）。"
                      : "默认关闭。渐隐已过音符并聚焦前方 1.5 拍，绝不替代 L3，按 B0/F 随时闪现 1.5 s。"}
                  </div>
                </div>
                <input
                  type="checkbox"
                  data-testid="settings-ehs-enabled-toggle"
                  aria-label="开启 Eye-Hand Span Overlay"
                  checked={ehsEnabled}
                  disabled={ehsDisabledInL0}
                  onChange={() => onToggleEhsEnabled?.()}
                  className="h-4 w-4 shrink-0 accent-teal-600 disabled:cursor-not-allowed disabled:opacity-40"
                />
              </label>

              <div className="space-y-1">
                <div className="text-[11px] font-medium text-slate-700">固定前瞻跨度档位</div>
                <div
                  data-testid="settings-ehs-preset-group"
                  role="group"
                  aria-label="EHS 固定前瞻跨度"
                  className="grid grid-cols-3 gap-1"
                >
                  {(
                    [
                      { id: "1-beat" as const, label: "1 拍" },
                      { id: "2-beats" as const, label: "2 拍 (默认)" },
                      { id: "1-bar" as const, label: "1 小节" },
                    ] as const
                  ).map((item) => {
                    const active = ehsLookaheadPreset === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-testid={`settings-ehs-preset-${item.id}`}
                        aria-pressed={active}
                        onClick={() => onChangeEhsLookaheadPreset?.(item.id)}
                        className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                          active
                            ? "border-teal-600 bg-teal-600 text-white shadow-xs"
                            : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
                <div className="text-[11px] text-slate-500">
                  该浓度仅在 EHS 已开启、L1+ 定速演奏进行中生效：6% 保留微透已过/已弹音符，0% 完全消散。
                </div>
              </div>

              <div className="space-y-1">
                <div className="text-[11px] font-medium text-slate-700">已过音符残影浓度</div>
                <div
                  data-testid="settings-ehs-ghost-group"
                  role="group"
                  aria-label="EHS 残影浓度"
                  className="grid grid-cols-2 gap-1"
                >
                  {(
                    [
                      { value: 0.06 as const, label: "6% 微透残影" },
                      { value: 0 as const, label: "0% 纯白消散" },
                    ] as const
                  ).map((item) => {
                    const active = ehsGhostOpacity === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        data-testid={`settings-ehs-ghost-${item.value}`}
                        aria-pressed={active}
                        onClick={() => onChangeEhsGhostOpacity?.(item.value)}
                        className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                          active
                            ? "border-teal-600 bg-teal-600 text-white shadow-xs"
                            : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="flex cursor-pointer items-center justify-between gap-3">
                <div>
                  <div className="font-medium text-slate-900">卡壳自动局部小节闪现（1.5 s）</div>
                  <div className="text-[11px] text-slate-500">
                    默认开启。定速连续演奏连续漏弹 ≥ 2 步时自动琥珀色显影当前小节 1.5 s 后恢复。
                  </div>
                </div>
                <input
                  type="checkbox"
                  data-testid="settings-ehs-autostall-toggle"
                  aria-label="卡壳自动局部小节闪现"
                  checked={ehsAutoStallFlashEnabled}
                  onChange={() => onToggleEhsAutoStallFlash?.()}
                  className="h-4 w-4 shrink-0 accent-teal-600"
                />
              </label>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <label htmlFor="metronome-volume-slider" className="font-medium text-slate-900">
                节拍器音量
              </label>
              <span className="text-[11px] font-semibold text-slate-600">
                {Math.round(metronomeVolume * 100)}%
              </span>
            </div>
            <input
              id="metronome-volume-slider"
              data-testid="metronome-volume-slider"
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={metronomeVolume}
              onChange={(e) => onChangeMetronomeVolume(Number.parseFloat(e.target.value))}
              className="w-full accent-blue-600"
            />
          </div>

          {handSpanProfile && onChangeHandSpanProfile && (
            <div className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-semibold text-slate-800">手型与指法偏好</div>
                  <div className="text-[11px] text-slate-500">
                    按能轻松够到的跨度选择手型
                  </div>
                </div>
                <div
                  className="inline-flex shrink-0 gap-0.5 rounded-lg border border-slate-300 bg-white p-0.5 text-xs font-medium"
                  role="group"
                  aria-label="手型跨度预设"
                >
                  {SPAN_PRESETS.map(({ preset, label, title }) => (
                    <button
                      key={preset}
                      data-testid={`hand-span-${preset}`}
                      type="button"
                      title={title}
                      aria-pressed={handSpanProfile.preset === preset}
                      onClick={() =>
                        onChangeHandSpanProfile({ ...handSpanProfile, preset })
                      }
                      className={`min-h-11 min-w-14 rounded-md px-2.5 transition ${
                        handSpanProfile.preset === preset
                          ? "bg-teal-700 text-white shadow-xs"
                          : "text-slate-600 hover:text-slate-900"
                      }`}
                    >
                      {preset} {label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex min-h-10 cursor-pointer items-center justify-between gap-3 border-t border-slate-200/70">
                <span className="font-medium text-slate-900">尽量避免大拇指弹黑键</span>
                <input
                  type="checkbox"
                  data-testid="avoid-thumb-black-toggle"
                  checked={handSpanProfile.avoidThumbOnBlack}
                  onChange={(e) =>
                    onChangeHandSpanProfile({
                      ...handSpanProfile,
                      avoidThumbOnBlack: e.target.checked,
                    })
                  }
                  className="h-5 w-5 shrink-0 accent-teal-700"
                />
              </label>

              <label className="flex min-h-10 cursor-pointer items-center justify-between gap-3 border-t border-slate-200/70">
                <span className="font-medium text-slate-900">优先保持手位稳定</span>
                <input
                  type="checkbox"
                  data-testid="prefer-stable-position-toggle"
                  checked={handSpanProfile.preferStablePosition}
                  onChange={(e) =>
                    onChangeHandSpanProfile({
                      ...handSpanProfile,
                      preferStablePosition: e.target.checked,
                    })
                  }
                  className="h-5 w-5 shrink-0 accent-teal-700"
                />
              </label>

              {onChangePriorMode && (
                <div className="space-y-2 border-t border-slate-200/70 pt-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold text-slate-800">指法风格</div>
                      <div className="text-[11px] text-slate-500">
                        {isBundledPriorDisabled()
                          ? "此版本未内置模型。可使用本机高精度服务，或提供 Lumikey 权重地址。"
                          : "在本机计算，保留可行的锁指并检查跨度。"}
                      </div>
                    </div>
                    <div
                      data-testid="prior-mode-selector"
                      className="flex w-full gap-0.5 rounded-lg border border-slate-300 bg-white p-0.5 text-xs font-medium"
                      role="group"
                      aria-label="指法风格"
                    >
                      {(["dynamic", "model-assist", "local-service", "sequence", "temporal"] as const)
                        .filter(mode => !isBundledPriorDisabled() || mode === "local-service" || mode === "model-assist" || mode === "dynamic")
                        .map(mode => (
                        <button key={mode} type="button"
                          data-testid={`prior-mode-${mode === "model-assist" ? "assist" : mode}-btn`}
                          aria-pressed={priorMode === mode}
                          onClick={() => onChangePriorMode(mode)}
                          className={`min-h-10 flex-1 rounded-md px-2 py-1.5 transition ${
                            priorMode === mode ? "bg-teal-700 text-white shadow-xs" : "text-slate-600 hover:bg-slate-100"
                          }`}
                        >{PRIOR_LABELS[mode]}</button>
                      ))}
                    </div>
                  </div>

                    <div
                      data-testid="prior-assist-controls"
                      className="space-y-2 rounded-lg border border-slate-200 bg-white p-2.5"
                    >
                      <p className="text-xs text-slate-600">
                        {priorMode === "local-service"
                          ? "连接本机高精度集成指法服务（/api/fingering），结合多架构神经网络与和弦/手型人体工学联合求解。"
                          : priorMode === "dynamic"
                          ? "完整迁移 pianoplayer 的手型档位、速度成本、skip 规则与和弦一致性搜索，再由现有 A* 求解器和人体工学模型联合解码；完全离线，无需下载模型。"
                          : priorMode === "sequence"
                          ? "根据前后音符和已有指法安排换指。用「局部重算」锁定一个音后，模型会重新评估附近的指法。"
                          : priorMode === "temporal"
                          ? "轻量网络参考前后音符，适合快速浏览长曲。首次载入约 120 KB。"
                          : "Lumikey 根据先前的手指位置预测下一个音，长曲计算较慢。首次载入约 790 KB。"}
                      </p>
                      <PriorStrength
                        key={priorMode}
                        mode={priorMode}
                        value={priorLambda}
                        onChange={onChangePriorLambda}
                      />

                      {!priorFallbackReason && (priorLoading || priorProgress) && (
                        <div
                          data-testid="prior-download-progress"
                          className="text-[11px] text-slate-600"
                        >
                          {priorLoading
                            ? `正在加载指法模型… ${
                                priorProgress && priorProgress.totalBytes > 0
                                  ? `${Math.round(
                                      (priorProgress.loadedBytes / priorProgress.totalBytes) * 100
                                    )}% (${Math.round(priorProgress.loadedBytes / 1024)} / ${Math.round(
                                      priorProgress.totalBytes / 1024
                                    )} KB)`
                                  : ""
                              }`
                            : priorProgress
                              ? `指法模型已就绪 (${Math.round(
                                  priorProgress.totalBytes / 1024
                                )} KB)`
                              : null}
                        </div>
                      )}

                      {priorFallbackReason && (
                        <div
                          data-testid="prior-fallback-alert"
                          className="rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-800"
                        >
                          已回退至基础算法。{priorFallbackReason}
                        </div>
                      )}

                      <PriorSources />

                      {priorMode === "model-assist" && onChangeCustomModelBaseUrl && (
                        <div className="pt-1">
                          <label
                            htmlFor="prior-custom-url-input"
                            className="block text-[11px] font-medium text-slate-600"
                          >
                            {isBundledPriorDisabled() ? "Lumikey 模型权重地址" : "自定义模型权重地址（可选，留空使用内置权重）"}
                          </label>
                          <input
                            id="prior-custom-url-input"
                            data-testid="prior-custom-url-input"
                            type="text"
                            placeholder="/models"
                            value={customModelBaseUrl}
                            onChange={(e) => onChangeCustomModelBaseUrl(e.target.value)}
                            className="mt-1 w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800"
                          />
                        </div>
                      )}
                    </div>
                </div>
              )}
            </div>
          )}

          <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
            <div className="font-semibold text-slate-800">界面显示与布局</div>
            <label className="flex cursor-pointer items-center justify-between gap-3">
              <div>
                <div className="font-medium text-slate-900">显示顶部状态栏</div>
                <div className="text-[11px] text-slate-500">
                  显示或隐藏乐谱上方的指法统计与本地运算提示栏
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="show-status-bar-toggle"
                aria-label="显示顶部状态栏"
                checked={showStatusBar}
                onChange={() => onToggleShowStatusBar?.()}
                className="h-4 w-4 shrink-0 accent-blue-600"
              />
            </label>
            <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-slate-200/70 pt-2">
              <div>
                <div className="font-medium text-slate-900">显示键盘上方手位与换指提示</div>
                <div className="text-[11px] text-slate-500">
                  显示或隐藏 88 键琴键上方的手位区间（RH/LH）与换指提示条（Position shift）
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="show-piano-overhead-toggle"
                aria-label="显示键盘上方手位与换指提示"
                checked={showPianoOverhead}
                onChange={() => onToggleShowPianoOverhead?.()}
                className="h-4 w-4 shrink-0 accent-blue-600"
              />
            </label>
            <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-slate-200/70 pt-2">
              <div>
                <div className="font-medium text-slate-900">显示键盘下方完整手掌</div>
                <div className="text-[11px] text-slate-500">
                  开启后显示琴键下方的完整手掌与手腕；关闭时键盘下沿对齐屏幕底端，为乐谱留出更多空间
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="show-full-palm-toggle"
                aria-label="显示键盘下方完整手掌"
                checked={showFullPalm}
                onChange={() => onToggleShowFullPalm?.()}
                className="h-4 w-4 shrink-0 accent-blue-600"
              />
            </label>
            <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-slate-200/70 pt-2">
              <div>
                <div className="font-medium text-slate-900">显示虚拟手部剪影</div>
                <div className="text-[11px] text-slate-500">
                  开启后在琴键上方叠加左右手剪影；关闭时只显示按键按下颜色与指法数字（默认关闭）
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="show-virtual-hands-toggle"
                aria-label="显示虚拟手部剪影"
                checked={showVirtualHands}
                onChange={() => onToggleShowVirtualHands?.()}
                className="h-4 w-4 shrink-0 accent-blue-600"
              />
            </label>
          </div>

          {coachSettingsProps && <CoachSettingsSection {...coachSettingsProps} />}

          <p className="text-[11px] text-slate-400">
            当前基准速度: ♩={Math.round(baseBpm)} · 倍速:{" "}
            {Number(speedMultiplier.toFixed(2))}x
          </p>
        </div>
      </div>
    </div>
  );
}
