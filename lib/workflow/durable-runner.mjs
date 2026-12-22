// P3 Workflow Adapter：Workflow Core 的 AgentSessionRunner 缝合点 → P2 Durable Agent 派发。
// P5.2.3-B（评审 B2/B3）身份链路：Workflow Core 拥有运行身份（manifest.runId 经 runnerFactory ctx 传入），
// Durable Runner 只消费身份，不推测身份；崩溃恢复复用原 invocationId+attempt（dispatchKey 不变），仅显式重试递增 attempt。
// 三层成功语义：整体 ok = Agent 成功 && Skill 成功（产物校验）；任何一层失败向上抛，不得丢弃。
import { createDurableAgentSessionRunner as createInnerDurableRunner, setArtifactReader } from "../agent-execution/runner.mjs";
import { SubagentAgentTools } from "./subagent-tools.mjs";
import { createAgentExecutionPolicy, invocationKeyOf, resolveArtifactPath } from "../agent-execution/policy.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WorkflowError, WorkflowErrorCode } from "@pi-agentic-workflow/core";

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
			// P5.4-D2：Owner fencing 与 Attempt 台账 guards——宿主注入 getOwnerToken 时启用；
			// 测试装配（无 getOwnerToken）保持旧行为，避免台账/检查改变既有语义
			const ownerToken = deps.getOwnerToken?.(resolvedRunId);
			const guards = ownerToken === undefined ? {} : { ownerToken, attemptInfo: { invocationId, attempt } };
			const result = await inner.run(prompt, { policy, dispatchKey, expectedArtifacts: options.expectedArtifacts ?? [], ...guards });
			// P5.4-E：Attempt 台账终态推进（WorkTask 已终态，root 空闲，无死锁风险）——仅在 ownerToken 启用时执行
			if (ownerToken !== undefined) {
				try {
					await deps.root.commit(async (tx) => {
						const { AttemptDoc } = await import("./durable-persistence.mjs");
						const aDoc = await tx.doc(AttemptDoc, deps.root.id);
						const existing = aDoc.attempts[dispatchKey] ?? {};
						aDoc.attempts[dispatchKey] = { ...existing, status: result.taskOutcome === "completed" ? "succeeded" : "failed", finishedAt: new Date().toISOString() };
					}, deps.context);
				} catch { /* 台账失败不阻塞结果返回 */ }
			}

			if (!result.ok) {
				// P5.3-C2 重试决策表：按错误来源分类（category/recoverable），core 据此决定重试与状态语义
				const detail = result.error ?? result.reportText ?? "无报告";
				if (policy.cancelSignal?.aborted) {
					// 取消/超时信号已触发：WORKFLOW_ABORTED——core 落 cancelled 终态（run 级取消）
					// 或终止本次 attempt（attempt 级超时；core 在 attempt 循环 abort 检查后决定重试）
					throw new WorkflowError(
						`节点执行取消（agent=${result.agentSucceeded} skill=${result.skillSucceeded}）：${detail}`,
						WorkflowErrorCode.WORKFLOW_ABORTED,
						{ recoverable: false, category: "cancelled" },
					);
				}
				const errorSource = `${result.error ?? ""} ${result.reportText ?? ""}`;
				if (/fencing|不匹配|越权|授权清单|执行策略|拒绝/.test(errorSource)) {
					// fencing（Owner/epoch 不匹配）与权限同属配置性错误：禁止重试
					// （已由前序分支覆盖权限文本；此处错误消息含 fencing/不匹配）
					// 权限拒绝：直接失败不重试（C2 决策表）
					throw new WorkflowError(`节点执行失败：${detail}`, WorkflowErrorCode.AGENT_FAILED, { recoverable: false, category: "permission" });
				}
				if (result.agentSucceeded === false) {
					// Agent 层失败（模型未产生回答等响应问题）：可重试（有限次数，core maxAttempts 兜底）
					throw new WorkflowError(`节点执行失败：${detail}`, WorkflowErrorCode.AGENT_FAILED, { recoverable: true, category: "model" });
				}
				if (result.skillSucceeded === false) {
					// Skill 产物缺失：默认不自动重试（C2 决策表：按节点配置决定，后续扩展节点级配置）
					throw new WorkflowError(`节点执行失败：${detail}`, WorkflowErrorCode.AGENT_FAILED, { recoverable: false, category: "artifact" });
				}
				throw new WorkflowError(`节点执行失败：${detail}`, WorkflowErrorCode.AGENT_FAILED, { recoverable: true, category: "unknown" });
			}
			return { type: "text", value: result.reportText, sessionId: result.conversationId };
		},
	};
}

// stepId 在 run 内定义（label 去重），此处仅为占位说明
