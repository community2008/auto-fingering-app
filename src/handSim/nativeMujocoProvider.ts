import { Capacitor, registerPlugin } from "@capacitor/core";
import type { HandPostureIndex } from "../components/handPostureModel";
import type { SpanPreset } from "../domain/types";
import {
  HAND_SIM_MAX_OVERLAP_MM,
  computeKeyContactsHash,
  createHandSimRequest,
  extractKeyContacts,
  parseHandSimResponse,
  serializeHandSimRequest,
  type HandSimCacheStats,
  type HandSimFrame,
  type HandSimResponse,
} from "./protocol";
import { interpolateHandSimFrames, isFullFrameValid } from "./streamingClient";
import type { HandSimulationProvider, HandSimulationStatus } from "./provider";

interface NativeMuJoCoPlugin {
  status(): Promise<{ ready: boolean; error: string; loadMs?: number }>;
  simulate(options: { request: string }): Promise<{ result: string }>;
}

let plugin: NativeMuJoCoPlugin | null = null;
let probed = false;

function nativePlugin(): NativeMuJoCoPlugin | null {
  if (plugin) return plugin;
  if (probed) return null;
  probed = true;
  try {
    if (!Capacitor.isNativePlatform()) return null;
    if (typeof Capacitor.isPluginAvailable === "function" && !Capacitor.isPluginAvailable("MujocoHandSim")) {
      return null;
    }
    plugin = registerPlugin<NativeMuJoCoPlugin>("MujocoHandSim");
    return plugin;
  } catch {
    return null;
  }
}

export function isNativeMuJoCoAvailable(): boolean {
  return nativePlugin() !== null;
}

export async function nativeMuJoCoSimulate(requestJson: string): Promise<HandSimResponse> {
  const p = nativePlugin();
  if (!p) throw new Error("MujocoHandSim plugin is not available");
  const res = await p.simulate({ request: requestJson });
  return parseHandSimResponse(JSON.parse(res.result));
}

/** Seconds of score simulated ahead of the playhead in one native request. */
const WINDOW_AHEAD_SEC = 8.0;
const WINDOW_BEHIND_SEC = 1.0;
const PREFETCH_MARGIN_SEC = 3.0;

/**
 * On-device MuJoCo provider.
 *
 * The Kotlin port owns the MuJoCo model, IK and planner. Simulating a whole
 * 1481-contact score at once exhausted the Android heap, so requests are made
 * for 9-second windows around the playhead. Completed windows are merged and
 * subsequent windows are prefetched while the provider stays "ready"; this
 * keeps the previously drawn hands on screen while the next window computes.
 */
export class NativeMuJoCoHandSimulationProvider implements HandSimulationProvider {
  private currentStatus: HandSimulationStatus = "unavailable";
  private frames: HandSimFrame[] = [];
  private readonly listeners = new Set<() => void>();
  private seq = 0;
  private focusSec = 0;
  private lastPostureIndex: HandPostureIndex | null = null;
  private lastSpanPreset?: SpanPreset;
  private windowStartSec = -1;
  private windowEndSec = -1;
  private activeHash: string | null = null;
  private fetching = false;
  private scoreEndSec = 0;

  get status(): HandSimulationStatus {
    return this.currentStatus;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }

  private setStatus(next: HandSimulationStatus): void {
    if (next !== this.currentStatus) {
      this.currentStatus = next;
      this.notify();
    }
  }

  dispose(): void {
    this.seq += 1;
    this.frames = [];
    this.listeners.clear();
    this.activeHash = null;
    this.fetching = false;
    this.windowStartSec = -1;
    this.windowEndSec = -1;
    this.currentStatus = "unavailable";
  }

  setFocusSec(scoreSec: number): void {
    if (!Number.isFinite(scoreSec)) return;
    this.focusSec = scoreSec;
    if (
      this.lastPostureIndex &&
      this.frames.length > 0 &&
      !this.fetching &&
      (scoreSec < this.windowStartSec + 0.05 || scoreSec > this.windowEndSec - PREFETCH_MARGIN_SEC)
    ) {
      void this.requestWindow(this.lastPostureIndex, this.lastSpanPreset, scoreSec, false);
    }
  }

  /** Called when the score, solve result or hand-span preset changes. */
  syncPostureIndex(
    postureIndex: HandPostureIndex | null,
    handSpanProfile?: SpanPreset,
    focusSec?: number
  ): Promise<void> {
    this.lastPostureIndex = postureIndex;
    this.lastSpanPreset = handSpanProfile;
    if (!postureIndex) {
      this.seq += 1;
      this.frames = [];
      this.activeHash = null;
      this.fetching = false;
      this.windowStartSec = -1;
      this.windowEndSec = -1;
      this.setStatus("unavailable");
      return Promise.resolve();
    }
    if (focusSec !== undefined && Number.isFinite(focusSec)) this.focusSec = focusSec;
    this.frames = [];
    this.windowStartSec = -1;
    this.windowEndSec = -1;
    return this.requestWindow(postureIndex, handSpanProfile, this.focusSec, true);
  }

  private async requestWindow(
    postureIndex: HandPostureIndex,
    handSpanProfile: SpanPreset | undefined,
    centerSec: number,
    replace: boolean
  ): Promise<void> {
    const seq = ++this.seq;
    const contacts = extractKeyContacts(postureIndex);
    const contactsHash = computeKeyContactsHash(contacts);
    if (this.activeHash !== contactsHash) {
      this.activeHash = contactsHash;
      replace = true;
    }
    if (replace) {
      this.frames = [];
      this.setStatus("loading");
      let maxEnd = 0;
      for (const c of contacts) maxEnd = Math.max(maxEnd, c.endSec);
      this.scoreEndSec = maxEnd + 0.25;
    }
    this.fetching = true;
    // When extending an already-covered window, start the next request at the
    // previous end (instead of center-1). If simulation took longer than the
    // playhead advanced, center-1 would leave an uncovered gap and the hands
    // would disappear until the following window arrived.
    const windowStartSec = !replace && this.windowEndSec > 0
      ? Math.min(Math.max(0, centerSec - WINDOW_BEHIND_SEC), this.windowEndSec + 0.02)
      : Math.max(0, centerSec - WINDOW_BEHIND_SEC);
    const windowEndSec = centerSec + WINDOW_AHEAD_SEC;
    const request = createHandSimRequest(contacts, {
      contactsHash,
      sampleRateHz: 60,
      handSpanProfile,
      focusSec: centerSec,
      windowStartSec,
      windowEndSec,
    });
    try {
      const response = await nativeMuJoCoSimulate(serializeHandSimRequest(request));
      if (seq !== this.seq) return;
      const merged = new Map<number, HandSimFrame>();
      if (!replace) for (const f of this.frames) merged.set(f.timeSec, f);
      for (const f of response.frames) merged.set(f.timeSec, f);
      let next = [...merged.values()].sort((a, b) => a.timeSec - b.timeSec);
      // Keep memory bounded while preserving a few seconds behind the playhead.
      const cutoff = this.focusSec - WINDOW_BEHIND_SEC - 2.0;
      if (next.length > 0 && next[0].timeSec < cutoff - 1.0) {
        next = next.filter((f) => f.timeSec >= cutoff);
      }
      this.frames = next;
      this.windowStartSec = next.length > 0 ? next[0].timeSec : windowStartSec;
      this.windowEndSec = next.length > 0 ? next[next.length - 1].timeSec : windowStartSec;
      this.setStatus(next.length > 0 ? "ready" : "unavailable");
    } catch (err) {
      if (seq !== this.seq) return;
      console.warn("Native MuJoCo hand simulation failed", err);
      if (this.frames.length === 0) this.setStatus("unavailable");
    } finally {
      if (seq === this.seq) this.fetching = false;
    }

    // Eagerly precompute the rest of the score in the background, one 9s
    // window at a time. Waiting for the playhead to approach the end of the
    // current window left the hands missing whenever a simulation was slower
    // than real time.
    if (seq === this.seq && this.frames.length > 0 && this.lastPostureIndex &&
        this.windowEndSec < this.scoreEndSec - 0.05) {
      const nextCenter = Math.min(this.windowEndSec + 1.0, Math.max(0, this.scoreEndSec - 0.5));
      void this.requestWindow(this.lastPostureIndex, this.lastSpanPreset, nextCenter, false);
    }
  }

  private indexAtOrBefore(scoreSec: number): number {
    let lo = 0;
    let hi = this.frames.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.frames[mid].timeSec <= scoreSec) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  getFrameAt(scoreSec: number): HandSimFrame | null {
    if (this.currentStatus !== "ready" || this.frames.length === 0) return null;
    if (!Number.isFinite(scoreSec)) return null;
    if (scoreSec < this.windowStartSec - 0.05 || scoreSec > this.windowEndSec + 0.05) return null;
    const frames = this.frames;
    if (scoreSec <= frames[0].timeSec) return frames[0];
    if (scoreSec >= frames[frames.length - 1].timeSec) return frames[frames.length - 1];
    const i = this.indexAtOrBefore(scoreSec);
    if (i < 0) return null;
    const a = frames[i];
    const b = frames[Math.min(i + 1, frames.length - 1)];
    if (a.timeSec === scoreSec || a === b) return a;
    return interpolateHandSimFrames(a, b, scoreSec);
  }

  getPracticeFrame(onsetSec: number, durationSec: number): HandSimFrame | null {
    if (this.currentStatus !== "ready" || this.frames.length === 0) return null;
    const targetSec = durationSec > 0 ? onsetSec + Math.min(0.04, durationSec / 2) : onsetSec;
    const initial = this.getFrameAt(targetSec);
    if (!initial) return null;
    if (isFullFrameValid(initial, HAND_SIM_MAX_OVERLAP_MM)) return initial;
    const forwardLimit = durationSec > 0 ? onsetSec + Math.min(0.12, durationSec * 0.8) : onsetSec + 0.12;
    let best: HandSimFrame | null = null;
    for (const f of this.frames) {
      if (f.timeSec < onsetSec - 1e-6 || f.timeSec > forwardLimit) continue;
      if (!isFullFrameValid(f, HAND_SIM_MAX_OVERLAP_MM)) continue;
      if (best === null || Math.abs(f.timeSec - targetSec) < Math.abs(best.timeSec - targetSec)) best = f;
    }
    return best ?? initial;
  }

  getCacheStats(): HandSimCacheStats | null {
    return null;
  }
}
