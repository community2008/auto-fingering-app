// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useExamplePlayer } from "../src/hooks/useExamplePlayer";
import type { PianoAudioEngine } from "../src/audio/pianoAudio";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
  }
  root = null;
  container?.remove();
  container = null;
});

describe("useExamplePlayer", () => {
  it("keeps a scheduled preview alive across host re-renders with inline getEngine", async () => {
    const triggerNote = vi.fn();
    const stopAll = vi.fn();
    const engine = {
      prepare: () => Promise.resolve("samples" as const),
      getAudioContext: () => ({ currentTime: 1 }) as AudioContext,
      triggerNote,
      stopAll,
    } as unknown as PianoAudioEngine;

    let api: ReturnType<typeof useExamplePlayer> | null = null;
    function Host() {
      // Inline callback, exactly like App's `() => playback.audioEngineRef.current`
      api = useExamplePlayer(() => engine);
      return null;
    }

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(createElement(Host));
    });
    await act(async () => {
      api!.play("card#0", "C4/4 D4/4 E4/4 F4/4");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api!.playingKey).toBe("card#0");
    expect(triggerNote).toHaveBeenCalledTimes(4);
    expect(triggerNote.mock.calls[0][0]).toMatchObject({ midi: 60, velocity: 86 });
    expect(stopAll).not.toHaveBeenCalled();

    // A fresh render used to trip the cleanup effect and silently cancel playback.
    await act(async () => {
      root!.render(createElement(Host));
      await Promise.resolve();
    });
    expect(triggerNote).toHaveBeenCalledTimes(4);
    expect(stopAll).not.toHaveBeenCalled();
    expect(api!.playingKey).toBe("card#0");

    await act(async () => {
      api!.stop(true);
      await Promise.resolve();
    });
    expect(api!.playingKey).toBeNull();
    expect(stopAll).toHaveBeenCalledTimes(1);
  });

  it("pressing the same example again stops it", async () => {
    const triggerNote = vi.fn();
    const stopAll = vi.fn();
    const engine = {
      prepare: () => Promise.resolve("samples" as const),
      getAudioContext: () => ({ currentTime: 1 }) as AudioContext,
      triggerNote,
      stopAll,
    } as unknown as PianoAudioEngine;

    let api: ReturnType<typeof useExamplePlayer> | null = null;
    function Host() {
      api = useExamplePlayer(() => engine);
      return null;
    }

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(Host));
    });
    await act(async () => {
      api!.play("card#0", "C4/4");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(triggerNote).toHaveBeenCalledTimes(1);

    await act(async () => {
      api!.play("card#0", "C4/4");
      await Promise.resolve();
    });
    expect(api!.playingKey).toBeNull();
    expect(stopAll).toHaveBeenCalledTimes(1);
  });
});
