package com.sunstrikes.autofingering.mujoco

/**
 * Minimal MuJoCo model + MjData surface needed by the Kotlin port of the hand simulation.
 *
 * The existing JNI bridge (MujocoNative.java / afmujoco_jni.cpp) only exposes `nativeProbe(path)`
 * and the stateless `nativeStep(modelHandle, dataHandle, outQpos, outQvel)`.  The controller,
 * planner and validator need to *retain* a loaded mjModel/mjData, create scratch MjData objects
 * for IK / validation, read contacts/Jacobians/sites and write qpos/qvel/ctrl.  Those native
 * methods are NOT added yet; this interface isolates the rest of the port from that work.  A
 * future `JniMujocoEngine : MujocoEngine` is expected to hold (modelHandle, dataHandle) longs.
 *
 * Required JNI surface (proposed; object types are MuJoCo's int mjtObj values)
 * ---------------------------------------------------------------------------
 *   long   nativeLoadModel(String xmlPath)                       // mj_loadXML -> mjModel*
 *   long   nativeMakeData(long modelHandle)                      // mj_makeData -> mjData*
 *   void   nativeDeleteModel(long modelHandle)                  // mj_deleteModel
 *   void   nativeDeleteData(long dataHandle)                    // mj_deleteData
 *   long[] nativeModelDims(long modelHandle)                    // [nq, nv, nu, ngeom, njnt]
 *   double nativeGetTimestep(long modelHandle)                  // model->opt.timestep
 *   void   nativeSetTimestep(long modelHandle, double dt)       // model->opt.timestep = dt
 *   void   nativeQpos0(long modelHandle, double[] out)          // model->qpos0
 *   int    nativeName2Id(long modelHandle, int objType, String name)
 *   String nativeId2Name(long modelHandle, int objType, int id) // null when id2name returns NULL
 *   int    nativeJointQposAdr(long modelHandle, int jointId)
 *   int    nativeJointDofAdr(long modelHandle, int jointId)
 *   void   nativeJointRange(long modelHandle, int jointId, double[] out2)
 *   void   nativeResetData(long modelHandle, long dataHandle)   // mj_resetData
 *   void   nativeForward(long m, long d)                        // mj_forward
 *   void   nativeKinematics(long m, long d)                     // mj_kinematics
 *   void   nativeComPos(long m, long d)                         // mj_comPos
 *   void   nativeStepRetained(long m, long d)                   // mj_step on retained handles
 *   int    nativeNcon(long dataHandle)
 *   void   nativeContact(long dataHandle, int i, double[] out3)// [geom1, geom2, dist]
 *   void   nativeContactForce(long m, long d, int i, double[] out6) // mj_contactForce, [0]=normal
 *   void   nativeJacSite(long m, long d, int siteId, double[] outJacp) // 3*nv row-major jacp
 *   double nativeGetQpos(long dataHandle, int i)
 *   void   nativeSetQpos(long dataHandle, int i, double v)
 *   double nativeGetQvel(long dataHandle, int i)
 *   void   nativeSetQvel(long dataHandle, int i, double v)
 *   double nativeGetQfrcBias(long dataHandle, int i)
 *   double nativeGetCtrl(long dataHandle, int i)
 *   void   nativeSetCtrl(long dataHandle, int i, double v)
 *   void   nativeGetQposAll(long dataHandle, double[] out)      // bulk snapshot (nq)
 *   void   nativeSetQposAll(long dataHandle, double[] values)   // bulk restore (qpos)
 *   void   nativeGetQvelAll(long dataHandle, double[] out)
 *   void   nativeSetQvelAll(long dataHandle, double[] values)
 *   void   nativeSiteXpos(long dataHandle, int siteId, double[] out3)
 *   void   nativeGeomXpos(long dataHandle, int geomId, double[] out3)
 *
 * Existing `nativeStep` writes float arrays (single precision!); the port requires doubles because
 * Python/numpy runs in f64.  Keep the old method for the probe, add the retained/f64 methods above.
 *
 * `newData()` must return a new engine sharing the same native mjModel but owning a fresh mjData,
 * equivalent to `mujoco.MjData(model)`.  The caller owns the returned wrapper.
 */
interface MujocoEngine {
    /** Creates a new MjData for the same model (mujoco.MjData(model)). */
    fun newData(): MujocoEngine

    /** Release native data handle; optional, default no-op. */
    fun close() {}

    val nq: Int
    val nv: Int
    val nu: Int
    val ngeom: Int
    val njnt: Int

    var timestep: Double

    fun qpos0(): DoubleArray

    fun jointId(name: String): Int
    fun actuatorId(name: String): Int
    fun siteId(name: String): Int
    fun geomId(name: String): Int
    fun geomName(geomId: Int): String?
    fun jointQposAdr(jointId: Int): Int
    fun jointDofAdr(jointId: Int): Int
    /** [rangeMin, rangeMax] for the joint; MuJoCo jnt_limited is not checked here. */
    fun jointRange(jointId: Int): DoubleArray

    fun resetData()
    fun forward()
    fun kinematics()
    fun comPos()
    fun step()

    fun ncon(): Int
    fun contact(index: Int): MjContact
    /** mj_contactForce: out6[0] is the normal force magnitude in N. */
    fun contactForce(index: Int, out6: DoubleArray)
    /** mj_jacSite position Jacobian: outJacp is 3*nv row-major (row k at k*nv). */
    fun jacSite(siteId: Int, outJacp: DoubleArray)

    fun qpos(index: Int): Double
    fun setQpos(index: Int, value: Double)
    fun qvel(index: Int): Double
    fun setQvel(index: Int, value: Double)
    fun qfrcBias(index: Int): Double
    fun ctrl(index: Int): Double
    fun setCtrl(index: Int, value: Double)

    fun copyQpos(): DoubleArray
    fun copyQvel(): DoubleArray
    fun setAllQpos(values: DoubleArray)
    fun setAllQvel(values: DoubleArray)

    fun siteXpos(siteId: Int): DoubleArray
    fun geomXpos(geomId: Int): DoubleArray
}

/** Lightweight contact view (mjData.contact[i].geom1/geom2/dist). */
data class MjContact(val geom1: Int, val geom2: Int, val dist: Double)
