// P5.4-C 验收 T37-T43：Owner 身份、接管与 fencing。
// T37 双 Owner Claim 单胜；T38 有效租约续期禁接管；T39 Owner 崩溃后接管（epoch 递增）；
// T40 旧 Owner 状态写入拒绝（fencing）；T41 接管复用原 WorkTask（幂等派发）；
// T42 过期 Owner Journal 写入拒绝；T43 取消中接管继续取消（不恢复业务执行）。
// 运行命令：node tests/p523a/t37-t43-ownership.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWorkflowEngine, hashContent } from "@pi-agentic-workflow/core";
import { DurableWorkflowPersistence, OwnerMismatchError } from "../../lib/workflow/durable-persistence.mjs";
import { createDurableAgentSessionRunner as createWorkflowCoreAdapterRunner } from "../../lib/workflow/durable-runner.mjs";
import { WorkflowStepsExtension } from "../../lib/agent-execution/work-task.mjs";
import { SubagentAgentTools, setPolicyRootId } from "../../lib/workflow/subagent-tools.mjs";
import { openWorkflowRuntime, startWorkflowIdempotent, cancelWorkflowRun, recoverWorkflowRuns, reattachWorkflowPersistence } from "../../lib/workflow/production.mjs";

const log = (...a) => console.log("[T3743]", ...a);
process.env.LLM_API = "faux";

const dir = await mkdtemp(join(tmpdir(), "t3743-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, ".opencode", "workflows"), { recursive: true });

const models = createModels();
const faux = fauxProvider({ tokensPerSecond: 20 }); // 慢流：制造接管窗口
const rounds = [];
for (let i = 0; i < 6; i++) {
	rounds.push(fauxAssistantMessage([fauxToolCall("write_artifact", { path: `n${i}.md`, content: `c${i}` })], { stopReason: "toolUse" }));
	rounds.push(fauxAssistantMessage("done"));
}
faux.setResponses(rounds);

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

const scriptPath = join(workspaceRoot, ".opencode/workflows/slow.workflow.js");
const SCRIPT = `export const meta = { name: "slow", description: "接管", phases: [{ title: "p" }] }\nphase("p")\nconst r = await agent("任务", { label: "writer" })\nreturn { report: r }\n`;
await writeFile(scriptPath, SCRIPT, "utf8");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Worker B 实例（独立 persistence；接管方）
const workerB = new DurableWorkflowPersistence(root, ctx);

const started = await startWorkflowIdempotent({ scriptName: "slow.workflow.js", args: {}, requestId: `t3743:${Date.now()}`, cwd: workspaceRoot });
const runId = started.runId;
log("runId =", runId);

let currentToken = null;

// ---- T37：双 Owner Claim，同一 Run 只能一个获胜 ----
// 注：D-2 后生产入口启动即认领（HOST_OWNER_ID）——本测试以当前 Owner 续认（同 Owner 同 epoch）验证排他与续认语义
currentToken = workflow.persistence.getBoundOwnerToken(runId);
log("当前 Owner token:", JSON.stringify(currentToken));
const claimA = await workflow.persistence.claimRun({ runId, ownerInstanceId: currentToken.ownerInstanceId, leaseUntil: new Date(Date.now() + 60000).toISOString() });
assert.equal(claimA, true, "当前 Owner 续认应成功（同 Owner 同 epoch）");
const workerB2 = new DurableWorkflowPersistence(root, ctx);
const claimB = await workerB2.claimRun({ runId, ownerInstanceId: "worker-B", leaseUntil: new Date(Date.now() + 60000).toISOString() });
assert.equal(claimB, false, "租约有效期间 Worker B Claim 应被拒（单 Owner 获胜）");
log("T37 通过：双 Owner Claim 同一 Run 只有 A 获胜");

// ---- T38：有效租约续期期间禁止接管 ----
await workflow.persistence.renewLease(runId, "durable-host-65276-3kuzpr".slice(0, 0) || currentToken.ownerInstanceId, new Date(Date.now() + 60000).toISOString());
const claimB2 = await workerB2.claimRun({ runId, ownerInstanceId: "worker-B", leaseUntil: new Date(Date.now() + 60000).toISOString() });
assert.equal(claimB2, false, "续期后租约仍有效 → B 接管被拒");
log("T38 通过：有效租约续期期间禁止接管");

// ---- T39：Owner 崩溃（租约过期）后正确接管（epoch 递增）----
await workflow.persistence.renewLease(runId, currentToken.ownerInstanceId, new Date(Date.now() - 1000).toISOString()); // 租约过期未续（模拟崩溃） // 租约过期未续（模拟崩溃）
const before = await workflow.persistence.getRun(runId);
const epochBefore = before?.ownerEpoch ?? 0;
const claimB3 = await workerB2.claimRun({ runId, ownerInstanceId: "worker-B", leaseUntil: new Date(Date.now() + 60000).toISOString() });
assert.equal(claimB3, true, "租约过期后 B 应接管成功");
const after = await workerB2.getRun(runId);
assert.equal(after?.ownerEpoch, epochBefore + 1, "接管应递增 ownerEpoch（fencing token）");
log(`T39 通过：租约过期后 B 接管成功（ownerEpoch ${epochBefore} → ${after?.ownerEpoch}）`);

// ---- T40：旧 Owner 恢复后写入被拒绝（fencing）----
await assert.rejects(
	() => workflow.persistence.transitionRun({ runId, expectedNotTerminal: true, patch: { error: "旧 Owner 迟到写入" } }),
	(err) => err instanceof OwnerMismatchError || /fencing|旧 Owner/.test(err.message),
	"旧 Owner（A）迟到写入应被 fencing 拒绝",
);
await assert.rejects(
	() => workflow.persistence.appendJournal(runId, { key: "stale", result: "x" }),
	(err) => err instanceof OwnerMismatchError || /fencing|旧 Owner/.test(err.message),
	"旧 Owner Journal 迟到写入应被拒绝",
);
log("T40/T42 通过：旧 Owner 状态/Journal 写入均被 fencing 拒绝");

// ---- T41：接管复用原 WorkTask（幂等派发）----
const countWorkTasks = async () => {
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(join(dir, "poc.sqlite").split("/").join("\\"), { readOnly: true });
	const n = db.prepare("SELECT id FROM tasks WHERE kind = 'app.workflow.step'").all().length;
	db.close();
	return n;
};
const workTasksBefore = await countWorkTasks();

// ---- T43：取消中接管继续取消（不恢复业务执行）----
// Worker B（接管方，epoch 已绑定）claim 接管 → reattach → cancelWorkflowRun 凭 B 实例继续取消
const claimB43 = await workerB2.claimRun({ runId, ownerInstanceId: "worker-B", leaseUntil: new Date(Date.now() + 60000).toISOString() });
assert.equal(claimB43, true, "接管方 Claim 应成功（原 Owner 租约过期）");
reattachWorkflowPersistence(workerB2);
const cancelResult = await cancelWorkflowRun({ runId });
log("接管后取消结果 phase =", cancelResult.phase, "| errors =", JSON.stringify(cancelResult.errors));
const stored = await workflow.persistence.getRun(runId);
assert.equal(stored?.status, "cancelled", "接管后应继续取消至 cancelled（不恢复业务执行），实际:" + stored?.status);

// 子会话无新产出（entries 稳定）
const countEntries = async () => {
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(join(dir, "poc.sqlite").split("/").join("\\"), { readOnly: true });
	const n = db.prepare("SELECT COUNT(*) AS n FROM entries").get()?.n ?? 0;
	db.close();
	return n;
};
const e1 = await countEntries();
await sleep(2000);
const e2 = await countEntries();
assert.equal(e2, e1, "接管后子会话不应产生新 entries（不恢复业务执行）");
log("T43 通过：取消中接管继续取消（entries 稳定 =", e1, "）");

// ---- T41 收尾断言：接管/恢复协调不重复派发 WorkTask ----
const workTasksAfter = await countWorkTasks();
assert.equal(workTasksAfter, workTasksBefore, "接管/恢复协调不重复派发 WorkTask（复用原任务，评审 T41 修正：equal 断言）", "实际:", workTasksAfter, "前:", workTasksBefore);
log("T41 通过：接管复用原 WorkTask（幂等派发），WorkTask 数 =", workTasksAfter);

await harness.close(ctx);
log("T37-T43 全部通过");
await rm(dir, { recursive: true, force: true }).catch(() => { });
process.exit(0);
