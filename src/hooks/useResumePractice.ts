import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PracticeMode, PracticeStep, ScoreDocument } from "../domain/types";
import { getBpmAtTick } from "../audio/metronome";
import { getScoreIdentity } from "../persistence/fingerprint";
import { checkpointResume } from "../persistence/resumeCheckpoint";
import type { PieceProfile, PracticeEvent } from "../persistence/storagePort";
import { forScoreRevision, guidedObservations, recordResumePass, type ResumePass, type ResumePractice } from "../practice/resumePractice";

interface Cursor {
  steps: PracticeStep[];
  index: number;
  remaining: Set<number>;
  selected: number;
  wholeMeasure: boolean;
  mode: PracticeMode;
  tempoMultiplier: number;
}

export function useResumePractice(score: ScoreDocument | null, nowMs: () => number) {
  const identity = useMemo(() => score ? getScoreIdentity(score) : undefined, [score]);
  const fingerprint = identity?.fingerprint ?? "";
  const measureBpms = useMemo(() => score?.measureTimelines.map(m => getBpmAtTick(score, m.startTick)) ?? [], [score]);
  const [saved, setSaved] = useState<ResumePractice>();
  const latest = useRef<ResumePractice | undefined>(undefined);
  const piece = useRef<PieceProfile | undefined>(undefined);
  const dirty = useRef(false);
  useEffect(() => {
    const checkpoint = () => {
      if (dirty.current && piece.current && latest.current) checkpointResume(piece.current.pieceId, latest.current);
    };
    window.addEventListener("pagehide", checkpoint);
    return () => window.removeEventListener("pagehide", checkpoint);
  }, []);
  const [events, setEvents] = useState<PracticeEvent[]>([]);
  const evidence = useMemo(() => guidedObservations(events, fingerprint), [events, fingerprint]);
  const [started, setStarted] = useState(false);
  const [visit, setVisit] = useState(0);
  const follow = useRef<Cursor | null>(null);
  const armed = useRef<{ measure: number; steps: PracticeStep[] } | null>(null);
  const state = useMemo(() => forScoreRevision(saved, fingerprint, piece.current?.measureHashesByFingerprint ?? {},
    identity?.measureHashes ?? []), [saved, identity, fingerprint]);

  function restore(doc: ScoreDocument, data?: ResumePractice, profile?: PieceProfile, history: PracticeEvent[] = []) {
    const id = getScoreIdentity(doc);
    const restored = forScoreRevision(data, id.fingerprint, profile?.measureHashesByFingerprint ?? {}, id.measureHashes);
    piece.current = profile;
    dirty.current = false;
    latest.current = restored;
    setSaved(restored);
    setEvents(history);
    armed.current = null;
    follow.current = null;
    setStarted(false);
    setVisit(n => n + 1);
  }

  const update = useCallback((change: (current: ResumePractice) => ResumePractice, checkpoint = false) => {
    if (!fingerprint) return;
    const current = latest.current?.fingerprint === fingerprint ? latest.current : state;
    const changed = change(current);
    if (changed === current) return;
    const next = { ...changed, positionUpdatedAt: Math.max(Date.now(), (current.positionUpdatedAt ?? 0) + 1) };
    dirty.current = true;
    latest.current = next;
    if (checkpoint && piece.current) checkpointResume(piece.current.pieceId, next);
    setSaved(next);
  }, [state, fingerprint]);

  function arm(measure: number, steps: PracticeStep[], mode: PracticeMode, tempoMultiplier: number, noteUid?: string) {
    const index = steps.findIndex(step => step.measureIndex === measure &&
      (!noteUid || step.expectedNotes.some(note => note.noteUid === noteUid)));
    armed.current = index < 0 ? null : { measure, steps };
    follow.current = index < 0 ? null : { steps, index, remaining: new Set(steps[index].expectedMidis),
      selected: measure, wholeMeasure: steps[index - 1]?.measureIndex !== measure, mode, tempoMultiplier };
  }

  function onStrike(midi: number, selected: number | null, steps: PracticeStep[], waitingStep: PracticeStep | undefined,
    freeTracking: boolean, mode: PracticeMode, tempoMultiplier: number) {
    const explicit = armed.current?.steps === steps && armed.current.measure === selected &&
      (freeTracking || waitingStep?.measureIndex === selected);
    const consumeStart = explicit || !started;
    let position = explicit ? selected : null;
    armed.current = null;
    setStarted(true);

    let cursor = follow.current;
    if (cursor?.steps !== steps || cursor.mode !== mode || cursor.tempoMultiplier !== tempoMultiplier ||
      (waitingStep ? cursor.index !== waitingStep.stepIndex : !freeTracking || cursor.selected !== selected)) cursor = null;
    if (waitingStep?.expectedMidis.includes(midi)) {
      position = waitingStep.measureIndex;
      const index = waitingStep.stepIndex;
      if (!cursor && steps[index - 1]?.measureIndex !== position) {
        cursor = { steps, index, remaining: new Set(waitingStep.expectedMidis), selected: position, wholeMeasure: true, mode, tempoMultiplier };
      }
    }
    let complete: number | undefined;
    if (cursor && cursor.remaining.delete(midi)) {
      position = steps[cursor.index].measureIndex;
      if (!cursor.remaining.size) {
        const next = steps[++cursor.index];
        if (next?.measureIndex !== position) {
          if (cursor.wholeMeasure) complete = position;
          cursor.wholeMeasure = true;
        }
        if (next) cursor.remaining = new Set(next.expectedMidis);
        else cursor = null;
      }
    } else cursor = null;
    follow.current = cursor;

    update(current => {
      const next = consumeStart && !current.nextFingerprint && current.next === position ? undefined : current.next;
      const last = position ?? current.last;
      if (complete === undefined && current.last === last && current.next === next) return current;
      const observed = complete === undefined ? current : recordResumePass(current, {
        covered: new Map([[complete, false]]), mode, tempoMultiplier, at: nowMs(),
      }, measureBpms);
      return { ...observed, last, next };
    });
  }

  const onPass = (pass: ResumePass) => {
    if (pass.covered.size) update(current => ({ ...recordResumePass(current, pass, measureBpms),
      last: Array.from(pass.covered.keys()).at(-1) }));
  };

  const onGuidedEvent = useCallback((event: PracticeEvent) => {
    setEvents(previous => [...previous, event]);
    const last = Object.keys(event.coveredMeasureBpms ?? {}).at(-1);
    if (last !== undefined) update(current => ({ ...current, last: Number(last) }));
  }, [update]);

  function dismiss(measure: number, lastEvidenceAt: number) {
    update(current => ({ ...current, dismissedThrough: { ...current.dismissedThrough,
      [measure]: Math.max(nowMs(), lastEvidenceAt, current.dismissedThrough?.[measure] ?? 0) } }), true);
  }
  return { state, measureBpms, evidence, started, visit, restore, update, dismiss, arm, onStrike, onPass, onGuidedEvent };
}
