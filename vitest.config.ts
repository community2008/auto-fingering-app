import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    maxWorkers: 4,
    include: ["tests/**/*.test.ts"],
    // V8 precise coverage slows down the end-to-end practice simulations.
    // Give whole cases time to finish, leaving the measured operation budgets intact.
    ...(process.argv.includes("--coverage") ? { testTimeout: 30_000 } : {}),
    coverage: {
      provider: "v8",
      include: [
        "src/solver/**/*.ts",
        "src/prior/**/*.ts",
        "src/physics/**/*.ts",
        "src/domain/{measureHashes,noteCoordIndex,scoreCoord,sha256}.ts",
        "src/musicxml/**/*.ts",
        "src/midi/**/*.ts",
        "src/persistence/**/*.ts",
        "src/practice/**/*.ts",
        "src/chunking/**/*.ts",
        "src/workers/chunkingClient.ts",
        "src/workers/chunkingHandler.ts",
        "src/workers/fingering.worker.ts",
        "src/workers/solverClient.ts",
        "src/guided/**/*.ts",
        "src/coach/**/*.ts",
      ],
      exclude: ["src/practice/useScreenWakeLock.ts"],
      reporter: ["text", "json-summary"],
    },
  },
});
