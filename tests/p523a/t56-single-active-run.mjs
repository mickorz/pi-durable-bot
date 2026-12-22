// P5.6-Step3 单活动 Run 约束验收：已有 running Run 时拒绝新启动；取消/终态后可再启动。
// 运行：node tests/p523a/t56-single-active-run.mjs（需 DASHSCOPE_API_KEY，未设置自动跳过）
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";

const log = (...a) => console.log("[T56]", ...a);
const assert = (await import("node:assert/strict")).default;

const apiKey = process.env.DASHSCOPE_API_KEY;
if (!apiKey) { console.log("[T56] DASHSCOPE_API_KEY 未设置，跳过"); process.exit(0); }

const dir = await mkdtemp(path.join(tmpdir(), "t56-"));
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
const { harness, workflow } = agent;

// 3 串行节点慢脚本：保证第一个 run 在第二个 start 尝试时仍 running
const scriptName = "slow3.workflow.js";
const SCRIPT = [
	'export const meta = { name: "slow3", description: "三节点慢速", phases: [{ title: "a" }, { title: "b" }, { title: "c" }] }',
	'phase("a")',
	'const a = await agent("输出一句话介绍 AI。", { label: "a" })',
	'phase("b")',
	'const b = await agent("输出一句话介绍测试。", { label: "b" })',
	'phase("c")',
	'const c = await agent("输出一句话介绍部署。", { label: "c" })',
	'return { report: a + b + c }',
].join("\n");
await writeFile(path.join(scriptDir, scriptName), SCRIPT, "utf8");

const { startWorkflowIdempotent, cancelWorkflowRun } = await import("../../lib/workflow/production.mjs");

log("①启动第一个 Run");
const first = await startWorkflowIdempotent({ scriptName, args: {}, requestId: `t56-a:${Date.now()}`, cwd: workspaceRoot });
log("runId =", first.runId);
assert.equal(first.duplicate, false);

log("②running 期间尝试第二个 Run → 应被单活动约束软化拒绝");
const secondTry = await startWorkflowIdempotent({ scriptName, args: {}, requestId: `t56-b:${Date.now()}`, cwd: workspaceRoot });
assert.equal(secondTry.runId, null, `第二个 Run 应无 runId，实际:${JSON.stringify(secondTry)}`);
assert.equal(secondTry.status, "rejected_running", `应标记 rejected_running，实际:${secondTry.status}`);
log("拒绝结果:", JSON.stringify(secondTry));

log("③取消第一个 Run 后可再启动");
await cancelWorkflowRun({ runId: first.runId });
// 等终态 cancelled
let status = null;
for (let i = 0; i < 20; i++) {
	const stored = await workflow.persistence.getRun(first.runId);
	status = stored?.status;
	if (status === "cancelled") break;
	await new Promise((r) => setTimeout(r, 2000));
}
assert.equal(status, "cancelled", `取消应到终态，实际:${status}`);
const second = await startWorkflowIdempotent({ scriptName, args: {}, requestId: `t56-c:${Date.now()}`, cwd: workspaceRoot });
assert.ok(second.runId, "取消后应可启动新 Run");
assert.notEqual(second.runId, first.runId, "新 Run 应是新 runId");
log("新 Run =", second.runId);
// 清理：取消第二个
await cancelWorkflowRun({ runId: second.runId });

await harness.close(ctx);
log("T56 通过：单活动 Run 约束生效（拒绝/取消/再启动）");
await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
