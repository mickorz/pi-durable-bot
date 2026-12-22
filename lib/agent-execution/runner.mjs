// P2 Durable Agent Session Runner：实现 pi-agentic-workflow core 的 AgentSessionRunner 缝合点。
// run(prompt, options) → 事务化派发（子会话 + WorkTask 原子创建）→ 等待结果 → 三层成功语义判定 → AgentExecutionResult。
import { createWorkflowStepInTx, WorkTask, AnchorTask, setArtifactReader } from "./work-task.mjs";
import { SubagentAgentTools } from "../workflow/subagent-tools.mjs";
import { dispatchInTx, DispatchDoc } from "./dispatch.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export { setArtifactReader };

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** Attempt 超时/取消信号异常（旧任务实际终止后抛出，core 据此决定重试策略） */
class AttemptCancelledError extends Error {
	/**
	 * P5.4-A StopOutcome 语义（core 据此决定重试）：
	 * - confirmed=true（旧任务已确认终态）→ core 可安全重试
	 * - confirmed=false（停止未确认）→ core 禁止重试（unconfirmed，待协调）
	 * - notDispatched=true（派发前拦截，无副作用）→ core 可安全重试
	 */
	constructor(reason, { confirmed = false, notDispatched = false } = {}) {
		super(`Attempt 已取消：${reason}${notDispatched ? "（派发前拦截）" : "（旧任务已实际终止）"}`);
		this.name = "AttemptCancelledError";
		this.cancelled = true;
		this.stopConfirmed = confirmed;
		this.notDispatched = notDispatched;
	}
}

/**
 * P5.3-C0：Attempt 级超时取消——等待 WorkTask 终态，或所属信号（core 超时/取消）先到达。
 * 信号先到时执行层取消：abortTask 自底向上停子会话 → 轮询确认旧任务终态 → 才抛错。
 * 保证"Attempt 1 实际停止后，Attempt 2 才开始"（避免双跑的重复模型费用与外部副作用）。
 */
async function waitForTaskOrCancel(harness, taskId, context, signal) {
	if (signal === undefined) return harness.waitForTask(taskId, context);
	// P5.3-D1：注册监听前先检查——信号可能在调用前已 abort（如 core 超时后 Adapter 才进入），
	// 此时旧任务必须实际终止后才返回，不能错过取消事件
	if (signal.aborted) return abortExistingTask(harness, taskId, context);
	let onAbort;
	const aborted = new Promise((_resolve, reject) => {
		onAbort = () => reject(new AttemptCancelledError("signal"));
	});
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([harness.waitForTask(taskId, context), aborted]);
	} catch (error) {
		if ((error instanceof AttemptCancelledError) === false) throw error;
		return abortExistingTask(harness, taskId, context);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

/** 执行层取消：停旧 WorkTask（abortTask 自底向上停子会话）→ 确认终态 → 抛取消错误（core 才会派发 Attempt 2） */
async function abortExistingTask(harness, taskId, context) {
	await harness.abortTask(taskId, context).catch(() => { });
	const deadline = Date.now() + 15000;
	while (Date.now() < deadline) {
		const record = await harness.getTask(taskId, context).catch(() => undefined);
		if (record?.state?.status === "terminal") {
			throw new AttemptCancelledError("旧任务已确认终止", { confirmed: true });
		}
		await sleepMs(200);
	}
	throw new Error("Attempt 取消确认超时：旧任务 15s 内未到达终态（stopConfirmed=false，core 应禁止重试）");
}

/**
 * 构造绑定 Durable 的 AgentSessionRunner。
 * @param {object} deps
 * @param {object} deps.harness          pi-durable Harness（1.8.0，宿主已 resume）
 * @param {object} deps.root             宿主 root 会话（派发记录所在）
 * @param {object} deps.models           pi-ai Models（faux 或真实）
 * @param {string} deps.workspaceRoot    工作区根目录
 * @param {string} deps.modelRef         子 Agent 模型引用 { provider, modelId }
 * @param {object} deps.context          pi-durable Context
 */
export function createDurableAgentSessionRunner(deps) {
	const { harness, root, models, workspaceRoot, modelRef, context, persistence } = deps;

	return {
		/** core 的 AgentSessionRunner 契约：run(prompt, options) → AgentExecutionResult */
		async run(prompt, options = {}) {
			const policy = options.policy;
			if (!policy) throw new Error("缺少 AgentExecutionPolicy（options.policy）");
			const dispatchKey = options.dispatchKey ?? `${policy.runId}:${policy.stepId}:${policy.agentId}:1`;
			const expectedArtifacts = options.expectedArtifacts ?? [];


			// P5.3-D1：派发前检查——信号已 abort（core 超时/取消后 Adapter 才进入）则不派发旧 Attempt
			if (policy.cancelSignal?.aborted) {
				throw new AttemptCancelledError("派发前检查：所属信号已取消", { confirmed: true, notDispatched: true });
			}
			// 事务化派发：WorkTask + 子会话 + 派发记录，同一 commit
			// （dispatchInTx 内含原子取消判定：所属 Run 已取消/取消中即拒绝创建，P5.3-C0）
			const dispatch = await dispatchInTx(root, dispatchKey, async (tx) => {
				return createWorkflowStepInTx(tx, {
					WorkTask, AnchorTask, SubagentAgentTools, model: modelRef, cwd: workspaceRoot, rootConversationId: root.id,
				}, { dispatchKey, prompt, policy, expectedArtifacts });
			}, context, {
				// P5.4-D2：Owner fencing 与 Attempt 台账同事务（guards 由宿主 runnerFactory 注入）
				ownerToken: options.ownerToken,
				attemptInfo: options.attemptInfo,
			});

			// 等待驱动任务完成；Attempt 超时/取消信号到达时执行层取消：
			// 停止旧 WorkTask（abortTask 自底向上停子会话）→ 确认终止 → 才向 core 返回失败（core 再决定重试）
			let task = undefined;
			let attemptCancelled = false;
			try {
				task = await waitForTaskOrCancel(harness, dispatch.taskId, context, policy.cancelSignal);
			} catch (error) {
				if ((error instanceof AttemptCancelledError) === false) throw error;
				attemptCancelled = true;
				task = undefined; // 旧任务已确认终止（abortExistingTask 已确认终态）
			}
			const outcome = task?.state?.outcome ?? {};
			const stepResult = outcome.result ?? { ok: false, reportText: "", artifacts: {}, error: attemptCancelled ? "Attempt 已取消/超时" : "结果缺失" };

			// 三层成功语义：Agent 执行成功（报告有文本）→ Skill 执行成功（产物校验）→ 节点成功由上层持久化保证
			const agentOk = Boolean(stepResult.reportText) && stepResult.reportText.indexOf("未产生回答") === -1;
			const skillOk = stepResult.ok === true;
			return {
				ok: outcome.status === "completed" && agentOk && skillOk,
				agentSucceeded: agentOk,
				skillSucceeded: skillOk,
				taskOutcome: outcome.status,
				reportText: stepResult.reportText,
				artifacts: stepResult.artifacts,
				error: stepResult.error,
				duplicate: dispatch.duplicate,
			taskId: dispatch.taskId,
			conversationId: dispatch.conversationId,
			};
		},
	};
}

