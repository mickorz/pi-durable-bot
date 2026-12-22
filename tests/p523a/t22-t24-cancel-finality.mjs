// P5.3-B 验收 T22/T24（同进程）：
// T22 取消与完成竞争时终态不被覆盖（completed run 上取消：manifest 保持 completed，completed 任务不被 abort）
// T24 重复取消请求幂等（二次 cancel 不抛错、状态不变）
// 运行命令：node tests/p523a/t22-t24-cancel-finality.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openWorkflowRuntime, startWorkflowIdempotent, cancelWorkflowRun } from "../../lib/workflow/production.mjs";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId } from "../../lib/workflow/subagent-tools.mjs";

const log = (...a) => console.log("[T2224]", ...a);
process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "t2224-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, ".opencode", "workflows"), { recursive: true });

const models = createModels();
const faux = fauxProvider(); // 快流：让 run 自然完成
models.setProvider(faux.provider);
faux.setResponses(Array(50).fill(fauxAssistantMessage("ok")));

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

const scriptPath = join(workspaceRoot, ".opencode/workflows/fast.workflow.js");
const SCRIPT = `export const meta = { name: "fast", description: "快速完成", phases: [{ title: "p" }] }
phase("p")
const r = await agent("直接汇报完成", { label: "writer" })
return { report: r }
`;
await writeFile(scriptPath, SCRIPT, "utf8");

// 跑完一个 run（completed）
const started = await startWorkflowIdempotent({ scriptName: "fast.workflow.js", args: {}, requestId: `t22:${Date.now()}`, cwd: workspaceRoot });
const runId = started.runId;
const deadline = Date.now() + 30000;
let status = null;
while (Date.now() < deadline) {
	status = (await workflow.persistence.getRun(runId))?.status;
	if (status === "completed" || status === "failed") break;
	await new Promise((r) => setTimeout(r, 200));
}
if (status !== "completed") { const rec = await workflow.persistence.getRun(runId); log("run 失败 error:", JSON.stringify(rec?.error), "| journal 尾部:", JSON.stringify(await persistence_tail(rec)).slice(0, 200)); async function persistence_tail(r) { return r?.result ?? null; } }
assert.equal(status, "completed", "run 应自然完成");
log("run 已 completed，执行 cancelWorkflowRun（终态保护验证）");

// ---- T22：completed run 上取消 → 终态不覆盖 ----
const cancelResult = await cancelWorkflowRun({ runId });
log("取消结果:", JSON.stringify(cancelResult));
const after = await workflow.persistence.getRun(runId);
assert.equal(after?.status, "completed", "completed 终态不被取消覆盖（expectedNotTerminal 保护）");
assert.ok(cancelResult.alreadyTerminal >= 1, "已终态任务应计入 alreadyTerminal（abortTask 返回 terminal 不覆盖）");
log("T22 通过：取消与完成竞争时终态不被覆盖");

// ---- T24：重复取消幂等 ----
const second = await cancelWorkflowRun({ runId });
const third = await cancelWorkflowRun({ runId });
const finalStatus = (await workflow.persistence.getRun(runId))?.status;
log("二次/三次取消:", JSON.stringify(second), JSON.stringify(third), "| 终态:", finalStatus);
assert.equal(finalStatus, "completed", "重复取消后状态仍 completed");
assert.equal(second.alreadyTerminal, third.alreadyTerminal, "重复取消的 alreadyTerminal 计数应稳定（幂等）");
log("T24 通过：重复取消请求幂等");

await harness.close(ctx);
log("T22/T24 全部通过");
await rm(dir, { recursive: true, force: true }).catch(() => { });
