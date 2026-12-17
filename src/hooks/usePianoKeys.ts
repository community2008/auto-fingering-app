import { useCallback, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type SVGProps } from "react";

interface Callbacks {
  onVirtualNoteOn?: (midi: number, velocity: number) => void;
  onVirtualNoteOff?: (midi: number) => void;
  onAuditionMidi?: (midi: number) => void;
}

function hasHeldPitch(held: Map<number | string, number>, midi: number): boolean {
  for (const value of held.values()) {
    if (value === midi) return true;
  }
  return false;
}

/** One attack per pitch until the last finger on that key lifts. */
export function usePianoKeys(callbacks: Callbacks) {
  const held = useRef(new Map<number | string, number>());
  const timers = useRef(new Map<number, number>());
  const latest = useRef(callbacks);
  latest.current = callbacks;
  const [sounding, setSounding] = useState(() => new Set<number>());
  // Handlers are reused per pitch instead of allocating 88 × 8 closures on
  // every render (the piano re-renders continuously during playback).
  const handlerCache = useRef(new Map<number, SVGProps<SVGGElement>>());
  // Touch input dispatches Pointer Events first and then compatibility mouse
  // events after the finger lifts. Remember the touch so those emulated mouse
  // events do not trigger a second attack on the same key.
  const lastTouchAt = useRef(-Infinity);
  const noteTouch = (event: { pointerType?: string }) => {
    if (event.pointerType === "touch") lastTouchAt.current = Date.now();
  };
  const isEmulatedMouse = (event: ReactMouseEvent) => {
    const caps = (
      event.nativeEvent as MouseEvent & {
        sourceCapabilities?: { firesTouchEvents?: boolean };
      }
    ).sourceCapabilities;
    return Boolean(caps?.firesTouchEvents) || Date.now() - lastTouchAt.current < 800;
  };

  const release = useCallback((id: number | string) => {
    const map = held.current;
    const midi = map.get(id);
    if (midi === undefined) return;
    map.delete(id);
    if (hasHeldPitch(map, midi)) return;
    latest.current.onVirtualNoteOff?.(midi);
    setSounding(new Set(map.values()));
  }, []);

  const press = useCallback((id: number | string, midi: number) => {
    const map = held.current;
    const previous = map.get(id);
    if (previous !== undefined) {
      map.delete(id);
      if (previous !== midi && !hasHeldPitch(map, previous)) {
        latest.current.onVirtualNoteOff?.(previous);
      }
    }
    const alreadyDown = hasHeldPitch(map, midi);
    map.set(id, midi);
    if (alreadyDown) return;
    setSounding(new Set(map.values()));
    latest.current.onVirtualNoteOn?.(midi, 96);
    latest.current.onAuditionMidi?.(midi);
  }, []);

  useLayoutEffect(() => {
    const releaseAll = () => {
      timers.current.forEach(timer => window.clearTimeout(timer));
      timers.current.clear();
      const map = held.current;
      const pitches = new Set(map.values());
      map.clear();
      pitches.forEach(midi => latest.current.onVirtualNoteOff?.(midi));
      if (pitches.size) setSounding(new Set());
    };
    window.addEventListener("blur", releaseAll);
    return () => {
      window.removeEventListener("blur", releaseAll);
      releaseAll();
    };
  }, []);

  const handlers = useCallback(
    (midi: number): SVGProps<SVGGElement> => {
      const cached = handlerCache.current.get(midi);
      if (cached) return cached;
      const next: SVGProps<SVGGElement> = {
        onPointerDown(event) {
          if (event.pointerType === "mouse") return;
          event.preventDefault();
          noteTouch(event);
          event.currentTarget.setPointerCapture?.(event.pointerId);
          press(event.pointerId, midi);
        },
        onPointerUp: event => { noteTouch(event); release(event.pointerId); },
        onPointerCancel: event => { noteTouch(event); release(event.pointerId); },
        onLostPointerCapture: event => { noteTouch(event); release(event.pointerId); },
        onMouseDown: event => { if (event.button === 0 && !isEmulatedMouse(event)) press(`mouse-${midi}`, midi); },
        onMouseUp: () => release(`mouse-${midi}`),
        onMouseLeave: () => release(`mouse-${midi}`),
        onClick(event) {
          // A pointer click has already sounded. Support standalone activation as a short tap.
          if (event.detail !== 0) return;
          const id = -midi;
          window.clearTimeout(timers.current.get(id));
          press(id, midi);
          timers.current.set(id, window.setTimeout(() => {
            timers.current.delete(id);
            release(id);
          }, 180));
        },
      };
      handlerCache.current.set(midi, next);
      return next;
    },
    [press, release],
  );

  return { sounding, handlers };
}
