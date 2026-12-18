// P5.2.3-A 专项 T07：子会话两次连续 ToolCall（多轮模型交互）
// faux 响应序列：tool(写A) -> tool(写B) -> done；验证 pi-durable 子会话多轮工具链与持久化顺序。
// 运行命令：node tests/p523a/t07-two-tool-rounds.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const log = (...a) => console.log("[T07]", ...a);
process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "t07-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });

const toolRuns = [];
const writeTool = defineTool({
	name: "write_probe_file",
	description: "写一个探针文件",
	parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
	replay: "safe",
	execute: async (args) => {
		const full = join(workspaceRoot, args.path);
		await mkdir(dirname(full), { recursive: true });
		const { writeFile } = await import("node:fs/promises");
		await writeFile(full, args.content, "utf8");
		toolRuns.push(args.path);
		log("工具执行:", args.path);
		return { content: [{ type: "text", text: "已写入 " + args.path }] };
	},
});
const ProbeExtension = defineExtension({ name: "t07-tools", tools: [writeTool] });

const models = createModels();
const faux = fauxProvider();
// faux 响应必须是 AssistantMessage 平铺（嵌套数组会产出 content=undefined 的错误消息，见专项结论）
faux.setResponses([
	fauxAssistantMessage([fauxToolCall("write_probe_file", { path: "xtemp/a.md", content: "first" })], { stopReason: "toolUse" }),
	fauxAssistantMessage([fauxToolCall("write_probe_file", { path: "xtemp/b.md", content: "second" })], { stopReason: "toolUse" }),
	fauxAssistantMessage("两轮工具执行完毕。"),
]);
models.setProvider(faux.provider);

const storage = await openNodeSqliteStorage(join(dir, "t.sqlite"));
const registry = createRegistry();
registry.install(ProbeExtension);
const harness = await Harness.open(storage, {
	models, registry,
	env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? workspaceRoot }),
}, ctx);
harness.resume();
const child = await harness.createConversation({
	ownership: { kind: "conversation" },
	agent: { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: null, extensions: [ProbeExtension], instructions: "" },
}, ctx);

const submission = await child.submit({ type: "input", content: "依次写两个探针文件", requestId: "t07-1" }, ctx);
const settled = await submission.wait(ctx);
log("settled 完整结果:", JSON.stringify(settled));

const a = await readFile(join(workspaceRoot, "xtemp/a.md"), "utf8").catch(() => null);
const b = await readFile(join(workspaceRoot, "xtemp/b.md"), "utf8").catch(() => null);
log("文件 A =", a, "| 文件 B =", b);

const page = await child.entries({ limit: 30 }, 100, undefined, ctx);
const kinds = (page.items ?? []).map((e) => `${e.kind}#${e.id}`).reverse();
log("entries 顺序:", kinds.join(" -> "));

// 硬断言
assert.equal(settled.status, "done", "T07 应 done，实际:", settled.status, settled.reason ?? "", settled.detail ? JSON.stringify(settled.detail) : "");
assert.equal(a, "first", "文件 A 应为第一轮内容");
assert.equal(b, "second", "文件 B 应为第二轮内容");
assert.equal(toolRuns.length, 2, "工具应真实执行 2 次");
const kindList = (page.items ?? []).map((e) => e.kind).reverse();
assert.equal(kindList.filter((k) => k === "pi.assistant").length, 3, "应有 3 条 assistant（2 轮 toolCall + 1 条回答）");
assert.equal(kindList.filter((k) => k === "pi.tool-result").length, 2, "应有 2 条工具结果");
log("T07 通过：子会话两轮连续 ToolCall 全链路正常");
await harness.close(ctx);
await rm(dir, { recursive: true, force: true });
