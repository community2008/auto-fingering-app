package com.sunstrikes.autofingering.mujoco

import kotlin.math.abs
import kotlin.math.sqrt

/**
 * Small f64 vector helpers shared by the IK controller and planner.  They replace the numpy
 * operations in the Python implementation (all vectors here are length 28 = one hand's DOFs).
 */

internal const val NJ: Int = 28
internal const val NQ_HAND: Int = 28
internal const val JAC_DIM: Int = 3 * NJ

internal fun lin(a: DoubleArray, ka: Double, b: DoubleArray, kb: Double): DoubleArray {
    val out = DoubleArray(a.size)
    for (i in a.indices) out[i] = ka * a[i] + kb * b[i]
    return out
}

internal fun add(a: DoubleArray, b: DoubleArray): DoubleArray = lin(a, 1.0, b, 1.0)
internal fun sub(a: DoubleArray, b: DoubleArray): DoubleArray = lin(a, 1.0, b, -1.0)
internal fun scaled(a: DoubleArray, k: Double): DoubleArray = lin(a, k, a, 0.0)

internal fun norm(a: DoubleArray): Double {
    var s = 0.0
    for (v in a) s += v * v
    return sqrt(s)
}

internal fun norm2(a: DoubleArray): Double = norm(a)

/** dst += k * src (dst and src must have the same length). */
internal fun axpy(dst: DoubleArray, src: DoubleArray, k: Double) {
    for (i in dst.indices) dst[i] += k * src[i]
}

internal fun clamp(v: Double, lo: Double, hi: Double): Double = if (v < lo) lo else if (v > hi) hi else v

internal fun clipTo(a: DoubleArray, lo: DoubleArray, hi: DoubleArray): DoubleArray {
    val out = DoubleArray(a.size)
    for (i in a.indices) out[i] = clamp(a[i], lo[i], hi[i])
    return out
}

internal fun clipToInPlace(a: DoubleArray, lo: DoubleArray, hi: DoubleArray) {
    for (i in a.indices) a[i] = clamp(a[i], lo[i], hi[i])
}

/** numpy.sign for the scalar element-wise usage in the planner. */
internal fun signOf(v: Double): Double = if (v > 0.0) 1.0 else if (v < 0.0) -1.0 else 0.0

/** Finger -> DOF indices (inclusive range) in the canonical 28-DOF layout. */
internal fun fingerSlice(finger: Int): IntRange {
    if (finger == 1) return 8..11
    val b = 12 + (finger - 2) * 4
    return b until (b + 4)
}

internal fun copyRange(a: DoubleArray, r: IntRange): DoubleArray {
    val out = DoubleArray(r.last - r.first + 1)
    for ((k, i) in r.withIndex()) out[k] = a[i]
    return out
}

internal fun assignRange(dst: DoubleArray, r: IntRange, src: DoubleArray) {
    for ((k, i) in r.withIndex()) dst[i] = src[k]
}

internal fun maxAbsInRange(a: DoubleArray, r: IntRange): Double {
    var m = 0.0
    for (i in r) m = maxOf(m, abs(a[i]))
    return m
}

internal fun maxAbs(a: DoubleArray): Double {
    var m = 0.0
    for (v in a) m = maxOf(m, abs(v))
    return m
}

internal fun clampScalarArray(a: DoubleArray, lo: Double, hi: Double): DoubleArray {
    val out = DoubleArray(a.size)
    for (i in a.indices) out[i] = clamp(a[i], lo, hi)
    return out
}

/** Number of distinct (finger, midi) pitches; helper for the planner's min-semitone checks. */
internal fun minSemitoneDistance(a: List<Pair<Int, Int>>, b: List<Pair<Int, Int>>): Int {
    var best = Int.MAX_VALUE
    for ((_, ma) in a) for ((_, mb) in b) {
        val d = abs(ma - mb)
        if (d < best) best = d
    }
    return if (best == Int.MAX_VALUE) 0 else best
}

internal fun fingerSet(notes: List<Pair<Int, Int>>): Set<Int> = notes.map { it.first }.toSet()
internal fun midiSet(notes: List<Pair<Int, Int>>): Set<Int> = notes.map { it.second }.toSet()

// ------------------------------------------------------------------------------------------
// Dense 28x28 Hessian / J^T W J helpers used by HandIKSolver.
// ------------------------------------------------------------------------------------------

/** h += scale * v v^T (symmetric dense 28x28 row-major). */
internal fun addOuterToHessian(h: DoubleArray, scale: Double, v: DoubleArray) {
    for (i in 0 until NJ) {
        val vi = v[i] * scale
        if (vi == 0.0) continue
        val row = i * NJ
        for (j in 0 until NJ) h[row + j] += vi * v[j]
    }
}

/** h += J^T diag(w) J (full symmetric), J is 3 rows x 28 cols row-major. */
internal fun addJtWJ(h: DoubleArray, j: DoubleArray, w0: Double, w1: Double, w2: Double) {
    for (i in 0 until NJ) {
        val j0 = j[i]
        val j1 = j[NJ + i]
        val j2 = j[2 * NJ + i]
        if (j0 == 0.0 && j1 == 0.0 && j2 == 0.0) continue
        val row = i * NJ
        for (k in 0 until NJ) {
            h[row + k] += w0 * j0 * j[k] + w1 * j1 * j[NJ + k] + w2 * j2 * j[2 * NJ + k]
        }
    }
}

/** g += J^T diag(w) err. */
internal fun addJtWErr(g: DoubleArray, j: DoubleArray, w0: Double, w1: Double, w2: Double, err: DoubleArray) {
    val e0 = w0 * err[0]
    val e1 = w1 * err[1]
    val e2 = w2 * err[2]
    for (k in 0 until NJ) g[k] += j[k] * e0 + j[NJ + k] * e1 + j[2 * NJ + k] * e2
}

/** Adds `scale * Jz^T Jz` and `scale * Jz^T * (z - target)` for the z-row of a Jacobian. */
internal fun addJzTerms(h: DoubleArray, g: DoubleArray, j: DoubleArray, scale: Double, zMinusTarget: Double) {
    val off = 2 * NJ
    for (i in 0 until NJ) {
        val ji = j[off + i]
        if (ji == 0.0) continue
        g[i] += scale * ji * zMinusTarget
        val si = scale * ji
        val row = i * NJ
        for (k in 0 until NJ) h[row + k] += si * j[off + k]
    }
}

/** Jn = nvec @ (Ja - Jb) where J* are 3x28 row-major. */
internal fun combineJRow(nvec: DoubleArray, ja: DoubleArray, jb: DoubleArray): DoubleArray {
    val out = DoubleArray(NJ)
    for (i in 0 until NJ) {
        out[i] = nvec[0] * (ja[i] - jb[i]) + nvec[1] * (ja[NJ + i] - jb[NJ + i]) +
            nvec[2] * (ja[2 * NJ + i] - jb[2 * NJ + i])
    }
    return out
}

/** Dense matrix-vector product H x for a 28x28 row-major matrix. */
internal fun matVec(h: DoubleArray, x: DoubleArray, out: DoubleArray) {
    for (i in 0 until NJ) {
        var s = 0.0
        val row = i * NJ
        for (j in 0 until NJ) s += h[row + j] * x[j]
        out[i] = s
    }
}
