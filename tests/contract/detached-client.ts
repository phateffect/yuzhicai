// Invoked only by the opt-in contract. Publish the ID before network setup so the parent can clean up failures.
import { AliyunE2BDriver } from "../../src/backends/e2b/aliyun.js";

if (process.env.YZC_RUN_ALIYUN_CONTRACT !== "1") throw new Error("Real contract disabled");
const [, , config, ref, host, marker] = process.argv;
if (!config || !ref || !host || !marker) throw new Error("Missing contract arguments");
const driver = new AliyunE2BDriver(JSON.parse(config));
const network = { denied: [], paths: {}, headers: {} };
const sandbox = await driver.restore({ ref }, { network });
process.stdout.write(`sandbox=${sandbox.id}\n`);
await driver.applyNetwork(sandbox, { ...network, headers: { [host]: { "x-yzc-probe": marker } } });
driver.release(sandbox);
