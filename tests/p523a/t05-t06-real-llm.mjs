// P5.2.3-A 专项 T05/T06：真实 LLM 根会话 vs 子会话工具调用
// 独立 SQLite 数据库 + 临时工作区；模型走 DashScope OpenAI 兼容端点（qwen-plus）。
// 密钥从环境变量 DASHSCOPE_API_KEY 读取（不打印）；未设置则跳过（退出 0）。
// 运行命令：node tests/p523a/t05-t06-real-llm.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const log = (...a) => console.log("[T0506]", ...a);

const apiKey = process.env.DASHSCOPE_API_KEY;
if (!apiKey) {
	console.log("[T0506] DASHSCOPE_API_KEY 未设置，跳过 T05/T06 真实模型测试");
	process.exit(0);
}

const BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
const MODEL_ID = process.env.T0506_MODEL || "qwen-plus";

const dir = await mkdtemp(join(tmpdir(), "t0506-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });

// 共享工具定义（T05/T06 完全一致）
const toolRuns = [];
const writeTool = defineTool({
	name: "write_probe_file",
	description: "把指定内容写入指定路径的探针文件。必须通过本工具完成写入，不要只口头描述。",
	parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
	replay: "safe",
	execute: async (args) => {
		const full = join(workspaceRoot, args.path);
		await mkdir(dirname(full), { recursive: true });
		const { writeFile } = await import("node:fs/promises");
		await writeFile(full, args.content, "utf8");
		toolRuns.push(args.path);
		log("工具真实执行:", args.path, "content =", args.content);
		return { content: [{ type: "text", text: "已写入 " + args.path }] };
	},
});
const ProbeExtension = defineExtension({ name: "t0506-tools", tools: [writeTool] });

// DashScope OpenAI 兼容 provider
const api = (await import("@earendil-works/pi-ai/api/openai-completions.lazy")).openAICompletionsApi();
const model = {
	id: MODEL_ID,
	name: MODEL_ID,
	api: "openai-completions",
	provider: "dashscope",
	baseUrl: BASE_URL,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
	compat: { supportsStore: false, supportsDeveloperRole: false },
};
const provider = createProvider({
	id: "dashscope",
	name: "DashScope",
	baseUrl: BASE_URL,
	auth: { apiKey: { name: "DashScope", resolve: async () => ({ auth: { apiKey } }) } },
	models: [model],
	api: api,
});
const models = createModels();
models.setProvider(provider);

const storage = await openNodeSqliteStorage(join(dir, "t.sqlite"));
const registry = createRegistry();
registry.install(ProbeExtension);
const harness = await Harness.open(storage, {
	models, registry,
	env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? workspaceRoot }),
}, ctx);

const SHARED_AGENT = {
	model: { provider: "dashscope", modelId: MODEL_ID },
	thinkingLevel: null,
	extensions: [ProbeExtension],
	instructions: "执行任务时必须调用提供的工具完成实际写入，完成后简要汇报。",
	maxTurns: 10,
};

async function runCase(label, conversation) {
	log(`===== ${label} 开始（模型 ${MODEL_ID}）=====`);
	const submission = await conversation.submit({ type: "input", content: "请调用 write_probe_file 工具，把 xtemp/probe.md 文件写入，内容为 hello-real", requestId: `req-${label}` }, ctx);
	const settled = await submission.wait(ctx);
	log(`${label} settled:`, JSON.stringify(settled));
	const page = await conversation.entries({ limit: 30 }, 100, undefined, ctx);
	const kinds = (page.items ?? []).map((e) => e.kind).reverse();
	log(`${label} entries 顺序:`, kinds.join(" -> "));
	const probe = await readFile(join(workspaceRoot, "xtemp/probe.md"), "utf8").catch(() => null);
	log(`${label} 探针文件内容 =`, probe === null ? "(未写入)" : probe);
	return { settled, probe, kinds };
}

// T05: 根会话
const root = await harness.root(ctx, { agent: SHARED_AGENT });
const r5 = await runCase("T05-root", root);

// T06: 子会话（删除根会话可能写过的探针文件，保证 T06 独立验证）
const { unlink } = await import("node:fs/promises");
await unlink(join(workspaceRoot, "xtemp/probe.md")).catch(() => { });
const child = await harness.createConversation({ ownership: { kind: "conversation" }, agent: SHARED_AGENT }, ctx);
const r6 = await runCase("T06-child", child);

// 硬断言
assert.equal(r5.settled.status, "done", "T05 根会话应 done: " + JSON.stringify(r5.settled));
assert.equal(r5.probe, "hello-real", "T05 探针文件应由真实工具写入");
assert.ok(r5.kinds.includes("pi.tool-result"), "T05 应有工具结果条目");
assert.equal(r6.settled.status, "done", "T06 子会话应 done: " + JSON.stringify(r6.settled));
assert.equal(r6.probe, "hello-real", "T06 探针文件应由真实工具写入");
assert.ok(r6.kinds.includes("pi.tool-result"), "T06 应有工具结果条目");
log("工具执行记录:", JSON.stringify(toolRuns));
log("T05+T06 通过：真实 LLM 根/子会话工具调用行为一致");

await harness.close(ctx);
await rm(dir, { recursive: true, force: true });
