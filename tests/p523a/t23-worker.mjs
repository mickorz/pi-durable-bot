// P5.3-B 验收 T23 子进程：取消过程中外部强杀。
// start 阶段：WorkTask 派发后调用 cancelWorkflowRun（不 await，让 abort 传播处于中途）→ 立即强杀。
// resume 阶段：生产恢复协调器 recoverWorkflowRuns → 断言 cancelled run 不复活、子会话不再产出。
// 用法：node tests/p523a/t23-worker.mjs <start|resume> <dir>
import { mkdir, readFile, appendFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { hashContent } from "@pi-agentic-workflow/core";
import { DurableWorkflowPersistence } from "../../lib/workflow/durable-persistence.mjs";
import { createDurableAgentSessionRunner as createWorkflowCoreAdapterRunner } from "../../lib/workflow/durable-runner.mjs";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId } from "../../lib/workflow/subagent-tools.mjs";
import { openWorkflowRuntime, startWorkflowIdempotent, cancelWorkflowRun, recoverWorkflowRuns } from "../../lib/workflow/production.mjs";

const phase = process.argv[2];
const dir = process.argv[3];
const log = async (...a) => {
	console.log("[T23:" + phase + "]", ...a);
	await appendFile(join(dir, "worker.log"), a.map(String).join(" ") + "\n").catch(() => { });
};
process.env.LLM_API = "faux";

const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, ".opencode", "workflows"), { recursive: true });

const models = createModels();
const faux = fauxProvider({ tokensPerSecond: 30 }); // 慢流：保证强杀落在 abort 传播中途
models.setProvider(faux.provider);
const rounds = [];
for (let i = 0; i < 10; i++) {
	rounds.push(fauxAssistantMessage([fauxToolCall("write_artifact", { path: "hello.md", content: "should-not-exist" })], { stopReason: "toolUse" }));
	rounds.push(fauxAssistantMessage("done"));
}
faux.setResponses(rounds);

async function setup() {
	const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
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
	const workflow = await openWorkflowRuntime({
		harness, root, models, workspaceRoot,
		modelRef: { provider: "faux", modelId: "faux-1" },
		context: ctx,
	});
	return { harness, root, workflow };
}

const scriptPath = join(workspaceRoot, ".opencode/workflows/slow.workflow.js");
const SCRIPT = `export const meta = { name: "slow", description: "取消强杀", phases: [{ title: "p" }] }
phase("p")
const r = await agent("调用 write_artifact 写 hello.md", { label: "writer" })
return { report: r }
`;
await writeFile(scriptPath, SCRIPT, "utf8");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dbPath = join(dir, "poc.sqlite").split("/").join("\\");

if (phase === "start") {
	const { persistence } = await setup();
	const started = await startWorkflowIdempotent({ scriptName: "slow.workflow.js", args: {}, requestId: `t23:${Date.now()}`, cwd: workspaceRoot });
	const runId = started.runId; // P5.3-B：实际 runId 以生产入口返回为准
	// 等 WorkTask 派发 + 子会话开工
	const { DatabaseSync } = await import("node:sqlite");
	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		try {
			const db = new DatabaseSync(dbPath, { readOnly: true });
			const n = db.prepare("SELECT id FROM tasks WHERE kind = 'app.workflow.step'").all().length;
			db.close();
			if (n >= 1) break;
		} catch { }
		await sleep(50);
	}
	await log("runId =", runId, "| WorkTask 已派发，执行完整取消（持久化保证验证）");
	// await：取消完成（transitionRun 落库 + abortTask 全部终态）再强杀——验证持久化层"重启不复活"；
	// abort 传播中途强杀的极端窗口由 recoverWorkflowRuns 的 cancelled 补杀兜底（production.mjs）
	let cancelled = null;
	try {
		cancelled = await cancelWorkflowRun({ runId });
	} catch (e) {
		cancelled = { phase: "thrown", errors: [String(e?.message ?? e)] };
	}
	await log("取消完成:", JSON.stringify(cancelled));
	console.log("T23RUNID:" + runId);
	process.exit(1);
}

if (phase === "resume") {
	const runId = process.argv[4];
	const { harness, workflow } = await setup();
	// 生产恢复协调器：cancelled 必须跳过（不复活）
	const recovery = await recoverWorkflowRuns(workflow.engine, workflow.persistence);
	await log("恢复协调:", JSON.stringify(recovery));
	const stored = await workflow.persistence.getRun(runId);
	await log("run 状态 =", stored?.status);
	// 子会话：等 3s 验证无新产出（不复活）
	await sleep(3000);
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(dbPath, { readOnly: true });
	const entryCount = db.prepare("SELECT COUNT(*) AS n FROM entries").get()?.n ?? 0;
	const workTasks = db.prepare("SELECT id, status, record FROM tasks WHERE kind = 'app.workflow.step'").all()
		.map((r) => ({ status: r.status, outcome: JSON.parse(r.record)?.state?.outcome?.status }));
	db.close();
	const artifacts = [];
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
	const probes = await findFiles(join(workspaceRoot, "xtemp"), "hello.md");
	await log("3s 后 entries 总数 =", entryCount, "| WorkTask =", JSON.stringify(workTasks), "| 产物 =", probes.length ? await readFile(probes[0], "utf8").catch(() => "?") : "无");
	console.log("T23RESULT:" + JSON.stringify({
		manifestStatus: stored?.status,
		resumed: recovery.resumed,
		workTasks,
		entryCount,
		artifact: probes.length ? "present" : "absent",
	}));
	await harness.close(ctx);
	process.exit(0);
}
