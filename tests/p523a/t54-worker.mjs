// P5.5-M3 强杀恢复 子进程（真实 SIGKILL 版）：
// start 阶段：openAgent 装配 → run_workflow 启动 → 外部 SIGKILL 强杀（真实进程终止）
// resume 阶段：重启 openAgent（原 SQLite/工作区）→ recoverWorkflowRuns 自动恢复 → 产物交付
// 用法：node tests/p523a/t54-worker.mjs <start|resume> <dir> [runId]
import { mkdtemp, mkdir, writeFile, readFile, readdir, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId } from "../../lib/workflow/subagent-tools.mjs";
import { openWorkflowRuntime, startWorkflowIdempotent, recoverWorkflowRuns } from "../../lib/workflow/production.mjs";

const phase = process.argv[2];
const dir = process.argv[3];
const log = async (...a) => {
	console.log("[T54:" + phase + "]", ...a);
	await appendFile(path.join(dir, "worker.log"), a.map(String).join(" ") + "\n").catch(() => { });
};

const apiKey = process.env.DASHSCOPE_API_KEY;
if (!apiKey) { console.log("[T54] DASHSCOPE_API_KEY 未设置，跳过"); process.exit(0); }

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

const scriptName = "article-gen.workflow.js";
const SCRIPT = [
	'export const meta = { name: "article_gen_t54", description: "强杀恢复文章生成", phases: [{ title: "research" }, { title: "write" }] }',
	'phase("research")',
	'const research = await agent("你是一位内容研究员。请围绕主题\'AI 编程助手如何提升开发效率\'整理 3 个核心要点，每要点 2-3 句。直接输出要点文本。", { label: "researcher" })',
	'phase("write")',
	'const article = await agent("基于以上研究要点，写一篇 300 字左右的公众号短文，标题为「AI 编程助手：开发者的新搭档」。调用 write_artifact 工具将文章保存为 article.md。", { label: "writer" })',
	'return { report: article }',
].join("\n");
const scriptPath = path.join(scriptDir, scriptName);
await writeFile(scriptPath, SCRIPT, "utf8");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (phase === "start") {
	const started = await startWorkflowIdempotent({
		scriptName, args: {}, requestId: `t54:${Date.now()}`, cwd: workspaceRoot,
	});
	const runId = started.runId;
	await log("T54RUNID:" + runId);
	await log("真实模型 Workflow 已启动，等待外部 SIGKILL 强杀");
	// 永久挂起等待 SIGKILL——不主动退出
	await new Promise(() => { });
}

if (phase === "resume") {
	const runId = process.argv[4];
	await log("恢复开始，runId =", runId);
	// 诊断：恢复前 tasks 表快照
	const postRec = await workflow.persistence.getRun(runId);
	await log("恢复后 manifest status =", postRec?.status, "pid =", postRec?.pid, "ownership =", JSON.stringify(postRec?.ownership));
	// 轮询 run 终态
	const deadline = Date.now() + 180000;
	let status = null;
	while (Date.now() < deadline) {
		const stored = await workflow.persistence.getRun(runId);
		status = stored?.status;
		if (status === "completed" || status === "failed") break;
		await sleep(3000);
	}
	// 搜索 article.md
	async function findMd(base, out = []) {
		let es;
		try { es = await readdir(base, { withFileTypes: true }); } catch { return out; }
		for (const e of es) {
			const p = path.join(base, e.name);
			if (e.isDirectory()) await findMd(p, out);
			else if (e.name === "article.md") out.push(p);
		}
		return out;
	}
	const artifacts = await findMd(workspaceRoot);
	const articleContent = artifacts.length >= 1 ? await readFile(artifacts[0], "utf8").catch(() => "") : "";
	// WorkTask outcomes
	const { DatabaseSync } = await import("node:sqlite");
	const dbPath = path.join(dir, "data", "agent.sqlite").split("/").join("\\");
	let workTaskOutcomes = [];
	try {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		workTaskOutcomes = db.prepare("SELECT record FROM tasks WHERE kind = 'app.workflow.step'").all()
			.map((r) => JSON.parse(r.record)?.state?.outcome?.status);
		db.close();
	} catch { }
	if (status !== "completed") {
		const { DatabaseSync: DB2 } = await import("node:sqlite");
	const diagDb = new DB2(path.join(dir, "data", "agent.sqlite").split("/").join("\\"), { readOnly: true });
		const after = diagDb.prepare("SELECT kind, status, attempts FROM tasks ORDER BY id").all();
		diagDb.close();
		await log("超时诊断 tasks =", JSON.stringify(after));
	}
	await log("run 终态 =", status, "| WorkTask outcomes =", JSON.stringify(workTaskOutcomes), "| 产物 =", articleContent.slice(0, 60));
	console.log("T54RESULT:" + JSON.stringify({ status, workTaskOutcomes, articleContent: articleContent.slice(0, 100), runId }));
	await harness.close(ctx);
	process.exit(0);
}
