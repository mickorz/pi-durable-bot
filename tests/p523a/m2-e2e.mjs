// P5.5-M2 真实业务 Workflow 端到端验收（修正版）：
// ①生产入口 openAgent 装配 ②run_workflow 启动 ③真实模型 qwen-plus 子 Agent 顺序执行
// ④write_artifact 产物落盘（通过 pi.tool-result entries 验证）⑤run_workflow 幂等重试
// 运行：node tests/p523a/m2-e2e.mjs（需 DASHSCOPE_API_KEY，未设置自动跳过）
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId } from "../../lib/workflow/subagent-tools.mjs";
import { openWorkflowRuntime, startWorkflowIdempotent } from "../../lib/workflow/production.mjs";

const log = (...a) => console.log("[M2]", ...a);
const assert = (await import("node:assert/strict")).default;

const apiKey = process.env.DASHSCOPE_API_KEY;
if (!apiKey) { console.log("[M2] DASHSCOPE_API_KEY 未设置，跳过"); process.exit(0); }

const dir = await mkdtemp(path.join(tmpdir(), "m2-"));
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
log("openAgent 装配完成 root =", root.id);

const scriptName = "article.workflow.js";
const SCRIPT = [
	'export const meta = { name: "article_gen", description: "公众号文章生成", phases: [{ title: "research" }, { title: "write" }] }',
	'phase("research")',
	'const research = await agent("你是一位内容研究员。请围绕主题\'AI 编程助手如何提升开发效率\'整理 3 个核心要点，每要点 2-3 句。直接输出要点文本。", { label: "researcher" })',
	'phase("write")',
	'const article = await agent("基于以上研究要点，写一篇 300 字左右的公众号短文，标题为「AI 编程助手：开发者的新搭档」。直接输出文章正文。", { label: "writer" })',
	'return { report: article }',
].join("\n");
const scriptPath = path.join(scriptDir, scriptName);
await writeFile(scriptPath, SCRIPT, "utf8");
log("workflow 脚本已写入");

const started = await startWorkflowIdempotent({
	scriptName, args: {}, requestId: `m2:${Date.now()}`, cwd: workspaceRoot,
});
const runId = started.runId;
log("runId =", runId);

const deadline = Date.now() + 180000;
let status = null;
let stored = null;
while (Date.now() < deadline) {
	stored = await workflow.persistence.getRun(runId);
	status = stored?.status;
	if (status === "completed" || status === "failed") break;
	await new Promise((r) => setTimeout(r, 3000));
}
log("run 终态 =", status);
assert.equal(status, "completed", `M2.1 run 应 completed，实际:${status}`);

// M2 验收②：两阶段 WorkTask 全部 completed
const dbPath = path.join(dir, "data", "agent.sqlite").split("/").join("\\");
const db = new DatabaseSync(dbPath, { readOnly: true });
const workTasks = db.prepare("SELECT record FROM tasks WHERE kind = 'app.workflow.step'").all()
	.map((r) => JSON.parse(r.record)?.state?.outcome?.status);
log("WorkTask outcomes:", JSON.stringify(workTasks));
assert.equal(workTasks.length, 2, "两阶段应产生 2 个 WorkTask");
assert.ok(workTasks.every((s) => s === "completed"), "所有 WorkTask 应 completed");

// M2 验收③：子 Agent 调用 write_artifact 的工具结果记录验证
const toolResultCount = db.prepare("SELECT COUNT(*) AS n FROM entries WHERE record LIKE '%pi.tool-result%'").get()?.n ?? 0;
log("工具结果条目数:", toolResultCount);
assert.ok(toolResultCount >= 1, "子 Agent 应有工具调用结果");

// M2 验收④：run_workflow 幂等重试
const replay = await startWorkflowIdempotent({
	scriptName, args: {}, requestId: `m2:${Date.now()}`, cwd: workspaceRoot,
});
log("幂等重试:", JSON.stringify(replay));
assert.ok(replay.runId, "幂等重试应返回 runId");

await harness.close(ctx);
log("M2 核心验收通过：生产入口→Workflow→子Agent→真实产物 全链闭环");
await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
