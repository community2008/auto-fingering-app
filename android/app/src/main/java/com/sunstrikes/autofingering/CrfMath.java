package com.sunstrikes.autofingering;

/**
 * Exact FP64 forward-backward over the 2nd-order (25 trigram states) CRF,
 * ported from python/fingering_v2/crf.py (crf_125_marginals_np /
 * crf_125_transition_matrices_np / _to_pmi_matrix).
 */
public final class CrfMath {
    private CrfMath() {}

    private static double logSumExp(double[] v, int off, int len) {
        double m = -Double.MAX_VALUE;
        for (int i = 0; i < len; i++) m = Math.max(m, v[off + i]);
        double s = 0;
        for (int i = 0; i < len; i++) s += Math.exp(v[off + i] - m);
        return m + Math.log(s);
    }

    /**
     * Marginals in sorted-note order.
     *
     * @param logits n x 125 (indexed [t][a*25 + b*5 + c] = (f_{t-2}, f_{t-1}, f_t))
     * @param anchors per sorted note, 0 or 1..5
     * @return float[n][5] log-probabilities
     */
    public static float[][] crf125Marginals(double[][] logits, int[] anchors) {
        int n = logits.length;
        if (n == 0) return new float[0][5];
        double pen = Math.log(Math.max(1e-12, 1e-4));
        double[][] scores = new double[n][125];
        for (int t = 0; t < n; t++) {
            double mx = -Double.MAX_VALUE;
            for (int j = 0; j < 125; j++) mx = Math.max(mx, logits[t][j]);
            for (int j = 0; j < 125; j++) scores[t][j] = logits[t][j] - mx;
            if (anchors != null && t < anchors.length) {
                int a = anchors[t];
                if (a >= 1 && a <= 5) {
                    for (int f1 = 0; f1 < 5; f1++) {
                        for (int f2 = 0; f2 < 5; f2++) {
                            for (int f = 0; f < 5; f++) {
                                if (f != a - 1) scores[t][f1 * 25 + f2 * 5 + f] += pen;
                            }
                        }
                    }
                }
            }
        }
        // alpha[t][b*5 + c]
        double[][] alpha = new double[n][25];
        double[] tmp = new double[5];
        for (int b = 0; b < 5; b++) {
            for (int c = 0; c < 5; c++) {
                for (int a = 0; a < 5; a++) tmp[a] = scores[0][a * 25 + b * 5 + c];
                alpha[0][b * 5 + c] = logSumExp(tmp, 0, 5);
            }
        }
        double amax = -Double.MAX_VALUE;
        for (int j = 0; j < 25; j++) amax = Math.max(amax, alpha[0][j]);
        for (int j = 0; j < 25; j++) alpha[0][j] -= amax;
        for (int t = 1; t < n; t++) {
            for (int b = 0; b < 5; b++) {
                for (int c = 0; c < 5; c++) {
                    for (int a = 0; a < 5; a++) {
                        // cand = alpha[t-1, :, :, None] + scores[t] broadcasts alpha[a, b]
                        // against scores[t][a, b, c]; reduce over a.
                        tmp[a] = alpha[t - 1][a * 5 + b] + scores[t][a * 25 + b * 5 + c];
                    }
                    alpha[t][b * 5 + c] = logSumExp(tmp, 0, 5);
                }
            }
            double mx = -Double.MAX_VALUE;
            for (int j = 0; j < 25; j++) mx = Math.max(mx, alpha[t][j]);
            for (int j = 0; j < 25; j++) alpha[t][j] -= mx;
        }
        // beta[t][a*5 + b] = logsumexp over c of (scores[t+1][a,b,c] + beta[t+1][b,c])
        double[][] beta = new double[n][25];
        for (int t = n - 2; t >= 0; t--) {
            for (int a = 0; a < 5; a++) {
                for (int b = 0; b < 5; b++) {
                    for (int c = 0; c < 5; c++) {
                        tmp[c] = scores[t + 1][a * 25 + b * 5 + c] + beta[t + 1][b * 5 + c];
                    }
                    beta[t][a * 5 + b] = logSumExp(tmp, 0, 5);
                }
            }
            double mx = -Double.MAX_VALUE;
            for (int j = 0; j < 25; j++) mx = Math.max(mx, beta[t][j]);
            for (int j = 0; j < 25; j++) beta[t][j] -= mx;
        }
        float[][] out = new float[n][5];
        for (int t = 0; t < n; t++) {
            double[] joint = new double[25];
            for (int j = 0; j < 25; j++) joint[j] = alpha[t][j] + beta[t][j];
            double lse = logSumExp(joint, 0, 25);
            for (int j = 0; j < 25; j++) joint[j] -= lse;
            double[] ub = new double[5];
            for (int b = 0; b < 5; b++) {
                double[] acc = new double[5];
                for (int a = 0; a < 5; a++) acc[a] = joint[a * 5 + b];
                ub[b] = logSumExp(acc, 0, 5);
            }
            double ulse = logSumExp(ub, 0, 5);
            for (int b = 0; b < 5; b++) out[t][b] = (float) (ub[b] - ulse);
        }
        return out;
    }

    /** Centered (max(0,N-1), 25) transition potentials marginalized over f_{t-2}. */
    public static double[][] crf125TransitionMatrices(double[][] logits) {
        int n = logits.length;
        if (n <= 1) return new double[0][25];
        double[][] tr = new double[n - 1][25];
        for (int t = 0; t < n - 1; t++) {
            double[] row = tr[t];
            for (int b = 0; b < 5; b++) {
                for (int c = 0; c < 5; c++) {
                    double acc = 0;
                    for (int a = 0; a < 5; a++) acc += logits[t + 1][a * 25 + b * 5 + c];
                    row[b * 5 + c] = acc / 5.0;
                }
            }
            double mean = 0;
            for (int j = 0; j < 25; j++) mean += row[j];
            mean /= 25.0;
            for (int j = 0; j < 25; j++) row[j] -= mean;
        }
        return tr;
    }

    /** Doubly-center a 5x5 matrix to extract pure pairwise synergy (source: _to_pmi_matrix). */
    public static double[] toPmi(float[] mat25, int offset) {
        double[] m = new double[25];
        double[] rowMean = new double[5];
        for (int r = 0; r < 5; r++) {
            double s = 0;
            for (int c = 0; c < 5; c++) s += mat25[offset + r * 5 + c];
            rowMean[r] = s / 5.0;
        }
        for (int r = 0; r < 5; r++) {
            for (int c = 0; c < 5; c++) m[r * 5 + c] = mat25[offset + r * 5 + c] - rowMean[r];
        }
        double[] colMean = new double[5];
        for (int c = 0; c < 5; c++) {
            double s = 0;
            for (int r = 0; r < 5; r++) s += m[r * 5 + c];
            colMean[c] = s / 5.0;
        }
        for (int r = 0; r < 5; r++) {
            for (int c = 0; c < 5; c++) m[r * 5 + c] -= colMean[c];
        }
        return m;
    }
}
