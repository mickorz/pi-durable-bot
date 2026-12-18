// P5.1 生产装配：WorkflowEngine 服务级单例 + 派发记录 + 恢复协调器。
// 生命周期（评审约束 2）：Harness/ManagedAgentService/WorkflowEngine/WorkflowPersistence = 服务级单例；
// RunContext 与 AgentExecutionPolicy = 每个 Workflow Run 独立（runId 经 persistence.latestRunId 动态获取，不固定）。
// 入口幂等（评审约束 3）：startWorkflowIdempotent 以 requestId 预写 manifest——core 支持该模式
// （engine.start 对已存在 runId 的处理是「采纳并覆盖 pid，不重建」），崩溃重放不会产生第二个 Run。
import { createWorkflowEngine, hashContent, createManifest, listRuns } from "@pi-agentic-workflow/core";
import { DurableWorkflowPersistence } from "./durable-persistence.mjs";
import { createDurableAgentSessionRunner } from "../agent-execution/runner.mjs";
import { setPolicyRootId } from "./subagent-tools.mjs";
import { join } from "node:path";

let runtime = null;

/** 生产装配入口：openAgent 在 Harness.open 之后调用一次。 */
export async function openWorkflowRuntime({ harness, root, models, workspaceRoot, modelRef, context, defaultScriptDir }) {
	if (runtime !== null) return runtime;
	setPolicyRootId(root.id);

	const persistence = new DurableWorkflowPersistence(root, context);

	// Runner 工厂：每次 run 执行时构造（runId 经 persistence.latestRunId 动态获取——createRun 先于 factory 调用）
	const runnerFactory = ({ cwd } = {}) =>
		createDurableAgentSessionRunner({
			harness,
			root,
			models,
			workspaceRoot,
			modelRef,
			context,
			runId: persistence.latestRunId(),
			workspaceId: "main",
			defaultCwd: cwd,
		});

	const engine = createWorkflowEngine({
		persistence,
		runnerFactory,
		baseDir: workspaceRoot,
	});

	runtime = { engine, persistence, runnerFactory, workspaceRoot, defaultScriptDir };
	return runtime;
}

/** 启动幂等入口：requestId 预写 manifest（status running），engine.start 采纳既有 runId；崩溃重放返回同一 runId。 */
export async function startWorkflowIdempotent({ scriptName, args, requestId, cwd } = {}) {
	if (runtime === null) throw new Error("Workflow 运行时未装配（openWorkflowRuntime）");
	const { engine, persistence, workspaceRoot, defaultScriptDir } = runtime;
	const scriptPath = join(defaultScriptDir ?? join(workspaceRoot, ".opencode/workflows"), scriptName);
	const script = (await import("node:fs/promises")).readFileSync ? (await import("node:fs/promises")).readFile(scriptPath, "utf8") : "";
	const scriptText = await script;
	const scriptHash = hashContent(scriptText);

	// 幂等查重：requestId → runId
	const existing = await persistence.getRunByRequestId(requestId);
	if (existing !== null) {
		return { runId: existing.runId, duplicate: true, status: existing.status };
	}

	const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
	const manifest = createManifest({
		runId,
		scriptPath,
		args: args ?? undefined,
		cwd: cwd ?? workspaceRoot,
		meta: { name: scriptName },
	});
	manifest.scriptHash = scriptHash;
	manifest.status = "running";
	manifest.requestId = requestId;
	manifest.options = { ...manifest.options, authorized: true };
	await persistence.createRun(manifest);
	await persistence.recordStartRequest(requestId, runId);
	const handle = await engine.start({ scriptPath, runId, args: args ?? undefined, cwd: cwd ?? workspaceRoot });
	return { runId, duplicate: false, status: "running", handle };
}

/** 恢复协调器（openAgent 启动时调用一次）：按中断原因区分处理（评审约束 4）。 */
export async function recoverWorkflowRuns(engine, persistence) {
	const runs = await persistence.listRuns();
	const resumed = [];
	const skipped = [];
	for (const item of runs) {
		// 终态（completed/failed/cancelled）：不恢复（用户主动取消与已完结不进恢复）
		if (item.status === "completed" || item.status === "failed" || item.status === "cancelled") continue;
		// running/interrupted：进程崩溃遗留 → journal 回放恢复（scriptHash 不匹配时 core 拒绝 = 版本不兼容 blocked）
		if (item.status === "running" || item.status === "interrupted" || item.status === "waiting_checkpoint") {
			try {
				await engine.resume(item.runId);
				resumed.push(item.runId);
			} catch (error) {
				// core 的 resume 对哈希不匹配抛错 = 版本不兼容：记录 blocked，不静默换版本
				skipped.push({ runId: item.runId, reason: "resume 被拒绝（脚本或环境版本不兼容）", detail: String(error?.message ?? error).slice(0, 120) });
			}
		} else {
			skipped.push({ runId: item.runId, status: item.status });
		}
	}
	return { resumed, skipped };
}

/** 查询运行快照（任务中心/接口展示用） */
export async function workflowRunSnapshot(runId) {
	if (runtime === null) return null;
	return runtime.engine.getRun(runId);
}
