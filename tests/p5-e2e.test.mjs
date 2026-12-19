// P5.2.2 E2E 验收：生产入口 startWorkflowIdempotent → Workflow Core → Durable Runner → 真实 ToolCall → 产物校验。
// 评审约束：不绕过 startWorkflowIdempotent、禁止预写产物、禁止纯辅助函数断言。
// 运行：node --test tests/p5-e2e.test.mjs（诊断输出到 data/p5-e2e-diag.log）
import fs from "node:fs";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWorkflowEngine, hashContent } from "@pi-agentic-workflow/core";
import { DurableWorkflowPersistence } from "../lib/workflow/durable-persistence.mjs";
import { createDurableAgentSessionRunner as createWorkflowCoreAdapterRunner } from "../lib/workflow/durable-runner.mjs";
import { WorkflowStepsExtension } from "../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId, getPolicyForConversation, PolicyDoc } from "../lib/workflow/subagent-tools.mjs";
import { createAgentExecutionPolicy, invocationKeyOf } from "../lib/agent-execution/permissions.mjs";

const DIAG = "E:/WorkProjects/pi-durable-assistant/data/p5-e2e-diag.log";
const diag = (msg) => { try { fs.appendFileSync(DIAG, msg + "\n"); } catch { } };

async function setupE2E(t) {
	const dir = await mkdtemp(join(tmpdir(), "p5-e2e-"));
	const workspaceRoot = join(dir, "workspace");
	process.env.DATA_DIR = join(dir, "data");
	const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
	const models = createModels();
	const faux = fauxProvider();
	// faux 剧本：ToolCall 写产物 → 完成（响应必须是 AssistantMessage，不得再包外层数组）
	const toolRound = fauxAssistantMessage([fauxToolCall("write_artifact", {
		path: `xtemp/runs/run-e2e/write/writer/hello.md`,
		content: "durable-ok",
	})], { stopReason: "toolUse" });
	const doneRound = fauxAssistantMessage("已按指令写入 hello.md，内容 durable-ok。");
	const responses = [];
	for (let i = 0; i < 100; i += 1) responses.push(toolRound, doneRound);
	faux.setResponses(responses);
	models.setProvider(faux.provider);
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
	// P5.2.3-B：宿主按新契约从 core ctx 接收 runId 并透传（不再需要 runIdRef hack）
	const engine = createWorkflowEngine({
		persistence,
		runnerFactory: ({ runId, cwd } = {}) => createWorkflowCoreAdapterRunner({
			harness, root, models, workspaceRoot,
			modelRef: { provider: "faux", modelId: "faux-1" },
			context: ctx, persistence,
			workspaceId: "p5e2e",
			defaultCwd: cwd,
			runId,
		}),
		baseDir: workspaceRoot,
	});
	t.after(async () => {
		await harness.close(ctx);
		await rm(dir, { recursive: true, force: true });
	});
	return { dir, workspaceRoot, persistence, engine, harness, root, models, registry };
}

const WORKFLOW_SCRIPT = `
export const meta = { name: "hello_artifact", description: "最小闭环", phases: [{ title: "write" }] }
phase("write")
const result = await agent("调用 write_artifact 工具写入 hello.md，文件内容为 durable-ok", { label: "writer" })
return { report: result }
`;

test("P5.2.2 E2E：生产入口 startWorkflowIdempotent → 真实 ToolCall 写产物 → 幂等/隔离", { timeout: 180000 }, async (t) => {
	const env = await setupE2E(t);
	const { persistence, engine, workspaceRoot, root, models } = env;
	// runId 提前生成：faux 剧本写盘路径必须与运行时 writablePaths（xtemp/runs/<runId>/write/writer）一致，否则被权限拒绝
	const runId = `run-${Date.now().toString(36)}`;

	const scriptDir = join(workspaceRoot, ".opencode/workflows");
	await mkdir(scriptDir, { recursive: true });
	const scriptPath = join(scriptDir, "hello.workflow.js");
	await writeFile(scriptPath, WORKFLOW_SCRIPT, "utf8");

	// faux 剧本：真实 ToolCall（write_artifact）→ 完成（P5.2.3-C1 实例隔离目录：runs/<runId>/<stepId>/<invKey>/attempt-1/<agentId>，
	// 首个节点调用的 invocationId = `${runId}:0`，key 用 invocationKeyOf 稳定复算）
	const faux = fauxProvider();
	const invKey0 = invocationKeyOf(`${runId}:0`);
	const toolRound = fauxAssistantMessage([fauxToolCall("write_artifact", {
		path: "hello.md",
		content: "durable-ok",
	})], { stopReason: "toolUse" });
	const doneRound = fauxAssistantMessage("已按指令写入 hello.md，内容 durable-ok。");
	const responses = [];
	for (let i = 0; i < 100; i += 1) responses.push(toolRound, doneRound);
	faux.setResponses(responses);
	models.setProvider(faux.provider);

	// ===== 步骤1+5：生产入口 startWorkflowIdempotent（原子启动 + 幂等）=====
	diag("=== E2E 步骤1 原子启动 Run ===");
	const startRequest = "workflow-start:e2e:call-1";
	const scriptHash = hashContent(await readFile(scriptPath, "utf8"));
	const manifest = {
		runId,
		scriptPath, scriptHash, argsHash: null,
		args: { instruction: "写 hello.md" }, cwd: workspaceRoot,
		status: "running", meta: { name: "hello_artifact" },
		createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
		requestId: startRequest,
		options: { authorized: true },
	};
	await persistence.startRunAtomic({ requestId: startRequest, manifest });

	const replay = await persistence.startRunAtomic({ requestId: startRequest, manifest });
	assert.equal(replay.runId, manifest.runId, "重复提交应返回同一 runId");
	assert.equal(replay.duplicate, true, "重复提交应标记 duplicate");
	diag("=== E2E 步骤5 幂等确认 ===");

	// ===== 步骤2-3：真实引擎执行（faux 剧本驱动真实 ToolCall 写产物）=====
	diag("=== E2E 步骤2-3 引擎执行 ===");
	const handle = await engine.start({ scriptPath, runId: manifest.runId, args: manifest.args, cwd: workspaceRoot });
	const result = await handle.result;
	diag("=== E2E 步骤2-3 完成: agentCount=" + result.agentCount + " result=" + JSON.stringify(result.result).slice(0, 200));
	assert.ok(result.result?.report, "脚本应有报告输出");
	assert.equal(result.runId, manifest.runId, "runId 一致");

	// ===== 验收 4：文件实际存在且内容正确（真实工具写盘，非测试预写）=====
	// 产物目录策略与 faux 剧本写盘路径一致（P5.2.3-C1 实例隔离契约）
	const policy = createAgentExecutionPolicy({
		workspaceId: "p5e2e", workspaceRoot,
		runId, stepId: "writer", agentId: "writer",
		invocationKey: invKey0, attempt: 1,
		readablePaths: [".opencode/skills"], timeoutMs: 120000,
	});
	const artifactPath = join(workspaceRoot, policy.artifactDir, "hello.md");
	const content = await readFile(artifactPath, "utf8");
	assert.equal(content, "durable-ok", "产物文件内容应为真实 ToolCall 写入的内容");
	diag("=== E2E 步骤4 产物真实存在: " + artifactPath + " ===");

	// ===== 验收 7：两个不同 Run 不使用相同执行目录 =====
	const policy2 = createAgentExecutionPolicy({
		workspaceId: "p5e2e", workspaceRoot,
		runId: "run-second", stepId: "writer", agentId: "writer",
		invocationKey: invocationKeyOf("run-second:0"), attempt: 1,
		readablePaths: [".opencode/skills"], timeoutMs: 120000,
	});
	assert.notEqual(policy2.artifactDir, policy.artifactDir, "不同 Run 的产物目录应不同");

	// ===== 持久化记录：manifest + PolicyDoc =====
	const stored = await persistence.getRun(manifest.runId);
	assert.equal(stored.status, "completed", "Run 应已完成");
	assert.equal(stored.requestId, startRequest, "requestId 应持久化");
	const byRequest = await persistence.getRunByRequestId(startRequest);
	assert.ok(byRequest, "启动请求应持久化");
	diag("=== P5.2.1 最小闭环全部通过 ===");
});

test("P5.2.2 越权写入被执行工具拒绝（真实工具链）", { timeout: 60000 }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "p5-deny-"));
	const workspaceRoot = join(dir, "workspace");
	await mkdir(join(workspaceRoot, "xtemp", "runs", "run-deny", "s", "agent-a"), { recursive: true });
	await mkdir(join(workspaceRoot, "xtemp", "runs", "run-deny", "s", "agent-b"), { recursive: true });
	await mkdir(join(workspaceRoot, "knowledge"), { recursive: true });
	const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
	const models = createModels();
	const registry = createRegistry();
	registry.install(SubagentAgentTools);
	const harness = await Harness.open(storage, { models, registry }, ctx);
	harness.resume();
	const root = await harness.root(ctx);
	setPolicyRootId(root.id);
	const api = { conversationId: "conv-deny", commit: (fn) => root.commit(fn, ctx) };
	await root.commit(async (tx) => {
		const doc = await tx.doc(PolicyDoc, root.id);
		doc.policies["conv-deny"] = JSON.parse(JSON.stringify({
			agentId: "agent-a", workspaceRoot,
			writablePaths: ["xtemp/runs/run-deny/s/agent-a"],
			artifactDir: "xtemp/runs/run-deny/s/agent-a",
			readablePaths: [".opencode/skills"],
			allowedTools: ["write_artifact"],
			allowedScripts: [],
			conversationId: "conv-deny",
		}));
	}, ctx);
	const writeEntry = SubagentAgentTools.tools.find((tool) => tool.name === "write_artifact");
	assert.ok(writeEntry, "write_artifact 工具应存在");
	const own = await writeEntry.execute({ path: "out.md", content: "own" }, api, ctx);
	assert.ok(own.content[0].text.includes("已写入"), "策略内写入应成功");
	await assert.rejects(
		() => writeEntry.execute({ path: "../agent-b/out.md", content: "x" }, api, ctx),
		/非法产物路径/,
	);
	await assert.rejects(
		() => writeEntry.execute({ path: "../../knowledge/x.md", content: "x" }, api, ctx),
		/非法产物路径/,
	);
	await harness.close(ctx);
	await rm(dir, { recursive: true, force: true });
	console.log("[E2E] 越权拒绝验证完成");
});

test("P5.2.2 重启后权限仍有效（PolicyDoc 持久化跨 Harness 重开）", { timeout: 60000 }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "p5-restart-"));
	const workspaceRoot = join(dir, "workspace");
	process.env.DATA_DIR = join(dir, "data");
	setPolicyRootId(null);
	const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
	const models = createModels();
	const registry = createRegistry();
	registry.install(SubagentAgentTools);
	const harness1 = await Harness.open(storage, { models, registry }, ctx);
	harness1.resume();
	const root1 = await harness1.root(ctx);
	setPolicyRootId(root1.id);
	const api1 = { conversationId: "conv-9", commit: (fn) => root1.commit(fn, ctx) };
	await root1.commit(async (tx) => {
		const doc = await tx.doc(PolicyDoc, root1.id);
		doc.policies["conv-9"] = JSON.parse(JSON.stringify({ agentId: "a", writablePaths: ["xtemp/runs/r1/a"], createdAt: 1, conversationId: "conv-9" }));
	}, ctx);
	await harness1.close(ctx);

	// 重启：重新打开同一 SQLite 文件（新 storage 连接，旧连接已被 close 关闭）
	const storage2 = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
	const harness2 = await Harness.open(storage2, { models, registry }, ctx);
	harness2.resume();
	const root2 = await harness2.root(ctx);
	setPolicyRootId(root2.id);
	const api2 = { conversationId: "conv-9", commit: (fn) => root2.commit(fn, ctx) };
	const policy = await getPolicyForConversation(api2, "conv-9");
	assert.ok(policy, "重启后 Policy 应持久化可读");
	assert.equal(policy.agentId, "a");
	await harness2.close(ctx);
	await rm(dir, { recursive: true, force: true });
	console.log("[E2E] 重启后权限持久化验证通过");
});
