// P5.3-B/C 验收 T29/T31：取消与原子派发竞争的不变量。
// T29：cancelled Run 上 runner.run → dispatchInTx 原子取消判定拒绝 → 不产生新 WorkTask（派发台账不变）。
// T31：cancelled Run 显式 engine.resume → 被拒绝（终态约束，防绕过恢复协调器）。
// 运行命令：node tests/p523a/t29-t31-cancel-invariants.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openWorkflowRuntime, startWorkflowIdempotent, cancelWorkflowRun } from "../../lib/workflow/production.mjs";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId } from "../../lib/workflow/subagent-tools.mjs";
import { createDurableAgentSessionRunner as createWorkflowCoreAdapterRunner } from "../../lib/workflow/durable-runner.mjs";

const log = (...a) => console.log("[T2931]", ...a);
process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "t2931-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, ".opencode", "workflows"), { recursive: true });

const models = createModels();
const faux = fauxProvider({ tokensPerSecond: 20 }); // 慢流：让取消发生在 run 运行中
models.setProvider(faux.provider);
const slowRounds = [];
for (let i = 0; i < 6; i++) {
	slowRounds.push(fauxAssistantMessage([fauxToolCall("write_artifact", { path: `n${i}.md`, content: "x" })], { stopReason: "toolUse" }));
	slowRounds.push(fauxAssistantMessage("done"));
}
faux.setResponses(slowRounds);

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

const scriptPath = join(workspaceRoot, ".opencode/workflows/slow.workflow.js");
const SCRIPT = `export const meta = { name: "slow", description: "取消不变量", phases: [{ title: "p" }] }
phase("p")
const r = await agent("任务", { label: "writer" })
return { report: r }
`;
await writeFile(scriptPath, SCRIPT, "utf8");

// 启动一个 run（agent 节点慢流执行中）
const started = await startWorkflowIdempotent({ scriptName: "slow.workflow.js", args: {}, requestId: `t2931:${Date.now()}`, cwd: workspaceRoot });
const runId = started.runId;
log("runId =", runId);
// 等 WorkTask 派发（运行中）
const { DatabaseSync } = await import("node:sqlite");
const dbPath = join(dir, "poc.sqlite").split("/").join("\\");
const dispatchDeadline = Date.now() + 30000;
while (Date.now() < dispatchDeadline) {
	try {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		const n = db.prepare("SELECT id FROM tasks WHERE kind = 'app.workflow.step'").all().length;
		db.close();
		if (n >= 1) break;
	} catch { }
	await new Promise((r) => setTimeout(r, 50));
}
log("WorkTask 已派发（run 运行中），立即取消");

// ---- T31：cancelled Run 显式 resume 被拒绝 ----
await cancelWorkflowRun({ runId });
const afterCancel = (await workflow.persistence.getRun(runId))?.status;
log("取消后状态 =", afterCancel);
assert.equal(afterCancel, "cancelled", "取消后应 cancelled");
let resumeRejected = false;
try {
	await workflow.engine.resume(runId);
} catch (error) {
	resumeRejected = true;
	log("T31 resume 拒绝:", String(error?.message ?? error).slice(0, 80));
}
assert.ok(resumeRejected, "cancelled Run 的显式 resume 应被拒绝（终态约束）");
log("T31 通过：cancelled Run 显式 resume 被拒绝");

// ---- T29：取消后派发被原子判定拒绝 ----
// 用派发台账数量前后对比：runner.run 对同 runId 的新 dispatchKey 应被 dispatchInTx 拒绝
const countWorkTasks = async () => {
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(join(dir, "poc.sqlite").split("/").join("\\"), { readOnly: true });
	const n = db.prepare("SELECT id FROM tasks WHERE kind = 'app.workflow.step'").all().length;
	db.close();
	return n;
};
const runner = workflow.runnerFactory({ runId, cwd: workspaceRoot });
const beforeCount = await countWorkTasks();
await assert.rejects(
	() => runner.run("取消后的任务", { label: "writer", invocationId: `${runId}:99`, attempt: 1 }),
	/已取消|禁止派发/,
	"cancelled Run 上的派发应被原子判定拒绝",
);
const afterCount = await countWorkTasks();
assert.equal(afterCount, beforeCount, "拒绝派发后 WorkTask 数量不变（无新任务创建）");
log("T29 通过：cancelled Run 的派发被原子判定拒绝，无新任务（", beforeCount, "→", afterCount, "）");

await harness.close(ctx);
log("T29/T31 全部通过");
await rm(dir, { recursive: true, force: true }).catch(() => { });
