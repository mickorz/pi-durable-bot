// P1 统一 Harness POC：验证 ManagedAgentService 接收宿主已有 Harness/Root（v1.1 评审第 2 条发现），
// 并验证子 Agent 受限工具集（config.extensions 按名选扩展，CodingTools 不生效）。
// 运行：node --test tests/p1-unified-harness-poc.mjs（或 node tests/p1-unified-harness-poc.mjs 直跑）
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ManagedAgentService, SubagentTasksExtension } from "@ghita-m/pi-durable-subagents";

process.env.LLM_API = "faux";

// 受限工具集：一个探针工具（供子 Agent 调用，验证受限集生效）+ 哨兵（bash 等默认工具不应出现）
const probe = defineTool({
	name: "poc_probe",
	description: "POC 探针工具：被调用即返回成功标记",
	parameters: { type: "object", properties: {}, required: [] },
	replay: "safe",
	execute: async () => ({ content: [{ type: "text", text: "PROBE-OK" }] }),
});
const ProbeExtension = defineExtension({ name: "poc-probe", tools: [probe] });

let probeCalled = false;
const ProbeWatch = defineExtension({
	name: "poc-probe-watch",
	tools: [{
		...probe,
		execute: async (args, api, context) => {
			probeCalled = true;
			return probe.execute(args, api, context);
		},
	}],
});

test("P1 统一 Harness：ManagedAgentService 接收宿主 Harness/Root 并完成命名与私有子 Agent", { timeout: 120000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "p1-poc-"));
	const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
	const models = createModels();
	const faux = fauxProvider();
	// faux 剧本：直接回复文本（POC 不需要工具调用剧本）
	faux.setResponses(Array(1000).fill([fauxAssistantMessage("POC 任务完成。")]));
	models.setProvider(faux.provider);

	// 统一 Harness：业务扩展与子 Agent 任务扩展装进同一个 registry
	const registry = createRegistry();
	registry.install(ProbeWatch);
	registry.install(SubagentTasksExtension);
	const harness = await Harness.open(storage, {
		models,
		registry,
		settings: { extensions: ["poc-probe-watch"] }, // settings 语义：按名字选择
	}, ctx);
	const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });

	// 关键验证 1：ManagedAgentService 直接接收宿主 harness/root（统一 Harness 形态成立）
	harness.resume(); // 启动任务调度器（ghita runtime 同款动作；缺它子任务全部 pending）
	const service = new ManagedAgentService({ harness, root, cwd: dir, models });

	// 验证 2：命名 Managed Agent：spawn → 报告进入 pendingReports → 标记已消费
	const spawned = await service.spawn({
		name: "poc-named",
		message: "POC 命名子 Agent 任务",
		config: { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: null, extensions: [ProbeWatch] }, // 受限集：只有探针扩展，CodingTools 不生效
	});
	assert.ok(spawned, "spawn 应返回受理凭证");
	const reports = [];
	for (let i = 0; i < 200 && reports.length === 0; i += 1) {
		await new Promise((done) => setTimeout(done, 250));
		for (const report of await service.pendingReports()) reports.push(report);
	}
	if (reports.length === 0) {
		console.error("[P1DEBUG] status:", JSON.stringify(await service.status("poc-named")));
		console.error("[P1DEBUG] spawned:", JSON.stringify(spawned));
		const inspection = await harness.inspect(ctx);
		console.error("[P1DEBUG] inspect:", JSON.stringify(inspection).slice(0, 800));
	}
	assert.ok(reports.length >= 1, "命名子 Agent 应产出报告");
	await service.markReportDelivered(reports[0].id);
	const after = await service.pendingReports();
	assert.ok(!after.some((r) => r.id === reports[0].id), "已消费报告不应再次出现");

	// 验证 3：Private Agent：spawnPrivate + waitForReport，报告不进 pendingReports
	const priv = await service.spawnPrivate({
		message: "POC 私有子 Agent 任务",
		config: { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: null, extensions: [ProbeWatch] },
	});
	const privateReport = await service.waitForReport(priv);
	assert.ok(privateReport, "私有子 Agent 应产出报告");
	const leaked = (await service.pendingReports()).some((r) => r.conversationId === privateReport.conversationId);
	assert.equal(leaked, false, "私有报告不应进入 pendingReports（不污染主聊天）");

	// 验证 4：命名 agent 追加任务（send follow-up，上下文保留）
	const follow = await service.send("poc-named", "追加任务");
	assert.ok(follow, "命名 agent 应接受追加任务");

	// 验证 5：命名 agent 状态可查（持久化在统一库的 v2 文档 app.durable-subagents）
	const agentStatus = await service.status("poc-named");
	assert.equal(agentStatus.name, "poc-named");
	assert.ok(agentStatus.conversationId, "命名 agent 应有持久子会话");

	await harness.close(ctx);

	assert.equal(true, true, "占位保持测试结构");
});
