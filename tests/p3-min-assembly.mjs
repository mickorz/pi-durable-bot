// P3 最小装配验证（临时脚本）
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import * as core from "@pi-agentic-workflow/core";
import { DurableWorkflowPersistence } from "../lib/workflow/durable-persistence.mjs";
import { WorkflowStepsExtension } from "../lib/agent-execution/work-task.mjs";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

const step = async (name, fn) => {
	try {
		console.log(`[${name}] 前`);
		await fn();
		console.log(`[${name}] OK`);
	} catch (error) {
		console.log(`[${name}] 失败:`, error.message);
		if (error.cause) console.log(`  cause:`, error.cause?.message ?? error.cause);
		throw error;
	}
};

const dir = await mkdtemp(join(tmpdir(), "p3-min-"));
await step("core 加载", async () => { if (!core.createWorkflowEngine) throw new Error("无 createWorkflowEngine"); });
const storage = await openNodeSqliteStorage(join(dir, "t.sqlite"));
const models = createModels();
const faux = fauxProvider();
faux.setResponses(Array(100).fill(fauxAssistantMessage("ok")));
models.setProvider(faux.provider);
const registry = createRegistry();
registry.install(WorkflowStepsExtension);
await step("harness.open", async () => {
	globalThis.__harness = await Harness.open(storage, { models, registry, env: (target) => new NodeExecutionEnv({ cwd: dir }) }, ctx);
});
await step("resume", async () => globalThis.__harness.resume());
await step("root", async () => { globalThis.__root = await globalThis.__harness.root(ctx); });
await step("persistence 构造", async () => { globalThis.__persistence = new DurableWorkflowPersistence(globalThis.__root, ctx); });
await step("engine 构造", async () => { globalThis.__engine = core.createWorkflowEngine({ persistence: globalThis.__persistence, baseDir: dir }); });
await step("createRun 试写", async () => {
	await globalThis.__persistence.createRun({
		runId: "run-test-1", scriptPath: join(dir, "x.workflow.js"), scriptHash: "abc", argsHash: null,
		cwd: dir, status: "running", meta: { name: "t" }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
		options: { model: undefined, concurrency: undefined },
	});
});
await step("getRun 回读", async () => {
	const m = await globalThis.__persistence.getRun("run-test-1");
	if (!m) throw new Error("读不到");
});
await step('appendEvents roundtrip', async () => {
  const mk = (seq) => ({ schemaVersion: 1, eventId: 'e' + seq, runId: 'run-test-1', sequence: seq, timestamp: new Date().toISOString(), type: 'log.appended' });
  await globalThis.__persistence.appendEvents({ runId: 'run-test-1', events: [mk(1)] });
  await globalThis.__persistence.appendEvents({ runId: 'run-test-1', events: [mk(2)] });
  const evts = await globalThis.__persistence.readEvents('run-test-1');
  console.log('[RT] 事件数:', evts.length, '序列:', evts.map((e) => e.sequence).join(','));
  if (evts.length !== 2) throw new Error('roundtrip 失败');
});
await step('收尾', async () => { await globalThis.__harness.close(ctx); await rm(dir, { recursive: true, force: true }); });
console.log("P3 最小装配全部通过");
