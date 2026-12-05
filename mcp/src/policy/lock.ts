import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const VERIFY_MS = 2000;

export type Lock = {
  held: () => boolean;
  /** Asks the holder process, so the answer is not as late as its exit event. */
  verify: () => Promise<boolean>;
  /** Resolves if the lock is lost; never for a release. A lost lock stays lost. */
  lost: Promise<void>;
  /** Resolves when the holder has exited and the file is free. */
  release: () => Promise<void>;
};

export async function acquireLock(path: string, { verifyMs = VERIFY_MS } = {}): Promise<Lock | undefined> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // Detached, so that a signal to the process group does not drop the lock
  // while a payment is still being finished.
  const child = spawn("flock", ["-n", path, "sh", "-c", "echo locked; exec cat"],
    { stdio: ["pipe", "pipe", "ignore"], detached: true });
  let held = false;
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  child.stdin.on("error", () => {});
  const locked = await new Promise<boolean>(resolve => {
    child.stdout.once("data", () => resolve(true));
    child.once("error", () => resolve(false));
    child.once("exit", () => resolve(false));
  });
  if (!locked) return undefined;
  held = true;

  // One byte for each check; the holder echoes them in order.
  let sent = 0, echoed = 0;
  const waiting = new Map<number, (alive: boolean) => void>();
  const answer = (upTo: number, alive: boolean) => {
    for (const [number, resolve] of waiting) {
      if (number > upTo) break;
      waiting.delete(number);
      resolve(alive);
    }
  };
  let report!: () => void;
  const lost = new Promise<void>(resolve => { report = resolve; });
  const lose = () => {
    if (!held) return;
    held = false;
    answer(sent, false);
    report();
  };
  child.stdout.on("data", (data: Buffer) => { echoed += data.length; answer(echoed, true); });
  child.stdout.once("end", lose);
  child.once("exit", lose);

  child.unref();
  for (const stream of [child.stdin, child.stdout]) (stream as unknown as { unref(): void }).unref();
  return {
    held: () => held,
    lost,
    verify: () => new Promise<boolean>(resolve => {
      if (!held) return resolve(false);
      const timer = setTimeout(lose, verifyMs);
      waiting.set(++sent, alive => { clearTimeout(timer); resolve(alive && held); });
      child.stdin.write(".");
    }),
    release: () => {
      held = false;
      answer(sent, false);
      child.ref();
      child.stdin.end();
      return exited;
    },
  };
}

/** For the writers of state outside the server: throws without a held lock. */
export const ownerCheck = (lock: Lock | undefined) => async (): Promise<void> => {
  if (!await lock?.verify()) throw new Error("The spend lock is not held.");
};
