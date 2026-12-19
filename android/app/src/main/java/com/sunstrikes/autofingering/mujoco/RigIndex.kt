package com.sunstrikes.autofingering.mujoco

/** Index structures resolved from the MuJoCo model (controller.py HandRigIndices / PianoRigIndex). */

class HandRigIndices(
    val hand: Hand,
    val qposIdx: IntArray,
    val dofIdx: IntArray,
    val actIdx: IntArray,
    val qLo: DoubleArray,
    val qHi: DoubleArray,
    val refQpos: DoubleArray,
    val tipSiteIds: IntArray,
    val distalSiteIds: IntArray,
    val wristSiteId: Int,
    val kp: DoubleArray,
    val kd: DoubleArray,
)

class PianoRigIndex(
    val hands: Map<Hand, HandRigIndices>,
    val keyQposAdr: IntArray,
    val keyLeverMm: DoubleArray,
    val keyGeomToMidi: Map<Int, Int>,
    val dpGeomToHandFinger: Map<Int, Pair<Hand, Int>>,
    val geomToHand: Map<Int, Hand>,
) {
    fun hand(hand: Hand): HandRigIndices = hands[hand] ?: error("Missing rig for $hand")

    companion object {
        fun fromModel(engine: MujocoEngine): PianoRigIndex {
            val hands = LinkedHashMap<Hand, HandRigIndices>()
            val dpGeomToHandFinger = HashMap<Int, Pair<Hand, Int>>()
            val geomToHand = HashMap<Int, Hand>()
            val qpos0 = engine.qpos0()

            for (hand in Hand.values()) {
                val prefix = hand.prefix
                val qposList = IntArray(NJ)
                val dofList = IntArray(NJ)
                val actList = IntArray(NJ)
                val loList = DoubleArray(NJ)
                val hiList = DoubleArray(NJ)
                val refList = DoubleArray(NJ)
                for ((k, jname) in MHand.JOINT_NAMES.withIndex()) {
                    val jid = engine.jointId("${prefix}_$jname")
                    val aid = engine.actuatorId("act_${prefix}_$jname")
                    if (jid < 0 || aid < 0) {
                        throw IllegalStateException("Missing MJCF joint/actuator for ${prefix}_$jname")
                    }
                    val qadr = engine.jointQposAdr(jid)
                    qposList[k] = qadr
                    dofList[k] = engine.jointDofAdr(jid)
                    actList[k] = aid
                    val range = engine.jointRange(jid)
                    loList[k] = range[0]
                    hiList[k] = range[1]
                    refList[k] = qpos0[qadr]
                }
                val tipSites = IntArray(5) { f -> engine.siteId("${prefix}_f${f + 1}_tip") }
                val distalSites = IntArray(5) { f -> engine.siteId("${prefix}_f${f + 1}_distal") }
                val wristSid = engine.siteId("${prefix}_wrist_site")
                val (kp, kd) = criticallyDampedGains()
                hands[hand] = HandRigIndices(
                    hand = hand,
                    qposIdx = qposList,
                    dofIdx = dofList,
                    actIdx = actList,
                    qLo = loList,
                    qHi = hiList,
                    refQpos = refList,
                    tipSiteIds = tipSites,
                    distalSiteIds = distalSites,
                    wristSiteId = wristSid,
                    kp = kp,
                    kd = kd,
                )
                for (f in 1..5) {
                    val gid = engine.geomId("${prefix}_f${f}_dp_col")
                    if (gid >= 0) dpGeomToHandFinger[gid] = hand to f
                }
                for (gid in 0 until engine.ngeom) {
                    val gname = engine.geomName(gid)
                    if (gname != null && gname.startsWith("${prefix}_")) geomToHand[gid] = hand
                }
            }

            val keyQpos = IntArray(HAND_SIM_KEY_COUNT)
            val keyLever = DoubleArray(HAND_SIM_KEY_COUNT)
            val keyGeomToMidi = HashMap<Int, Int>()
            for (midi in HAND_SIM_MIN_MIDI..HAND_SIM_MAX_MIDI) {
                val idx = midi - HAND_SIM_MIN_MIDI
                val jid = engine.jointId("key_${midi}_hinge")
                if (jid < 0) throw IllegalStateException("Missing MJCF key joint key_${midi}_hinge")
                keyQpos[idx] = engine.jointQposAdr(jid)
                keyLever[idx] = if (isBlackKey(midi)) 135.0 else 175.0
                for (suffix in listOf("geom", "front_geom", "rear_geom")) {
                    val gid = engine.geomId("key_${midi}_$suffix")
                    if (gid >= 0) keyGeomToMidi[gid] = midi
                }
            }
            return PianoRigIndex(
                hands = hands,
                keyQposAdr = keyQpos,
                keyLeverMm = keyLever,
                keyGeomToMidi = keyGeomToMidi,
                dpGeomToHandFinger = dpGeomToHandFinger,
                geomToHand = geomToHand,
            )
        }
    }
}

/** High, collision-free resting hover posture above all white and black keys. */
fun makeRestingQpos(rig: HandRigIndices, wristTxOverride: Double? = null): DoubleArray {
    val q = rig.refQpos.copyOf()
    if (wristTxOverride != null) q[0] = wristTxOverride
    q[1] = 0.240
    q[2] = 0.095
    q[3] = 0.0
    q[4] = 0.0
    q[5] = 0.0
    q[6] = 0.08
    q[7] = 0.12
    q[8] = -0.10
    q[9] = 0.10
    q[10] = 0.15
    q[11] = 0.15
    for (f in 2..5) {
        val base = 12 + (f - 2) * 4
        q[base] = INACTIVE_ABD_RAD[f]
        q[base + 1] = -0.14
        q[base + 2] = 0.72
        q[base + 3] = 0.38
    }
    return clipTo(q, rig.qLo, rig.qHi)
}
