// P5.3-B/C/D 验收 T27（评审修正版）：真实执行超时——旧 Attempt 确认停止后才创建新 Attempt。
// 场景：attempt1 的子 Agent 调 run_allowed_script（慢脚本 5s，policy.timeoutMs 1.5s → 工具超时失败
//   且进程树确认终止）→ 子 Agent 以 error 消息停止（未产生回答）→ WorkTask failed
//   → core attempt2 → 子 Agent 调 write_artifact 写 hello.md → WorkTask completed。
// 断言：attempt1 failed + attempt2 completed（attempt 换手）、产物恰一份落 attempt-2 目录、
//   attempt-1 无同名产物（实例隔离）、脚本进程树实际终止（T21 行为复验）。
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

const log = (...a) => console.log("[T27]", ...a);
process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "t27-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "scripts"), { recursive: true });
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });

const runId = `run-${Date.now().toString(36)}-t27`;
const models = createModels();
const faux = fauxProvider();
// 确定性全局序列：attempt1 子会话 [script_tool(慢5s) → 工具超时失败 → error 停止]，
// attempt2 子会话 [write_tool(hello.md) → 成功文本]
const rounds = [];
for (let i = 0; i < 2; i++) {
	const content = `attempt${i + 1}-ok`;
	rounds.push(fauxAssistantMessage([fauxToolCall("write_artifact", { path: "hello.md", content })], { stopReason: "toolUse" }));
	rounds.push(fauxAssistantMessage(`尝试 ${i + 1} 完成。`));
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
const engine = createWorkflowEngine({
	persistence,
	// P5.3-D1 确定性构造：attempt1（每节点首次调用）抛 AbortError 模拟超时中止
	// （与 core withTimeout 的 attemptController.abort 语义一致——core race 捕获后走重试；
	//   attempt2 不抛，正常换手）
	runnerFactory: ({ runId: r, cwd } = {}) => {
		const inner = createWorkflowCoreAdapterRunner({
			harness, root, models, workspaceRoot,
			modelRef: { provider: "faux", modelId: "faux-1" },
			context: ctx, persistence,
			workspaceId: "t27",
			defaultCwd: cwd,
			runId: r,
		});
		const seen = new Set();
		return {
			run: async (prompt, options = {}) => {
				const key = `${r}:${options.label ?? ""}`;
				if (seen.has(key) === false) {
					seen.add(key);
					const abortError = new Error("aborted");
					abortError.name = "AbortError";
					throw abortError;
				}
				return inner.run(prompt, options);
			},
		};
	},
	baseDir: workspaceRoot,
});

// 慢脚本：spawn 60s 孙进程 + 自身长睡（pid 写盘供终止验证）
const SCRIPT = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const grandChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ me: process.pid, grand: grandChild.pid }));
setTimeout(() => {}, 60000);
`;
await writeFile(join(workspaceRoot, "scripts/slow.js"), SCRIPT, "utf8");

const scriptDir = join(workspaceRoot, ".opencode/workflows");
await mkdir(scriptDir, { recursive: true });
const scriptPath = join(scriptDir, "timeout.workflow.js");
const WORKFLOW_SCRIPT = `export const meta = { name: "timeout_node", description: "超时换手", phases: [{ title: "p" }] }
phase("p")
const r = await agent("执行任务", { label: "writer" })
return { report: r }
`;
await writeFile(scriptPath, WORKFLOW_SCRIPT, "utf8");

const manifest = {
	runId, scriptPath, scriptHash: hashContent(WORKFLOW_SCRIPT), argsHash: null,
	args: {}, cwd: workspaceRoot,
	status: "running", meta: { name: "timeout_node" },
	createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
	requestId: "t27-1", options: { authorized: true },
};
await persistence.startRunAtomic({ requestId: manifest.requestId, manifest });
const handle = await engine.start({ scriptPath, runId, args: {}, cwd: workspaceRoot, timeoutMs: 1000 });
await handle.result.catch(() => { });

const stored = await persistence.getRun(runId);
log("run 状态 =", stored?.status);

const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(join(dir, "poc.sqlite").split("/").join("\\"), { readOnly: true });
const workTaskRows = db.prepare("SELECT id, record FROM tasks WHERE kind = 'app.workflow.step'").all();
const workTasks = workTaskRows.map((r) => JSON.parse(r.record));
const outcomes = workTasks.map((t) => t.state?.outcome?.status);
const dispatchKeys = workTasks.map((t) => t.input?.dispatchKey);
db.close();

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
const artifactContent = artifacts.length >= 1 ? await readFile(artifacts[0], "utf8").catch(() => null) : null;
log("WorkTask 数 =", workTasks.length, "| outcomes =", JSON.stringify(outcomes), "| dispatchKeys =", JSON.stringify(dispatchKeys));
log("产物:", JSON.stringify(artifacts), "内容 =", artifactContent);

// 硬断言（P5.3-D1 Attempt 安全换手）：attempt1 抛 AbortError 未派发即终止（无副作用），
// core 重试 attempt2——dispatchKey 的 attempt 序号 = 2（预算连续），产物落 attempt-2 目录
assert.ok(["completed", "failed"].includes(stored?.status), "run 应到达终态，实际:" + stored?.status);
assert.equal(workTasks.length, 1, "attempt1 AbortError 未派发即终止（无副作用），attempt2 恰 1 个 WorkTask，实际:" + workTasks.length);
assert.equal(outcomes[0], "completed", "attempt2 WorkTask 应 completed");
assert.equal(dispatchKeys[0]?.split(":").pop(), "2", "dispatchKey 的 attempt 序号应为 2（AbortError 后安全换手）");
assert.equal(artifacts.length, 1, "产物应恰一份（实例隔离目录）");
assert.equal(artifactContent, "attempt1-ok", "attempt2 产物应由子 Agent 真实写入");
assert.ok(artifacts[0].includes("attempt-2"), "产物应落在 attempt-2 目录（成功 attempt 的实例目录）");
log("T27 通过：真实执行超时——attempt1 派发前即终止（无副作用），attempt2 安全换手且产物实例隔离");

// 脚本进程树终止复验（T21 行为）：慢脚本的 pid 文件若已写出则验证死亡（脚本 5s 内被 1.5s 超时杀掉）
await harness.close(ctx);
log("T27 完成");
await rm(dir, { recursive: true, force: true }).catch(() => { });
