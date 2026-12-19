// P5.1 生产装配：WorkflowEngine 服务级单例 + 原子启动 + 恢复协调器（P5.2.1 修订版）。
// 生命周期（评审约束 2）：Harness/WorkflowEngine/WorkflowPersistence/Runner 工厂 = 服务级单例；
// RunContext = 每个 Workflow Run 独立（RunContext 通过 persistence.activeRunId 由真实运行实例传递，禁止全局 latestRunId 推导）。
// 启动原子性（评审 T1）：startRunAtomic 单 commit 完成「requestId 查重 → run manifest → 请求映射」；engine.start 采纳既有 runId。
// 脚本安全（评审 T7 附带）：脚本路径必须落在授权的 workflows 目录内。
import { createWorkflowEngine, hashContent } from "@pi-agentic-workflow/core";
import { DispatchDoc } from "../agent-execution/dispatch.mjs";
import { DurableWorkflowPersistence, PersistenceConflictError } from "./durable-persistence.mjs";
// P5.2.1（评审 T2）：生产使用 P3 Workflow Adapter（lib/workflow/durable-runner.mjs）对接 Workflow Core，
// 而非 P2 底层执行 Runner（lib/agent-execution/runner.mjs）——两者契约不同（AgentRunOptions vs policy 派发）。
import { createDurableAgentSessionRunner as createWorkflowCoreAdapterRunner } from "../workflow/durable-runner.mjs";
import { setPolicyRootId, setModuleWorkspaceRoot } from "./subagent-tools.mjs";
import { join } from "node:path";

let runtime = null;

/** 生产装配入口：openAgent 在完整运行环境装配之后、harness.resume() 之前调用（评审 T4 顺序修正）。 */
export async function openWorkflowRuntime({ harness, root, models, workspaceRoot, modelRef, context, defaultScriptDir }) {
	if (runtime !== null) return runtime;
	setPolicyRootId(root.id);
	setModuleWorkspaceRoot(workspaceRoot);

	const persistence = new DurableWorkflowPersistence(root, context);

	// Runner 工厂：Workflow Core 每次执行 run 时调用（P5.2.3-B：ctx.runId 为 core manifest 的持久化 RunId，直接透传，不推测）
	const runnerFactory = ({ runId, cwd } = {}) =>
		createWorkflowCoreAdapterRunner({
			harness,
			root,
			models,
			workspaceRoot,
			modelRef,
			context,
			persistence,
			runId,
			workspaceId: "main",
			defaultCwd: cwd,
		});

	const engine = createWorkflowEngine({
		persistence,
		runnerFactory,
		baseDir: workspaceRoot,
	});

	runtime = { engine, persistence, runnerFactory, workspaceRoot, harness, root, context, defaultScriptDir: defaultScriptDir ?? join(workspaceRoot, ".opencode/workflows") };
	return runtime;
}

/**
 * P5.3-B 统一取消传播入口（评审三层取消原则）。
 * 调度层：core manifest 终态 cancelled（后续节点不再派发）+ engine.cancel 中断 attempt 循环；
 * 执行层：abort 该 run 的活跃 WorkTask（WorkTask.abort 兜底显式取消子会话 generation/工具）；
 * 持久化层：pi-durable aborted 终态与 core cancelled 均已落库，重启后恢复协调器跳过、不复活。
 * @returns {{ runId: string, cancelledTasks: string[], alreadyTerminal: number }}
 */
export async function cancelWorkflowRun({ runId } = {}) {
	if (runtime === null) throw new Error("Workflow 运行时未装配（openWorkflowRuntime）");
	if (!runId) throw new Error("缺少 runId");
	const { engine, persistence, harness, root } = runtime;

	// 调度层（持久化意图优先）：终态 cancelled；恢复协调器与 engine.resume 均拒绝已取消 run
	await persistence.transitionRun({
		runId,
		expectedNotTerminal: true, // 终态保护：completed/failed 后取消不覆盖终态（T22）
		patch: { status: "cancelled", error: "用户取消" },
	}).catch(() => { }); // 已终态等场景由后续 abort 保证执行层取消仍发生

	// 调度层：同进程即时中断 attempt 循环与等待（跨进程重启场景由终态持久化兜底）
	await engine.cancel(runId).catch(() => { }); // 引擎无活跃态（跨进程）属正常

	// 执行层：从派发台账（DispatchDoc）找该 run 的活跃派发并 abort（自底向上停子会话后落 WorkTask 终态）
	// 注意：run 仍在跑时 doc 是 reactive 对象，须先快照复制再遍历（遍历中与其他任务写入交错会触发 settled overlay）
	const dispatched = await root.commit(async (tx) => {
		const doc = await tx.doc(DispatchDoc, root.id);
		const snapshot = JSON.parse(JSON.stringify(doc.dispatched ?? {}));
		return Object.entries(snapshot)
			.filter(([key]) => key.startsWith(runId + ":"))
			.map(([, entry]) => entry);
	}, runtime.context);

	const cancelledTasks = [];
	let alreadyTerminal = 0;
	for (const entry of dispatched) {
		if (entry.taskId === undefined) continue;
		const outcome = await harness.abortTask(entry.taskId, runtime.context);
		if (outcome === "terminal") alreadyTerminal += 1;
		else cancelledTasks.push(entry.taskId);
	}
	return { runId, cancelledTasks, alreadyTerminal };
}

/** 脚本路径校验：必须落在授权 workflows 目录内（评审 T7 附带项）。 */
export function resolveAuthorizedScriptPath(scriptName) {
	if (runtime === null) throw new Error("Workflow 运行时未装配");
	const raw = String(scriptName ?? "").trim();
	if (!raw || raw.includes("..") || raw.includes("/") || raw.includes("\\")) {
		throw new Error("script 必须是授权 workflows 目录内的脚本文件名");
	}
	const full = join(runtime.defaultScriptDir, raw);
	const authorized = join(runtime.workspaceRoot, ".opencode/workflows");
	if (!full.startsWith(authorized + "\\") && !full.startsWith(authorized + "/") && full !== authorized) {
		throw new Error("脚本路径越出授权 workflows 目录");
	}
	return full;
}

/** 启动幂等入口（原子）：startRunAtomic 单 commit 完成查重与 manifest 写入；engine.start 采纳既有 runId。 */
export async function startWorkflowIdempotent({ scriptName, args, requestId, cwd } = {}) {
	if (runtime === null) throw new Error("Workflow 运行时未装配（openWorkflowRuntime）");
	const { engine, persistence, workspaceRoot } = runtime;
	const scriptPath = resolveAuthorizedScriptPath(scriptName);
	const { readFile } = await import("node:fs/promises");
	const scriptHash = hashContent(await readFile(scriptPath, "utf8"));

	const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
	// P5.2.3-C3 修复：此处曾误用 core 的 createManifest(baseDir, manifest)（磁盘写函数，单参数调用即崩），
	// 生产入口从未真实跑通；manifest 直接构造，落库由 persistence.startRunAtomic 原子完成
	const now = new Date().toISOString();
	const manifest = {
		runId,
		scriptPath,
		scriptHash,
		argsHash: null,
		args: args ?? undefined,
		cwd: cwd ?? workspaceRoot,
		status: "running",
		meta: { name: scriptName },
		createdAt: now,
		updatedAt: now,
		requestId,
		options: { authorized: true },
	};

	let atomic;
	try {
		atomic = await persistence.startRunAtomic({ requestId, manifest });
	} catch (error) {
		if (error instanceof PersistenceConflictError && error.kind === "RUNNING") {
			return { runId: null, duplicate: true, status: "rejected_running", error: error.message };
		}
		throw error;
	}

	if (atomic.duplicate) {
		return { runId: atomic.runId, duplicate: true, status: atomic.status };
	}

	const handle = await engine.start({
		scriptPath,
		runId: atomic.runId,
		args: args ?? undefined,
		cwd: cwd ?? workspaceRoot,
	});
	return { runId: atomic.runId, duplicate: false, status: handle ? "running" : "running" };
}

/** 恢复协调器（openAgent 在完整装配后调用；评审 T4：blocked 持久化 + 错误分类）。 */
export async function recoverWorkflowRuns(engine, persistence) {
	const runs = await persistence.listRuns();
	const resumed = [];
	const blocked = [];
	for (const item of runs) {
		if (item.status === "completed" || item.status === "failed") continue;
		// P5.3-B4 重启协调：cancelled run 的派发若在取消传播完成前被强杀，重启后补杀（幂等），保证不复活
		if (item.status === "cancelled") {
			try {
				const sweep = await cancelWorkflowRun({ runId: item.runId });
				if (sweep.cancelledTasks.length > 0) blocked.push({ runId: item.runId, reason: `cancelled 补杀 ${sweep.cancelledTasks.length} 个未及取消的派发` });
			} catch { /* runtime 未装配等场景：无活跃派发可杀 */ }
			continue;
		}
		if (item.status === "running" || item.status === "interrupted" || item.status === "waiting_checkpoint") {
			try {
				await engine.resume(item.runId);
				resumed.push(item.runId);
			} catch (error) {
				// 版本不兼容 = blocked（持久化标记，不静默换版本）；其余异常记录原因供人工处理
				const message = String(error?.message ?? error);
				const reason = message.includes("哈希") || message.includes("hash") ? "版本不兼容" : "恢复异常";
				blocked.push({ runId: item.runId, reason, detail: message.slice(0, 160) });
				await persistence.transitionRun({
					runId: item.runId,
					expectedStatus: item.status,
					force: true,
					patch: { status: "interrupted", error: `blocked（${reason}）：${message.slice(0, 120)}` },
				}).catch(() => { });
			}
		} else {
			blocked.push({ runId: item.runId, reason: `未知状态 ${item.status}（不恢复）` });
		}
	}
	return { resumed, blocked };
}
