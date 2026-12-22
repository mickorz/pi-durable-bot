// P5.6 收尾验证：AttemptDoc 台账推进真实写入（durable-runner 导入路径修正后）。
// 断言：Workflow 节点终态后，workflow-attempts 文档中存在对应 dispatchKey 的台账记录（status=succeeded）。
// 运行：node tests/p523a/t57-attempt-ledger.mjs（需 DASHSCOPE_API_KEY，未设置自动跳过）
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";

const log = (...a) => console.log("[T57]", ...a);
const assert = (await import("node:assert/strict")).default;

const apiKey = process.env.DASHSCOPE_API_KEY;
if (!apiKey) { console.log("[T57] DASHSCOPE_API_KEY 未设置，跳过"); process.exit(0); }

const dir = await mkdtemp(path.join(tmpdir(), "t57-"));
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
const { harness, workflow, root: rootConv } = agent;
// 台账文档归属 root 会话（durable-runner 用 tx.doc(AttemptDoc, root.id)）——需要 root.id
const { root } = agent;
log("root =", root.id);

const scriptName = "one-shot.workflow.js";
const SCRIPT = [
	'export const meta = { name: "one_shot", description: "单节点台账验证", phases: [{ title: "only" }] }',
	'phase("only")',
	'const r = await agent("直接输出一句话：台账验证。", { label: "only" })',
	'return { report: r }',
].join("\n");
await writeFile(path.join(scriptDir, scriptName), SCRIPT, "utf8");

const { startWorkflowIdempotent } = await import("../../lib/workflow/production.mjs");
const started = await startWorkflowIdempotent({ scriptName, args: {}, requestId: `t57:${Date.now()}`, cwd: workspaceRoot });
log("runId =", started.runId);

let status = null;
for (let i = 0; i < 60; i++) {
	const stored = await workflow.persistence.getRun(started.runId);
	status = stored?.status;
	if (status === "completed" || status === "failed") break;
	await new Promise((r) => setTimeout(r, 2000));
}
assert.equal(status, "completed", `run 应 completed，实际:${status}`);

// 用官方读取路径验证台账：harness.snapshot(AttemptDoc, root.id)
const { AttemptDoc } = await import("../../lib/workflow/durable-persistence.mjs");
const aDoc = (await harness.snapshot(AttemptDoc, rootConv.id, ctx)) ?? {};
const attempts = aDoc.attempts ?? {};
const keys = Object.keys(attempts);
log("台账 dispatchKeys:", JSON.stringify(keys));
assert.ok(keys.length >= 1, `台账应至少有一条 dispatchKey 记录，实际:${keys.length}`);
const statuses = Object.values(attempts).map((a) => a?.status);
log("台账 statuses:", JSON.stringify(statuses));
assert.ok(statuses.some((s) => s === "succeeded" || s === "failed"), `台账应有终态 status，实际:${JSON.stringify(statuses)}`);
// 台账 status 与 WorkTask outcome 一致
const { DatabaseSync: DB } = await import("node:sqlite");
const db2 = new DB(path.join(dir, "data", "agent.sqlite").split("/").join("\\"), { readOnly: true });
const outcomes = db2.prepare("SELECT record FROM tasks WHERE kind = 'app.workflow.step'").all()
	.map((r) => JSON.parse(r.record)?.state?.outcome?.status);
db2.close();
// 台账语义（succeeded/failed）与 WorkTask outcome 语义（completed/failed）映射后应一致
const mapped = statuses.map((s) => (s === "succeeded" ? "completed" : s));
assert.deepEqual(mapped.sort(), outcomes.slice().sort(), `台账 status 映射后应与 WorkTask outcomes 一致:${JSON.stringify({ statuses, outcomes })}`);

await harness.close(ctx);
log("T57 通过：AttemptDoc 台账真实写入且与 WorkTask outcome 一致");
await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
