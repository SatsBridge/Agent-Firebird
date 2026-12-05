import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

// `release` resolves when the holder has exited and the file is free.
export type Lock = { held: () => boolean; release: () => Promise<void> };

export async function acquireLock(path: string): Promise<Lock | undefined> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // Detached, so that a signal to the process group does not drop the lock
  // while a payment is still being finished.
  const child = spawn("flock", ["-n", path, "sh", "-c", "echo locked; exec cat >/dev/null"],
    { stdio: ["pipe", "pipe", "ignore"], detached: true });
  let held = false;
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  child.stdin.on("error", () => {});
  const locked = await new Promise<boolean>(resolve => {
    child.stdout.once("data", () => resolve(true));
    child.once("error", () => resolve(false));
    child.once("exit", () => { held = false; resolve(false); });
  });
  if (!locked) return undefined;
  held = true;
  child.unref();
  for (const stream of [child.stdin, child.stdout]) (stream as unknown as { unref(): void }).unref();
  return { held: () => held, release: () => { held = false; child.ref(); child.stdin.end(); return exited; } };
}
