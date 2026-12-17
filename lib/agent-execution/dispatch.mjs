// P2 幂等派发（P1.7 路线 B 正式化）：查重、创建任务、写派发记录在同一 commit 内原子完成。
// 参考 lib/v3.mjs backgroundInTx 的 requestId 去重模式。
import { defineDoc } from "@earendil-works/pi-durable";

// 派发记录文档：dispatchKey → { taskId, conversationId, createdAt }
export const DispatchDoc = defineDoc({
	kind: "app.dispatch",
	version: 1,
	scope: "conversation",
	initial: () => ({ dispatched: {} }),
	// 1.8.0 必需策略：false 表示每次变更存为增量而非完整快照
	checkpointWhen: () => false,
});

/**
 * 事务化幂等派发。dispatchKey 已存在则返回既有句柄；不存在则同事务创建任务并写记录。
 * @param {import("@earendil-works/pi-durable").Conversation} conversation  派发记录所在会话（通常为 root）
 * @param {string} dispatchKey  幂等键 workflowRunId:stepId:partitionId:attempt
 * @param {(tx: import("@earendil-works/pi-durable").Tx) => Promise<{ taskId: string, conversationId: string }>} factory
 *        任务创建工厂：在事务内创建任务并返回句柄（如 tx.createTask(...)）
 * @param {object} context  pi-durable Context
 * @returns {Promise<{ duplicate: boolean, taskId: string, conversationId?: string }>}
 */
export async function dispatchInTx(conversation, dispatchKey, factory, context) {
	return conversation.commit(async (tx) => {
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
