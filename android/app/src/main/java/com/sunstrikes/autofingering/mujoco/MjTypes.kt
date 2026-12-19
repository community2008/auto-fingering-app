package com.sunstrikes.autofingering.mujoco

import org.json.JSONArray
import org.json.JSONObject
import java.math.BigDecimal
import java.math.RoundingMode
import java.security.MessageDigest

/**
 * Kotlin port of services/hand_physics/app/protocol.py.
 *
 * All numeric fields are IEEE-754 doubles ("f64"); the Python code uses numpy float64 everywhere,
 * so DoubleArray is the direct equivalent.  JSON is read/written with org.json (bundled with
 * Android); no dependency on any third party JSON library is required.
 */

const val HAND_SIM_PROTOCOL_VERSION: Int = 1
const val HAND_SIM_KEY_COUNT: Int = 88
const val HAND_SIM_MIN_MIDI: Int = 21
const val HAND_SIM_MAX_MIDI: Int = 108
const val HAND_SIM_WHITE_KEY_COUNT: Int = 52
const val HAND_SIM_MAX_OVERLAP_MM: Double = 5.0
const val MM_PER_METER: Double = 1000.0

const val PIANO_WHITE_KEY_W: Double = 24.0
const val PIANO_BLACK_KEY_H: Double = 100.0
const val PIANO_KEYS_Y: Double = 20.0
const val PIANO_KEYBED_BOTTOM_Y: Double = 162.0
const val REAL_WHITE_KEY_WIDTH_MM: Double = 23.5
const val PIANO_MM_TO_PX: Double = PIANO_WHITE_KEY_W / REAL_WHITE_KEY_WIDTH_MM
const val PIANO_PX_TO_MM: Double = REAL_WHITE_KEY_WIDTH_MM / PIANO_WHITE_KEY_W

/** Hand ("LH" | "RH" in the wire protocol). */
enum class Hand(val wire: String, val prefix: String) {
    LH("LH", "lh"),
    RH("RH", "rh");

    val other: Hand get() = if (this == LH) RH else LH

    companion object {
        fun parse(value: String): Hand = when (value.trim().uppercase()) {
            "LH" -> LH
            "RH" -> RH
            else -> throw ProtocolException("Invalid hand '$value' (expected LH or RH)")
        }
    }
}

/** Midi key layout tables from protocol.py. */
object PianoKeys {
    private val BLACK_SEMITONES: Set<Int> = setOf(1, 3, 6, 8, 10)
    private val SEMITONE_TO_KEY_POS: DoubleArray = doubleArrayOf(
        0.5, 0.928, 1.5, 2.072, 2.5, 3.5, 3.916, 4.5, 5.0, 5.5, 6.084, 6.5,
    )
    private val SEMITONE_TO_WHITE_INDEX: IntArray = intArrayOf(0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6)

    fun isBlackKey(midi: Int): Boolean = (midi % 12 + 12) % 12 in BLACK_SEMITONES

    fun keyPos(midi: Int): Double = ((midi / 12) - 1) * 7.0 + SEMITONE_TO_KEY_POS[midi % 12]

    fun whiteKeyIndex(midi: Int): Int = ((midi / 12) - 1) * 7 + SEMITONE_TO_WHITE_INDEX[midi % 12]

    private val A0_WHITE_INDEX: Int = whiteKeyIndex(HAND_SIM_MIN_MIDI)

    fun midiToWhiteUnitX(midi: Int): Double {
        val value = keyPos(midi) - A0_WHITE_INDEX
        return maxOf(0.35, minOf(HAND_SIM_WHITE_KEY_COUNT.toDouble() - 0.35, value))
    }

    /** Convert a MIDI key (21..108) to world +X in mm aligned to the SVG keyboard. */
    fun keyXMm(midi: Int): Double = midiToWhiteUnitX(midi) * REAL_WHITE_KEY_WIDTH_MM
}

fun isBlackKey(midi: Int): Boolean = PianoKeys.isBlackKey(midi)
fun keyXMm(midi: Int): Double = PianoKeys.keyXMm(midi)

/** Canonical 28-DOF standard "M" hand skeleton joint names (per hand; hand prefix added separately). */
object MHand {
    val JOINT_NAMES: List<String> = listOf(
        "wrist_tx", "wrist_ty", "wrist_tz", "forearm_roll", "wrist_pitch", "wrist_yaw",
        "cmc4_flex", "cmc5_flex", "f1_cmc_abd", "f1_cmc_flex", "f1_mcp_flex", "f1_ip_flex",
        "f2_mcp_abd", "f2_mcp_flex", "f2_pip_flex", "f2_dip_flex",
        "f3_mcp_abd", "f3_mcp_flex", "f3_pip_flex", "f3_dip_flex",
        "f4_mcp_abd", "f4_mcp_flex", "f4_pip_flex", "f4_dip_flex",
        "f5_mcp_abd", "f5_mcp_flex", "f5_pip_flex", "f5_dip_flex",
    )
    val BONE_SUFFIXES: List<String> = listOf(
        "forearm", "palm", "cmc4", "cmc5", "f1_mc", "f1_pp", "f1_dp",
        "f2_pp", "f2_mp", "f2_dp", "f3_pp", "f3_mp", "f3_dp",
        "f4_pp", "f4_mp", "f4_dp", "f5_pp", "f5_mp", "f5_dp",
    )

    fun jointNames(hand: Hand): List<String> = JOINT_NAMES.map { "${hand.prefix}_$it" }
    fun boneNames(hand: Hand): List<String> = BONE_SUFFIXES.map { "${hand.prefix}_$it" }
}

/** Finger pad radius in mm (index 0 is a sentinel so the list can be indexed by finger 1..5). */
val M_HAND_PAD_RADIUS_MM: DoubleArray = doubleArrayOf(0.0, 8.0, 6.6, 6.8, 6.4, 5.7)
val BASE_FINGER_LENGTH_MM: DoubleArray = doubleArrayOf(0.0, 59.0, 75.0, 83.0, 78.0, 64.0)
const val METACARPAL_1_LENGTH_MM: Double = 41.0

/** World frame constants (mm) mirrored from protocol.WorldFrameMm. */
object WorldFrameMm {
    const val pianoMinMidi: Int = HAND_SIM_MIN_MIDI
    const val pianoMaxMidi: Int = HAND_SIM_MAX_MIDI
    const val keyCount: Int = HAND_SIM_KEY_COUNT
    const val whiteKeyCount: Int = HAND_SIM_WHITE_KEY_COUNT
    const val whiteKeyWidthMm: Double = REAL_WHITE_KEY_WIDTH_MM
    const val pianoWidthMm: Double = HAND_SIM_WHITE_KEY_COUNT * REAL_WHITE_KEY_WIDTH_MM
    val fallboardRearYMm: Double = PIANO_KEYS_Y * PIANO_PX_TO_MM
    val blackKeyFrontYMm: Double = (PIANO_KEYS_Y + PIANO_BLACK_KEY_H) * PIANO_PX_TO_MM
    val whiteKeyFrontYMm: Double = PIANO_KEYBED_BOTTOM_Y * PIANO_PX_TO_MM
    const val whiteKeyTopZMm: Double = 0.0
    const val whiteKeyTravelMm: Double = 10.0
    const val blackKeyTopZMm: Double = 12.0
    const val blackKeyTravelMm: Double = 8.0
}

/** Error raised for malformed protocol input (pydantic ValidationError equivalent). */
class ProtocolException(message: String) : IllegalArgumentException(message)

/** Python's round(x, ndigits) (correctly rounded, half-even on the binary value). */
fun pyRound(value: Double, digits: Int): Double {
    if (!value.isFinite()) return value
    return BigDecimal(value).setScale(digits, RoundingMode.HALF_EVEN).toDouble()
}

/** pydantic FiniteFloat: JSON numbers must be finite. */
private fun requireFinite(value: Double?, field: String): Double {
    if (value == null || !value.isFinite()) throw ProtocolException("Expected finite number for $field")
    return value
}

private fun JSONObject.optDoubleOrNull(key: String): Double? {
    if (!has(key) || isNull(key)) return null
    return try { getDouble(key) } catch (e: Exception) { throw ProtocolException("Field '$key' must be a number") }
}

private fun JSONObject.optIntOrNull(key: String): Int? {
    if (!has(key) || isNull(key)) return null
    val v = get(key)
    if (v !is Number) throw ProtocolException("Field '$key' must be an integer")
    return v.toInt()
}

private fun JSONObject.optBooleanOrNull(key: String): Boolean? {
    if (!has(key) || isNull(key)) return null
    val v = get(key)
    if (v !is Boolean) throw ProtocolException("Field '$key' must be a boolean")
    return v
}

private fun JSONObject.optStringOrNull(key: String): String? {
    if (!has(key) || isNull(key)) return null
    val v = get(key)
    if (v !is String) throw ProtocolException("Field '$key' must be a string")
    return v
}

/** protocol.KeyContactInput (extra fields are ignored). */
data class KeyContactInput(
    val hand: Hand,
    val finger: Int,
    val midi: Int,
    val startSec: Double,
    val endSec: Double,
    val noteUid: String? = null,
    val silentSubstitution: Boolean? = null,
    val arpeggioOrder: Int? = null,
    val ambiguousArpeggio: Boolean? = null,
    val phraseId: Int? = null,
) {
    init {
        if (finger !in 1..5) throw ProtocolException("Invalid KeyContactInput: finger must be 1..5, got $finger")
        if (midi !in HAND_SIM_MIN_MIDI..HAND_SIM_MAX_MIDI) {
            throw ProtocolException("Invalid KeyContactInput: midi $midi out of range $HAND_SIM_MIN_MIDI..$HAND_SIM_MAX_MIDI")
        }
        if (!startSec.isFinite() || !endSec.isFinite()) throw ProtocolException("Expected finite number")
        if (endSec < startSec) throw ProtocolException("Invalid KeyContactInput: endSec < startSec")
        if (arpeggioOrder != null && arpeggioOrder < 0) throw ProtocolException("arpeggioOrder must be >= 0")
        if (phraseId != null && phraseId < 0) throw ProtocolException("phraseId must be >= 0")
    }

    fun toJson(): JSONObject = JSONObject().apply {
        put("hand", hand.wire)
        put("finger", finger)
        put("midi", midi)
        put("startSec", startSec)
        put("endSec", endSec)
        if (noteUid != null) put("noteUid", noteUid)
        if (silentSubstitution != null) put("silentSubstitution", silentSubstitution)
        if (arpeggioOrder != null) put("arpeggioOrder", arpeggioOrder)
        if (ambiguousArpeggio != null) put("ambiguousArpeggio", ambiguousArpeggio)
        if (phraseId != null) put("phraseId", phraseId)
    }

    companion object {
        fun fromJson(o: JSONObject): KeyContactInput {
            val handRaw = o.optString("hand", "")
            val hand = Hand.parse(handRaw)
            val fingerRaw = o.opt("finger")
            val finger = (fingerRaw as? Number)?.toInt()
                ?: throw ProtocolException("KeyContactInput.finger is required")
            val midiRaw = o.opt("midi")
            val midi = (midiRaw as? Number)?.toInt()
                ?: throw ProtocolException("KeyContactInput.midi is required")
            val start = requireFinite(o.optDoubleOrNull("startSec"), "KeyContactInput.startSec")
            val end = requireFinite(o.optDoubleOrNull("endSec"), "KeyContactInput.endSec")
            return KeyContactInput(
                hand = hand, finger = finger, midi = midi, startSec = start, endSec = end,
                noteUid = o.optStringOrNull("noteUid"),
                silentSubstitution = o.optBooleanOrNull("silentSubstitution"),
                arpeggioOrder = o.optIntOrNull("arpeggioOrder"),
                ambiguousArpeggio = o.optBooleanOrNull("ambiguousArpeggio"),
                phraseId = o.optIntOrNull("phraseId"),
            )
        }
    }
}

/** protocol.HandSimRequest (extra fields are ignored, like pydantic model_config extra="ignore"). */
data class HandSimRequest(
    val protocolVersion: Int,
    val contactsHash: String,
    val contacts: List<KeyContactInput>,
    val windowStartSec: Double? = null,
    val windowEndSec: Double? = null,
    val sampleRateHz: Double? = null,
    val handSpanProfile: String? = null,
    val invalidatedPhraseIds: List<Int>? = null,
    val focusSec: Double? = null,
    val previousContactsHash: String? = null,
    val sessionId: String? = null,
    val focusEpoch: Int? = null,
) {
    init {
        if (protocolVersion != HAND_SIM_PROTOCOL_VERSION) throw ProtocolException("protocolVersion must be 1")
        if (contactsHash.isEmpty()) throw ProtocolException("contactsHash must not be empty")
        if (windowStartSec != null && windowEndSec != null && windowEndSec < windowStartSec) {
            throw ProtocolException("Invalid HandSimRequest: windowEndSec < windowStartSec")
        }
        if (sampleRateHz != null && (!sampleRateHz.isFinite() || sampleRateHz <= 0.0 || sampleRateHz > 500.0)) {
            throw ProtocolException("sampleRateHz must be in (0, 500]")
        }
        if (windowStartSec != null && !windowStartSec.isFinite()) throw ProtocolException("Expected finite number")
        if (windowEndSec != null && !windowEndSec.isFinite()) throw ProtocolException("Expected finite number")
        if (focusSec != null && !focusSec.isFinite()) throw ProtocolException("Expected finite number")
        if (handSpanProfile != null && handSpanProfile !in setOf("S", "M", "L")) {
            throw ProtocolException("handSpanProfile must be one of S, M, L")
        }
        if (focusEpoch != null && focusEpoch < 0) throw ProtocolException("focusEpoch must be >= 0")
    }

    companion object {
        fun fromJson(json: String): HandSimRequest {
            val o = try { JSONObject(json) } catch (e: Exception) {
                throw ProtocolException("Invalid HandSimRequest JSON: ${e.message}")
            }
            val versionRaw = o.opt("protocolVersion")
            val version = (versionRaw as? Number)?.toInt()
                ?: throw ProtocolException("protocolVersion is required")
            val hash = o.opt("contactsHash") as? String
                ?: throw ProtocolException("contactsHash is required")
            val contactsArr = o.optJSONArray("contacts")
                ?: throw ProtocolException("contacts is required")
            val contacts = ArrayList<KeyContactInput>(contactsArr.length())
            for (i in 0 until contactsArr.length()) {
                val item = contactsArr.optJSONObject(i)
                    ?: throw ProtocolException("contacts[$i] must be an object")
                contacts.add(KeyContactInput.fromJson(item))
            }
            val ids: List<Int>? = o.optJSONArray("invalidatedPhraseIds")?.let { arr ->
                (0 until arr.length()).map { i ->
                    val n = arr.opt(i) as? Number ?: throw ProtocolException("invalidatedPhraseIds must be integers")
                    n.toInt()
                }
            }
            return HandSimRequest(
                protocolVersion = version,
                contactsHash = hash,
                contacts = contacts,
                windowStartSec = o.optDoubleOrNull("windowStartSec"),
                windowEndSec = o.optDoubleOrNull("windowEndSec"),
                sampleRateHz = o.optDoubleOrNull("sampleRateHz"),
                handSpanProfile = o.optStringOrNull("handSpanProfile"),
                invalidatedPhraseIds = ids,
                focusSec = o.optDoubleOrNull("focusSec"),
                previousContactsHash = o.optStringOrNull("previousContactsHash"),
                sessionId = o.optStringOrNull("sessionId"),
                focusEpoch = o.optIntOrNull("focusEpoch"),
            )
        }
    }
}

data class HandSimCacheStats(
    val cacheHits: Int,
    val recomputedWindows: Int,
    val preservedHands: Int,
    val totalWindows: Int,
    val readyWindows: Int,
    val cachedScores: Int = 0,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("cacheHits", cacheHits)
        put("recomputedWindows", recomputedWindows)
        put("preservedHands", preservedHands)
        put("totalWindows", totalWindows)
        put("readyWindows", readyWindows)
        put("cachedScores", cachedScores)
    }
}

/** protocol.HandSimHandState. Positions are lists of [x_mm, y_svg_mm, z_mm]. */
data class HandSimHandState(
    val jointAngles: List<Double>,
    val tipPositionsMm: List<List<Double>>,
    val wristMm: List<Double>,
    val hidden: Boolean,
    val timingDeviation: Boolean,
    val unorderedArpeggio: Boolean,
    val reasons: List<String>,
    val maxOverlapMm: Double,
    val distalJointPositionsMm: List<List<Double>>? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("jointAngles", JSONArray(jointAngles))
        put("tipPositionsMm", positionsToJson(tipPositionsMm))
        put("wristMm", JSONArray(wristMm))
        put("hidden", hidden)
        put("timingDeviation", timingDeviation)
        put("unorderedArpeggio", unorderedArpeggio)
        put("reasons", JSONArray(reasons))
        put("maxOverlapMm", maxOverlapMm)
        if (distalJointPositionsMm != null) {
            put("distalJointPositionsMm", positionsToJson(distalJointPositionsMm))
        }
    }
}

private fun positionsToJson(pos: List<List<Double>>): JSONArray {
    val arr = JSONArray()
    for (p in pos) arr.put(JSONArray(p))
    return arr
}

data class HandSimHands(val LH: HandSimHandState, val RH: HandSimHandState) {
    operator fun get(hand: Hand): HandSimHandState = if (hand == Hand.LH) LH else RH

    fun toJson(): JSONObject = JSONObject().apply {
        put("LH", LH.toJson())
        put("RH", RH.toJson())
    }
}

data class HandSimFrame(
    val timeSec: Double,
    val hands: HandSimHands,
    val keyDepthsMm: List<Double>,
    val extraMidis: List<Int>? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("timeSec", timeSec)
        put("hands", hands.toJson())
        put("keyDepthsMm", JSONArray(keyDepthsMm))
        if (extraMidis != null) put("extraMidis", JSONArray(extraMidis))
    }
}

/** protocol.HandSimResponse. Optional fields are omitted from JSON when null (exclude_none=True). */
data class HandSimResponse(
    val contactsHash: String,
    val sampleRateHz: Double,
    val windowStartSec: Double,
    val windowEndSec: Double,
    val frames: List<HandSimFrame>,
    val protocolVersion: Int = HAND_SIM_PROTOCOL_VERSION,
    val handModel: String = "M",
    val complete: Boolean = true,
    val readyWindowIndices: List<Int>? = null,
    val totalWindows: Int? = null,
    val windowSizeSec: Double? = null,
    val scoreStartSec: Double? = null,
    val scoreEndSec: Double? = null,
    val focusEpoch: Int? = null,
    val cacheStats: HandSimCacheStats? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("protocolVersion", protocolVersion)
        put("contactsHash", contactsHash)
        put("handModel", handModel)
        put("sampleRateHz", sampleRateHz)
        put("windowStartSec", windowStartSec)
        put("windowEndSec", windowEndSec)
        put("frames", JSONArray().apply { for (f in frames) put(f.toJson()) })
        put("complete", complete)
        if (readyWindowIndices != null) put("readyWindowIndices", JSONArray(readyWindowIndices))
        if (totalWindows != null) put("totalWindows", totalWindows)
        if (windowSizeSec != null) put("windowSizeSec", windowSizeSec)
        if (scoreStartSec != null) put("scoreStartSec", scoreStartSec)
        if (scoreEndSec != null) put("scoreEndSec", scoreEndSec)
        if (focusEpoch != null) put("focusEpoch", focusEpoch)
        if (cacheStats != null) put("cacheStats", cacheStats.toJson())
    }

    fun toJsonString(): String = toJson().toString()
}

// ---------------------------------------------------------------------------------------------
// Canonical contact hash (protocol.compute_key_contacts_hash / src/handSim/protocol.ts)
// ---------------------------------------------------------------------------------------------

private fun jsJsonString(s: String): String {
    val sb = StringBuilder(s.length + 2)
    sb.append('"')
    for (ch in s) {
        when (ch) {
            '"' -> sb.append("\\\"")
            '\\' -> sb.append("\\\\")
            '\n' -> sb.append("\\n")
            '\r' -> sb.append("\\r")
            '\t' -> sb.append("\\t")
            '\b' -> sb.append("\\b")
            '\u000c' -> sb.append("\\f")
            else -> if (ch < ' ') sb.append(String.format("\\u%04x", ch.code)) else sb.append(ch)
        }
    }
    sb.append('"')
    return sb.toString()
}

/** protocol._format_js_number: best-effort JavaScript Number serialization after round(x, 9). */
private fun formatJsNumber(value: Double): String {
    val rounded = pyRound(value, 9)
    if (rounded == 0.0) return "0"
    if (rounded == Math.rint(rounded) && Math.abs(rounded) < 9.0e15) {
        return rounded.toLong().toString()
    }
    val absV = Math.abs(rounded)
    // Python repr() keeps decimal notation down to 1e-4; Java's Double.toString switches to
    // scientific notation at 1e-3, so format the decimal range explicitly to match JS output.
    if (absV >= 1e-6 && absV < 1e-3) {
        var s = String.format(java.util.Locale.US, "%.9f", rounded)
        s = s.trimEnd('0').trimEnd('.')
        return s
    }
    if (absV < 1e-6) {
        var s = String.format(java.util.Locale.US, "%.9e", rounded)
        val parts = s.split("e")
        var mantissa = parts[0].trimEnd('0').trimEnd('.')
        val exp = parts[1].toInt()
        return "${mantissa}e$exp"
    }
    return rounded.toString()
}

private fun normalizeNumber(value: Double): String {
    val rounded = pyRound(value, 9)
    if (rounded == 0.0) return "0"
    if (rounded == Math.rint(rounded) && Math.abs(rounded) < 9.0e15) {
        return rounded.toLong().toString()
    }
    return formatJsNumber(rounded)
}

private fun canonicalContactJson(c: KeyContactInput): String {
    val sb = StringBuilder()
    sb.append("{\"hand\":").append(jsJsonString(c.hand.wire))
    sb.append(",\"finger\":").append(c.finger)
    sb.append(",\"midi\":").append(c.midi)
    sb.append(",\"startSec\":").append(normalizeNumber(c.startSec))
    sb.append(",\"endSec\":").append(normalizeNumber(c.endSec))
    sb.append(",\"noteUid\":").append(if (c.noteUid == null) "null" else jsJsonString(c.noteUid))
    sb.append(",\"silentSubstitution\":").append(if (c.silentSubstitution == true) "true" else "false")
    sb.append(",\"arpeggioOrder\":").append(c.arpeggioOrder?.toString() ?: "null")
    sb.append(",\"ambiguousArpeggio\":").append(if (c.ambiguousArpeggio == true) "true" else "false")
    sb.append(",\"phraseId\":").append(c.phraseId?.toString() ?: "null")
    sb.append('}')
    return sb.toString()
}

private fun contactSortCompare(a: KeyContactInput, b: KeyContactInput): Int {
    var r = pyRound(a.startSec, 9).compareTo(pyRound(b.startSec, 9))
    if (r != 0) return r
    r = (if (a.hand == Hand.LH) 0 else 1).compareTo(if (b.hand == Hand.LH) 0 else 1)
    if (r != 0) return r
    r = a.midi.compareTo(b.midi)
    if (r != 0) return r
    r = a.finger.compareTo(b.finger)
    if (r != 0) return r
    r = pyRound(a.endSec, 9).compareTo(pyRound(b.endSec, 9))
    if (r != 0) return r
    r = (a.noteUid ?: "").compareTo(b.noteUid ?: "")
    if (r != 0) return r
    r = (if (a.silentSubstitution == true) 1 else 0).compareTo(if (b.silentSubstitution == true) 1 else 0)
    if (r != 0) return r
    r = (a.arpeggioOrder ?: -1).compareTo(b.arpeggioOrder ?: -1)
    if (r != 0) return r
    r = (if (a.ambiguousArpeggio == true) 1 else 0).compareTo(if (b.ambiguousArpeggio == true) 1 else 0)
    if (r != 0) return r
    return (a.phraseId ?: -1).compareTo(b.phraseId ?: -1)
}

/**
 * SHA-256 of the canonical contacts payload.  Matches protocol.compute_key_contacts_hash for the
 * ordinary numeric ranges used by the app.  TODO(android): cross-check edge-case number formatting
 * (very large / sub-1e-4 values) against the TypeScript implementation on a device.
 */
fun computeKeyContactsHash(contacts: List<KeyContactInput>): String {
    val canonical = contacts.sortedWith { a, b -> contactSortCompare(a, b) }
    val sb = StringBuilder()
    sb.append("{\"protocolVersion\":").append(HAND_SIM_PROTOCOL_VERSION).append(",\"contacts\":[")
    for ((i, c) in canonical.withIndex()) {
        if (i > 0) sb.append(',')
        sb.append(canonicalContactJson(c))
    }
    sb.append("]}")
    val digest = MessageDigest.getInstance("SHA-256").digest(sb.toString().toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { "%02x".format(it) }
}
