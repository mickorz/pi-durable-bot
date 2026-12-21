// P5.2.3-C4 场景4 子进程：重试期间强杀恢复。
// 编排：attempt1 节点失败（不可重试 error 消息）→ core attempt2 派发成功 → ToolCall 执行期间强杀
//       → resume 恢复：attempt1 重跑命中原 failed 派发（不新派发），attempt2 命中原派发并恢复续跑 → 成功。
// 用法：node tests/p523a/t14-worker.mjs <start|resume> <dir> [runId]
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
	console.log("[T14:" + phase + "]", ...a);
	await appendFile(join(dir, "worker.log"), a.map(String).join(" ") + "\n").catch(() => { });
};
process.env.LLM_API = "faux";

const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });

const runId = phase === "resume" ? runIdArg : `run-${Date.now().toString(36)}`;

const models = createModels();
const faux = fauxProvider({ tokensPerSecond: 30 }); // 拖慢流：给强杀留出 ToolCall 执行中窗口
if (phase === "start") {
	// start 队列：attempt1 的请求吃到 error（不可重试文本）→ 节点失败；attempt2 的请求吃到 tool 轮（流中被强杀）
	const errorRound = fauxAssistantMessage([], { stopReason: "error", errorMessage: "节点故意失败（不可重试语义）" });
	const toolRound = fauxAssistantMessage([fauxToolCall("write_artifact", { path: "hello.md", content: "durable-ok" })], { stopReason: "toolUse" });
	faux.setResponses([errorRound, toolRound, fauxAssistantMessage("已按指令写入。")]);
} else {
	// resume 队列：attempt2 的 generation 恢复后（中断重试）消费 tool -> done；留足余量
	const rounds = [];
	for (let i = 0; i < 8; i++) {
		rounds.push(fauxAssistantMessage([fauxToolCall("write_artifact", { path: "hello.md", content: "durable-ok" })], { stopReason: "toolUse" }));
		rounds.push(fauxAssistantMessage("已按指令写入。"));
	}
	faux.setResponses(rounds);
}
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
			workspaceId: "t14",
			defaultCwd: cwd,
			runId: r,
		}),
		baseDir: workspaceRoot,
	});
	return { harness, persistence, engine };
}

const scriptDir = join(workspaceRoot, ".opencode/workflows");
await mkdir(scriptDir, { recursive: true });
const scriptPath = join(scriptDir, "retry.workflow.js");
const WORKFLOW_SCRIPT = `export const meta = { name: "retry_node", description: "重试恢复", phases: [{ title: "write" }] }
phase("write")
const r = await agent("调用 write_artifact 写入 hello.md 内容 durable-ok", { label: "writer" })
return { report: r }
`;
await writeFile(scriptPath, WORKFLOW_SCRIPT, "utf8");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (phase === "start") {
	const { persistence, engine } = await setup();
	const manifest = {
		runId, scriptPath, scriptHash: hashContent(WORKFLOW_SCRIPT), argsHash: null,
		args: {}, cwd: workspaceRoot,
		status: "running", meta: { name: "retry_node" },
		createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
		requestId: "t14-start-1", options: { authorized: true },
	};
	await persistence.startRunAtomic({ requestId: manifest.requestId, manifest });
	const handle = await engine.start({ scriptPath, runId, args: {}, cwd: workspaceRoot });
	await log("runId =", runId, "引擎已启动（attempt1 将失败，attempt2 派发）");
	// 轮询直到 2 个 WorkTask（attempt1 failed + attempt2 派发）——ToolCall 执行期间强杀
	const { DatabaseSync } = await import("node:sqlite");
	const dbPath = join(dir, "t.sqlite").split("/").join("\\");
	const deadline = Date.now() + 60000;
	let dispatched = 0;
	while (Date.now() < deadline) {
		try {
			const db = new DatabaseSync(dbPath, { readOnly: true });
			dispatched = db.prepare("SELECT id FROM tasks WHERE kind = 'app.workflow.step'").all().length;
			db.close();
			if (dispatched >= 2) break;
		} catch { /* 写锁重试 */ }
		await sleep(50);
	}
	if (dispatched < 2) {
		await log("超时：attempt2 未派发（dispatched=" + dispatched + "）");
		process.exit(2);
	}
	await log("attempt2 已派发（ToolCall 执行中），立即强杀");
	process.exit(1);
}

if (phase === "resume") {
	const { harness, persistence, engine } = await setup();
	await log("恢复开始，runId =", runId);
	await engine.resume(runId).catch(async (e) => { await log("engine.resume 拒绝（预期）：", String(e?.message ?? e).slice(0, 80)); });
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
	const workTasks = db.prepare("SELECT id, record FROM tasks WHERE kind = 'app.workflow.step'").all();
	const outcomes = workTasks.map((t) => JSON.parse(t.record)?.state?.outcome?.status);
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
	const probes = await findFiles(join(workspaceRoot, "xtemp", "runs", runId), "hello.md");
	const probe = probes.length >= 1 ? await readFile(probes[0], "utf8").catch(() => null) : null;
	// P5.3-B T25：新旧 Attempt 实例目录隔离——attempt1（失败）与 attempt2（成功）的产物目录互不污染
	const invKey = (await import("../../lib/agent-execution/permissions.mjs")).invocationKeyOf;
	const att1Probe = await findFiles(join(workspaceRoot, "xtemp", "runs", runId, "writer", invKey(`${runId}:0`), "attempt-1"), "hello.md");
	const att2Probe = await findFiles(join(workspaceRoot, "xtemp", "runs", runId, "writer", invKey(`${runId}:0`), "attempt-2"), "hello.md");
	const att1Content = att1Probe.length >= 1 ? await readFile(att1Probe[0], "utf8").catch(() => null) : null;
	const att2Content = att2Probe.length >= 1 ? await readFile(att2Probe[0], "utf8").catch(() => null) : null;
	await log("run 状态 =", status, "| WorkTask 数 =", workTasks.length, "| 各自 outcome =", JSON.stringify(outcomes), "| 产物 =", probe);
	await log("T25 attempt 隔离: attempt-1 目录产物 =", att1Content, "| attempt-2 目录产物 =", att2Content, "| attempt-1 目录数 =", att1Probe.length, "attempt-2 目录数 =", att2Probe.length);
	// P5.3-D3/T28：dispatchKey 尾段 attempt 序号集合——预算不重置的证据（attempt1=1、attempt2=2 连续）
	const dispatchAttempts = workTasks
		.map((r) => Number(JSON.parse(r.record)?.input?.dispatchKey?.split(":").pop()))
		.filter((n) => Number.isInteger(n));
	console.log("T14RESULT:" + JSON.stringify({ status, workTasks: workTasks.length, outcomes, probe, att1Content, att2Content, dispatchAttempts: dispatchAttempts.sort() }));
	await harness.close(ctx);
	process.exit(0);
}
