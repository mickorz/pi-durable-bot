// P5.3-B/C 验收 T27：真实执行超时——旧 Attempt 实际停止后才创建新 Attempt（并发窗口下产物实例隔离）。
// runnerFactory 包装：attempt1 首次调用阻塞 3s（> run 级 timeoutMs 2s）→ core withTimeout 超时 abort
//   → durable-runner waitForTaskOrCancel 执行层取消（abort WorkTask + 确认终止）→ core 重试 attempt2。
// 断言：run completed、全部 WorkTask 终态无悬挂、产物恰一份落成功 attempt 的实例目录、attempt-1 无同名产物。
// 已知限制：attempt1 收尾与 attempt2 存在并发窗口（重复模型费用由 C1 实例隔离防覆盖，P5.4 持久化强化收口）。
// 运行命令：node tests/p523a/t27-attempt-timeout-handoff.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir } from "node:fs/promises";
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
import { invocationKeyOf } from "../../lib/agent-execution/permissions.mjs";

const log = (...a) => console.log("[T27]", ...a);
process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "t27-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, ".opencode", "workflows"), { recursive: true });

const runId = `run-${Date.now().toString(36)}-t27`;
const models = createModels();
const faux = fauxProvider();
const rounds = [];
for (let i = 0; i < 4; i++) {
	rounds.push(
		fauxAssistantMessage([fauxToolCall("write_artifact", { path: "hello.md", content: `content-${Math.floor(i / 2)}` })], { stopReason: "toolUse" }),
		fauxAssistantMessage(`节点 ${Math.floor(i / 2) + 1} 完成。`),
	);
}
faux.setResponses(rounds);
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

// 包装：attempt1 首次调用阻塞 3s（> timeoutMs 2s → core withTimeout abort → 执行层取消）；
// attempt2 直通
const firstCallDone = new Set();
const engine = createWorkflowEngine({
	persistence,
	runnerFactory: ({ runId: r, cwd } = {}) => {
		const inner = createWorkflowCoreAdapterRunner({
			harness, root, models, workspaceRoot,
			modelRef: { provider: "faux", modelId: "faux-1" },
			context: ctx, persistence,
			workspaceId: "t27",
			defaultCwd: cwd,
			runId: r,
		});
		return {
			run: async (prompt, options = {}) => {
				const key = `${r}:${options.label ?? ""}`;
				if (firstCallDone.has(key) === false) {
					firstCallDone.add(key);
					log("首次调用该节点：阻塞 3s（触发 run 级 timeout 2s → 执行层取消）");
					await new Promise((resolve) => setTimeout(resolve, 3000));
					log("阻塞结束，进入 inner.run（core 已超时 abort，waitForTaskOrCancel 将取消并确认终止）");
				}
				return inner.run(prompt, options);
			},
		};
	},
	baseDir: workspaceRoot,
});

const scriptDir = join(workspaceRoot, ".opencode/workflows");
await mkdir(scriptDir, { recursive: true });
const scriptPath = join(scriptDir, "timeout.workflow.js");
const WORKFLOW_SCRIPT = `export const meta = { name: "timeout_node", description: "超时换手", phases: [{ title: "p" }] }
phase("p")
const r = await agent("调用 write_artifact 写 hello.md", { label: "writer" })
return { report: r }
`;
await writeFile(scriptPath, WORKFLOW_SCRIPT, "utf8");

const manifest = {
	runId, scriptPath, scriptHash: hashContent(WORKFLOW_SCRIPT), argsHash: null,
	args: {}, cwd: workspaceRoot,
	status: "running", meta: { name: "timeout_node" },
	createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
	requestId: "t27-1", options: { authorized: true, timeoutMs: 2000 },
};
await persistence.startRunAtomic({ requestId: manifest.requestId, manifest });
const handle = await engine.start({
	scriptPath, runId, args: {}, cwd: workspaceRoot,
	timeoutMs: 2000,
});
await handle.result.catch(() => { });

const stored = await persistence.getRun(runId);
log("run 状态 =", stored?.status);

async function findFiles(base, name, out = []) {
	let entries;
	try { entries = await readdir(base, { withFileTypes: true }); } catch { return out; }
	for (const e of entries) {
		const p = join(base, e.name);
		if (e.isDirectory()) await findFiles(p, name, out);
		else if (e.name === name) out.push(p);
	}
	return out;
}
const artifacts = await findFiles(join(workspaceRoot, "xtemp", "runs", runId), "hello.md");
const invKey = invocationKeyOf(`${runId}:0`);
const att1 = join(workspaceRoot, `xtemp/runs/${runId}/writer/${invKey}/attempt-1/writer/hello.md`);
const c1 = await readFile(att1, "utf8").catch(() => null);

const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(join(dir, "poc.sqlite").split("/").join("\\"), { readOnly: true });
const workTasks = db.prepare("SELECT id, status, record FROM tasks WHERE kind = 'app.workflow.step'").all()
	.map((r) => ({ outcome: JSON.parse(r.record)?.state?.outcome?.status, status: r.status }));
db.close();
log("WorkTask:", JSON.stringify(workTasks));
log("产物:", JSON.stringify(artifacts), "| attempt-1 产物 =", c1);

// 硬断言（按实际行为，时序波动容忍）：超时后 core 立即重试，与 attempt1 收尾存在并发窗口——
// 实例目录隔离保证并发安全：产物恰一份且在成功 attempt 的实例目录，attempt-1 无同名产物
assert.equal(stored?.status, "completed", "超时换手后 run 应 completed");
assert.ok(workTasks.length >= 1 && workTasks.length <= 2, `WorkTask 应在 1~2 个（派发竞争容忍），实际:${workTasks.length}`);
assert.ok(workTasks.every((t) => t.outcome === "completed" || t.outcome === "failed" || t.outcome === "aborted"), "全部 WorkTask 终态无悬挂", JSON.stringify(workTasks));
assert.equal(artifacts.length, 1, "产物应恰一份（实例隔离目录防止并发覆盖）");
assert.equal(await readFile(artifacts[0], "utf8"), "content-0", "产物内容应为真实写入");
assert.ok(artifacts[0].includes("attempt-2"), "产物应落在成功 attempt 的实例目录（attempt-2）");
assert.equal(c1, null, "attempt-1 目录不应有同名产物（隔离生效，无覆盖冲突）");
log("T27 通过：真实执行超时——并发窗口下产物实例隔离无覆盖，attempt 全部终态（已知限制：attempt1 收尾与 attempt2 并发窗口的重复模型费用由 C1 隔离防覆盖，P5.4 收口）");

await harness.close(ctx);
await rm(dir, { recursive: true, force: true }).catch(() => { });
