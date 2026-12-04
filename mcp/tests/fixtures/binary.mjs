// The real policygate. Needs a binary: POLICYGATE_BIN, the one in the image, or
// Go with the fork sources in POLICYGATE_SRC.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

function findBinary() {
  for (const path of [process.env.POLICYGATE_BIN, "/usr/local/bin/policygate"]) if (path && existsSync(path)) return path;
  if (!process.env.POLICYGATE_SRC) return undefined;
  try {
    const out = `${mkdtempSync(`${tmpdir()}/policygate-`)}/policygate`;
    execFileSync("go", ["build", "-o", out, "./cmd/policygate"], { cwd: process.env.POLICYGATE_SRC, stdio: "inherit" });
    return out;
  } catch { return undefined; }
}
export const binary = findBinary();
export const skip = binary ? false : "no policygate binary: set POLICYGATE_BIN, or install Go and set POLICYGATE_SRC";
