package com.sunstrikes.autofingering;

import android.content.Context;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.sunstrikes.autofingering.mujoco.HandSimRequest;
import com.sunstrikes.autofingering.mujoco.HandSimResponse;
import com.sunstrikes.autofingering.mujoco.JniMujocoEngine;
import com.sunstrikes.autofingering.mujoco.MuJoCoHandSimulator;
import com.sunstrikes.autofingering.mujoco.MujocoNative;

import java.io.File;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Capacitor bridge for the on-device MuJoCo hand simulator (Kotlin port of
 * services/hand_physics + NDK libmujoco.so).
 */
@CapacitorPlugin(name = "MujocoHandSim")
public class MujocoHandSimPlugin extends Plugin {
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "mujoco-hand-sim");
        t.setDaemon(true);
        return t;
    });
    private static volatile MuJoCoHandSimulator simulator;
    private static volatile String lastError = "";
    private static volatile long loadMs;

    private static synchronized MuJoCoHandSimulator ensureSimulator(Context context) throws Exception {
        if (simulator != null) return simulator;
        long started = System.currentTimeMillis();
        String probe = MujocoNative.probe(context);
        if (!probe.startsWith("OK")) throw new IllegalStateException(probe);
        File xml = new File(new File(context.getFilesDir(), "mujoco"), "piano_hands_m.xml");
        JniMujocoEngine engine = JniMujocoEngine.Companion.load(xml.getAbsolutePath());
        simulator = new MuJoCoHandSimulator(engine);
        loadMs = System.currentTimeMillis() - started;
        lastError = "";
        return simulator;
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject out = new JSObject();
        out.put("ready", simulator != null);
        out.put("loading", false);
        out.put("error", lastError);
        out.put("loadMs", loadMs);
        call.resolve(out);
    }

    @PluginMethod
    public void simulate(PluginCall call) {
        String requestJson = call.getString("request");
        if (requestJson == null || requestJson.isEmpty()) {
            call.reject("request is required");
            return;
        }
        final Context app = getContext().getApplicationContext();
        EXECUTOR.execute(() -> {
            try {
                MuJoCoHandSimulator sim = ensureSimulator(app);
                HandSimRequest request = HandSimRequest.Companion.fromJson(requestJson);
                HandSimResponse response = sim.simulate(request);
                JSObject out = new JSObject();
                out.put("result", response.toJsonString());
                call.resolve(out);
            } catch (Exception t) {
                lastError = t.getClass().getSimpleName() + ": " + t.getMessage();
                call.reject(lastError, t);
            } catch (Throwable t) {
                lastError = t.getClass().getSimpleName() + ": " + t.getMessage();
                call.reject(lastError);
            }
        });
    }
}
