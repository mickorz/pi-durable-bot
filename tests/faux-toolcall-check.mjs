// 独立最小验证：faux 的 toolUse 轮在子会话是否触发 model_error（P5.2.1 排查用）
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineDoc, defineExtension, defineTask, defineTool, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "faux-check-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });

// 一个真实的写盘工具（子会话 extensions 引用）
const WriteDoc = defineDoc({
	kind: "faux-check.writes", version: 1, scope: "conversation",
	initial: () => ({ writes: [] }),
	checkpointWhen: () => false,
});
const writeTool = defineTool({
	name: "write_probe_file",
	description: "写一个探针文件",
	parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
	replay: "safe",
	execute: async (args, api) => {
		const full = join(workspaceRoot, args.path);
		await mkdir(dirname(full), { recursive: true });
		const { writeFile } = await import("node:fs/promises");
		await writeFile(full, args.content, "utf8");
		process.stderr.write("[CHK] 工具真实执行了写入: " + args.path + "\n");
		return { content: [{ type: "text", text: "已写入 " + args.path }] };
	},
});
const ProbeExtension = defineExtension({ name: "faux-check-tools", tools: [writeTool] });

const storage = await openNodeSqliteStorage(join(dir, "t.sqlite"));
const models = createModels();
const faux = fauxProvider();
// faux 响应必须是 AssistantMessage 平铺数组；外层再套数组会让 faux 产出 content=undefined 的错误消息（专项排查根因）
const toolRound = fauxAssistantMessage([fauxToolCall("write_probe_file", { path: "xtemp/probe.md", content: "durable-ok" })], { stopReason: "toolUse" });
const doneRound = fauxAssistantMessage("已按指令写入。");
faux.setResponses(Array.from({ length: 50 }, () => [toolRound, doneRound]).flat());
models.setProvider(faux.provider);

const registry = createRegistry();
registry.install(ProbeExtension);
const harness = await Harness.open(storage, {
	models, registry,
	env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? workspaceRoot }),
}, ctx);
harness.resume();
const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });

// 子会话（extensions 启用探针工具）
const child = await harness.createConversation({
	ownership: { kind: "conversation" },
	agent: { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: null, extensions: [ProbeExtension], instructions: "" },
}, ctx);
const submission = await child.submit({ type: "input", content: "写探针文件", requestId: "check-1" }, ctx);
const settled = await submission.wait(ctx);
console.log("[CHK] settled 完整 JSON =", JSON.stringify(settled));
console.log("[CHK] settled.status =", settled.status, "| reason =", settled.reason ?? "-", "| answer =", settled.answer ?? "-");

const entries = await child.entries({ limit: 20 }, 50, undefined, ctx);
for (const entry of entries.items ?? []) {
	const kind = entry.kind ?? "?";
	const preview = JSON.stringify(entry).slice(0, 110);
	console.log("[CHK] entry", kind, preview);
}

const probe = await readFile(join(workspaceRoot, "xtemp/probe.md"), "utf8").catch(() => null);
assert.equal(probe, "durable-ok", "探针文件内容断言失败");
console.log("[CHK] 探针文件内容断言通过");
await harness.close(ctx);
await rm(dir, { recursive: true, force: true });
