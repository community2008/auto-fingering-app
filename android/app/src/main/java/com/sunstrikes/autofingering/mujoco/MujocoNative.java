package com.sunstrikes.autofingering.mujoco;

import android.content.Context;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;

/**
 * JNI bridge to the NDK-built libmujoco.so (arm64-v8a).
 *
 * This is the first step of the Android MuJoCo port: load the real MJCF model
 * shipped in assets/mujoco/piano_hands_m.xml through mj_loadXML and run a
 * forward pass. The controller/planner/validator port builds on this bridge.
 */
public final class MujocoNative {
    private static final String TAG = "MujocoNative";
    private static boolean libsLoaded = false;

    private MujocoNative() {}

    public static void ensureLoaded() {
        ensureLibs();
    }

    private static synchronized void ensureLibs() {
        if (libsLoaded) return;
        System.loadLibrary("mujoco");
        System.loadLibrary("afmujoco");
        libsLoaded = true;
    }

    private static native String nativeProbe(String xmlPath);

    // Retained model/data JNI surface used by the Kotlin MuJoCo port.
    public static native long nativeLoadModel(String xmlPath);
    public static native long nativeMakeData(long model);
    public static native void nativeDeleteModel(long model);
    public static native void nativeDeleteData(long data);
    public static native int[] nativeModelDims(long model);
    public static native double nativeGetTimestep(long model);
    public static native void nativeSetTimestep(long model, double dt);
    public static native void nativeQpos0(long model, double[] out);
    public static native int nativeName2Id(long model, int objType, String name);
    public static native String nativeId2Name(long model, int objType, int id);
    public static native int nativeJointQposAdr(long model, int jointId);
    public static native int nativeJointDofAdr(long model, int jointId);
    public static native void nativeJointRange(long model, int jointId, double[] out);
    public static native void nativeResetData(long model, long data);
    public static native void nativeForward(long model, long data);
    public static native void nativeKinematics(long model, long data);
    public static native void nativeComPos(long model, long data);
    public static native void nativeStepRetained(long model, long data);
    public static native int nativeNcon(long data);
    public static native void nativeContact(long data, int index, double[] out3);
    public static native void nativeContactForce(long model, long data, int index, double[] out6);
    public static native void nativeJacSite(long model, long data, int siteId, double[] outJacp);
    public static native double nativeGetQpos(long data, int index);
    public static native void nativeSetQpos(long data, int index, double value);
    public static native double nativeGetQvel(long data, int index);
    public static native void nativeSetQvel(long data, int index, double value);
    public static native double nativeGetQfrcBias(long data, int index);
    public static native double nativeGetCtrl(long data, int index);
    public static native void nativeSetCtrl(long data, int index, double value);
    public static native void nativeCopyQpos(long model, long data, double[] out);
    public static native void nativeSetQposAll(long model, long data, double[] in);
    public static native void nativeCopyQvel(long model, long data, double[] out);
    public static native void nativeSetQvelAll(long model, long data, double[] in);
    public static native void nativeSiteXpos(long data, int siteId, double[] out3);
    public static native void nativeGeomXpos(long data, int geomId, double[] out3);

    /** Copy asset to app files (mj_loadXML needs a real path) and probe it. */
    public static String probe(Context context) {
        try {
            ensureLibs();
            File dir = new File(context.getFilesDir(), "mujoco");
            if (!dir.exists() && !dir.mkdirs()) return "ERROR: cannot create " + dir;
            File xml = new File(dir, "piano_hands_m.xml");
            try (InputStream in = context.getAssets().open("mujoco/piano_hands_m.xml");
                 FileOutputStream out = new FileOutputStream(xml)) {
                byte[] buf = new byte[1 << 16];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            }
            return nativeProbe(xml.getAbsolutePath());
        } catch (Throwable t) {
            Log.e(TAG, "MuJoCo probe failed", t);
            return "ERROR: " + t.getClass().getSimpleName() + ": " + t.getMessage();
        }
    }
}
