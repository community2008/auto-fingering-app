package com.sunstrikes.autofingering.mujoco

/**
 * MujocoEngine backed by the NDK libmujoco.so retained model/data handles.
 *
 * A secondary engine from [newData] shares the model handle but owns its own
 * mjData; closing a secondary engine never frees the shared model.
 */
class JniMujocoEngine private constructor(
    private val modelHandle: Long,
    private var dataHandle: Long,
    private val ownsModel: Boolean,
) : MujocoEngine {
    private val dims: IntArray = MujocoNative.nativeModelDims(modelHandle)

    override val nq: Int get() = dims[0]
    override val nv: Int get() = dims[1]
    override val nu: Int get() = dims[2]
    override val ngeom: Int get() = dims[3]
    override val njnt: Int get() = dims[4]

    override var timestep: Double
        get() = MujocoNative.nativeGetTimestep(modelHandle)
        set(value) = MujocoNative.nativeSetTimestep(modelHandle, value)

    override fun newData(): MujocoEngine =
        JniMujocoEngine(modelHandle, MujocoNative.nativeMakeData(modelHandle), false)

    override fun close() {
        if (dataHandle != 0L) {
            MujocoNative.nativeDeleteData(dataHandle)
            dataHandle = 0L
        }
        if (ownsModel) {
            MujocoNative.nativeDeleteModel(modelHandle)
        }
    }

    override fun qpos0(): DoubleArray {
        val out = DoubleArray(nq)
        MujocoNative.nativeQpos0(modelHandle, out)
        return out
    }

    override fun jointId(name: String): Int = MujocoNative.nativeName2Id(modelHandle, OBJ_JOINT, name)
    override fun actuatorId(name: String): Int = MujocoNative.nativeName2Id(modelHandle, OBJ_ACTUATOR, name)
    override fun siteId(name: String): Int = MujocoNative.nativeName2Id(modelHandle, OBJ_SITE, name)
    override fun geomId(name: String): Int = MujocoNative.nativeName2Id(modelHandle, OBJ_GEOM, name)
    override fun geomName(geomId: Int): String? = MujocoNative.nativeId2Name(modelHandle, OBJ_GEOM, geomId)
    override fun jointQposAdr(jointId: Int): Int = MujocoNative.nativeJointQposAdr(modelHandle, jointId)
    override fun jointDofAdr(jointId: Int): Int = MujocoNative.nativeJointDofAdr(modelHandle, jointId)

    override fun jointRange(jointId: Int): DoubleArray {
        val out = DoubleArray(2)
        MujocoNative.nativeJointRange(modelHandle, jointId, out)
        return out
    }

    override fun resetData() = MujocoNative.nativeResetData(modelHandle, dataHandle)
    override fun forward() = MujocoNative.nativeForward(modelHandle, dataHandle)
    override fun kinematics() = MujocoNative.nativeKinematics(modelHandle, dataHandle)
    override fun comPos() = MujocoNative.nativeComPos(modelHandle, dataHandle)
    override fun step() = MujocoNative.nativeStepRetained(modelHandle, dataHandle)

    override fun ncon(): Int = MujocoNative.nativeNcon(dataHandle)

    override fun contact(index: Int): MjContact {
        val out = DoubleArray(3)
        MujocoNative.nativeContact(dataHandle, index, out)
        return MjContact(out[0].toInt(), out[1].toInt(), out[2])
    }

    override fun contactForce(index: Int, out6: DoubleArray) =
        MujocoNative.nativeContactForce(modelHandle, dataHandle, index, out6)

    override fun jacSite(siteId: Int, outJacp: DoubleArray) =
        MujocoNative.nativeJacSite(modelHandle, dataHandle, siteId, outJacp)

    override fun qpos(index: Int): Double = MujocoNative.nativeGetQpos(dataHandle, index)
    override fun setQpos(index: Int, value: Double) = MujocoNative.nativeSetQpos(dataHandle, index, value)
    override fun qvel(index: Int): Double = MujocoNative.nativeGetQvel(dataHandle, index)
    override fun setQvel(index: Int, value: Double) = MujocoNative.nativeSetQvel(dataHandle, index, value)
    override fun qfrcBias(index: Int): Double = MujocoNative.nativeGetQfrcBias(dataHandle, index)
    override fun ctrl(index: Int): Double = MujocoNative.nativeGetCtrl(dataHandle, index)
    override fun setCtrl(index: Int, value: Double) = MujocoNative.nativeSetCtrl(dataHandle, index, value)

    override fun copyQpos(): DoubleArray {
        val out = DoubleArray(nq)
        MujocoNative.nativeCopyQpos(modelHandle, dataHandle, out)
        return out
    }

    override fun copyQvel(): DoubleArray {
        val out = DoubleArray(nv)
        MujocoNative.nativeCopyQvel(modelHandle, dataHandle, out)
        return out
    }

    override fun setAllQpos(values: DoubleArray) = MujocoNative.nativeSetQposAll(modelHandle, dataHandle, values)
    override fun setAllQvel(values: DoubleArray) = MujocoNative.nativeSetQvelAll(modelHandle, dataHandle, values)

    override fun siteXpos(siteId: Int): DoubleArray {
        val out = DoubleArray(3)
        MujocoNative.nativeSiteXpos(dataHandle, siteId, out)
        return out
    }

    override fun geomXpos(geomId: Int): DoubleArray {
        val out = DoubleArray(3)
        MujocoNative.nativeGeomXpos(dataHandle, geomId, out)
        return out
    }

    companion object {
        // mjtObj enum values from mujoco/mjtype.h.
        private const val OBJ_JOINT = 3
        private const val OBJ_GEOM = 5
        private const val OBJ_SITE = 6
        private const val OBJ_ACTUATOR = 19

        /** Load an MJCF file and return an engine owning its model + first mjData. */
        fun load(xmlPath: String): JniMujocoEngine {
            MujocoNative.ensureLoaded()
            val model = MujocoNative.nativeLoadModel(xmlPath)
            check(model != 0L) { "mj_loadXML failed for $xmlPath" }
            val data = MujocoNative.nativeMakeData(model)
            check(data != 0L) { "mj_makeData failed" }
            return JniMujocoEngine(model, data, true)
        }
    }
}
