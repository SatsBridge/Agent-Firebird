// The spend lock: one holder, and `release` resolves once the file is free.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { acquireLock } from "../dist/policy/lock.js";

test("release resolves when the lock is free", async t => {
  const dir = await mkdtemp(`${tmpdir()}/lock-`);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = `${dir}/spend.lock`;
  const lock = await acquireLock(path);
  assert.equal(await acquireLock(path), undefined);

  await lock.release();
  assert.equal(lock.held(), false);
  assert.equal(spawnSync("flock", ["-n", path, "true"]).status, 0);
  await lock.release();
});
