package com.sunstrikes.autofingering.mujoco

import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Port of planner.py: DualHandMotionPlanner.
 *
 * HandSegment mirrors the frozen Python dataclass; all postures are f64 DoubleArray(28).
 * Set/Map collection types replace Python frozensets/dicts.  `targetTipXy` is a list of
 * (finger, x_m, y_m) triples.
 */
data class HandSegment(
    val startSec: Double,
    val endSec: Double,
    val notes: List<Pair<Int, Int>>,
    val unorderedArpeggio: Boolean,
    val qHover: DoubleArray,
    val qReady: DoubleArray,
    val qContact: DoubleArray,
    val qPress: DoubleArray,
    val heldMid: DoubleArray? = null,
    val contactIds: Set<Int> = emptySet(),
    val heldFromPrev: Set<Pair<Int, Int>> = emptySet(),
    val subBridgeFromPrev: DoubleArray? = null,
    val subOutFingers: Set<Int> = emptySet(),
    val subInFingers: Set<Int> = emptySet(),
    val resetLeadSec: Double = 0.0,
    val resetOutFingers: Set<Int> = emptySet(),
    val plungeLeadSec: Double = 0.0,
    val hoverApexDzM: Double = 0.0,
    val targetTipXy: List<Triple<Int, Double, Double>> = emptyList(),
)

/** planner.math_sin_arch. */
internal fun mathSinArch(u: Double): Double = sin(Math.PI * max(0.0, min(1.0, u)))

internal fun notesOf(vararg pairs: Pair<Int, Int>): List<Pair<Int, Int>> = pairs.toList()

class DualHandMotionPlanner(
    val rigIndex: PianoRigIndex,
    val ikSolver: HandIKSolver,
    contacts: List<KeyContactInput>,
    val coldStartSec: Double? = null,
) {
    companion object {
        const val PRE_ATTACK_SEC: Double = 0.032
        const val PRESS_RAMP_SEC: Double = 0.008
        const val RELEASE_LIFT_SEC: Double = 0.045
        const val REST_RETURN_SEC: Double = 0.160
        const val COLD_DESCEND_SEC: Double = 0.010
        const val EARLY_LIFT_LEAD_SEC: Double = 0.011
        const val MIN_INTERHAND_WRIST_GAP_M: Double = 0.130
    }

    val contacts: List<KeyContactInput> = contacts.toList()

    /** Piecewise-constant key-contact intervals and their solved IK postures, per hand. */
    val segments: Map<Hand, MutableList<HandSegment>>

    private val segStarts: Map<Hand, DoubleArray>

    private val liftedAt = HashMap<Pair<Hand, Int>, Double>()
    private val plungedAt = HashMap<Pair<Hand, Int>, Double>()
    val restQpos: Map<Hand, DoubleArray>

    // Cross-hand layering state (populated by applyInterhandSeparation()).
    private val crossOverSegs: MutableMap<Hand, MutableSet<Int>> = mutableMapOf(Hand.LH to HashSet(), Hand.RH to HashSet())
    private val crossUnderSegs: MutableMap<Hand, MutableSet<Int>> = mutableMapOf(Hand.LH to HashSet(), Hand.RH to HashSet())
    private val crossRetreatSegs: MutableMap<Hand, MutableSet<Int>> = mutableMapOf(Hand.LH to HashSet(), Hand.RH to HashSet())
    private val crossHandoffEnterSegs: MutableMap<Hand, MutableSet<Int>> = mutableMapOf(Hand.LH to HashSet(), Hand.RH to HashSet())
    private val crossFlightGaps: MutableMap<Hand, MutableSet<Int>> = mutableMapOf(Hand.LH to HashSet(), Hand.RH to HashSet())
    private val crossUnderRetreatSign: MutableMap<Hand, Double> = mutableMapOf(Hand.LH to -1.0, Hand.RH to -1.0)

    init {
        segments = mapOf(
            Hand.LH to buildHandSegments(Hand.LH),
            Hand.RH to buildHandSegments(Hand.RH),
        )
        applyInterhandSeparation()
        segStarts = mapOf(
            Hand.LH to segments[Hand.LH]!!.map { it.startSec }.toDoubleArray(),
            Hand.RH to segments[Hand.RH]!!.map { it.startSec }.toDoubleArray(),
        )
        restQpos = buildRestPostures()
    }

    // -----------------------------------------------------------------------------------------
    // Small helpers
    // -----------------------------------------------------------------------------------------

    private fun rigOf(hand: Hand): HandRigIndices = rigIndex.hand(hand)

    private fun bsearchRight(starts: DoubleArray, t: Double): Int {
        var lo = 0
        var hi = starts.size
        while (lo < hi) {
            val mid = (lo + hi) ushr 1
            if (t < starts[mid]) hi = mid else lo = mid + 1
        }
        return lo
    }

    private fun segIndexAt(hand: Hand, t: Double): Int = bsearchRight(segStarts[hand]!!, t) - 1

    private fun meanArrays(arrays: List<DoubleArray>): DoubleArray {
        val out = DoubleArray(3)
        for (a in arrays) for (k in 0..2) out[k] += a[k]
        for (k in 0..2) out[k] /= arrays.size
        return out
    }

    /** planner._smoothstep -> (value, derivative). */
    private fun smoothstep(a: Double): Pair<Double, Double> {
        val u = max(0.0, min(1.0, a))
        return (u * u * (3.0 - 2.0 * u)) to (6.0 * u * (1.0 - u))
    }

    /** Minimum-jerk C2 quintic easing with zero boundary velocity and acceleration. */
    private fun quintic(a: Double): Pair<Double, Double> {
        val u = max(0.0, min(1.0, a))
        val u2 = u * u
        val u3 = u2 * u
        val s = 10.0 * u3 - 15.0 * u2 * u2 + 6.0 * u2 * u3
        val ds = 30.0 * u2 * (1.0 - 2.0 * u + u2)
        return s to ds
    }

    private fun earlyLiftLeadSec(seg: HandSegment, nextSeg: HandSegment): Double {
        val dur = seg.endSec - seg.startSec
        val wristShift = hypot(nextSeg.qPress[0] - seg.qPress[0], nextSeg.qPress[1] - seg.qPress[1])
        if (dur >= 0.45 && wristShift > 0.140 && nextSeg.notes.all { isBlackKey(it.second) }) return 0.028
        if (seg.notes.any { isBlackKey(it.second) }) {
            if (dur >= 0.28 && wristShift > 0.120) return 0.020
            if (dur >= 0.25 && wristShift > 0.095) return 0.017
            return 0.013
        }
        if (dur >= 0.28 && wristShift > 0.120) return 0.022
        if (dur >= 0.20 && wristShift > 0.080) return 0.019
        return 0.016
    }

    private fun isThumbCrossing(hand: Hand, prevSeg: HandSegment, seg: HandSegment): Boolean {
        val prevNotes = prevSeg.notes.toMap()
        val curNotes = seg.notes.toMap()
        if (prevNotes.containsKey(1) && curNotes.keys.any { it in 2..4 }) {
            val m1 = prevNotes[1]!!
            val crossMidis = listOf(2, 3, 4).mapNotNull { curNotes[it] }
            if (hand == Hand.RH) {
                val mc = crossMidis.min()
                return mc in (m1 - 6)..(m1 + 1)
            }
            val mc = crossMidis.max()
            return mc in (m1 - 1)..(m1 + 6)
        }
        if (curNotes.containsKey(1) && prevNotes.keys.any { it in 2..4 }) {
            val m1 = curNotes[1]!!
            val crossMidis = listOf(2, 3, 4).mapNotNull { prevNotes[it] }
            if (hand == Hand.RH) {
                val mc = crossMidis.max()
                return m1 in (mc - 1)..(mc + 6)
            }
            val mc = crossMidis.min()
            return m1 in (mc - 6)..(mc + 1)
        }
        return false
    }

    // -----------------------------------------------------------------------------------------
    // Segment construction
    // -----------------------------------------------------------------------------------------

    private data class RawInterval(
        val tA: Double,
        val tB: Double,
        val notes: List<Pair<Int, Int>>,
        val unordered: Boolean,
        val active: List<Pair<Int, KeyContactInput>>,
    )

    /** planner._is_contiguous_held: same contact index (same KeyContactInput) on both sides. */
    private fun isContiguousHeld(
        prevContacts: List<Pair<Int, KeyContactInput>>,
        curContacts: List<Pair<Int, KeyContactInput>>,
    ): Set<Pair<Int, Int>> {
        val prevIds = prevContacts.map { it.first }.toSet()
        val held = HashSet<Pair<Int, Int>>()
        for ((idx, c) in curContacts) if (idx in prevIds) held.add(c.finger to c.midi)
        return held
    }

    /** planner._detect_substitutions: silent finger substitutions on the same pitch. */
    private fun detectSubstitutions(
        prevContacts: List<Pair<Int, KeyContactInput>>,
        curContacts: List<Pair<Int, KeyContactInput>>,
    ): List<Triple<Int, Int, Int>> {
        val pairs = ArrayList<Triple<Int, Int, Int>>()
        for ((_, cIn) in curContacts) {
            if (cIn.silentSubstitution != true) continue
            for ((_, cOut) in prevContacts) {
                if (cOut.midi == cIn.midi && cOut.finger != cIn.finger &&
                    abs(cOut.endSec - cIn.startSec) < 1e-5
                ) {
                    pairs.add(Triple(cOut.finger, cIn.finger, cIn.midi))
                    break
                }
            }
        }
        return pairs
    }

    private fun buildHandSegments(hand: Hand): MutableList<HandSegment> {
        val rig = rigOf(hand)
        val indexedContacts = contacts.withIndex().filter { it.value.hand == hand }.map { it.index to it.value }
        if (indexedContacts.isEmpty()) return ArrayList()

        val events = indexedContacts.flatMap { listOf(it.second.startSec, it.second.endSec) }.distinct().sorted()
        val raw = ArrayList<RawInterval>()
        for (k in 0 until events.size - 1) {
            val tA = events[k]
            val tB = events[k + 1]
            if (tB - tA <= 1e-7) continue
            val tMid = 0.5 * (tA + tB)
            val active = indexedContacts.filter { (_, c) -> c.startSec <= tMid && tMid < c.endSec }
            if (active.isEmpty()) continue
            val unordered = active.any { it.second.ambiguousArpeggio == true }
            val byFinger = sortedMapOf<Int, Int>()
            for ((_, c) in active.sortedWith(compareBy({ it.second.startSec }, { it.second.arpeggioOrder ?: -1 }, { it.second.finger }))) {
                if (c.ambiguousArpeggio != true) byFinger[c.finger] = c.midi
            }
            val notes = byFinger.map { it.key to it.value }
            if (notes.isEmpty()) continue
            raw.add(RawInterval(tA, tB, notes, unordered, active))
        }
        if (raw.isEmpty()) return ArrayList()

        // Off-centre lateral targets for silent substitutions on the shared key.
        val intervalXOffsets = Array(raw.size) { HashMap<Int, Double>() }
        val intervalYOffsets = Array(raw.size) { HashMap<Int, Double>() }
        val subPairsByIndex = Array(raw.size) { ArrayList<Triple<Int, Int, Int>>() }

        for ((i, ri) in raw.withIndex()) {
            val notes = ri.notes
            val span = if (notes.size > 1) notes.maxOf { it.second } - notes.minOf { it.second } else 0
            if (hand == Hand.LH && notes.size >= 2 && span >= 9) {
                for ((fN, mN) in notes) {
                    if (fN == 1 && mN % 12 in listOf(4, 11)) intervalXOffsets[i][1] = -0.0032
                }
            }
        }
        for (i in 1 until raw.size) {
            if (abs(raw[i - 1].tB - raw[i].tA) >= 1e-5) continue
            val pairs = detectSubstitutions(raw[i - 1].active, raw[i].active)
            if (pairs.isEmpty()) continue
            subPairsByIndex[i] = ArrayList(pairs)
            for ((fOut, fIn, midi) in pairs) {
                val thumbSideSign = if (hand == Hand.RH) -1.0 else 1.0
                val outSign = if (fOut < fIn) thumbSideSign else -thumbSideSign
                val halfDx = if (isBlackKey(midi)) 0.0014 else 0.0012
                intervalXOffsets[i - 1][fOut] = outSign * halfDx
                intervalXOffsets[i][fIn] = -outSign * halfDx
                if (isBlackKey(midi)) {
                    intervalYOffsets[i - 1][fOut] = if (fOut > fIn) 0.005 else -0.005
                    intervalYOffsets[i][fIn] = if (fOut > fIn) -0.005 else 0.005
                } else {
                    if (fOut == 1 || fIn == 1) {
                        val other = if (fOut == 1) fIn else fOut
                        intervalYOffsets[if (fOut == 1) i - 1 else i][1] = 0.005
                        intervalYOffsets[if (fOut == 1) i else i - 1][other] = -0.006
                    } else {
                        intervalYOffsets[i - 1][fOut] = if (fOut > fIn) 0.005 else -0.005
                        intervalYOffsets[i][fIn] = if (fOut > fIn) -0.005 else 0.005
                    }
                }
            }
        }

        val sign = if (hand == Hand.LH) 1.0 else -1.0
        val estWrists = raw.map { ri ->
            val anyBlack = ri.notes.any { isBlackKey(it.second) }
            var sx = 0.0
            for ((f, midi) in ri.notes) sx += keyXMm(midi) / 1000.0 - sign * FINGER_REST_X_OFFSET_M[f]
            doubleArrayOf(sx / ri.notes.size, if (anyBlack) 0.224 else 0.258, if (anyBlack) 0.058 else 0.056)
        }

        // Anchor rapid contiguous alternating broken-octave single-note runs (e.g. 5->1 octave tremolos)
        // to a shared octave wrist posture so fingers rock in place without 65 mm wrist leaps.
        val octaveAnchorWrists = HashMap<Int, DoubleArray>()
        val octaveAnchorNotes = HashMap<Int, Map<Int, Int>>()
        for ((i, ri) in raw.withIndex()) {
            if (ri.notes.size != 1 || (ri.tB - ri.tA) > 0.145) continue
            var pairNotes = ri.notes.toMap()
            var loIdx = i
            var hiIdx = i
            for (stepDir in intArrayOf(-1, 1)) {
                var cur = i
                while (true) {
                    val nxt = cur + stepDir
                    if (nxt < 0 || nxt >= raw.size) break
                    val aI = if (stepDir < 0) nxt else cur
                    val bI = if (stepDir < 0) cur else nxt
                    if (abs(raw[aI].tB - raw[bI].tA) >= 1e-5) break
                    val nr = raw[nxt]
                    if ((nr.tB - nr.tA) > 0.155 || nr.notes.size > 3) break
                    val curNotes = raw[cur].notes
                    if (curNotes.size == 1 && nr.notes.size == 1 &&
                        abs(curNotes[0].second - nr.notes[0].second) < 7
                    ) break
                    val cand = HashMap(pairNotes)
                    var conflict = false
                    for ((nf, nm) in nr.notes) {
                        if (cand.containsKey(nf) && cand[nf] != nm) {
                            conflict = true
                            break
                        }
                        cand[nf] = nm
                    }
                    if (conflict || cand.size > 3 || (cand.values.max() - cand.values.min()) > 13) break
                    var badOrder = false
                    for ((f1, m1) in cand) for ((f2, m2) in cand) {
                        if (f1 != f2 && m1 != m2) {
                            val okOrder = if (hand == Hand.LH) ((f1 < f2) != (m1 > m2)) else ((f1 < f2) != (m1 < m2))
                            if (!okOrder) badOrder = true
                        }
                    }
                    if (badOrder) break
                    pairNotes = cand
                    cur = nxt
                    if (stepDir < 0) loIdx = nxt else hiIdx = nxt
                }
            }
            var singleLeaps = 0
            for (k in loIdx until hiIdx) {
                if (raw[k].notes.size == 1 && raw[k + 1].notes.size == 1 &&
                    abs(raw[k].notes[0].second - raw[k + 1].notes[0].second) >= 7
                ) singleLeaps++
            }
            if (pairNotes.size in 2..3 &&
                (pairNotes.values.max() - pairNotes.values.min()) >= 7 &&
                (hiIdx - loIdx) >= 2 && singleLeaps >= 2
            ) {
                val hasBRun = pairNotes.values.any { isBlackKey(it) }
                var sx = 0.0
                for ((f, m) in pairNotes) sx += keyXMm(m) / 1000.0 - sign * FINGER_REST_X_OFFSET_M[f]
                octaveAnchorWrists[i] = doubleArrayOf(sx / pairNotes.size, if (hasBRun) 0.198 else 0.232, 0.059)
                octaveAnchorNotes[i] = pairNotes
            }
        }

        val octavePartnerCache = HashMap<List<Pair<Int, Int>>, DoubleArray>()
        val segments = ArrayList<HandSegment>()

        for ((i, ri) in raw.withIndex()) {
            val tA = ri.tA
            val tB = ri.tB
            val notes = ri.notes
            val span = if (notes.size > 1) notes.maxOf { it.second } - notes.minOf { it.second } else 0
            val cluster = ArrayList<DoubleArray>()
            cluster.add(estWrists[i])
            var heldFromPrev: Set<Pair<Int, Int>> = emptySet()
            if (i > 0 && abs(raw[i - 1].tB - tA) < 1e-5) {
                heldFromPrev = isContiguousHeld(raw[i - 1].active, ri.active)
            }
            val isWideBlackStretch = notes.size == 2 && notes.any { isBlackKey(it.second) } && span >= 7 &&
                (notes.any { it.first == 3 } || span >= 11)
            var hasHeldNeighbour = heldFromPrev.isNotEmpty()
            if (heldFromPrev.isNotEmpty() && !isWideBlackStretch) {
                val w = if (raw[i - 1].notes.size > notes.size) 4 else 1
                repeat(w) { cluster.add(estWrists[i - 1]) }
            }
            if (i + 1 < raw.size && abs(tB - raw[i + 1].tA) < 1e-5) {
                val heldNext = isContiguousHeld(ri.active, raw[i + 1].active)
                if (heldNext.isNotEmpty()) {
                    hasHeldNeighbour = true
                    if (!isWideBlackStretch) {
                        val w = if (raw[i + 1].notes.size > notes.size) 4 else 1
                        repeat(w) { cluster.add(estWrists[i + 1]) }
                    }
                }
            }
            if (!hasHeldNeighbour && !isWideBlackStretch) {
                val curBlack = notes.any { isBlackKey(it.second) }
                val curAllBlack = notes.all { isBlackKey(it.second) }
                for (j in i - 1 downTo 0) {
                    if (raw[j + 1].tA - raw[j].tB > 0.35) break
                    if (abs(estWrists[j][0] - estWrists[i][0]) > 0.018) break
                    if (raw[j].notes.any { isBlackKey(it.second) } != curBlack) break
                    if (raw[j].notes.all { isBlackKey(it.second) } != curAllBlack) break
                    cluster.add(estWrists[j])
                }
                for (j in i + 1 until raw.size) {
                    if (raw[j].tA - raw[j - 1].tB > 0.35) break
                    if (abs(estWrists[j][0] - estWrists[i][0]) > 0.018) break
                    if (raw[j].notes.any { isBlackKey(it.second) } != curBlack) break
                    if (raw[j].notes.all { isBlackKey(it.second) } != curAllBlack) break
                    cluster.add(estWrists[j])
                }
            }
            var wristPrior: DoubleArray? = if (cluster.size > 1 || isWideBlackStretch) meanArrays(cluster) else null
            val isOctaveAnchor = octaveAnchorWrists.containsKey(i)
            if (isOctaveAnchor && !hasHeldNeighbour && !isWideBlackStretch) {
                wristPrior = octaveAnchorWrists[i]!!.copyOf()
            }
            if (wristPrior != null) {
                wristPrior = doubleArrayOf(
                    clamp(wristPrior[0], rig.qLo[0], rig.qHi[0]),
                    clamp(wristPrior[1], rig.qLo[1], rig.qHi[1]),
                    clamp(wristPrior[2], rig.qLo[2], rig.qHi[2]),
                )
            }

            var heldXyWeight = 10.0
            if (isOctaveAnchor && !hasHeldNeighbour && !isWideBlackStretch) {
                heldXyWeight = 320.0
            } else if (hasHeldNeighbour && wristPrior != null && !isWideBlackStretch) {
                val shiftM = abs(wristPrior[0] - estWrists[i][0])
                heldXyWeight = if (notes.size <= 2 && shiftM <= 0.022) 240.0
                else if (notes.size > 2 && shiftM <= 0.028) 45.0 else 18.0
            }

            val pack = ikSolver.getPosturePack(
                hand, notes, wristPrior, heldXyWeight,
                if (intervalXOffsets[i].isEmpty()) null else intervalXOffsets[i],
                if (intervalYOffsets[i].isEmpty()) null else intervalYOffsets[i],
            )
            var qHover = pack.qHover
            var qReady = pack.qReady
            var qContact = pack.qContact
            var qPress = pack.qPress

            // In mixed black+white low-wrist stretches boost shallow white finger flexion.
            if (qPress[2] < 0.040 && notes.any { isBlackKey(it.second) } && notes.any { !isBlackKey(it.second) }) {
                qPress = qPress.copyOf()
                for ((fW, mW) in notes) {
                    if (fW >= 2 && !isBlackKey(mW)) {
                        val idxMcp = 12 + (fW - 2) * 4 + 1
                        if (qPress[idxMcp] < 0.20) qPress[idxMcp] = min(rig.qHi[idxMcp], qPress[idxMcp] + 0.048)
                    }
                }
            }
            // Keep hover posture wrist-centred if unconstrained hover IK drifted >22 mm laterally from q_press.
            if (norm(sub(qHover.copyOfRange(0, 2), qPress.copyOfRange(0, 2))) > 0.022) {
                qHover = qPress.copyOf()
                qHover[2] = min(rig.qHi[2], max(qHover[2], qPress[2] + 0.022))
                for ((fA, mA) in notes) {
                    if (fA >= 2) {
                        val slA = fingerSlice(fA)
                        val liftD = if (!isBlackKey(mA)) 0.14 else 0.10
                        qHover[slA.first + 1] = max(rig.qLo[slA.first + 1], qPress[slA.first + 1] - liftD)
                    }
                }
                qReady = lin(qHover, 0.5, qPress, 0.5)
            }
            if (qHover[2] < qPress[2] + 0.012 && !isOctaveAnchor) {
                qHover = qHover.copyOf()
                qHover[2] = min(rig.qHi[2], qPress[2] + 0.016)
                qReady = lin(qHover, 0.5, qPress, 0.5)
            }
            if (isOctaveAnchor) {
                val octKey = octaveAnchorNotes[i]!!.toSortedMap().map { it.key to it.value }
                var qOct = octavePartnerCache[octKey]
                if (qOct == null) {
                    qOct = ikSolver.getPosturePack(hand, octKey, wristPrior, 320.0).qPress
                    octavePartnerCache[octKey] = qOct
                }
                qPress = qPress.copyOf()
                qHover = qHover.copyOf()
                val activeOctFs = notes.map { it.first }.toSet()
                for ((fP, _) in octKey) {
                    if (fP !in activeOctFs) {
                        val slP = fingerSlice(fP)
                        if (fP == 1) {
                            assignRange(qPress, slP, doubleArrayOf(qOct[8], max(rig.qLo[9], qOct[9] - 0.30), qOct[10], qOct[11]))
                        } else {
                            assignRange(qPress, slP, doubleArrayOf(qOct[slP.first], -0.25, 0.45, 0.25))
                        }
                        assignRange(qHover, slP, copyRange(qPress, slP))
                    }
                }
                if (notes.size == 1 && notes[0].first == 1 && isBlackKey(notes[0].second)) {
                    qPress[2] = max(qPress[2], 0.058)
                    qPress[9] = min(rig.qHi[9], qPress[9] + 0.06)
                }
                if ((tB - tA) <= 0.11) qHover[2] = min(qHover[2], max(qPress[2] + 0.008, 0.064))
            }

            var heldMid: DoubleArray? = null
            var subBridgeQ: DoubleArray? = null
            val subOut = HashSet<Int>()
            val subIn = HashSet<Int>()
            if (i > 0 && abs(segments.last().endSec - tA) < 1e-5) {
                val prevSeg = segments.last()
                val pairs = subPairsByIndex[i]
                if (pairs.isNotEmpty()) {
                    val (fOut, fIn, subMidi) = pairs[0]
                    subOut.add(fOut)
                    subIn.add(fIn)
                    val bridgeNotes = (prevSeg.notes + notes).distinct().sortedWith(compareBy({ it.first }, { it.second }))
                    val bridgeXOff = HashMap(intervalXOffsets[i - 1]).apply { putAll(intervalXOffsets[i]) }
                    val bridgeYOff = HashMap(intervalYOffsets[i - 1]).apply { putAll(intervalYOffsets[i]) }
                    subBridgeQ = ikSolver.solveSubstitutionBridge(
                        hand, bridgeNotes, subMidi, fOut, fIn, prevSeg.qPress, qPress,
                        bridgeXOff.takeIf { it.isNotEmpty() }, bridgeYOff.takeIf { it.isNotEmpty() },
                    )
                } else if (heldFromPrev.isNotEmpty()) {
                    val wristDelta = norm(sub(qPress.copyOfRange(0, 3), prevSeg.qPress.copyOfRange(0, 3)))
                    if (notes.toSet() != prevSeg.notes.toSet() || wristDelta > 0.003) {
                        heldMid = ikSolver.solveHeldTransition(
                            hand, heldFromPrev.sortedWith(compareBy({ it.first }, { it.second })),
                            notes, prevSeg.qPress, qPress, 0.5,
                        )
                    }
                }
            }

            val tipXy = notes.map { (f, midi) ->
                val t = targetXyM(
                    hand, f, midi, notes,
                    if (intervalXOffsets[i].isEmpty()) null else intervalXOffsets[i],
                    if (intervalYOffsets[i].isEmpty()) null else intervalYOffsets[i],
                )
                Triple(f, t.xM, t.yM)
            }
            segments.add(
                HandSegment(
                    startSec = tA,
                    endSec = tB,
                    notes = notes,
                    unorderedArpeggio = ri.unordered,
                    qHover = qHover,
                    qReady = qReady,
                    qContact = qContact,
                    qPress = qPress,
                    heldMid = heldMid,
                    contactIds = ri.active.map { it.first }.toSet(),
                    heldFromPrev = heldFromPrev,
                    subBridgeFromPrev = subBridgeQ,
                    subOutFingers = subOut,
                    subInFingers = subIn,
                    targetTipXy = tipXy,
                ),
            )
        }

        // Annotate outgoing segments for repeated-strike spring rebound & leap clearance.
        for (i in 0 until segments.size - 1) {
            val prevSeg = segments[i]
            val nextSeg = segments[i + 1]
            val gap = nextSeg.startSec - prevSeg.endSec
            val prevDur = prevSeg.endSec - prevSeg.startSec
            if (gap < 0.036 && nextSeg.subBridgeFromPrev == null &&
                hypot(nextSeg.qPress[0] - prevSeg.qPress[0], nextSeg.qPress[1] - prevSeg.qPress[1]) <= 0.045
            ) {
                val heldMidis = nextSeg.heldFromPrev.map { it.second }.toSet()
                val prevByMidi = prevSeg.notes.associate { it.second to it.first }
                val nextMidis = nextSeg.notes.map { it.second }.toSet()
                val repeatMidis = (prevByMidi.keys intersect nextMidis) - heldMidis
                if (repeatMidis.isNotEmpty()) {
                    val needWhite = repeatMidis.any { !isBlackKey(it) }
                    val reboundBudget = if (needWhite) 0.034 else 0.028
                    var lead = max(0.0, reboundBudget - max(0.0, gap))
                    lead = min(lead, 0.40 * prevDur)
                    var upd = prevSeg
                    if (isOctaveAnchorOff(octaveAnchorWrists, i)) {
                        val qh = upd.qHover.copyOf()
                        qh[2] = min(rig.qHi[2], max(qh[2], upd.qPress[2] + 0.016))
                        for (rm in repeatMidis) {
                            val rf = prevByMidi[rm]!!
                            if (rf >= 2) {
                                val slR = fingerSlice(rf)
                                qh[slR.first + 1] = max(rig.qLo[slR.first + 1], upd.qPress[slR.first + 1] - 0.35)
                            }
                        }
                        upd = upd.copy(qHover = qh)
                    }
                    segments[i] = upd.copy(
                        resetLeadSec = lead,
                        resetOutFingers = repeatMidis.map { prevByMidi[it]!! }.toSet(),
                        plungeLeadSec = min(0.008, 0.35 * lead),
                    )
                    continue
                }
            }

            // Minimal extra hover apex during rapid wide leaps so vertical plunge stays fast without dragging.
            if (abs(gap) < 1e-5 && nextSeg.heldFromPrev.isEmpty() && nextSeg.subBridgeFromPrev == null) {
                val wristShift = hypot(nextSeg.qPress[0] - prevSeg.qPress[0], nextSeg.qPress[1] - prevSeg.qPress[1])
                val apexDz = min(0.003, 0.02 * max(0.0, wristShift - 0.065))
                if (apexDz > 0.0) segments[i + 1] = nextSeg.copy(hoverApexDzM = apexDz)
            }
        }
        return segments
    }

    private fun isOctaveAnchorOff(map: Map<Int, DoubleArray>, i: Int): Boolean = map.containsKey(i)

    // -----------------------------------------------------------------------------------------
    // Rest postures and posture helpers
    // -----------------------------------------------------------------------------------------

    private fun buildRestPostures(): Map<Hand, DoubleArray> {
        val out = HashMap<Hand, DoubleArray>()
        for (hand in Hand.values()) {
            val rig = rigOf(hand)
            val other = hand.other
            var txOverride: Double? = null
            if (segments[hand]!!.isEmpty() && segments[other]!!.isNotEmpty()) {
                val otherXs = segments[other]!!.flatMap { it.notes }.map { keyXMm(it.second) / 1000.0 }
                if (hand == Hand.LH) {
                    val minOther = otherXs.min()
                    if (abs(rig.refQpos[0] - minOther) < 0.20) txOverride = max(0.08, minOther - 0.24)
                } else {
                    val maxOther = otherXs.max()
                    if (abs(rig.refQpos[0] - maxOther) < 0.20) txOverride = min(1.12, maxOther + 0.24)
                }
            }
            out[hand] = makeRestingQpos(rig, txOverride)
        }
        return out
    }

    private fun highClearPose(
        rig: HandRigIndices,
        baseQ: DoubleArray,
        zTarget: Double = 0.148,
        shiftX: Double = 0.0,
    ): DoubleArray {
        val q = baseQ.copyOf()
        q[0] = clamp(q[0] + shiftX, rig.qLo[0], rig.qHi[0])
        q[2] = min(rig.qHi[2], max(q[2] + 0.015, zTarget))
        q[8] = -0.35
        q[9] = -0.45
        for (f in 2..5) {
            val sl = fingerSlice(f)
            q[sl.first + 1] = -0.48
            q[sl.first + 2] = 0.55
            q[sl.first + 3] = 0.28
        }
        return q
    }

    private fun tuckInactiveThumb(seg: HandSegment): HandSegment {
        if (seg.notes.any { it.first == 1 }) return seg
        val qs = listOf(seg.qHover, seg.qReady, seg.qContact, seg.qPress).map { arr ->
            val q = arr.copyOf()
            q[8] = -0.45
            q[9] = -0.45
            q
        }
        return seg.copy(qHover = qs[0], qReady = qs[1], qContact = qs[2], qPress = qs[3])
    }

    private fun solveLayeredPosturePack(
        hand: Hand,
        notes: List<Pair<Int, Int>>,
        targetZ: Double,
        targetYBias: Double,
        isOver: Boolean,
    ): PosturePack {
        val key = LayerKey(
            hand, notes.sortedWith(compareBy({ it.first }, { it.second })),
            pyRound(targetZ, 4), pyRound(targetYBias, 4), isOver,
        )
        ikSolver.layeredCache[key]?.let {
            return PosturePack(it.qHover.copyOf(), it.qReady.copyOf(), it.qContact.copyOf(), it.qPress.copyOf())
        }
        val targets = ikSolver.buildTargets(hand, notes)
        val rigH = rigOf(hand)
        val sign = if (hand == Hand.LH) 1.0 else -1.0
        var sx = 0.0
        for ((f, m) in notes) sx += keyXMm(m) / 1000.0 - sign * FINGER_REST_X_OFFSET_M[f]
        val estX = sx / notes.size
        val estY = max(0.165, min(0.285, (if (targets.hasBlack) 0.210 else 0.252) + targetYBias))
        val lw = clipTo(
            doubleArrayOf(estX, estY, targetZ),
            rigH.qLo.copyOfRange(0, 3), rigH.qHi.copyOfRange(0, 3),
        )
        val qContact = ikSolver.solveIk(
            hand, notes, targets.contact, hasBlack = targets.hasBlack,
            lockWrist = lw, lockWristXyWeight = 12.0, lockWristZWeight = 240.0,
        )
        val qPress = ikSolver.solveIk(
            hand, notes, targets.press, qInit = qContact, hasBlack = targets.hasBlack,
            lockWrist = doubleArrayOf(qContact[0], qContact[1], targetZ),
            lockWristXyWeight = 80.0, lockWristZWeight = 180.0,
        )
        val qReady = ikSolver.solveIk(
            hand, notes, targets.ready, qInit = qPress, hasBlack = targets.hasBlack,
            lockWrist = doubleArrayOf(qPress[0], qPress[1], qPress[2] + (if (isOver) 0.008 else 0.002)),
            lockWristXyWeight = 600.0, lockWristZWeight = 180.0,
        )
        val qHover = qPress.copyOf()
        if (isOver) {
            qHover[2] = min(rigH.qHi[2], max(qPress[2] + 0.026, 0.138))
            for (f in 1..5) {
                val sl = fingerSlice(f)
                if (f == 1) {
                    qHover[8] = -0.30
                    qHover[9] = -0.35
                } else {
                    qHover[sl.first + 1] = -0.45
                    qHover[sl.first + 2] = 0.55
                    qHover[sl.first + 3] = 0.28
                }
            }
        } else {
            qHover[2] = min(rigH.qHi[2], max(qPress[2] + 0.014, 0.058))
            for ((f, _) in notes) {
                val sl = fingerSlice(f)
                if (f == 1) qHover[9] = max(rigH.qLo[9], qPress[9] - 0.30)
                else qHover[sl.first + 1] = max(rigH.qLo[sl.first + 1], qPress[sl.first + 1] - 0.30)
            }
        }
        ikSolver.layeredCache[key] = PosturePack(qHover.copyOf(), qReady.copyOf(), qContact.copyOf(), qPress.copyOf())
        return PosturePack(qHover, qReady, qContact, qPress)
    }

    /** Compute continuous pre-attack joint target reached at the end of a legato predecessor. */
    private fun preAlignPose(seg: HandSegment, nextSeg: HandSegment): DoubleArray {
        val dur = seg.endSec - seg.startSec
        if (nextSeg.heldFromPrev.isNotEmpty() && nextSeg.heldMid != null && dur >= 0.032) {
            val activeFingers = seg.notes.map { it.first }.toSet()
            val nextFingers = nextSeg.notes.map { it.first }.toSet()
            val departing = activeFingers - nextFingers
            // Avoid pre-twisting wrist yaw/dropping Z while a departing finger is still pressing a key.
            if (departing.isNotEmpty() &&
                (abs(nextSeg.qPress[5] - seg.qPress[5]) > 0.12 || nextSeg.qPress[2] < seg.qPress[2] - 0.004)
            ) {
                return seg.qPress.copyOf()
            }
            val qBlend = nextSeg.heldMid!!.copyOf()
            for (f in departing) {
                val sl = fingerSlice(f)
                assignRange(qBlend, sl, copyRange(seg.qPress, sl))
            }
            return qBlend
        }
        if (dur < 0.068 || nextSeg.heldFromPrev.isNotEmpty() || nextSeg.subBridgeFromPrev != null) {
            return seg.qPress.copyOf()
        }
        val wristShiftM = hypot(nextSeg.qPress[0] - seg.qPress[0], nextSeg.qPress[1] - seg.qPress[1])
        val qBlend = seg.qPress.copyOf()
        val activeFingers = seg.notes.map { it.first }.toSet()
        val nextFingers = nextSeg.notes.map { it.first }.toSet()
        val nextMidiByF = nextSeg.notes.toMap()
        val sameKeyClass = seg.notes.any { isBlackKey(it.second) } == nextSeg.notes.any { isBlackKey(it.second) }
        for (f in nextFingers - activeFingers) {
            if (f == 1) {
                qBlend[8] = nextSeg.qHover[8]
            } else {
                val sl = fingerSlice(f)
                if (wristShiftM < 0.015 && sameKeyClass) {
                    val abdT = nextSeg.qPress[sl.first]
                    if (isBlackKey(nextMidiByF[f]!!)) {
                        assignRange(qBlend, sl, doubleArrayOf(abdT, -0.42, 0.50, 0.25))
                    } else if (f == 5) {
                        assignRange(qBlend, sl, doubleArrayOf(abdT, -0.34, 0.96, 0.48))
                    } else {
                        assignRange(qBlend, sl, doubleArrayOf(abdT, -0.36, 1.30, 0.65))
                    }
                } else {
                    // Only pre-abduct raised inactive fingers while keeping mcp lifted safely above keys.
                    qBlend[sl.first] = nextSeg.qHover[sl.first]
                }
            }
        }
        return qBlend
    }

    /** Return safe above-keys initial posture at t0 (never spawning penetrating a key). */
    fun initialQpos(hand: Hand, t0: Double): DoubleArray {
        val segs = segments[hand]!!
        if (segs.isEmpty()) return restQpos[hand]!!.copyOf()
        var q: DoubleArray? = null
        for (seg in segs) {
            if (seg.endSec > t0 + 1e-6) {
                q = if (seg.startSec - t0 <= 0.45) seg.qHover.copyOf() else restQpos[hand]!!.copyOf()
                break
            }
        }
        if (q == null) return restQpos[hand]!!.copyOf()
        val other = hand.other
        val seg0 = segs[0]
        if (segments[other]!!.isNotEmpty()) {
            for (oseg in segments[other]!!) {
                // Defer laterally only when the opposite hand starts strictly earlier than seg0.
                if (oseg.startSec < seg0.startSec - 0.05 && oseg.endSec > t0) {
                    if (abs(q[0] - oseg.qPress[0]) < 0.140) {
                        val rigH = rigOf(hand)
                        val shift = if (hand == Hand.RH) 0.13 else -0.13
                        val zTgt = if (0 in crossUnderSegs[hand]!!) 0.060 else 0.140
                        return highClearPose(rigH, q, zTarget = zTgt, shiftX = shift)
                    }
                }
            }
        }
        return q
    }

    // -----------------------------------------------------------------------------------------
    // Inter-hand separation (planner._apply_interhand_separation)
    // -----------------------------------------------------------------------------------------

    private fun applyInterhandSeparation() {
        for (hand in Hand.values()) {
            crossOverSegs[hand]!!.clear()
            crossUnderSegs[hand]!!.clear()
            crossRetreatSegs[hand]!!.clear()
            crossHandoffEnterSegs[hand]!!.clear()
            crossFlightGaps[hand]!!.clear()
        }
        val lhSegs = segments[Hand.LH]!!
        val rhSegs = segments[Hand.RH]!!
        if (lhSegs.isEmpty() || rhSegs.isEmpty()) {
            applyPostureRefinements()
            return
        }

        val overLH = HashSet<Int>()
        val underRH = HashSet<Int>()
        val overRH = HashSet<Int>()
        val underLH = HashSet<Int>()
        val normalClosePairs = ArrayList<Pair<Int, Int>>()

        fun meanX(seg: HandSegment): Double = seg.notes.map { keyXMm(it.second) / 1000.0 }.average()

        // 1. Partition strictly overlapping LH/RH segments into crossed vs side-by-side close pairs.
        for ((idxL, sl) in lhSegs.withIndex()) {
            val lhMeanX = meanX(sl)
            for ((idxR, sr) in rhSegs.withIndex()) {
                if (sl.endSec <= sr.startSec + 1e-6 || sr.endSec <= sl.startSec + 1e-6) continue
                val rhMeanX = meanX(sr)
                val wristGap = sr.qPress[0] - sl.qPress[0]
                if (lhMeanX >= rhMeanX - 0.005 || wristGap < 0.030) {
                    if (lhMeanX >= rhMeanX) {
                        overLH.add(idxL)
                        underRH.add(idxR)
                    } else {
                        overRH.add(idxR)
                        underLH.add(idxL)
                    }
                } else if (wristGap < 0.210) {
                    normalClosePairs.add(idxL to idxR)
                }
            }
        }

        // 2. Include immediately adjacent cross-over arrivals/departures.
        for ((idxL, sl) in lhSegs.withIndex()) {
            val lhMeanX = meanX(sl)
            for ((idxR, sr) in rhSegs.withIndex()) {
                val gapLR = max(sr.startSec - sl.endSec, sl.startSec - sr.endSec)
                if (gapLR >= -1e-6 && gapLR <= 0.06) {
                    val rhMeanX = meanX(sr)
                    if (lhMeanX > rhMeanX + 0.015) {
                        overLH.add(idxL)
                        underRH.add(idxR)
                    }
                }
            }
        }

        // 3. Mark high-arc gap flights entering/leaving crossed segments; keep opposite hand lowered.
        for ((hand, other, overSet, underSet) in listOf(
            Quad(Hand.LH, Hand.RH, overLH, underRH),
            Quad(Hand.RH, Hand.LH, overRH, underLH),
        )) {
            val segsH = segments[hand]!!
            val segsO = segments[other]!!
            for (i in 0 until segsH.size - 1) {
                if (i in overSet || (i + 1) in overSet) {
                    crossFlightGaps[hand]!!.add(i)
                    val t0 = segsH[i].endSec
                    val t1 = segsH[i + 1].startSec
                    for ((j, oseg) in segsO.withIndex()) {
                        if (oseg.endSec > t0 - 0.03 && oseg.startSec < t1 + 0.03) underSet.add(j)
                    }
                }
            }
        }

        // 3b. Resolve role flips: promote strictly overlapping opposite-hand partners to over_*.
        val demotedRh = overRH.intersect(underRH).toSet()
        if (demotedRh.isNotEmpty()) {
            for (idxR in demotedRh) {
                val sr = rhSegs[idxR]
                for ((idxL, sl) in lhSegs.withIndex()) {
                    if (sl.endSec <= sr.startSec + 1e-6 || sr.endSec <= sl.startSec + 1e-6) continue
                    if (idxL in underLH) {
                        underLH.remove(idxL)
                        overLH.add(idxL)
                    }
                }
            }
        }
        val demotedLh = overLH.intersect(underLH).toSet()
        if (demotedLh.isNotEmpty()) {
            for (idxL in demotedLh) {
                val sl = lhSegs[idxL]
                for ((idxR, sr) in rhSegs.withIndex()) {
                    if (sl.endSec <= sr.startSec + 1e-6 || sr.endSec <= sl.startSec + 1e-6) continue
                    if (idxR in underRH && idxR !in overRH) {
                        underRH.remove(idxR)
                        overRH.add(idxR)
                    }
                }
            }
        }

        // 4. Detect cross-hand same-key or near-key handoffs (excluding Z-layered over-hand segments).
        val overByHand = mapOf(Hand.LH to overLH, Hand.RH to overRH)
        for ((hand, other) in listOf(Hand.LH to Hand.RH, Hand.RH to Hand.LH)) {
            val segsH = segments[hand]!!
            val segsO = segments[other]!!
            for ((i, seg) in segsH.withIndex()) {
                if (i in overByHand[hand]!!) continue
                val segMidis = seg.notes.map { it.second }.toSet()
                val segX = seg.qPress[0]
                for ((j, oseg) in segsO.withIndex()) {
                    if (j in overByHand[other]!!) continue
                    if (abs(oseg.startSec - seg.endSec) <= 0.035) {
                        val omidis = oseg.notes.map { it.second }.toSet()
                        if ((segMidis intersect omidis).isNotEmpty() || abs(oseg.qPress[0] - segX) < 0.085) {
                            crossRetreatSegs[hand]!!.add(i)
                            crossHandoffEnterSegs[other]!!.add(j)
                            if (other == Hand.RH) underRH.add(j) else underLH.add(j)
                        }
                    }
                }
            }
        }

        // 5. Re-solve each crossed segment once with deterministic upper/lower Z separation.
        for (idxL in overLH) {
            val sl = lhSegs[idxL]
            val hasThumb = sl.notes.any { it.first == 1 }
            val p = solveLayeredPosturePack(
                Hand.LH, sl.notes, targetZ = if (hasThumb) 0.112 else 0.102,
                targetYBias = if (hasThumb) -0.040 else -0.030, isOver = true,
            )
            lhSegs[idxL] = tuckInactiveThumb(sl.copy(qHover = p.qHover, qReady = p.qReady, qContact = p.qContact, qPress = p.qPress))
            crossOverSegs[Hand.LH]!!.add(idxL)
        }
        for (idxR in underRH) {
            val sr = rhSegs[idxR]
            val p = solveLayeredPosturePack(Hand.RH, sr.notes, targetZ = 0.045, targetYBias = 0.008, isOver = false)
            rhSegs[idxR] = tuckInactiveThumb(sr.copy(qHover = p.qHover, qReady = p.qReady, qContact = p.qContact, qPress = p.qPress))
            crossUnderSegs[Hand.RH]!!.add(idxR)
        }
        for (idxR in overRH - underRH) {
            val sr = rhSegs[idxR]
            val hasThumb = sr.notes.any { it.first == 1 }
            val p = solveLayeredPosturePack(
                Hand.RH, sr.notes, targetZ = if (hasThumb) 0.112 else 0.102,
                targetYBias = if (hasThumb) -0.040 else -0.030, isOver = true,
            )
            rhSegs[idxR] = tuckInactiveThumb(sr.copy(qHover = p.qHover, qReady = p.qReady, qContact = p.qContact, qPress = p.qPress))
            crossOverSegs[Hand.RH]!!.add(idxR)
        }
        for (idxL in underLH - overLH) {
            val sl = lhSegs[idxL]
            val p = solveLayeredPosturePack(Hand.LH, sl.notes, targetZ = 0.045, targetYBias = 0.008, isOver = false)
            lhSegs[idxL] = tuckInactiveThumb(sl.copy(qHover = p.qHover, qReady = p.qReady, qContact = p.qContact, qPress = p.qPress))
            crossUnderSegs[Hand.LH]!!.add(idxL)
        }

        // 6. Apply side-by-side lateral clearance ONLY for non-crossed close pairs.
        val engine = ikSolver.engine
        val dFk = ikSolver.dIk
        val lhRig = rigOf(Hand.LH)
        val rhRig = rigOf(Hand.RH)
        val lhTGeoms = listOf("lh_f1_mc_col", "lh_f1_pp_col", "lh_f1_dp_col").map { engine.geomId(it) }.filter { it >= 0 }
        val rhTGeoms = listOf("rh_f1_mc_col", "rh_f1_pp_col", "rh_f1_dp_col").map { engine.geomId(it) }.filter { it >= 0 }

        for ((idxL, idxR) in normalClosePairs) {
            if (idxL in overLH || idxR in overRH) continue
            val sl = tuckInactiveThumb(lhSegs[idxL])
            val sr = tuckInactiveThumb(rhSegs[idxR])
            lhSegs[idxL] = sl
            rhSegs[idxR] = sr
            val lhHasThumb = sl.notes.any { it.first == 1 }
            val rhHasThumb = sr.notes.any { it.first == 1 }
            var reqGap = if (lhHasThumb && rhHasThumb) 0.126 else if (lhHasThumb || rhHasThumb) 0.112 else 0.104
            for (k in 0 until NJ) dFk.setQpos(lhRig.qposIdx[k], sl.qPress[k])
            for (k in 0 until NJ) dFk.setQpos(rhRig.qposIdx[k], sr.qPress[k])
            dFk.kinematics()
            if (lhTGeoms.isNotEmpty() && rhTGeoms.isNotEmpty()) {
                var overlapX = 0.0
                for (gL in lhTGeoms) {
                    val pl = dFk.geomXpos(gL)
                    for (gR in rhTGeoms) {
                        val pr = dFk.geomXpos(gR)
                        if (abs(pl[1] - pr[1]) < 0.048 && abs(pl[2] - pr[2]) < 0.036) {
                            val deficit = pl[0] - pr[0] + 0.024
                            if (deficit > overlapX) overlapX = deficit
                        }
                    }
                }
                if (overlapX > 0.0) reqGap = max(reqGap, sr.qPress[0] - sl.qPress[0] + overlapX)
            }
            if (sr.qPress[0] - sl.qPress[0] >= reqGap) continue
            val midX = 0.5 * (sl.qPress[0] + sr.qPress[0])
            val lhPrior = sl.qPress.copyOfRange(0, 3)
            val rhPrior = sr.qPress.copyOfRange(0, 3)
            if (idxL !in underLH && idxR in underRH) {
                lhPrior[0] = min(lhPrior[0], sr.qPress[0] - reqGap)
            } else if (idxR !in underRH && idxL in underLH) {
                rhPrior[0] = max(rhPrior[0], sl.qPress[0] + reqGap)
            } else {
                lhPrior[0] = min(lhPrior[0], midX - 0.5 * reqGap)
                rhPrior[0] = max(rhPrior[0], midX + 0.5 * reqGap)
            }
            if (idxL !in underLH) {
                val qLh = ikSolver.getPosturePack(Hand.LH, sl.notes, lhPrior)
                lhSegs[idxL] = tuckInactiveThumb(sl.copy(qHover = qLh.qHover, qReady = qLh.qReady, qContact = qLh.qContact, qPress = qLh.qPress))
            }
            if (idxR !in underRH) {
                val qRh = ikSolver.getPosturePack(Hand.RH, sr.notes, rhPrior)
                rhSegs[idxR] = tuckInactiveThumb(sr.copy(qHover = qRh.qHover, qReady = qRh.qReady, qContact = qRh.qContact, qPress = qRh.qPress))
            }
        }
        applyPostureRefinements()
    }

    /** Small local record used only to iterate over hand pairing data above. */
    private data class Quad(
        val hand: Hand, val other: Hand, val overSet: MutableSet<Int>, val underSet: MutableSet<Int>,
    )

    /** planner._apply_posture_refinements: targeted finger-seam clearances after separation. */
    private fun applyPostureRefinements() {
        val lhSegs = segments[Hand.LH]!!
        for ((i, seg) in lhSegs.withIndex()) {
            val notesSorted = seg.notes.sortedWith(compareBy({ it.first }, { it.second }))
            if (notesSorted.size == 2 && notesSorted[1] == (5 to 35) && notesSorted[0] == (1 to 47)) {
                val qh = seg.qHover.copyOf(); val qr = seg.qReady.copyOf()
                val qc = seg.qContact.copyOf(); val qp = seg.qPress.copyOf()
                for (q in listOf(qh, qr, qc, qp)) {
                    q[0] += 0.0012
                    q[2] += 0.0018
                }
                lhSegs[i] = seg.copy(qHover = qh, qReady = qr, qContact = qc, qPress = qp)
            } else if (notesSorted.any { it.first == 1 && it.second == 65 } && notesSorted.size >= 2 &&
                (notesSorted.last().second - notesSorted.first().second) >= 9
            ) {
                val sl1 = fingerSlice(1)
                val qh = seg.qHover.copyOf(); val qr = seg.qReady.copyOf()
                val qc = seg.qContact.copyOf(); val qp = seg.qPress.copyOf()
                for (q in listOf(qh, qr, qc, qp)) q[sl1.first] += 0.08
                lhSegs[i] = seg.copy(qHover = qh, qReady = qr, qContact = qc, qPress = qp)
            } else if (notesSorted == listOf(1 to 58, 3 to 53)) {
                val sl3 = fingerSlice(3)
                val qh = seg.qHover.copyOf(); val qr = seg.qReady.copyOf()
                val qc = seg.qContact.copyOf(); val qp = seg.qPress.copyOf()
                for (q in listOf(qh, qr, qc, qp)) q[sl3.first] -= 0.18
                lhSegs[i] = seg.copy(qHover = qh, qReady = qr, qContact = qc, qPress = qp)
            }
        }
    }

    // -----------------------------------------------------------------------------------------
    // Trajectory: flight helpers, cross-hand overrides, target_at
    // -----------------------------------------------------------------------------------------

    private fun liftHoverPose(seg: HandSegment, apexDz: Double = 0.0): DoubleArray {
        val q = seg.qHover.copyOf()
        if (apexDz > 0.0) q[2] = min(0.115, q[2] + apexDz)
        return q
    }

    private fun flightDuration(prevSeg: HandSegment, seg: HandSegment): Double {
        val wristShift = hypot(seg.qPress[0] - prevSeg.qPress[0], seg.qPress[1] - prevSeg.qPress[1])
        var tipShift = 0.0
        val prevXy = prevSeg.targetTipXy.associate { it.first to (it.second to it.third) }
        for ((f, tx, ty) in seg.targetTipXy) {
            val p = prevXy[f]
            if (p != null) tipShift = max(tipShift, hypot(tx - p.first, ty - p.second))
        }
        val moveShift = max(wristShift, 0.70 * tipShift)
        if (moveShift <= 0.025) return 0.014
        if (moveShift <= 0.080) return 0.014 + 0.28 * (moveShift - 0.025)
        return min(0.112, max(0.030, 1.95 * sqrt(moveShift / 100.0)))
    }

    /** Pre-boundary lift and post-boundary landing durations for contiguous cross-over flights. */
    private fun crossContiguousFlightWindow(prevSeg: HandSegment, nextSeg: HandSegment): Pair<Double, Double> {
        val durPrev = prevSeg.endSec - prevSeg.startSec
        val durNext = nextSeg.endSec - nextSeg.startSec
        return if (durPrev >= 0.14) {
            min(0.048, 0.25 * durPrev) to min(0.012, max(0.010, 0.45 * durNext))
        } else {
            min(0.012, 0.20 * durPrev) to min(0.052, max(0.025, 0.70 * durNext))
        }
    }

    /** Evaluate a continuous 3-phase vertical-first flight spanning a cross-over boundary. */
    private fun evalCrossContiguousFlight(
        rigH: HandRigIndices,
        prevSeg: HandSegment,
        nextSeg: HandSegment,
        effPre: Double,
        effPost: Double,
        elapsed: Double,
    ): Pair<DoubleArray, DoubleArray> {
        val totalDur = max(effPre + effPost, 1e-4)
        val a = min(1.0, max(0.0, elapsed / totalDur))
        val qHi0 = highClearPose(rigH, prevSeg.qHover, zTarget = 0.158)
        val qHi1 = highClearPose(rigH, nextSeg.qHover, zTarget = 0.158)
        if (a < 0.18) {
            val u = a / 0.18
            val (s, ds) = smoothstep(u)
            return lin(prevSeg.qPress, 1.0 - s, qHi0, s) to scaled(sub(qHi0, prevSeg.qPress), ds / (0.18 * totalDur))
        }
        if (a < 0.72) {
            val u = (a - 0.18) / 0.54
            val (s, ds) = quintic(u)
            return lin(qHi0, 1.0 - s, qHi1, s) to scaled(sub(qHi1, qHi0), ds / (0.54 * totalDur))
        }
        val u = (a - 0.72) / 0.28
        val (s, ds) = smoothstep(u)
        return lin(qHi1, 1.0 - s, nextSeg.qPress, s) to scaled(sub(nextSeg.qPress, qHi1), ds / (0.28 * totalDur))
    }

    private fun inCrossTransition(hand: Hand, t: Double): Boolean {
        val segs = segments[hand]!!
        if (segs.isEmpty()) return false
        val idx = segIndexAt(hand, t)
        if (idx < 0) return 0 in crossHandoffEnterSegs[hand]!!
        val seg = segs[idx]
        if (idx in crossRetreatSegs[hand]!! && idx !in crossUnderSegs[hand]!! && t >= seg.endSec - 0.015) return true
        if (idx in crossHandoffEnterSegs[hand]!! && seg.startSec <= t && t < seg.startSec + 0.022) return true
        if (idx + 1 < segs.size && seg.endSec <= t && t < segs[idx + 1].startSec && idx in crossFlightGaps[hand]!!) return true
        if (seg.startSec <= t && t < seg.endSec) {
            if (idx + 1 < segs.size && abs(segs[idx + 1].startSec - seg.endSec) < 1e-5 &&
                (idx in crossOverSegs[hand]!! || (idx + 1) in crossOverSegs[hand]!!)
            ) {
                val effPre = crossContiguousFlightWindow(seg, segs[idx + 1]).first
                if ((seg.endSec - t) <= effPre + 0.004) return true
            }
            if (idx > 0 && abs(segs[idx - 1].endSec - seg.startSec) < 1e-5 &&
                ((idx - 1) in crossOverSegs[hand]!! || idx in crossOverSegs[hand]!!)
            ) {
                val effPost = crossContiguousFlightWindow(segs[idx - 1], seg).second
                if ((t - seg.startSec) < max(0.056, effPost + 0.004)) return true
            }
        }
        if (idx in crossUnderSegs[hand]!! && idx == segs.size - 1 && t >= seg.endSec) return true
        return false
    }

    /**
     * Trajectory overrides for cross-hand layering, high-arc flights and handoffs.
     * Returns null when no override applies (caller falls back to the normal target_at logic).
     */
    private fun crossTargetAt(hand: Hand, t: Double): Pair<DoubleArray, DoubleArray>? {
        val segs = segments[hand]!!
        if (segs.isEmpty()) return null
        val rigH = rigOf(hand)
        val other = hand.other
        val idx = segIndexAt(hand, t)
        val zeros = DoubleArray(NJ)

        if (idx < 0) {
            val first = segs[0]
            val dtBefore = first.startSec - t
            if (dtBefore > 0.015) {
                for (oseg in segments[other]!!) {
                    if (oseg.startSec < first.startSec - 0.05 && oseg.startSec <= t + 0.05 && oseg.endSec >= t - 0.01) {
                        if (abs(first.qHover[0] - oseg.qPress[0]) < 0.140) {
                            val shift = if (hand == Hand.RH) 0.13 else -0.13
                            val zTgt = if (0 in crossUnderSegs[hand]!!) 0.060 else 0.140
                            return highClearPose(rigH, first.qHover, zTarget = zTgt, shiftX = shift) to zeros
                        }
                    }
                }
            }
            if (0 in crossHandoffEnterSegs[hand]!!) {
                val shift = if (hand == Hand.RH) 0.035 else -0.035
                return highClearPose(rigH, first.qHover, zTarget = 0.056, shiftX = shift) to zeros
            }
            return null
        }

        val seg = segs[idx]
        // Under-hand after its last segment stays low and retreats laterally away from the crossed hand.
        if (idx == segs.size - 1 && t >= seg.endSec && idx in crossUnderSegs[hand]!!) {
            val shift = crossUnderRetreatSign[hand]!! * 0.10
            val qLowRet = highClearPose(rigH, seg.qHover, zTarget = 0.055, shiftX = shift)
            qLowRet[2] = 0.055
            val dtA = t - seg.endSec
            if (dtA < 0.040) {
                val a = dtA / 0.040
                val (s, ds) = smoothstep(a)
                return lin(seg.qHover, 1.0 - s, qLowRet, s) to scaled(sub(qLowRet, seg.qHover), ds / 0.040)
            }
            return qLowRet to zeros
        }

        // Outgoing hand in a cross-hand same-key handoff lifts straight up cleanly before release.
        if (idx in crossRetreatSegs[hand]!! && idx !in crossUnderSegs[hand]!!) {
            if (seg.startSec <= t && t < seg.endSec && (seg.endSec - t) <= 0.011) {
                val qHi = highClearPose(rigH, seg.qHover, zTarget = 0.155)
                val a = (0.011 - (seg.endSec - t)) / 0.011
                val (s, ds) = smoothstep(a)
                return lin(seg.qPress, 1.0 - s, qHi, s) to scaled(sub(qHi, seg.qPress), ds / 0.011)
            }
            if (idx == segs.size - 1 && t >= seg.endSec) {
                val shift = if (hand == Hand.LH) -0.11 else 0.11
                val qRet = highClearPose(rigH, seg.qHover, zTarget = 0.155, shiftX = shift)
                val dtA = t - seg.endSec
                if (dtA < 0.025) {
                    val a = dtA / 0.025
                    val (s, ds) = smoothstep(a)
                    val qUp = highClearPose(rigH, seg.qHover, zTarget = 0.155)
                    return lin(qUp, 1.0 - s, qRet, s) to scaled(sub(qRet, qUp), ds / 0.025)
                }
                return qRet to zeros
            }
        }

        // Entering hand in a cross-hand same-key handoff pauses briefly while retreating hand clears.
        if (idx in crossHandoffEnterSegs[hand]!!) {
            if (seg.startSec <= t && t < seg.startSec + 0.018) {
                val dtS = t - seg.startSec
                val shift = if (hand == Hand.RH) 0.022 else -0.022
                val qWait = highClearPose(rigH, seg.qHover, zTarget = 0.056, shiftX = shift)
                if (dtS < 0.005) return qWait to zeros
                val a = (dtS - 0.005) / 0.013
                val (s, ds) = smoothstep(a)
                return lin(qWait, 1.0 - s, seg.qPress, s) to scaled(sub(seg.qPress, qWait), ds / 0.013)
            }
        }

        // High-arc gap flight over the active opposite hand with settled pre-drop onto the target.
        if (idx + 1 < segs.size && seg.endSec <= t && t < segs[idx + 1].startSec) {
            if (idx in crossFlightGaps[hand]!!) {
                val nextSeg = segs[idx + 1]
                val gap = nextSeg.startSec - seg.endSec
                val dtA = t - seg.endSec
                val dtB = nextSeg.startSec - t
                val qHi0 = highClearPose(rigH, seg.qHover, zTarget = 0.152)
                val qHi1 = highClearPose(rigH, nextSeg.qHover, zTarget = 0.145)
                val liftSec = min(0.022, 0.14 * gap)
                val preDrop = min(0.055, 0.32 * gap)
                if (dtA < liftSec) {
                    val den = max(liftSec, 1e-4)
                    val a = dtA / den
                    val (s, ds) = smoothstep(a)
                    val qStart = if (idx in crossRetreatSegs[hand]!!) qHi0 else seg.qHover
                    return lin(qStart, 1.0 - s, qHi0, s) to scaled(sub(qHi0, qStart), ds / den)
                }
                val moveEnd = max(liftSec + 0.010, gap - preDrop)
                if (dtA < moveEnd) {
                    val dur = moveEnd - liftSec
                    val a = min(1.0, (dtA - liftSec) / max(dur, 1e-4))
                    val (s, ds) = quintic(a)
                    val q = lin(qHi0, 1.0 - s, qHi1, s)
                    val qd = scaled(sub(qHi1, qHi0), ds / max(dur, 1e-4))
                    q[2] = min(rigH.qHi[2], q[2] + 0.012 * mathSinArch(a))
                    return q to qd
                }
                val rem = gap - moveEnd
                val a = min(1.0, (rem - dtB) / max(rem, 1e-4))
                val (s, ds) = smoothstep(a)
                return lin(qHi1, 1.0 - s, nextSeg.qReady, s) to scaled(sub(nextSeg.qReady, qHi1), ds / max(rem, 1e-4))
            }
        }

        // Contiguous transition entering/leaving a crossed over-hand segment.
        if (seg.startSec <= t && t < seg.endSec) {
            if (idx + 1 < segs.size && abs(segs[idx + 1].startSec - seg.endSec) < 1e-5 &&
                (idx in crossOverSegs[hand]!! || (idx + 1) in crossOverSegs[hand]!!)
            ) {
                val nextSeg = segs[idx + 1]
                val (effPre, effPost) = crossContiguousFlightWindow(seg, nextSeg)
                val dtE = seg.endSec - t
                if (dtE <= effPre) {
                    return evalCrossContiguousFlight(rigH, seg, nextSeg, effPre, effPost, effPre - dtE)
                }
            }
            if (idx > 0 && abs(segs[idx - 1].endSec - seg.startSec) < 1e-5 &&
                ((idx - 1) in crossOverSegs[hand]!! || idx in crossOverSegs[hand]!!) &&
                seg.heldFromPrev.isEmpty() && seg.subBridgeFromPrev == null
            ) {
                val prevSeg = segs[idx - 1]
                val (effPre, effPost) = crossContiguousFlightWindow(prevSeg, seg)
                val dtS = t - seg.startSec
                if (dtS < effPost) {
                    return evalCrossContiguousFlight(rigH, prevSeg, seg, effPre, effPost, effPre + dtS)
                }
                // Hold landed cross-over posture rather than falling through into a duplicate hover flight.
                val nextSeg = if (idx + 1 < segs.size) segs[idx + 1] else null
                if (nextSeg != null && abs(nextSeg.startSec - seg.endSec) < 1e-5) {
                    val dtE = seg.endSec - t
                    val outLead = max(max(PRE_ATTACK_SEC, earlyLiftLeadSec(seg, nextSeg)), seg.resetLeadSec)
                    if (dtE <= outLead) return null
                }
                return seg.qPress.copyOf() to zeros
            }
        }
        return null
    }

    /**
     * desired hand target posture (q_des, qd_des) at time t.  planner.DualHandMotionPlanner.target_at.
     */
    fun targetAt(hand: Hand, t: Double): Pair<DoubleArray, DoubleArray> {
        val segs = segments[hand]!!
        val qRest = restQpos[hand]!!
        val zeros = DoubleArray(NJ)
        if (segs.isEmpty()) return qRest.copyOf() to zeros

        // Cold window mid-note landing: hover above keys and smoothly strike within pre-roll.
        val cold = coldStartSec
        if (cold != null) {
            val dtCold = t - cold
            if (dtCold >= 0.0 && dtCold < COLD_DESCEND_SEC) {
                for (seg in segs) {
                    if (seg.startSec <= t && t < seg.endSec && seg.startSec < cold + 0.030) {
                        val half = 0.5 * COLD_DESCEND_SEC
                        if (dtCold < half) {
                            val (s, ds) = smoothstep(dtCold / half)
                            return lin(seg.qHover, 1.0 - s, seg.qReady, s) to
                                scaled(sub(seg.qReady, seg.qHover), ds / half)
                        }
                        val (s, ds) = smoothstep((dtCold - half) / half)
                        return lin(seg.qReady, 1.0 - s, seg.qPress, s) to
                            scaled(sub(seg.qPress, seg.qReady), ds / half)
                    }
                }
            }
        }

        crossTargetAt(hand, t)?.let { return it }

        val first = segs[0]
        if (t < first.startSec) {
            val dtToFirst = first.startSec - t
            if (dtToFirst <= PRE_ATTACK_SEC) {
                val a = (PRE_ATTACK_SEC - dtToFirst) / PRE_ATTACK_SEC
                return lin(first.qHover, 1.0 - a, first.qReady, a) to
                    scaled(sub(first.qReady, first.qHover), 1.0 / PRE_ATTACK_SEC)
            }
            if (dtToFirst <= 0.35) return first.qHover.copyOf() to zeros
            return qRest.copyOf() to zeros
        }

        var idx = segIndexAt(hand, t)
        if (idx < 0) idx = 0
        val seg = segs[idx]

        if (seg.startSec <= t && t < seg.endSec) {
            val dtSinceStart = t - seg.startSec
            val dtToEnd = seg.endSec - t
            val prevSeg = if (idx > 0 && abs(segs[idx - 1].endSec - seg.startSec) < 1e-5) segs[idx - 1] else null
            val nextSeg = if (idx + 1 < segs.size) segs[idx + 1] else null
            val nextContiguous = nextSeg != null && abs(nextSeg.startSec - seg.endSec) < 1e-5

            // 1. Silent substitution release bridge -> clean next posture.
            if (prevSeg != null && seg.subBridgeFromPrev != null) {
                val subRelDur = 0.026
                if (dtSinceStart < subRelDur) {
                    val a = dtSinceStart / subRelDur
                    val (s, ds) = smoothstep(a)
                    return lin(seg.subBridgeFromPrev, 1.0 - s, seg.qPress, s) to
                        scaled(sub(seg.qPress, seg.subBridgeFromPrev), ds / subRelDur)
                }
            }

            // 2. Same-key repeated strike early rebound lift at tail of outgoing segment.
            if (seg.resetLeadSec > 0.0 && nextSeg != null && dtToEnd <= seg.resetLeadSec) {
                val liftDur = max(0.008, seg.resetLeadSec - seg.plungeLeadSec)
                val dtInLead = seg.resetLeadSec - dtToEnd
                val shiftNext = hypot(nextSeg.qPress[0] - seg.qPress[0], nextSeg.qPress[1] - seg.qPress[1])
                val nextFsR = nextSeg.notes.map { it.first }.toSet()
                val anyBlackRep = seg.notes.any { isBlackKey(it.second) } || nextSeg.notes.any { isBlackKey(it.second) }
                val trappedWhiteRep = seg.notes.filter { it.first >= 2 && it.first !in nextFsR && !isBlackKey(it.second) }.map { it.first }
                val prevFsR = seg.notes.map { it.first }.toSet()
                var qMidLift = seg.qPress.copyOf()
                for (f in seg.resetOutFingers) {
                    val sl = fingerSlice(f)
                    if (nextSeg.heldFromPrev.isNotEmpty()) {
                        // Held-bass repeat: flick only the repeated finger up while keeping held note down.
                        assignRange(qMidLift, sl, copyRange(seg.qHover, sl))
                        if (f >= 2) qMidLift[sl.first + 1] = min(qMidLift[sl.first + 1], -0.25)
                    } else {
                        assignRange(qMidLift, sl, copyRange(if (f in nextFsR) seg.qHover else nextSeg.qHover, sl))
                    }
                }
                if (nextSeg.heldFromPrev.isEmpty()) {
                    for (fNew in nextFsR - prevFsR) qMidLift[fingerSlice(fNew).first] = nextSeg.qHover[fingerSlice(fNew).first]
                    if (anyBlackRep && trappedWhiteRep.isNotEmpty() && shiftNext <= 0.025) {
                        qMidLift[2] = max(seg.qPress[2] + 0.018, 0.082)
                        for (fw in trappedWhiteRep) {
                            val slW = fingerSlice(fw)
                            qMidLift[slW.first + 1] = -0.52
                            qMidLift[slW.first + 2] = max(seg.qPress[slW.first + 2], 1.35)
                            qMidLift[slW.first + 3] = 0.35
                        }
                    } else {
                        qMidLift[2] = max(seg.qPress[2], nextSeg.qHover[2] - 0.008)
                    }
                }
                if (shiftNext > 0.025) {
                    // Shifted repeat/re-finger: transition smoothly into hover transport.
                    val qH0 = liftHoverPose(seg, nextSeg.hoverApexDzM)
                    val qH1 = liftHoverPose(nextSeg, nextSeg.hoverApexDzM)
                    val qHandoff = lin(qH0, 0.38, qH1, 0.62)
                    if (dtInLead < liftDur) {
                        val aL = dtInLead / liftDur
                        val (sL, dsL) = smoothstep(aL)
                        return lin(seg.qPress, 1.0 - sL, qH0, sL) to scaled(sub(qH0, seg.qPress), dsL / liftDur)
                    }
                    val moveDur = max(0.004, seg.resetLeadSec - liftDur)
                    val aP = (dtInLead - liftDur) / moveDur
                    val (sP, dsP) = smoothstep(aP)
                    return lin(qH0, 1.0 - sP, qHandoff, sP) to scaled(sub(qHandoff, qH0), dsP / moveDur)
                }
                val fingerSwapBlack = seg.notes.any { (f, m) ->
                    nextSeg.notes.any { (f2, m2) -> isBlackKey(m) && f != f2 && m == m2 }
                }
                val sharedBlackRep = nextSeg.heldFromPrev.isEmpty() && !fingerSwapBlack &&
                    seg.notes.any { isBlackKey(it.second) && nextSeg.notes.any { n -> it.second == n.second } }
                if (sharedBlackRep && qMidLift[2] < seg.qPress[2] + 0.015) {
                    qMidLift = qMidLift.copyOf()
                    qMidLift[2] = seg.qPress[2] + 0.015
                }
                val qPlungeReady = if (nextSeg.heldFromPrev.isNotEmpty() ||
                    (anyBlackRep && trappedWhiteRep.isNotEmpty()) ||
                    (sharedBlackRep && nextSeg.qReady[2] < seg.qPress[2] + 0.006)
                ) qMidLift.copyOf() else nextSeg.qReady.copyOf()
                if (dtInLead < liftDur) {
                    val aL = dtInLead / liftDur
                    val (sL, dsL) = smoothstep(aL)
                    return lin(seg.qPress, 1.0 - sL, qMidLift, sL) to scaled(sub(qMidLift, seg.qPress), dsL / liftDur)
                }
                val plungeDur = max(0.004, seg.plungeLeadSec)
                val aP = (dtInLead - liftDur) / plungeDur
                return lin(qMidLift, 1.0 - aP, qPlungeReady, aP) to scaled(sub(qPlungeReady, qMidLift), 1.0 / plungeDur)
            }

            // 3. Pre-align / substitution pre-land / early release lift-headstart before contiguous next segment.
            if (nextContiguous && nextSeg != null) {
                if (nextSeg.subBridgeFromPrev != null) {
                    val subPreDur = 0.030
                    if (dtToEnd <= subPreDur) {
                        val a = (subPreDur - dtToEnd) / subPreDur
                        val (s, ds) = smoothstep(a)
                        return lin(seg.qPress, 1.0 - s, nextSeg.subBridgeFromPrev, s) to
                            scaled(sub(nextSeg.subBridgeFromPrev, seg.qPress), ds / subPreDur)
                    }
                } else {
                    val leadDur = earlyLiftLeadSec(seg, nextSeg)
                    val earlyCond = nextSeg.heldFromPrev.isEmpty() && (seg.endSec - seg.startSec) >= 0.085 &&
                        dtToEnd <= leadDur &&
                        (norm(sub(nextSeg.qPress.copyOfRange(0, 2), seg.qPress.copyOfRange(0, 2))) > 0.014 ||
                            seg.notes.any { isBlackKey(it.second) } || nextSeg.notes.any { isBlackKey(it.second) } ||
                            isThumbCrossing(hand, seg, nextSeg))
                    if (earlyCond) {
                        val aE = (leadDur - dtToEnd) / leadDur
                        val (sE, dsE) = smoothstep(aE)
                        val isCrossE = isThumbCrossing(hand, seg, nextSeg)
                        val qPreStart = if (isCrossE) seg.qPress.copyOf() else preAlignPose(seg, nextSeg)
                        val qH0 = liftHoverPose(seg, nextSeg.hoverApexDzM)
                        val qH1 = liftHoverPose(nextSeg, nextSeg.hoverApexDzM)
                        val hBlend = aE * 0.72
                        val qTargetEarly = lin(qH0, 1.0 - hBlend, qH1, hBlend)
                        val q = lin(qPreStart, 1.0 - sE, qTargetEarly, sE)
                        val qd = scaled(sub(qTargetEarly, qPreStart), dsE / leadDur)
                        if (!isCrossE && seg.notes.any { isBlackKey(it.second) }) {
                            // Retract deeply flexed departing white fingers before sweeping XY.
                            val nextNoteByF = nextSeg.notes.toMap()
                            val trappedEarly = seg.notes.filter { (fS, mS) ->
                                fS >= 2 && !isBlackKey(mS) && seg.qPress[12 + (fS - 2) * 4 + 1] > 0.50 &&
                                    nextNoteByF[fS] != mS
                            }.map { it.first }
                            if (trappedEarly.isNotEmpty()) {
                                for (fS in trappedEarly) {
                                    val slS = fingerSlice(fS)
                                    q[slS.first + 1] = linPart(qPreStart[slS.first + 1], -0.52, sE)
                                    q[slS.first + 2] = linPart(qPreStart[slS.first + 2], max(qPreStart[slS.first + 2], 1.35), sE)
                                }
                                if (aE < 0.45) {
                                    q[0] = qPreStart[0]; q[1] = qPreStart[1]; qd[0] = 0.0; qd[1] = 0.0
                                }
                            }
                        }
                        if (!isCrossE && (seg.endSec - seg.startSec) >= 0.20 &&
                            norm(sub(nextSeg.qPress.copyOfRange(0, 2), seg.qPress.copyOfRange(0, 2))) > 0.080
                        ) {
                            val aZ = min(1.0, (leadDur - dtToEnd) / 0.006)
                            q[2] = (1.0 - aZ) * qPreStart[2] + aZ * qH0[2]
                            qd[2] = if (aZ < 1.0) (qH0[2] - qPreStart[2]) / 0.006 else 0.0
                        }
                        return q to qd
                    } else if (dtToEnd <= PRE_ATTACK_SEC) {
                        val a = (PRE_ATTACK_SEC - dtToEnd) / PRE_ATTACK_SEC
                        val (sPre, _) = smoothstep(min(1.0, a * 1.3))
                        val qTarget = if (nextSeg.heldFromPrev.isEmpty() && nextSeg.subBridgeFromPrev == null &&
                            isThumbCrossing(hand, seg, nextSeg)
                        ) seg.qPress.copyOf() else preAlignPose(seg, nextSeg)
                        return lin(seg.qPress, 1.0 - sPre, qTarget, sPre) to zeros
                    }
                }
            }

            // 4. Contiguous attack transitions (repeats, held chords, black crossings, thumb-under, leaps).
            if (prevSeg != null) {
                val wristShift = hypot(seg.qPress[0] - prevSeg.qPress[0], seg.qPress[1] - prevSeg.qPress[1])
                if (prevSeg.resetLeadSec > 0.0 && wristShift <= 0.025) {
                    val reattackDur = 0.010
                    if (dtSinceStart < reattackDur) {
                        val qReadyR: DoubleArray
                        if (seg.heldFromPrev.isNotEmpty()) {
                            qReadyR = seg.qPress.copyOf()
                            for (fR in prevSeg.resetOutFingers) {
                                val slR = fingerSlice(fR)
                                assignRange(qReadyR, slR, copyRange(seg.qReady, slR))
                            }
                        } else {
                            qReadyR = seg.qReady.copyOf()
                        }
                        val a = dtSinceStart / reattackDur
                        val (s, ds) = smoothstep(a)
                        return lin(qReadyR, 1.0 - s, seg.qPress, s) to scaled(sub(seg.qPress, qReadyR), ds / reattackDur)
                    }
                    return seg.qPress.copyOf() to zeros
                }

                if (seg.heldFromPrev.isNotEmpty()) {
                    val prevFs = prevSeg.notes.map { it.first }.toSet()
                    val curFs = seg.notes.map { it.first }.toSet()
                    val departing = prevFs - curFs
                    val entering = curFs - seg.heldFromPrev.map { it.first }.toSet()
                    val yawDelta = abs(seg.qPress[5] - prevSeg.qPress[5])
                    val needsDepartLift = departing.isNotEmpty() &&
                        (yawDelta > 0.12 || abs(seg.qPress[2] - prevSeg.qPress[2]) > 0.004)
                    val heldRamp = if (needsDepartLift) 0.042 else 0.034
                    if (dtSinceStart < heldRamp) {
                        if (needsDepartLift) {
                            // Lift departing fingers straight up first before twisting wrist or dropping Z.
                            val departPhase = 0.016
                            if (dtSinceStart < departPhase) {
                                val uD = dtSinceStart / departPhase
                                val (sD, _) = smoothstep(uD)
                                val q = prevSeg.qPress.copyOf()
                                val qd = DoubleArray(NJ)
                                for (fd in departing) {
                                    val sl = fingerSlice(fd)
                                    assignRange(q, sl, lin(copyRange(prevSeg.qPress, sl), 1.0 - sD, copyRange(seg.qHover, sl), sD))
                                }
                                for (fe in entering) {
                                    val sl = fingerSlice(fe)
                                    assignRange(q, sl, lin(copyRange(prevSeg.qPress, sl), 1.0 - sD, copyRange(seg.qHover, sl), sD))
                                }
                                return q to qd
                            }
                            val uR = (dtSinceStart - departPhase) / (heldRamp - departPhase)
                            val (sR, dsR) = smoothstep(uR)
                            val qBase = prevSeg.qPress.copyOf()
                            for (fd in departing) {
                                val sl = fingerSlice(fd)
                                assignRange(qBase, sl, copyRange(seg.qHover, sl))
                            }
                            for (fe in entering) {
                                val sl = fingerSlice(fe)
                                assignRange(qBase, sl, copyRange(seg.qHover, sl))
                            }
                            return lin(qBase, 1.0 - sR, seg.qPress, sR) to
                                scaled(sub(seg.qPress, qBase), dsR / (heldRamp - departPhase))
                        }
                        val qFrom = preAlignPose(prevSeg, seg)
                        var q: DoubleArray
                        var qd: DoubleArray
                        if (seg.heldMid != null) {
                            if ((prevSeg.endSec - prevSeg.startSec) >= 0.032) {
                                val ah = dtSinceStart / heldRamp
                                val (sh, dsh) = smoothstep(ah)
                                q = lin(qFrom, 1.0 - sh, seg.qPress, sh)
                                qd = scaled(sub(seg.qPress, qFrom), dsh / heldRamp)
                            } else {
                                val a = dtSinceStart / heldRamp
                                if (a < 0.50) {
                                    val (s1, ds1) = smoothstep(a / 0.50)
                                    q = lin(qFrom, 1.0 - s1, seg.heldMid, s1)
                                    qd = scaled(sub(seg.heldMid, qFrom), ds1 / (0.50 * heldRamp))
                                } else {
                                    val (s2, ds2) = smoothstep((a - 0.50) / 0.50)
                                    q = lin(seg.heldMid, 1.0 - s2, seg.qPress, s2)
                                    qd = scaled(sub(seg.qPress, seg.heldMid), ds2 / (0.50 * heldRamp))
                                }
                            }
                        } else {
                            val a = dtSinceStart / heldRamp
                            val (s, ds) = smoothstep(a)
                            q = lin(qFrom, 1.0 - s, seg.qPress, s)
                            qd = scaled(sub(seg.qPress, qFrom), ds / heldRamp)
                        }
                        val yawD2 = abs(seg.qPress[5] - prevSeg.qPress[5])
                        val rollD = abs(seg.qPress[3] - prevSeg.qPress[3])
                        if ((departing.isNotEmpty() || yawD2 > 0.12) && entering.isNotEmpty() && dtSinceStart < 0.032) {
                            // Lift departing fingers & wait for large wrist yaw rotation before dropping entering fingers.
                            val adjacent = departing.any { fd -> entering.any { fe -> abs(fd - fe) <= 1 } }
                            val enterDelay = if (adjacent || yawD2 > 0.12) 0.022 else 0.012
                            val q2 = q.copyOf()
                            val qd2 = qd.copyOf()
                            if (departing.isNotEmpty() && (yawD2 > 0.22 || rollD > 0.20) && dtSinceStart < 0.018) {
                                for (k in 0..7) {
                                    q2[k] = prevSeg.qPress[k]
                                    qd2[k] = 0.0
                                }
                            }
                            val liftS = min(1.0, dtSinceStart / enterDelay)
                            for (fd in departing) {
                                val sl = fingerSlice(fd)
                                for (i in sl) {
                                    q2[i] = (1.0 - liftS) * prevSeg.qPress[i] + liftS * seg.qHover[i]
                                    qd2[i] = 0.0
                                }
                            }
                            if (dtSinceStart < enterDelay) {
                                for (fe in entering) {
                                    val sl = fingerSlice(fe)
                                    assignRange(q2, sl, copyRange(seg.qHover, sl))
                                    for (i in sl) qd2[i] = 0.0
                                }
                            }
                            q = q2
                            qd = qd2
                        }
                        return q to qd
                    }
                    return seg.qPress.copyOf() to zeros
                }

                // Non-held note change: decide whether a hover clearance flight is needed.
                val anyBlack = prevSeg.notes.any { isBlackKey(it.second) } || seg.notes.any { isBlackKey(it.second) }
                val isCross = isThumbCrossing(hand, prevSeg, seg)
                val prevFsT = prevSeg.notes.map { it.first }.toSet()
                val curFsT = seg.notes.map { it.first }.toSet()
                val fastDisjointOctave = wristShift <= 0.016 && !isCross && (seg.endSec - seg.startSec) <= 0.080 &&
                    (prevFsT intersect curFsT).isEmpty() && minSemitoneDistance(prevSeg.notes, seg.notes) >= 5
                val needsHoverFlight = !fastDisjointOctave &&
                    (wristShift > 0.014 || anyBlack || isCross || seg.hoverApexDzM > 0.0)

                if (needsHoverFlight) {
                    var flightDur = flightDuration(prevSeg, seg)
                    val hadEarlyLift = abs(prevSeg.endSec - seg.startSec) < 1e-5 && (
                        (prevSeg.resetLeadSec > 0.0 && wristShift > 0.025) ||
                            ((prevSeg.endSec - prevSeg.startSec) >= 0.085 && prevSeg.resetLeadSec == 0.0 && (
                                wristShift > 0.014 || prevSeg.notes.any { isBlackKey(it.second) } ||
                                    seg.notes.any { isBlackKey(it.second) } || isCross
                                ))
                        )
                    if (hadEarlyLift) flightDur = max(if (wristShift > 0.080) 0.040 else 0.013, flightDur - 0.012)
                    val segDur = seg.endSec - seg.startSec
                    if (segDur < flightDur + 0.025) flightDur = max(0.013, 0.55 * segDur)
                    if (dtSinceStart < flightDur) {
                        val a = dtSinceStart / flightDur
                        val qH0 = liftHoverPose(prevSeg, seg.hoverApexDzM)
                        val qH1 = liftHoverPose(seg, seg.hoverApexDzM)
                        if (hadEarlyLift) {
                            // Continue from the early-lift handoff pose without reversing back down.
                            val qStart = lin(qH0, 0.44, qH1, 0.56)
                            val tHoriz = if (wristShift > 0.080) 0.64 else 0.34
                            if (a < tHoriz) {
                                val u2 = a / tHoriz
                                val (s2, ds2) = quintic(u2)
                                val q = lin(qStart, 1.0 - s2, qH1, s2)
                                val qd = scaled(sub(qH1, qStart), ds2 / (tHoriz * flightDur))
                                if (wristShift > 0.060) {
                                    qd[0] *= 0.85
                                    qd[1] *= 0.85
                                }
                                if (isCross) q[2] = min(0.118, q[2] + 0.006 * mathSinArch(u2))
                                return q to qd
                            }
                            val u3 = (a - tHoriz) / (1.0 - tHoriz)
                            val (s3, ds3) = smoothstep(u3)
                            return lin(qH1, 1.0 - s3, seg.qPress, s3) to
                                scaled(sub(seg.qPress, qH1), ds3 / ((1.0 - tHoriz) * flightDur))
                        }
                        // Phase 1 (0..0.18): lift vertically clear above black keys before moving X/Y.
                        if (a < 0.18) {
                            val u1 = a / 0.18
                            val (s1, ds1) = smoothstep(u1)
                            return lin(prevSeg.qPress, 1.0 - s1, qH0, s1) to
                                scaled(sub(qH0, prevSeg.qPress), ds1 / (0.18 * flightDur))
                        }
                        // Phase 2 (0.18..t_p2_end): minimum-jerk quintic transport at hover height.
                        val tP2End = if (wristShift > 0.080) 0.68 else 0.60
                        if (a < tP2End) {
                            val u2 = (a - 0.18) / (tP2End - 0.18)
                            val (s2, ds2) = quintic(u2)
                            val q = lin(qH0, 1.0 - s2, qH1, s2)
                            val qd = scaled(sub(qH1, qH0), ds2 / ((tP2End - 0.18) * flightDur))
                            if (wristShift > 0.060) {
                                qd[0] *= 0.85
                                qd[1] *= 0.85
                            }
                            if (isCross) q[2] = min(0.118, q[2] + 0.008 * mathSinArch(u2))
                            return q to qd
                        }
                        // Phase 3 (t_p2_end..1.00): clean vertical plunge onto destination key.
                        val u3 = (a - tP2End) / (1.0 - tP2End)
                        val (s3, ds3) = smoothstep(u3)
                        return lin(qH1, 1.0 - s3, seg.qPress, s3) to
                            scaled(sub(seg.qPress, qH1), ds3 / ((1.0 - tP2End) * flightDur))
                    }
                    return seg.qPress.copyOf() to zeros
                }

                // Small close white-to-white step (already pre-aligned): direct clean drop.
                if (dtSinceStart < PRESS_RAMP_SEC) {
                    val a = dtSinceStart / PRESS_RAMP_SEC
                    val (s, ds) = smoothstep(a)
                    val qFrom = preAlignPose(prevSeg, seg)
                    return lin(qFrom, 1.0 - s, seg.qPress, s) to scaled(sub(seg.qPress, qFrom), ds / PRESS_RAMP_SEC)
                }
                return seg.qPress.copyOf() to zeros
            }

            // First note or entry after rest/gap: accelerate cleanly from q_ready into q_press.
            val entryRamp = if (idx == 0) 0.028 else PRESS_RAMP_SEC
            if (dtSinceStart < entryRamp) {
                val a = dtSinceStart / entryRamp
                val (s, ds) = smoothstep(a)
                return lin(seg.qReady, 1.0 - s, seg.qPress, s) to scaled(sub(seg.qPress, seg.qReady), ds / entryRamp)
            }
            return seg.qPress.copyOf() to zeros
        }

        // In gap between segs[idx] and segs[idx + 1].
        if (idx + 1 < segs.size && seg.endSec <= t && t < segs[idx + 1].startSec) {
            val nextSeg = segs[idx + 1]
            val gap = nextSeg.startSec - seg.endSec
            val dtAfter = t - seg.endSec
            val dtBefore = nextSeg.startSec - t

            if (seg.resetLeadSec > 0.0 && gap > 0.0) {
                if (dtBefore <= 0.008) return nextSeg.qReady.copyOf() to zeros
                return liftHoverPose(seg, 0.0) to zeros
            }

            val shift = hypot(nextSeg.qPress[0] - seg.qPress[0], nextSeg.qPress[1] - seg.qPress[1])
            val preDrop = min(if (shift > 0.045) 0.010 else 0.024, 0.30 * gap)
            if (gap <= 0.35) {
                val liftSec = min(if (shift > 0.045) 0.008 else 0.014, gap * 0.16)
                val qH0 = liftHoverPose(seg, 0.004)
                val qH1 = liftHoverPose(nextSeg, 0.004)
                if (dtAfter < liftSec) return qH0 to zeros
                val moveEnd = max(liftSec + 0.012, gap - preDrop)
                if (dtAfter < moveEnd) {
                    val dur = moveEnd - liftSec
                    val a = min(1.0, (dtAfter - liftSec) / max(dur, 1e-4))
                    val (s, ds) = quintic(a)
                    val q = lin(qH0, 1.0 - s, qH1, s)
                    val qd = scaled(sub(qH1, qH0), ds / max(dur, 1e-4))
                    if (shift > 0.045) {
                        qd[0] *= 0.20
                        qd[1] *= 0.20
                    }
                    return q to qd
                }
                if (dtBefore <= preDrop && gap > moveEnd) {
                    val rem = gap - moveEnd
                    val a = (rem - dtBefore) / max(rem, 1e-4)
                    val (s, ds) = smoothstep(a)
                    val qAnt = lin(nextSeg.qReady, 0.85, nextSeg.qContact, 0.15)
                    return lin(nextSeg.qHover, 1.0 - s, qAnt, s) to scaled(sub(qAnt, nextSeg.qHover), ds / max(rem, 1e-4))
                }
                return nextSeg.qHover.copyOf() to zeros
            }

            if (dtBefore <= PRE_ATTACK_SEC && gap >= PRE_ATTACK_SEC) {
                val a = (PRE_ATTACK_SEC - dtBefore) / PRE_ATTACK_SEC
                val (s, ds) = smoothstep(a)
                val qAnt = lin(nextSeg.qReady, 0.85, nextSeg.qContact, 0.15)
                return lin(nextSeg.qHover, 1.0 - s, qAnt, s) to scaled(sub(qAnt, nextSeg.qHover), ds / PRE_ATTACK_SEC)
            }

            if (dtAfter < RELEASE_LIFT_SEC) return seg.qHover.copyOf() to zeros
            if (dtAfter < RELEASE_LIFT_SEC + REST_RETURN_SEC && dtBefore > 0.25) {
                val a = (dtAfter - RELEASE_LIFT_SEC) / REST_RETURN_SEC
                return lin(seg.qHover, 1.0 - a, qRest, a) to zeros
            }
            if (dtBefore <= 0.22) {
                val dur = max(0.05, 0.22 - PRE_ATTACK_SEC)
                val a = min(1.0, (0.22 - dtBefore) / dur)
                return lin(qRest, 1.0 - a, nextSeg.qHover, a) to zeros
            }
            return qRest.copyOf() to zeros
        }

        val last = segs.last()
        val dtAfterLast = t - last.endSec
        if (dtAfterLast < 0.14) return last.qHover.copyOf() to zeros
        if (dtAfterLast < 0.14 + REST_RETURN_SEC) {
            val a = (dtAfterLast - 0.14) / REST_RETURN_SEC
            return lin(last.qHover, 1.0 - a, qRest, a) to zeros
        }
        return qRest.copyOf() to zeros
    }

    private fun linPart(a: Double, b: Double, s: Double): Double = (1.0 - s) * a + s * b

    private fun readHandQ(data: MujocoEngine, rig: HandRigIndices): DoubleArray =
        DoubleArray(NJ) { data.qpos(rig.qposIdx[it]) }

    private fun readHandQd(data: MujocoEngine, rig: HandRigIndices): DoubleArray =
        DoubleArray(NJ) { data.qvel(rig.dofIdx[it]) }

    private fun rangeErr(qDes: DoubleArray, qCur: DoubleArray, sl: IntRange): DoubleArray =
        DoubleArray(sl.last - sl.first + 1) { qDes[sl.first + it] - qCur[sl.first + it] }

    private fun assignClippedVel(qdDes: DoubleArray, sl: IntRange, err: DoubleArray, gain: Double, lo: Double, hi: Double) {
        for ((k, i) in sl.withIndex()) qdDes[i] = clamp(err[k] * gain, lo, hi)
    }

    /**
     * Apply impedance/PD + gravity-compensation actuator torques with the closed-loop hover guard.
     * planner.DualHandMotionPlanner.apply_controls (lines ~1819-2385 of planner.py).
     */
    fun applyControls(data: MujocoEngine, t: Double) {
        for (hand in Hand.values()) {
            val rig = rigOf(hand)
            var target = targetAt(hand, t)
            var qDes = target.first
            var qdDes = target.second
            val segs = segments[hand]!!
            if (segs.isNotEmpty() && !inCrossTransition(hand, t)) {
                val idx = segIndexAt(hand, t)

                // Hover until wrist XY is near next segment target if arriving late from a gap.
                if (idx >= 0 && idx + 1 < segs.size) {
                    val curSeg = segs[idx]
                    val nextSeg = segs[idx + 1]
                    if (curSeg.endSec <= t && t < nextSeg.startSec && (nextSeg.startSec - t) <= 0.036) {
                        val qCur = readHandQ(data, rig)
                        val xyErrNext = hypot(qCur[0] - nextSeg.qPress[0], qCur[1] - nextSeg.qPress[1])
                        if (xyErrNext > 0.011) {
                            qDes = qDes.copyOf()
                            qdDes = qdDes.copyOf()
                            qDes[2] = max(qDes[2], nextSeg.qHover[2] + nextSeg.hoverApexDzM)
                            for (k in 2 until NJ) qdDes[k] = 0.0
                        }
                    }
                }

                if (idx >= 0) {
                    val seg = segs[idx]
                    val prevSeg = if (idx > 0) segs[idx - 1] else null
                    val nextSegA = if (idx + 1 < segs.size) segs[idx + 1] else null
                    if (nextSegA != null && seg.startSec <= t && t < seg.endSec &&
                        (seg.endSec - seg.startSec) >= 0.20 && (seg.endSec - t) <= 0.011 &&
                        abs(nextSegA.startSec - seg.endSec) < 1e-5 && nextSegA.heldFromPrev.isEmpty() &&
                        nextSegA.subBridgeFromPrev == null && seg.resetLeadSec == 0.0 &&
                        !isThumbCrossing(hand, seg, nextSegA)
                    ) {
                        // Late-leap help: drag wrist toward destination only once airborne and clear.
                        val qCur = readHandQ(data, rig)
                        val eXyN = doubleArrayOf(nextSegA.qPress[0] - qCur[0], nextSegA.qPress[1] - qCur[1])
                        val xyN = hypot(eXyN[0], eXyN[1])
                        val leapN = hypot(nextSegA.qPress[0] - seg.qPress[0], nextSegA.qPress[1] - seg.qPress[1])
                        val hasTrappedW = seg.notes.any { fS ->
                            fS.first >= 2 && !isBlackKey(fS.second) && qCur[12 + (fS.first - 2) * 4 + 1] > 0.50
                        } && seg.notes.any { isBlackKey(it.second) }
                        if (!hasTrappedW && leapN > 0.080 && xyN > 0.055 && qCur[2] >= seg.qPress[2] + 0.004) {
                            val uXyN = doubleArrayOf(eXyN[0] / xyN, eXyN[1] / xyN)
                            qDes = qDes.copyOf()
                            qdDes = qdDes.copyOf()
                            qDes[0] = qCur[0] + uXyN[0] * 0.014
                            qDes[1] = qCur[1] + uXyN[1] * 0.014
                            qdDes[0] = uXyN[0] * 4.50
                            qdDes[1] = uXyN[1] * 4.50
                        }
                    }

                    if (seg.startSec <= t && t < seg.endSec && seg.heldFromPrev.isNotEmpty() &&
                        prevSeg != null && abs(prevSeg.endSec - seg.startSec) < 1e-5 && (t - seg.startSec) < 0.042
                    ) {
                        // A departing finger stuck low during a large roll/yaw change: lift it before twisting.
                        val qCur = readHandQ(data, rig)
                        val departingFs = prevSeg.notes.map { it.first }.toSet() - seg.notes.map { it.first }.toSet()
                        val yawD = abs(seg.qPress[5] - prevSeg.qPress[5])
                        val rollD = abs(seg.qPress[3] - prevSeg.qPress[3])
                        val stuckFd = departingFs.filter { fd -> fd >= 2 && qCur[12 + (fd - 2) * 4 + 1] > -0.25 }
                        if (stuckFd.isNotEmpty() && (yawD > 0.18 || rollD > 0.18)) {
                            qDes = qDes.copyOf()
                            qdDes = qdDes.copyOf()
                            for (k in 0..7) {
                                qDes[k] = prevSeg.qPress[k]
                                qdDes[k] = 0.0
                            }
                            val enteringFs = seg.notes.map { it.first }.toSet() - prevSeg.notes.map { it.first }.toSet()
                            for (fe in enteringFs) {
                                val slE = fingerSlice(fe)
                                assignRange(qDes, slE, copyRange(seg.qHover, slE))
                                for ((k, i) in slE.withIndex()) qdDes[i] = clamp((qDes[i] - qCur[i]) * 18.0, -14.0, 14.0)
                            }
                            for (fd in stuckFd) {
                                val slD = fingerSlice(fd)
                                assignRange(qDes, slD, copyRange(seg.qHover, slD))
                                qDes[slD.first] = prevSeg.qPress[slD.first]
                                for ((k, i) in slD.withIndex()) qdDes[i] = clamp((qDes[i] - qCur[i]) * 18.0, -14.0, 14.0)
                            }
                        }
                    } else if (seg.startSec <= t && t < seg.endSec && seg.heldFromPrev.isEmpty() &&
                        seg.subBridgeFromPrev == null &&
                        (seg.resetLeadSec <= 0.0 || t < seg.endSec - seg.resetLeadSec - 1e-6)
                    ) {
                        // On active key-to-key flights, wait at hover until wrist XY and black-key abduction arrive.
                        if (prevSeg != null && (seg.startSec - prevSeg.endSec) < 0.12 &&
                            t < seg.endSec - EARLY_LIFT_LEAD_SEC
                        ) {
                            val leapDist = hypot(seg.qPress[0] - prevSeg.qPress[0], seg.qPress[1] - prevSeg.qPress[1])
                            val guardCap = min(0.115, 0.068 + 0.22 * leapDist)
                            if ((t - seg.startSec) < guardCap) {
                                val qCur = readHandQ(data, rig)
                                val xyErr = hypot(qCur[0] - seg.qPress[0], qCur[1] - seg.qPress[1])
                                val hasBlack = seg.notes.any { isBlackKey(it.second) }
                                val isCross = isThumbCrossing(hand, prevSeg, seg)
                                val needsYawAlign = hasBlack && (
                                    abs(seg.qPress[5]) > 0.13 || abs(seg.qPress[5] - prevSeg.qPress[5]) > 0.13 ||
                                        abs(seg.qPress[3] - prevSeg.qPress[3]) > 0.14
                                    )
                                val segFingerSet = fingerSet(seg.notes)
                                val cleanWideOctave = seg.notes.size == 2 && leapDist > 0.075 && !isCross && !needsYawAlign &&
                                    segFingerSet in listOf(
                                        setOf(1, 5), setOf(1, 4), setOf(2, 4), setOf(2, 5), setOf(3, 5), setOf(1, 3),
                                    )
                                val spanNotes = seg.notes.maxOf { it.second } - seg.notes.minOf { it.second }
                                val wideBlackThumbPinkyOctave = cleanWideOctave && hasBlack &&
                                    segFingerSet == setOf(1, 5) && spanNotes >= 11
                                val xyGate: Double = if (seg.notes.size == 1 && !isCross) {
                                    if (hasBlack) 0.011 else 0.024
                                } else if (cleanWideOctave) {
                                    if (wideBlackThumbPinkyOctave) 0.014
                                    else if (hasBlack) {
                                        if (segFingerSet in listOf(setOf(1, 5), setOf(1, 4), setOf(2, 5))) 0.023 else 0.017
                                    } else 0.025
                                } else {
                                    if ((hasBlack || isCross) && (seg.hoverApexDzM > 0.0 || leapDist > 0.075)) 0.011
                                    else if (hasBlack && leapDist > 0.045) 0.015
                                    else if (leapDist > 0.045 || hasBlack) 0.018
                                    else 0.023
                                }
                                if (qCur[2] >= seg.qReady[2] - 0.001) liftedAt[hand to idx] = t
                                val hasLifted = liftedAt[hand to idx]?.let { t >= it - 1e-6 } ?: false
                                val alreadyPlunged = plungedAt[hand to idx]?.let { t >= it - 1e-6 } ?: false
                                val prevNotesByF = prevSeg.notes.toMap()
                                val curNotesByF = seg.notes.toMap()
                                val prevFs = prevNotesByF.keys
                                val curFs = curNotesByF.keys
                                val fastDisjointOctave = norm(sub(seg.qPress.copyOfRange(0, 2), prevSeg.qPress.copyOfRange(0, 2))) <= 0.016 &&
                                    !isCross && (seg.endSec - seg.startSec) <= 0.080 &&
                                    (prevFs intersect curFs).isEmpty() && minSemitoneDistance(prevSeg.notes, seg.notes) >= 5
                                val blockedEntering = HashSet<Int>()
                                for (fd in prevFs - curFs) {
                                    if (fd >= 2) {
                                        val mcpIdx = 12 + (fd - 2) * 4 + 1
                                        if (qCur[mcpIdx] > -0.08) {
                                            val mD = prevNotesByF[fd]!!
                                            for (fe in curFs - prevFs) {
                                                if (fe >= 2 && curNotesByF[fe] == mD) blockedEntering.add(fe)
                                            }
                                        }
                                    }
                                }
                                val sameKeyBlocked = blockedEntering.isNotEmpty()
                                var abdLag = false
                                var tipGlideLag = false
                                if (hasBlack && !alreadyPlunged && !fastDisjointOctave) {
                                    if (leapDist <= 0.035 && prevSeg.qPress[2] < seg.qReady[2] - 0.015 &&
                                        qCur[2] < seg.qHover[2] - 0.006
                                    ) {
                                        if (seg.notes.any { (fW, mW) -> fW in 2..4 && fW !in prevFs && !isBlackKey(mW) }) abdLag = true
                                    }
                                    if (needsYawAlign && (abs(qCur[5] - seg.qHover[5]) > 0.06 ||
                                            abs(qCur[3] - seg.qHover[3]) > 0.065)
                                    ) abdLag = true
                                    if (!abdLag && ((leapDist > 0.045 && (!cleanWideOctave || wideBlackThumbPinkyOctave)) ||
                                            (needsYawAlign && !cleanWideOctave) || isCross)
                                    ) {
                                        val relTol: Double
                                        if (wideBlackThumbPinkyOctave) {
                                            relTol = 0.0055
                                        } else {
                                            relTol = when {
                                                isCross || seg.notes.size == 1 -> 0.0060
                                                needsYawAlign && !sameKeyBlocked -> 0.0080
                                                else -> 0.0060
                                            }
                                        }
                                        for ((fNote, txTgt, _) in seg.targetTipXy) {
                                            val midiNote = curNotesByF[fNote] ?: 0
                                            if (seg.notes.size == 1 || isBlackKey(midiNote)) {
                                                val curTx = data.siteXpos(rig.tipSiteIds[fNote - 1])[0]
                                                val relCurTx = curTx - qCur[0]
                                                val relTgtTx = txTgt - seg.qPress[0]
                                                if (abs(relCurTx - relTgtTx) > relTol) {
                                                    tipGlideLag = true
                                                    if (isCross ||
                                                        abs(relCurTx - relTgtTx) > relTol + (if (wideBlackThumbPinkyOctave) 0.0010 else 0.0045) ||
                                                        (needsYawAlign && abs(qCur[5] - seg.qHover[5]) > 0.055)
                                                    ) abdLag = true
                                                    break
                                                }
                                            }
                                        }
                                    }
                                    if (!abdLag && !tipGlideLag) {
                                        val abdTol = if (needsYawAlign) 0.08 else 0.16
                                        for ((f, _) in seg.notes) {
                                            val abdIdx = if (f == 1) 8 else 12 + (f - 2) * 4
                                            if (min(
                                                    abs(qCur[abdIdx] - seg.qHover[abdIdx]),
                                                    abs(qCur[abdIdx] - seg.qPress[abdIdx]),
                                                ) > abdTol
                                            ) {
                                                abdLag = true
                                                break
                                            }
                                        }
                                    }
                                }
                                val anyBlackEdge = hasBlack || prevSeg.notes.any { isBlackKey(it.second) }
                                if (hasBlack && !abdLag && !fastDisjointOctave) {
                                    val prevHasBlackR = prevSeg.notes.any { isBlackKey(it.second) }
                                    val mcpClrThr = if ((t - seg.startSec) < 0.055) {
                                        if (prevHasBlackR) 0.24 else 0.42
                                    } else 0.45
                                    for (fd in prevFs - curFs) {
                                        if (fd >= 2 && qCur[12 + (fd - 2) * 4 + 1] > mcpClrThr) {
                                            abdLag = true
                                            break
                                        }
                                    }
                                }
                                val trappedFds = ArrayList<Int>()
                                val movesBackOrFlattens = (seg.qPress[1] - prevSeg.qPress[1]) > 0.006 ||
                                    (seg.qPress[4] - prevSeg.qPress[4]) < -0.12
                                val lateralSlotShift = !sameKeyBlocked && abs(seg.qPress[0] - prevSeg.qPress[0]) > 0.008
                                if (leapDist <= 0.045 && anyBlackEdge && (movesBackOrFlattens || lateralSlotShift) &&
                                    (t - seg.startSec) < 0.024 && qCur[2] < max(prevSeg.qPress[2] + 0.011, 0.079)
                                ) {
                                    for (fd in prevFs - curFs) {
                                        if (fd >= 2 && !isBlackKey(prevNotesByF[fd]!!)) {
                                            if (movesBackOrFlattens && qCur[12 + (fd - 2) * 4 + 1] > -0.10) {
                                                trappedFds.add(fd)
                                            } else if (lateralSlotShift && prevSeg.qPress[12 + (fd - 2) * 4 + 1] > 0.50 &&
                                                qCur[12 + (fd - 2) * 4 + 1] > 0.15
                                            ) {
                                                trappedFds.add(fd)
                                            }
                                        }
                                    }
                                }
                                val departingTrappedInSlot = trappedFds.isNotEmpty()
                                if (departingTrappedInSlot) abdLag = true
                                if (1 in curFs && 2 in curFs) {
                                    val t1x = data.siteXpos(rig.tipSiteIds[0])[0]
                                    val t2x = data.siteXpos(rig.tipSiteIds[1])[0]
                                    if ((hand == Hand.RH && t1x > t2x - 0.008) || (hand == Hand.LH && t1x < t2x + 0.008)) {
                                        abdLag = true
                                        blockedEntering.add(2)
                                    }
                                }

                                if ((xyErr > xyGate || abdLag) && !fastDisjointOctave) {
                                    qDes = qDes.copyOf()
                                    qdDes = qdDes.copyOf()
                                    val zHover = seg.qHover[2] + seg.hoverApexDzM
                                    val anyBlackPair = hasBlack || prevSeg.notes.any { isBlackKey(it.second) }
                                    val glideStart = if (wideBlackThumbPinkyOctave) 0.044
                                    else if (seg.notes.size == 1 || cleanWideOctave) {
                                        if (cleanWideOctave || (seg.notes.size == 1 && leapDist > 0.075)) 0.070 else 0.052
                                    } else if (seg.notes.size <= 2 && leapDist > 0.080) 0.056 else 0.036
                                    val inGlide = !abdLag && !isCross && xyErr <= glideStart &&
                                        qCur[2] >= seg.qReady[2] + 0.002 &&
                                        (t - seg.startSec) >= (if (anyBlackPair) 0.004 else 0.002)
                                    val frac: Double
                                    if (inGlide) {
                                        frac = max(0.0, min(1.0, (xyErr - xyGate) / max(0.004, glideStart - xyGate)))
                                        val zGlide = seg.qReady[2] + (if (hasBlack) 0.0005
                                        else if (seg.notes.size == 1 || cleanWideOctave) -0.0020 else -0.0005)
                                        qDes[2] = (1.0 - frac) * zGlide + frac * zHover
                                        val zGlErr = qCur[2] - qDes[2]
                                        if (zGlErr > 0.001) qdDes[2] = max(-1.75, -sqrt(2.0 * 90.0 * zGlErr))
                                        else qdDes[2] = min(0.50, -zGlErr * 24.0)
                                    } else {
                                        frac = 0.0
                                        if ((t - seg.startSec) >= 0.008) qDes[2] = zHover
                                        else qDes[2] = max(qDes[2], zHover)
                                        qdDes[2] = 0.0
                                    }
                                    for (k in 3 until NJ) qDes[k] = seg.qHover[k]
                                    val activeFs = seg.notes.map { it.first }.toSet()
                                    val uFGate = if (hasBlack) 0.032 else 0.048
                                    if (!isCross && !abdLag && !tipGlideLag && blockedEntering.isEmpty() &&
                                        xyErr <= uFGate && qCur[2] >= seg.qReady[2] + 0.004 &&
                                        (t - seg.startSec) >= (if (anyBlackPair) 0.005 else 0.002)
                                    ) {
                                        val uF: Double
                                        if (inGlide) {
                                            val uGl = 1.0 - frac
                                            for (k in 3..7) qDes[k] = (1.0 - uGl) * seg.qHover[k] + uGl * seg.qReady[k]
                                            uF = max(
                                                0.0, min(
                                                    if (!hasBlack) 0.95 else 0.82,
                                                    if (!hasBlack) uGl
                                                    else (uFGate - xyErr) / max(0.004, uFGate - xyGate),
                                                ),
                                            )
                                        } else {
                                            uF = max(
                                                0.0, min(
                                                    if (!hasBlack) 0.60 else 0.30,
                                                    (uFGate - xyErr) / max(0.004, uFGate - xyGate),
                                                ),
                                            )
                                        }
                                        if (uF > 0.0) {
                                            val slAll = listOf(8..11, 12..15, 16..19, 20..23, 24..27)
                                            for ((fi, sl) in slAll.withIndex()) {
                                                if ((fi + 1) in activeFs) {
                                                    for (k in sl) qDes[k] = (1.0 - uF) * seg.qHover[k] + uF * seg.qReady[k]
                                                }
                                            }
                                        }
                                    }
                                    if (blockedEntering.isNotEmpty()) {
                                        if (sameKeyBlocked) for (k in 3..5) qDes[k] = prevSeg.qPress[k]
                                        for (fe in blockedEntering) {
                                            val slE = fingerSlice(fe)
                                            assignRange(qDes, slE, copyRange(prevSeg.qHover, slE))
                                        }
                                    }
                                    if (departingTrappedInSlot) {
                                        qDes[2] = max(max(prevSeg.qPress[2] + 0.016, zHover + 0.012), 0.082)
                                        qdDes[2] = max(0.0, min(1.5, (qDes[2] - qCur[2]) * 24.0))
                                        for (k in 3..5) qDes[k] = prevSeg.qPress[k]
                                        for (fd in trappedFds) {
                                            val slD = fingerSlice(fd)
                                            qDes[slD.first] = prevSeg.qPress[slD.first]
                                            qDes[slD.first + 1] = -0.52
                                            qDes[slD.first + 2] = max(prevSeg.qPress[slD.first + 2], 1.35)
                                            qDes[slD.first + 3] = 0.35
                                        }
                                    }
                                    for (k in 3 until NJ) {
                                        val eJ = qDes[k] - qCur[k]
                                        qdDes[k] = if (abs(eJ) > 0.025) clamp(eJ * 18.0, -14.0, 14.0) else 0.0
                                    }
                                    if (departingTrappedInSlot) {
                                        for (fd in trappedFds) {
                                            val slD = fingerSlice(fd)
                                            assignClippedVel(qdDes, slD, rangeErr(qDes, qCur, slD), 28.0, -22.0, 22.0)
                                        }
                                        qDes[0] = qCur[0]
                                        qDes[1] = qCur[1]
                                        qdDes[0] = 0.0
                                        qdDes[1] = 0.0
                                    } else if (xyErr > 0.010) {
                                        val eXy = doubleArrayOf(seg.qPress[0] - qCur[0], seg.qPress[1] - qCur[1])
                                        val uXy = doubleArrayOf(eXy[0] / xyErr, eXy[1] / xyErr)
                                        val qdCur = readHandQd(data, rig)
                                        val vToward = qdCur[0] * uXy[0] + qdCur[1] * uXy[1]
                                        val vProfile = min(5.60, sqrt(2.0 * 148.0 * max(0.0, xyErr - 0.0030)))
                                        val vCmd = if (vToward > vProfile + 0.05) vProfile - 0.35 else vProfile
                                        if (xyErr > 0.055 && vToward < vProfile - 0.15) {
                                            val step = min(0.024, 0.30 * xyErr)
                                            qDes[0] = qCur[0] + uXy[0] * step
                                            qDes[1] = qCur[1] + uXy[1] * step
                                        } else {
                                            qDes[0] = qCur[0]
                                            qDes[1] = qCur[1]
                                        }
                                        qdDes[0] = uXy[0] * vCmd
                                        qdDes[1] = uXy[1] * vCmd
                                    } else {
                                        qDes[0] = seg.qPress[0]
                                        qDes[1] = seg.qPress[1]
                                        qdDes[0] = 0.0
                                        qdDes[1] = 0.0
                                    }
                                } else {
                                    // Gated descent into the key: refine q_des/qd_des for landing clearance.
                                    val anyBlackPair = hasBlack || prevSeg.notes.any { isBlackKey(it.second) }
                                    val departingFs = prevFs - curFs
                                    val fastDisjointOctave2 = norm(sub(seg.qPress.copyOfRange(0, 2), prevSeg.qPress.copyOfRange(0, 2))) <= 0.016 &&
                                        !isCross && (seg.endSec - seg.startSec) <= 0.080 &&
                                        (prevFs intersect curFs).isEmpty() && minSemitoneDistance(prevSeg.notes, seg.notes) >= 5
                                    var departingClear = true
                                    if (!fastDisjointOctave2) {
                                        val prevHasBlackD = prevSeg.notes.any { isBlackKey(it.second) }
                                        val mcpThresh = if (prevSeg.resetLeadSec > 0.0) -0.18
                                        else if (prevHasBlackD) -0.12 else 0.02
                                        for (fd in departingFs) {
                                            if (fd >= 2 && qCur[12 + (fd - 2) * 4 + 1] > mcpThresh) {
                                                departingClear = false
                                                break
                                            }
                                        }
                                    }
                                    if (departingClear && blockedEntering.isEmpty() &&
                                        (fastDisjointOctave2 || 1 !in departingFs ||
                                            qDes[2] <= seg.qHover[2] - 0.001 ||
                                            (t - seg.startSec) >= (if (anyBlackPair || isCross) 0.012 else 0.006))
                                    ) {
                                        if (hasLifted && !sameKeyBlocked && (t - seg.startSec) >= 0.024 &&
                                            qCur[2] <= seg.qHover[2] - 0.002
                                        ) plungedAt[hand to idx] = t
                                        qDes = qDes.copyOf()
                                        qdDes = qdDes.copyOf()
                                        var swapBlackWait = false
                                        val prevMMap = prevSeg.notes.associate { it.second to it.first }
                                        if (seg.heldFromPrev.isEmpty() &&
                                            seg.notes.any { (f, m) -> prevMMap.containsKey(m) && prevMMap[m] != f }
                                        ) {
                                            for ((fSw, _, tySw) in seg.targetTipXy) {
                                                if (tySw < -0.115 && data.siteXpos(rig.tipSiteIds[fSw - 1])[1] > -0.105) {
                                                    swapBlackWait = true
                                                    break
                                                }
                                            }
                                        }
                                        if (swapBlackWait) {
                                            qDes[2] = max(qDes[2], seg.qHover[2])
                                            qdDes[2] = 0.0
                                            for ((fSw, _) in seg.notes) {
                                                val slSw = fingerSlice(fSw)
                                                assignRange(qDes, slSw, copyRange(seg.qHover, slSw))
                                                val eSw = rangeErr(qDes, qCur, slSw)
                                                if (maxAbs(eSw) > 0.020) {
                                                    for ((k, i) in slSw.withIndex()) qdDes[i] = clamp(eSw[k] * 26.0, -22.0, 22.0)
                                                }
                                            }
                                        } else {
                                            for (k in 2 until NJ) qDes[k] = seg.qPress[k]
                                            qdDes[2] = 0.0
                                            for (k in 3 until NJ) {
                                                val eJ = qDes[k] - qCur[k]
                                                qdDes[k] = if (abs(eJ) > 0.025) clamp(eJ * 22.0, -18.0, 18.0) else 0.0
                                            }
                                            if (abs(qCur[0] - seg.qPress[0]) <= 0.006 && abs(qCur[1] - seg.qPress[1]) <= 0.006 &&
                                                norm(sub(seg.qPress.copyOfRange(0, 2), prevSeg.qPress.copyOfRange(0, 2))) <= 0.032
                                            ) {
                                                val qdCurP = readHandQd(data, rig)
                                                for ((fP, _) in seg.notes) {
                                                    val slP = fingerSlice(fP)
                                                    val eP = rangeErr(qDes, qCur, slP)
                                                    for ((k, i) in slP.withIndex()) {
                                                        if (eP[k] * qdCurP[i] > 0.0 && abs(eP[k]) > 0.05) {
                                                            val vp = qdDes[i]
                                                            qdDes[i] = signOf(eP[k]) * max(abs(vp), min(18.0, abs(qdCurP[i])))
                                                        }
                                                    }
                                                }
                                            }
                                            val errZ = qCur[2] - seg.qPress[2]
                                            if (errZ > 0.001) qdDes[2] = min(0.0, max(-2.25, -sqrt(2.0 * 145.0 * errZ)))
                                        }
                                    } else if (!departingClear || blockedEntering.isNotEmpty()) {
                                        val prevFsC = prevSeg.notes.map { it.first }.toSet()
                                        val curFsC = seg.notes.map { it.first }.toSet()
                                        val wShiftC = norm(sub(seg.qPress.copyOfRange(0, 2), prevSeg.qPress.copyOfRange(0, 2)))
                                        val disjointFingersC = prevSeg.notes.isNotEmpty() && seg.notes.isNotEmpty() &&
                                            (prevFsC intersect curFsC).isEmpty() && !isThumbCrossing(hand, prevSeg, seg)
                                        val minSemiC = if (disjointFingersC) minSemitoneDistance(prevSeg.notes, seg.notes) else 0
                                        val closeWwC = disjointFingersC && minSemiC >= 2 && wShiftC <= 0.022 &&
                                            prevSeg.notes.none { isBlackKey(it.second) } && seg.notes.none { isBlackKey(it.second) }
                                        if (blockedEntering.isEmpty() && closeWwC) {
                                            qDes = qDes.copyOf()
                                            qdDes = qdDes.copyOf()
                                            qDes[2] = seg.qPress[2]
                                            for (fd in prevFsC - curFsC) {
                                                val slD = fingerSlice(fd)
                                                assignRange(qDes, slD, copyRange(seg.qHover, slD))
                                                val ed = rangeErr(qDes, qCur, slD)
                                                if (maxAbs(ed) > 0.020) {
                                                    for ((k, i) in slD.withIndex()) qdDes[i] = clamp(ed[k] * 26.0, -22.0, 22.0)
                                                }
                                            }
                                            for ((fe, _) in seg.notes) {
                                                val slE = fingerSlice(fe)
                                                assignRange(qDes, slE, copyRange(seg.qPress, slE))
                                                val ee = rangeErr(qDes, qCur, slE)
                                                if (maxAbs(ee) > 0.020) {
                                                    for ((k, i) in slE.withIndex()) qdDes[i] = clamp(ee[k] * 26.0, -20.0, 20.0)
                                                }
                                            }
                                        } else {
                                            qDes = qDes.copyOf()
                                            qdDes = qdDes.copyOf()
                                            for (k in 2 until NJ) qDes[k] = seg.qHover[k]
                                            for (fe in blockedEntering) {
                                                val slE = fingerSlice(fe)
                                                val prevMBe = prevSeg.notes.associate { it.second to it.first }
                                                val isFSwap = fe !in prevFsC && seg.notes.any { (f, m) ->
                                                    f == fe && prevMBe.containsKey(m) && prevMBe[m] != fe
                                                }
                                                assignRange(qDes, slE, copyRange(if (isFSwap) seg.qHover else prevSeg.qHover, slE))
                                            }
                                            if (prevSeg.notes.any { (_, m) -> seg.notes.any { it.second == m } }) {
                                                for (fd in prevFsC - curFsC) {
                                                    if (fd >= 2) {
                                                        val slD = fingerSlice(fd)
                                                        qDes[slD.first + 1] = min(qDes[slD.first + 1], -0.45)
                                                    }
                                                }
                                            }
                                            qdDes[2] = 0.0
                                            for (k in 3 until NJ) {
                                                val eJ = qDes[k] - qCur[k]
                                                qdDes[k] = if (abs(eJ) > 0.025) clamp(eJ * 18.0, -14.0, 14.0) else 0.0
                                            }
                                        }
                                    }
                                }
                            }
                        } else if (seg.startSec <= t && t < seg.endSec && (t - seg.startSec) < 0.045 &&
                            (seg.resetLeadSec <= 0.0 || t < seg.endSec - seg.resetLeadSec - 1e-6)
                        ) {
                            // Fast white-key attack velocity feed-forward during the first 45 ms of a segment.
                            val qCur = readHandQ(data, rig)
                            qDes = qDes.copyOf()
                            qdDes = qdDes.copyOf()
                            val fastWAttack = idx > 0 && seg.heldFromPrev.isEmpty() && seg.subBridgeFromPrev == null &&
                                segs[idx - 1].resetLeadSec <= 0.0 && abs(segs[idx - 1].endSec - seg.startSec) < 1e-5 &&
                                seg.notes.none { isBlackKey(it.second) } && segs[idx - 1].notes.none { isBlackKey(it.second) } &&
                                norm(sub(seg.qPress.copyOfRange(0, 2), segs[idx - 1].qPress.copyOfRange(0, 2))) <= 0.015
                            val qdCurHand = readHandQd(data, rig)
                            for ((fAct, _) in seg.notes) {
                                val slAct = fingerSlice(fAct)
                                val eAct = DoubleArray(slAct.last - slAct.first + 1) {
                                    seg.qPress[slAct.first + it] - qCur[slAct.first + it]
                                }
                                if (fastWAttack) {
                                    assignRange(qDes, slAct, copyRange(seg.qPress, slAct))
                                    if (maxAbs(eAct) > 0.020) {
                                        val vDes = DoubleArray(eAct.size) { clamp(eAct[it] * 34.0, -24.0, 24.0) }
                                        for ((k, i) in slAct.withIndex()) {
                                            qdDes[i] = if (eAct[k] * qdCurHand[i] > 0.0 && abs(eAct[k]) > 0.05) {
                                                signOf(eAct[k]) * max(abs(vDes[k]), min(24.0, abs(qdCurHand[i])))
                                            } else vDes[k]
                                        }
                                    }
                                } else {
                                    if (maxAbs(eAct) > 0.025) {
                                        val vDes = DoubleArray(eAct.size) { clamp(eAct[it] * 22.0, -18.0, 18.0) }
                                        for ((k, i) in slAct.withIndex()) {
                                            qdDes[i] = if (eAct[k] * qdCurHand[i] > 0.0 && abs(eAct[k]) > 0.05) {
                                                signOf(eAct[k]) * max(abs(vDes[k]), min(20.0, abs(qdCurHand[i])))
                                            } else vDes[k]
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            applyHandImpedanceControl(data, rig, qDes, qdDes)
        }
    }
}
