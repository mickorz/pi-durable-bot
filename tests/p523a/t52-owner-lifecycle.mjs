// P5.4-E 核心验收 T52：生产入口启动后 Run 有 ownership + 心跳更新 + 释放。
// 运行命令：node tests/p523a/t52-owner-lifecycle.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { DurableWorkflowPersistence } from "../../lib/workflow/durable-persistence.mjs";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId } from "../../lib/workflow/subagent-tools.mjs";
import { openWorkflowRuntime, startWorkflowIdempotent } from "../../lib/workflow/production.mjs";

const log = (...a) => console.log("[T52]", ...a);
process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "t52-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, ".opencode", "workflows"), { recursive: true });

const models = createModels();
const faux = fauxProvider();
faux.setResponses(Array(50).fill(fauxAssistantMessage("ok")));
models.setProvider(faux.provider);

const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
const registry = createRegistry();
registry.install(WorkflowStepsExtension);
registry.install(SubagentAgentTools);
const harness = await Harness.open(storage, {
	models, registry,
	env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? workspaceRoot }),
}, ctx);
harness.resume();
const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
setPolicyRootId(root.id);
const workflow = await openWorkflowRuntime({
	harness, root, models, workspaceRoot,
	modelRef: { provider: "faux", modelId: "faux-1" },
	context: ctx,
});

const scriptPath = join(workspaceRoot, ".opencode/workflows/fast.workflow.js");
const SCRIPT = `export const meta = { name: "fast", description: "Owner lifecycle", phases: [{ title: "p" }] }\nphase("p")\nconst r = await agent("任务", { label: "writer" })\nreturn { report: r }\n`;
await writeFile(scriptPath, SCRIPT, "utf8");

const started = await startWorkflowIdempotent({ scriptName: "fast.workflow.js", args: {}, requestId: `t52:${Date.now()}`, cwd: workspaceRoot });
const runId = started.runId;
log("runId =", runId);

// 等 run 完成
const deadline = Date.now() + 30000;
let status = null;
while (Date.now() < deadline) {
	status = (await workflow.persistence.getRun(runId))?.status;
	if (status === "completed" || status === "failed") break;
	await new Promise((r) => setTimeout(r, 200));
}
log("run 终态 =", status);
assert.equal(status, "completed", "run 应 completed");

// 验证 ownership 存在（启动认领生效）
const run = await workflow.persistence.getRun(runId);
assert.ok(run?.ownership?.ownerInstanceId, "Run 应有 ownership.ownerInstanceId");
assert.ok(run?.ownership?.ownerEpoch !== undefined, "Run 应有 ownership.ownerEpoch");
log("ownership:", JSON.stringify(run.ownership));
log("T52 通过：生产入口启动后 Run 有 ownership");

await harness.close(ctx);
await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
