// P2/P5.4-D2 幂等派发（原子派发事务）：同一 commit 内完成——
// 1) Run 状态检查（取消/进行中拒绝）  2) Owner Token fencing 校验（旧 Owner/过期 epoch 拒绝）
// 3) Attempt 台账检查（前序 Attempt 未确认停止 → 禁止创建下一 Attempt）  4) dispatchKey 查重
// 5) 创建 WorkTask  6) 写派发记录  7) 写 Attempt 台账（dispatched）
// 参考 lib/v3.mjs backgroundInTx 的 requestId 去重模式。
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

/** Attempt 终态判定（台账状态机单向前行的准入条件） */
// P5.4-D 收尾（评审问题5）：区分两个概念——
// ATTEMPT_FINISHED：状态推进已结束（不再运行）
// ATTEMPT_STOP_CONFIRMED：已确认停止，允许进入下一 Attempt（stop_failed = 停止未确认，不允许）
const ATTEMPT_FINISHED = new Set(["succeeded", "failed", "cancelled", "stop_failed"]);
const ATTEMPT_STOP_CONFIRMED = new Set(["succeeded", "failed", "cancelled"]);

/**
 * 事务化幂等派发（P5.4-D2 原子派发：Owner fencing + Attempt 台账同事务不变量）。
 * @param {import("@earendil-works/pi-durable").Conversation} conversation  派发记录所在会话（通常为 root）
 * @param {string} dispatchKey  幂等键（invocationId:attempt）
 * @param {(tx: import("@earendil-works/pi-durable").Tx) => Promise<{ taskId: string, conversationId: string }>} factory
 *        任务创建工厂：在事务内创建任务并返回句柄
 * @param {object} context  pi-durable Context
 * @param {object} guards  派发护栏
 * @param {{ ownerInstanceId: string, ownerEpoch: number }} [guards.ownerToken]  RunOwnerToken（缺省跳过 fencing）
 * @param {{ invocationId: string, attempt: number }} [guards.attemptInfo]  Attempt 台账身份（缺省跳过台账检查）
 * @returns {Promise<{ duplicate: boolean, taskId: string, conversationId?: string }>}
 * @throws Error 当 Run 已取消、Owner fencing 不匹配、前序 Attempt 未确认停止时（同事务回滚）
 */
export async function dispatchInTx(conversation, dispatchKey, factory, context, { ownerToken, attemptInfo } = {}) {
	return conversation.commit(async (tx) => {
		// 1) Run 状态检查（取消/进行中拒绝）——dispatchKey 首段即所属 RunId
		const cancelRunId = dispatchKey.split(":")[0];
		const runs = await tx.doc(WorkflowRunsDoc, conversation.id);
		const owningRun = runs.runs[cancelRunId];
		if (owningRun !== undefined && (["cancelled", "cancelling", "stop_failed"].includes(owningRun.status) || owningRun.cancellation !== undefined)) {
			throw new Error(`Run ${cancelRunId} 已取消（cancellation=${owningRun.cancellation?.status ?? "confirmed"}），禁止派发新任务`);
		}

		// 2) Owner Token fencing 校验（Run 已有 ownership 时，token 必须匹配当前 Owner/epoch）
		if (owningRun !== undefined && ownerToken !== undefined) {
			const ownership = owningRun.ownership ?? {};
			const tokenOk = ownership.ownerInstanceId === ownerToken.ownerInstanceId &&
				(ownership.ownerEpoch ?? 0) === ownerToken.ownerEpoch;
			if (tokenOk === false) {
				throw new Error(
					`派发被 fencing 拒绝：token(epoch=${ownerToken.ownerEpoch},owner=${ownerToken.ownerInstanceId}) 与 Run 现状(epoch=${ownership.ownerEpoch ?? "无"},owner=${ownership.ownerInstanceId ?? "无"}) 不匹配`,
				);
			}
		}

		// 4) dispatchKey 查重（幂等：已派发返回既有句柄）
		const doc = await tx.doc(DispatchDoc, conversation.id);
		const existing = doc.dispatched[dispatchKey];
		if (existing !== undefined) {
			return { duplicate: true, taskId: existing.taskId, conversationId: existing.conversationId };
		}

		// 3) Attempt 台账检查：同 invocationId 的前序 Attempt 未确认停止 → 禁止创建下一 Attempt
		//    （评审 D1 核心约束：原 Attempt 未确认停止，禁止自动创建下一 Attempt）
		if (attemptInfo !== undefined) {
			const attemptsDoc = await tx.doc(AttemptDoc, conversation.id);
			const baseKey = `${attemptInfo.invocationId}:`;
			for (const [key, record] of Object.entries(attemptsDoc.attempts ?? {})) {
				if (key.startsWith(baseKey) === false) continue;
				const recordAttempt = Number(key.slice(baseKey.length));
				// 只拦「早于本次 Attempt 的前序」：未确认停止的（dispatched/running/stopping）阻止新 Attempt
				if (recordAttempt < attemptInfo.attempt && ATTEMPT_STOP_CONFIRMED.has(record.status) === false) {
					throw new Error(
						`前序 Attempt ${recordAttempt} 未确认停止（status=${record.status}），禁止创建 Attempt ${attemptInfo.attempt}`,
					);
				}
			}
		}

		// 5) 创建 WorkTask
		const handle = await factory(tx);

		// 6) 写派发记录
		doc.dispatched[dispatchKey] = { taskId: handle.taskId, conversationId: handle.conversationId, createdAt: Date.now() };

		// 7) 写 Attempt 台账（dispatched——Atomic：与派发同一 commit）
		if (attemptInfo !== undefined) {
			const attemptsDoc = await tx.doc(AttemptDoc, conversation.id);
			attemptsDoc.attempts[dispatchKey] = {
				...(attemptsDoc.attempts[dispatchKey] ?? {}),
				...JSON.parse(JSON.stringify(attemptInfo)),
				dispatchKey,
				status: "dispatched",
				dispatchedAt: new Date().toISOString(),
			};
		}

		return { duplicate: false, taskId: handle.taskId, conversationId: handle.conversationId };
	}, context);
}

/** P5.4-D1 Attempt 状态推进（运行中/终态/停止等，单独 commit——WorkTask 生命周期点调用） */
export async function updateAttemptStatus(conversation, attemptKey, patch, context) {
	return conversation.commit(async (tx) => {
		const doc = await tx.doc(AttemptDoc, conversation.id);
		const existing = doc.attempts[attemptKey] ?? {};
		const merged = { ...existing, ...JSON.parse(JSON.stringify(patch)) };
		doc.attempts[attemptKey] = merged;
		return JSON.parse(JSON.stringify(merged));
	}, context);
}
