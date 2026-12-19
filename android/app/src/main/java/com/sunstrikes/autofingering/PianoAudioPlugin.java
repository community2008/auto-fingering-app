package com.sunstrikes.autofingering;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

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
        Double atTimeSec = call.getDouble("atTimeSec");
        Double delayMs = call.getDouble("delayMs");
        Double durationMs = call.getDouble("durationMs");
        Integer velocity = call.getInt("velocity");
        double targetTimeSec = atTimeSec != null
                ? atTimeSec
                : audio().getPlaybackTimeSec() + (delayMs == null ? 0.0 : delayMs / 1000.0);
        audio().playNote(
                midi,
                targetTimeSec,
                durationMs == null ? 300.0 : durationMs,
                velocity == null ? 88 : velocity);
        call.resolve();
    }

    /**
     * 一次桥调用接收同一调度 tick 内的全部音符和节拍器点击。高速谱面会在一个
     * look-ahead 批量里送入几十个音，逐音调用会产生大量回调并拖慢 WebView 的
     * 键盘高亮渲染；批处理只保留一次 Capacitor 往返。
     */
    @PluginMethod
    public void scheduleEvents(PluginCall call) {
        NativePianoAudio engine = audio();
        JSONArray notes = call.getArray("notes");
        if (notes != null) {
            for (int i = 0; i < notes.length(); i++) {
                JSONObject note = notes.optJSONObject(i);
                if (note == null) continue;
                int midi = note.optInt("midi", -1);
                if (midi < 0) continue;
                double atTimeSec = note.optDouble("atTimeSec", Double.NaN);
                if (!Double.isFinite(atTimeSec)) {
                    atTimeSec = engine.getPlaybackTimeSec()
                            + note.optDouble("delayMs", 0.0) / 1000.0;
                }
                engine.playNote(
                        midi,
                        atTimeSec,
                        note.optDouble("durationMs", 300.0),
                        note.optInt("velocity", 88));
            }
        }
        JSONArray clicks = call.getArray("clicks");
        if (clicks != null) {
            for (int i = 0; i < clicks.length(); i++) {
                JSONObject click = clicks.optJSONObject(i);
                if (click == null) continue;
                double atTimeSec = click.optDouble("atTimeSec", Double.NaN);
                if (!Double.isFinite(atTimeSec)) {
                    atTimeSec = engine.getPlaybackTimeSec()
                            + click.optDouble("delayMs", 0.0) / 1000.0;
                }
                engine.scheduleClick(
                        atTimeSec,
                        click.optBoolean("accent", false),
                        (float) click.optDouble("volume", 0.7));
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void stopAll(PluginCall call) {
        audio().stopAllNotes();
        call.resolve();
    }

    @PluginMethod
    public void scheduleClick(PluginCall call) {
        Double atTimeSec = call.getDouble("atTimeSec");
        Double delayMs = call.getDouble("delayMs");
        Boolean accent = call.getBoolean("accent");
        Double volume = call.getDouble("volume");
        double targetTimeSec = atTimeSec != null
                ? atTimeSec
                : audio().getPlaybackTimeSec() + (delayMs == null ? 0.0 : delayMs / 1000.0);
        audio().scheduleClick(
                targetTimeSec,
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

    /** 同一个 AudioTrack 播放头时钟；JS 播放引擎用它同步乐谱进度、键盘高亮与事件调度。 */
    @PluginMethod
    public void getPlaybackTime(PluginCall call) {
        NativePianoAudio engine = audio();
        JSObject res = new JSObject();
        res.put("timeSec", engine.getPlaybackTimeSec());
        res.put("sampleRate", engine.getSampleRate());
        call.resolve(res);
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
