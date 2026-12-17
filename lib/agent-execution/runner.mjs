// P2 Durable Agent Session Runner：实现 pi-agentic-workflow core 的 AgentSessionRunner 缝合点。
// run(prompt, options) → 事务化派发（子会话 + WorkTask 原子创建）→ 等待结果 → 三层成功语义判定 → AgentExecutionResult。
import { createWorkflowStepInTx, WorkTask, AnchorTask, setArtifactReader } from "./work-task.mjs";
import { dispatchInTx, DispatchDoc } from "./dispatch.mjs";
import { createPolicyToolsExtension } from "./tools-extension.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export { setArtifactReader };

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
	const { harness, root, models, workspaceRoot, modelRef, context } = deps;

	return {
		/** core 的 AgentSessionRunner 契约：run(prompt, options) → AgentExecutionResult */
		async run(prompt, options = {}) {
			const policy = options.policy;
			if (!policy) throw new Error("缺少 AgentExecutionPolicy（options.policy）");
			const dispatchKey = options.dispatchKey ?? `${policy.runId}:${policy.stepId}:${policy.agentId}:1`;
			const expectedArtifacts = options.expectedArtifacts ?? [];

			const toolsExtension = createPolicyToolsExtension(policy, workspaceRoot);

			// 事务化派发：WorkTask + 子会话 + 派发记录，同一 commit
			const dispatch = await dispatchInTx(root, dispatchKey, async (tx) => {
				return createWorkflowStepInTx(tx, {
					WorkTask, AnchorTask, toolsExtension, model: modelRef, cwd: workspaceRoot,
				}, { dispatchKey, prompt, policy, expectedArtifacts });
			}, context);

			// 等待驱动任务完成（重试/恢复由 WorkTask 自身的状态机与 pi-durable 恢复机制保证）
			const task = await harness.waitForTask(dispatch.taskId, context);
			const outcome = task?.state?.outcome ?? {};
			const stepResult = outcome.result ?? { ok: false, reportText: "", artifacts: {}, error: "结果缺失" };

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

