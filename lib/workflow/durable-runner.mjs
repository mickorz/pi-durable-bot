// P3 Durable Agent Session Runner：core 的 AgentSessionRunner 缝合点 → P2 Durable Agent Adapter。
// 职责：把 core 的 AgentRunOptions（label/agentType/model/signal）翻译为 AgentExecutionPolicy 并驱动 P2 派发。
import { createDurableAgentSessionRunner as createInnerDurableRunner, setArtifactReader } from "../agent-execution/runner.mjs";
import { createAgentExecutionPolicy } from "../agent-execution/policy.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export { setArtifactReader };

/**
 * 构造适配 core AgentSessionRunner 契约的 Durable 实现。
 * @param {object} deps
 * @param {object} deps.harness       pi-durable Harness（1.8.0，已 resume）
 * @param {object} deps.root          root 会话（派发记录）
 * @param {object} deps.models        pi-ai Models
 * @param {string} deps.workspaceRoot 工作区根
 * @param {string} deps.modelRef      子 Agent 模型 { provider, modelId }
 * @param {object} deps.context       pi-durable Context
 * @param {string} deps.runId         Workflow 运行实例（policy 维度）
 */
export function createDurableAgentSessionRunner(deps) {
	const inner = createInnerDurableRunner({
		harness: deps.harness,
		root: deps.root,
		models: deps.models,
		workspaceRoot: deps.workspaceRoot,
		modelRef: deps.modelRef,
		context: deps.context,
	});
	setArtifactReader(async (relPath) => {
		try { return await readFile(join(deps.workspaceRoot, relPath), "utf8"); } catch { return null; }
	});

	return {
		/** core 契约：run(prompt, options?: AgentRunOptions) → AgentExecutionResult */
		async run(prompt, options = {}) {
			const stepId = options.label ?? `agent-${Date.now()}`;
			const policy = createAgentExecutionPolicy({
				workspaceId: deps.workspaceId ?? "default",
				runId: deps.runId,
				stepId,
				agentId: stepId,
				timeoutMs: 600000,
			});
			if (options.signal !== undefined) policy.cancelSignal = options.signal;

			const dispatchKey = `${deps.runId}:${stepId}:0:1`;
			const result = await inner.run(prompt, { policy, dispatchKey, expectedArtifacts: options.expectedArtifacts ?? [] });

			if (!result.agentSucceeded) {
				throw new Error(`子 Agent 执行失败：${result.error ?? result.reportText ?? "无报告"}`);
			}
			return { type: "text", value: result.reportText, sessionId: result.conversationId };
		},
	};
}
