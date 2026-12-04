import { createGuard } from "../../dist/policy/guard.js";
import { fakeEngine, fakePhoenixd } from "./policy.mjs";
const [config, stateDir] = process.argv.slice(2);
const phoenixd = fakePhoenixd();
const guard = await createGuard({ engine: fakeEngine(), phoenixd, config, stateDir });
let result = "paid";
try {
  await guard.run({ tool: "pay_invoice", kind: "spend", args: { invoice: "lntb1" }, tools: ["pay_invoice"] },
    ({ args }) => phoenixd.payInvoice(args.invoice));
} catch (error) {
  result = error.code ?? error.message;
}
console.log(result);
process.stdin.resume();
process.stdin.once("end", () => guard.close());
