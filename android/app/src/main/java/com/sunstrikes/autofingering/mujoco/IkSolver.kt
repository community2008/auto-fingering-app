package com.sunstrikes.autofingering.mujoco

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Port of controller.HandIKSolver: OSQP damped quadratic-program IK on MuJoCo kinematics.
 *
 * The OSQP solver is replaced by [BoxQpSolver] (default: dense projected coordinate descent, see
 * ControllerMath.kt).  Everything else follows controller.py's solve_ik line-by-line.
 */

data class TargetPack(
    val hover: Map<Int, DoubleArray>,
    val ready: Map<Int, DoubleArray>,
    val contact: Map<Int, DoubleArray>,
    val press: Map<Int, DoubleArray>,
    val hasBlack: Boolean,
)

data class PosturePack(
    val qHover: DoubleArray,
    val qReady: DoubleArray,
    val qContact: DoubleArray,
    val qPress: DoubleArray,
)

data class Posture3(val qHover: DoubleArray, val qReady: DoubleArray, val qPress: DoubleArray)

private data class PostureKey(
    val hand: Hand,
    val notes: List<Pair<Int, Int>>,
    val priorBucket: List<Double>?,
    val weight: Double,
    val xKey: List<Pair<Int, Int>>,
    val yKey: List<Pair<Int, Int>>,
)

internal data class LayerKey(
    val hand: Hand,
    val notes: List<Pair<Int, Int>>,
    val targetZ: Double,
    val targetYBias: Double,
    val isOver: Boolean,
)

class HandIKSolver(val engine: MujocoEngine, val rigIndex: PianoRigIndex) {
    /** Scratch MjData used only for kinematics/Jacobians (controller's self.d_ik). */
    val dIk: MujocoEngine = engine.newData()

    /** Pluggable box-QP solver (OSQP substitute). */
    var qpSolver: BoxQpSolver = ProjectedCoordinateDescentQpSolver()

    private val cache = HashMap<PostureKey, PosturePack>()
    internal val layeredCache = HashMap<LayerKey, PosturePack>()

    private val jacRaw = DoubleArray(3 * engine.nv)

    private fun writeQ(rig: HandRigIndices, q: DoubleArray) {
        for (k in 0 until NJ) dIk.setQpos(rig.qposIdx[k], q[k])
    }

    /** J = jacp[:, rig.dof_idx] for the 3x28 row-major hand Jacobian. */
    private fun extractJac(dofIdx: IntArray): DoubleArray {
        val j = DoubleArray(JAC_DIM)
        val nv = engine.nv
        for (row in 0 until 3) {
            val src = row * nv
            val dst = row * NJ
            for (k in 0 until NJ) j[dst + k] = jacRaw[src + dofIdx[k]]
        }
        return j
    }

    /**
     * OSQP damped quadratic-program IK.  Signature keeps controller.solve_ik's keyword arguments.
     * Returns a fresh length-28 qpos vector.
     */
    fun solveIk(
        hand: Hand,
        notes: List<Pair<Int, Int>>,
        fingerTargets: Map<Int, DoubleArray>,
        qInit: DoubleArray? = null,
        hasBlack: Boolean = false,
        lockWrist: DoubleArray? = null,
        lockWristXyWeight: Double = 80.0,
        lockWristZWeight: Double = 22.0,
        wristPrior: DoubleArray? = null,
        maxIters: Int = 24,
        tipWeights: Map<Int, Double>? = null,
        wristPriorXyWeight: Double = 10.0,
        qAnchor: DoubleArray? = null,
        qAnchorWeights: DoubleArray? = null,
    ): DoubleArray {
        val rig = rigIndex.hand(hand)
        var qNom = nominalPlayingQpos(rig, notes, hasBlack)
        var qCur = clipTo(qInit?.copyOf() ?: qNom.copyOf(), rig.qLo, rig.qHi)

        val span = if (notes.size > 1) notes.maxOf { it.second } - notes.minOf { it.second } else 0
        val wideSpan = span >= 7
        val anyBlackNote = notes.any { isBlackKey(it.second) }
        val anyWhiteNote = notes.any { !isBlackKey(it.second) }
        val blackThumb = notes.any { it.first == 1 && isBlackKey(it.second) }
        val blackOuter = notes.any { it.first in 4..5 && isBlackKey(it.second) }
        val whiteThumb = notes.any { it.first == 1 && !isBlackKey(it.second) }

        val wideWhiteThumbBlack = span >= 13 && hasBlack && whiteThumb
        val bothOuterBlackMixed = notes.size >= 3 && hasBlack && anyWhiteNote && blackThumb && blackOuter
        val wZReg = when {
            notes.size <= 1 -> 110.0
            wideSpan && !hasBlack && notes.size <= 2 -> 120.0
            bothOuterBlackMixed -> 45.0
            hasBlack && anyWhiteNote -> 24.0
            else -> 45.0
        }
        var wReg = DoubleArray(NJ) { 0.008 }
        val wideBlackThumbF3 = span >= 7 && hasBlack && anyWhiteNote && blackThumb &&
            notes.any { it.first == 3 } && !blackOuter
        val shortBlackThumbF2 = span <= 6 && hasBlack && blackThumb &&
            notes.any { it.first in 2..3 && !isBlackKey(it.second) }
        wReg[0] = 0.005
        wReg[1] = if (wideBlackThumbF3) 0.35 else 0.06
        wReg[2] = wZReg
        wReg[3] = when {
            wideWhiteThumbBlack -> 0.85
            wideBlackThumbF3 || shortBlackThumbF2 -> 0.55
            bothOuterBlackMixed -> 0.65
            notes.size >= 4 && hasBlack -> 0.42
            else -> 0.18
        }
        wReg[4] = when {
            bothOuterBlackMixed && notes.size >= 3 -> 0.70
            shortBlackThumbF2 -> 0.85
            wideSpan && !hasBlack && notes.size <= 2 -> 0.95
            else -> 0.08
        }
        wReg[5] = when {
            wideWhiteThumbBlack || (bothOuterBlackMixed && notes.size >= 3) -> 0.65
            wideSpan -> 0.25
            else -> 0.18
        }
        // Free palm arch cupping (cmc4/5) and thumb CMC1 saddle opposition to optimise hand span.
        wReg[6] = 0.015
        wReg[7] = 0.015
        wReg[8] = 0.006
        wReg[9] = 0.012
        for (base in intArrayOf(12, 16, 20, 24)) wReg[base] = 0.025

        if (qAnchor != null) {
            qNom = clipTo(qAnchor.copyOf(), rig.qLo, rig.qHi)
            if (qAnchorWeights != null) wReg = qAnchorWeights.copyOf()
        } else if (lockWrist != null) {
            qNom[0] = lockWrist[0]
            qNom[1] = lockWrist[1]
            qNom[2] = lockWrist[2]
            wReg[0] = lockWristXyWeight
            wReg[1] = lockWristXyWeight
            wReg[2] = lockWristZWeight
        } else if (wristPrior != null) {
            qNom[0] = wristPrior[0]
            qNom[1] = wristPrior[1]
            wReg[0] = wristPriorXyWeight
            wReg[1] = wristPriorXyWeight
            wReg[2] = wZReg
        }

        for (f in 1..5) {
            if (qAnchor == null && !fingerTargets.containsKey(f)) {
                if (f == 1) {
                    if (fingerTargets.containsKey(2) && hasBlack) {
                        qNom[8] = 0.05
                        qNom[9] = -0.32
                        qNom[10] = -0.05
                        qNom[11] = 0.05
                    } else {
                        qNom[8] = -0.24
                        qNom[9] = -0.28
                        qNom[10] = 0.15
                    }
                } else {
                    val base = 12 + (f - 2) * 4
                    wReg[base + 1] = 0.80
                    val tightCurl = hasBlack && notes.none { !isBlackKey(it.second) }
                    val compactWhite = !hasBlack && !wideSpan && notes.size <= 2
                    val wideWhitePair = !hasBlack && wideSpan && notes.size <= 2
                    val pipRest = when {
                        tightCurl -> 1.22
                        compactWhite -> 0.62
                        wideWhitePair -> 0.86
                        else -> 0.52
                    }
                    val dipRest = when {
                        tightCurl -> 0.62
                        compactWhite -> 0.34
                        wideWhitePair -> 0.46
                        else -> 0.28
                    }
                    val mcpNom = when {
                        compactWhite -> -0.50
                        wideWhitePair -> -0.44
                        else -> -0.53
                    }
                    if (f == 5) {
                        val abdF5 = when {
                            4 in fingerTargets && wideSpan -> 0.52
                            4 in fingerTargets -> 0.35
                            else -> INACTIVE_ABD_RAD[f]
                        }
                        qNom[base] = abdF5
                        qNom[base + 1] = mcpNom
                        qNom[base + 2] = pipRest
                        qNom[base + 3] = dipRest
                        if (4 in fingerTargets) wReg[base] = 1.5
                    } else if (f == 4) {
                        val abdF4 = when {
                            3 in fingerTargets && wideSpan -> 0.36
                            3 in fingerTargets -> 0.22
                            wideWhitePair -> 0.05
                            wideSpan -> 0.02
                            else -> INACTIVE_ABD_RAD[f]
                        }
                        qNom[base] = abdF4
                        qNom[base + 1] = mcpNom
                        qNom[base + 2] = pipRest
                        qNom[base + 3] = dipRest
                        if (3 in fingerTargets) wReg[base] = 1.5
                    } else {
                        val abdF23 = if (wideWhitePair && f == 2) -0.04 else INACTIVE_ABD_RAD[f]
                        val pipF23 = when {
                            tightCurl -> 1.24
                            compactWhite -> 0.64
                            wideWhitePair -> 0.88
                            else -> 0.54
                        }
                        qNom[base] = abdF23
                        qNom[base + 1] = mcpNom
                        qNom[base + 2] = pipF23
                        qNom[base + 3] = dipRest
                    }
                }
            }
        }

        dIk.resetData()
        val baseWTip = doubleArrayOf(4200.0, 3200.0, 5200.0)
        val whiteNoteSet = notes.filter { !isBlackKey(it.second) }.map { it.first }.toSet()
        val whiteOuterWithBlackThumb = rig.hand == Hand.LH && span >= 7 && hasBlack && blackThumb &&
            notes.any { it.first >= 4 && !isBlackKey(it.second) }
        val distYLimit = when {
            bothOuterBlackMixed -> -0.146
            wideBlackThumbF3 -> -0.142
            shortBlackThumbF2 || whiteOuterWithBlackThumb -> -0.136
            else -> -0.132
        }

        for (it in 0 until maxIters) {
            writeQ(rig, qCur)
            dIk.kinematics()
            dIk.comPos()

            val h = DoubleArray(NJ * NJ)
            val g = DoubleArray(NJ)
            for (i in 0 until NJ) {
                h[i * NJ + i] = wReg[i]
                g[i] = wReg[i] * (qCur[i] - qNom[i])
            }
            // Keep wrist elevated comfortably above keybed edge (>= 42 mm) so chords/jumps never drop the palm.
            if (qCur[2] < 0.042) {
                val wZf = if (qCur[2] < 0.036) 16000.0 else 8000.0
                h[2 * NJ + 2] += wZf
                g[2] += wZf * (qCur[2] - 0.044)
            }
            // Keep wrist pitch within natural biomechanical limits so inactive fingers never dip into keys.
            val minPitch = if (shortBlackThumbF2) 0.02 else -0.12
            if (qCur[4] > 0.45 || qCur[4] < minPitch) {
                val pitchClamped = min(0.45, max(minPitch, qCur[4]))
                val wPf = if (shortBlackThumbF2) 12000.0 else 2400.0
                h[4 * NJ + 4] += wPf
                g[4] += wPf * (qCur[4] - pitchClamped)
            }
            var maxErr = 0.0
            var clearErr = 0.0

            val tipPts = ArrayList<DoubleArray>(5)
            for (f in 1..5) {
                val sid = rig.tipSiteIds[f - 1]
                val pCur = dIk.siteXpos(sid)
                tipPts.add(pCur)
                dIk.jacSite(sid, jacRaw)
                var j = extractJac(rig.dofIdx)

                val target = fingerTargets[f]
                if (target != null) {
                    val scale = tipWeights?.get(f) ?: 1.0
                    val w0 = baseWTip[0] * scale
                    val w1 = baseWTip[1] * scale
                    val w2 = baseWTip[2] * scale
                    val err = sub(pCur, target)
                    maxErr = max(maxErr, norm(err))
                    addJtWJ(h, j, w0, w1, w2)
                    addJtWErr(g, j, w0, w1, w2, err)

                    // Keep white-key distal joint lifted clear of neighbouring black keys when near black Y zone.
                    if (f in whiteNoteSet && f >= 2 && (hasBlack || notes.size >= 3)) {
                        val dsid = rig.distalSiteIds[f - 1]
                        val dCur = dIk.siteXpos(dsid)
                        if (dCur[1] > distYLimit) {
                            val minDistalZ = if (target[2] < 0.010) {
                                when {
                                    bothOuterBlackMixed -> 0.0175
                                    shortBlackThumbF2 || whiteOuterWithBlackThumb -> 0.013
                                    else -> 0.016
                                }
                            } else 0.026
                            if (dCur[2] < minDistalZ) {
                                dIk.jacSite(dsid, jacRaw)
                                j = extractJac(rig.dofIdx)
                                addJzTerms(h, g, j, 3600.0, dCur[2] - (minDistalZ + 0.002))
                            }
                        }
                    } else if (f == 1 && hasBlack) {
                        val dsid = rig.distalSiteIds[0]
                        val dCur = dIk.siteXpos(dsid)
                        if (f !in whiteNoteSet && span >= 10 &&
                            fingerTargets.keys.any { ff -> ff in 4..5 && ff in whiteNoteSet } &&
                            dCur[1] > -0.132 && target[2] < 0.010
                        ) {
                            val minTDz = 0.0155
                            if (dCur[2] < minTDz) {
                                dIk.jacSite(dsid, jacRaw)
                                j = extractJac(rig.dofIdx)
                                addJzTerms(h, g, j, 3600.0, dCur[2] - (minTDz + 0.002))
                            }
                        } else if (f in whiteNoteSet && span >= 12 && target[2] < 0.010) {
                            val minTwDz = 0.0085
                            if (dCur[2] < minTwDz) {
                                dIk.jacSite(dsid, jacRaw)
                                j = extractJac(rig.dofIdx)
                                addJzTerms(h, g, j, 3600.0, dCur[2] - (minTwDz + 0.002))
                            }
                        }
                    }
                } else {
                    // Suspended inactive finger: raise BOTH tip and distal joint safely clear above black keys.
                    val minTipZ = 0.032
                    if (pCur[2] < minTipZ) {
                        clearErr = max(clearErr, minTipZ - pCur[2])
                        addJzTerms(h, g, j, 3200.0, pCur[2] - (minTipZ + 0.003))
                    }
                    val dsid = rig.distalSiteIds[f - 1]
                    val dCur = dIk.siteXpos(dsid)
                    val minDistZ = 0.030
                    if (dCur[2] < minDistZ) {
                        clearErr = max(clearErr, minDistZ - dCur[2])
                        dIk.jacSite(dsid, jacRaw)
                        j = extractJac(rig.dofIdx)
                        addJzTerms(h, g, j, 3200.0, dCur[2] - (minDistZ + 0.003))
                    }
                }
            }

            // Inter-finger proximity repulsion preventing adjacent phalanx collisions (< 18 mm centre distance).
            for (fa in 1..4) {
                val fb = fa + 1
                val diff = sub(tipPts[fa - 1], tipPts[fb - 1])
                val dist = norm(diff)
                if (dist < 0.018 && dist > 1e-6) {
                    val nvec = scaled(diff, 1.0 / dist)
                    val pen = 0.018 - dist
                    dIk.jacSite(rig.tipSiteIds[fa - 1], jacRaw)
                    val ja = extractJac(rig.dofIdx)
                    dIk.jacSite(rig.tipSiteIds[fb - 1], jacRaw)
                    val jb = extractJac(rig.dofIdx)
                    val jn = combineJRow(nvec, ja, jb)
                    addOuterToHessian(h, 1800.0, jn)
                    for (i in 0 until NJ) g[i] += -1800.0 * pen * jn[i]
                }
            }

            if (maxErr < 0.00025 && clearErr < 0.002 && it >= 5) break

            for (i in 0 until NJ) h[i * NJ + i] += 1e-4
            val lBound = DoubleArray(NJ) { max(-0.25, rig.qLo[it] - qCur[it]) }
            val uBound = DoubleArray(NJ) { min(0.25, rig.qHi[it] - qCur[it]) }
            val dq = DoubleArray(NJ)
            val ok = qpSolver.solve(h, g, lBound, uBound, dq)
            if (!ok) break
            for (i in 0 until NJ) qCur[i] = clamp(qCur[i] + dq[i], rig.qLo[i], rig.qHi[i])
            if (norm(dq) < 2e-4 && clearErr < 0.002) break
        }
        return qCur
    }

    /** Build (hover, ready, contact, press) 3D fingertip targets for active notes. */
    fun buildTargets(
        hand: Hand,
        notes: List<Pair<Int, Int>>,
        fingerXOffsets: Map<Int, Double>? = null,
        fingerYOffsets: Map<Int, Double>? = null,
    ): TargetPack {
        val hasBlack = notes.any { isBlackKey(it.second) }
        val hoverTgts = HashMap<Int, DoubleArray>()
        val readyTgts = HashMap<Int, DoubleArray>()
        val contactTgts = HashMap<Int, DoubleArray>()
        val pressTgts = HashMap<Int, DoubleArray>()
        val span = if (notes.size > 1) notes.maxOf { it.second } - notes.minOf { it.second } else 0

        for ((f, midi) in notes) {
            val tgt = targetXyM(hand, f, midi, notes, fingerXOffsets, fingerYOffsets)
            val rM = M_HAND_PAD_RADIUS_MM[f] / 1000.0
            val zTop = if (tgt.isBlack) 0.012 else 0.0
            val travel = if (tgt.isBlack) 0.008 else 0.010
            val hasWhite = notes.any { !isBlackKey(it.second) }
            var overdrive = if (tgt.isBlack) 0.0048
            else if (notes.size >= 4) 0.0052 else if (notes.size >= 3) 0.0044 else 0.0041
            if (notes.size == 2 && hasBlack) {
                val wideBF3 = span >= 7 &&
                    notes.any { it.first == 1 && isBlackKey(it.second) } &&
                    notes.any { it.first == 3 && !isBlackKey(it.second) }
                if (tgt.isBlack) {
                    overdrive = if (wideBF3) 0.0052 else 0.0064
                } else if (notes.any { it.first < f && isBlackKey(it.second) }) {
                    overdrive = if (wideBF3) 0.0092 else 0.0068
                } else {
                    overdrive = if (f <= 3) 0.0046 else 0.0028
                }
            } else if (f in 4..5 && span >= 7 && notes.size >= 3) {
                val hasInnerB = notes.any { it.first in 2..3 && isBlackKey(it.second) }
                overdrive = if (tgt.isBlack && notes.size >= 4) 0.0074
                else if (tgt.isBlack && !hasWhite) 0.0080
                else if (tgt.isBlack) 0.0064
                else if (f == 5 && notes.size >= 4) 0.0075
                else if (hasInnerB) 0.0074
                else 0.0066
            } else if (tgt.isBlack && f == 1 && notes.size == 3 && hasWhite &&
                notes.any { it.first in 4..5 && isBlackKey(it.second) }
            ) {
                overdrive = 0.0060
            } else if (tgt.isBlack && notes.size >= 4) {
                overdrive = if (f in 2..3 && !notes.any { isBlackKey(it.second) && it.first == 1 }) 0.0068 else 0.0048
            } else if (notes.size == 3 && hasBlack && hasWhite &&
                notes.any { it.first in 2..3 && isBlackKey(it.second) } &&
                !notes.any { it.first in listOf(1, 4, 5) && isBlackKey(it.second) }
            ) {
                overdrive = if (tgt.isBlack) 0.0048 else 0.0072
            } else if (!tgt.isBlack && f >= 2 && hasBlack && span >= 7) {
                overdrive = if (f != 3) 0.0072 else 0.0078
            }
            val hoverZ = max(zTop + rM + 0.010, 0.020 + rM)
            hoverTgts[f] = doubleArrayOf(tgt.xM, tgt.yM, hoverZ)
            readyTgts[f] = doubleArrayOf(tgt.xM, tgt.yM, zTop + rM + 0.0008)
            contactTgts[f] = doubleArrayOf(tgt.xM, tgt.yM, zTop - travel + rM)
            pressTgts[f] = doubleArrayOf(tgt.xM, tgt.yM, zTop - travel + rM - overdrive)
        }
        return TargetPack(hoverTgts, readyTgts, contactTgts, pressTgts, hasBlack)
    }

    /** Return (q_hover, q_ready, q_contact, q_press) for a set of (finger, midi) notes. */
    fun getPosturePack(
        hand: Hand,
        notes: List<Pair<Int, Int>>,
        wristPrior: DoubleArray? = null,
        wristPriorXyWeight: Double = 10.0,
        fingerXOffsets: Map<Int, Double>? = null,
        fingerYOffsets: Map<Int, Double>? = null,
    ): PosturePack {
        val priorBucket = wristPrior?.map { pyRound(it, 2) }
        val xKey = fingerXOffsets?.map { (k, v) -> k to Math.round(v * 10000.0).toInt() }
            ?.sortedBy { it.first } ?: emptyList()
        val yKey = fingerYOffsets?.map { (k, v) -> k to Math.round(v * 10000.0).toInt() }
            ?.sortedBy { it.first } ?: emptyList()
        val sortedNotes = notes.sortedWith(compareBy({ it.first }, { it.second }))
        val key = PostureKey(hand, sortedNotes, priorBucket, pyRound(wristPriorXyWeight, 1), xKey, yKey)
        cache[key]?.let { return it }

        val targets = buildTargets(hand, notes, fingerXOffsets, fingerYOffsets)
        val hoverTgts = targets.hover
        val readyTgts = targets.ready
        val contactTgts = targets.contact
        val pressTgts = targets.press
        val hasBlack = targets.hasBlack
        val span = if (notes.size > 1) notes.maxOf { it.second } - notes.minOf { it.second } else 0
        var tw: MutableMap<Int, Double>? = null
        if (span >= 7) {
            val outerFs = notes.filter { it.first in 4..5 }.map { it.first }
            if (outerFs.isNotEmpty()) {
                tw = HashMap()
                tw[outerFs.max()] = 1.6
                if (span >= 12 && hasBlack && notes.any { it.first == 1 && !isBlackKey(it.second) }) {
                    tw[1] = 2.0
                }
            }
        } else if (hasBlack && notes.any { !isBlackKey(it.second) && it.first >= 2 }) {
            tw = HashMap()
            for ((f, m) in notes) {
                if (f >= 2 && !isBlackKey(m)) tw[f] = if (f == 3) 1.7 else 1.5
            }
        }

        var qSeed: DoubleArray? = null
        if (hasBlack && notes.size == 2 && notes.any { it.first == 3 } &&
            notes.any { it.first == 1 && isBlackKey(it.second) }
        ) {
            qSeed = solveIk(
                hand, notes, hoverTgts, qInit = null, hasBlack = hasBlack,
                wristPrior = wristPrior, wristPriorXyWeight = wristPriorXyWeight,
            )
        }
        val qContact = solveIk(
            hand, notes, contactTgts, qInit = qSeed, hasBlack = hasBlack,
            wristPrior = wristPrior, wristPriorXyWeight = wristPriorXyWeight,
            tipWeights = tw,
        )
        val wristContact = qContact.copyOfRange(0, 3)
        val lhWhiteOuterBlackThumb = hand == Hand.LH && notes.size == 2 && hasBlack && span >= 7 &&
            notes.any { it.first == 1 && isBlackKey(it.second) } &&
            notes.any { it.first >= 4 && !isBlackKey(it.second) }
        var qPress = solveIk(
            hand, notes, pressTgts, qInit = qContact, hasBlack = hasBlack,
            lockWrist = wristContact,
            lockWristXyWeight = if (lhWhiteOuterBlackThumb) 800.0 else 80.0,
            lockWristZWeight = if (hasBlack && notes.size == 2) 2.5 else 22.0,
            tipWeights = tw,
        )
        if (wristPrior != null) {
            val rig = rigIndex.hand(hand)
            writeQ(rig, qPress)
            dIk.kinematics()
            var maxZShort = 0.0
            var max3dErr = 0.0
            for ((f, _) in pressTgts) {
                val tip = dIk.siteXpos(rig.tipSiteIds[f - 1])
                maxZShort = max(maxZShort, tip[2] - pressTgts[f]!![2])
                max3dErr = max(max3dErr, norm(sub(tip, pressTgts[f]!!)))
            }
            if (maxZShort > 0.004 || max3dErr > 0.008) {
                val fbPack = getPosturePack(
                    hand, notes, wristPrior = null, wristPriorXyWeight = 0.0,
                    fingerXOffsets = fingerXOffsets, fingerYOffsets = fingerYOffsets,
                )
                writeQ(rig, fbPack.qPress)
                dIk.kinematics()
                var fb3dErr = 0.0
                for ((f, _) in pressTgts) {
                    fb3dErr = max(fb3dErr, norm(sub(dIk.siteXpos(rig.tipSiteIds[f - 1]), pressTgts[f]!!)))
                }
                if (fb3dErr + 0.001 < max3dErr) {
                    cache[key] = fbPack
                    return fbPack
                }
            }
        }
        val wristShifted = norm(sub(qPress.copyOfRange(0, 2), wristContact.copyOfRange(0, 2))) > 0.005
        val wristAnchor = wristContact.copyOf()
        if (wristShifted) {
            wristAnchor[0] = qPress[0]
            wristAnchor[1] = qPress[1]
        }
        val qReady = solveIk(
            hand, notes, readyTgts, qInit = if (wristShifted) qPress else qContact,
            hasBlack = hasBlack,
            lockWrist = doubleArrayOf(wristAnchor[0], wristAnchor[1], wristAnchor[2] + 0.002),
            lockWristXyWeight = 800.0,
        )
        val qHover: DoubleArray
        if (hasBlack && (abs(qPress[5]) > 0.25 || abs(qPress[3]) > 0.22 || wristShifted)) {
            // Align hover roll & yaw with q_press on steeply angled black-key reaches.
            val qHoverPrior = qReady.copyOf()
            qHoverPrior[0] = wristAnchor[0]; qHoverPrior[1] = wristAnchor[1]; qHoverPrior[2] = wristAnchor[2] + 0.008
            qHoverPrior[3] = qPress[3]
            qHoverPrior[5] = qPress[5]
            val w = DoubleArray(NJ) { 0.008 }
            w[0] = 800.0; w[1] = 800.0; w[2] = 22.0
            w[3] = 4.0; w[4] = 0.08; w[5] = 16.0; w[6] = 0.015; w[7] = 0.015; w[8] = 0.006; w[9] = 0.012
            for (base in intArrayOf(12, 16, 20, 24)) w[base] = 0.025
            qHover = solveIk(
                hand, notes, hoverTgts, qInit = qReady, hasBlack = hasBlack,
                qAnchor = qHoverPrior, qAnchorWeights = w,
            )
        } else if (hasBlack && (abs(qPress[5]) > 0.13 || abs(qPress[3]) > 0.14)) {
            // Preserve free wrist roll on medium-angled 4-note chords while aligning hover yaw.
            val qHoverPrior = qReady.copyOf()
            qHoverPrior[0] = wristAnchor[0]; qHoverPrior[1] = wristAnchor[1]; qHoverPrior[2] = wristAnchor[2] + 0.008
            qHoverPrior[5] = qPress[5]
            val w = DoubleArray(NJ) { 0.008 }
            w[0] = 800.0; w[1] = 800.0; w[2] = 22.0
            w[3] = 0.25; w[4] = 0.08; w[5] = 14.0; w[6] = 0.015; w[7] = 0.015; w[8] = 0.006; w[9] = 0.012
            for (base in intArrayOf(12, 16, 20, 24)) w[base] = 0.025
            qHover = solveIk(
                hand, notes, hoverTgts, qInit = qReady, hasBlack = hasBlack,
                qAnchor = qHoverPrior, qAnchorWeights = w,
            )
        } else {
            qHover = solveIk(
                hand, notes, hoverTgts, qInit = qReady, hasBlack = hasBlack,
                lockWrist = doubleArrayOf(wristAnchor[0], wristAnchor[1], wristAnchor[2] + 0.008),
                lockWristXyWeight = 800.0,
            )
        }
        val result = PosturePack(qHover, qReady, qContact, qPress)
        cache[key] = result
        return result
    }

    /** Return (q_hover, q_ready, q_press) for a set of (finger, midi) notes (controller.get_postures). */
    fun getPostures(
        hand: Hand,
        notes: List<Pair<Int, Int>>,
        wristPrior: DoubleArray? = null,
        wristPriorXyWeight: Double = 10.0,
    ): Posture3 {
        val pack = getPosturePack(hand, notes, wristPrior, wristPriorXyWeight)
        return Posture3(pack.qHover, pack.qReady, pack.qPress)
    }

    /**
     * Intermediate posture pinning held fingertip(s) while entering fingers align high over target keys.
     * Port of controller.solve_held_transition (the `alpha` argument is unused in the Python too).
     */
    fun solveHeldTransition(
        hand: Hand,
        heldNotes: List<Pair<Int, Int>>,
        allTargetNotes: List<Pair<Int, Int>>,
        qFrom: DoubleArray,
        qTo: DoubleArray,
        alpha: Double = 0.5,
    ): DoubleArray {
        val targets = buildTargets(hand, allTargetNotes)
        val heldFingers = heldNotes.map { it.first }.toSet()
        val midTgts = HashMap<Int, DoubleArray>()
        val tipWeights = HashMap<Int, Double>()
        for ((f, _) in heldNotes) {
            val p = targets.press[f]!!
            midTgts[f] = doubleArrayOf(p[0], p[1], p[2] - 0.0006)
            tipWeights[f] = 3.2
        }
        for ((f, _) in allTargetNotes) {
            if (f !in heldFingers) {
                val hv = targets.hover[f]!!
                midTgts[f] = doubleArrayOf(hv[0], hv[1], max(hv[2] - 0.002, 0.024))
                tipWeights[f] = 2.4
            }
        }
        val wAnchor = DoubleArray(NJ) { 0.008 }
        for (i in 0..7) wAnchor[i] = 1200.0
        for (f in 1..5) {
            val sl = fingerSlice(f)
            if (f in heldFingers) {
                for (i in sl) wAnchor[i] = 0.40
            } else {
                // Lift entering fingers cleanly at the knuckle while keeping distal curl aligned with destination.
                wAnchor[sl.first] = 0.08
                wAnchor[sl.first + 1] = 0.005
                for (i in (sl.first + 2)..sl.last) wAnchor[i] = 0.20
            }
        }
        return solveIk(
            hand, allTargetNotes, midTgts, qInit = qTo.copyOf(), hasBlack = targets.hasBlack,
            maxIters = 20, tipWeights = tipWeights, qAnchor = qTo, qAnchorWeights = wAnchor,
        )
    }

    /** Simultaneous dual-pad bridge posture for silent finger substitution on the same key. */
    fun solveSubstitutionBridge(
        hand: Hand,
        notesDuringBridge: List<Pair<Int, Int>>,
        subMidi: Int,
        fOut: Int,
        fIn: Int,
        qFrom: DoubleArray,
        qTo: DoubleArray,
        fingerXOffsets: Map<Int, Double>? = null,
        fingerYOffsets: Map<Int, Double>? = null,
    ): DoubleArray {
        val targets = buildTargets(hand, notesDuringBridge, fingerXOffsets, fingerYOffsets)
        val pressTgts = targets.press
        val bridgeTgts = HashMap(pressTgts)
        val pOut = pressTgts[fOut]!!
        bridgeTgts[fOut] = doubleArrayOf(pOut[0], pOut[1], pOut[2] - 0.0014)
        val pIn = pressTgts[fIn]!!
        bridgeTgts[fIn] = doubleArrayOf(pIn[0], pIn[1], pIn[2] - 0.0012)
        val qSeed = lin(qFrom, 0.5, qTo, 0.5)
        val tipWeights = HashMap<Int, Double>()
        for ((f, _) in notesDuringBridge) tipWeights[f] = if (f == fOut || f == fIn) 2.4 else 1.5
        return solveIk(
            hand, notesDuringBridge, bridgeTgts, qInit = qSeed, hasBlack = targets.hasBlack,
            wristPrior = qSeed.copyOfRange(0, 3), wristPriorXyWeight = 14.0,
            maxIters = 22, tipWeights = tipWeights,
        )
    }
}

/**
 * Drive MuJoCo actuators with gravity/Coriolis compensation plus critically damped PD impedance.
 * controller.apply_hand_impedance_control.
 */
fun applyHandImpedanceControl(data: MujocoEngine, rig: HandRigIndices, qDes: DoubleArray, qdDes: DoubleArray) {
    for (k in 0 until NJ) {
        val qCur = data.qpos(rig.qposIdx[k])
        val qdCur = data.qvel(rig.dofIdx[k])
        data.setCtrl(
            rig.actIdx[k],
            data.qfrcBias(rig.dofIdx[k]) + rig.kp[k] * (qDes[k] - qCur) + rig.kd[k] * (qdDes[k] - qdCur),
        )
    }
}
