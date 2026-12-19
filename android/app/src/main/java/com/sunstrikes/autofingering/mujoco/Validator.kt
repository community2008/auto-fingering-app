package com.sunstrikes.autofingering.mujoco

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.round
import kotlin.math.sin

/**
 * Port of validator.py: independent MuJoCo physical contact, key-travel and collision validator.
 * Reads all values directly from the MuJoCo MjData through [MujocoEngine]; nothing is faked from
 * planner targets (the whole point of the Python validator).
 */

const val WHITE_STRIKE_THRESHOLD_MM: Double = 6.0
const val BLACK_STRIKE_THRESHOLD_MM: Double = 4.8
const val RELEASE_THRESHOLD_MM: Double = 1.0
const val ATTACK_TRANSIENT_SEC: Double = 0.040
const val RELEASE_TRANSIENT_SEC: Double = 0.085
const val MIN_CONTACT_FORCE_N: Double = 0.02
const val BOTTOM_STOP_HOLD_RATIO: Double = 0.85
const val BOTTOM_STOP_HOLD_GRACE_SEC: Double = 0.022

/** (hand, finger, midi) tuple key used by pad contact timestamps / forces. */
data class PadKey(val hand: Hand, val finger: Int, val midi: Int)

data class ContactDiagnostics(
    val padKeyForces: Map<PadKey, Double>,
    val keyHitHands: Map<Int, Set<Hand>>,
    val maxOverlapMm: Map<Hand, Double>,
)

data class HandStepValidation(
    val hidden: Boolean,
    val timingDeviation: Boolean,
    val unorderedArpeggio: Boolean,
    val reasons: List<String>,
    val maxOverlapMm: Double,
)

data class StepValidationResult(
    val timeSec: Double,
    val keyDepthsMm: List<Double>,
    val diag: ContactDiagnostics,
    val hands: Map<Hand, HandStepValidation>,
    val extraMidis: List<Int>,
)

/** Per-substep MuJoCo verification summary for a continuously held finger. */
data class HeldKeyContinuityReport(
    val midi: Int,
    val hand: Hand,
    val finger: Int,
    val minDepthMm: Double,
    val maxDepthMm: Double,
    val minForceN: Double,
    val substepsChecked: Int,
    val continuityBrokenTimesSec: List<Double>,
) {
    val isContinuous: Boolean get() = substepsChecked > 0 && continuityBrokenTimesSec.isEmpty()
}

/** Convert MuJoCo Z-up world coordinates (m) to protocol [x_mm, y_svg_mm, z_mm]. */
internal fun mjPosToProtocolMm(pos: DoubleArray): List<Double> = listOf(
    pyRound(pos[0] * 1000.0, 2),
    pyRound(-pos[1] * 1000.0, 2),
    pyRound(pos[2] * 1000.0, 2),
)

/** Read 88-key linear vertical travel (mm) directly from simulated key hinge angles. */
fun readKeyDepthsMm(data: MujocoEngine, rigIndex: PianoRigIndex): List<Double> {
    val depths = DoubleArray(HAND_SIM_KEY_COUNT) { idx ->
        rigIndex.keyLeverMm[idx] * sin(data.qpos(rigIndex.keyQposAdr[idx]))
    }
    return depths.map { d -> if (abs(d) < 1e-3) 0.0 else pyRound(d, 3) }
}

/** Inspect contacts: pad forces, which hands touch each key, and inter-hand/finger overlap. */
fun inspectContacts(model: MujocoEngine, data: MujocoEngine, rigIndex: PianoRigIndex): ContactDiagnostics {
    val padKeyForces = HashMap<PadKey, Double>()
    val keyHitHands = HashMap<Int, MutableSet<Hand>>()
    val maxOverlap = mutableMapOf(Hand.LH to 0.0, Hand.RH to 0.0)
    val f6 = DoubleArray(6)

    for (i in 0 until data.ncon()) {
        val c = data.contact(i)
        val g1 = c.geom1
        val g2 = c.geom2
        val h1 = rigIndex.geomToHand[g1]
        val h2 = rigIndex.geomToHand[g2]

        // Inter-finger or inter-hand collision overlap.
        if (h1 != null && h2 != null) {
            val overlapMm = max(0.0, -c.dist * 1000.0)
            maxOverlap[h1] = max(maxOverlap[h1]!!, overlapMm)
            maxOverlap[h2] = max(maxOverlap[h2]!!, overlapMm)
            continue
        }

        // Finger-vs-key contact.
        val m1 = rigIndex.keyGeomToMidi[g1]
        val m2 = rigIndex.keyGeomToMidi[g2]
        val midi: Int
        val hand: Hand
        val handGeom: Int
        if (m1 != null && h2 != null) {
            handGeom = g2; midi = m1; hand = h2
        } else if (m2 != null && h1 != null) {
            handGeom = g1; midi = m2; hand = h1
        } else {
            continue
        }

        data.contactForce(i, f6)
        val fn = f6[0]
        if (fn > MIN_CONTACT_FORCE_N) {
            keyHitHands.getOrPut(midi) { HashSet() }.add(hand)
            val hf = rigIndex.dpGeomToHandFinger[handGeom]
            if (hf != null) {
                val padHand = hf.first
                val finger = hf.second
                val key = PadKey(padHand, finger, midi)
                padKeyForces[key] = max(padKeyForces[key] ?: 0.0, fn)
            }
        }
    }
    return ContactDiagnostics(
        padKeyForces = padKeyForces,
        keyHitHands = keyHitHands,
        maxOverlapMm = maxOverlap,
    )
}

/**
 * Evaluate honest key travel, pad forces and collision overlap directly from MuJoCo MjData.
 * validator.evaluate_step_validation.
 */
fun evaluateStepValidation(
    model: MujocoEngine,
    data: MujocoEngine,
    rigIndex: PianoRigIndex,
    contacts: List<KeyContactInput>,
    timeSec: Double,
    lastPadContactSec: Map<PadKey, Double>? = null,
): StepValidationResult {
    val keyDepthsMm = readKeyDepthsMm(data, rigIndex)
    val diag = inspectContacts(model, data, rigIndex)

    val expectedByHand = mapOf(Hand.LH to ArrayList<KeyContactInput>(), Hand.RH to ArrayList<KeyContactInput>())
    val expectedMidis = HashSet<Int>()
    val recentlyReleasedMidis = HashSet<Int>()

    for (c in contacts) {
        if (c.startSec <= timeSec && timeSec < c.endSec) {
            expectedByHand[c.hand]!!.add(c)
            expectedMidis.add(c.midi)
        } else if (timeSec - c.endSec >= 0.0 && timeSec - c.endSec <= RELEASE_TRANSIENT_SEC) {
            recentlyReleasedMidis.add(c.midi)
        }
    }

    val extraMidis = ArrayList<Int>()
    val extraHands = HashSet<Hand>()
    for (idx in 0 until HAND_SIM_KEY_COUNT) {
        val midi = HAND_SIM_MIN_MIDI + idx
        if (midi in expectedMidis || midi in recentlyReleasedMidis) continue
        val threshold = if (isBlackKey(midi)) BLACK_STRIKE_THRESHOLD_MM else WHITE_STRIKE_THRESHOLD_MM
        if (keyDepthsMm[idx] >= threshold) {
            extraMidis.add(midi)
            diag.keyHitHands[midi]?.let { extraHands.addAll(it) }
        }
    }

    val handEvals = HashMap<Hand, HandStepValidation>()
    for (hand in Hand.values()) {
        val reasons = ArrayList<String>()
        var hidden = false
        var timingDeviation = false
        var unorderedArpeggio = false
        val overlapMm = diag.maxOverlapMm[hand] ?: 0.0

        if (overlapMm > HAND_SIM_MAX_OVERLAP_MM) {
            reasons.add("collision-overlap")
            hidden = true
        }

        for (c in expectedByHand[hand]!!) {
            if (c.ambiguousArpeggio == true) {
                unorderedArpeggio = true
                hidden = true
                if ("unordered-arpeggio" !in reasons) reasons.add("unordered-arpeggio")
                continue
            }
            val black = isBlackKey(c.midi)
            val threshold = if (black) BLACK_STRIKE_THRESHOLD_MM else WHITE_STRIKE_THRESHOLD_MM
            val fullTravel = if (black) 8.0 else 10.0
            val depth = keyDepthsMm[c.midi - HAND_SIM_MIN_MIDI]
            val pk = PadKey(hand, c.finger, c.midi)
            val fn = diag.padKeyForces[pk] ?: 0.0
            val lastHit = lastPadContactSec?.get(pk)
            val bottomStopHold = depth >= BOTTOM_STOP_HOLD_RATIO * fullTravel && lastHit != null &&
                timeSec - lastHit >= 0.0 && timeSec - lastHit <= BOTTOM_STOP_HOLD_GRACE_SEC
            if (depth < threshold) {
                if (timeSec - c.startSec >= 0.0 && timeSec - c.startSec < ATTACK_TRANSIENT_SEC) {
                    timingDeviation = true
                    if ("timing-deviation" !in reasons) reasons.add("timing-deviation")
                } else if (fn > MIN_CONTACT_FORCE_N) {
                    hidden = true
                    if ("light-touch-only" !in reasons) reasons.add("light-touch-only")
                } else {
                    hidden = true
                    if ("missing-contact" !in reasons) reasons.add("missing-contact")
                }
            } else if (fn <= MIN_CONTACT_FORCE_N && !bottomStopHold) {
                if (timeSec - c.startSec >= 0.0 && timeSec - c.startSec < ATTACK_TRANSIENT_SEC) {
                    timingDeviation = true
                    if ("timing-deviation" !in reasons) reasons.add("timing-deviation")
                } else {
                    hidden = true
                    if ("missing-contact" !in reasons) reasons.add("missing-contact")
                }
            }
        }

        if (hand in extraHands) {
            hidden = true
            if ("extra-key" !in reasons) reasons.add("extra-key")
        }

        handEvals[hand] = HandStepValidation(
            hidden = hidden,
            timingDeviation = timingDeviation,
            unorderedArpeggio = unorderedArpeggio,
            reasons = reasons,
            maxOverlapMm = overlapMm,
        )
    }

    return StepValidationResult(
        timeSec = timeSec,
        keyDepthsMm = keyDepthsMm,
        diag = diag,
        hands = handEvals,
        extraMidis = extraMidis,
    )
}

/** Construct a complete HandSimFrame exclusively from MuJoCo MjData + contact diagnostics. */
fun buildValidatedFrame(
    model: MujocoEngine,
    data: MujocoEngine,
    rigIndex: PianoRigIndex,
    contacts: List<KeyContactInput>,
    timeSec: Double,
    lastPadContactSec: Map<PadKey, Double>? = null,
): HandSimFrame {
    val step = evaluateStepValidation(model, data, rigIndex, contacts, timeSec, lastPadContactSec)
    val states = HashMap<Hand, HandSimHandState>()
    for (hand in Hand.values()) {
        val rig = rigIndex.hand(hand)
        val qHand = DoubleArray(NJ) { data.qpos(rig.qposIdx[it]) }
        val jointAngles = ArrayList<Double>(NJ)
        jointAngles.add(pyRound(qHand[0] * 1000.0, 4))
        jointAngles.add(pyRound(qHand[1] * 1000.0, 4))
        jointAngles.add(pyRound(qHand[2] * 1000.0, 4))
        for (i in 3 until NJ) jointAngles.add(pyRound(qHand[i], 5))
        val tipPositions = rig.tipSiteIds.map { sid -> mjPosToProtocolMm(data.siteXpos(sid)) }
        val distalPositions = rig.distalSiteIds.map { sid -> mjPosToProtocolMm(data.siteXpos(sid)) }
        val wristMm = mjPosToProtocolMm(data.siteXpos(rig.wristSiteId))
        val hv = step.hands[hand]!!
        states[hand] = HandSimHandState(
            jointAngles = jointAngles,
            tipPositionsMm = tipPositions,
            wristMm = wristMm,
            hidden = hv.hidden,
            timingDeviation = hv.timingDeviation,
            unorderedArpeggio = hv.unorderedArpeggio,
            reasons = hv.reasons,
            maxOverlapMm = if (hv.maxOverlapMm < 1e-3) 0.0 else pyRound(hv.maxOverlapMm, 3),
            distalJointPositionsMm = distalPositions,
        )
    }
    return HandSimFrame(
        timeSec = pyRound(step.timeSec, 6),
        hands = HandSimHands(states[Hand.LH]!!, states[Hand.RH]!!),
        keyDepthsMm = step.keyDepthsMm,
        extraMidis = if (step.extraMidis.isEmpty()) null else step.extraMidis,
    )
}

/**
 * Step MuJoCo physics at full model timestep and verify a held note stays continuously pressed.
 * Validator.verify_held_note_continuity.
 */
fun verifyHeldNoteContinuity(
    model: MujocoEngine,
    rigIndex: PianoRigIndex,
    planner: DualHandMotionPlanner,
    holdContact: KeyContactInput,
    tCheckStart: Double,
    tCheckEnd: Double,
    tSimStart: Double = -0.080,
): HeldKeyContinuityReport {
    val data = model.newData()
    val dt = model.timestep
    data.resetData()
    for (hand in Hand.values()) {
        val q = planner.initialQpos(hand, tSimStart)
        val rig = rigIndex.hand(hand)
        for (k in 0 until NJ) data.setQpos(rig.qposIdx[k], q[k])
    }
    data.forward()

    val threshold = if (isBlackKey(holdContact.midi)) BLACK_STRIKE_THRESHOLD_MM else WHITE_STRIKE_THRESHOLD_MM
    val fullTravel = if (isBlackKey(holdContact.midi)) 8.0 else 10.0
    val keyIdx = holdContact.midi - HAND_SIM_MIN_MIDI
    val pair = PadKey(holdContact.hand, holdContact.finger, holdContact.midi)

    var tSim = tSimStart
    var lastHitSec: Double? = null
    var minDepth = Double.POSITIVE_INFINITY
    var maxDepth = Double.NEGATIVE_INFINITY
    var minForce = Double.POSITIVE_INFINITY
    var checked = 0
    val brokenTimes = ArrayList<Double>()

    val totalSteps = max(1, round((tCheckEnd - tSimStart) / dt).toInt() + 2)
    for (step in 0 until totalSteps) {
        val fn: Double
        if (data.ncon() > 0) {
            val diag = inspectContacts(model, data, rigIndex)
            fn = diag.padKeyForces[pair] ?: 0.0
        } else {
            fn = 0.0
        }
        if (fn > MIN_CONTACT_FORCE_N) lastHitSec = tSim

        if (tCheckStart <= tSim && tSim <= tCheckEnd) {
            val depth = rigIndex.keyLeverMm[keyIdx] * sin(data.qpos(rigIndex.keyQposAdr[keyIdx]))
            val bottomHold = depth >= BOTTOM_STOP_HOLD_RATIO * fullTravel && lastHitSec != null &&
                tSim - lastHitSec >= 0.0 && tSim - lastHitSec <= BOTTOM_STOP_HOLD_GRACE_SEC
            checked++
            if (depth < minDepth) minDepth = depth
            if (depth > maxDepth) maxDepth = depth
            if (fn < minForce) minForce = fn
            if (depth < threshold || (fn <= MIN_CONTACT_FORCE_N && !bottomHold)) {
                brokenTimes.add(pyRound(tSim, 4))
            }
        }

        if (tSim >= tCheckEnd) break
        planner.applyControls(data, tSim)
        data.step()
        tSim += dt
    }

    if (checked == 0) {
        minDepth = 0.0
        maxDepth = 0.0
        minForce = 0.0
    }
    return HeldKeyContinuityReport(
        midi = holdContact.midi,
        hand = holdContact.hand,
        finger = holdContact.finger,
        minDepthMm = minDepth,
        maxDepthMm = maxDepth,
        minForceN = minForce,
        substepsChecked = checked,
        continuityBrokenTimesSec = brokenTimes,
    )
}
