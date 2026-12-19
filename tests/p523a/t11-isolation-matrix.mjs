// P5.2.3-C1 隔离测试矩阵：产物目录按执行实例隔离的剩余验收场景。
// 1) 两个 Run 同 label 同文件名互不覆盖（真实引擎双执行）
// 2) Agent A 尝试写 Agent B 的产物目录被拒（策略级）
// 3) Attempt 2 与 Attempt 1 目录隔离（重试不误用残留产物）
// 运行命令：node tests/p523a/t11-isolation-matrix.mjs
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
import { createAgentExecutionPolicy, invocationKeyOf, assertWritable } from "../../lib/agent-execution/permissions.mjs";

const log = (...a) => console.log("[T11]", ...a);
process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "t11-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });

const models = createModels();
const faux = fauxProvider();
const scripted = [];
function queueNodeCall(runId, callIndex, content) {
	scripted.push(
		fauxAssistantMessage([fauxToolCall("write_artifact", { path: "hello.md", content })], { stopReason: "toolUse" }),
		fauxAssistantMessage("节点完成。"),
	);
}
faux.setResponses(scripted);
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
	runnerFactory: ({ runId, cwd } = {}) => createWorkflowCoreAdapterRunner({
		harness, root, models, workspaceRoot,
		modelRef: { provider: "faux", modelId: "faux-1" },
		context: ctx, persistence,
		workspaceId: "t11",
		defaultCwd: cwd,
		runId,
	}),
	baseDir: workspaceRoot,
});

const scriptDir = join(workspaceRoot, ".opencode/workflows");
await mkdir(scriptDir, { recursive: true });
const scriptPath = join(scriptDir, "same.workflow.js");
const WORKFLOW_SCRIPT = `export const meta = { name: "same", description: "同label同文件名", phases: [{ title: "write" }] }
phase("write")
const r = await agent("写 hello.md", { label: "writer" })
return { report: r }
`;
await writeFile(scriptPath, WORKFLOW_SCRIPT, "utf8");

async function runWorkflow(runId) {
	const manifest = {
		runId, scriptPath, scriptHash: hashContent(WORKFLOW_SCRIPT), argsHash: null,
		args: {}, cwd: workspaceRoot,
		status: "running", meta: { name: "same" },
		createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
		requestId: `req-${runId}`,
		options: { authorized: true },
	};
	await persistence.startRunAtomic({ requestId: manifest.requestId, manifest });
	const handle = await engine.start({ scriptPath, runId, args: manifest.args, cwd: workspaceRoot });
	await handle.result;
	const stored = await persistence.getRun(runId);
	return stored.status;
}

// ---- 场景 1：两个 Run 同 label 同文件名 ----
const runA = `run-a-${Date.now().toString(36)}`;
const runB = `run-b-${Date.now().toString(36)}`;
// faux 响应按消费顺序出队：A 的调用先入队（上面 queueNodeCall 未调用，先补齐两个 Run 的响应）
queueNodeCall(runA, 0, "from-run-A");
queueNodeCall(runB, 0, "from-run-B");
faux.setResponses(scripted);
const statusA = await runWorkflow(runA);
const statusB = await runWorkflow(runB);
log("runA 状态 =", statusA, "| runB 状态 =", statusB);
const invA = invocationKeyOf(`${runA}:0`);
const invB = invocationKeyOf(`${runB}:0`);
const fileA = await readFile(join(workspaceRoot, `xtemp/runs/${runA}/writer/${invA}/attempt-1/writer/hello.md`), "utf8").catch(() => null);
const fileB = await readFile(join(workspaceRoot, `xtemp/runs/${runB}/writer/${invB}/attempt-1/writer/hello.md`), "utf8").catch(() => null);
log("hello.md@runA =", fileA, "| hello.md@runB =", fileB);
assert.equal(statusA, "completed", "runA 应完成");
assert.equal(statusB, "completed", "runB 应完成");
assert.notEqual(invA, invB, "不同 Run 的 invocationKey 应不同");
assert.equal(fileA, "from-run-A", "runA 产物应保留自己的内容");
assert.equal(fileB, "from-run-B", "runB 产物应保留自己的内容（同名文件不互相覆盖）");

// ---- 场景 2：Agent A 尝试写 Agent B 的产物目录被拒 ----
const policyA = createAgentExecutionPolicy({
	workspaceId: "t11", workspaceRoot,
	runId: runA, stepId: "writer", agentId: "writer",
	invocationKey: invA, attempt: 1,
});
const policyB = createAgentExecutionPolicy({
	workspaceId: "t11", workspaceRoot,
	runId: runA, stepId: "writer", agentId: "writer",
	invocationKey: invB, attempt: 1,
});
assert.throws(
	() => assertWritable(policyA, policyB.writablePaths[0] + "/hello.md"),
	/越权写入/,
	"Agent A 写 Agent B（同 Run 同 label 不同调用实例）的产物应被拒",
);
log("场景2 通过：跨 invocationKey 写入被策略拒绝");

// ---- 场景 3：Attempt 2 与 Attempt 1 目录隔离 ----
const policyAtt1 = createAgentExecutionPolicy({
	workspaceId: "t11", workspaceRoot,
	runId: runA, stepId: "writer", agentId: "writer",
	invocationKey: invA, attempt: 1,
});
const policyAtt2 = createAgentExecutionPolicy({
	workspaceId: "t11", workspaceRoot,
	runId: runA, stepId: "writer", agentId: "writer",
	invocationKey: invA, attempt: 2,
});
assert.notEqual(policyAtt1.artifactDir, policyAtt2.artifactDir, "attempt 1/2 的产物目录应隔离");
// Attempt 2 的可写范围不含 Attempt 1 目录：重试不会误用（也不会看到）上一次残留产物路径
assert.throws(
	() => assertWritable(policyAtt2, policyAtt1.artifactDir + "/hello.md"),
	/越权写入/,
	"Attempt 2 写 Attempt 1 的产物应被拒",
);
log("场景3 通过：attempt 维度目录隔离，重试不误用残留产物");

log("T11 全部通过：双 Run 隔离 / 跨实例越权拒绝 / attempt 目录隔离");
await harness.close(ctx);
await rm(dir, { recursive: true, force: true });
