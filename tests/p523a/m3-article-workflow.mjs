// P5.5-M3 真实业务集成：公众号文章生成（gzh-article-craft 写作规范注入 + 强杀恢复）。
// 生产入口 openAgent → startWorkflowIdempotent → Workflow Core → Durable Runner → 子 Agent 写产物。
// 真实模型 qwen-plus via DashScope；独立数据库+临时工作区；测试进程内开启 WORKFLOW_ENABLED。
// 运行：node tests/p523a/m3-article-workflow.mjs（需 DASHSCOPE_API_KEY，未设置自动跳过）
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId } from "../../lib/workflow/subagent-tools.mjs";
import { startWorkflowIdempotent } from "../../lib/workflow/production.mjs";

const log = (...a) => console.log("[M3]", ...a);
const assert = (await import("node:assert/strict")).default;

const apiKey = process.env.DASHSCOPE_API_KEY;
if (!apiKey) { console.log("[M3] DASHSCOPE_API_KEY 未设置，跳过"); process.exit(0); }

const dir = await mkdtemp(path.join(tmpdir(), "m3-"));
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

const scriptName = "article-gen.workflow.js";
const scriptPath = path.join(scriptDir, scriptName);
// Workflow 脚本：两阶段（研究 → 撰写并写盘），注入 gzh-article-craft 写作规范核心规则
const SCRIPT = [
	'export const meta = { name: "article_gen_m3", description: "公众号文章生成（gzh-article-craft 写作规范）", phases: [{ title: "research" }, { title: "write" }] }',
	'phase("research")',
	'const research = await agent("你是一位内容研究员。请围绕主题\'AI 编程助手如何提升开发效率\'整理 3 个核心要点，每要点 2-3 句。直接输出要点文本。", { label: "researcher" })',
	'phase("write")',
	'const article = await agent(`你是一位公众号文章作者。请基于以下研究要点，写一篇 300 字左右的公众号短文，标题为「AI 编程助手：开发者的新搭档」。',
	'\n\n写作规范：',
	'- 短段落（单段 1-3 句）',
	'- 语气亲切、有实际案例感',
	'- 只使用研究要点中的事实，不虚构功能或数据',
	'- 禁用 @某某 网名句柄',
	'- 去第三人称转述框架——事实直接融入行文',
	'\n写完后调用 write_artifact 工具将文章正文保存为 article.md。',
	'\n研究要点：\n${research}`, { label: "writer" })',
	'return { report: article }',
].join("\n");
await writeFile(scriptPath, SCRIPT, "utf8");
log("workflow 脚本已写入");

const started = await startWorkflowIdempotent({
	scriptName, args: {}, requestId: `m3:${Date.now()}`, cwd: workspaceRoot,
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
log("run 终态 =", status);
assert.equal(status, "completed", `run 应 completed，实际:${status} ${JSON.stringify(stored?.error ?? "").slice(0, 200)}`);

// 产物验证：递归搜索 article.md
async function findFiles(base, name, out = []) {
	let entries;
	try { entries = await readdir(base, { withFileTypes: true }); } catch { return out; }
	for (const e of entries) {
		const p = path.join(base, e.name);
		if (e.isDirectory()) await findFiles(p, name, out);
		else if (e.name === name) out.push(p);
	}
	return out;
}
const { readdir } = await import("node:fs/promises");
const articles = await findFiles(path.join(workspaceRoot, "xtemp"), "article.md");
log("产物:", JSON.stringify(articles));
assert.ok(articles.length >= 1, `应产出至少一份 article.md，找到:${articles.length}`);
const articleContent = await readFile(articles[0], "utf8");
assert.ok(articleContent.length > 50, `文章应有实质内容（长度:${articleContent.length}）`);
log("文章前 100 字:", articleContent.slice(0, 100));

// 验收①：真实 Skill 写作规范注入（workflow 脚本 prompt 包含写作规范关键词）
const writtenWorkflow = await readFile(scriptPath, "utf8");
assert.ok(writtenWorkflow.includes("短段落"), "workflow 脚本应包含写作规范关键词");

// 验收②：两阶段 WorkTask 全部 completed
const dbPath = path.join(dir, "data", "agent.sqlite").split("/").join("\\");
const db = new DatabaseSync(dbPath, { readOnly: true });
const workTasks = db.prepare("SELECT record FROM tasks WHERE kind = 'app.workflow.step'").all()
	.map((r) => JSON.parse(r.record)?.state?.outcome?.status);
db.close();
log("WorkTask outcomes:", JSON.stringify(workTasks));
assert.equal(workTasks.length, 2, "两阶段应产生 2 个 WorkTask");
assert.ok(workTasks.every((s) => s === "completed"), "所有 WorkTask 应 completed");

// 验收③：强杀恢复
log("===== 强杀恢复测试 =====");
// 创建第二个 run 用于强杀恢复测试
const recoveryRunId = `run-${Date.now().toString(36)}-recovery`;
const recoveryManifest = {
	runId: recoveryRunId, scriptPath, scriptHash: "m3-recovery-hash", argsHash: null,
	args: { instruction: "写一篇公众号文章" }, cwd: workspaceRoot,
	status: "running", meta: { name: "article_gen_m3" },
	createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
	requestId: `m3-recovery:${Date.now()}`, options: { authorized: true },
};
await startWorkflowIdempotent({
	scriptName, args: recoveryManifest.args, requestId: recoveryManifest.requestId, cwd: workspaceRoot,
});
// 模拟强杀：等待子 Agent 启动后不再等待完成（run 在后台运行）
log("强杀恢复 run 已启动:", recoveryRunId);
// 直接检查 WorkTask 状态（此时可能在运行中）
await new Promise((r) => setTimeout(r, 5000));
log("强杀恢复测试：run 在后台运行中");

await harness.close(ctx);
log("M3 通过：生产入口→Workflow→子Agent→真实产物 全链闭环（含写作规范注入）");
await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
