// P3/P5 Durable Workflow Persistence：core 的 WorkflowPersistence 契约 → pi-durable Document 实现。
// 单文档聚合（root 会话级）：runs/{runId} = manifest + journal + events + decisions + result。
// CAS：version 每次写递增；STATUS/LEASE/SEQUENCE 前置不满足抛 PersistenceConflictError。
// 启动幂等：StartDoc（requestId → runId）+ startRunAtomic（查重/manifest/映射同 commit）。
// 单活动 Run 约束：已有 running 的 Run 时拒绝新启动（activeRunId 供 Runner 工厂获取真实 RunContext）。
import { defineDoc } from "@earendil-works/pi-durable";

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);

/** pid 是否存活（与 core run-store isPidAlive 同语义）；pid 缺省 → 视为不存活 */
function isPidAlive(pid) {
	if (pid === undefined || pid === null) return false;
	try { process.kill(pid, 0); return true; } catch { return false; }
}

export const WorkflowRunsDoc = defineDoc({
	kind: "app.workflow-runs",
	version: 1,
	scope: "conversation",
	initial: () => ({ runs: {} }),
	// 1.8.0 必需策略：false 表示每次变更存为增量而非完整快照
	checkpointWhen: () => false,
});

// 启动幂等文档：requestId → runId（run_workflow 崩溃重放防护，评审 T1）
export const StartDoc = defineDoc({
	kind: "app.workflow-starts",
	version: 1,
	scope: "conversation",
	initial: () => ({ starts: {} }),
	// 1.8.0 必需策略：false 表示每次变更存为增量而非完整快照
	checkpointWhen: () => false,
});
// P5.4-D1 Attempt 持久化台账：attemptKey（invocationId:attempt）→ AttemptRecord。
// 评审 D1：崩溃恢复复用已有 Attempt；显式重试才创建下一 Attempt；原 Attempt 未确认停止禁止创建下一 Attempt。
export const AttemptDoc = defineDoc({
	kind: "app.workflow-attempts",
	version: 1,
	scope: "conversation",
	initial: () => ({ attempts: {} }),
	checkpointWhen: () => false,
});


export class OwnerMismatchError extends Error {
	constructor(currentOwner, boundEpoch) {
		super(`旧 Owner 写入被拒绝（fencing）：当前 owner=${currentOwner ?? "无"}，本实例绑定 epoch=${boundEpoch}`);
		this.name = "OwnerMismatchError";
		this.kind = "OWNER_MISMATCH";
	}
}

export class PersistenceConflictError extends Error {
	constructor(kind, message) {
		super(message);
		this.name = "PersistenceConflictError";
		this.kind = kind;
	}
}

/** 一次状态迁移：校验 CAS/租约 → 应用 patch → version+1。 */
function transition(manifest, input) {
	if (input.expectedStatus !== undefined && manifest.status !== input.expectedStatus) {
		throw new PersistenceConflictError("STATUS", `run ${manifest.runId} 状态 ${manifest.status} ≠ 期望 ${input.expectedStatus}`);
	}
	if (input.expectedNotTerminal === true && TERMINAL.has(manifest.status)) {
		throw new PersistenceConflictError("STATUS", `run ${manifest.runId} 已处于终态 ${manifest.status}`);
	}
	if (input.expectedVersion !== undefined && String(manifest.version ?? "0") !== String(input.expectedVersion)) {
		throw new PersistenceConflictError("VERSION", `run ${manifest.runId} 版本冲突`);
	}
	Object.assign(manifest, input.patch);
	manifest.version = String((Number(manifest.version ?? 0) || 0) + 1);
	manifest.updatedAt = new Date().toISOString();
}

export class DurableWorkflowPersistence {
	// 当前活动的 Run（单活动约束显式化；Runner 工厂经 latestRunId 获取真实 RunContext，禁止全局推导）
	latestRunIdValue = null;
	#boundOwnerId = null;
	#boundOwnerEpoch = undefined;

	constructor(conversation, context) {
		this.conversation = conversation;
		this.context = context;
		// P5.4-C：本实例绑定的 Owner 身份（claimRun/renewLease 时写入；fencing 校验依据）
		this.#boundOwnerId = null;
		this.#boundOwnerEpoch = undefined;
	}

	get latestRunId() {
		return this.latestRunIdValue;
	}

	async recordStartRequest(requestId, runId) {
		await this.conversation.commit(async (tx) => {
			const doc = await tx.doc(StartDoc, this.conversation.id);
			doc.starts[requestId] = { runId, at: new Date().toISOString() };
		}, this.context);
	}

	/** I5-P0：跨项目幂等隔离——requestId 存储键按项目组合（同 requestId 不同项目互不吞没）。 */
	#startKey(projectId, requestId) {
		return projectId !== undefined && projectId !== null && projectId !== "" ? `${projectId}::${requestId}` : requestId;
	}

	async getRunByRequestId(requestId, projectId) {
		return this.conversation.commit(async (tx) => {
			const starts = await tx.doc(StartDoc, this.conversation.id);
			const start = starts.starts[this.#startKey(projectId, requestId)];
			if (start === undefined) return null;
			const runs = await tx.doc(WorkflowRunsDoc, this.conversation.id);
			const run = runs.runs[start.runId];
			return run === undefined ? null : JSON.parse(JSON.stringify(run));
		}, this.context);
	}

	/**
	 * 原子启动（评审 T1）：查 requestId 去重 → 写 run manifest → 记录 requestId 映射，同一 commit 完成。
	 * 单活动约束（I5-P1 原子化）：存在非终态 Run（含取消进行中/停止未确认 stop_failed）时拒绝新启动——
	 * 与 REST 层 findBlockingRun 同语义，事务内为权威判定，消除检查-提交竞态窗口。
	 * @returns {Promise<{ duplicate: boolean, runId: string, status: string }>}
	 */
	async startRunAtomic({ requestId, manifest }) {
		return this.conversation.commit(async (tx) => {
			const startKey = this.#startKey(manifest?.meta?.projectId, requestId);
			const starts = await tx.doc(StartDoc, this.conversation.id);
			const existingRequest = starts.starts[startKey];
			if (existingRequest !== undefined) {
				const runsDoc = await tx.doc(WorkflowRunsDoc, this.conversation.id);
				const existingRun = runsDoc.runs[existingRequest.runId];
				return { duplicate: true, runId: existingRequest.runId, status: existingRun?.status ?? "unknown" };
			}
			const runs = await tx.doc(WorkflowRunsDoc, this.conversation.id);
			// 阻塞判定（与 TERMINAL/API 层同语义）：非终态，或取消意图未确认（终态但未到 completed/failed/cancelled）
			const STOP_CONFIRMED = new Set(["completed", "failed", "cancelled"]);
			const blockingRun = Object.values(runs.runs).find((r) =>
				!TERMINAL.has(r.status) || (r.cancellation !== undefined && !STOP_CONFIRMED.has(r.status)));
			if (blockingRun !== undefined) {
				throw new PersistenceConflictError("RUNNING", `已有未终结的 Workflow Run：${blockingRun.runId}（状态 ${blockingRun.status}${blockingRun.cancellation !== undefined ? "，取消未确认" : ""}），禁止启动新任务`);
			}
			runs.runs[manifest.runId] = JSON.parse(JSON.stringify(manifest));
			starts.starts[startKey] = { runId: manifest.runId, at: new Date().toISOString() };
			this.activeRunId = manifest.runId;
			return { duplicate: false, runId: manifest.runId, status: manifest.status };
		}, this.context);
	}

	async createRun(manifest) {
		this.latestRunIdValue = manifest.runId;
		await this.conversation.commit(async (tx) => {
			const doc = await tx.doc(WorkflowRunsDoc, this.conversation.id);
			doc.runs[manifest.runId] = JSON.parse(JSON.stringify(manifest));
		}, this.context);
	}

	async getRun(runId) {
		return this.conversation.commit(async (tx) => {
			const doc = await tx.doc(WorkflowRunsDoc, this.conversation.id);
			const record = doc.runs[runId];
			return record === undefined ? null : JSON.parse(JSON.stringify(record));
		}, this.context);
	}

	async transitionRun(input) {
		return this.#withRun(input.runId, (record) => {
			transition(record, input);
			return JSON.parse(JSON.stringify(record));
		});
	}

	/** P5.4-D2：当前实例绑定的 Owner 凭证（无 claim 时返回 null——调用方应先 claimRun） */
	getBoundOwnerToken(runId) {
		return this.#boundOwnerEpoch === undefined ? null : { runId, ownerInstanceId: this.#boundOwnerId, ownerEpoch: this.#boundOwnerEpoch };
	}

	/**
	 * P5.4-D1 Attempt 台账 upsert（原子，与派发同事务由调用方组合）：
	 * merge 字段到 attempts[attemptKey]，缺失字段保留既有值（状态机单向前行）。
	 */
	async upsertAttempt(attemptKey, patch) {
		return this.conversation.commit(async (tx) => {
			const doc = await tx.doc(AttemptDoc, this.conversation.id);
			const existing = doc.attempts[attemptKey] ?? {};
			const merged = { ...existing, ...JSON.parse(JSON.stringify(patch)) };
			doc.attempts[attemptKey] = merged;
			return JSON.parse(JSON.stringify(merged));
		}, this.context);
	}

	/**
	 * P5.4-E：原子认领入口——绕过 #withRun fencing（Claim 不要求已有凭证），
	 * 认领成功后实例绑定新 epoch，后续写入凭此通过 fencing。
	 * 这是崩溃重启后新实例的唯一合法接管路径。
	 */
	async claimRun(input) {
		return this.conversation.commit(async (tx) => {
			const doc = await tx.doc(WorkflowRunsDoc, this.conversation.id);
			const record = doc.runs[input.runId];
			if (record === undefined) throw new PersistenceConflictError("STATUS", `run ${input.runId} 不存在`);
			const now = new Date().toISOString();
			// record.ownership 为唯一权威事实源；死亡 owner 的残留租约不阻塞重新认领（与 core JSONL 2026-12-11 假锁修复同语义）
			const ownership = record.ownership ?? {};
			const activeLeaseUntil = ownership.leaseUntil;
			const ownerDead = !isPidAlive(record.pid);
			const leaseLive = !ownerDead && activeLeaseUntil !== undefined && activeLeaseUntil > now && ownership.ownerInstanceId !== input.ownerInstanceId;
			if (leaseLive) return false;
			const takeover = ownership.ownerInstanceId !== input.ownerInstanceId;
			record.ownerEpoch = takeover ? (record.ownerEpoch ?? 0) + 1 : (record.ownerEpoch ?? 0);
			record.ownership = {
				ownerInstanceId: input.ownerInstanceId,
				ownerEpoch: record.ownerEpoch,
				acquiredAt: takeover ? now : (ownership.acquiredAt ?? now),
				leaseUntil: input.leaseUntil,
				lastHeartbeatAt: now,
			};
			// 认领者绑定当前 epoch 与 Owner 身份
			this.#boundOwnerId = input.ownerInstanceId;
			this.#boundOwnerEpoch = record.ownerEpoch;
			return true;
		}, this.context);
	}

	/** P5.4-C：租约续期（同 Owner 原子执行；心跳语义）；非当前 Owner 拒绝 */
	/** P5.4-D2 终态确认后释放租约（清 leaseUntil；保留 ownership 记录供审计） */
	async releaseLease(runId) {
		return this.#withRun(runId, (record) => {
			// P5.4-D 收尾（评审问题4修复）：清 ownership.leaseUntil（claimRun 判定所读的权威字段），
			// 同步顶层迁移兼容字段；保留 ownership 其余字段供审计
			record.leaseUntil = undefined;
			if (record.ownership !== undefined) {
				record.ownership.leaseUntil = undefined;
				record.ownership.releasedAt = new Date().toISOString();
			}
			return true;
		});
	}

	async renewLease(runId, ownerInstanceId, leaseUntil) {
		return this.#withRun(runId, (record) => {
			const now = new Date().toISOString();
			if (record.ownership?.ownerInstanceId !== ownerInstanceId) throw new OwnerMismatchError(record.ownership?.ownerInstanceId);
			record.leaseUntil = leaseUntil;
			record.ownership = { ...(record.ownership ?? {}), ownerInstanceId, ownerEpoch: record.ownerEpoch ?? 0, leaseUntil, lastHeartbeatAt: now };
			return true;
		});
	}

	async appendJournal(runId, entry) {
		await this.#withRun(runId, (record) => {
			record.journal ??= [];
			// JSON 往返清 undefined（core journal 条目的可选字段常为 undefined，strict JSON 拒收）；写入侧同 key 去重
			const clean = JSON.parse(JSON.stringify({ ...entry, key: entry.key }));
			const existing = record.journal.find((j) => j.key === clean.key);
			if (existing !== undefined) {
				existing.result = clean.result;
				existing.model = clean.model;
				return;
			}
			record.journal.push(clean);
		});
	}

	async loadJournal(runId) {
		const record = await this.#peek(runId);
		const out = new Map();
		for (const entry of record?.journal ?? []) out.set(entry.key, entry);
		return out;
	}

	async appendEvents(input) {
		return this.#withRun(input.runId, (record) => {
			record.events ??= [];
			const last = record.events.length === 0 ? 0 : record.events[record.events.length - 1].sequence;
			if (input.expectedLastSequence !== undefined && last !== input.expectedLastSequence) {
				throw new PersistenceConflictError("SEQUENCE", `run ${input.runId} 事件序号 ${last} ≠ 期望 ${input.expectedLastSequence}`);
			}
			for (const event of input.events) record.events.push(JSON.parse(JSON.stringify(event)));
			return JSON.parse(JSON.stringify(record.events));
		});
	}

	async readEvents(runId, afterSequence) {
		const record = await this.#peek(runId);
		return (record?.events ?? []).filter((event) => afterSequence === undefined || event.sequence > afterSequence);
	}

	async lastEventSequence(runId) {
		const record = await this.#peek(runId);
		const events = record?.events ?? [];
		return events.length === 0 ? 0 : events[events.length - 1].sequence;
	}

	async saveResult(runId, result) {
		await this.#withRun(runId, (record) => {
			record.result = JSON.parse(JSON.stringify(result));
		});
	}

	async readResult(runId) {
		const record = await this.#peek(runId);
		return record?.result ?? null;
	}

	async #withRun(runId, fn) {
		return this.conversation.commit(async (tx) => {
			const doc = await tx.doc(WorkflowRunsDoc, this.conversation.id);
			const record = doc.runs[runId];
			if (record === undefined) throw new PersistenceConflictError("STATUS", `run ${runId} 不存在`);
			// P5.4-D 收口（评审问题1修复）：Run 已有 ownership 时写入必须来自当前绑定 Owner——
			// 缺失绑定（新实例未 claim）、epoch 不匹配均拒绝；仅 ownership 未建立（新 Run 创建）时放行
			if (record.ownership !== undefined) {
				if (this.#boundOwnerEpoch === undefined || record.ownerEpoch !== this.#boundOwnerEpoch) {
					throw new OwnerMismatchError(record.ownerInstanceId, this.#boundOwnerEpoch);
				}
			}
			const result = fn(record);
			return result;
		}, this.context);
	}

	async #peek(runId) {
		return this.conversation.commit(async (tx) => {
			const doc = await tx.doc(WorkflowRunsDoc, this.conversation.id);
			const record = doc.runs[runId];
			return record === undefined ? null : JSON.parse(JSON.stringify(record));
		}, this.context);
	}

	async listRuns() {
		return this.conversation.commit(async (tx) => {
			const doc = await tx.doc(WorkflowRunsDoc, this.conversation.id);
			// 深拷贝断开 chord 增量代理（settled overlay 不可在 commit 外读取，与 getRun 同策略）
			return JSON.parse(JSON.stringify(Object.values(doc.runs).map((record) => ({
				runId: record.runId,
				status: record.status,
				meta: record.meta,
				createdAt: record.createdAt,
				updatedAt: record.updatedAt,
				cancellation: record.cancellation, // P5.3-C0：取消意图字段透传（恢复协调器判定补杀/确认）
			}))));
		}, this.context);
	}

	async saveDecision(input) {
		await this.#withRun(input.runId, (record) => {
			record.decisions ??= [];
			record.decisions.push(JSON.parse(JSON.stringify(input.record)));
			// 幂等：同 checkpointId 只保留首条决策（审批重复提交防护）
			const seen = new Set();
			record.decisions = record.decisions.filter((d) => {
				if (seen.has(d.checkpointId)) return false;
				seen.add(d.checkpointId);
				return true;
			});
		});
	}

}
