package com.sunstrikes.autofingering.mujoco

import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max

/** Port of simulator.py: MuJoCo simulator lifecycle and request execution. */

const val DEFAULT_SAMPLE_RATE_HZ: Double = 60.0
const val PRE_ROLL_SEC: Double = 0.080
const val POST_TAIL_SEC: Double = 0.250
const val WINDOW_PREROLL_SEC: Double = 0.300
private const val CONTACT_CONTEXT_MARGIN_SEC: Double = 0.600

class ModelNotReadyException(message: String) : RuntimeException(message)

/** Simulated frames and final MuJoCo physics state for a time window. */
class WindowSimulationResult(
    val response: HandSimResponse,
    val finalQpos: DoubleArray,
    val finalQvel: DoubleArray,
    val lastPadContactSec: Map<PadKey, Double>,
)

/**
 * Loads the canonical M-hand + 88-key model through a [MujocoEngine] and executes closed-loop
 * physics rollouts.  The engine is injected: on Android it is a JNI-backed implementation of
 * [MujocoEngine] (to be added); the constructor of the Python class that auto-loaded
 * `piano_hands_m.xml` from disk has no direct equivalent because Android assets need extraction.
 *
 * Usage:
 *   val engine = MyJniMujocoEngine(xmlPath)          // mj_loadXML + mj_makeData
 *   val sim = MuJoCoHandSimulator(engine)
 *   val response = sim.simulate(HandSimRequest.fromJson(reqJson))
 *   send(response.toJsonString())
 */
class MuJoCoHandSimulator(private val engine: MujocoEngine) {
    private val lock = Any()
    private var rigIndex: PianoRigIndex? = null
    private var ikSolver: HandIKSolver? = null

    /** True after the rig indices have been resolved (model loaded). */
    val modelLoaded: Boolean get() = rigIndex != null

    private fun ensureLoaded(): Pair<PianoRigIndex, HandIKSolver> {
        val existing = rigIndex
        val existingIk = ikSolver
        if (existing != null && existingIk != null) return existing to existingIk
        // The Python code clamps model.opt.timestep to 0.002 s for stability.
        if (engine.timestep > 0.002 + 1e-9) engine.timestep = 0.002
        val rig = PianoRigIndex.fromModel(engine)
        val ik = HandIKSolver(engine, rig)
        rigIndex = rig
        ikSolver = ik
        return rig to ik
    }

    /**
     * Simulate [tStart, tEnd] with optional hot-state continuation.
     *
     * @param contacts all contacts of the score (the planner receives only relevant ones)
     * @param contactsHash protocol hash; when blank the canonical hash is computed
     * @param initialQpos non-null => warm start at tStart (uses initialQvel when present)
     * @param lastPadContactSec pad contact timestamps carried over from a previous window
     */
    fun simulateWindow(
        contacts: List<KeyContactInput>,
        tStart: Double,
        tEnd: Double,
        contactsHash: String = "",
        sampleRateHz: Double = DEFAULT_SAMPLE_RATE_HZ,
        initialQpos: DoubleArray? = null,
        initialQvel: DoubleArray? = null,
        lastPadContactSec: Map<PadKey, Double>? = null,
        prerollSec: Double = WINDOW_PREROLL_SEC,
    ): WindowSimulationResult = synchronized(lock) {
        val (rigIndex, ikSolver) = ensureLoaded()
        // Python: sr = float(sample_rate_hz or DEFAULT_SAMPLE_RATE_HZ)
        val sr = if (sampleRateHz == 0.0) DEFAULT_SAMPLE_RATE_HZ else sampleRateHz
        val windowStart = tStart
        val windowEnd = max(windowStart, tEnd)

        // Build strictly monotonic sample timestamps covering [windowStart, windowEnd].
        val nIntervals = max(0, floor((windowEnd - windowStart) * sr + 1e-9).toInt())
        val sampleTimes = ArrayList<Double>(nIntervals + 2)
        for (i in 0..nIntervals) sampleTimes.add(windowStart + i / sr)
        if (sampleTimes.isEmpty() || sampleTimes.last() < windowEnd - 1e-6) {
            sampleTimes.add(windowEnd)
        } else if (sampleTimes.last() > windowEnd) {
            sampleTimes[sampleTimes.size - 1] = windowEnd
        }

        val isCold = initialQpos == null
        val simStart = if (isCold) windowStart - max(0.0, prerollSec) else windowStart

        val relevantContacts = contacts.filter {
            it.endSec >= simStart - CONTACT_CONTEXT_MARGIN_SEC && it.startSec <= windowEnd + CONTACT_CONTEXT_MARGIN_SEC
        }
        val planner = DualHandMotionPlanner(
            rigIndex, ikSolver, relevantContacts,
            coldStartSec = if (isCold) simStart else null,
        )

        val dt = engine.timestep
        engine.resetData()
        if (!isCold) {
            val iq = initialQpos!!
            if (iq.size != engine.nq) {
                throw IllegalArgumentException("Expected initial_qpos length ${engine.nq}, got ${iq.size}")
            }
            engine.setAllQpos(iq)
            if (initialQvel != null) {
                if (initialQvel.size != engine.nv) {
                    throw IllegalArgumentException("Expected initial_qvel length ${engine.nv}, got ${initialQvel.size}")
                }
                engine.setAllQvel(initialQvel)
            }
        } else {
            for (hand in Hand.values()) {
                val rig = rigIndex.hand(hand)
                val q = planner.initialQpos(hand, simStart)
                for (k in 0 until NJ) engine.setQpos(rig.qposIdx[k], q[k])
            }
        }
        engine.forward()

        val frames = ArrayList<HandSimFrame>()
        var sampleIdx = 0
        var tSim = simStart
        val totalSteps = max(1, ceil((windowEnd - simStart) / dt).toInt() + 2)
        val padContactSec = HashMap<PadKey, Double>(lastPadContactSec ?: emptyMap())

        for (step in 0 until totalSteps) {
            // Record fingerpad-key force timestamps across substeps for stop-bounce stability.
            if (engine.ncon() > 0) {
                val diag = inspectContacts(engine, engine, rigIndex)
                for (pair in diag.padKeyForces.keys) padContactSec[pair] = tSim
            }

            while (sampleIdx < sampleTimes.size && tSim >= sampleTimes[sampleIdx] - 0.5 * dt) {
                frames.add(
                    buildValidatedFrame(
                        engine, engine, rigIndex, relevantContacts,
                        sampleTimes[sampleIdx], lastPadContactSec = padContactSec,
                    ),
                )
                sampleIdx++
            }

            if (sampleIdx >= sampleTimes.size) break

            planner.applyControls(engine, tSim)
            engine.step()
            tSim += dt
        }

        while (sampleIdx < sampleTimes.size) {
            frames.add(
                buildValidatedFrame(
                    engine, engine, rigIndex, relevantContacts,
                    sampleTimes[sampleIdx], lastPadContactSec = padContactSec,
                ),
            )
            sampleIdx++
        }

        val response = HandSimResponse(
            contactsHash = if (contactsHash.isNotEmpty()) contactsHash else computeKeyContactsHash(contacts),
            sampleRateHz = sr,
            windowStartSec = windowStart,
            windowEndSec = windowEnd,
            frames = frames,
            complete = true,
        )
        WindowSimulationResult(
            response = response,
            finalQpos = engine.copyQpos(),
            finalQvel = engine.copyQvel(),
            lastPadContactSec = HashMap(padContactSec),
        )
    }

    /** Execute a protocol request: fills default window/sample rate and calls simulateWindow. */
    fun simulate(request: HandSimRequest): HandSimResponse {
        val sampleRateHz = request.sampleRateHz ?: DEFAULT_SAMPLE_RATE_HZ
        val hasContacts = request.contacts.isNotEmpty()

        val windowStart = request.windowStartSec
            ?: if (hasContacts) minOf(0.0, request.contacts.minOf { it.startSec }) else 0.0
        var windowEnd = request.windowEndSec
            ?: if (hasContacts) request.contacts.maxOf { it.endSec } + POST_TAIL_SEC else windowStart + 0.20
        if (windowEnd < windowStart) windowEnd = windowStart

        return simulateWindow(
            request.contacts, windowStart, windowEnd,
            contactsHash = request.contactsHash,
            sampleRateHz = sampleRateHz,
            prerollSec = PRE_ROLL_SEC,
        ).response
    }
}
