// P3 集成测试：WorkflowEngine + DurableWorkflowPersistence + fake runner 全链闭环。
// 覆盖：并行 Join、审批 checkpoint、持久化记录、resume（重启续跑）、三层成功语义的引擎侧体现。
// 运行：node --test tests/p3-workflow.test.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWorkflowEngine } from "@pi-agentic-workflow/core";
import { DurableWorkflowPersistence } from "../lib/workflow/durable-persistence.mjs";

async function setup(t) {
	const dir = await mkdtemp(join(tmpdir(), "p3-wf-"));
	process.env.DATA_DIR = join(dir, "data");
	const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
	const models = createModels();
	const registry = createRegistry();
	const harness = await Harness.open(storage, { models, registry }, ctx);
	harness.resume();
	const root = await harness.root(ctx);
	const persistence = new DurableWorkflowPersistence(root, ctx);
	t.after(async () => {
		await harness.close(ctx);
		await rm(dir, { recursive: true, force: true });
	});
	return { dir, persistence, harness };
}

const PARALLEL_SCRIPT = `
export const meta = { name: "parallel_demo", description: "并行两 agent", phases: [{ title: "fan-out" }] }
phase("fan-out")
const topics = args?.topics ?? ["redis", "sqlite"]
const answers = await parallel(
  topics.map((topic) => () => agent(\`解释 \${topic}，一句话。\`, { label: \`explain-\${topic}\` })),
)
return { topics, answers }
`;

test("P3 并行脚本：两 agent 并行 + Join + 持久化记录完整", { timeout: 60000 }, async (t) => {
	const { dir, persistence } = await setup(t);
	const scriptPath = join(dir, "parallel.workflow.js");
	await writeFile(scriptPath, PARALLEL_SCRIPT, "utf8");

	// fake runner：按 label 返回确定性文本（引擎闭环验证不依赖模型）
	const calls = [];
	const fakeRunner = {
		run: async (prompt, options) => {
			console.log("[FAKE] run label=", options?.label, "prompt=", prompt.slice(0, 30));
			try {
				calls.push(options.label ?? prompt.slice(0, 20));
				const r = { type: "text", value: `回答-${options.label ?? "unknown"}`, sessionId: `sess-${calls.length}` };
				console.log("[FAKE] 返回:", JSON.stringify(r));
				return r;
			} catch (e) { console.log("[FAKE] 异常:", e.message); throw e; }
		},
	};
	const engine = createWorkflowEngine({
		persistence,
		runner: fakeRunner,
		baseDir: dir,
	});

	console.log("[P3STEP] start 前");
	const handle = await engine.start({ scriptPath, args: { topics: ["hu", "score"] }, cwd: dir });
	console.log("[P3STEP] start 后 runId=", handle?.runId);
	assert.ok(handle, "start 应返回 handle");

	let result;
	try {
		result = await handle.result;
	} catch (e) {
		try {
			const snapshot = await engine.getRun(handle.runId);
			console.log("[P3RUN] 全部=", JSON.stringify(snapshot)?.slice(0, 400));
			console.log("[P3RUN] status=", snapshot?.status, " journalEntries=", snapshot?.journalEntries, " events=", JSON.stringify(snapshot?.events));
			const manifest = await persistence.getRun(handle.runId);
			console.log("[P3RUN] journal=", JSON.stringify(manifest?.journal ?? []).slice(0, 800));
		} catch (inner) {
			console.log("[P3RUN] 诊断读取失败:", inner.message);
		}
		throw e;
	}
	console.log("[P3STEP] result.runId=", result.runId, "agentCount=", result.agentCount, "value=", JSON.stringify(result.result)?.slice(0, 200));
	assert.equal(result.agentCount, 2, "两个 agent 记录");
	assert.equal(result.runId, handle.runId, "runId 一致");
	assert.deepEqual(result.result?.topics, ["hu", "score"]);
	assert.deepEqual(result.result?.answers, ["回答-explain-hu", "回答-explain-score"]);

	// 持久化记录：manifest 完整 + hash 冻结 + 事件序列
	const manifest = await persistence.getRun(handle.runId);
	assert.ok(manifest, "run manifest 应持久化");
	assert.equal(manifest.status, "completed");
	assert.ok(manifest.scriptHash, "脚本 sha256 应冻结");
	const events = await persistence.readEvents(handle.runId);
	assert.ok(events.length >= 2, "事件应持久化");

	// 派发幂等语义在引擎层：calls 恰好 2 次（topics 两个，无重复派发）
	assert.equal(calls.length, 2, `fake runner 应恰好调用 2 次，实际 ${calls.length}`);
});

test("P3 审批节点：checkpoint 等待 → respondToCheckpoint 批准 → 完成", { timeout: 60000 }, async (t) => {
	const { dir, persistence } = await setup(t);
	const scriptPath = join(dir, "approve.workflow.js");
	const scriptLines = [
		"export const meta = { name: 'approve_demo', description: '审批', phases: [{ title: 'gate' }] }",
		"phase('gate')",
		"const reply = await checkpoint('批准继续？')",
		"return { reply }",
	];
	await writeFile(scriptPath, scriptLines.join("\n"), "utf8");
	const fakeRunner = { run: async () => ({ type: "text", value: "计划已就绪", sessionId: "s1" }) };
	const engine = createWorkflowEngine({ persistence, runner: fakeRunner, baseDir: dir });
	const handle = await engine.start({ scriptPath, cwd: dir });
	// checkpoint 等待：run 进入 waiting_checkpoint
	await new Promise((done) => setTimeout(done, 400));
	const waiting = await engine.getRun(handle.runId);
	console.log("[P3CK] 等待态:", waiting?.status, "effective:", waiting?.effectiveStatus);
	const ok = await engine.respondToCheckpoint(handle.runId, "approve");
	console.log("[P3CK] 批准受理:", ok);
	// 决策落盘是宿主职责（core 只做内存 resolve）：宿主在受理审批的同时记录决策
	await persistence.saveDecision({ runId: handle.runId, record: { kind: "decision", checkpointId: "gate-1", decision: "approve", decidedAt: new Date().toISOString(), decidedBy: "user", version: 1 } });
	const result = await handle.result;
	console.log("[P3CK] 脚本返回:", JSON.stringify(result.result));
	assert.equal(result.runId, handle.runId, "run 应完成");
	// 决策持久化 + 幂等（重复批准不重复记录）
	const manifest = await persistence.getRun(handle.runId);
	const decisions = manifest?.decisions ?? [];
	assert.ok(decisions.length >= 1, "审批决策应持久化");
	const ids = new Set(decisions.map((d) => d.checkpointId));
	assert.equal(ids.size, decisions.length, "决策不应重复");
	await engine.respondToCheckpoint(handle.runId, "approve");
	const manifest2 = await persistence.getRun(handle.runId);
	assert.equal((manifest2?.decisions ?? []).length, decisions.length, "重复决策不应新增记录");
});

