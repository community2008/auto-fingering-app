import { createMetronomeAudio } from "./metronome";
import type { MetronomeAudio } from "./metronome";
import { createNativePianoAudioEngine, isNativePianoAudioAvailable } from "./nativePianoAudio";
import {
  createWebPianoAudioEngine,
  DEFAULT_PIANO_TIMBRE,
  type PianoAudioDeps,
  type PianoAudioEngine,
} from "./pianoAudio";

/**
 * 选择并管理音频后端：Android 安装包优先使用独立的原生 AudioTrack PCM 混音后端；
 * 浏览器 / Web 构建使用 Web Audio 后端。原生后端不可用时才自动回退。
 */
export function createPianoAudioEngine(deps?: PianoAudioDeps): PianoAudioEngine {
  const requestedTimbre = deps?.timbre;
  const wantsNative =
    isNativePianoAudioAvailable() &&
    (!requestedTimbre || requestedTimbre === DEFAULT_PIANO_TIMBRE);
  if (!wantsNative) return createWebPianoAudioEngine(deps);

  let nativeActive = true;
  let active: PianoAudioEngine = createNativePianoAudioEngine(deps);
  let metronomeDelegate: MetronomeAudio | null = null;
  let metronomeProxy: MetronomeAudio | null = null;

  const ensureMetronomeDelegate = (): MetronomeAudio => {
    if (!metronomeDelegate) metronomeDelegate = active.createMetronome();
    return metronomeDelegate;
  };

  const getMetronomeProxy = (): MetronomeAudio => {
    if (!metronomeProxy) {
      metronomeProxy = {
        getVolume: () => ensureMetronomeDelegate().getVolume(),
        setVolume: (volume) => ensureMetronomeDelegate().setVolume(volume),
        triggerClick: (params) => ensureMetronomeDelegate().triggerClick(params),
        cancelPending: () => ensureMetronomeDelegate().cancelPending(),
        stopAll: () => ensureMetronomeDelegate().stopAll(),
      };
    }
    return metronomeProxy;
  };

  const switchToWeb = (): void => {
    if (!nativeActive) return;
    const previousVolume = metronomeDelegate?.getVolume();
    try {
      metronomeDelegate?.stopAll();
      active.dispose();
    } catch {
      // 忽略旧后端清理失败
    }
    metronomeDelegate = null;
    active = createWebPianoAudioEngine(deps);
    nativeActive = false;
    if (previousVolume !== undefined) {
      ensureMetronomeDelegate().setVolume(previousVolume);
    }
  };

  return {
    getStatus: () => active.getStatus(),
    getTimbre: () => active.getTimbre(),
    setTimbre(timbre) {
      if (nativeActive && timbre !== DEFAULT_PIANO_TIMBRE) {
        switchToWeb();
      }
      return active.setTimbre(timbre);
    },
    getAudioContext: () => active.getAudioContext(),
    async prepare() {
      if (!nativeActive) return active.prepare();
      try {
        return await active.prepare();
      } catch (error) {
        if (!nativeActive) return active.prepare();
        console.warn("[audio] 原生音频后端不可用，已切换到 Web 音频后备", error);
        switchToWeb();
        return active.prepare();
      }
    },
    triggerNote(params) {
      active.triggerNote(params);
    },
    stopAll() {
      active.stopAll();
    },
    createMetronome() {
      return metronomeProxy ?? getMetronomeProxy();
    },
    dispose() {
      metronomeDelegate?.stopAll();
      metronomeDelegate = null;
      active.dispose();
    },
  };
}

// 保持旧导入路径可用，同时避免各调用方同时维护两套后端选择逻辑。
export { createWebPianoAudioEngine };
export type { PianoAudioDeps, PianoAudioEngine } from "./pianoAudio";
export { createMetronomeAudio };
