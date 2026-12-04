#!/usr/bin/env node
// Stands in for policygate: behaves as the control file beside --config says.
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const config = args[args.indexOf("--config") + 1];
const control = JSON.parse(readFileSync(`${config}.control`, "utf8"));
const input = readFileSync(0, "utf8");
appendFileSync(`${config}.log`, `${JSON.stringify({ args, input })}\n`);
if (control.hang) setTimeout(() => {}, 60_000);
else {
  process.stdout.write(control.stdout ?? "");
  process.exitCode = control.exit ?? 0;
}
