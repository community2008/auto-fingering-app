#include <jni.h>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "mujoco/mujoco.h"

// Minimal JNI bridge for the on-device MuJoCo hand model. The XML is written
// to app storage by MujocoNative.java because mj_loadXML expects a file path.
extern "C" JNIEXPORT jstring JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeProbe(
    JNIEnv* env, jclass, jstring xmlPath) {
  const char* path = env->GetStringUTFChars(xmlPath, nullptr);
  if (!path) return env->NewStringUTF("ERROR: null xml path");

  char err[2048];
  err[0] = '\0';
  mjModel* model = mj_loadXML(path, nullptr, err, sizeof(err));
  env->ReleaseStringUTFChars(xmlPath, path);
  if (!model) {
    std::string message = "ERROR: mj_loadXML failed: ";
    message += err;
    return env->NewStringUTF(message.c_str());
  }

  mjData* data = mj_makeData(model);
  if (!data) {
    mj_deleteModel(model);
    return env->NewStringUTF("ERROR: mj_makeData failed");
  }
  mj_resetData(model, data);
  mj_forward(model, data);

  char out[1024];
  std::snprintf(out, sizeof(out),
                "OK nq=%d nv=%d nu=%d nbody=%d njnt=%d ngeom=%d timestep=%.6f qpos0=%.4f qposLast=%.4f",
                model->nq, model->nv, model->nu, model->nbody, model->njnt,
                model->ngeom, model->opt.timestep,
                model->nq > 0 ? data->qpos[0] : 0.0,
                model->nq > 0 ? data->qpos[model->nq - 1] : 0.0);
  mj_deleteData(data);
  mj_deleteModel(model);
  return env->NewStringUTF(out);
}

// One physics step of the given qpos/qvel. Returns a new qpos snapshot to the
// caller (filled FloatArray) so later Kotlin controller/planner code can call
// MuJoCo without keeping raw native pointers across the JNI boundary.
extern "C" JNIEXPORT jint JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeStep(
    JNIEnv* env, jclass, jlong modelHandle, jlong dataHandle, jfloatArray outQpos,
    jfloatArray outQvel) {
  auto* model = reinterpret_cast<mjModel*>(modelHandle);
  auto* data = reinterpret_cast<mjData*>(dataHandle);
  if (!model || !data) return -1;
  mj_step(model, data);
  jsize nq = static_cast<jsize>(model->nq);
  jsize nv = static_cast<jsize>(model->nv);
  if (outQpos && env->GetArrayLength(outQpos) >= nq) {
    std::vector<jfloat> tmp(nq);
    for (jsize i = 0; i < nq; ++i) tmp[i] = static_cast<jfloat>(data->qpos[i]);
    env->SetFloatArrayRegion(outQpos, 0, nq, tmp.data());
  }
  if (outQvel && env->GetArrayLength(outQvel) >= nv) {
    std::vector<jfloat> tmp(nv);
    for (jsize i = 0; i < nv; ++i) tmp[i] = static_cast<jfloat>(data->qvel[i]);
    env->SetFloatArrayRegion(outQvel, 0, nv, tmp.data());
  }
  return 0;
}

// ---- retained model/data JNI surface used by the Kotlin MuJoCo port ----

extern "C" JNIEXPORT jlong JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeLoadModel(
    JNIEnv* env, jclass, jstring xmlPath) {
  const char* path = env->GetStringUTFChars(xmlPath, nullptr);
  if (!path) return 0;
  char err[2048];
  err[0] = '\0';
  mjModel* model = mj_loadXML(path, nullptr, err, sizeof(err));
  env->ReleaseStringUTFChars(xmlPath, path);
  return reinterpret_cast<jlong>(model);
}

extern "C" JNIEXPORT jlong JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeMakeData(
    JNIEnv*, jclass, jlong modelHandle) {
  auto* model = reinterpret_cast<mjModel*>(modelHandle);
  return model ? reinterpret_cast<jlong>(mj_makeData(model)) : 0;
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeDeleteModel(
    JNIEnv*, jclass, jlong modelHandle) {
  if (modelHandle) mj_deleteModel(reinterpret_cast<mjModel*>(modelHandle));
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeDeleteData(
    JNIEnv*, jclass, jlong dataHandle) {
  if (dataHandle) mj_deleteData(reinterpret_cast<mjData*>(dataHandle));
}

extern "C" JNIEXPORT jintArray JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeModelDims(
    JNIEnv* env, jclass, jlong modelHandle) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  jint dims[5] = {0, 0, 0, 0, 0};
  if (m) {
    dims[0] = m->nq; dims[1] = m->nv; dims[2] = m->nu;
    dims[3] = m->ngeom; dims[4] = m->njnt;
  }
  jintArray out = env->NewIntArray(5);
  env->SetIntArrayRegion(out, 0, 5, dims);
  return out;
}

extern "C" JNIEXPORT jdouble JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeGetTimestep(
    JNIEnv*, jclass, jlong modelHandle) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  return m ? m->opt.timestep : 0.0;
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeSetTimestep(
    JNIEnv*, jclass, jlong modelHandle, jdouble timestep) {
  if (modelHandle) reinterpret_cast<mjModel*>(modelHandle)->opt.timestep = timestep;
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeQpos0(
    JNIEnv* env, jclass, jlong modelHandle, jdoubleArray out) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  if (m) env->SetDoubleArrayRegion(out, 0, m->nq, m->qpos0);
}

extern "C" JNIEXPORT jint JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeName2Id(
    JNIEnv* env, jclass, jlong modelHandle, jint objType, jstring name) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  const char* n = env->GetStringUTFChars(name, nullptr);
  int id = m ? mj_name2id(m, objType, n) : -1;
  env->ReleaseStringUTFChars(name, n);
  return id;
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeId2Name(
    JNIEnv* env, jclass, jlong modelHandle, jint objType, jint id) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  const char* n = m ? mj_id2name(m, objType, id) : nullptr;
  return n ? env->NewStringUTF(n) : nullptr;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeJointQposAdr(
    JNIEnv*, jclass, jlong modelHandle, jint jointId) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  return m ? m->jnt_qposadr[jointId] : -1;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeJointDofAdr(
    JNIEnv*, jclass, jlong modelHandle, jint jointId) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  return m ? m->jnt_dofadr[jointId] : -1;
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeJointRange(
    JNIEnv* env, jclass, jlong modelHandle, jint jointId, jdoubleArray out) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  if (m) env->SetDoubleArrayRegion(out, 0, 2, &m->jnt_range[2 * jointId]);
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeResetData(
    JNIEnv*, jclass, jlong modelHandle, jlong dataHandle) {
  mj_resetData(reinterpret_cast<mjModel*>(modelHandle),
               reinterpret_cast<mjData*>(dataHandle));
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeForward(
    JNIEnv*, jclass, jlong modelHandle, jlong dataHandle) {
  mj_forward(reinterpret_cast<mjModel*>(modelHandle),
             reinterpret_cast<mjData*>(dataHandle));
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeKinematics(
    JNIEnv*, jclass, jlong modelHandle, jlong dataHandle) {
  mj_kinematics(reinterpret_cast<mjModel*>(modelHandle),
                reinterpret_cast<mjData*>(dataHandle));
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeComPos(
    JNIEnv*, jclass, jlong modelHandle, jlong dataHandle) {
  mj_comPos(reinterpret_cast<mjModel*>(modelHandle),
            reinterpret_cast<mjData*>(dataHandle));
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeStepRetained(
    JNIEnv*, jclass, jlong modelHandle, jlong dataHandle) {
  mj_step(reinterpret_cast<mjModel*>(modelHandle),
          reinterpret_cast<mjData*>(dataHandle));
}

extern "C" JNIEXPORT jint JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeNcon(
    JNIEnv*, jclass, jlong dataHandle) {
  auto* d = reinterpret_cast<mjData*>(dataHandle);
  return d ? d->ncon : 0;
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeContact(
    JNIEnv* env, jclass, jlong dataHandle, jint index, jdoubleArray out3) {
  auto* d = reinterpret_cast<mjData*>(dataHandle);
  if (!d || index < 0 || index >= d->ncon) return;
  jdouble v[3] = {static_cast<jdouble>(d->contact[index].geom1),
                  static_cast<jdouble>(d->contact[index].geom2),
                  d->contact[index].dist};
  env->SetDoubleArrayRegion(out3, 0, 3, v);
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeContactForce(
    JNIEnv* env, jclass, jlong modelHandle, jlong dataHandle, jint index,
    jdoubleArray out6) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  auto* d = reinterpret_cast<mjData*>(dataHandle);
  if (!m || !d) return;
  std::vector<double> force(6, 0.0);
  mj_contactForce(m, d, index, force.data());
  env->SetDoubleArrayRegion(out6, 0, 6, force.data());
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeJacSite(
    JNIEnv* env, jclass, jlong modelHandle, jlong dataHandle, jint siteId,
    jdoubleArray outJacp) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  auto* d = reinterpret_cast<mjData*>(dataHandle);
  if (!m || !d) return;
  const int n = 3 * m->nv;
  std::vector<double> jacp(n, 0.0), jacr(n, 0.0);
  mj_jacSite(m, d, jacp.data(), jacr.data(), siteId);
  env->SetDoubleArrayRegion(outJacp, 0, n, jacp.data());
}

extern "C" JNIEXPORT jdouble JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeGetQpos(
    JNIEnv*, jclass, jlong dataHandle, jint index) {
  return reinterpret_cast<mjData*>(dataHandle)->qpos[index];
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeSetQpos(
    JNIEnv*, jclass, jlong dataHandle, jint index, jdouble v) {
  reinterpret_cast<mjData*>(dataHandle)->qpos[index] = v;
}

extern "C" JNIEXPORT jdouble JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeGetQvel(
    JNIEnv*, jclass, jlong dataHandle, jint index) {
  return reinterpret_cast<mjData*>(dataHandle)->qvel[index];
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeSetQvel(
    JNIEnv*, jclass, jlong dataHandle, jint index, jdouble v) {
  reinterpret_cast<mjData*>(dataHandle)->qvel[index] = v;
}

extern "C" JNIEXPORT jdouble JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeGetQfrcBias(
    JNIEnv*, jclass, jlong dataHandle, jint index) {
  return reinterpret_cast<mjData*>(dataHandle)->qfrc_bias[index];
}

extern "C" JNIEXPORT jdouble JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeGetCtrl(
    JNIEnv*, jclass, jlong dataHandle, jint index) {
  return reinterpret_cast<mjData*>(dataHandle)->ctrl[index];
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeSetCtrl(
    JNIEnv*, jclass, jlong dataHandle, jint index, jdouble v) {
  reinterpret_cast<mjData*>(dataHandle)->ctrl[index] = v;
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeCopyQpos(
    JNIEnv* env, jclass, jlong modelHandle, jlong dataHandle, jdoubleArray out) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  auto* d = reinterpret_cast<mjData*>(dataHandle);
  if (m && d) env->SetDoubleArrayRegion(out, 0, m->nq, d->qpos);
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeSetQposAll(
    JNIEnv* env, jclass, jlong modelHandle, jlong dataHandle, jdoubleArray in) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  auto* d = reinterpret_cast<mjData*>(dataHandle);
  if (m && d) env->GetDoubleArrayRegion(in, 0, m->nq, d->qpos);
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeCopyQvel(
    JNIEnv* env, jclass, jlong modelHandle, jlong dataHandle, jdoubleArray out) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  auto* d = reinterpret_cast<mjData*>(dataHandle);
  if (m && d) env->SetDoubleArrayRegion(out, 0, m->nv, d->qvel);
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeSetQvelAll(
    JNIEnv* env, jclass, jlong modelHandle, jlong dataHandle, jdoubleArray in) {
  auto* m = reinterpret_cast<mjModel*>(modelHandle);
  auto* d = reinterpret_cast<mjData*>(dataHandle);
  if (m && d) env->GetDoubleArrayRegion(in, 0, m->nv, d->qvel);
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeSiteXpos(
    JNIEnv* env, jclass, jlong dataHandle, jint siteId, jdoubleArray out3) {
  auto* d = reinterpret_cast<mjData*>(dataHandle);
  if (d) env->SetDoubleArrayRegion(out3, 0, 3, &d->site_xpos[3 * siteId]);
}

extern "C" JNIEXPORT void JNICALL
Java_com_sunstrikes_autofingering_mujoco_MujocoNative_nativeGeomXpos(
    JNIEnv* env, jclass, jlong dataHandle, jint geomId, jdoubleArray out3) {
  auto* d = reinterpret_cast<mjData*>(dataHandle);
  if (d) env->SetDoubleArrayRegion(out3, 0, 3, &d->geom_xpos[3 * geomId]);
}
