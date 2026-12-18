// P3 Workflow Adapter：Workflow Core 的 AgentSessionRunner 缝合点 → P2 Durable Agent 派发。
// RunContext：runId 优先取 persistence.latestRunId（服务级单例动态获取），回退 label 与 deps.runId。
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
 * @param {object} deps.persistence      DurableWorkflowPersistence（runId 动态获取用）
 * @param {string} deps.workspaceRoot    工作区根目录
 * @param {string} deps.modelRef         子 Agent 模型 { provider, modelId }
 * @param {object} deps.context          pi-durable Context
 * @param {string} deps.runId            回退用的运行实例（可选）
 * @param {string} deps.workspaceId      工作区标识（可选）
 */
export function createDurableAgentSessionRunner(deps) {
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
			// RunContext 解析：label（core 节点标签）→ persistence.latestRunId（服务级最新活动 run）→ deps.runId（回退）
			const stepId = options.label ?? `agent-${Date.now()}`;
			// RunContext：deps.runId（宿主装配传入的真实 runId）优先，回退 label
			const resolvedRunId = deps.runId ?? options.label ?? deps.persistence?.latestRunId;
			const policy = createAgentExecutionPolicy({
				workspaceId: deps.workspaceId ?? "default",
				workspaceRoot: deps.workspaceRoot,
				runId: resolvedRunId,
				stepId,
				agentId: stepId,
				timeoutMs: 600000,
			});
			if (options.signal !== undefined) policy.cancelSignal = options.signal;

			const dispatchKey = `${resolvedRunId}:${stepId}:0:1`;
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
