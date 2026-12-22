/**
 * 轮询工具：waitForCompletion（至终态）与 watchEvents（增量事件流）。
 * 停止客户端轮询不等于取消服务端任务——需要取消请显式调用 client.cancel()。
 */
import { AbortedError, WaitForTimeoutError } from "./errors.js";
import { isTerminalStatus } from "./types.js";
import type { WorkflowClient } from "./client.js";
import type { RunDetail, WaitForCompletionOptions, WatchEventsOptions, WorkflowEvent } from "./types.js";

/** 轮询 run 直至终态（completed/failed/cancelled/interrupted）。超时抛 WaitForTimeoutError。 */
export async function waitForCompletion(
	client: WorkflowClient,
	runId: string,
	options: WaitForCompletionOptions = {},
): Promise<RunDetail> {
	const timeoutMs = options.timeoutMs ?? 600_000;
	const intervalMs = options.intervalMs ?? 2_000;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (options.signal?.aborted) throw new AbortedError(options.signal.reason);
		const detail = await client.getRun(runId);
		if (isTerminalStatus(detail.status)) return detail;
		if (Date.now() >= deadline) throw new WaitForTimeoutError(runId, detail.status, timeoutMs);
		await sleep(Math.min(intervalMs, deadline - Date.now()), options.signal);
	}
}

/**
 * 增量事件流（async generator）：按 sequence 游标持续拉取，直到中止（signal）。
 * 服务端任务终态后事件不再增长——调用方可在 waitForCompletion 之外单独消费此流。
 */
export async function* watchEvents(
	client: WorkflowClient,
	runId: string,
	options: WatchEventsOptions = {},
): AsyncGenerator<WorkflowEvent, void, undefined> {
	const intervalMs = options.intervalMs ?? 2_000;
	let cursor = Math.max(0, options.fromSequence ?? 0);
	for (;;) {
		if (options.signal?.aborted) return;
		const events = await client.getEvents(runId, { after: cursor });
		for (const event of events) {
			cursor = Math.max(cursor, event.sequence);
			yield event;
		}
		await sleep(intervalMs, options.signal);
	}
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (ms <= 0) return resolve();
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new AbortedError(signal?.reason));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
