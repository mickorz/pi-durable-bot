// P5.3-B/C 验收 T26：权限错误不触发重试（C2 决策表：permission recoverable=false）。
// 子 Agent 报权限失败 → WorkTask failed → core 不派发 attempt2（tasks 表恒 1 个 failed）。
// 运行命令：node tests/p523a/t26-permission-no-retry.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWorkflowEngine, hashContent } from "@pi-agentic-workflow/core";
import { DurableWorkflowPersistence } from "../../lib/workflow/durable-persistence.mjs";
import { createDurableAgentSessionRunner as createWorkflowCoreAdapterRunner } from "../../lib/workflow/durable-runner.mjs";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId } from "../../lib/workflow/subagent-tools.mjs";
import { resolveArtifactPath } from "../../lib/agent-execution/permissions.mjs";

const log = (...a) => console.log("[T26]", ...a);
process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "t26-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, ".opencode", "workflows"), { recursive: true });

const runId = `run-${Date.now().toString(36)}-t26`;
const models = createModels();
const faux = fauxProvider();
// faux 剧本：子 Agent 调 write_artifact 写一个**越权路径**（未授权目录）——工具拒绝 → 节点失败
// durable-runner 分类：permission recoverable=false → core 不重试（不派发 attempt2）
const invKey = (await import("../../lib/agent-execution/permissions.mjs")).invocationKeyOf(`${runId}:0`);
// factory：工具被权限拒绝后（toolResult isError）返回不可重试错误语义 → WorkTask failed
const scriptFactory = (context) => {
	const messages = context.messages ?? [];
	const hasDenied = messages.some((m) => m.role === "toolResult" && m.isError === true);
	const lastUser = messages.findLastIndex((m) => m.role === "user");
	const replies = messages.slice(lastUser + 1).filter((m) => m.role === "assistant").length;
	if (hasDenied) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "产物写入被权限拒绝" });
	if (replies === 0) return fauxAssistantMessage([fauxToolCall("write_artifact", { path: "../../knowledge/escape.md", content: "x" })], { stopReason: "toolUse" });
	return fauxAssistantMessage("写完了。");
};
faux.setResponses(Array(8).fill(scriptFactory));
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
const persistence = new DurableWorkflowPersistence(root, ctx);
const engine = createWorkflowEngine({
	persistence,
	runnerFactory: ({ runId: r, cwd } = {}) => createWorkflowCoreAdapterRunner({
		harness, root, models, workspaceRoot,
		modelRef: { provider: "faux", modelId: "faux-1" },
		context: ctx, persistence,
		workspaceId: "t26",
		defaultCwd: cwd,
		runId: r,
	}),
	baseDir: workspaceRoot,
});

const scriptDir = join(workspaceRoot, ".opencode/workflows");
await mkdir(scriptDir, { recursive: true });
const scriptPath = join(scriptDir, "perm.workflow.js");
const WORKFLOW_SCRIPT = `export const meta = { name: "perm", description: "权限不重试", phases: [{ title: "p" }] }
phase("p")
const r = await agent("写越权文件", { label: "writer" })
return { report: r }
`;
await writeFile(scriptPath, WORKFLOW_SCRIPT, "utf8");

const manifest = {
	runId, scriptPath, scriptHash: hashContent(WORKFLOW_SCRIPT), argsHash: null,
	args: {}, cwd: workspaceRoot,
	status: "running", meta: { name: "perm" },
	createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
	requestId: "t26-1", options: { authorized: true },
};
await persistence.startRunAtomic({ requestId: manifest.requestId, manifest });
const handle = await engine.start({ scriptPath, runId, args: {}, cwd: workspaceRoot });
await handle.result.catch(() => { }); // 失败闸门会 reject——预期

const stored = await persistence.getRun(runId);
log("run 状态 =", stored?.status);
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(join(dir, "poc.sqlite").split("/").join("\\"), { readOnly: true });
const workTasks = db.prepare("SELECT id, record FROM tasks WHERE kind = 'app.workflow.step'").all()
	.map((r) => ({ outcome: JSON.parse(r.record)?.state?.outcome?.status }));
db.close();
log("WorkTask 数 =", workTasks.length, "状态 =", JSON.stringify(workTasks));

// 硬断言：权限失败后不重试（恰 1 个 WorkTask failed，无 attempt2）
assert.equal(stored?.status, "failed", "权限失败 run 应 failed");
assert.equal(workTasks.length, 1, "权限错误不应触发重试（恰 1 个 WorkTask，无 attempt2），实际:" + workTasks.length);
assert.equal(workTasks[0]?.outcome, "failed", "该 WorkTask 应 failed");
log("T26 通过：权限错误不触发重试");

await harness.close(ctx);
await rm(dir, { recursive: true, force: true }).catch(() => { });
