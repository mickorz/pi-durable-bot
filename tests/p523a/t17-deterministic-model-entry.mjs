// P5.3-A 确定性测试：faux 驱动主 Agent 真实发起 run_workflow ToolCall（评审问题2：与真实模型行为测试分离）。
// 验证生产会话（openAgent 装配）→ 模型 ToolCall → 工具调度 → startWorkflowIdempotent → 子 Agent 全链。
// 独立数据库 + 临时工作区；LLM_API=faux（确定性编排），WORKFLOW_ENABLED 仅测试进程开启。
// 运行命令：node tests/p523a/t17-deterministic-model-entry.mjs
const log = (...a) => console.log("[T17]", ...a);

const { mkdtemp, mkdir, writeFile, readFile, rm } = await import("node:fs/promises");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const assert = await import("node:assert/strict");

const dir = await mkdtemp(join(tmpdir(), "t17-det-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, ".opencode", "workflows"), { recursive: true });

process.env.DATA_DIR = join(dir, "data");
process.env.WORKSPACE_ROOT = workspaceRoot;
process.env.LLM_API = "faux";
process.env.WORKFLOW_ENABLED = "1";

const { openAgent } = await import("../../lib/agent.mjs");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

const agent = await openAgent(ctx);
const { harness, root, workflow, fauxHandle } = agent;
assert.ok(fauxHandle?.setResponses, "openAgent 应返回 fauxHandle（faux 剧本编排入口）");
// 确定性剧本：按最后一条用户消息区分主会话（调 run_workflow）与子会话（写产物）
const scriptFactory = (context) => {
	const messages = context.messages ?? [];
	const lastUser = messages.findLastIndex((m) => m.role === "user");
	// user content 可能是字符串或内容块数组（pi-durable 两种形态都存在）
	const toText = (content) => typeof content === "string" ? content : Array.isArray(content) ? content.filter((c) => c?.type === "text").map((c) => c.text).join("") : "";
	const lastUserText = lastUser >= 0 ? toText(messages[lastUser]?.content) : "";
	const replies = messages.slice(lastUser + 1).filter((m) => m.role === "assistant").length;
	if (lastUserText.includes("run_workflow")) {
		if (replies === 0) return fauxAssistantMessage([fauxToolCall("run_workflow", { script: "hello.workflow.js" })], { stopReason: "toolUse" });
		return fauxAssistantMessage("已调用 run_workflow 启动 workflow。");
	}
	// 子 Agent（workflow 派发的执行节点）
	if (replies === 0) return fauxAssistantMessage([fauxToolCall("write_artifact", { path: "hello.md", content: "det-ok" })], { stopReason: "toolUse" });
	return fauxAssistantMessage("子任务完成。");
};
// 通过 openAgent 返回的 models 覆盖 faux 响应（生产装配内的同一 provider 实例）
// 通过 openAgent 返回的 fauxHandle 覆盖生产装配内的 faux 响应（确定性编排）
fauxHandle.setResponses(Array(60).fill(scriptFactory));


// 生产 workflow 脚本
const SCRIPT = `export const meta = { name: "det_hello", description: "确定性入口", phases: [{ title: "write" }] }
phase("write")
const r = await agent("调用 write_artifact 工具写入产物文件 hello.md，内容为 det-ok", { label: "writer" })
return { report: r }
`;
await writeFile(join(workspaceRoot, ".opencode/workflows", "hello.workflow.js"), SCRIPT, "utf8");

// 主会话提交输入：faux 主模型第 1 轮真实发起 run_workflow ToolCall（经 pi-durable 工具调度）
const submission = await root.submit({
	type: "input",
	content: "请调用 run_workflow 工具启动 workflow 脚本 hello.workflow.js",
	requestId: "t17-root-1",
}, ctx);
const settled = await submission.wait(ctx);
log("root settled:", JSON.stringify(settled));
assert.equal(settled.status, "done", "主会话应完成（模型 ToolCall → 工具调度 → 回答）");

// 从主会话 toolResult 提取 runId（run_workflow 的真实返回）
const page = await root.entries({ limit: 20 }, 50, undefined, ctx);
const toolResults = (page.items ?? []).filter((e) => e.kind === "pi.tool-result").map((e) => e.model?.[0]).filter(Boolean);
for (const m of toolResults) log("toolResult:", m.toolName, JSON.stringify(m).slice(0, 400));
const assistantsDump = (page.items ?? []).filter((e) => e.kind === "pi.assistant").map((e) => JSON.stringify(e.model?.[0]?.content ?? e.model?.[0]).slice(0, 260));
for (const a of assistantsDump) log("assistant:", a);
const wfResult = toolResults.find((m) => m.toolName === "run_workflow");
log("run_workflow 工具已调度（content 展示为空是 pi-durable 对 unsafe 工具的结果形态，runId 以派发记录为准）");
assert.ok(wfResult, "主会话应存在 run_workflow 的工具结果（模型 ToolCall 真实发生）");
// 工具已真实调度（toolResult 存在）；runId 从 sqlite 派发记录反查（工具 content 空的问题单独排查）
const { DatabaseSync } = await import("node:sqlite");
const dbPath = process.env.DATA_DIR ? join(process.env.DATA_DIR, "agent.sqlite").split("/").join("\\") : "";
log("查库:", dbPath);
let runId = null;
try {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	const rows = db.prepare("SELECT record FROM tasks WHERE kind = 'app.workflow.step'").all();
	db.close();
	for (const r of rows) {
		const dk = JSON.parse(r.record)?.input?.dispatchKey;
		if (typeof dk === "string" && dk.startsWith("run-")) { runId = dk.split(":")[0]; break; }
	}
} catch (e) { log("查库失败:", e.message); }
assert.ok(runId, "派发记录应含 runId（workflow 真实启动）");
log("确定性链路 runId =", runId);

// 轮询 run 终态 + 产物校验
const deadline = Date.now() + 120000;
let status = null;
while (Date.now() < deadline) {
	const stored = await workflow.persistence.getRun(runId);
	status = stored?.status;
	if (status === "completed" || status === "failed") break;
	await new Promise((r) => setTimeout(r, 500));
}
log("run 终态 =", status);
assert.equal(status, "completed", "确定性链路的 run 应 completed");

async function findFiles(base, name, out = []) {
	let entries;
	try { entries = await (await import("node:fs/promises")).readdir(base, { withFileTypes: true }); } catch { return out; }
	for (const e of entries) {
		const p = join(base, e.name);
		if (e.isDirectory()) await findFiles(p, name, out);
		else if (e.name === name) out.push(p);
	}
	return out;
}
const artifacts = await findFiles(join(workspaceRoot, "xtemp", "runs", runId), "hello.md");
assert.equal(artifacts.length, 1, "子 Agent 产物应恰好一份（实例隔离目录）");
assert.equal(await readFile(artifacts[0], "utf8"), "det-ok", "产物应为子 Agent 真实写入");
log("产物:", artifacts[0]);

await harness.close(ctx);
log("T17 通过：faux 驱动主 Agent 真实发起 run_workflow ToolCall——生产会话/工具调度/子任务全链确定性闭环");
await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
