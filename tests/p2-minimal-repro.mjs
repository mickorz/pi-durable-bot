// P2 最小复现：不经测试框架，原始错误直接上抛（--unhandled-rejections=throw）
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createDurableAgentSessionRunner, setArtifactReader } from "../lib/agent-execution/runner.mjs";
import { WorkflowStepsExtension } from "../lib/agent-execution/work-task.mjs";
import { createAgentExecutionPolicy } from "../lib/agent-execution/policy.mjs";

// node:sqlite 绑定错误探针：抓出真正传入 undefined/对象的调用点
import { DatabaseSync } from "node:sqlite";
const __origPrepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql) {
	const stmt = __origPrepare.call(this, sql);
	const wrap = (method) => {
		const orig = stmt[method].bind(stmt);
		return (...params) => {
			try { return orig(...params); } catch (e) {
				console.error("[P2REPRO]", method, "失败 sql=", sql.slice(0, 110), "| params=", JSON.stringify(params, (k, v) => v === undefined ? "<undefined>" : v)?.slice(0, 400));
				throw e;
			}
		};
	};
	stmt.get = wrap("get");
	stmt.run = wrap("run");
	stmt.all = wrap("all");
	return stmt;
};

const dir = await mkdtemp(join(tmpdir(), "p2-repro-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });
setArtifactReader(async (relPath) => {
	try { return await (await import("node:fs/promises")).readFile(join(workspaceRoot, relPath), "utf8"); } catch { return null; }
});
const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
globalThis.__persistence = null;
const models = createModels();
const faux = fauxProvider();
// P5.2.1 同款：ToolCall 轮 + 完成轮（验证 faux 的工具调用响应形态）
const toolRound = [fauxAssistantMessage([fauxToolCall("write_artifact", { path: "xtemp/probe.md", content: "durable-ok" })], { stopReason: "toolUse" })];
const doneRound = [fauxAssistantMessage("已按指令写入。")];
// context 感知函数（生产 fauxScript 同款）：按会话回复数推进剧本
function stepScript(context) {
	const messages = context.messages;
	const lastUser = messages.findLastIndex((m) => m.role === "user");
	const replies = messages.slice(lastUser + 1).filter((m) => m.role === "assistant").length;
	if (replies === 0) return fauxAssistantMessage([fauxToolCall("write_artifact", { path: "xtemp/probe.md", content: "durable-ok" })], { stopReason: "toolUse" });
	return fauxAssistantMessage("已按指令写入。");
}
faux.setResponses(Array(100).fill(stepScript));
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
const policy = createAgentExecutionPolicy({ workspaceId: "ws", runId: "run-1", stepId: "step-1", agentId: "hu" });
console.log("开始派发…");
const result = await runner.run("把结论写入 artifacts/结论.md", {
	policy,
	dispatchKey: "run-1:step-1:hu:1",
	expectedArtifacts: ["artifacts/结论.md"],
});
const faultDetail = await harness.getTask ? "" : "";
	const taskRecord = await harness.getTask(result.taskId, ctx);
	console.log("task.state:", JSON.stringify(taskRecord?.state)?.slice(0, 400));
	console.log("StepResult snapshot:", JSON.stringify(await (async () => { try { const { StepResultDoc } = await import("../lib/agent-execution/work-task.mjs"); const { harness: h2 } = { harness }; return await harness.snapshot(StepResultDoc, result.taskId, ctx); } catch (e) { return "读失败:" + e.message; } })())?.slice(0, 300));
	console.log("派发结果:", JSON.stringify(result, null, 2).slice(0, 400));
await harness.close(ctx);
await rm(dir, { recursive: true, force: true });
const events = await (globalThis.__persistenceRef ?? { readEvents: async () => [] }).readEvents(result.runId);
for (const evt of events.filter((e) => String(e.type).includes("failed") || String(e.type).includes("error"))) console.log("[EVT]", JSON.stringify(evt).slice(0, 250));
console.log("P2 最小复现完成");
