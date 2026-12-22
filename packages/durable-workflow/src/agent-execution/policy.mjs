// P2 执行策略运行时：超时、取消传播、并发上限。
// 评审 v1.1 四项约束之 2/3：权限策略实际生效；取消父任务须终止子任务与脚本进程。
import { createAgentExecutionPolicy, assertWritable, assertScriptAllowed, pathAllowed, artifactDirFor, invocationKeyOf, resolveArtifactPath, assertArtifactRootIntact } from "./permissions.mjs";

export { createAgentExecutionPolicy, assertWritable, assertScriptAllowed, pathAllowed, artifactDirFor, invocationKeyOf, resolveArtifactPath, assertArtifactRootIntact };

/** 简单并发信号量（core 也有 semaphore，这里供 adapter 内部节流）。 */
export class Semaphore {
	#running = 0;
	#queue = [];
	constructor(limit = 4) {
		this.limit = limit;
	}
	async acquire() {
		if (this.#running < this.limit) {
			this.#running += 1;
			return () => this.release();
		}
		return new Promise((done) => this.#queue.push(done));
	}
	release() {
		const next = this.#queue.shift();
		if (next) next();
		else this.#running = Math.max(0, this.#running - 1);
	}
	async run(fn) {
		const release = await this.acquire();
		try {
			return await fn();
		} finally {
			release();
		}
	}
}

/**
 * 带超时与取消的子 Agent 报告等待。
 * - 超时或取消时调用 cancelFn（级联停止子 Agent 与脚本进程）
 * - cancelSignal（可选）外部取消信号
 * @returns {Promise<{ ok: boolean, cancelled?: boolean, timedOut?: boolean, report?: object }>}
 */
export async function awaitReportGuarded(service, privateRequest, policy, cancelFn) {
	let cancelled = false;
	if (policy.cancelSignal?.aborted) cancelled = true;
	const onAbort = () => { cancelled = true; };
	policy.cancelSignal?.addEventListener("abort", onAbort, { once: true });
	let timedOut = false;
	const timer = setTimeout(() => { timedOut = true; }, policy.timeoutMs);
	try {
		const wait = service.waitForReport(privateRequest).then((report) => ({ report }));
		for (;;) {
			if (cancelled) {
				try { await cancelFn?.(); } catch { /* 取消失败不掩盖取消本身 */ }
				return { ok: false, cancelled: true };
			}
			if (timedOut) {
				try { await cancelFn?.(); } catch { /* 超时取消失败不掩盖超时 */ }
				return { ok: false, timedOut: true };
			}
			const settled = await Promise.race([
				wait,
				new Promise((done) => setTimeout(() => done({ pending: true }), 250)),
			]);
			if (settled.pending) continue;
			clearTimeout(timer);
			return { ok: settled.report !== undefined, report: settled.report };
		}
	} finally {
		clearTimeout(timer);
		policy.cancelSignal?.removeEventListener("abort", onAbort);
	}
}
