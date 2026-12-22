// P5.2.3-C1 探针：dump core 下发的真实 invocationId 与 durable-runner 生成的 policy.artifactDir。
// 运行命令：node tests/p523a/probe-invocation-id.mjs
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWorkflowEngine, hashContent } from "@pi-agentic-workflow/core";
import { DurableWorkflowPersistence } from "../../lib/workflow/durable-persistence.mjs";
import { createDurableAgentSessionRunner } from "../../lib/workflow/durable-runner.mjs";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId } from "../../lib/workflow/subagent-tools.mjs";

const dir = await mkdtemp(join(tmpdir(), "probe-inv-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });
const runId = "run-probe1";
const models = createModels();
const faux = fauxProvider();
faux.setResponses(Array(20).fill(fauxAssistantMessage("ok")));
models.setProvider(faux.provider);
const storage = await openNodeSqliteStorage(join(dir, "t.sqlite"));
const registry = createRegistry();
registry.install(WorkflowStepsExtension);
registry.install(SubagentAgentTools);
const harness = await Harness.open(storage, { models, registry, env: (t) => new NodeExecutionEnv({ cwd: t.cwd ?? workspaceRoot }) }, ctx);
harness.resume();
const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
setPolicyRootId(root.id);
const persistence = new DurableWorkflowPersistence(root, ctx);
const engine = createWorkflowEngine({
	persistence,
	runnerFactory: ({ runId: r, cwd } = {}) => createDurableAgentSessionRunner({
		harness, root, models, workspaceRoot,
		modelRef: { provider: "faux", modelId: "faux-1" },
		context: ctx, persistence,
		workspaceId: "probe",
		defaultCwd: cwd,
		runId: r,
	}),
	baseDir: workspaceRoot,
});
const scriptDir = join(workspaceRoot, ".opencode/workflows");
await mkdir(scriptDir, { recursive: true });
const scriptPath = join(scriptDir, "p.workflow.js");
const SCRIPT = `export const meta = { name: "p", description: "probe", phases: [{ title: "write" }] }
phase("write")
const r = await agent("做点事", { label: "writer" })
return { report: r }
`;
await writeFile(scriptPath, SCRIPT, "utf8");
const manifest = {
	runId, scriptPath, scriptHash: hashContent(SCRIPT), argsHash: null,
	args: {}, cwd: workspaceRoot,
	status: "running", meta: { name: "p" },
	createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
	requestId: "probe-1", options: { authorized: true },
};
await persistence.startRunAtomic({ requestId: "probe-1", manifest });
try {
	const handle = await engine.start({ scriptPath, runId, args: {}, cwd: workspaceRoot });
	await handle.result;
} catch (e) {
	console.log("[PROBE] engine ended:", String(e.message).slice(0, 140));
}
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(join(dir, "t.sqlite").split("/").join("\\"), { readOnly: true });
const docs = db.prepare("SELECT record FROM documents").all();
for (const d of docs) {
	const s = JSON.stringify(JSON.parse(d.record));
	if (s.includes("artifactDir")) console.log("[PROBE] POLICY:", s.slice(0, 520));
}
const tasks = db.prepare("SELECT record FROM tasks").all();
for (const t of tasks) {
	const rec = JSON.parse(t.record);
	if (rec.kind === "app.workflow.step") console.log("[PROBE] WORKTASK policy:", JSON.stringify(rec.input?.policy).slice(0, 520));
}
await harness.close(ctx);
console.log("[PROBE] DONE");
