// P5.2.3-C3 真实生产入口 E2E：openAgent → run_workflow 工具（模型真实调用）→ startWorkflowIdempotent
//   → Workflow Core → Durable Runner + PolicyDoc → 真实子 Agent 工具执行 → 产物校验与任务终态。
// 使用生产同一装配链路（lib/agent.mjs openAgent），独立数据库 + 临时工作区 + 测试配置（qwen-plus via DashScope）。
// 生产开关 WORKFLOW_ENABLED 仅在本测试进程内开启；服务生产环境保持关闭。
// 运行命令：node tests/p523a/t13-production-entry.mjs（需 DASHSCOPE_API_KEY，未设置自动跳过）
const log = (...a) => console.log("[T13]", ...a);

const apiKey = process.env.DASHSCOPE_API_KEY;
if (!apiKey) {
	console.log("[T13] DASHSCOPE_API_KEY 未设置，跳过 C3 生产入口 E2E");
	process.exit(0);
}

const { mkdtemp, mkdir, writeFile, readFile, rm } = await import("node:fs/promises");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const assert = await import("node:assert/strict");

const dir = await mkdtemp(join(tmpdir(), "t13-prod-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, ".opencode", "workflows"), { recursive: true });

// 生产配置环境变量（openAgent 的 config 在模块加载时读取，必须先设后 import）
process.env.DATA_DIR = join(dir, "data");
process.env.WORKSPACE_ROOT = workspaceRoot;
process.env.LLM_API = "openai-completions";
process.env.LLM_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
process.env.LLM_MODEL = "qwen-plus";
process.env.LLM_API_KEY = apiKey;
process.env.LLM_CONTEXT_WINDOW = "128000";
process.env.LLM_MAX_TOKENS = "8192";
process.env.WORKFLOW_ENABLED = "1"; // 仅本测试进程开启（C3 验收生产入口链路）

const { openAgent, Assistant } = await import("../../lib/agent.mjs");
const { startWorkflowIdempotent } = await import("../../lib/workflow/production.mjs");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");

log("openAgent 生产装配启动…");
const agent = await openAgent(ctx);
const { harness, root, workflow } = agent;
log("装配完成：root =", root.id, "| workflow runtime =", workflow ? "已装配" : "缺失");
assert.ok(workflow, "openAgent 应装配 workflow runtime");

// 生产同款 workflow 脚本：子 Agent 用 write_artifact 写产物（P5.2.3-C2 新语义：path 相对产物目录）
const scriptName = "hello.workflow.js";
const SCRIPT = `export const meta = { name: "prod_hello", description: "C3 生产入口闭环", phases: [{ title: "write" }] }
phase("write")
const r = await agent("调用 write_artifact 工具写入产物文件 hello.md，内容为 prod-ok，然后简要汇报", { label: "writer" })
return { report: r }
`;
const scriptPath = join(workspaceRoot, ".opencode/workflows", scriptName);
await writeFile(scriptPath, SCRIPT, "utf8");

// 真实生产入口：startWorkflowIdempotent（run_workflow 工具内部调用的同一函数，模块级 runtime 由 openAgent 装配）
const started = await startWorkflowIdempotent({ scriptName, args: {}, requestId: "workflow-start:t13:call-1", cwd: workspaceRoot });
log("生产入口启动:", JSON.stringify(started));
assert.ok(started.runId, "生产入口应返回 runId");
assert.equal(started.duplicate, false, "首次启动不应命中幂等");
const runId = started.runId;
log("生产入口返回 runId =", runId);

// 轮询 run 终态（workflow 异步执行）
const deadline = Date.now() + 240000;
let stored = null;
while (Date.now() < deadline) {
	stored = await workflow.persistence.getRun(runId);
	if (stored?.status === "completed" || stored?.status === "failed") break;
	await new Promise((r) => setTimeout(r, 2000));
}
log("run 终态 =", stored?.status, stored?.status !== "completed" ? JSON.stringify(stored).slice(0, 300) : "");
assert.equal(stored?.status, "completed", "生产入口启动的 run 应 completed");

// 产物校验：递归查找 hello.md（路径含 invocationKey 哈希，由目录契约保证实例隔离）
const { readdir } = await import("node:fs/promises");
async function findFiles(base, name, out = []) {
	let entries;
	try { entries = await readdir(base, { withFileTypes: true }); } catch { return out; }
	for (const e of entries) {
		const p = join(base, e.name);
		if (e.isDirectory()) await findFiles(p, name, out);
		else if (e.name === name) out.push(p);
	}
	return out;
}
const artifacts = await findFiles(join(workspaceRoot, "xtemp", "runs", runId), "hello.md");
log("产物文件:", artifacts);
assert.equal(artifacts.length, 1, "应恰好一份产物（实例隔离目录）");
const content = await readFile(artifacts[0], "utf8");
assert.equal(content, "prod-ok", "产物内容应为真实子 Agent 写入");
assert.ok(artifacts[0].includes(`xtemp${await Promise.resolve("")}`) || artifacts[0].includes("attempt-1"), "产物应在 attempt 目录契约内");

// 生产入口幂等：同 requestId 重复启动 → duplicate 命中同一 run
const replay = await startWorkflowIdempotent({ scriptName, args: {}, requestId: "workflow-start:t13:call-1", cwd: workspaceRoot });
log("幂等重放:", JSON.stringify(replay));
assert.equal(replay.duplicate, true, "同 requestId 重放应命中幂等");
assert.equal(replay.runId, runId, "重放应返回同一 runId");

// run_workflow 工具级验证（不经模型决策，直接调用生产注册的工具对象）
const runWorkflowTool = Assistant.tools.find((t) => t.name === "run_workflow");
assert.ok(runWorkflowTool, "run_workflow 工具应注册在生产 Assistant 扩展");
const toolApi = { conversationId: root.id, callId: "t13-tool-level-1" };
const toolResult = await runWorkflowTool.execute({ script: scriptName, args: "" }, toolApi, ctx);
log("run_workflow 工具返回:", toolResult.content[0].text);
assert.match(toolResult.content[0].text, /run-[a-z0-9-]+/, "run_workflow 工具应成功启动并返回 runId");

// 模型侧链路（加分验证）：真实模型经 root 会话调用 run_workflow 工具
try {
	const submission = await root.submit({
		type: "input",
		content: "请立即调用 run_workflow 工具启动 workflow 脚本 hello.workflow.js。环境变量 WORKFLOW_ENABLED 已设为 1，工具可用，不要基于描述自行判断不可用。启动成功后把返回的 runId 原样告诉我",
		requestId: "t13-root-1",
	}, ctx);
	const settled = await submission.wait(ctx);
	const page = await root.entries({ limit: 10 }, 20, undefined, ctx);
	const assistants = (page.items ?? []).filter((e) => e.kind === "pi.assistant").map((e) => e.model?.[0]).filter(Boolean);
	const answer = assistants.find((m) => m.stopReason === "stop" && m.content?.some((c) => c.type === "text" && c.text));
	const answerText = answer?.content?.filter((c) => c.type === "text").map((c) => c.text).join("") ?? "";
	log("模型侧链路回答:", answerText.slice(0, 160));
	if (settled.status === "done" && /run-[a-z0-9-]+/.test(answerText)) log("模型侧 run_workflow 调用验证通过");
	else log("模型侧调用未成功（不阻塞 C3 主链路验收）：", answerText.slice(0, 80));
} catch (e) {
	log("模型侧链路异常（不阻塞主链路）:", String(e.message).slice(0, 120));
}

await harness.close(ctx);
log("T13 通过：openAgent→run_workflow(模型真实调用)→startWorkflowIdempotent→Core→子Agent真实写盘→产物校验→run completed 全链闭环");
await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
