import { Capacitor, registerPlugin } from "@capacitor/core";
import {
  parseMidiMessage,
  type MidiConnectionState,
  type MidiDeviceInfo,
  type WebMidiController,
  type WebMidiControllerDeps,
} from "./webMidi";

interface ListenerHandle {
  remove(): Promise<void>;
}

interface NativeMidiSnapshot {
  supported: boolean;
  devices: MidiDeviceInfo[];
  nowNanos: number;
}

interface NativeMidiMessageEvent {
  deviceId: string;
  portId: string;
  name?: string;
  manufacturer?: string;
  data: number[];
  timestampNanos?: number;
  receivedNanos?: number;
}

interface NativeMidiErrorEvent {
  deviceId?: string;
  message: string;
}

interface NativeMidiBridge {
  start(): Promise<NativeMidiSnapshot>;
  listDevices(): Promise<NativeMidiSnapshot>;
  connect(options: { deviceId?: string | null }): Promise<NativeMidiSnapshot>;
  disconnect(): Promise<NativeMidiSnapshot>;
  addListener(
    eventName: "midiMessage",
    listener: (event: NativeMidiMessageEvent) => void,
  ): Promise<ListenerHandle>;
  addListener(
    eventName: "devicesChanged",
    listener: (event: NativeMidiSnapshot) => void,
  ): Promise<ListenerHandle>;
  addListener(
    eventName: "midiError",
    listener: (event: NativeMidiErrorEvent) => void,
  ): Promise<ListenerHandle>;
}

let nativeMidiBridge: NativeMidiBridge | null = null;

function getNativeMidiBridge(): NativeMidiBridge | null {
  if (nativeMidiBridge) return nativeMidiBridge;
  try {
    if (!Capacitor.isNativePlatform()) return null;
    if (!Capacitor.isPluginAvailable("NativeMidi")) return null;
    nativeMidiBridge = registerPlugin<NativeMidiBridge>("NativeMidi");
    return nativeMidiBridge;
  } catch {
    return null;
  }
}

/** Android 安装包内是否有基于 MidiManager 的原生 MIDI 输入接口。 */
export function isNativeMidiAvailable(): boolean {
  return getNativeMidiBridge() !== null;
}

/**
 * 把 Android MIDI Receiver 的字节流拆分为单条 MIDI 消息。
 * Android 的 onSend 可能一次带来多个消息字节，而现有状态机解析器每次只接受一条。
 */
export function splitMidiMessages(data: number[]): number[][] {
  const messages: number[][] = [];
  let i = 0;
  while (i < data.length) {
    const status = data[i];
    if (status < 0x80) {
      // 数据字节没有前置 status（异常/ running status）：跳过，保持状态机健壮。
      i += 1;
      continue;
    }
    if (status === 0xf0) {
      // SysEx：跳过到 F7。
      i += 1;
      while (i < data.length && data[i] !== 0xf7) i += 1;
      i += 1;
      continue;
    }
    if (status >= 0xf0) {
      // 系统实时/公共消息：本应用不消费；跳过其数据字节。
      const length = status === 0xf2 ? 3 : status === 0xf1 || status === 0xf3 ? 2 : 1;
      i += length;
      continue;
    }
    const high = status & 0xf0;
    const length = high === 0xc0 || high === 0xd0 ? 2 : 3;
    if (i + length > data.length) break;
    messages.push(data.slice(i, i + length));
    i += length;
  }
  return messages;
}

/**
 * 原生 MidiManager 输入控制器（实现与 WebMidiController 相同的接口）。
 *
 * - 原生侧通过 Android MidiManager 打开全部带输出端口的 USB / 蓝牙 MIDI 设备；
 * - 每个 midiMessage 事件携带 Android 硬件时间戳，经过启动时的时钟校准换算到
 *   performance.now() 同一基准，保留硬件时间戳的时序精度；
 * - 设备热插拔通过 devicesChanged 事件同步，并自动重连当前可用设备。
 */
export function createNativeMidiController(
  deps: WebMidiControllerDeps,
  bridge: NativeMidiBridge | null = getNativeMidiBridge(),
): WebMidiController {
  let disposed = false;
  let selectedDeviceId: string | null = null;
  let status: MidiConnectionState["status"] = bridge ? "requesting" : "unsupported";
  let calibrated = false;
  let performanceOffsetMs = 0;
  let listenersAttached = false;
  let refreshing = false;
  const handles: ListenerHandle[] = [];

  let state: MidiConnectionState = {
    status,
    devices: [],
    selectedDeviceId: null,
    errorMessage: null,
  };

  const emit = (next: Partial<MidiConnectionState>) => {
    state = { ...state, ...next };
    if (!disposed) deps.onStateChange(state);
  };

  const calibrate = (nowNanos: number, beforeMs: number, afterMs: number) => {
    if (!Number.isFinite(nowNanos) || nowNanos <= 0) return;
    const midMs = (beforeMs + afterMs) / 2;
    performanceOffsetMs = midMs - nowNanos / 1_000_000;
    calibrated = true;
  };

  const snapshotToState = (snapshot: NativeMidiSnapshot, fallbackStatus?: MidiConnectionState["status"]) => {
    const nextDevices = snapshot.supported && Array.isArray(snapshot.devices) ? snapshot.devices : [];
    if (selectedDeviceId && !nextDevices.some((d) => d.id === selectedDeviceId)) {
      selectedDeviceId = null;
    }
    const nextStatus: MidiConnectionState["status"] = !snapshot.supported
      ? "unsupported"
      : nextDevices.length > 0
        ? "connected"
        : "no-devices";
    emit({
      status: fallbackStatus ?? nextStatus,
      devices: nextDevices,
      selectedDeviceId,
      errorMessage: null,
    });
  };

  const eventTimestampMs = (event: NativeMidiMessageEvent): number => {
    const raw = event.timestampNanos && event.timestampNanos > 0
      ? event.timestampNanos
      : event.receivedNanos ?? 0;
    if (raw > 0 && calibrated) {
      const mapped = raw / 1_000_000 + performanceOffsetMs;
      // 若设备给的时间基准不是 System.nanoTime 或明显异常，回退到到达时刻。
      if (Number.isFinite(mapped) && Math.abs(mapped - performance.now()) < 5_000) {
        return mapped;
      }
    }
    return performance.now();
  };

  const handleMidiMessage = (event: NativeMidiMessageEvent) => {
    if (disposed) return;
    if (selectedDeviceId !== null && event.deviceId !== selectedDeviceId) return;
    if (!event || !Array.isArray(event.data) || event.data.length === 0) return;
    const timestampMs = eventTimestampMs(event);
    const portId = event.portId || event.deviceId;
    for (const bytes of splitMidiMessages(event.data)) {
      const parsed = parseMidiMessage(bytes, portId, "midi", timestampMs);
      if (parsed) {
        deps.onMidiEvent({
          ...parsed,
          timeStampMs: parsed.timeStampMs ?? timestampMs,
        });
      }
    }
  };

  const refreshDevices = async () => {
    if (disposed || !bridge || refreshing) return;
    refreshing = true;
    try {
      const before = performance.now();
      const snapshot = await bridge.listDevices();
      const after = performance.now();
      if (disposed) return;
      calibrate(snapshot.nowNanos, before, after);
      snapshotToState(snapshot);
      if (snapshot.supported && snapshot.devices.length > 0) {
        await bridge.connect({ deviceId: null });
      }
    } catch (error) {
      emit({
        status: "error",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    } finally {
      refreshing = false;
    }
  };

  const attachListeners = async () => {
    if (!bridge || listenersAttached) return;
    listenersAttached = true;
    handles.push(await bridge.addListener("midiMessage", handleMidiMessage));
    handles.push(await bridge.addListener("devicesChanged", (snapshot) => {
      if (disposed) return;
      snapshotToState(snapshot);
      if (snapshot.supported && snapshot.devices.length > 0) {
        void refreshDevices();
      }
    }));
    handles.push(await bridge.addListener("midiError", (event) => {
      if (disposed) return;
      emit({ status: "error", errorMessage: event.message || "MIDI 设备连接失败" });
    }));
  };

  return {
    async connect() {
      if (disposed) return;
      if (!bridge) {
        emit({
          status: "unsupported",
          devices: [],
          selectedDeviceId: null,
          errorMessage: "当前环境不支持 MIDI 输入。",
        });
        return;
      }
      emit({ status: "requesting", errorMessage: null });
      try {
        await attachListeners();
        if (disposed) return;
        const before = performance.now();
        const snapshot = await bridge.start();
        const after = performance.now();
        if (disposed) return;
        calibrate(snapshot.nowNanos, before, after);
        snapshotToState(snapshot, snapshot.supported ? "requesting" : undefined);
        if (!snapshot.supported) return;
        const connected = await bridge.connect({ deviceId: null });
        if (disposed) return;
        snapshotToState(connected);
      } catch (error) {
        if (!disposed) {
          emit({
            status: "error",
            devices: [],
            selectedDeviceId: null,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },

    setSelectedDeviceId(deviceId: string | null) {
      const normalized = deviceId === "all" || deviceId === "" ? null : deviceId;
      selectedDeviceId = normalized;
      emit({ selectedDeviceId });
    },

    getState() {
      return state;
    },

    dispose() {
      disposed = true;
      for (const handle of handles.splice(0)) {
        void handle.remove().catch(() => undefined);
      }
      if (bridge) void bridge.disconnect().catch(() => undefined);
    },
  };
}
