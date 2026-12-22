// P5.2.3-A 专项 T03/T04 直连变体：fauxProvider() 原样直连，无 tee 包装，结构对齐原复现脚本 faux-toolcall-check.mjs。
// 与 tee 版本（t03-t04-root-child.mjs）的差异仅剩：响应对象是否复用引用。
// 运行命令：node tests/p523a/t03-t04-direct.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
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

// ---------- faux 直连（与原复现脚本一致） ----------
const faux = fauxProvider();

// 响应序列：tool -> done 交替，10 轮；此处同样每次生成新对象（与原复现脚本的引用复用不同，属受控差异）
const toolRound = () => fauxAssistantMessage([fauxToolCall("write_probe_file", { path: "xtemp/probe.md", content: "durable-ok" })], { stopReason: "toolUse" });
const doneRound = () => fauxAssistantMessage("已按指令写入。");
const responses = [];
for (let i = 0; i < 10; i++) responses.push(toolRound(), doneRound());
faux.setResponses(responses);
log("响应队列就绪，条数 =", responses.length);

const models = createModels();
models.setProvider(faux.provider);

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
	const before = faux.state.callCount;
	const submission = await conversation.submit({ type: "input", content: "写探针文件", requestId: `req-${label}` }, ctx);
	const settled = await submission.wait(ctx);
	log(`${label} settled 完整结果:`, JSON.stringify(settled));
	log(`${label} 本次消耗流次数 =`, faux.state.callCount - before);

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

// 硬断言：两个会话都必须 done 且探针文件写入
assert.equal(r3.settled.status, "done", "T03 根会话应 done");
assert.equal(r3.probe, "durable-ok", "T03 探针文件应写入");
assert.equal(r4.settled.status, "done", "T04 子会话应 done");
assert.equal(r4.probe, "durable-ok", "T04 探针文件应写入");
log("T03+T04（直连版）全部通过");

await harness.close(ctx);
await rm(dir, { recursive: true, force: true });
