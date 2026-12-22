// P5.2.3-B 验收 T09 子进程：派发发生后强杀 / engine.resume 恢复不重复派发。
// 用法：node tests/p523a/t09-worker.mjs <start|resume> <dir> [runId]
import { mkdir, readFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWorkflowEngine, hashContent } from "@pi-agentic-workflow/core";
import { DurableWorkflowPersistence } from "../../lib/workflow/durable-persistence.mjs";
import { createDurableAgentSessionRunner as createWorkflowCoreAdapterRunner } from "../../lib/workflow/durable-runner.mjs";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId } from "../../lib/workflow/subagent-tools.mjs";
import { invocationKeyOf } from "../../lib/agent-execution/permissions.mjs";

const phase = process.argv[2];
const dir = process.argv[3];
const runIdArg = process.argv[4];
// P5.2.3-B：runId 提前确定（start 生成 / resume 从 argv 接收），供 faux 剧本写盘路径与权限 writablePaths 对齐
const runId = phase === "resume" ? runIdArg : `run-${Date.now().toString(36)}`;
const log = async (...a) => {
	console.log("[T09:" + phase + "]", ...a);
	await appendFile(join(dir, "worker.log"), a.map(String).join(" ") + "\n").catch(() => { });
};
process.env.LLM_API = "faux";

const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });
const toolRuns = [];

const writeTool = {
	name: "write_artifact",
	parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
};

async function setup() {
	const storage = await openNodeSqliteStorage(join(dir, "t.sqlite"));
	const models = createModels();
	const faux = fauxProvider({ tokensPerSecond: 40 }); // 拖慢流：给 start 阶段的强杀留出"已派发未完成"窗口
	const toolRound = fauxAssistantMessage([fauxToolCall("write_artifact", { path: "hello.md", content: "durable-ok" })], { stopReason: "toolUse" });
	const doneRound = fauxAssistantMessage("已按指令写入。");
	const responses = [];
	for (let i = 0; i < 20; i += 1) responses.push(toolRound, doneRound);
	faux.setResponses(responses);
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(WorkflowStepsExtension);
	registry.install(SubagentAgentTools);
	const harness = await Harness.open(storage, {
		models, registry,
		env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? workspaceRoot }),
	}, ctx);
	harness.resume();
	const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	setPolicyRootId(root.id);
	const persistence = new DurableWorkflowPersistence(root, ctx);
	// P5.2.3-B 新契约：runId 从 core ctx 透传
	const engine = createWorkflowEngine({
		persistence,
		runnerFactory: ({ runId, cwd } = {}) => createWorkflowCoreAdapterRunner({
			harness, root, models, workspaceRoot,
			modelRef: { provider: "faux", modelId: "faux-1" },
			context: ctx, persistence,
			workspaceId: "t09",
			defaultCwd: cwd,
			runId,
		}),
		baseDir: workspaceRoot,
	});
	return { harness, persistence, engine, root, models, faux, storage };
}

const scriptDir = join(workspaceRoot, ".opencode/workflows");
await mkdir(scriptDir, { recursive: true });
const scriptPath = join(scriptDir, "hello.workflow.js");
const WORKFLOW_SCRIPT = `
export const meta = { name: "hello_artifact", description: "最小闭环", phases: [{ title: "write" }] }
phase("write")
const result = await agent("调用 write_artifact 工具写入 hello.md，文件内容为 durable-ok", { label: "writer" })
return { report: result }
`;
const { writeFile } = await import("node:fs/promises");
await writeFile(scriptPath, WORKFLOW_SCRIPT, "utf8");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (phase === "start") {
	const { harness, persistence, engine, storage } = await setup();
	const manifest = {
		runId, scriptPath, scriptHash: hashContent(WORKFLOW_SCRIPT), argsHash: null,
		args: { instruction: "写 hello.md" }, cwd: workspaceRoot,
		status: "running", meta: { name: "hello_artifact" },
		createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
		requestId: "t09-start-1",
		options: { authorized: true },
	};
	await persistence.startRunAtomic({ requestId: manifest.requestId, manifest });
	const handle = await engine.start({ scriptPath, runId, args: manifest.args, cwd: workspaceRoot });
	await log("runId =", runId, "引擎已启动");
	// 轮询 sqlite 直到 WorkTask 派发已落库（app.workflow.step）
	const { DatabaseSync } = await import("node:sqlite");
	const dbPath = join(dir, "t.sqlite").split("/").join("\\");
	const deadline = Date.now() + 30000;
	let dispatched = false;
	while (Date.now() < deadline) {
		try {
			const db = new DatabaseSync(dbPath, { readOnly: true });
			const rows = db.prepare("SELECT id, kind FROM tasks WHERE kind = 'app.workflow.step'").all();
			db.close();
			if (rows.length >= 1) { dispatched = true; break; }
		} catch { /* 库可能被写锁，重试 */ }
		await sleep(50);
	}
	if (!dispatched) {
		await log("超时：WorkTask 未派发");
		process.exit(2);
	}
	await log("WorkTask 已派发，立即强杀（引擎未完成，模拟宿主崩溃）");
	process.exit(1);
}

if (phase === "resume") {
	const { harness, persistence, storage, engine } = await setup();
	await log("恢复开始，runId =", runId);
	await engine.resume(runId);
	await log("engine.resume 完成");
	// 轮询直到 run 终态
	const deadline = Date.now() + 60000;
	let status = null;
	while (Date.now() < deadline) {
		const stored = await persistence.getRun(runId);
		status = stored?.status;
		if (status === "completed" || status === "failed") { await log("终态:", status); break; }
		await log("轮询: status =", status);
		await sleep(200);
	}
	// 统计派发与执行痕迹
	const { DatabaseSync } = await import("node:sqlite");
	const dbPath = join(dir, "t.sqlite").split("/").join("\\");
	const db = new DatabaseSync(dbPath, { readOnly: true });
	const workTasks = db.prepare("SELECT id FROM tasks WHERE kind = 'app.workflow.step'").all().length;
	const conversations = db.prepare("SELECT id FROM conversations").all().length;
	db.close();
	const probe = await readFile(join(workspaceRoot, `xtemp/runs/${runId}/writer/${invocationKeyOf(`${runId}:0`)}/attempt-1/writer/hello.md`), "utf8").catch(() => null);
	await log("run 状态 =", status, "| WorkTask 数 =", workTasks, "| 会话数 =", conversations, "| 产物 =", probe);
	console.log("T09RESULT:" + JSON.stringify({ status, workTasks, conversations, probe }));
	await harness.close(ctx);
	process.exit(0);
}
