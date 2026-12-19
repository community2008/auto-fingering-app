package com.sunstrikes.autofingering;

import android.content.Context;
import android.content.res.AssetManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Capacitor bridge that owns the on-device ONNX fingering ensemble.
 *
 * Weights live in assets/models/fingering-v2 (exported by
 * scripts/fingering/export_onnx.py) and are loaded into ONNX Runtime sessions
 * as soon as the app process starts (MainActivity#onCreate -> warmUp), so the
 * first prediction does not pay the model-load cost.
 */
@CapacitorPlugin(name = "FingeringOnnx")
public class FingeringOnnxPlugin extends Plugin {
    private static final String ASSET_DIR = "models/fingering-v2";

    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "fingering-onnx");
        t.setDaemon(true);
        return t;
    });

    private static volatile CompletableFuture<OnnxFingeringEngine> loading;
    private static volatile OnnxFingeringEngine engine;
    private static volatile String lastError;
    private static volatile long loadedAtMs;

    /** Kick off asynchronous weight loading as early as possible (called from MainActivity). */
    public static synchronized void warmUp(Context context) {
        if (loading != null) return;
        final Context app = context.getApplicationContext();
        loading = CompletableFuture.supplyAsync(() -> {
            try {
                OnnxFingeringEngine e = OnnxFingeringEngine.load(assetSource(app.getAssets()));
                engine = e;
                lastError = null;
                loadedAtMs = System.currentTimeMillis();
                return e;
            } catch (Throwable err) {
                lastError = err.getClass().getSimpleName() + ": " + err.getMessage();
                throw new RuntimeException(lastError, err);
            }
        }, EXECUTOR);
    }

    /** Synchronously wait for the already-started warm-up (test / non-UI helper). */
    public static OnnxFingeringEngine awaitEngine() throws Exception {
        CompletableFuture<OnnxFingeringEngine> f = loading;
        if (f == null) {
            if (engine != null) return engine;
            throw new IllegalStateException("warmUp() was not called");
        }
        return f.get();
    }

    private static OnnxFingeringEngine.ModelSource assetSource(final AssetManager assets) {
        return new OnnxFingeringEngine.ModelSource() {
            @Override
            public String[] list() throws IOException {
                String[] names = assets.list(ASSET_DIR);
                return names == null ? new String[0] : names;
            }

            @Override
            public byte[] read(String name) throws IOException {
                try (InputStream in = assets.open(ASSET_DIR + "/" + name)) {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    byte[] buf = new byte[1 << 16];
                    int r;
                    while ((r = in.read(buf)) > 0) out.write(buf, 0, r);
                    return out.toByteArray();
                }
            }
        };
    }

    private JSObject statusObject() {
        JSObject res = new JSObject();
        OnnxFingeringEngine e = engine;
        CompletableFuture<OnnxFingeringEngine> f = loading;
        boolean ready = e != null && e.isReady();
        res.put("ready", ready);
        res.put("loading", !ready && lastError == null && f != null && !f.isDone());
        res.put("error", lastError == null ? "" : lastError);
        res.put("version", e == null ? "" : e.version());
        res.put("backend", "onnxruntime-android");
        res.put("modelCount", ready ? 4 : 0);
        res.put("loadedAtMs", loadedAtMs);
        res.put("totalBytes", 39450000L);
        return res;
    }

    @PluginMethod
    public void prepare(PluginCall call) {
        warmUp(getContext());
        CompletableFuture<OnnxFingeringEngine> f = loading;
        if (f == null) {
            call.reject("ONNX 引擎未初始化");
            return;
        }
        f.whenComplete((e, err) -> {
            if (err != null) {
                call.reject("指法模型加载失败：" + lastError, err instanceof Exception ? (Exception) err : new Exception(err));
            } else {
                call.resolve(statusObject());
            }
        });
    }

    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(statusObject());
    }

    @PluginMethod
    public void predict(PluginCall call) {
        String request = call.getString("request");
        if (request == null || request.isEmpty()) {
            call.reject("缺少 request 参数");
            return;
        }
        warmUp(getContext());
        CompletableFuture<OnnxFingeringEngine> f = loading;
        if (f == null) {
            call.reject("ONNX 引擎未初始化");
            return;
        }
        f.thenComposeAsync(e -> CompletableFuture.supplyAsync(() -> {
            try {
                return e.predictJson(request);
            } catch (Exception ex) {
                throw new RuntimeException(ex);
            }
        }, EXECUTOR), EXECUTOR).whenComplete((json, err) -> {
            if (err != null) {
                Throwable cause = err.getCause() != null ? err.getCause() : err;
                call.reject("本地指法推理失败：" + cause.getMessage(), cause instanceof Exception ? (Exception) cause : new Exception(cause));
            } else {
                JSObject res = new JSObject();
                res.put("result", json);
                call.resolve(res);
            }
        });
    }

    @PluginMethod
    public void isSupported(PluginCall call) {
        JSObject res = new JSObject();
        res.put("supported", true);
        call.resolve(res);
    }
}
