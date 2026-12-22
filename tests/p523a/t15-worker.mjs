// P5.2.3-C4 场景5 子进程：已完成节点不重复派发（两节点脚本，节点1 完成后强杀，恢复后节点1 走 journal 回放）。
// 用法：node tests/p523a/t15-worker.mjs <start|resume> <dir> [runId]
import { mkdir, readFile, appendFile, writeFile } from "node:fs/promises";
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

const phase = process.argv[2];
const dir = process.argv[3];
const runIdArg = process.argv[4];
const log = async (...a) => {
	console.log("[T15:" + phase + "]", ...a);
	await appendFile(join(dir, "worker.log"), a.map(String).join(" ") + "\n").catch(() => { });
};
process.env.LLM_API = "faux";

const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });
const runId = phase === "resume" ? runIdArg : `run-${Date.now().toString(36)}`;

const models = createModels();
const faux = fauxProvider({ tokensPerSecond: 30 });
// 响应按消费顺序出队：start 阶段节点1(tool->done) + 节点2(tool -> 流中强杀)；resume 阶段先给节点2 的 tool -> done（中断重试请求）
const rounds = [];
if (phase === "start") {
	for (let i = 0; i < 6; i++) {
		rounds.push(fauxAssistantMessage([fauxToolCall("write_artifact", { path: `node${i % 2 === 0 ? 1 : 2}.md`, content: `content-${i % 2 === 0 ? 1 : 2}` })], { stopReason: "toolUse" }));
		rounds.push(fauxAssistantMessage(`节点 ${i % 2 === 0 ? 1 : 2} 完成。`));
	}
} else {
	rounds.push(fauxAssistantMessage([fauxToolCall("write_artifact", { path: "node2.md", content: "content-2" })], { stopReason: "toolUse" }));
	rounds.push(fauxAssistantMessage("节点 2 完成。"));
	for (let i = 0; i < 6; i++) {
		rounds.push(fauxAssistantMessage([fauxToolCall("write_artifact", { path: `node${i % 2 === 0 ? 1 : 2}.md`, content: `content-${i % 2 === 0 ? 1 : 2}` })], { stopReason: "toolUse" }));
		rounds.push(fauxAssistantMessage(`节点 ${i % 2 === 0 ? 1 : 2} 完成。`));
	}
}
faux.setResponses(rounds);
models.setProvider(faux.provider);

async function setup() {
	const storage = await openNodeSqliteStorage(join(dir, "t.sqlite"));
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
	const engine = createWorkflowEngine({
		persistence,
		runnerFactory: ({ runId: r, cwd } = {}) => createWorkflowCoreAdapterRunner({
			harness, root, models, workspaceRoot,
			modelRef: { provider: "faux", modelId: "faux-1" },
			context: ctx, persistence,
			workspaceId: "t15",
			defaultCwd: cwd,
			runId: r,
		}),
		baseDir: workspaceRoot,
	});
	return { harness, persistence, engine };
}

const scriptDir = join(workspaceRoot, ".opencode/workflows");
await mkdir(scriptDir, { recursive: true });
const scriptPath = join(scriptDir, "two.workflow.js");
const WORKFLOW_SCRIPT = `export const meta = { name: "two_nodes", description: "两节点", phases: [{ title: "write" }] }
phase("write")
const a = await agent("写 node1.md", { label: "writer" })
const b = await agent("写 node2.md", { label: "writer" })
return { report: a + "|" + b }
`;
await writeFile(scriptPath, WORKFLOW_SCRIPT, "utf8");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (phase === "start") {
	const { persistence, engine } = await setup();
	const manifest = {
		runId, scriptPath, scriptHash: hashContent(WORKFLOW_SCRIPT), argsHash: null,
		args: {}, cwd: workspaceRoot,
		status: "running", meta: { name: "two_nodes" },
		createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
		requestId: "t15-start-1", options: { authorized: true },
	};
	await persistence.startRunAtomic({ requestId: manifest.requestId, manifest });
	const handle = await engine.start({ scriptPath, runId, args: {}, cwd: workspaceRoot });
	await log("runId =", runId, "引擎已启动");
	// 轮询直到节点1 的 WorkTask 已 terminal completed（journal 已落盘）且节点2 已派发（共 2 个 WorkTask）→ 强杀
	const { DatabaseSync } = await import("node:sqlite");
	const dbPath = join(dir, "t.sqlite").split("/").join("\\");
	const deadline = Date.now() + 60000;
	let ok = false;
	while (Date.now() < deadline) {
		try {
			const db = new DatabaseSync(dbPath, { readOnly: true });
			const rows = db.prepare("SELECT record FROM tasks WHERE kind = 'app.workflow.step'").all();
			db.close();
			const completed = rows.filter((r) => JSON.parse(r.record)?.state?.outcome?.status === "completed").length;
			if (rows.length >= 2 && completed >= 1) { ok = true; break; }
		} catch { /* 写锁重试 */ }
		await sleep(50);
	}
	if (!ok) {
		await log("超时：节点1 未完成或节点2 未派发");
		process.exit(2);
	}
	await log("节点1 已完成（journal 落盘）+ 节点2 已派发，立即强杀");
	process.exit(1);
}

if (phase === "resume") {
	const { harness, persistence, engine } = await setup();
	await log("恢复开始，runId =", runId);
	await engine.resume(runId);
	const deadline = Date.now() + 120000;
	let status = null;
	while (Date.now() < deadline) {
		const stored = await persistence.getRun(runId);
		status = stored?.status;
		if (status === "completed" || status === "failed") break;
		await sleep(500);
	}
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(join(dir, "t.sqlite").split("/").join("\\"), { readOnly: true });
	const workTasks = db.prepare("SELECT id FROM tasks WHERE kind = 'app.workflow.step'").all().length;
	db.close();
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
	const node1 = await findFiles(join(workspaceRoot, "xtemp", "runs", runId), "node1.md");
	const node2 = await findFiles(join(workspaceRoot, "xtemp", "runs", runId), "node2.md");
	const c1 = node1.length >= 1 ? await readFile(node1[0], "utf8").catch(() => null) : null;
	const c2 = node2.length >= 1 ? await readFile(node2[0], "utf8").catch(() => null) : null;
	await log("run 状态 =", status, "| WorkTask 数 =", workTasks, "| node1 =", c1, "| node2 =", c2);
	console.log("T15RESULT:" + JSON.stringify({ status, workTasks, c1, c2 }));
	await harness.close(ctx);
	process.exit(0);
}
