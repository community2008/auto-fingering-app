# Android MuJoCo hand simulation — Kotlin port notes

Source of truth: `services/hand_physics/app/{protocol,controller,planner,validator,simulator}.py`.
All files in this directory are new; no existing Java/Kotlin/Gradle/JS file was modified.

## Files

| Kotlin file | Python source | Status |
|---|---|---|
| `MjTypes.kt` | `protocol.py` | constants, `Hand`, key geometry, `KeyContactInput`, `HandSimRequest.fromJson`, all response/frame types, `toJson()`/`toJsonString()` with exclude-none semantics, `computeKeyContactsHash` |
| `VecMath.kt` | numpy helper ops | f64 `DoubleArray` helpers, 28×28 Hessian/Jacobian outer products |
| `MujocoEngine.kt` | `mujoco` module calls | abstraction for model+M-data access, contact/Jacobian/site/torque accessors, `newData()`. **JNI implementation still to be added** (required native signatures are documented in this file's KDoc) |
| `RigIndex.kt` | `controller.HandRigIndices`, `PianoRigIndex.from_model`, `make_resting_qpos` | complete |
| `ControllerMath.kt` | `_target_xy_m`, `_make_nominal_playing_qpos`, `_critically_damped_gains` + OSQP substitute | complete |
| `IkSolver.kt` | `HandIKSolver.solve_ik`, `build_targets`, `get_posture_pack`, `get_postures`, `solve_held_transition`, `solve_substitution_bridge`; `apply_hand_impedance_control` | complete except the QP solver backend (see below) |
| `Planner.kt` | `DualHandMotionPlanner` (segment build, inter-hand layering, rest postures, `initial_qpos`, cross-hand overrides, `target_at`, `apply_controls`) | complete port |
| `Validator.kt` | `inspect_contacts`, `read_key_depths_mm`, `evaluate_step_validation`, `build_validated_frame`, `verify_held_note_continuity` | complete |
| `Simulator.kt` | `MuJoCoHandSimulator.simulate_window`, `simulate` | complete; engine injected via constructor |

Usage:

```kotlin
val engine: MujocoEngine = MyJniMujocoEngine(xmlPath)   // to be written; mj_loadXML + mj_makeData
val sim = MuJoCoHandSimulator(engine)
val request = HandSimRequest.fromJson(requestJson)
val response = sim.simulate(request)
val outJson = response.toJsonString()
```

`WindowSimulationResult` (frames response + final qpos/qvel + last pad-contact map) is returned by
`simulateWindow` for warm-state window continuation; `simulate(request)` returns the response only.

## What is verified

- `kotlinc` 2.1.21 (compiler-embeddable from the Gradle cache), JVM target 21, classpath
  `android-35/android.jar` + kotlin-stdlib: **compiles with exit 0, 18 lines of harmless warnings**
  (smart-cast "condition always true" warnings only). No device build was run.
- `computeKeyContactsHash` on a 3-contact sample equals Python
  `protocol.compute_key_contacts_hash` → `a88dfc1ad052e052aba7dce92d083ca8964122544533dca5a5e3fb3fb4f60afd`.
- `key_x_mm(60) == 552.25`; KD/KP arrays printed and inspected against controller formulas.
- Differential tests (random cases, Python function extracted with `ast` and executed):
  - `_target_xy_m`: 300/300 identical (all LH/RH, fingers 1..5, black/white, x/y offsets).
  - `_make_nominal_playing_qpos`: 250/250 identical (random ref qpos, note sets, black flag).
- `HandSimRequest.fromJson` + `HandSimResponse.toJsonString()` basic smoke test passed.

## Blocker: QP/OSQP solver

`controller.py` solves each IK iteration with OSQP:
`min 0.5 x^T H x + g^T x  s.t.  l <= x <= u` (A = I, P = triu(H), eps 1e-5, max_iter 150).

Android has no OSQP build here, so `HandIKSolver.qpSolver: BoxQpSolver` is pluggable and the default is
`ProjectedCoordinateDescentQpSolver` (dense, exact per-coordinate box-constrained minimisation,
`sweeps=250`, tolerance 1e-8). It minimises the same convex QP but is not OSQP and has not been
numerically compared; IK trajectory parity vs Python has therefore **not** been established.
Plug an OSQP-backed `BoxQpSolver` into `HandIKSolver.qpSolver` for exact parity.

## JNI methods still required

`MujocoNative.java` / `afmujoco_jni.cpp` currently expose only `nativeProbe` and the float-array
`nativeStep` (single-precision output; unsuitable for the f64 port). `MujocoEngine.kt` has the full
proposed list in its KDoc. In short:

- lifecycle: `nativeLoadModel`, `nativeMakeData`, delete model/data; `nativeModelDims`,
  timestep get/set, `nativeQpos0`
- names: `nativeName2Id`, `nativeId2Name`; joint qpos/dof addresses and ranges
- simulation: `nativeResetData`, `nativeForward`, `nativeKinematics`, `nativeComPos`,
  `nativeStepRetained` (all on retained handles, f64-safe)
- reading: `nativeNcon`, `nativeContact` (geom1, geom2, dist), `nativeContactForce` (out6),
  `nativeJacSite` (3*nv row-major), qpos/qvel/qfrc_bias/ctrl scalar get/set, bulk qpos/qvel
  get/set, `nativeSiteXpos`, `nativeGeomXpos`
- `MujocoEngine.newData()` = create a second mjData for the same model (IK scratch data and the
  validator's held-note continuity check each need their own MjData).

`PianoRigIndex.fromModel(engine)` expects the MJCF joint/actuator/site/geom names exactly as in
controller.py (e.g. `lh_wrist_tx`, `act_lh_wrist_tx`, `lh_f1_tip`, `lh_f1_dp_col`, `key_60_hinge`).
Timestep clamping to 0.002 s (Python `_ensure_loaded`) happens lazily on first simulation.

## Not ported / deliberate limits

- `scheduler.py`, `server.py` (window cache/scheduling, FastAPI transport) are out of scope.
  `HandSimResponse` carries the optional windowing/cache fields but `simulate()` leaves them
  null (no scheduler fills `readyWindowIndices`, `totalWindows`, `windowSizeSec`, `focusEpoch`,
  `cacheStats`, etc.).
- `optimize/calibrate` tooling / other Python entry points are not part of the main path.
- `BoxQpSolver` default is an approximation, not OSQP bit-parity; performance on device (many IK
  solves per window; ~250 sweeps × 28×28 per QP) is unmeasured and may be slow. Lower
  `ProjectedCoordinateDescentQpSolver.maxSweeps` or supply an OSQP backend if needed.
- `computeKeyContactsHash` numeric formatting is a best-effort JS `Number` format (tested sample
  matches; very small/large exponents may differ in edge cases).
- Pydantic's coercion strictness (e.g. `finger: 1.5`) is approximated: JSON numbers are accepted
  for integer fields and truncated.
- The original native step/probe code is untouched.
