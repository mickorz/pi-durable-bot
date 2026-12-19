// P5.1 生产装配：WorkflowEngine 服务级单例 + 原子启动 + 恢复协调器（P5.2.1 修订版）。
// 生命周期（评审约束 2）：Harness/WorkflowEngine/WorkflowPersistence/Runner 工厂 = 服务级单例；
// RunContext = 每个 Workflow Run 独立（RunContext 通过 persistence.activeRunId 由真实运行实例传递，禁止全局 latestRunId 推导）。
// 启动原子性（评审 T1）：startRunAtomic 单 commit 完成「requestId 查重 → run manifest → 请求映射」；engine.start 采纳既有 runId。
// 脚本安全（评审 T7 附带）：脚本路径必须落在授权的 workflows 目录内。
import { createWorkflowEngine, hashContent } from "@pi-agentic-workflow/core";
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

	runtime = { engine, persistence, runnerFactory, workspaceRoot, defaultScriptDir: defaultScriptDir ?? join(workspaceRoot, ".opencode/workflows") };
	return runtime;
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
		if (item.status === "completed" || item.status === "failed" || item.status === "cancelled") continue;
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
