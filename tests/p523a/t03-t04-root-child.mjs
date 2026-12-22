// P5.2.3-A 专项 T03/T04：pi-durable 根会话 vs 子会话 + faux ToolCall
// 完全相同的模型配置、工具定义、响应序列；唯一变量是会话类型（root vs createConversation）。
// 探针层：Provider 事件流（tee 拦截）-> signal abort 监控 -> settled 完整结果（含 detail）-> 持久化 entries -> 工具执行计数。
// 运行命令：node tests/p523a/t03-t04-root-child.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import {
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai/utils/event-stream";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, createFauxCore } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineDoc, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const log = (...a) => console.log("[T0304]", ...a);

process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "t0304-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });

// ---------- 共享工具定义（T03/T04 完全一致） ----------
const toolRuns = []; // 工具执行记录
const WriteDoc = defineDoc({
	kind: "t0304.writes", version: 1, scope: "conversation",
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
		toolRuns.push({ path: args.path, conversation: api.conversationId });
		log("工具真实执行:", args.path, "| conversation =", api.conversationId);
		return { content: [{ type: "text", text: "已写入 " + args.path }] };
	},
});
const ProbeExtension = defineExtension({ name: "t0304-tools", tools: [writeTool] });

// ---------- faux 核心 + 事件流 tee 探针 ----------
const core = createFauxCore({ provider: "faux" });
let streamSeq = 0;
function teeStream(srcStream, meta) {
	const out = createAssistantMessageEventStream();
	const id = ++streamSeq;
	log(`[stream#${id}] ${meta} 打开 | signal.aborted(初始) =`, srcStream ? meta.signalAborted : "?");
	const signal = meta.signal;
	const onAbort = () => log(`[stream#${id}] !! signal 在流生命周期内 abort`);
	if (signal) {
		if (signal.aborted) log(`[stream#${id}] !! 打开时 signal 已 aborted`);
		else signal.addEventListener("abort", onAbort, { once: true });
	}
	(async () => {
		for await (const ev of srcStream) {
			if (ev.type === "start") log(`[stream#${id}] ev start stopReason=${ev.partial.stopReason}`);
			else if (ev.type === "toolcall_start") log(`[stream#${id}] ev toolcall_start content[0].name=${ev.partial.content[0]?.name}`);
			else if (ev.type === "toolcall_end") log(`[stream#${id}] ev toolcall_end toolCall=`, JSON.stringify(ev.toolCall));
			else if (ev.type === "done") log(`[stream#${id}] ev done reason=${ev.reason} content块数=${ev.message.content.length}`);
			else if (ev.type === "error") log(`[stream#${id}] ev error reason=${ev.reason} errorMessage=${ev.error.errorMessage} content块数=${ev.error.content.length}`);
			else log(`[stream#${id}] ev ${ev.type}`);
			out.push(ev);
		}
		const result = await srcStream.result();
		log(`[stream#${id}] 流结束: stopReason=${result?.stopReason} errorMessage=${result?.errorMessage ?? "-"} content=${JSON.stringify(result?.content)}`);
		if (signal) signal.removeEventListener("abort", onAbort);
		out.end(result);
	})().catch((e) => {
		log(`[stream#${id}] tee 异常:`, e?.message ?? e);
		out.end();
	});
	return out;
}
const probeProvider = createProvider({
	id: "faux",
	auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
	models: core.models,
	api: {
		stream: (model, context, options) => teeStream(core.stream(model, context, options), { signal: options?.signal }),
		streamSimple: (model, context, options) => teeStream(core.streamSimple(model, context, options), { signal: options?.signal }),
	},
});

// ---------- 响应序列：tool -> done 交替，10 轮（不做海量填充） ----------
const toolRound = () => fauxAssistantMessage([fauxToolCall("write_probe_file", { path: "xtemp/probe.md", content: "durable-ok" })], { stopReason: "toolUse" });
const doneRound = () => fauxAssistantMessage("已按指令写入。");
const responses = [];
for (let i = 0; i < 10; i++) responses.push(toolRound(), doneRound());
core.setResponses(responses);
log("响应队列就绪，条数 =", responses.length);

const models = createModels();
models.setProvider(probeProvider);

const storage = await openNodeSqliteStorage(join(dir, "t.sqlite"));
const registry = createRegistry();
registry.install(ProbeExtension);
const harness = await Harness.open(storage, {
	models, registry,
	env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? workspaceRoot }),
}, ctx);
harness.resume();

// T03/T04 完全相同的 agent 配置，唯一变量是会话类型
const SHARED_AGENT = {
	model: { provider: "faux", modelId: "faux-1" },
	thinkingLevel: null,
	extensions: [ProbeExtension],
	instructions: "",
};

async function runCase(label, conversation) {
	log(`===== ${label} 开始 =====`);
	const before = core.state.callCount;
	const submission = await conversation.submit({ type: "input", content: "写探针文件", requestId: `req-${label}` }, ctx);
	const settled = await submission.wait(ctx);
	log(`${label} settled 完整结果:`, JSON.stringify(settled));
	log(`${label} 本次消耗流次数 =`, core.state.callCount - before);

	const page = await conversation.entries({ limit: 30 }, 100, undefined, ctx);
	for (const entry of page.items ?? []) {
		const kind = entry.kind ?? "?";
		if (kind === "pi.assistant") log(`${label} entry[${entry.id}] ${kind}:`, JSON.stringify(entry.model?.[0] ?? entry));
		else log(`${label} entry[${entry.id}] ${kind}`);
	}

	const probe = await readFile(join(workspaceRoot, "xtemp/probe.md"), "utf8").catch(() => null);
	log(`${label} 探针文件内容 =`, probe === null ? "(未写入)" : probe);
	return { settled, probe };
}

// ---------- T03: 根会话 ----------
const root = await harness.root(ctx, { agent: SHARED_AGENT });
const r3 = await runCase("T03-root", root);

// ---------- T04: 子会话 ----------
const child = await harness.createConversation({ ownership: { kind: "conversation" }, agent: SHARED_AGENT }, ctx);
const r4 = await runCase("T04-child", child);

// ---------- 汇总硬断言 ----------
log("工具执行总次数 =", toolRuns.length, JSON.stringify(toolRuns));

log("T03 探针内容:", r3.probe, "| status:", r3.settled.status, "reason:", r3.settled.reason ?? "-");
log("T04 探针内容:", r4.probe, "| status:", r4.settled.status, "reason:", r4.settled.reason ?? "-");

await harness.close(ctx);
await rm(dir, { recursive: true, force: true });
