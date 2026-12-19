// P3 Workflow Adapter：Workflow Core 的 AgentSessionRunner 缝合点 → P2 Durable Agent 派发。
// P5.2.3-B（评审 B2/B3）身份链路：Workflow Core 拥有运行身份（manifest.runId 经 runnerFactory ctx 传入），
// Durable Runner 只消费身份，不推测身份；崩溃恢复复用原 invocationId+attempt（dispatchKey 不变），仅显式重试递增 attempt。
// 三层成功语义：整体 ok = Agent 成功 && Skill 成功（产物校验）；任何一层失败向上抛，不得丢弃。
import { createDurableAgentSessionRunner as createInnerDurableRunner, setArtifactReader } from "../agent-execution/runner.mjs";
import { SubagentAgentTools } from "./subagent-tools.mjs";
import { createAgentExecutionPolicy, invocationKeyOf, resolveArtifactPath } from "../agent-execution/policy.mjs";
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
	// P5.3-A：产物校验复用统一解析器（reader 签名改为 (policy, rel, context)，走实例边界与符号链接校验）
	setArtifactReader(async (policy, rel, _context) => {
		const { full } = await resolveArtifactPath(policy, rel);
		return await readFile(full, "utf8");
	});

	return {
		/** core 契约：run(prompt, options?: AgentRunOptions) → AgentExecutionResult */
		async run(prompt, options = {}) {
			// P5.2.3-C1：身份字段全部强制——缺失/不合法即拒绝派发，不回退不推测；
			// label（展示名）与身份字段分离，但节点标识（stepId）仍需稳定 label 提供目录段
			const stepId = options.label;
			if (typeof stepId !== "string" || stepId.length === 0) {
				throw new Error("缺少节点标识：core 未提供 label，拒绝派发（P5.2.3-C1 身份强制）");
			}
			const resolvedRunId = deps.runId;
			const invocationId = options.invocationId;
			if (typeof invocationId !== "string" || invocationId.length === 0) {
				throw new Error("缺少 invocationId：core 未提供调用身份，拒绝派发（P5.2.3-C1 身份强制）");
			}
			if (invocationId.startsWith(resolvedRunId + ":") === false) {
				throw new Error(`invocationId 不归属当前 Run（"${invocationId}" 不以 "${resolvedRunId}:" 开头），拒绝派发`);
			}
			const attempt = options.attempt;
			if (Number.isInteger(attempt) === false || attempt < 1) {
				throw new Error(`attempt 非法（${attempt}）：core 应提供从 1 起的重试序号，拒绝派发（P5.2.3-C1 身份强制）`);
			}
			const invocationKey = invocationKeyOf(invocationId);
			const policy = createAgentExecutionPolicy({
				workspaceId: deps.workspaceId ?? "default",
				workspaceRoot: deps.workspaceRoot,
				runId: resolvedRunId,
				stepId,
				agentId: stepId,
				invocationKey,
				attempt,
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
