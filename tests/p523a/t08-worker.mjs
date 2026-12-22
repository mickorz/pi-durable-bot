// P5.2.3-A 专项 T08 子进程：ToolCall 执行后强杀 / 重启恢复两个阶段。
// 用法：node tests/p523a/t08-worker.mjs <start|resume> <dir>
// start：建子会话提交输入，等 pi.tool-result 提交后 process.exit(1) 强杀（不优雅关闭）
// resume：重开同一 storage，harness.resume()，轮询直到最终 assistant 出现
import { mkdtemp, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { appendFile } from "node:fs/promises";

const phase = process.argv[2];
const dir = process.argv[3];
const log = async (...a) => {
	console.log("[T08:" + phase + "]", ...a);
	await appendFile(join(dir, "worker.log"), a.map(String).join(" ") + "\n").catch(() => { });
};
process.env.LLM_API = "faux";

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
		await log("工具执行:", args.path);
		return { content: [{ type: "text", text: "已写入 " + args.path }] };
	},
});
const ProbeExtension = defineExtension({ name: "t08-tools", tools: [writeTool] });

const models = createModels();
// tokensPerSecond 拖慢流：让强杀落在 generation#2 请求中途，真正测到中断恢复（否则 faux 50ms 跑完，测不到）
const faux = fauxProvider({ tokensPerSecond: 20 });
// context 感知剧本：第一个 assistant 回复给 toolCall，之后给最终回答（无论从哪轮恢复都语义正确）
const script = (context) => {
	const messages = context.messages ?? [];
	const lastUser = messages.findLastIndex((m) => m.role === "user");
	const replies = messages.slice(lastUser + 1).filter((m) => m.role === "assistant").length;
	if (replies === 0) return fauxAssistantMessage([fauxToolCall("write_probe_file", { path: "xtemp/probe.md", content: "durable-ok" })], { stopReason: "toolUse" });
	return fauxAssistantMessage("恢复后完成。");
};
faux.setResponses(Array(50).fill(script));
models.setProvider(faux.provider);

const storage = await openNodeSqliteStorage(join(dir, "t.sqlite"));
const registry = createRegistry();
registry.install(ProbeExtension);
const harness = await Harness.open(storage, {
	models, registry,
	env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? workspaceRoot }),
	onReport: (report) => { log("[report]", JSON.stringify(report).slice(0, 400)).catch(() => { }); },
}, ctx);

async function listEntries(conversation) {
	const page = await conversation.entries({ limit: 50 }, 200, undefined, ctx);
	return page.items ?? [];
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (phase === "start") {
	harness.resume();
	const child = await harness.createConversation({
		ownership: { kind: "conversation" },
		agent: { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: null, extensions: [ProbeExtension], instructions: "" },
	}, ctx);
	const submission = await child.submit({ type: "input", content: "写探针文件", requestId: "t08-1" }, ctx);
	await log("child conversationId =", child.id);
	// 轮询直到工具结果条目提交（工具已执行、tool-result 已持久化）
	const deadline = Date.now() + 20000;
	let hasToolResult = false;
	while (Date.now() < deadline) {
		const items = await listEntries(child);
		hasToolResult = items.some((e) => e.kind === "pi.tool-result");
		if (hasToolResult) break;
		await sleep(50);
	}
	if (!hasToolResult) {
		await log("超时：tool-result 未提交");
		process.exit(2);
	}
	await log("tool-result 已提交，立即强杀（不 close）");
	// 强杀：直接退出，不给 harness 清理机会
	process.exit(1);
}

if (phase === "resume") {
	const childId = Number(process.argv[4]);
	harness.resume();
	const inspection = await harness.inspect(ctx);
	await log("inspect tasks:", JSON.stringify(inspection.tasks ?? inspection).slice(0, 1200));
	const child = await harness.conversation(childId, ctx);
	if (!child) {
		await log("找不到会话", childId);
		process.exit(3);
	}
	// 轮询直到出现最终 assistant（stopReason=stop 且含非空 text）；entries 返回为倒序，不用顺序敏感的取尾逻辑
	const deadline = Date.now() + 30000;
	let finalText = null;
	while (Date.now() < deadline) {
		const items = await listEntries(child);
		const final = items
			.map((e) => e.model?.[0])
			.find((m) => m?.role === "assistant" && m.stopReason === "stop" && m.content?.some((c) => c.type === "text" && c.text));
		if (final) {
			finalText = final.content.find((c) => c.type === "text").text;
			break;
		}
		await sleep(100);
	}
	const probe = await readFile(join(workspaceRoot, "xtemp/probe.md"), "utf8").catch(() => null);
	const items = await listEntries(child);
	const kinds = items.map((e) => e.kind).reverse();
	const toolResultCount = items.filter((e) => e.kind === "pi.tool-result").length;
	const userCount = items.filter((e) => e.kind === "pi.user").length;
	const assistants = items.filter((e) => e.kind === "pi.assistant").map((e) => e.model?.[0]).filter(Boolean);
	await log("最后一条 assistant:", JSON.stringify(assistants[assistants.length - 1]));
	await log("最终文本 =", finalText, "| probe =", probe);
	await log("kinds =", kinds.join(" -> "));
	await log("toolResultCount =", toolResultCount, "| userCount =", userCount);
	// 结果 JSON 交给父进程断言
	console.log("T08RESULT:" + JSON.stringify({ finalText, probe, toolResultCount, userCount }));
	await harness.close(ctx);
	process.exit(0);
}
