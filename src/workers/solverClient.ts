import type {
  AnchorOverride,
  Finger,
  HandSpanProfile,
  OnsetSlice,
  PriorMode,
  SolveOptions,
  SolveResult,
} from "../domain/types";
import type { PriorLoadProgress } from "../prior/loader";
import type { WorkerRequest, WorkerResponse } from "./protocol";

export class SolverCancelledError extends Error {
  constructor(message = "Fingering solve request was superseded by a newer request.") {
    super(message);
    this.name = "SolverCancelledError";
  }
}

export interface WorkerLike {
  onmessage: ((ev: MessageEvent<WorkerResponse>) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

export interface SolverClientSolveOptions extends SolveOptions {
  priorMode?: PriorMode;
  lambda?: number;
  customModelBaseUrl?: string;
  onPriorProgress?: (progress: PriorLoadProgress) => void;
}

export interface LocalResolveClientInput {
  onsetSlices: OnsetSlice[];
  profile: HandSpanProfile;
  priorFingerByNoteUid: Record<string, Finger>;
  priorReleases?: SolveResult["earlyReleasesByNoteUid"];
  targetNoteUid: string;
  override: AnchorOverride | null;
  anchors: Record<string, AnchorOverride>;
  removedRawAnchorUids?: string[];
  ignoreExistingFingerings?: boolean;
  priorMode?: PriorMode;
  lambda?: number;
  customModelBaseUrl?: string;
  onPriorProgress?: (progress: PriorLoadProgress) => void;
}

export interface SolverClient {
  solve(
    onsetSlices: OnsetSlice[],
    profile: HandSpanProfile,
    options?: SolverClientSolveOptions
  ): Promise<SolveResult>;
  resolveLocal?(input: LocalResolveClientInput): Promise<SolveResult>;
  preloadPrior?(options?: {
    priorMode?: Exclude<PriorMode, "classic">;
    customModelBaseUrl?: string;
    onProgress?: (progress: PriorLoadProgress) => void;
  }): Promise<void>;
  dispose(): void;
}

interface PendingRequest {
  requestId: number;
  onProgress?: (progress: PriorLoadProgress) => void;
  resolve: (result: SolveResult) => void;
  reject: (err: unknown) => void;
}

function defaultWorkerFactory(): WorkerLike {
  return new Worker(new URL("./fingering.worker.ts", import.meta.url), {
    type: "module",
  }) as unknown as WorkerLike;
}

/**
 * Create a lightweight typed RPC client over the fingering Web Worker.
 * Automatically cancels any previous in-flight request when a new one starts.
 */
export function createSolverClient(
  workerFactory: () => WorkerLike = defaultWorkerFactory
): SolverClient {
  let worker: WorkerLike | null = null;
  let nextRequestId = 1;
  let activeRequest: PendingRequest | null = null;

  function ensureWorker(): WorkerLike {
    if (!worker) {
      worker = workerFactory();
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const resp = event.data;
        if (!activeRequest || resp.requestId !== activeRequest.requestId) {
          return;
        }
        if ("type" in resp && resp.type === "prior-progress") {
          activeRequest.onProgress?.({
            loadedBytes: resp.loadedBytes,
            totalBytes: resp.totalBytes,
          });
          return;
        }
        const pending = activeRequest;
        activeRequest = null;
        if (resp.ok) {
          if ("result" in resp) {
            pending.resolve(resp.result);
          } else {
            pending.resolve({
              fingerByNoteUid: {},
              handPositions: [],
              transitionCues: [],
              warnings: [],
              repairedAnchorUids: [],
              solveTimeMs: 0,
              priorUsed: true,
            });
          }
        } else {
          pending.reject(new Error(resp.error));
        }
      };
      worker.onerror = (event: ErrorEvent) => {
        if (activeRequest) {
          const pending = activeRequest;
          activeRequest = null;
          pending.reject(new Error(event.message || "Worker execution error"));
        }
      };
    }
    return worker;
  }

  function dispatch(
    buildRequest: (requestId: number) => WorkerRequest,
    onProgress?: (progress: PriorLoadProgress) => void
  ): Promise<SolveResult> {
    if (activeRequest) {
      const superseded = activeRequest;
      activeRequest = null;
      superseded.reject(new SolverCancelledError());
    }

    const requestId = nextRequestId++;
    const w = ensureWorker();

    return new Promise<SolveResult>((resolve, reject) => {
      activeRequest = { requestId, onProgress, resolve, reject };
      w.postMessage(buildRequest(requestId));
    });
  }

  return {
    solve(
      onsetSlices: OnsetSlice[],
      profile: HandSpanProfile,
      options?: SolverClientSolveOptions
    ): Promise<SolveResult> {
      return dispatch(
        (requestId) => ({
          requestId,
          onsetSlices,
          profile,
          ignoreExistingFingerings: options?.ignoreExistingFingerings,
          ...(options?.priorMode ? { priorMode: options.priorMode } : {}),
          ...(options?.lambda !== undefined ? { lambda: options.lambda } : {}),
          ...(options?.customModelBaseUrl
            ? { customModelBaseUrl: options.customModelBaseUrl }
            : {}),
        }),
        options?.onPriorProgress
      );
    },

    resolveLocal(input: LocalResolveClientInput): Promise<SolveResult> {
      return dispatch(
        (requestId) => ({
          type: "local-resolve",
          requestId,
          onsetSlices: input.onsetSlices,
          profile: input.profile,
          priorFingerByNoteUid: input.priorFingerByNoteUid,
          priorReleases: input.priorReleases,
          targetNoteUid: input.targetNoteUid,
          override: input.override,
          anchors: input.anchors,
          removedRawAnchorUids: input.removedRawAnchorUids,
          ignoreExistingFingerings: input.ignoreExistingFingerings,
          ...(input.priorMode ? { priorMode: input.priorMode } : {}),
          ...(input.lambda !== undefined ? { lambda: input.lambda } : {}),
          ...(input.customModelBaseUrl
            ? { customModelBaseUrl: input.customModelBaseUrl }
            : {}),
        }),
        input.onPriorProgress
      );
    },

    async preloadPrior(options): Promise<void> {
      await dispatch(
        (requestId) => ({
          type: "load-prior",
          requestId,
          priorMode: options?.priorMode,
          onsetSlices: [],
          profile: { preset: "M", avoidThumbOnBlack: true, preferStablePosition: false },
          ...(options?.customModelBaseUrl
            ? { customModelBaseUrl: options.customModelBaseUrl }
            : {}),
        }),
        options?.onProgress
      );
    },

    dispose() {
      if (activeRequest) {
        const pending = activeRequest;
        activeRequest = null;
        pending.reject(new SolverCancelledError("Solver client disposed."));
      }
      if (worker) {
        worker.terminate();
        worker = null;
      }
    },
  };
}
