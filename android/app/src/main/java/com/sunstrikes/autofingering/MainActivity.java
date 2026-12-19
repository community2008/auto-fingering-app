package com.sunstrikes.autofingering;

import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.Window;
import android.view.WindowManager;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;
import com.sunstrikes.autofingering.mujoco.MujocoNative;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            android.webkit.WebView.setWebContentsDebuggingEnabled(true);
        }
        registerPlugin(FingeringOnnxPlugin.class);
        registerPlugin(MujocoHandSimPlugin.class);
        registerPlugin(PianoAudioPlugin.class);
        registerPlugin(MidiInputPlugin.class);
        registerPlugin(NativeShellPlugin.class);
        super.onCreate(savedInstanceState);
        // Start loading the bundled ONNX fingering ensemble as soon as the app
        // process starts, before the WebView finishes booting.
        FingeringOnnxPlugin.warmUp(getApplicationContext());
        // Preload the native piano anchors and metronome clicks while the
        // WebView is still booting, so the first tap is ready without WebAudio.
        NativePianoAudio.warmUp(getApplicationContext());
        try {
            android.util.Log.i("MujocoNative", MujocoNative.probe(getApplicationContext()));
        } catch (Throwable t) {
            android.util.Log.e("MujocoNative", "probe failed", t);
        }
        applyFullscreen();
    }

    /**
     * Edge-to-edge / immersive fullscreen setup:
     *  - draw behind the status bar and navigation bar
     *  - transparent system bars
     *  - draw into display cutouts (notch / punch hole)
     *  - hide system bars for a true fullscreen experience (swipe to reveal)
     */
    private void applyFullscreen() {
        Window window = getWindow();
        if (window == null) return;

        // Let the WebView draw behind system bars.
        WindowCompat.setDecorFitsSystemWindows(window, false);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            window.setStatusBarColor(Color.TRANSPARENT);
            window.setNavigationBarColor(Color.TRANSPARENT);
        }

        // Draw content inside the notch / punch-hole area.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            window.setAttributes(lp);
        }

        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(window, window.getDecorView());
        if (controller != null) {
            controller.hide(WindowInsetsCompat.Type.statusBars()
                    | WindowInsetsCompat.Type.navigationBars());
            controller.setSystemBarsBehavior(
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        }
    }
}
