// 诊断：p2-adapter 产物隔离场景复现（reader 新签名 + 预写产物）
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createDurableAgentSessionRunner, setArtifactReader } from "../../lib/agent-execution/runner.mjs";
import { createAgentExecutionPolicy } from "../../lib/agent-execution/policy.mjs";
import { resolveArtifactPath } from "../../lib/agent-execution/permissions.mjs";

const dir = await mkdtemp(join(tmpdir(), "pa2-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });
setArtifactReader(async (policy, rel) => {
	const { full } = await resolveArtifactPath(policy, rel);
	return await readFile(full, "utf8");
});
const models = createModels();
const faux = fauxProvider();
faux.setResponses(Array(50).fill(fauxAssistantMessage("步骤完成，产物已写入。")));
models.setProvider(faux.provider);
const registry = createRegistry();
registry.install(WorkflowStepsExtension);
const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "poc.sqlite")), {
	models, registry,
	env: (t) => new NodeExecutionEnv({ cwd: t.cwd ?? workspaceRoot }),
}, ctx);
harness.resume();
const root = await harness.root(ctx);
const runner = createDurableAgentSessionRunner({ harness, root, models, workspaceRoot, modelRef: { provider: "faux", modelId: "faux-1" }, context: ctx });
const policy = createAgentExecutionPolicy({ workspaceId: "ws", runId: "run-4", stepId: "s", agentId: "peng", invocationKey: "inv-p", attempt: 1 });
await mkdir(join(workspaceRoot, policy.artifactDir), { recursive: true });
await writeFile(join(workspaceRoot, policy.artifactDir, "result.md"), "content", "utf8");
const result = await runner.run("写 result.md", { policy, dispatchKey: "run-4:s:peng:1", expectedArtifacts: ["result.md"] });
console.log("[DIAG] skillSucceeded:", result.skillSucceeded, "| artifacts:", JSON.stringify(result.artifacts));
// 手动走一遍 reader 逻辑对照
try {
	const { full } = await resolveArtifactPath(policy, "result.md");
	console.log("[DIAG] 手动 reader 读到:", await readFile(full, "utf8"));
} catch (e) {
	console.log("[DIAG] 手动 reader 抛错:", e.message);
}
await harness.close(ctx);
