// Only needed after editing gates.c. The normal app build uses the checked-in module.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const work = mkdtempSync(join(tmpdir(), "fingering-gates-"));
const zig = process.env.ZIG || "zig";
try {
  const object = join(work, "gates.o");
  const binary = join(work, "gates.wasm");
  execFileSync(zig, ["clang", "-target", "wasm32", "-O3", "-msimd128", "-ffp-contract=off",
    "-nostdlib", "-c", join(import.meta.dirname, "gates.c"), "-o", object]);
  execFileSync(zig, ["wasm-ld", "-z", "stack-size=0", "--no-entry", "--strip-all", "--export-memory",
    "--export=gates", "--export=weights", "--export=input", "--export=bias", "--export=output",
    object, "-o", binary]);
  const bytes = readFileSync(binary);
  if (!WebAssembly.validate(bytes)) throw new Error("Invalid SIMD module");
  writeFileSync(new URL("../../src/prior/gates.generated.ts", import.meta.url),
    '// Generated from scripts/fingering/gates.c by scripts/fingering/build-gates.mjs\n' +
    'export const GATES = "' + bytes.toString("base64") + '";\n');
} finally {
  rmSync(work, { recursive: true, force: true });
}
