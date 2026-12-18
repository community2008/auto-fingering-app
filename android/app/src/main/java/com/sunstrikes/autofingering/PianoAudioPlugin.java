package com.sunstrikes.autofingering;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * JS 桥：把应用内所有钢琴音与节拍器提示音交给独立的 Android 原生音频后端。
 * prepare 等待锚点采样与节拍提示音解码完成；playNote 是高频、低开销的调度调用。
 */
@CapacitorPlugin(name = "PianoAudio")
public class PianoAudioPlugin extends Plugin {
    private NativePianoAudio audio() {
        return NativePianoAudio.getInstance(getContext());
    }

    @Override
    public void load() {
        try {
            NativePianoAudio.getInstance(getContext());
        } catch (Throwable ignored) {
            // 若原生 AudioTrack 初始化失败，prepare() 会返回错误并由 JS 回退到 Web 后端。
        }
    }

    @PluginMethod
    public void prepare(PluginCall call) {
        final NativePianoAudio engine;
        try {
            engine = audio();
        } catch (Throwable t) {
            call.reject("原生音频初始化失败：" + t.getMessage(),
                    t instanceof Exception ? (Exception) t : new Exception(t));
            return;
        }
        engine.prepareAsync().whenComplete((ignored, err) -> {
            if (err != null) {
                Throwable cause = err.getCause() != null ? err.getCause() : err;
                call.reject("原生音频加载失败：" + engine.getError(),
                        cause instanceof Exception ? (Exception) cause : new Exception(cause));
                return;
            }
            JSObject res = new JSObject();
            res.put("ready", true);
            res.put("engine", "android-audiotrack-pcm");
            res.put("error", "");
            res.put("sampleCount", engine.getLoadedPianoIds());
            res.put("clickCount", engine.getClickCount());
            call.resolve(res);
        });
    }

    @PluginMethod
    public void playNote(PluginCall call) {
        Integer midi = call.getInt("midi");
        if (midi == null) {
            call.resolve();
            return;
        }
        Double delayMs = call.getDouble("delayMs");
        Double durationMs = call.getDouble("durationMs");
        Integer velocity = call.getInt("velocity");
        audio().playNote(
                midi,
                delayMs == null ? 0.0 : delayMs,
                durationMs == null ? 300.0 : durationMs,
                velocity == null ? 88 : velocity);
        call.resolve();
    }

    @PluginMethod
    public void stopAll(PluginCall call) {
        audio().stopAllNotes();
        call.resolve();
    }

    @PluginMethod
    public void scheduleClick(PluginCall call) {
        Double delayMs = call.getDouble("delayMs");
        Boolean accent = call.getBoolean("accent");
        Double volume = call.getDouble("volume");
        audio().scheduleClick(
                delayMs == null ? 0.0 : delayMs,
                accent != null && accent,
                volume == null ? 0.7f : volume.floatValue());
        call.resolve();
    }

    @PluginMethod
    public void cancelPendingClicks(PluginCall call) {
        audio().cancelPendingClicks();
        call.resolve();
    }

    @PluginMethod
    public void stopClicks(PluginCall call) {
        audio().stopAllClicks();
        call.resolve();
    }

    @PluginMethod
    public void status(PluginCall call) {
        NativePianoAudio engine = audio();
        JSObject res = new JSObject();
        res.put("ready", engine.prepareAsync().isDone() && !engine.prepareAsync().isCompletedExceptionally());
        res.put("engine", "android-audiotrack-pcm");
        res.put("error", engine.getError());
        res.put("sampleCount", engine.getLoadedPianoIds());
        res.put("clickCount", engine.getClickCount());
        call.resolve(res);
    }
}
