/** 服务端错误的结构化映射（HTTP 非 2xx 时抛出）。 */
export class WorkflowApiError extends Error {
	readonly status: number;
	readonly url: string;
	readonly body: unknown;

	constructor(status: number, message: string, url: string, body?: unknown) {
		super(message);
		this.name = "WorkflowApiError";
		this.status = status;
		this.url = url;
		this.body = body;
	}

	/** 409：单活动门禁/终态保护冲突 */
	get isConflict(): boolean {
		return this.status === 409;
	}

	/** 401/403：认证或项目归属拒绝 */
	get isForbidden(): boolean {
		return this.status === 401 || this.status === 403;
	}

	/** 404：run 或产物不存在 */
	get isNotFound(): boolean {
		return this.status === 404;
	}
}

/** waitForCompletion 超时（服务端任务仍在运行——停止轮询不等于取消任务）。 */
export class WaitForTimeoutError extends Error {
	readonly runId: string;
	readonly lastStatus: string;

	constructor(runId: string, lastStatus: string, timeoutMs: number) {
		super(`等待 run ${runId} 超时（${timeoutMs}ms，最后状态 ${lastStatus}）；服务端任务可能仍在运行，需取消请显式调用 cancel()`);
		this.name = "WaitForTimeoutError";
		this.runId = runId;
		this.lastStatus = lastStatus;
	}
}

/** AbortSignal 触发（客户端主动中止轮询/请求）。 */
export class AbortedError extends Error {
	constructor(reason?: unknown) {
		super(`已中止${reason instanceof Error ? `：${reason.message}` : ""}`);
		this.name = "AbortedError";
	}
}
