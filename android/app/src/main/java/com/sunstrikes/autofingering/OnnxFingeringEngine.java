package com.sunstrikes.autofingering;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.nio.FloatBuffer;
import java.nio.LongBuffer;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * On-device ONNX Runtime backend for the auto-fingering v2.9 ensemble.
 *
 * Mirrors server/fingering_service.py::predict_hand (minus refiners / AR models,
 * which the v2.9 manifest does not use):
 *   1. encode features (FingeringFeatureEncoder)            – Python features.py
 *   2. run every exported ONNX model (TTA already baked in) – assets/models/fingering-v2
 *   3. weight / temperature average into 125-dim CRF logits + 25-dim pair matrices
 *   4. exact 2nd-order CRF forward-backward + PMI centering  – CrfMath
 *   5. emit the same JSON shape as the local FastAPI service
 */
public final class OnnxFingeringEngine {
    public interface ModelSource {
        String[] list() throws IOException;
        byte[] read(String name) throws IOException;
    }

    private static final class Model {
        String file;
        double weight;
        double temperature;
        int outDim;
        OrtSession session;
        Set<String> inputs;
    }

    private final OrtEnvironment env;
    private final List<Model> models = new ArrayList<>();
    private final Map<String, Double> structuredWeights = new HashMap<>();
    private String version = "v2.9";
    private double weightSum = 0.0;
    private boolean closed = false;

    private OnnxFingeringEngine(OrtEnvironment env) {
        this.env = env;
    }

    public synchronized boolean isReady() {
        return !closed && !models.isEmpty();
    }

    public String version() {
        return version;
    }

    public double structuredWeight(String key, double fallback) {
        Double v = structuredWeights.get(key);
        return v == null ? fallback : v;
    }

    /** Loads manifest.json + every ONNX model referenced by it. Blocking; call off the UI thread. */
    public static OnnxFingeringEngine load(ModelSource source) throws Exception {
        OnnxFingeringEngine engine = new OnnxFingeringEngine(OrtEnvironment.getEnvironment());
        String manifestText = new String(source.read("manifest.json"), java.nio.charset.StandardCharsets.UTF_8);
        JSONObject manifest = new JSONObject(manifestText);
        engine.version = manifest.optString("version", "v2.9");
        JSONObject sw = manifest.optJSONObject("structured_weights");
        if (sw != null) {
            java.util.Iterator<String> it = sw.keys();
            while (it.hasNext()) {
                String k = it.next();
                engine.structuredWeights.put(k, sw.optDouble(k, 0.0));
            }
        }
        JSONArray arr = manifest.getJSONArray("models");
        Set<String> available = new HashSet<>();
        for (String name : source.list()) available.add(name);

        OrtSession.SessionOptions opts = new OrtSession.SessionOptions();
        opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT);
        opts.setIntraOpNumThreads(Math.max(2, Math.min(4, Runtime.getRuntime().availableProcessors())));
        opts.setInterOpNumThreads(1);

        for (int i = 0; i < arr.length(); i++) {
            JSONObject m = arr.getJSONObject(i);
            String file = m.getString("file");
            if (!available.contains(file)) {
                throw new IOException("Missing ONNX model in assets: " + file);
            }
            byte[] bytes = source.read(file);
            Model model = new Model();
            model.file = file;
            model.weight = m.optDouble("weight", 1.0);
            model.temperature = Math.max(1e-6, m.optDouble("temperature", 1.0));
            model.outDim = m.optInt("out_dim", 125);
            model.session = engine.env.createSession(bytes, opts);
            model.inputs = model.session.getInputNames();
            engine.models.add(model);
            engine.weightSum += model.weight;
        }
        if (engine.models.isEmpty()) throw new IOException("No ONNX models found in manifest");
        return engine;
    }

    public synchronized void close() {
        if (closed) return;
        closed = true;
        for (Model m : models) {
            try {
                m.session.close();
            } catch (Exception ignored) {
            }
        }
        models.clear();
    }

    // ------------------------------------------------------------------
    // JSON entry point (same body as POST /predict of the FastAPI service)
    // ------------------------------------------------------------------

    /**
     * Request: {"hands":[{"hand":"RH","sec":0.00104,"notes":[[tick,dur,midi],...],
     *                    "anchors":[...],"other_hand_notes":[[...],...]}]}
     * Response: {"hands":{...},"structured_weights":{...},"engine":"onnx-native",...}
     */
    public String predictJson(String requestJson) throws Exception {
        long t0 = System.nanoTime();
        JSONObject req = new JSONObject(requestJson);
        JSONArray hands = req.getJSONArray("hands");
        StringBuilder out = new StringBuilder(1 << 16);
        out.append("{\"hands\":{");
        for (int h = 0; h < hands.length(); h++) {
            JSONObject handReq = hands.getJSONObject(h);
            String hand = handReq.getString("hand");
            double sec = handReq.getDouble("sec");
            JSONArray notesArr = handReq.getJSONArray("notes");
            double[][] notes = new double[notesArr.length()][3];
            for (int i = 0; i < notes.length; i++) {
                JSONArray row = notesArr.getJSONArray(i);
                notes[i][0] = row.getDouble(0);
                notes[i][1] = row.getDouble(1);
                notes[i][2] = row.getDouble(2);
            }
            double[] anchors = null;
            JSONArray ancArr = handReq.optJSONArray("anchors");
            if (ancArr != null) {
                anchors = new double[ancArr.length()];
                for (int i = 0; i < anchors.length; i++) anchors[i] = ancArr.getDouble(i);
            }
            double[][] other = null;
            JSONArray otherArr = handReq.optJSONArray("other_hand_notes");
            if (otherArr != null) {
                other = new double[otherArr.length()][3];
                for (int i = 0; i < other.length; i++) {
                    JSONArray row = otherArr.getJSONArray(i);
                    other[i][0] = row.getDouble(0);
                    other[i][1] = row.getDouble(1);
                    other[i][2] = row.getDouble(2);
                }
            }
            if (h > 0) out.append(',');
            out.append('"').append(hand).append("\":");
            out.append(predictHand(hand, sec, notes, anchors, other));
        }
        out.append("},\"structured_weights\":{");
        String[] keys = {"unary", "transition", "intraChord", "chordTuple", "ergonomic"};
        for (int i = 0; i < keys.length; i++) {
            if (i > 0) out.append(',');
            out.append('"').append(keys[i]).append("\":").append(structuredWeight(keys[i], 0.0));
        }
        out.append("},\"engine\":\"onnx-native\",\"version\":\"").append(version).append("\",\"inference_ms\":");
        out.append(Math.round((System.nanoTime() - t0) / 1e4) / 100.0);
        out.append('}');
        return out.toString();
    }

    /** Predict one hand; returns {"unary":..,"marg_log_probs":..,"voice_pairs":..,"intra_pairs":..}. */
    public String predictHand(String hand, double sec, double[][] notes, double[] anchors, double[][] other) throws Exception {
        if (notes == null || notes.length == 0) {
            return "{\"unary\":[],\"marg_log_probs\":[],\"voice_pairs\":[],\"intra_pairs\":[]}";
        }
        FingeringFeatureEncoder.Encoded enc = FingeringFeatureEncoder.encode(hand, sec, notes, other);
        final int n = enc.n;
        final int[] order = enc.order;
        final int[] invOrder = enc.invOrder;
        final int P = enc.voiceU.length;
        final int Q = enc.intraU.length;

        int[] anc = null;
        if (anchors != null && anchors.length == n) {
            anc = new int[n];
            for (int i = 0; i < n; i++) anc[i] = (int) anchors[order[i]];
        }

        // Build shared input tensors.
        float[] xFlat = new float[n * FingeringFeatureEncoder.F_DIM];
        float[] posFlat = new float[n];
        float[] tFlat = new float[n];
        float[] durFlat = new float[n];
        long[] midiFlat = new long[n];
        long[] sliceFlat = new long[n];
        long[] vuFlat = new long[P], vvFlat = new long[P];
        long[] iuFlat = new long[Q], ivFlat = new long[Q];
        for (int i = 0; i < n; i++) {
            System.arraycopy(enc.x[i], 0, xFlat, i * FingeringFeatureEncoder.F_DIM, FingeringFeatureEncoder.F_DIM);
            posFlat[i] = (float) enc.pos[i];
            tFlat[i] = enc.tSec[i];
            durFlat[i] = enc.durSec[i];
            midiFlat[i] = enc.midis[i];
            sliceFlat[i] = enc.sliceIds[i];
        }
        for (int i = 0; i < P; i++) {
            vuFlat[i] = enc.voiceU[i];
            vvFlat[i] = enc.voiceV[i];
        }
        for (int i = 0; i < Q; i++) {
            iuFlat[i] = enc.intraU[i];
            ivFlat[i] = enc.intraV[i];
        }

        Map<String, OnnxTensor> baseFeed = new HashMap<>();
        OnnxTensor tx = OnnxTensor.createTensor(env, FloatBuffer.wrap(xFlat), new long[]{1, n, FingeringFeatureEncoder.F_DIM});
        OnnxTensor tpos = OnnxTensor.createTensor(env, FloatBuffer.wrap(posFlat), new long[]{1, n});
        OnnxTensor tmid = OnnxTensor.createTensor(env, LongBuffer.wrap(midiFlat), new long[]{1, n});
        OnnxTensor tt = OnnxTensor.createTensor(env, FloatBuffer.wrap(tFlat), new long[]{1, n});
        OnnxTensor tdur = OnnxTensor.createTensor(env, FloatBuffer.wrap(durFlat), new long[]{1, n});
        OnnxTensor tslice = OnnxTensor.createTensor(env, LongBuffer.wrap(sliceFlat), new long[]{1, n});
        OnnxTensor tvu = OnnxTensor.createTensor(env, LongBuffer.wrap(vuFlat), new long[]{P});
        OnnxTensor tvv = OnnxTensor.createTensor(env, LongBuffer.wrap(vvFlat), new long[]{P});
        OnnxTensor tiu = OnnxTensor.createTensor(env, LongBuffer.wrap(iuFlat), new long[]{Q});
        OnnxTensor tiv = OnnxTensor.createTensor(env, LongBuffer.wrap(ivFlat), new long[]{Q});
        baseFeed.put("x", tx);
        baseFeed.put("pos", tpos);
        baseFeed.put("midis", tmid);
        baseFeed.put("t_sec", tt);
        baseFeed.put("dur_sec", tdur);
        baseFeed.put("slice_ids", tslice);
        baseFeed.put("voice_u", tvu);
        baseFeed.put("voice_v", tvv);
        baseFeed.put("intra_u", tiu);
        baseFeed.put("intra_v", tiv);

        double[][] lgTotal = null;
        double[][] vpTotal = new double[P][25];
        double[][] ipTotal = new double[Q][25];
        int outDim = 125;
        try {
            for (Model model : models) {
                Map<String, OnnxTensor> feed = new HashMap<>();
                for (Map.Entry<String, OnnxTensor> en : baseFeed.entrySet()) {
                    if (model.inputs.contains(en.getKey())) feed.put(en.getKey(), en.getValue());
                }
                try (OrtSession.Result result = model.session.run(feed)) {
                    float[] lg = readFloats(result.get(0));
                    int C = model.outDim;
                    if (lgTotal == null) {
                        outDim = C;
                        lgTotal = new double[n][C];
                    }
                    double wn = model.weight / weightSum;
                    double scale = wn / model.temperature;
                    for (int i = 0; i < n; i++) {
                        for (int c = 0; c < outDim && c < C; c++) {
                            lgTotal[i][c] += lg[i * C + c] * scale;
                        }
                    }
                    if (P > 0 && result.size() > 1) {
                        float[] vp = readFloats(result.get(1));
                        for (int p = 0; p < P; p++) {
                            double[] pmi = CrfMath.toPmi(vp, p * 25);
                            for (int c = 0; c < 25; c++) vpTotal[p][c] += pmi[c] * scale;
                        }
                    }
                    if (Q > 0 && result.size() > 2) {
                        float[] ip = readFloats(result.get(2));
                        for (int q = 0; q < Q; q++) {
                            double[] pmi = CrfMath.toPmi(ip, q * 25);
                            for (int c = 0; c < 25; c++) ipTotal[q][c] += pmi[c] * scale;
                        }
                    }
                }
            }
        } finally {
            for (OnnxTensor t : baseFeed.values()) {
                try {
                    t.close();
                } catch (Exception ignored) {
                }
            }
        }
        if (lgTotal == null) throw new IllegalStateException("ONNX engine has no models");

        // CRF marginals (sorted order) then map to original order.
        float[][] margSorted = CrfMath.crf125Marginals(lgTotal, anc);
        float[][] margOrig = new float[n][5];
        for (int i = 0; i < n; i++) margOrig[i] = margSorted[invOrder[i]];

        // Transition potentials are PMI-centred like the FastAPI service
        // (crf_tr_pmi = _to_pmi_matrix(crf_125_transition_matrices_np(...))).
        double[][] tr = CrfMath.crf125TransitionMatrices(lgTotal);
        Map<Long, double[]> trByEdge = new HashMap<>();
        for (int t = 0; t < n - 1; t++) {
            float[] trF = toFloats(tr[t]);
            trByEdge.put(edgeKey(order[t], order[t + 1]), CrfMath.toPmi(trF, 0));
        }

        StringBuilder sb = new StringBuilder(1 << 15);
        sb.append("{\"unary\":");
        appendMatrix(sb, margOrig, 5);
        sb.append(",\"marg_log_probs\":");
        appendMatrix(sb, margOrig, 5);
        sb.append(",\"voice_pairs\":[");
        Set<Long> seen = new HashSet<>();
        boolean firstPair = true;
        for (int p = 0; p < P; p++) {
            int uo = order[enc.voiceU[p]], vo = order[enc.voiceV[p]];
            long key = edgeKey(uo, vo);
            double[] mat = vpTotal[p];
            double[] edge = trByEdge.get(key);
            double[] outMat = mat;
            if (edge != null) {
                outMat = new double[25];
                for (int c = 0; c < 25; c++) outMat[c] = 0.5 * mat[c] + 0.5 * edge[c];
            }
            if (!firstPair) sb.append(',');
            firstPair = false;
            appendPair(sb, uo, vo, outMat);
            seen.add(key);
        }
        for (int t = 0; t < n - 1; t++) {
            int uo = order[t], vo = order[t + 1];
            long key = edgeKey(uo, vo);
            if (seen.contains(key)) continue;
            if (!firstPair) sb.append(',');
            firstPair = false;
            appendPair(sb, uo, vo, trByEdge.get(key));
        }
        sb.append("],\"intra_pairs\":[");
        for (int q = 0; q < Q; q++) {
            if (q > 0) sb.append(',');
            appendPair(sb, order[enc.intraU[q]], order[enc.intraV[q]], ipTotal[q]);
        }
        sb.append("]}");
        return sb.toString();
    }

    private static float[] toFloats(double[] v) {
        float[] o = new float[v.length];
        for (int i = 0; i < v.length; i++) o[i] = (float) v[i];
        return o;
    }

    private static long edgeKey(int u, int v) {
        return (((long) u) << 32) | (v & 0xffffffffL);
    }

    private static float[] readFloats(ai.onnxruntime.OnnxValue value) {
        FloatBuffer buf = ((OnnxTensor) value).getFloatBuffer();
        float[] out = new float[buf.remaining()];
        buf.get(out);
        return out;
    }

    private static void appendMatrix(StringBuilder sb, float[][] mat, int cols) {
        sb.append('[');
        for (int i = 0; i < mat.length; i++) {
            if (i > 0) sb.append(',');
            sb.append('[');
            for (int c = 0; c < cols; c++) {
                if (c > 0) sb.append(',');
                appendNumber(sb, round(mat[i][c], 1e5));
            }
            sb.append(']');
        }
        sb.append(']');
    }

    private static void appendPair(StringBuilder sb, int u, int v, double[] mat) {
        sb.append('[').append(u).append(',').append(v).append(",[");
        for (int c = 0; c < mat.length; c++) {
            if (c > 0) sb.append(',');
            appendNumber(sb, round(mat[c], 1e4));
        }
        sb.append("]]");
    }

    private static double round(double v, double factor) {
        return Math.round(v * factor) / factor;
    }

    private static void appendNumber(StringBuilder sb, double v) {
        if (v == Math.rint(v) && Math.abs(v) < 1e15) {
            sb.append((long) v).append(".0");
        } else {
            sb.append(v);
        }
    }

    /** Load models from a plain directory (desktop / JVM tests). */
    public static ModelSource directorySource(final java.io.File dir) {
        return new ModelSource() {
            @Override
            public String[] list() {
                String[] names = dir.list();
                return names == null ? new String[0] : names;
            }

            @Override
            public byte[] read(String name) throws IOException {
                return java.nio.file.Files.readAllBytes(new java.io.File(dir, name).toPath());
            }
        };
    }
}
