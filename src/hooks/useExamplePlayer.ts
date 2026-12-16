import { useCallback, useEffect, useRef, useState } from "react";
import type { PianoAudioEngine } from "../audio/pianoAudio";
import { parseExampleMusic } from "../explain/exampleMusic";

/**
 * Plays a short "对比听一听" example through the shared piano audio engine.
 * Only one example plays at a time; pressing the same one again stops it.
 *
 * `getEngine` is read through a ref so the returned callbacks stay stable even
 * when the host passes an inline arrow. An unstable `stop` used to re-run the
 * unmount cleanup on every render, cancelling the just-scheduled preview.
 */
export function useExamplePlayer(getEngine: () => PianoAudioEngine | null) {
  const [playingKey, setPlayingKey] = useState<string | null>(null);
  const activeKeyRef = useRef<string | null>(null);
  const tokenRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const getEngineRef = useRef(getEngine);
  getEngineRef.current = getEngine;

  const stop = useCallback((silence = true) => {
    tokenRef.current += 1;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (silence && activeKeyRef.current !== null) {
      getEngineRef.current()?.stopAll();
    }
    activeKeyRef.current = null;
    setPlayingKey(null);
  }, []);

  const play = useCallback(
    (key: string, music: string) => {
      if (activeKeyRef.current === key) {
        stop(true);
        return;
      }
      const engine = getEngineRef.current();
      if (!engine) return;
      stop(true);
      const token = tokenRef.current;
      const parsed = parseExampleMusic(music);
      if (parsed.events.length === 0) return;
      activeKeyRef.current = key;
      setPlayingKey(key);
      void engine
        .prepare()
        .then(() => {
          if (tokenRef.current !== token || activeKeyRef.current !== key) return;
          const ctx = engine.getAudioContext();
          const start = ctx.currentTime + 0.08;
          for (const ev of parsed.events) {
            engine.triggerNote({
              midi: ev.midi,
              time: start + ev.startSec,
              duration: ev.durSec,
              velocity: ev.velocity,
            });
          }
          timerRef.current = window.setTimeout(
            () => {
              if (tokenRef.current !== token) return;
              activeKeyRef.current = null;
              timerRef.current = null;
              setPlayingKey(null);
            },
            (parsed.durationSec + 0.25) * 1000,
          );
        })
        .catch(() => {
          if (tokenRef.current !== token) return;
          activeKeyRef.current = null;
          setPlayingKey(null);
        });
    },
    [stop],
  );

  useEffect(() => {
    return () => {
      tokenRef.current += 1;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      if (activeKeyRef.current !== null) getEngineRef.current()?.stopAll();
      activeKeyRef.current = null;
    };
  }, []);

  return { playingKey, play, stop };
}
