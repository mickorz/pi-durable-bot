// P5.2.3-C4 场景5+7 父编排：
// 场景5 已完成节点不重复派发（节点1 完成后强杀，恢复后节点1 journal 回放、总 WorkTask 恰 2）；
// 场景7 Workflow 指纹变化时停止恢复（engine.resume 对哈希不匹配的 run 显式拒绝）。
// 运行命令：node tests/p523a/t15-finality-audit.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const log = (...a) => console.log("[T15]", ...a);
const dir = await mkdtemp(join(tmpdir(), "t15-"));

function runWorker(phase, extraArgs = []) {
	return new Promise((resolve) => {
		const p = spawn(process.execPath, ["tests/p523a/t15-worker.mjs", phase, dir, ...extraArgs], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		p.stdout.on("data", (d) => { out += d; });
		p.stderr.on("data", (d) => { out += d; });
		p.on("close", (code) => resolve({ code, out }));
	});
}

// ---- 场景 5：已完成节点不重复派发 ----
const r1 = await runWorker("start");
const runId = (r1.out.match(/runId = (run-[a-z0-9]+)/) || [])[1];
assert.equal(r1.code, 1, "start 阶段应强杀退出，stdout=" + r1.out.slice(0, 300));
assert.ok(runId, "应拿到 runId");
const r2 = await runWorker("resume", [runId]);
const resultLine = r2.out.split("\n").find((l) => l.startsWith("T15RESULT:"));
assert.ok(resultLine, "resume 应输出结果 JSON，stdout=" + r2.out.slice(0, 400));
const result = JSON.parse(resultLine.slice("T15RESULT:".length));
log("场景5 恢复结果:", JSON.stringify(result));
assert.equal(result.status, "completed", "恢复后 run 应 completed");
assert.equal(result.workTasks, 2, "WorkTask 应恰 2 个（节点1 不因 journal 回放重派，节点2 复用原派发）");
assert.equal(result.c1, "content-1", "节点1 产物应保留");
assert.equal(result.c2, "content-2", "节点2 产物应由恢复流程写入");
log("场景5 通过：已完成节点不重复派发");

// ---- 场景 7：Workflow 指纹变化时停止恢复（同进程验证）----
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
const { createModels } = await import("@earendil-works/pi-ai/models");
const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");
const { createRegistry, Harness } = await import("@earendil-works/pi-durable");
const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
const { NodeExecutionEnv } = await import("@earendil-works/pi-durable/env/node");
const { createWorkflowEngine, hashContent } = await import("@pi-agentic-workflow/core");
const { DurableWorkflowPersistence } = await import("../../lib/workflow/durable-persistence.mjs");

const workspaceRoot = join(dir, "workspace");
const models = createModels();
const faux = fauxProvider();
faux.setResponses(Array(20).fill(fauxAssistantMessage("ok")));
models.setProvider(faux.provider);
const storage = await openNodeSqliteStorage(join(dir, "audit.sqlite"));
const registry = createRegistry();
const harness = await Harness.open(storage, { models, registry, env: (t) => new NodeExecutionEnv({ cwd: t.cwd ?? workspaceRoot }) }, ctx);
harness.resume();
const root = await harness.root(ctx);
const persistence = new DurableWorkflowPersistence(root, ctx);
const engine = createWorkflowEngine({ persistence, runnerFactory: () => { throw new Error("不应执行"); }, baseDir: workspaceRoot });

const scriptDir = join(workspaceRoot, ".opencode/workflows");
await mkdir(scriptDir, { recursive: true });
const scriptPath = join(scriptDir, "audit.workflow.js");
const ORIGINAL = `export const meta = { name: "audit", description: "指纹审计", phases: [{ title: "p" }] }\nphase("p")\nreturn { report: "done" }\n`;
await writeFile(scriptPath, ORIGINAL, "utf8");
const auditRunId = `run-${Date.now().toString(36)}-audit`;
const manifest = {
	runId: auditRunId, scriptPath, scriptHash: hashContent(ORIGINAL), argsHash: null,
	args: {}, cwd: workspaceRoot,
	status: "waiting_checkpoint", meta: { name: "audit" },
	createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
	requestId: "t15-audit-1", options: { authorized: true },
};
await persistence.startRunAtomic({ requestId: manifest.requestId, manifest });

// 修改脚本内容（指纹变化）
const MUTATED = ORIGINAL.replace("done", "done-v2");
await writeFile(scriptPath, MUTATED, "utf8");

await assert.rejects(
	() => engine.resume(auditRunId),
	/脚本内容已变化/,
	"指纹变化后 resume 应显式拒绝恢复",
);
// 恢复拒绝后 manifest 应停留在中间态（未被误标完成）
const after = await persistence.getRun(auditRunId);
assert.notEqual(after?.status, "completed", "被拒绝恢复的 run 不应被误标终态");
log("场景7 通过：指纹变化停止恢复，run 状态保持 =", after?.status);

await harness.close(ctx);
log("T15 全部通过：场景5（已完成节点不重复派发）+ 场景7（指纹变化停止恢复）");
await rm(dir, { recursive: true, force: true }).catch(() => { });
