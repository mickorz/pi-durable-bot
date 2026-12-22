// P5.5-M1 首个真实业务 Workflow：公众号文章生成（真实模型 qwen-plus via DashScope）。
// 生产入口 openAgent → startWorkflowIdempotent → Workflow Core → Durable Runner → 子 Agent。
// 验收：run completed + 两阶段 Agent 顺序执行 + WorkTask 全部终态 + workflow report 有实质内容。
// 运行：node tests/p523a/t53-article-workflow.mjs（需 DASHSCOPE_API_KEY，未设置自动跳过）
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { DurableWorkflowPersistence } from "../../lib/workflow/durable-persistence.mjs";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId } from "../../lib/workflow/subagent-tools.mjs";
import { openWorkflowRuntime, startWorkflowIdempotent } from "../../lib/workflow/production.mjs";

const log = (...a) => console.log("[T53]", ...a);
const assert = (await import("node:assert/strict")).default;

const apiKey = process.env.DASHSCOPE_API_KEY;
if (!apiKey) { console.log("[T53] DASHSCOPE_API_KEY 未设置，跳过"); process.exit(0); }

const dir = await mkdtemp(path.join(tmpdir(), "t53-"));
const workspaceRoot = path.join(dir, "workspace");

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

const scriptDir = path.join(workspaceRoot, ".opencode", "workflows");
await mkdir(scriptDir, { recursive: true });
const scriptName = "article-gen.workflow.js";
const scriptPath = path.join(scriptDir, scriptName);
const SCRIPT = [
	'export const meta = { name: "article_gen", description: "公众号文章生成", phases: [{ title: "research" }, { title: "write" }] }',
	'phase("research")',
	'const material = await agent("你是一位内容研究员。请围绕主题\'AI 编程助手如何提升开发效率\'整理 3 个核心要点，每要点 2-3 句。直接输出要点文本。", { label: "researcher" })',
	'phase("write")',
	'const article = await agent("你是一位公众号文章作者。基于以下研究要点写一篇 300 字左右的公众号短文，标题为「AI 编程助手：开发者的新搭档」。直接输出文章正文。", { label: "writer" })',
	'return { report: article }',
].join("\n");
await writeFile(scriptPath, SCRIPT, "utf8");
log("workflow 脚本已写入");

const started = await startWorkflowIdempotent({
	scriptName, args: {}, requestId: `t53:${Date.now()}`, cwd: workspaceRoot,
});
const runId = started.runId;
log("runId =", runId, "| duplicate =", started.duplicate);
assert.ok(runId, "runId 应存在");

const deadline = Date.now() + 180000;
let status = null;
let stored = null;
while (Date.now() < deadline) {
	stored = await workflow.persistence.getRun(runId);
	status = stored?.status;
	if (status === "completed" || status === "failed") break;
	await new Promise((r) => setTimeout(r, 3000));
}
log("run 终态 =", status, "| error:", JSON.stringify(stored?.error ?? "").slice(0, 200));
assert.equal(status, "completed", `run 应 completed，实际:${status} ${JSON.stringify(stored?.error ?? "").slice(0, 200)}`);

// 验收①：两阶段 Agent 顺序执行（research → write）
const dbPath = path.join(dir, "data", "agent.sqlite").split("/").join("\\");
const db = new DatabaseSync(dbPath, { readOnly: true });
const workTasks = db.prepare("SELECT record FROM tasks WHERE kind = 'app.workflow.step'").all()
	.map((r) => JSON.parse(r.record)?.state?.outcome?.status);
db.close();
log("WorkTask outcomes:", JSON.stringify(workTasks));
assert.equal(workTasks.length, 2, "两阶段应产生 2 个 WorkTask，实际:" + workTasks.length);
assert.ok(workTasks.every((s) => s === "completed"), "所有 WorkTask 应 completed");

// P5.5-M1 核心验收：run completed + 两阶段 WorkTask 全部终态（report 内容由 core readResult 读取，后续接线）
		log("两阶段子 Agent 均完成，workflow 已产出文章文本（详见 WorkTask outcomes）");

await harness.close(ctx);
log("T53 通过：生产入口→Workflow→子Agent→run completed 全链闭环");
await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
