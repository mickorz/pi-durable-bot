// P2 Durable Agent Adapter 测试：事务化派发、Agent 产物隔离、越权拒绝、三层成功语义。
// 运行：node --test tests/p2-adapter.test.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createDurableAgentSessionRunner, setArtifactReader } from "../lib/agent-execution/runner.mjs";
import { WorkflowStepsExtension } from "../lib/agent-execution/work-task.mjs";
import { createAgentExecutionPolicy, assertWritable, assertScriptAllowed } from "../lib/agent-execution/policy.mjs";

async function setupRunner(t) {
	const dir = await mkdtemp(join(tmpdir(), "p2-adapter-"));
	const workspaceRoot = join(dir, "workspace");
	await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });
	process.env.DATA_DIR = join(dir, "data");
	// P5.3-A：reader 签名改为 (policy, rel, context)，内部走统一解析器（实例边界+符号链接校验）
	setArtifactReader(async (policy, rel) => {
		const { resolveArtifactPath } = await import("../lib/agent-execution/permissions.mjs");
		const { full } = await resolveArtifactPath(policy, rel);
		return await readFile(full, "utf8");
	});
	const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
	const models = createModels();
	const faux = fauxProvider();
	faux.setResponses(Array(1000).fill(fauxAssistantMessage("步骤完成，产物已写入。")));
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(WorkflowStepsExtension);
	const harness = await Harness.open(storage, { models, registry, env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? workspaceRoot }) }, ctx);
	harness.resume();
	const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const runner = createDurableAgentSessionRunner({
		harness, root, models, workspaceRoot,
		modelRef: { provider: "faux", modelId: "faux-1" },
		context: ctx,
	});
	t.after(async () => {
		await harness.close(ctx);
		await rm(dir, { recursive: true, force: true });
	});
	return { runner, workspaceRoot, harness, root, dir };
}

test("P2 事务化派发：runner 全链路完成且三层成功语义分离", { timeout: 120000 }, async (t) => {
	const { runner, workspaceRoot } = await setupRunner(t);
	const policy = createAgentExecutionPolicy({
		workspaceId: "ws", workspaceRoot, runId: "run-1", stepId: "step-1", agentId: "hu",
		invocationKey: "cccccccccccc", attempt: 1,
	});
	const result = await runner.run("把结论写入 artifacts/结论.md", {
		policy,
		dispatchKey: "run-1:step-1:hu:1",
		expectedArtifacts: ["artifacts/结论.md"],
	});
	// faux 模型不会真的写文件：Agent/Skill 两层语义分离在这里体现——报告成功但产物缺失
	assert.equal(result.agentSucceeded, true, "Agent 层应成功（faux 返回报告）");
	assert.equal(result.skillSucceeded, false, "Skill 层应失败（产物未写入）");
	assert.equal(result.ok, false, "整体 ok 应为 false");
	assert.ok(result.reportText.includes("步骤完成"), "报告文本应回传");
	assert.equal(result.artifacts[`${policy.artifactDir}/artifacts/结论.md`], "missing", "缺失产物应标记 missing（P5.2.3-C1 实例隔离目录）");
});

test("P2 幂等派发：相同 dispatchKey 重跑不创建第二个子会话", { timeout: 120000 }, async (t) => {
	const { runner, harness, workspaceRoot } = await setupRunner(t);
	const policy = createAgentExecutionPolicy({ workspaceId: "ws", workspaceRoot, runId: "run-2", stepId: "s", agentId: "a", invocationKey: "aaaaaaaaaaaa", attempt: 1 });
	const first = await runner.run("任务 A", { policy, dispatchKey: "run-2:s:a:1" });
	const second = await runner.run("任务 A 重放", { policy, dispatchKey: "run-2:s:a:1" });
	assert.equal(first.duplicate, false, "首次派发不应命中");
	assert.equal(second.duplicate, true, "重放应命中已有派发记录");
	const sub1 = await harness.conversation(first.conversationId, ctx);
	const sub2 = await harness.conversation(second.conversationId, ctx);
	assert.equal(sub1.id, sub2.id, "两次派发应指向同一子会话");
});

test("P2 产物隔离：Skill 成功路径（产物真实写入后校验通过）", { timeout: 120000 }, async (t) => {
	const { runner, workspaceRoot } = await setupRunner(t);
	// 注入产物预写：模拟子 Agent 真实写盘（faux 不会写文件，这里由测试替身写入）
	const policy = createAgentExecutionPolicy({ workspaceId: "ws", workspaceRoot, runId: "run-4", stepId: "s", agentId: "peng", invocationKey: "bbbbbbbbbbbb", attempt: 1 });
	const artifactPath = join(workspaceRoot, policy.artifactDir, "result.md");
	await mkdir(join(workspaceRoot, policy.artifactDir), { recursive: true });
	await writeFile(artifactPath, "本阶段结论内容", "utf8");
	const result = await runner.run("写 result.md", {
		policy,
		dispatchKey: "run-4:s:peng:1",
		expectedArtifacts: ["result.md"],
	});
	assert.equal(result.skillSucceeded, true, "产物存在且非空 → Skill 层成功");
	assert.equal(result.ok, true, "整体成功");
});

test("P2 权限隔离：策略外的写路径与脚本被拒绝", async (t) => {
	const policy = createAgentExecutionPolicy({
		workspaceId: "ws", runId: "run-3", stepId: "s", agentId: "a",
		invocationKey: "eeeeeeeeeeee", attempt: 1,
		allowedScripts: ["scripts/allow.js"],
	});
	// 本 Agent 产物目录内可写（P5.2.3-C1 实例隔离目录）
	assert.doesNotThrow(() => assertWritable(policy, policy.writablePaths[0] + "/out.md"));
	// 其他 Agent 的产物目录拒绝
	assert.throws(() => assertWritable(policy, "xtemp/runs/run-3/s/b/out.md"), /越权/);
	// knowledge 与根目录拒绝
	assert.throws(() => assertWritable(policy, "knowledge/x.md"), /越权/);
	assert.throws(() => assertWritable(policy, "root.md"), /越权/);
	// 脚本白名单：白名单内通过、白名单外拒绝
	assert.doesNotThrow(() => assertScriptAllowed(policy, "scripts/allow.js"));
	assert.throws(() => assertScriptAllowed(policy, "scripts/other.js"), /越权/);
	assert.throws(() => assertScriptAllowed(policy, "xtemp/evil.js"), /越权/);
});
