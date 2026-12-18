// P3 Workflow Adapter：Workflow Core 的 AgentSessionRunner 缝合点 → P2 Durable Agent 派发。
// P5.2.3-B（评审 B2/B3）身份链路：Workflow Core 拥有运行身份（manifest.runId 经 runnerFactory ctx 传入），
// Durable Runner 只消费身份，不推测身份；崩溃恢复复用原 invocationId+attempt（dispatchKey 不变），仅显式重试递增 attempt。
// 三层成功语义：整体 ok = Agent 成功 && Skill 成功（产物校验）；任何一层失败向上抛，不得丢弃。
import { createDurableAgentSessionRunner as createInnerDurableRunner, setArtifactReader } from "../agent-execution/runner.mjs";
import { SubagentAgentTools } from "./subagent-tools.mjs";
import { createAgentExecutionPolicy } from "../agent-execution/policy.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export { setArtifactReader };

/**
 * 构造绑定 Durable 的 AgentSessionRunner。
 * @param {object} deps
 * @param {object} deps.harness          pi-durable Harness（1.8.0，已 resume）
 * @param {object} deps.root             root 会话（派发记录）
 * @param {object} deps.models           pi-ai Models
 * @param {object} deps.persistence      DurableWorkflowPersistence
 * @param {string} deps.workspaceRoot    工作区根目录
 * @param {string} deps.modelRef         子 Agent 模型 { provider, modelId }
 * @param {object} deps.context          pi-durable Context
 * @param {string} deps.runId            Workflow 运行身份（P5.2.3-B：必填，由宿主 runnerFactory 从 core ctx.runId 透传；缺省即抛，不推测）
 * @param {string} deps.workspaceId      工作区标识（可选）
 */
export function createDurableAgentSessionRunner(deps) {
	if (typeof deps.runId !== "string" || deps.runId.length === 0) {
		throw new Error("缺少运行身份：createDurableAgentSessionRunner 需要宿主传入 runId（P5.2.3-B 身份链路，默认拒绝）");
	}
	const inner = createInnerDurableRunner({
		harness: deps.harness,
		root: deps.root,
		models: deps.models,
		persistence: deps.persistence,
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
			// P5.2.3-B 身份：runId 来自宿主装配（core manifest），invocationId/attempt 来自 core 每次调用的 run options；
			// 崩溃恢复时 core 重放同一 invocationId（dispatchKey 不变 → 幂等命中原派发），仅显式重试递增 attempt（新 dispatchKey）
			const stepId = options.label ?? `agent-${Date.now()}`;
			const resolvedRunId = deps.runId;
			const invocationId = options.invocationId ?? `${resolvedRunId}:${stepId}`;
			const attempt = options.attempt ?? 1;
			const policy = createAgentExecutionPolicy({
				workspaceId: deps.workspaceId ?? "default",
				workspaceRoot: deps.workspaceRoot,
				runId: resolvedRunId,
				stepId,
				agentId: stepId,
				timeoutMs: 600000,
			});
			if (options.signal !== undefined) policy.cancelSignal = options.signal;

			const dispatchKey = `${invocationId}:${attempt}`;
			const result = await inner.run(prompt, { policy, dispatchKey, expectedArtifacts: options.expectedArtifacts ?? [] });

			if (!result.ok) {
				// 三层成功语义：整体 ok = Agent 成功 && Skill 成功（产物校验）；任何一层失败都向上抛，不得丢弃
				throw new Error(`节点执行失败（agent=${result.agentSucceeded} skill=${result.skillSucceeded}）：` + (result.error ?? result.reportText ?? "无报告"));
			}
			return { type: "text", value: result.reportText, sessionId: result.conversationId };
		},
	};
}

// stepId 在 run 内定义（label 去重），此处仅为占位说明
