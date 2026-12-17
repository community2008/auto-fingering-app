import { useEffect, useRef, useState } from "react";
import type { AnchorOverride, AnchorOverrideMode, Finger, NoteEvent } from "../domain/types";
import { createLocalMidiNoteEvent, QWERTY_TO_MIDI, type MidiInputEvent } from "../midi/webMidi";
import { isNativeApp } from "../platform";

const LOW = 21;
const HIGH = 108;
const MIN_OCTAVE = Math.floor((LOW - QWERTY_TO_MIDI.z) / 12);
const MAX_OCTAVE = Math.ceil((HIGH - QWERTY_TO_MIDI.i) / 12);

export interface TypingRange {
  transpose: number;
  lowMidi: number;
  highMidi: number;
  shift: (direction: -1 | 1) => void;
}

export interface UseStudioKeyboardShortcutsOptions {
  popoverOpen: boolean;
  selectedNote: NoteEvent | null;
  anchors: Record<string, AnchorOverride>;
  handleSetAnchor: (noteUid: string, finger: Finger, mode: AnchorOverrideMode) => void;
  closeAllModals: () => void;
  routeGuidedKeyboardEvent: (e: KeyboardEvent) => boolean;
  triggerCoachAction: () => boolean;
  togglePlayPause: () => void;
  onStep?: (direction: -1 | 1) => void;
  allowOctaveShift?: boolean;
  handleMidiInputEventRef: React.RefObject<(event: MidiInputEvent) => void>;
}

export function useStudioKeyboardShortcuts({
  popoverOpen,
  selectedNote,
  anchors,
  handleSetAnchor,
  closeAllModals,
  routeGuidedKeyboardEvent,
  triggerCoachAction,
  togglePlayPause,
  onStep,
  allowOctaveShift,
  handleMidiInputEventRef,
}: UseStudioKeyboardShortcutsOptions) {
  const nativeApp = isNativeApp();
  const [octave, setOctave] = useState(0);
  const transpose = !nativeApp && allowOctaveShift ? octave * 12 : 0;
  const typingRange: TypingRange | undefined = !nativeApp && allowOctaveShift ? {
    transpose,
    lowMidi: Math.max(LOW, QWERTY_TO_MIDI.z + transpose),
    highMidi: Math.min(HIGH, QWERTY_TO_MIDI.i + transpose),
    shift: direction => setOctave(value => Math.max(MIN_OCTAVE, Math.min(MAX_OCTAVE, value + direction))),
  } : undefined;
  const actions = {
    popoverOpen,
    selectedNote,
    anchors,
    closeAllModals,
    routeGuidedKeyboardEvent,
    triggerCoachAction,
    togglePlayPause,
    onStep,
    transpose,
    typingRange,
    handleSetAnchor,
  };
  const latestRef = useRef(actions);
  latestRef.current = actions;

  useEffect(() => {
    const activeQwertyMidis = new Map<string, number>();

    const onKeyDown = (e: KeyboardEvent) => {
      const { popoverOpen, selectedNote, anchors } = latestRef.current;
      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || targetEl?.isContentEditable) {
        return;
      }
      if (e.defaultPrevented || e.isComposing || targetEl?.closest?.("dialog[open]")) return;
      if (e.key === "Escape") {
        latestRef.current.closeAllModals();
        return;
      }
      if (
        latestRef.current.onStep && !popoverOpen &&
        !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey &&
        (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
        !targetEl?.closest?.('dialog, [role="dialog"], [role="slider"]')
      ) {
        e.preventDefault();
        latestRef.current.onStep(e.key === "ArrowLeft" ? -1 : 1);
        return;
      }
      if (latestRef.current.routeGuidedKeyboardEvent(e)) {
        if (e.code === "Space" || e.key === " ") {
          e.preventDefault();
        }
        return;
      }
      if (
        e.key.toLowerCase() === "g" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.repeat &&
        latestRef.current.triggerCoachAction()
      ) {
        return;
      }
      if ((e.code === "Space" || e.key === " ") && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        if (!e.repeat) {
          latestRef.current.togglePlayPause();
        }
        return;
      }
      if (
        popoverOpen &&
        selectedNote &&
        !selectedNote.isTieStop &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        if (e.key >= "1" && e.key <= "5") {
          const finger = Number(e.key) as Finger;
          const mode = anchors[selectedNote.noteUid]?.mode ?? "phrase";
          latestRef.current.handleSetAnchor(selectedNote.noteUid, finger, mode);
          return;
        }
      }

      if (!nativeApp && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
        const range = latestRef.current.typingRange;
        if (range && !e.shiftKey && !popoverOpen) {
          const lower = e.key === "[" || e.code === "BracketLeft";
          if (lower || e.key === "]" || e.code === "BracketRight") {
            e.preventDefault();
            range.shift(lower ? -1 : 1);
            return;
          }
        }
        const base = QWERTY_TO_MIDI[e.key.toLowerCase()];
        if (base === undefined) return;
        const midi = base + latestRef.current.transpose;
        if (midi < LOW || midi > HIGH) return;
        activeQwertyMidis.set(e.code || e.key.toLowerCase(), midi);
        handleMidiInputEventRef.current(createLocalMidiNoteEvent("qwerty", midi, 96));
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const key = e.code || e.key.toLowerCase();
      const mappedMidi = activeQwertyMidis.get(key);
      if (mappedMidi !== undefined) {
        activeQwertyMidis.delete(key);
        if ([...activeQwertyMidis.values()].includes(mappedMidi)) return;
        handleMidiInputEventRef.current(createLocalMidiNoteEvent("qwerty", mappedMidi, 0));
      }
    };

    const onBlur = () => {
      for (const midi of new Set(activeQwertyMidis.values())) {
        handleMidiInputEventRef.current(createLocalMidiNoteEvent("qwerty", midi, 0));
      }
      activeQwertyMidis.clear();
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [handleMidiInputEventRef]);
  return typingRange;
}
