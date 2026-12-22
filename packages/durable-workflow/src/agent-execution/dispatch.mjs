// P2 幂等派发（P1.7 路线 B 正式化）：查重、创建任务、写派发记录在同一 commit 内原子完成。
// 参考 lib/v3.mjs backgroundInTx 的 requestId 去重模式。
// P5.3-C0：原子派发取消判定——同一事务内检查所属 Run 的取消状态/意图，取消后禁止创建新任务
// （消除"Runner 过内存信号检查 → 用户取消 → 取消方读台账快照 → Runner 又提交新任务"的竞争窗口）。
// P5.4-E：Owner fencing 暂缓收紧（496c61f 版本），Attempt 台账导出保留供外层 runner 使用。
import { defineDoc } from "@earendil-works/pi-durable";
import { WorkflowRunsDoc, AttemptDoc } from "../workflow/durable-persistence.mjs";

// 派发记录文档：dispatchKey → { taskId, conversationId, createdAt }
export const DispatchDoc = defineDoc({
	kind: "app.dispatch",
	version: 1,
	scope: "conversation",
	initial: () => ({ dispatched: {} }),
	// 1.8.0 必需策略：false 表示每次变更存为增量而非完整快照
	checkpointWhen: () => false,
});

/** P5.4-D 收尾：Attempt 状态分类——STOP_CONFIRMED 用于派发准入（stop_failed=停止未确认不允许重试） */
const ATTEMPT_STOP_CONFIRMED = new Set(["succeeded", "failed", "cancelled"]);

/** P5.4-D1 Attempt 台账状态推进（独立 commit，不经 #withRun fencing） */
export async function updateAttemptStatus(conversation, attemptKey, patch, context) {
	return conversation.commit(async (tx) => {
		const doc = await tx.doc(AttemptDoc, conversation.id);
		const existing = doc.attempts[attemptKey] ?? {};
		const merged = { ...existing, ...JSON.parse(JSON.stringify(patch)) };
		doc.attempts[attemptKey] = merged;
		return JSON.parse(JSON.stringify(merged));
	}, context);
}

/**
 * 事务化幂等派发。dispatchKey 已存在则返回既有句柄；不存在则同事务创建任务并写记录。
 * @param {import("@earendil-works/pi-durable").Conversation} conversation  派发记录所在会话（通常为 root）
 * @param {string} dispatchKey  幂等键（invocationId:attempt）
 * @param {(tx: import("@earendil-works/pi-durable").Tx) => Promise<{ taskId: string, conversationId: string }>} factory
 *        任务创建工厂：在事务内创建任务并返回句柄
 * @param {object} context  pi-durable Context
 * @returns {Promise<{ duplicate: boolean, taskId: string, conversationId?: string }>}
 */
export async function dispatchInTx(conversation, dispatchKey, factory, context) {
	return conversation.commit(async (tx) => {
		// P5.3-C0：原子派发取消判定——dispatchKey 首段即所属 RunId，终态 cancelled 或取消中均拒绝派发
		const cancelRunId = dispatchKey.split(":")[0];
		const runs = await tx.doc(WorkflowRunsDoc, conversation.id);
		const owningRun = runs.runs[cancelRunId];
		if (owningRun !== undefined && (["cancelled", "cancelling", "stop_failed"].includes(owningRun.status) || owningRun.cancellation !== undefined)) {
			throw new Error(`Run ${cancelRunId} 已取消（cancellation=${owningRun.cancellation?.status ?? "confirmed"}），禁止派发新任务`);
		}
		const doc = await tx.doc(DispatchDoc, conversation.id);
		const existing = doc.dispatched[dispatchKey];
		if (existing !== undefined) {
			return { duplicate: true, taskId: existing.taskId, conversationId: existing.conversationId };
		}
		const handle = await factory(tx);
		doc.dispatched[dispatchKey] = { taskId: handle.taskId, conversationId: handle.conversationId, createdAt: Date.now() };
		return { duplicate: false, taskId: handle.taskId, conversationId: handle.conversationId };
	}, context);
}
