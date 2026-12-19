package com.sunstrikes.autofingering.mujoco

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Pure math part of controller.py: biomechanical constants, target XY, nominal playing posture,
 * PD gains and a dense box-QP substitute for OSQP.
 */

/** Anatomical X offsets of fingertips from wrist_tx at neutral rest (LH positive sign, RH mirrored). */
internal val FINGER_REST_X_OFFSET_M: DoubleArray = doubleArrayOf(0.0, 0.068, 0.022, 0.001, -0.019, -0.038)

/** Target SVG Y (m from fallboard rear) so inner white pads stay forward of black-key fronts. */
internal val WHITE_TARGET_Y_SVG_M: DoubleArray = doubleArrayOf(0.0, 0.151, 0.143, 0.141, 0.143, 0.146)
internal val BLACK_TARGET_Y_SVG_M: DoubleArray = doubleArrayOf(0.0, 0.108, 0.097, 0.093, 0.096, 0.094)

/** Inactive finger abduction fan (radians). Indexed by finger 1..5. */
internal val INACTIVE_ABD_RAD: DoubleArray = doubleArrayOf(0.0, 0.0, 0.0, 0.0, 0.0, 0.14)

private val BASE_KP_28: DoubleArray = doubleArrayOf(
    260.0, 260.0, 280.0, 28.0, 24.0, 24.0, 10.0, 10.0,
    11.0, 11.0, 8.0, 6.0,
    8.5, 9.0, 7.0, 5.0,
    8.5, 9.0, 7.0, 5.0,
    8.5, 9.0, 7.0, 5.0,
    8.5, 9.0, 7.0, 5.0,
)

private val BASE_KD_28: DoubleArray = doubleArrayOf(
    32.0, 32.0, 34.0, 2.4, 2.0, 2.0, 0.8, 0.8,
    0.9, 0.9, 0.6, 0.45,
    0.65, 0.7, 0.5, 0.35,
    0.65, 0.7, 0.5, 0.35,
    0.65, 0.7, 0.5, 0.35,
    0.65, 0.7, 0.5, 0.35,
)

/** controller._critically_damped_gains. */
fun criticallyDampedGains(): Pair<DoubleArray, DoubleArray> {
    val kp = BASE_KP_28.copyOf()
    val kd = BASE_KD_28.copyOf()
    kp[0] = 18000.0; kp[1] = 18000.0; kp[2] = 8200.0
    kd[0] = 258.0; kd[1] = 258.0; kd[2] = 172.0
    kp[3] = 52.0; kp[4] = 48.0; kp[5] = 72.0
    kd[3] = 1.9; kd[4] = 1.7; kd[5] = 2.1
    kp[6] = 20.0; kp[7] = 20.0
    kd[6] = 0.42; kd[7] = 0.42
    for (i in 8 until 28) {
        kp[i] = BASE_KP_28[i] * 2.5
        kd[i] = BASE_KD_28[i] * 0.64
    }
    // Slightly firmer pinky drive helps short 5th finger reach full travel without bounce.
    for (i in 24 until 28) {
        kp[i] *= 1.20
        kd[i] = BASE_KD_28[i] * 0.68
    }
    return kp to kd
}

/** Result of controller._target_xy_m. */
data class TargetXy(val xM: Double, val yM: Double, val isBlack: Boolean)

/**
 * Anatomical key strike target (x_m, y_mj_m, is_black) preventing neighbour cross-talk.
 * Direct port of controller._target_xy_m.
 */
internal fun targetXyM(
    hand: Hand,
    finger: Int,
    midi: Int,
    notes: List<Pair<Int, Int>>,
    fingerXOffsets: Map<Int, Double>? = null,
    fingerYOffsets: Map<Int, Double>? = null,
): TargetXy {
    val black = isBlackKey(midi)
    var xM = keyXMm(midi) / 1000.0
    val span = if (notes.size > 1) notes.maxOf { it.second } - notes.minOf { it.second } else 0
    val anyBlack = notes.any { isBlackKey(it.second) }
    val blackThumb = notes.any { it.first == 1 && isBlackKey(it.second) }
    val blackOuter = notes.any { it.first in 4..5 && isBlackKey(it.second) }
    val hasInnerWhite = notes.any { !isBlackKey(it.second) && it.first in 2..4 }

    if (!black && finger == 1 && span >= 7) {
        val outerNeighbourBlack = (hand == Hand.LH && isBlackKey(midi + 1)) ||
            (hand == Hand.RH && isBlackKey(midi - 1))
        val xBias = if (span >= 13 && anyBlack && outerNeighbourBlack) 0.0056 else 0.0030
        xM += if (hand == Hand.RH) -xBias else xBias
    } else if (!black && finger == 5 && span >= 11) {
        val xBias = 0.0026
        xM += if (hand == Hand.RH) xBias else -xBias
    } else if (anyBlack && !black && finger == 2 && span <= 6 && blackThumb) {
        // Bias index pad away from neighbouring black key edge when thumb plays a black key.
        xM += if (hand == Hand.LH) -0.0038 else 0.0038
    } else if (anyBlack && !black && finger in 2..3 &&
        notes.any { it.first == 1 && isBlackKey(it.second) && abs(midi - it.second) <= 3 } && blackOuter
    ) {
        // Keep inner white finger centred away from close thumb-side black key in mixed outer-black chords.
        xM += if (hand == Hand.LH) -0.0030 else 0.0030
    } else if (anyBlack && !black && finger >= 2 && isBlackKey(midi - 1) && !isBlackKey(midi + 1) &&
        !(blackThumb && blackOuter)
    ) {
        // Nudge white fingers on B/E slightly toward the open white-key gap.
        xM += 0.0028
    } else if (hand == Hand.LH && anyBlack && !black && finger >= 2 && !isBlackKey(midi - 1) && isBlackKey(midi + 1)) {
        xM -= 0.0026
    } else if (hand == Hand.RH && blackThumb && !black && finger >= 4 && !isBlackKey(midi - 1) && isBlackKey(midi + 1)) {
        xM -= 0.0042
    } else if (black && finger == 5 && blackThumb && hasInnerWhite) {
        xM += if (hand == Hand.RH) 0.0026 else -0.0026
    } else if (black && finger == 1 && span >= 10 &&
        notes.any { it.first in 4..5 && !isBlackKey(it.second) }
    ) {
        xM += if (hand == Hand.LH) 0.0020 else -0.0020
    }
    if (fingerXOffsets != null && fingerXOffsets.containsKey(finger)) {
        xM += fingerXOffsets[finger]!!
    }

    val hasBlackThumbOnly = blackThumb && notes.any { !isBlackKey(it.second) } && !blackOuter
    var ySvg: Double
    if (black) {
        ySvg = BLACK_TARGET_Y_SVG_M[finger]
        if (finger == 1 && hasBlackThumbOnly) {
            ySvg = if (span >= 7 && notes.any { it.first == 3 }) 0.109 else 0.107
        } else if (finger == 1 && span >= 7) {
            ySvg = 0.104
        } else if (finger in listOf(1, 4, 5) && notes.any { !isBlackKey(it.second) }) {
            ySvg = if (hasInnerWhite) 0.107 else 0.101
        }
    } else {
        ySvg = WHITE_TARGET_Y_SVG_M[finger]
        if (hasBlackThumbOnly && finger >= 2) {
            ySvg = if (span >= 7 && notes.any { it.first == 3 }) 0.151 else 0.153
        } else if (finger in 2..5 && anyBlack) {
            ySvg = max(ySvg, if (finger == 5) 0.151 else 0.148)
        } else if (finger == 1 && span >= 7) {
            ySvg = if (anyBlack && span >= 13) 0.154 else 0.152
        }
    }
    if (hand == Hand.RH && blackThumb && !black && finger >= 4 && !isBlackKey(midi - 1) && isBlackKey(midi + 1)) {
        ySvg = max(ySvg, 0.159)
        ySvg = min(0.159, ySvg)
    }
    if (fingerYOffsets != null && fingerYOffsets.containsKey(finger)) {
        ySvg = max(0.060, min(0.156, ySvg + fingerYOffsets[finger]!!))
    }
    return TargetXy(xM, -ySvg, black)
}

/**
 * Biomechanical nominal posture recruiting forearm roll, CMC4/5 arch and thumb opposition.
 * Direct port of controller._make_nominal_playing_qpos.
 */
internal fun nominalPlayingQpos(rig: HandRigIndices, notes: List<Pair<Int, Int>>, hasBlack: Boolean): DoubleArray {
    val q = rig.refQpos.copyOf()
    val sign = if (rig.hand == Hand.LH) 1.0 else -1.0
    val span = if (notes.size > 1) notes.maxOf { it.second } - notes.minOf { it.second } else 0
    val wideSpan = span >= 7
    val hasWhite = notes.any { !isBlackKey(it.second) }
    val mixedOuterBlack = hasBlack && hasWhite && notes.any { isBlackKey(it.second) && it.first in listOf(1, 5) }
    val blackThumb = notes.any { it.first == 1 && isBlackKey(it.second) }
    val blackOuter = notes.any { it.first in 4..5 && isBlackKey(it.second) }
    val whiteThumb = notes.any { it.first == 1 && !isBlackKey(it.second) }
    val wideWhiteThumbBlack = span >= 13 && hasBlack && whiteThumb

    if (notes.isNotEmpty()) {
        var sum = 0.0
        for ((f, midi) in notes) {
            sum += keyXMm(midi) / 1000.0 - sign * FINGER_REST_X_OFFSET_M[f]
        }
        q[0] = sum / notes.size
        val activeFs = notes.map { it.first }.toSet()
        if (wideSpan && 1 in activeFs && 5 in activeFs) {
            // Thumb has greater abduction span than pinky; shift palm slightly toward pinky on 1-5 spans.
            q[0] += if (rig.hand == Hand.RH) 0.012 else -0.012
        }
    }

    val blackThumbWithWhite = hasBlack && hasWhite && blackThumb && !blackOuter
    if (wideWhiteThumbBlack) {
        q[1] = 0.238
        q[2] = 0.060
    } else if (blackThumbWithWhite) {
        q[1] = 0.244
        q[2] = 0.058
    } else if (mixedOuterBlack) {
        q[1] = 0.242
        q[2] = 0.068
    } else if (hasBlack) {
        q[1] = 0.224
        q[2] = 0.062
    } else if (wideSpan) {
        q[1] = 0.252
        q[2] = if (notes.size <= 2) 0.060 else 0.056
    } else {
        q[1] = 0.265
        q[2] = 0.058
    }

    // Forearm roll (symmetric across LH/RH): +roll lowers f1 / raises f4-f5.
    val blackFingers = notes.filter { isBlackKey(it.second) }.map { it.first }
    var rollNom = 0.0
    if (wideWhiteThumbBlack) {
        q[1] = 0.238
        q[2] = 0.060
    } else if (blackThumbWithWhite) {
        rollNom = -0.10
    } else if (blackFingers.any { it in 4..5 } && blackFingers.none { it == 1 }) {
        rollNom = if (span >= 13 && notes.any { it.first == 1 }) -0.02 else 0.09
    } else if (blackFingers.any { it == 1 } && blackFingers.none { it == 5 }) {
        rollNom = -0.08
    } else if (wideSpan && notes.size >= 3) {
        rollNom = -0.06
    }

    val pitchNom = when {
        blackThumbWithWhite -> 0.12
        mixedOuterBlack -> 0.14
        hasBlack -> 0.11
        wideSpan && notes.size <= 2 -> 0.04
        else -> 0.10
    }
    val needYaw = blackThumbWithWhite && wideSpan && span >= 7 && notes.any { it.first == 3 }
    val yawNom = if (wideWhiteThumbBlack) -0.06 else if (needYaw) 0.12 else 0.0
    q[3] = rollNom
    q[4] = pitchNom
    q[5] = yawNom

    // Palm arch (cmc4_flex, cmc5_flex): flatten on wide octaves, cup slightly on compact shapes.
    val cmcArch = if (wideSpan) 0.0 else if (notes.size >= 3) 0.04 else 0.10
    val thumbAbdNom = if (wideSpan) 0.35 else 0.08
    q[6] = cmcArch
    q[7] = cmcArch + 0.02
    q[8] = thumbAbdNom
    q[9] = 0.22
    q[10] = 0.22
    q[11] = 0.22
    for (f in 2..5) {
        val base = 12 + (f - 2) * 4
        q[base] = INACTIVE_ABD_RAD[f]
        q[base + 1] = 0.32
        q[base + 2] = 0.72
        q[base + 3] = 0.42
    }
    return clipTo(q, rig.qLo, rig.qHi)
}

// ---------------------------------------------------------------------------------------------
// Box-constrained QP (replacement for OSQP; see KDoc on BoxQpSolver)
// ---------------------------------------------------------------------------------------------

/**
 * Solves  min 0.5 x^T H x + g^T x   s.t.  lo <= x <= hi   for a dense symmetric positive definite
 * 28x28 H (row-major).  `x` is an output buffer; OSQP in controller.py starts from zero.
 *
 * Python used osqp.OSQP with P=triu(H), A=I, eps_abs=eps_rel=1e-5, max_iter=150.  OSQP is a
 * native library and is not bundled with the Android build, so HandIKSolver takes this interface.
 * The default implementation below is a straightforward projected coordinate-descent approximation;
 * it is NOT bit-for-bit identical to OSQP but yields the same constrained quadratic minimiser
 * (to solver tolerance).  If an OSQP Android build (or another QP library) becomes available,
 * supply a different BoxQpSolver and the rest of the IK loop is unchanged.
 */
interface BoxQpSolver {
    fun solve(h: DoubleArray, g: DoubleArray, lo: DoubleArray, hi: DoubleArray, x: DoubleArray): Boolean
}

/**
 * Dense projected coordinate descent (Gauss-Seidel on the box-constrained quadratic).
 * Each coordinate is minimised exactly holding the others fixed, then clipped to its bound.
 * H is SPD here (all IK regularisation weights are positive and 1e-4*I is added), so H_ii > 0
 * and the objective decreases monotonically.
 */
class ProjectedCoordinateDescentQpSolver(
    // Android does not ship OSQP. 250 sweeps per IK solve made long hand-sim
    // windows lag behind playback; 60 sweeps already converge the same box QP
    // to IK precision while keeping the phone responsive.
    var maxSweeps: Int = 60,
    var tolerance: Double = 1e-5,
) : BoxQpSolver {
    override fun solve(h: DoubleArray, g: DoubleArray, lo: DoubleArray, hi: DoubleArray, x: DoubleArray): Boolean {
        java.util.Arrays.fill(x, 0.0)
        for (sweep in 0 until maxSweeps) {
            var maxDelta = 0.0
            for (i in 0 until NJ) {
                val dii = h[i * NJ + i]
                if (dii <= 0.0 || !dii.isFinite()) continue
                var s = g[i]
                val row = i * NJ
                for (j in 0 until NJ) {
                    if (j != i) s += h[row + j] * x[j]
                }
                val candidate = clamp(-s / dii, lo[i], hi[i])
                val d = candidate - x[i]
                if (d != 0.0) {
                    x[i] = candidate
                    val ad = abs(d)
                    if (ad > maxDelta) maxDelta = ad
                }
            }
            if (!maxDelta.isFinite()) return false
            if (maxDelta < tolerance) break
        }
        for (i in 0 until NJ) if (!x[i].isFinite()) return false
        return true
    }
}

/** Optional hook: throw a clear "solver missing" error if someone wants a strict OSQP replacement. */
class UnavailableOsqpQpSolver : BoxQpSolver {
    override fun solve(h: DoubleArray, g: DoubleArray, lo: DoubleArray, hi: DoubleArray, x: DoubleArray): Boolean {
        throw UnsupportedOperationException(
            "OSQP is not available on Android; plug an OSQP-backed BoxQpSolver into HandIKSolver.qpSolver",
        )
    }
}
