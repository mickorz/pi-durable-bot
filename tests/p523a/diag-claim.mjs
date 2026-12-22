// 诊断：claimRun 租约行为最小复现
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableWorkflowPersistence } from "../../lib/workflow/durable-persistence.mjs";

const dir = await mkdtemp(join(tmpdir(), "claim-diag-"));
const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
const registry = createRegistry();
const harness = await Harness.open(storage, { models: createModels(), registry }, ctx);
harness.resume();
const root = await harness.root(ctx);
const pa = new DurableWorkflowPersistence(root, ctx);
const pb = new DurableWorkflowPersistence(root, ctx);

const manifest = { runId: "run-diag", scriptPath: "x", scriptHash: "h", argsHash: null, cwd: ".", status: "running", meta: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), requestId: "d1", options: {} };
await pa.startRunAtomic({ requestId: "d1", manifest });

const claimA = await pa.claimRun({ runId: "run-diag", ownerInstanceId: "worker-A", leaseUntil: new Date(Date.now() + 60000).toISOString() });
console.log("claimA:", claimA);
const afterA = await pa.getRun("run-diag");
console.log("afterA full:", JSON.stringify(afterA).slice(0, 600));
console.log("afterA leaseUntil:", afterA?.leaseUntil, "ownerInstanceId:", afterA?.ownerInstanceId, "ownerEpoch:", afterA?.ownerEpoch);

const claimB = await pb.claimRun({ runId: "run-diag", ownerInstanceId: "worker-B", leaseUntil: new Date(Date.now() + 60000).toISOString() });
console.log("claimB:", claimB);
const afterB = await pa.getRun("run-diag");
console.log("afterB ownerInstanceId:", afterB?.ownerInstanceId, "ownerEpoch:", afterB?.ownerEpoch);

await harness.close(ctx);
await rm(dir, { recursive: true, force: true }).catch(() => { });
