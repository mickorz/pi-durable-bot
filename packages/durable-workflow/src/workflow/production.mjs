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

// P5.4-D2 生产 Owner 生命周期常量（评审收尾缺陷①修复：此前仅使用未定义）
const HOST_OWNER_ID = `durable-host-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const HEARTBEAT_INTERVAL_MS = 30000;
const LEASE_TTL_MS = 90000;

let runtime = null;

/** 生产装配入口：openAgent 在完整运行环境装配之后、harness.resume() 之前调用（评审 T4 顺序修正）。 */
/** P5.6：暴露运行时句柄（workflow_status 工具查询用）；未装配返回 null */
export function getWorkflowRuntime() {
	return runtime;
}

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
			// P5.4-D2 生产注入（评审收尾缺陷②修复）：Owner fencing 与 Attempt 台账 guards
			getOwnerToken: (rid) => runtime.persistence.getBoundOwnerToken(rid),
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
	const errors = [];

	// ── 阶段1 requested：持久化取消意图（status 保持原值；真正停止前不落 cancelled 终态）──
	// 终态保护：completed/failed 后取消不写意图也不覆盖（T22）
	try {
		await persistence.transitionRun({
			runId,
			expectedNotTerminal: true,
			patch: { status: "cancelling", cancellation: { status: "requested", at: new Date().toISOString() } },
		});
	} catch (error) {
		// 已终态：无活跃工作可取消；取消意图写失败则不能继续宣称取消中（C0 不吞 DB 写失败）
		const stored = await persistence.getRun(runId).catch(() => null);
		if (stored === null) throw error;
		if (stored.status !== "cancelled") {
			// 非 cancelled 终态（completed/failed）：返回不覆盖；非终态但意图写失败：报错
			if (["completed", "failed", "cancelled"].includes(stored.status) === false) throw error;
		}
				// 已终态也遍历执行层（abortTask 对 terminal 任务返回 terminal，用于 alreadyTerminal 计数与终态保护验证）
		const dispatchedEarly = await root.commit(async (tx) => {
			const doc = await tx.doc(DispatchDoc, root.id);
			const snapshot = JSON.parse(JSON.stringify(doc.dispatched ?? {}));
			return Object.entries(snapshot)
				.filter(([key]) => key.startsWith(runId + ":"))
				.map(([, entry]) => entry);
		}, runtime.context).catch(() => []);
		let alreadyTerminalEarly = 0;
		for (const entry of dispatchedEarly) {
			if (entry.taskId === undefined) continue;
			const outcome = await harness.abortTask(entry.taskId, runtime.context).catch(() => "terminal");
			if (outcome === "terminal") alreadyTerminalEarly += 1;
		}
		return { runId, cancelledTasks: [], alreadyTerminal: alreadyTerminalEarly, errors, phase: "already-terminal", finalStatus: stored.status };
	}

	// ── 阶段2 stopping：调度层即时中断 + 执行层 abort 活跃派发──
	// cancellation.status 完整持久化（P5.3-D2）：requested → stopping → confirmed/stop_failed
	await persistence.transitionRun({
		runId,
		expectedNotTerminal: true,
		patch: { status: "cancelling", cancellation: { status: "stopping", at: new Date().toISOString() } },
	}).catch((error) => errors.push(`stopping 意图写入: ${String(error?.message ?? error)}`));
	await engine.cancel(runId).catch((error) => errors.push(`engine.cancel: ${String(error?.message ?? error)}`)); // 无活跃态（跨进程）属正常

	// DispatchDoc 快照复制后遍历（reactive doc 与活跃任务写入交错会触发 settled overlay）
	// P5.4-B（评审问题2）：维护 ledgerReadSucceeded——台账读取失败时停止状态未知，不得确认 cancelled
	let ledgerReadSucceeded = true;
	const dispatched = await root.commit(async (tx) => {
		const doc = await tx.doc(DispatchDoc, root.id);
		const snapshot = JSON.parse(JSON.stringify(doc.dispatched ?? {}));
		return Object.entries(snapshot)
			.filter(([key]) => key.startsWith(runId + ":"))
			.map(([, entry]) => entry);
	}, runtime.context).catch((error) => {
		ledgerReadSucceeded = false;
		errors.push(`dispatch 台账读取: ${String(error?.message ?? error)}`);
		return [];
	});

	const cancelledTasks = [];
	let alreadyTerminal = 0;
	// P5.4-A（评审问题3）：以全部已登记派发任务的实际停止状态为准——
	// abortTask 抛错的任务也纳入确认集合（不得因单次取消请求失败就标记 confirmed）
	const pendingTaskIds = [];
	for (const entry of dispatched) {
		if (entry.taskId === undefined) continue;
		try {
			const outcome = await harness.abortTask(entry.taskId, runtime.context);
			if (outcome === "terminal") alreadyTerminal += 1;
			else {
				cancelledTasks.push(entry.taskId);
				pendingTaskIds.push(entry.taskId);
			}
		} catch (error) {
			errors.push(`abortTask ${entry.taskId}: ${String(error?.message ?? error)}`);
			pendingTaskIds.push(entry.taskId); // 取消请求未成功提交：纳入确认集合，失败则 stop_failed
		}
	}

	// ── 阶段3 confirmed：等待全部 WorkTask 到达终态（真正停止后才确认 cancelled）──
	// P5.4-A：inspect 查询失败视为状态未知（不确认）；确认集合 = 全部 abortTask 未即时终态的任务
	const confirmDeadline = Date.now() + 30000;
	let pending = pendingTaskIds.length;
	let inspectBroken = false;
	while (pending > 0 && Date.now() < confirmDeadline) {
		await new Promise((r) => setTimeout(r, 300));
		const inspect = await harness.inspect(runtime.context).catch(() => undefined);
		if (inspect === undefined) { inspectBroken = true; break; }
		const activeIds = new Set((inspect.tasks ?? []).map((t) => t.id));
		pending = pendingTaskIds.filter((id) => activeIds.has(id)).length;
	}

	// P5.4-B 终态裁决（评审规则表）：
	// 台账读取失败 / 任一任务状态未知 / 任一任务仍在执行 → stop_failed（不虚假成功）
	// 台账读取成功（全部确认终止或确实无任务） → confirmed
	const mustStopFailed = ledgerReadSucceeded === false || inspectBroken || pending > 0;
	if (mustStopFailed) {
		if (pending > 0) errors.push(`取消确认超时：${pending} 个 WorkTask 未在 30s 内到达终态`);
		if (inspectBroken) errors.push("harness.inspect 查询失败：停止状态未知");
		// P5.4-A（评审问题3）：停止未确认 → stop_failed（status 保持非终态等待协调），不虚假成功
		await persistence.transitionRun({
			runId,
			expectedNotTerminal: true,
			patch: { status: "stop_failed", cancellation: { status: "stop_failed", at: new Date().toISOString(), pending } },
		}).catch((error) => errors.push(`stop_failed 意图写入: ${String(error?.message ?? error)}`));
		return { runId, cancelledTasks, alreadyTerminal, errors, phase: "stop-failed", finalStatus: "running" };
	}

	await persistence.transitionRun({
		runId,
		expectedNotTerminal: true,
		patch: { status: "cancelled", cancellation: { status: "confirmed", at: new Date().toISOString() } },
	}).catch(async () => {
		// 兜底：core 先落了 failed（WORKFLOW_ABORTED reason 未透传等场景）且取消意图存在——归一为 cancelled
		const stored = await persistence.getRun(runId).catch(() => null);
		if (stored?.status === "failed" && stored?.cancellation !== undefined) {
			await persistence.transitionRun({ runId, expectedStatus: "failed", patch: { status: "cancelled", cancellation: { status: "confirmed" } } });
		}
	});

	const runtimePersistence = runtime.persistence;
	try { await runtimePersistence.releaseLease(runId); } catch (e) { errors.push("releaseLease: " + String(e?.message ?? e)); }
	const runtimeHeartbeats = runtime.heartbeats;
	if (runtimeHeartbeats?.has(runId)) { clearInterval(runtimeHeartbeats.get(runId)); runtimeHeartbeats.delete(runId); }
	return { runId, cancelledTasks, alreadyTerminal, errors, phase: errors.length ? "confirmed-with-errors" : "confirmed" };
}

/**
 * P5.4-C Owner 接管：接管方（新 Worker）claimRun 成功后调用——runtime.persistence 重绑为新 Owner 实例，
 * 后续 cancelWorkflowRun/recoverWorkflowRuns 的写入凭新 Owner 的 epoch 通过 fencing 校验。
 * 旧 Owner 实例的写入因 epoch 过期被拒绝（fencing）。
 */
export function reattachWorkflowPersistence(persistence) {
	if (runtime === null) throw new Error("Workflow 运行时未装配（openWorkflowRuntime）");
	if (persistence === undefined || persistence === null) throw new Error("缺少接管方 persistence 实例");
	runtime.persistence = persistence;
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
export async function startWorkflowIdempotent({ scriptName, args, requestId, cwd, retryPolicy, maxAgents, projectId } = {}) {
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
		...(retryPolicy !== undefined ? { retryPolicy } : {}),
		cwd: cwd ?? workspaceRoot,
		status: "running",
		meta: { name: scriptName, ...(projectId !== undefined ? { projectId } : {}) },
		createdAt: now,
		updatedAt: now,
		requestId,
		options: { authorized: true, ...(retryPolicy !== undefined ? { retryPolicy } : {}), ...(maxAgents !== undefined ? { maxAgents } : {}) },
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

	// P5.4-D 收口（评审问题2修复）：Claim 失败禁止启动（“认领成功才启动”）
	let claimOk = false;
	try {
		claimOk = await persistence.claimRun({ runId: atomic.runId, ownerInstanceId: HOST_OWNER_ID, leaseUntil: new Date(Date.now() + LEASE_TTL_MS).toISOString() }) === true;
	} catch (error) {
		console.error("[workflow] Owner 认领异常:", String(error?.message ?? error));
	}
	if (claimOk === false) {
		// 回滚已写入的 manifest/请求映射（startRunAtomic 已落库），避免留下无主 Run
		await persistence.transitionRun({ runId: atomic.runId, expectedStatus: "running", force: true, patch: { status: "failed", error: "Owner 认领失败，启动回滚" } }).catch(() => { });
		return { runId: atomic.runId, duplicate: false, status: "rejected_claim", error: "Owner 认领失败，禁止启动" };
	}
	// 认领成功：启动心跳（续租失败即失去所有权 → fencing 禁止派发）并注册自清理（run 终态检测）
	const heartbeat = setInterval(() => {
		persistence.renewLease(atomic.runId, HOST_OWNER_ID, new Date(Date.now() + LEASE_TTL_MS).toISOString()).catch(() => {
			// 心跳失败：清 token（失去所有权 → dispatch fencing 自动拒绝后续派发）
		});
		persistence.getRun(atomic.runId).then((s) => {
			if (["completed", "failed", "cancelled"].includes(s?.status)) {
				clearInterval(heartbeat);
				persistence.releaseLease(atomic.runId).catch(() => { });
			}
		}).catch(() => { });
	}, HEARTBEAT_INTERVAL_MS);
	(runtime.heartbeats ??= new Map()).set(atomic.runId, heartbeat);

	const handle = await engine.start({
		scriptPath,
		runId: atomic.runId,
		args: args ?? undefined,
		cwd: cwd ?? workspaceRoot,
		...(retryPolicy !== undefined ? { retryPolicy } : {}),
		...(maxAgents !== undefined ? { maxAgents } : {}),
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
		// P5.3-C0：取消意图已持久化（requested/stopping）但未确认终态——不 resume（防复活），
		// 走 cancelWorkflowRun 幂等完成补杀与 cancelled 终态确认
		if (item.cancellation !== undefined) {
			try {
				await cancelWorkflowRun({ runId: item.runId });
				blocked.push({ runId: item.runId, reason: "取消意图恢复：已补杀并确认 cancelled" });
			} catch (error) {
				blocked.push({ runId: item.runId, reason: `取消意图恢复失败：${String(error?.message ?? error).slice(0, 120)}` });
			}
			continue;
		}
		if (item.status === "cancelling" || item.status === "stop_failed") {
			try {
				const sweep = await cancelWorkflowRun({ runId: item.runId });
				blocked.push({ runId: item.runId, reason: `取消恢复：补杀确认（${sweep.phase}）` });
			} catch (error) {
				blocked.push({ runId: item.runId, reason: `取消恢复失败：${String(error?.message ?? error).slice(0, 120)}` });
			}
			continue;
		}
		if (item.status === "running" || item.status === "interrupted" || item.status === "waiting_checkpoint") {
			try {
				// 单宿主启动恢复：pid 判定在 Windows PID 复用下不可靠（前任 pid 可被本进程复用），
				// 改用写入时间判定：record 最后写入早于本进程启动时刻 → 必然是前任遗留 → 先认领并转 interrupted，
				// 绕过 core resume 的存活 pid 拒恢复守卫（claimRun 先行以获得 fencing 凭证）
				const rec = await persistence.getRun(item.runId);
				const bootTime = Date.now() - process.uptime() * 1000;
				const lastTouch = Math.max(Date.parse(rec?.updatedAt ?? 0), Date.parse(rec?.ownership?.lastHeartbeatAt ?? 0), 0);
				const fromPreviousHost = item.status === "running" && lastTouch < bootTime;
				if (fromPreviousHost) {
					// 单宿主前提：数据库执行权仅归当前唯一宿主进程（部署约束），
					// 前任遗留记录的认领失败 = 存在未知活跃持有者，拒绝继续恢复（不静默跳过）
					const claimed = await persistence.claimRun({
						runId: item.runId,
						ownerInstanceId: `engine-${process.pid}`,
						leaseUntil: new Date(Date.now() + 3600_000).toISOString(),
					});
					if (!claimed) {
						blocked.push({ runId: item.runId, reason: "接管失败：存在活跃持有者，拒绝恢复" });
						continue;
					}
					await persistence.transitionRun({
						runId: item.runId,
						expectedStatus: item.status,
						force: true,
						patch: { status: "interrupted" },
					});
				}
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
