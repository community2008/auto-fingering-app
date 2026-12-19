import type { PracticeMode, PracticeStep } from "../domain/types";
import type { PracticeEvent } from "../persistence/storagePort";
import type { BoundedAttributionResult } from "../guided/boundedAttribution";

export interface ResumeObservation {
  passId?: string;
  at: number;
  speed: number;
  mode: PracticeMode;
  missed: boolean;
}

export interface ResumePractice {
  fingerprint: string;
  positionUpdatedAt?: number;
  next?: number;
  // A pin from another revision stays dormant until its coordinate is verified.
  nextFingerprint?: string;
  dismissedThrough?: Record<number, number>;
  last?: number;
  suggest?: boolean;
  observations?: Record<number, ResumeObservation[]>;
}

export function comparableSpeed(a: number, b: number) {
  return Math.max(a, b) <= Math.min(a, b) * 1.10 + 1e-9;
}

/** Both ends of a measure must be witnessed within this particular pass. */
export function observedMeasures(allSteps: readonly Pick<PracticeStep, "measureIndex" | "stepIndex">[], playedSteps: readonly Pick<PracticeStep, "stepIndex">[],
  attribution: { matchedNotes: readonly {stepIndex: number}[]; measureFaultCounts: BoundedAttributionResult["measureFaultCounts"] }) {
  const covered = new Map<number, boolean>();
  const matched = new Set(attribution.matchedNotes.map(note => playedSteps[note.stepIndex]?.stepIndex));
  const bounds = new Map<number, { first: number; last: number }>();
  for (const step of allSteps) {
    const range = bounds.get(step.measureIndex);
    if (range) range.last = step.stepIndex;
    else bounds.set(step.measureIndex, { first: step.stepIndex, last: step.stepIndex });
  }
  for (const [measure, {first, last}] of bounds) {
    if (matched.has(first) && matched.has(last)) {
      covered.set(measure, (attribution.measureFaultCounts[measure]?.missed ?? 0) > 0);
    }
  }
  return covered;
}

export interface ResumePass {
  covered: ReadonlyMap<number, boolean>;
  mode: PracticeMode;
  tempoMultiplier: number;
  at: number;
}

export function targetBpm(baseBpm: number, tempoMultiplier: number) {
  return baseBpm * tempoMultiplier;
}

export function forScoreRevision(saved: ResumePractice | undefined, fingerprint: string,
  hashes: Record<string, string[]>, currentHashes: readonly string[]): ResumePractice {
  if (saved?.fingerprint === fingerprint && !saved.nextFingerprint) return saved;
  const state = saved?.fingerprint === fingerprint ? saved : { fingerprint, suggest: saved?.suggest };
  if (saved?.next === undefined) return state;
  const origin = saved.nextFingerprint ?? saved.fingerprint;
  const index = saved.next;
  const verified = origin === fingerprint || (currentHashes[index] !== undefined &&
    currentHashes[index] === hashes[origin]?.[index]);
  return { ...state, next: index, nextFingerprint: verified ? undefined : origin };
}

export function recordResumePass(state: ResumePractice, pass: ResumePass, baseBpms: readonly number[]): ResumePractice {
  if (!pass.covered.size) return state;
  const observations = { ...state.observations };
  const passId = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, "0")).join("");
  for (const [measure, missed] of pass.covered) {
    const speed = targetBpm(baseBpms[measure], pass.tempoMultiplier);
    if (!(speed > 0)) continue;
    const history = observations[measure] ?? [];
    const sameSetting = history.filter(item => item.mode === pass.mode && item.speed === speed);
    // Retain the most recent clean pass even after two new misses at this exact tempo.
    // It also clears older misses at neighboring, comparable tempos.
    const clean = sameSetting.filter(item => !item.missed).at(-1);
    const previous = sameSetting.at(-1);
    observations[measure] = [
      ...history.filter(item => item.mode !== pass.mode || item.speed !== speed),
      ...(missed && clean && clean !== previous ? [clean] : []),
      ...(missed && previous ? [previous] : []),
      { passId, at: pass.at, mode: pass.mode, speed, missed },
    ];
  }
  return { ...state, observations };
}

/** Keep the chosen workspace settings and union independent free-practice evidence. */
export function mergeResumeEvidence(chosen: ResumePractice, other: ResumePractice): ResumePractice {
  if (chosen.fingerprint !== other.fingerprint) return chosen;
  const observations = { ...chosen.observations };
  const dismissedThrough = { ...chosen.dismissedThrough };
  let changed = false;
  for (const [key, at] of Object.entries(other.dismissedThrough ?? {})) {
    const index = Number(key);
    if (at <= (dismissedThrough[index] ?? -1)) continue;
    dismissedThrough[index] = at;
    changed = true;
  }
  for (const [key, items] of Object.entries(other.observations ?? {})) {
    const index = Number(key);
    const history = observations[index] ?? [];
    const id = (item: ResumeObservation) => item.passId ?? JSON.stringify([item.at, item.mode, item.speed, item.missed]);
    const seen = new Set(history.map(id));
    const added = items.filter(item => !seen.has(id(item)));
    if (added.length) {
      observations[index] = [...history, ...added].sort((a, b) => a.at - b.at);
      changed = true;
    }
  }
  return changed ? { ...chosen, observations, dismissedThrough } : chosen;
}

export function guidedObservations(events: readonly PracticeEvent[], fingerprint: string) {
  const result: Record<number, ResumeObservation[]> = {};
  const seen = new Set<string>();
  for (const event of events) {
    if (event.scoreFingerprint !== fingerprint || !event.coveredMeasureBpms || seen.has(event.eventId)) continue;
    seen.add(event.eventId);
    for (const [index, speed] of Object.entries(event.coveredMeasureBpms)) {
      const measure = Number(index);
      (result[measure] ??= []).push({ at: event.timestampMs, mode: event.practiceMode, speed,
        missed: (event.measureFaultCounts[measure]?.missed ?? 0) > 0 });
    }
  }
  return result;
}

export function resumeTarget(state: ResumePractice, mode: PracticeMode, tempoMultiplier: number, count: number,
  baseBpms: readonly number[], guided: Record<number, ResumeObservation[]> = {}) {
  const valid = (m: number | undefined): m is number => m !== undefined && Number.isInteger(m) && m >= 0 && m < count;
  if (valid(state.next) && !state.nextFingerprint) return { measure: state.next, reason: "chosen" } as const;
  let best: { measure: number; at: number } | undefined;
  if (state.suggest) {
    for (const key of new Set([...Object.keys(state.observations ?? {}), ...Object.keys(guided)])) {
      const measure = Number(key);
      if (!valid(measure)) continue;
      const speed = targetBpm(baseBpms[measure], tempoMultiplier);
      const cutoff = state.dismissedThrough?.[measure] ?? -1;
      const history = [...(state.observations?.[measure] ?? []), ...(guided[measure] ?? [])]
        .filter(item => item.mode === mode && item.at > cutoff).sort((a, b) => b.at - a.at);
      const eligible = history.filter(item => comparableSpeed(item.speed, speed));
      const latest = eligible[0];
      if (!latest?.missed) continue;
      const prior = eligible.slice(1).find(item => comparableSpeed(item.speed, latest.speed));
      if (!prior?.missed) continue;
      // Check the actual performance tempos before presenting older misses at a new UI tempo.
      if (history.some(item => !item.missed && (
        (item.at >= latest.at && comparableSpeed(item.speed, latest.speed)) ||
        (item.at >= prior.at && comparableSpeed(item.speed, prior.speed))
      ))) continue;
      if (!best || latest.at > best.at || (latest.at === best.at && measure < best.measure)) {
        best = { measure, at: latest.at };
      }
    }
  }
  if (best) return { measure: Math.max(0, best.measure - 1), reason: "missed", trouble: best.measure, at: best.at } as const;
  if (valid(state.last)) return { measure: state.last, reason: "last" } as const;
  return null;
}
