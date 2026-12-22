// P1.7 原子派发 POC（路线 B）：利用 pi-durable 公开 Task 接口在自有事务内实现幂等派发。
// 验证：100 次相同 dispatchKey 并发提交只创建一个任务；恢复后查重命中不重复派发。
// 运行：node --test tests/p17-atomic-dispatch-poc.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineDoc, defineExtension, defineTask, createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

// 派发记录文档：dispatchKey → 任务句柄（与任务创建同事务写入，天然原子）
const DispatchDoc = defineDoc({
	kind: "poc.dispatch",
	version: 1,
	scope: "conversation",
	initial: () => ({ dispatched: {} }),
	// 1.8.0 必需策略：false 表示每次变更存为增量而非完整快照
	checkpointWhen: () => false,
});

// 最小执行体任务：被派发后立即完成（POC 不需要真实 Agent）
const MinimalTask = defineTask({
	name: "poc.minimal",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: async (_task, runtime, context) => {
			await runtime.commit(async () => ({ status: "terminal", outcome: { status: "completed" } }), context);
		},
	},
});

const MinimalExtension = defineExtension({ name: "poc-minimal", tasks: [MinimalTask] });

test("P1.7 原子派发：相同 dispatchKey 并发提交只创建一个任务", { timeout: 60000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "p17-poc-"));
	const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
	const models = createModels();
	const faux = fauxProvider();
	// faux 响应必须是 AssistantMessage 平铺数组；嵌套数组会产出 content=undefined 的错误消息（P5.2.3-A 专项根因）
	faux.setResponses(Array(100).fill(fauxAssistantMessage("POC 任务完成。")));
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(MinimalExtension);
	const harness = await Harness.open(storage, { models, registry }, ctx);
	harness.resume();
	const root = await harness.root(ctx);

	// 事务化派发（路线 B 核心）：查重、创建任务、写记录在同一 commit 内
	const dispatchInTx = async (conversation, key, payload) => {
		return conversation.commit(async (tx) => {
			const doc = await tx.doc(DispatchDoc, conversation.id);
			if (doc.dispatched[key] !== undefined) {
				return { duplicate: true, taskId: doc.dispatched[key] };
			}
			const taskId = await tx.createTask(MinimalTask, payload ?? { key }, { ownership: { kind: "conversation" }, background: true });
			doc.dispatched[key] = taskId;
			return { duplicate: false, taskId };
		}, ctx);
	};

	// 100 次相同 dispatchKey 并发提交
	const results = await Promise.all(
		Array.from({ length: 100 }, () => dispatchInTx(root, "wf-1:step-2:part-0:attempt-1", { key: "wf-1:step-2" })),
	);
	const uniqueTasks = new Set(results.map((r) => r.taskId));
	const duplicates = results.filter((r) => r.duplicate).length;
	assert.equal(uniqueTasks.size, 1, `并发 100 次应只创建 1 个任务，实际 ${uniqueTasks.size} 个`);
	assert.equal(duplicates, 99, "99 次应被查重命中");
	console.log(`[P1.7] 并发 100 次相同 key：任务数 ${uniqueTasks.size}，查重命中 ${duplicates} 次`);

	// 恢复语义：重新打开库（模拟崩溃后恢复），相同 key 派发仍命中已有记录
	await harness.close(ctx);
	const storage2 = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
	const models2 = createModels();
	const faux2 = fauxProvider();
	faux2.setResponses([]);
	models2.setProvider(faux2.provider);
	const registry2 = createRegistry();
	registry2.install(MinimalExtension);
	const harness2 = await Harness.open(storage2, { models: models2, registry: registry2 }, ctx);
	harness2.resume();
	const root2 = await harness2.root(ctx);
	const replay = await dispatchInTx(root2, "wf-1:step-2:part-0:attempt-1", { key: "wf-1:step-2" });
	assert.equal(replay.duplicate, true, "恢复后相同 key 应命中已派发记录");
	assert.equal(replay.taskId, results[0].taskId, "派发记录应跨重启保留且指向同一任务");
	await harness2.close(ctx);
	console.log("[P1.7] 崩溃恢复后查重命中，派发记录跨重启保留");

	await rm(dir, { recursive: true, force: true });
});
