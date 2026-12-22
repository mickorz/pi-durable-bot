// P5.2.3-A 诊断：p5-e2e 第一个 test 的最小装配 + 子会话 entries dump。
// 目的：查明 write_artifact 工具调用被拒/失败的真实错误文本。
// 运行命令：node tests/p523a/diag-e2e-entries.mjs
import fs from "node:fs";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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

const log = (...a) => console.log("[DIAG]", ...a);

const dir = await mkdtemp(join(tmpdir(), "diag-e2e-"));
const workspaceRoot = join(dir, "workspace");
process.env.DATA_DIR = join(dir, "data");
const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
const models = createModels();
const faux = fauxProvider();
const runId = `run-${Date.now().toString(36)}`;
const toolRound = fauxAssistantMessage([fauxToolCall("write_artifact", {
	path: `xtemp/runs/${runId}/writer/writer/hello.md`,
	content: "durable-ok",
})], { stopReason: "toolUse" });
const doneRound = fauxAssistantMessage("已按指令写入 hello.md，内容 durable-ok。");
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
const engine = createWorkflowEngine({
	persistence,
	runnerFactory: ({ runId, cwd } = {}) => createWorkflowCoreAdapterRunner({
		harness, root, models, workspaceRoot,
		modelRef: { provider: "faux", modelId: "faux-1" },
		context: ctx, persistence,
		workspaceId: "diage2e",
		defaultCwd: cwd,
		runId,
	}),
	baseDir: workspaceRoot,
});

const scriptDir = join(workspaceRoot, ".opencode/workflows");
await mkdir(scriptDir, { recursive: true });
const scriptPath = join(scriptDir, "hello.workflow.js");
const WORKFLOW_SCRIPT = `
export const meta = { name: "hello_artifact", description: "最小闭环", phases: [{ title: "write" }] }
phase("write")
const result = await agent("调用 write_artifact 工具写入 hello.md，文件内容为 durable-ok", { label: "writer" })
return { report: result }
`;
await writeFile(scriptPath, WORKFLOW_SCRIPT, "utf8");

const scriptHash = hashContent(await readFile(scriptPath, "utf8"));
const manifest = {
	runId, scriptPath, scriptHash, argsHash: null,
	args: { instruction: "写 hello.md" }, cwd: workspaceRoot,
	status: "running", meta: { name: "hello_artifact" },
	createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
	requestId: "diag-start-1",
	options: { authorized: true },
};
await persistence.startRunAtomic({ requestId: manifest.requestId, manifest });

const handle = await engine.start({ scriptPath, runId: manifest.runId, args: manifest.args, cwd: workspaceRoot });
const result = await handle.result;
log("引擎结果:", JSON.stringify(result).slice(0, 300));
const stored = await persistence.getRun(manifest.runId);
log("Run 状态:", stored.status);

// dump 全部会话 entries：从 sqlite 直接查
const all = await storage.query?.("SELECT id, conversation_id, kind, body FROM entries ORDER BY id") ?? [];
if (all.length === 0) {
	// 存储接口不是 SQL 就遍历会话
	log("storage.query 不可用，改用 harness 接口");
	for (const conv of await harness.conversations?.(ctx) ?? []) {
		const page = await conv.entries({ limit: 50 }, 100, undefined, ctx);
		for (const e of page.items ?? []) log("entry", e.id, e.kind, JSON.stringify(e).slice(0, 200));
	}
} else {
	for (const row of all) log("entry", row.id, row.kind, String(row.body).slice(0, 260));
}

await harness.close(ctx);
await rm(dir, { recursive: true, force: true });
