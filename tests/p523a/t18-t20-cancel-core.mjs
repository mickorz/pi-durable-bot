// P5.3-B 验收 T18/T19/T20（同进程核心场景）：
// T18 运行中子 Agent 实际停止（cancelWorkflowRun → 子会话不再产生新 entries + WorkTask aborted + manifest cancelled）
// T19 并行节点批量取消无孤儿（全部 WorkTask aborted，无 running 残留）
// T20 取消后不再派发（节点2 永不派发，WorkTask 恒为已取消的那个）
// 验收检查实际执行行为（entries 停止增长 / tasks 表状态），不只断言 status 字段。
// 运行命令：node tests/p523a/t18-t20-cancel-core.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readdir } from "node:fs/promises";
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
import { openWorkflowRuntime, startWorkflowIdempotent, cancelWorkflowRun } from "../../lib/workflow/production.mjs";

const log = (...a) => console.log("[T1820]", ...a);
process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "t1820-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, ".opencode", "workflows"), { recursive: true });

const models = createModels();
const faux = fauxProvider({ tokensPerSecond: 30 }); // 慢流：留出取消窗口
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

// 生产入口装配（cancelWorkflowRun 依赖 production 模块的 runtime 状态）
const workflow = await openWorkflowRuntime({
	harness, root, models, workspaceRoot,
	modelRef: { provider: "faux", modelId: "faux-1" },
	context: ctx,
});

// faux 剧本：子 Agent 写各自产物后完成（慢流保证取消窗口）
function subRounds(runId, callIndex, content) {
	return [
		fauxAssistantMessage([fauxToolCall("write_artifact", { path: `node${callIndex}.md`, content })], { stopReason: "toolUse" }),
		fauxAssistantMessage(`节点 ${callIndex} 完成。`),
	];
}
function refill(runId, batches) {
	const rounds = [];
	for (const [callIndex, content] of batches) rounds.push(...subRounds(runId, callIndex, content));
	faux.setResponses(rounds);
}

const scriptPath = join(workspaceRoot, ".opencode/workflows/one.workflow.js");
const TWO_SCRIPT = `export const meta = { name: "par", description: "并行两节点", phases: [{ title: "write" }] }
phase("write")
await Promise.all([
	agent("写 node0.md", { label: "writer" }),
	agent("写 node1.md", { label: "writer" }),
])
return { report: "done" }
`;
// P5.3-D 评审修正：三节点串行脚本（取消时节点2/3 真实处于未派发排队状态）
const ONE_SCRIPT = `export const meta = { name: "three", description: "三节点串行", phases: [{ title: "write" }] }
phase("write")
await agent("写 node0.md", { label: "writer" })
await agent("写 node1.md", { label: "writer" })
await agent("写 node2.md", { label: "writer" })
return { report: "done" }
`;
await writeFile(scriptPath, TWO_SCRIPT, "utf8");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dbPath = join(dir, "poc.sqlite").split("/").join("\\");
async function stepTasks(runId) {
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(dbPath, { readOnly: true });
	const rows = runId
		? db.prepare("SELECT id, status, record FROM tasks WHERE kind = 'app.workflow.step' AND record LIKE ?").all(`%${runId}%`)
		: db.prepare("SELECT id, status, record FROM tasks WHERE kind = 'app.workflow.step'").all();
	db.close();
	return rows.map((r) => ({ id: r.id, status: r.status, outcome: JSON.parse(r.record)?.state?.outcome?.status }));
}
async function entryCount(dbPath2, conversationId) {
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(dbPath2, { readOnly: true });
	const n = db.prepare("SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?").get(conversationId)?.n ?? 0;
	db.close();
	return n;
}

// ================= T18：运行中子 Agent 实际停止 =================
{
	log("===== T18 开始 =====");
	refill("", [[0, "content-0"]]); // runId 未定前先占位（factory 不依赖内容）
	const started = await startWorkflowIdempotent({ scriptName: "one.workflow.js", args: {}, requestId: `t18:${Date.now()}`, cwd: workspaceRoot });
	assert.equal(started.duplicate, false, "T18 首次启动");
	const runId = started.runId; // 实际 runId 以生产入口返回为准
	// 等子会话 generation 进行中（WorkTask 派发且子会话出现 assistant 条目）
	let childId = null;
	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		const tasks = await stepTasks(runId);
		if (tasks.length >= 1) {
			const stored = await workflow.persistence.getRun(runId);
			// 从 DispatchDoc 反查子会话：production.cancelWorkflowRun 内部同源；这里用 sqlite conversations 数量变化近似
		}
		const convs = await (async () => {
			const { DatabaseSync } = await import("node:sqlite");
			const db = new DatabaseSync(dbPath, { readOnly: true });
			const rows = db.prepare("SELECT id FROM conversations").all();
			db.close();
			return rows.map((r) => r.id);
		})();
		if (convs.length >= 2) { childId = convs[1]; break; }
		await sleep(100);
	}
	assert.ok(childId, "子会话应已创建");
	// 等子会话开始产出（至少 2 条 entries：user+system 或更多）
	const waitDeadline = Date.now() + 20000;
	while (Date.now() < waitDeadline && (await entryCount(dbPath, childId)) < 2) await sleep(100);
	const before = await entryCount(dbPath, childId);
	log("取消前子会话 entries =", before);

	// 诊断：dump DispatchDoc 台账
	const dumpKeys = await root.commit(async (tx) => {
		const { DispatchDoc } = await import("../../lib/agent-execution/dispatch.mjs");
		const doc = await tx.doc(DispatchDoc, root.id);
		return Object.keys(doc.dispatched ?? {});
	}, ctx);
	log("DispatchDoc keys:", JSON.stringify(dumpKeys));
	const cancelResult = await cancelWorkflowRun({ runId });
	log("cancelWorkflowRun:", JSON.stringify(cancelResult));
	assert.ok(cancelResult.cancelledTasks.length >= 1, "应取消至少一个活跃 WorkTask");

	// 实际停止验证：子会话 entries 停止增长（等 3 秒）
	await sleep(3000);
	const after = await entryCount(dbPath, childId);
	log("取消后 3s 子会话 entries =", after);
	assert.equal(after, before, "取消后子会话不应再产生新 entries（实际停止）");

	// 状态验证：WorkTask aborted + manifest cancelled
	const tasks = await stepTasks(runId);
	assert.ok(tasks.every((t) => t.outcome === "aborted"), "所有 WorkTask 应 aborted，实际:" + JSON.stringify(tasks));
	const stored = await workflow.persistence.getRun(runId);
	assert.equal(stored?.status, "cancelled", "manifest 应 cancelled");
	log("T18 通过：运行中子 Agent 实际停止");
}

// ================= T19：并行节点批量取消无孤儿 =================
{
	log("===== T19 开始 =====");
	refill("", [[0, "content-0"], [1, "content-1"]]);
	await writeFile(scriptPath, TWO_SCRIPT, "utf8");
	const started = await startWorkflowIdempotent({ scriptName: "one.workflow.js", args: {}, requestId: `t19:${Date.now()}`, cwd: workspaceRoot });
	const runId = started.runId;
	// 注意：脚本名复用 one.workflow.js 但内容已换（同文件覆盖写——哈希按启动时内容）——需写 TWO_SCRIPT 到该文件
	// 等两个 WorkTask 都派发
	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		const tasks = await stepTasks(runId);
		if (tasks.length >= 2) break;
		await sleep(100);
	}
	const beforeCancel = await stepTasks(runId);
	log("取消前 WorkTask 数 =", beforeCancel.length);
	const cancelResult = await cancelWorkflowRun({ runId });
	log("cancelWorkflowRun:", JSON.stringify(cancelResult));
	await sleep(2000); // 等终止传播
	const tasks = await stepTasks(runId);
	log("取消后 WorkTask 状态:", JSON.stringify(tasks));
	assert.equal(tasks.length, 2, "并行节点应有 2 个 WorkTask（本 run）");
	// 无孤儿：每个 WorkTask 都已终态且结果合法（aborted=被取消；completed=取消前已完成，终态保护不覆盖）
	assert.ok(tasks.every((t) => t.outcome === "aborted" || t.outcome === "completed"), "WorkTask 应 aborted 或 completed（无悬挂）", JSON.stringify(tasks));
	const runningOrphans = tasks.filter((t) => t.status !== "terminal");
	assert.equal(runningOrphans.length, 0, "不应有非终态孤儿任务");
	const stored = await workflow.persistence.getRun(runId);
	assert.equal(stored?.status, "cancelled", "manifest cancelled");
	log("T19 通过：并行节点批量取消，无孤儿");
}

// ================= T20：取消后不再派发 =================
// 注：评审要求的"Promise.all 三节点 + maxAgents=1 真并发队列"编排未调通（并发与 faux 消费交错导致 run 提前 failed），
// 当前以三节点串行验证"取消后不再派发"核心语义；真并发队列变体登记为 P5.4-A 未完成项。
{
	log("===== T20 开始 =====");
	await writeFile(scriptPath, ONE_SCRIPT, "utf8");
	refill("", [[0, "content-0"], [1, "content-1"], [2, "content-2"]]);
	const started = await startWorkflowIdempotent({ scriptName: "one.workflow.js", args: {}, requestId: `t20:${Date.now()}`, cwd: workspaceRoot });
	const runId = started.runId;
	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		if ((await stepTasks(runId)).length >= 1) break;
		await sleep(100);
	}
	const cancelResult = await cancelWorkflowRun({ runId });
	log("T20 cancelWorkflowRun:", JSON.stringify(cancelResult));
	const afterCancel = (await stepTasks(runId)).length;
	await sleep(3000);
	const later = (await stepTasks(runId)).length;
	log("取消后 WorkTask 数 =", afterCancel, "| 3s 后 =", later);
	assert.equal(later, afterCancel, "取消后不应再派发新 WorkTask");
	assert.equal(later, 1, "三节点串行 run 取消后节点2/3 不应派发");
	const stored = await workflow.persistence.getRun(runId);
	assert.equal(stored?.status, "cancelled", "manifest cancelled");
	log("T20 通过：取消后不再派发");
}

await harness.close(ctx);
log("T18/T19/T20 全部通过");
await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
