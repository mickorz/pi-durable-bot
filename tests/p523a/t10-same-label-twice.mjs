// P5.2.3-B 验收 T10：同一 Run 重复调用同一节点 label 时正确区分 InvocationId。
// 脚本内两次 await agent({label:"writer"})：core callIndex 递增 -> invocationId 不同 -> dispatchKey 不同 -> 两次真实派发。
// 运行命令：node tests/p523a/t10-same-label-twice.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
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

const log = (...a) => console.log("[T10]", ...a);
process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "t10-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });
const runId = `run-${Date.now().toString(36)}`;

const models = createModels();
const faux = fauxProvider();
// 两次节点调用，各自 tool -> done
const responses = [];
for (let i = 0; i < 4; i++) {
	responses.push(
		fauxAssistantMessage([fauxToolCall("write_artifact", { path: `xtemp/runs/${runId}/writer/writer/${i === 0 ? "one" : "two"}.md`, content: `content-${i}` })], { stopReason: "toolUse" }),
		fauxAssistantMessage(`第 ${i + 1} 次节点完成。`),
	);
}
faux.setResponses(responses);
models.setProvider(faux.provider);

const storage = await openNodeSqliteStorage(join(dir, "t.sqlite"));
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
	runnerFactory: ({ runId: ctxRunId, cwd } = {}) => createWorkflowCoreAdapterRunner({
		harness, root, models, workspaceRoot,
		modelRef: { provider: "faux", modelId: "faux-1" },
		context: ctx, persistence,
		workspaceId: "t10",
		defaultCwd: cwd,
		runId: ctxRunId,
	}),
	baseDir: workspaceRoot,
});

const scriptDir = join(workspaceRoot, ".opencode/workflows");
await mkdir(scriptDir, { recursive: true });
const scriptPath = join(scriptDir, "twice.workflow.js");
const WORKFLOW_SCRIPT = `
export const meta = { name: "twice_nodes", description: "同label两次调用", phases: [{ title: "write" }] }
phase("write")
const a = await agent("写第一份", { label: "writer" })
const b = await agent("写第二份", { label: "writer" })
return { report: a + "|" + b }
`;
await writeFile(scriptPath, WORKFLOW_SCRIPT, "utf8");

const manifest = {
	runId, scriptPath, scriptHash: hashContent(WORKFLOW_SCRIPT), argsHash: null,
	args: {}, cwd: workspaceRoot,
	status: "running", meta: { name: "twice_nodes" },
	createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
	requestId: "t10-start-1",
	options: { authorized: true },
};
await persistence.startRunAtomic({ requestId: manifest.requestId, manifest });
const handle = await engine.start({ scriptPath, runId, args: manifest.args, cwd: workspaceRoot });
const result = await handle.result;
log("引擎结果:", JSON.stringify(result.result).slice(0, 200));
const stored = await persistence.getRun(runId);
log("run 状态 =", stored.status);

// 硬断言：两次调用各自真实执行（两个 WorkTask 派发 + 两份产物）
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(join(dir, "t.sqlite").split("/").join("\\"), { readOnly: true });
const workTasks = db.prepare("SELECT id FROM tasks WHERE kind = 'app.workflow.step'").all().length;
db.close();
const one = await readFile(join(workspaceRoot, `xtemp/runs/${runId}/writer/writer/one.md`), "utf8").catch(() => null);
const two = await readFile(join(workspaceRoot, `xtemp/runs/${runId}/writer/writer/two.md`), "utf8").catch(() => null);
log("WorkTask 数 =", workTasks, "| one =", one, "| two =", two);
assert.equal(stored.status, "completed", "run 应 completed");
assert.equal(workTasks, 2, "同 label 两次调用应产生 2 个独立派发（InvocationId 区分），实际:" + workTasks);
assert.equal(one, "content-0", "第一次调用产物应写入");
assert.equal(two, "content-1", "第二次调用产物应写入");
log("T10 通过：同 Run 重复调用同一节点 label，InvocationId 正确区分，无幂等误吞");

await harness.close(ctx);
await rm(dir, { recursive: true, force: true });
