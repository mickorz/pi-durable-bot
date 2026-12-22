// P5.6-Step2 聊天入口验收：主 Agent（qwen-plus）自然语言调用 run_workflow → workflow_status → workflow_cancel 工具链。
// 验证：①自然语言发起返回 runId ②workflow_status 返回状态 ③workflow_cancel 取消后 run 不再继续执行。
// 运行：node tests/p523a/t55-chat-entry.mjs（需 DASHSCOPE_API_KEY，未设置自动跳过）
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";

const log = (...a) => console.log("[T55]", ...a);
const assert = (await import("node:assert/strict")).default;

const apiKey = process.env.DASHSCOPE_API_KEY;
if (!apiKey) { console.log("[T55] DASHSCOPE_API_KEY 未设置，跳过"); process.exit(0); }

const dir = await mkdtemp(path.join(tmpdir(), "t55-"));
const workspaceRoot = path.join(dir, "workspace");
const scriptDir = path.join(workspaceRoot, ".opencode", "workflows");
await mkdir(scriptDir, { recursive: true });

process.env.DATA_DIR = path.join(dir, "data");
process.env.WORKSPACE_ROOT = workspaceRoot;
process.env.LLM_API = "openai-completions";
process.env.LLM_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
process.env.LLM_MODEL = "qwen-plus";
process.env.LLM_API_KEY = apiKey;
process.env.LLM_CONTEXT_WINDOW = "128000";
process.env.LLM_MAX_TOKENS = "8192";
process.env.WORKFLOW_ENABLED = "1";

const { openAgent } = await import("../../lib/agent.mjs");
const agent = await openAgent(ctx);
const { harness, root, workflow } = agent;
harness.resume();
log("openAgent 装配完成 root =", root.id);

// 预置慢速 Workflow 脚本（研究阶段 sleep 模拟长任务，供取消验证）
const scriptName = "slow-article.workflow.js";
const SCRIPT = [
	'export const meta = { name: "slow_article", description: "慢速文章生成（取消验证）", phases: [{ title: "research" }, { title: "outline" }, { title: "write" }] }',
	'phase("research")',
	'const research = await agent("围绕主题\'AI 编程助手如何提升开发效率\'整理 3 个核心要点，每要点 2-3 句。直接输出要点文本。", { label: "researcher" })',
	'phase("outline")',
	'const outline = await agent("基于研究要点拟 5 个章节标题，直接输出列表。", { label: "outliner" })',
	'phase("write")',
	'const article = await agent("基于以上大纲写一篇 500 字短文，标题为「AI 编程助手：开发者的新搭档」。调用 write_artifact 工具将文章保存为 article.md。", { label: "writer" })',
	'return { report: article }',
].join("\n");
await writeFile(path.join(scriptDir, scriptName), SCRIPT, "utf8");

// 自然语言聊天：生产同路径 conversation.submit → submission.wait → observe 增量读 assistant 回复
let lastSeenEntryId = 0;
async function chat(text) {
	const conversation = await harness.conversation(root.id, ctx);
	const submission = await conversation.submit(
		{ type: "input", content: text, requestId: `t55:${Date.now()}:${Math.random().toString(36).slice(2, 8)}` },
		ctx,
	);
	await submission.wait(ctx);
	const view = await harness.observeConversation(root.id, { advance: () => { }, end: () => { } }, ctx);
	const entries = view?.value?.entries ?? [];
	let replyText = "";
	for (const e of entries) {
		if (e?.kind !== "pi.assistant" || Number(e.id) <= lastSeenEntryId) continue;
		for (const m of e.model ?? []) {
			if (m?.role !== "assistant") continue;
			const content = Array.isArray(m.content) ? m.content : [];
			replyText += content.filter((c) => c.type === "text").map((c) => c.text).join("");
		}
		lastSeenEntryId = Math.max(lastSeenEntryId, Number(e.id));
	}
	view?.detach?.();
	return replyText;
}

log("①自然语言发起 Workflow");
const r1 = await chat(`请启动 ${scriptName} 工作流，参数为空，并把返回的 runId 告诉我`);
const r1Text = typeof r1 === "string" ? r1 : JSON.stringify(r1);
log("完整回复:", r1Text.slice(0, 500));
const runIdMatch = r1Text.match(/run-[a-z0-9-]+/);
assert.ok(runIdMatch, `自然语言发起应返回 runId，回复:${r1Text.slice(0, 300)}`);
const runId = runIdMatch[0];
log("runId =", runId);

log("②workflow_status 查询");
const r2 = await chat(`查询工作流 ${runId} 的状态`);
const r2Text = typeof r2 === "string" ? r2 : JSON.stringify(r2);
assert.ok(r2Text.includes(runId) || r2Text.includes("running") || r2Text.includes("状态"), `状态查询应返回 run 信息:${r2Text.slice(0, 200)}`);

// 硬断言：workflow_status 工具的实际 output（不依赖模型转述）
{
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(path.join(dir, "data", "agent.sqlite").split("/").join("\\"), { readOnly: true });
	const toolRows = db.prepare("SELECT record FROM entries WHERE record LIKE '%workflow_status%' ORDER BY id DESC LIMIT 5").all();
	db.close();
	const statusToolResult = toolRows.map((r) => JSON.parse(r.record))
		.find((rec) => rec?.model?.[0]?.toolName === "workflow_status");
	assert.ok(statusToolResult, "应存在 workflow_status 工具结果 entry");
	const outText = (statusToolResult.model[0].content ?? [])
		.filter((c) => c.type === "text").map((c) => c.text).join("");
	assert.ok(outText.includes(runId), `workflow_status 工具输出应含 runId，实际:${outText.slice(0, 150)}`);
	assert.ok(/状态[:：]\s*\S/.test(outText), `workflow_status 工具输出应含状态字段，实际:${outText.slice(0, 150)}`);
	log("workflow_status 工具输出:", outText.slice(0, 150));
}

log("③workflow_cancel 取消");
const r3 = await chat(`取消工作流 ${runId}`);
const r3Text = typeof r3 === "string" ? r3 : JSON.stringify(r3);
log("取消回复:", r3Text.slice(0, 200));
// 取消后 run 终态 = cancelled（轮询确认；用 openAgent 装配的 workflow.persistence）
let status = null;
for (let i = 0; i < 20; i++) {
	const stored = await workflow.persistence.getRun(runId);
	status = stored?.status;
	if (status === "cancelled" || status === "completed" || status === "failed") break;
	await new Promise((r) => setTimeout(r, 2000));
}
log("取消后终态 =", status);
assert.equal(status, "cancelled", `取消后 run 应 cancelled，实际:${status}`);

await harness.close(ctx);
log("T55 通过：自然语言发起 → runId 返回 → 状态查询 → 取消生效");
await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
