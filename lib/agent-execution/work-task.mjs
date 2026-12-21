// P2 派发执行体：事务化创建子会话 + 幂等驱动任务。
// 设计（评审 01 路线 B 完全体）：dispatch 事务内原子完成「创建驱动任务 WorkTask + 创建子会话（configure 策略工具）」；
// WorkTask 用 requestId=dispatchKey 幂等 submit 驱动子会话（崩溃重跑不双发），单 phase 全链幂等。
import { configure, defineDoc, defineExtension, defineTask } from "@earendil-works/pi-durable";
import { WorkflowRunsDoc } from "../workflow/durable-persistence.mjs";
import { updateAttemptStatus } from "./dispatch.mjs";
import { PolicyDoc, createStepPolicyInTx, SubagentAgentTools } from "../workflow/subagent-tools.mjs";
import { assertWritable, assertScriptAllowed, pathAllowed, artifactDirFor } from "./permissions.mjs";

export { assertWritable, assertScriptAllowed, pathAllowed, artifactDirFor };

// Anchor 任务：子会话的生命周期拥有者（ghita 同款占位任务，立即完成）
export const AnchorTask = defineTask({
	name: "app.workflow.anchor",
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed" } }), context);
		},
	},
});

/**
 * 在 dispatch 事务内创建：Anchor + 子会话 + WorkTask（全部同一 commit，原子）。
 * @param {object} tx  pi-durable 事务
 * @param {{ WorkTask: object, AnchorTask: object, SubagentAgentTools: object, model: object, cwd: string, rootConversationId: string }} setup
 * @param {{ dispatchKey: string, prompt: string, policy: object, expectedArtifacts?: string[] }} step
 * @returns {Promise<{ taskId: string, conversationId: string }>}
 */
export async function createWorkflowStepInTx(tx, setup, step) {
	const { WorkTask, AnchorTask, SubagentAgentTools, model, cwd, rootConversationId } = setup;
	const anchorTaskId = await tx.createTask(AnchorTask, null, { ownership: { kind: "conversation" }, background: true });
	const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchorTaskId } });
	// 策略与子会话同事务创建（评审约束1）；固定扩展按名启用（SubagentAgentTools 启动时已注册）
	await createStepPolicyInTx(tx, rootConversationId, child.id, { ...step.policy, conversationId: child.id });
	const workInput = {
		dispatchKey: step.dispatchKey,
		prompt: step.prompt,
		// 运行时对象（AbortSignal 等）不进持久化 input：JSON 往返剥离（评审约束 6）
		policy: JSON.parse(JSON.stringify(step.policy)),
		expectedArtifacts: step.expectedArtifacts ?? [],
		conversationId: child.id,
		anchorTaskId,
	};
	try { JSON.stringify(workInput); } catch (e) { throw new Error("workInput 非 JSON：" + e.message); }
	const workTaskId = await tx.createTask(WorkTask, workInput, { ownership: { kind: "conversation" }, background: true });
	await configure(tx, child.id, {
		model,
		thinkingLevel: null,
		extensions: [SubagentAgentTools], // configure 语义：扩展对象数组（内部取 .name）；SubagentAgentTools 已在宿主 registry 注册
		instructions: "你是并行工作流的执行节点。只执行交代的任务，把结果写入指定产物路径，最后简要汇报。",
		cwd,
	});
	return { taskId: workTaskId, conversationId: child.id };
}

// 驱动任务：单 phase 全链幂等（submit 的 requestId 去重保证崩溃重跑不双发）
export const WorkTask = defineTask({
	name: "app.workflow.step",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: async (task, runtime, context) => {
			try {
				// P5.3-C0 第二道防线：执行/产生副作用前检查所属 Run 的持久化取消意图
				// （不依赖服务启动顺序——harness.resume 复活 pending WorkTask 后，此处立即终止不执行）
				const cancelRunId = String(task.input.dispatchKey ?? "").split(":")[0];
				const runsDoc = await runtime.snapshot(WorkflowRunsDoc, runtime.conversationId, context);
				const owningRun = runsDoc?.runs?.[cancelRunId];
				if (owningRun !== undefined && (["cancelled", "cancelling", "stop_failed"].includes(owningRun.status) || owningRun.cancellation !== undefined)) {
					await runtime.commit(() => ({
						status: "terminal",
						outcome: { status: "aborted" },
					}), context);
					return;
				}
				// P5.4-D1 Attempt 台账：状态推进 running（评审 D1 状态机 dispatched→running）——
				// 已移除独立 commit 推进（与子会话 commit 交错引发 settled overlay 竞争），
				// running 语义由 dispatched+子会话启动隐含，终态推进见下方（单 commit 无竞争）
				const child = await runtime.conversation(task.input.conversationId, context);
				if (child === undefined) throw new Error("子会话不存在：" + task.input.conversationId);
				const submission = await child.submit({
					type: "input",
					content: task.input.prompt,
					requestId: task.input.dispatchKey,
				}, context);
				const settled = await submission.wait(context);
				let reportText = "";
				if (settled.answer !== undefined) {
					const answerContext = await runtime.context(task.input.conversationId, context, { at: settled.answer });
				// 诊断：工具执行结果条目（真实 ToolCall 证据）
				const toolResultEntry = answerContext.entries.find((entry) => String(entry.kind ?? "").includes("tool"));
				process.stdout.write("[WT-TOOL] 工具结果条目: " + (toolResultEntry === undefined ? "无" : JSON.stringify(toolResultEntry).slice(0, 250)) + "\n");
					const answerEntry = answerContext.entries.find((entry) => entry.id === settled.answer);
					const message = answerEntry?.model?.[0];
					reportText = message?.role === "assistant"
						? message.content.filter((p) => p.type === "text").map((p) => p.text).join("") || "（子 Agent 未返回文本）"
						: "子会话以非回答方式结束：" + (settled.reason ?? settled.status);
				} else {
					// P5.3-C1：透传失败细节（settled.detail 含底层 errorMessage，如权限拒绝文本），
					// 供 durable-runner 错误分类（permission 不重试）与上层诊断
					const detailText = settled.detail === undefined ? "" : `（${typeof settled.detail === "string" ? settled.detail : JSON.stringify(settled.detail)}）`;
					reportText = "请求未产生回答：" + (settled.reason ?? settled.status) + detailText;
				}
				const expectedArtifacts = task.input.expectedArtifacts ?? [];
				const policy = task.input.policy;
				const artifacts = {};
				let artifactsOk = true;
				for (const rel of expectedArtifacts) {
					const full = policy.artifactDir + "/" + rel;
					// P5.3-A：产物校验复用统一解析器（reader 收 policy+相对路径，内部走实例边界与符号链接校验）
					let content = null;
					try { content = await artifactReader(policy, rel, context); } catch { content = null; }
					const state = content === null ? "missing" : String(content).trim() === "" ? "empty" : "ok";
					artifacts[full] = state;
					if (state !== "ok") artifactsOk = false;
				}
				const ok = reportText.indexOf("未产生回答") === -1 && reportText.indexOf("非回答方式") === -1 && artifactsOk;
				const failureReason = ok ? undefined : new Error("回答或产物缺失：" + reportText.slice(0, 60) + " | " + Object.entries(artifacts).filter(([, v]) => v !== "ok").map(([k]) => k).join("、"));
				await runtime.commit(() => ({
					status: "terminal",
					outcome: { status: ok ? "completed" : "failed", error: failureReason === undefined ? undefined : { message: failureReason.message }, result: { ok, reportText, artifacts } },
				}), context);
				// P5.4-D 收尾（评审问题6修复）：Attempt 台账改用 conversation 对象（此前传 conversationId 导致台账从未写入）
				try {
					const rootHandle = await runtime.conversation(runtime.conversationId, context);
					if (rootHandle !== undefined) {
						await updateAttemptStatus(rootHandle, task.input.dispatchKey, { status: ok ? "succeeded" : "failed", finishedAt: new Date().toISOString(), error: failureReason === undefined ? undefined : { message: failureReason.message, category: artifactsOk ? "model" : "artifact" } }, context);
					}
				} catch (ledgerError) {
					runtime.report(ledgerError);
				}
			} catch (error) {
				const wrapped = error instanceof Error ? error : new Error(String(error?.message ?? error));
				await runtime.commit(() => ({
					status: "terminal",
					outcome: { status: "failed", error: { message: wrapped.message }, result: { ok: false, error: wrapped.message } },
				}), context);
			}
		},
	},
	abort: async (task, runtime, context) => {
		// P5.3-B2 执行层取消适配器：Anchor 已是终态占位、子会话与 WorkTask 无 owned 关系，
		// pi-durable 的 bottom-up 传播不覆盖此链路——这里显式 abort 子会话（停 generation/工具），
		// 随后落 WorkTask aborted 终态（持久化；恢复协调器跳过，重启不复活）
		try {
			const child = await runtime.conversation(task.input.conversationId, context);
			if (child !== undefined) await child.abort(context);
		} catch (error) {
			runtime.report(error, { kind: "task_faulted" });
		}
		// P5.4-D 收尾（评审问题6）：abort 路径同步 Attempt 台账（cancelled）
		try {
			const rootHandle = await runtime.conversation(runtime.conversationId, context);
			if (rootHandle !== undefined) {
				await updateAttemptStatus(rootHandle, task.input.dispatchKey, { status: "cancelled", stopConfirmed: true, finishedAt: new Date().toISOString() }, context);
			}
		} catch (ledgerError) {
			runtime.report(ledgerError);
		}
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
	},
});

// 驱动任务扩展：宿主 registry.install(WorkflowStepsExtension) 后 Anchor/WorkTask 可被调度
export const WorkflowStepsExtension = defineExtension({
	name: "workflow-steps",
	tasks: [AnchorTask, WorkTask],
});

// 产物读取注入点：由宿主（runner.mjs）注入 workspace 文件读取函数
let artifactReader = null;
export function setArtifactReader(fn) {
	artifactReader = fn;
}
