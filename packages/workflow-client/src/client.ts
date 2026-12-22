/**
 * WorkflowClient：统一持久化执行底座 REST 客户端。
 * 只负责远程调用与轮询，不承担任何 Workflow 执行逻辑，不依赖 Durable/Core/SQLite。
 * start() 的网络级重试复用同一 requestId（服务端幂等保证不重复创建）。
 */
import { WorkflowApiError } from "./errors.js";
import { waitForCompletion as waitForCompletionFn, watchEvents as watchEventsFn } from "./polling.js";
import type {
	ArtifactContent, ArtifactInfo, CancelResult, ListRunsOptions, RegisteredWorkflow,
	RunDetail, RunQueryOptions, RunSummary, StartOptions, StartResult, WaitForCompletionOptions,
	WatchEventsOptions, WorkflowClientOptions, WorkflowEvent,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 15_000;

export class WorkflowClient {
	readonly #baseUrl: string;
	readonly #projectId?: string;
	readonly #authHeader: string | undefined;
	readonly #timeoutMs: number;

	constructor(options: WorkflowClientOptions) {
		if (!options?.baseUrl) throw new Error("WorkflowClient 需要 baseUrl");
		this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
		this.#projectId = options.projectId;
		this.#timeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
		if (options.username !== undefined && options.password !== undefined) {
			this.#authHeader = "Basic " + Buffer.from(`${options.username}:${options.password}`).toString("base64");
		}
	}

	/** 注册工作流清单（GET /api/workflows） */
	async listWorkflows(signal?: AbortSignal): Promise<RegisteredWorkflow[]> {
		const body = await this.#request<{ workflows: RegisteredWorkflow[] }>("GET", "/api/workflows", { signal });
		return body.workflows;
	}

	/** 启动工作流（POST /api/workflows/runs）。网络级重试复用同一 requestId（服务端幂等）。 */
	async start(options: StartOptions): Promise<StartResult> {
		const requestId = options.requestId ?? `sdk:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
		const body = {
			workflowId: options.workflowId,
			requestId,
			...(options.args !== undefined ? { args: options.args } : {}),
			projectId: options.projectId ?? this.#projectId,
		};
		// 网络故障（fetch reject → status 0）与服务端 5xx 均重试：同 requestId 重放安全；
		// 4xx 是请求本身问题（鉴权/归属/门禁/校验），不重试直接抛
		let lastError: unknown;
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				return await this.#request<StartResult>("POST", "/api/workflows/runs", { body });
			} catch (error) {
				if (error instanceof WorkflowApiError && error.status >= 400 && error.status < 500) throw error;
				lastError = error;
				await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
			}
		}
		throw lastError;
	}

	/** 项目运行历史（GET /api/workflows/runs） */
	async listRuns(options: ListRunsOptions = {}): Promise<RunSummary[]> {
		const query = new URLSearchParams();
		const projectId = options.projectId ?? this.#projectId;
		if (projectId !== undefined) query.set("projectId", projectId);
		if (options.limit !== undefined) query.set("limit", String(options.limit));
		const body = await this.#request<{ runs: RunSummary[] }>("GET", `/api/workflows/runs?${query}`, {});
		return body.runs;
	}

	/** 运行详情（GET /api/workflows/runs/:id） */
	async getRun(runId: string, options: RunQueryOptions = {}): Promise<RunDetail> {
		const q = this.#projectQuery(options.projectId ?? this.#projectId);
		return this.#request<RunDetail>("GET", `${this.#baseRunPath(runId)}${q}`, { signal: options.signal });
	}

	/** 节点执行事件（GET /api/workflows/runs/:id/events，?after 增量） */
	async getEvents(runId: string, options: RunQueryOptions = {}): Promise<WorkflowEvent[]> {
		const parts: string[] = [];
		const projectId = options.projectId ?? this.#projectId;
		if (projectId !== undefined) parts.push(`projectId=${encodeURIComponent(projectId)}`);
		if (options.after !== undefined) parts.push(`after=${options.after}`);
		const query = parts.length > 0 ? `?${parts.join("&")}` : "";
		const body = await this.#request<{ events: WorkflowEvent[] }>("GET", `${this.#baseRunPath(runId)}/events${query}`, { signal: options.signal });
		return body.events;
	}

	/** 产物列表（GET /api/workflows/runs/:id/artifacts） */
	async listArtifacts(runId: string, options: RunQueryOptions = {}): Promise<ArtifactInfo[]> {
		const body = await this.#request<{ artifacts: ArtifactInfo[] }>("GET", `${this.#baseRunPath(runId)}/artifacts${this.#projectQuery(options.projectId ?? this.#projectId)}`, { signal: options.signal });
		return body.artifacts;
	}

	/** 读取产物内容（?path=，限 Run 隔离目录内文本，>512KB 服务端拒绝） */
	async readArtifact(runId: string, path: string, options: RunQueryOptions = {}): Promise<ArtifactContent> {
		const parts = [`path=${encodeURIComponent(path)}`];
		const projectId = options.projectId ?? this.#projectId;
		if (projectId !== undefined) parts.push(`projectId=${encodeURIComponent(projectId)}`);
		return this.#request<ArtifactContent>("GET", `${this.#baseRunPath(runId)}/artifacts?${parts.join("&")}`, { signal: options.signal });
	}

	/** 取消（POST /api/workflows/runs/:id/cancel；终态 Run 返回 409） */
	async cancel(runId: string, options: RunQueryOptions = {}): Promise<CancelResult> {
		return this.#request<CancelResult>("POST", `${this.#baseRunPath(runId)}/cancel${this.#projectQuery(options.projectId ?? this.#projectId)}`, { body: {}, signal: options.signal });
	}

	/** 实例便捷方法：轮询直至终态（等价 waitForCompletion(this, runId, options)）。 */
	waitForCompletion(runId: string, options: WaitForCompletionOptions = {}): Promise<RunDetail> {
		return waitForCompletionFn(this, runId, options);
	}

	/** 实例便捷方法：增量事件流（等价 watchEvents(this, runId, options)）。 */
	watchEvents(runId: string, options: WatchEventsOptions = {}): AsyncGenerator<WorkflowEvent, void, undefined> {
		return watchEventsFn(this, runId, options);
	}

	#baseRunPath(runId: string): string {
		if (!/^run-[a-z0-9-]+$/.test(runId)) throw new Error(`非法 runId：${runId}`);
		return `/api/workflows/runs/${runId}`;
	}

	#projectQuery(projectId: string | undefined): string {
		return projectId === undefined ? "" : `?projectId=${encodeURIComponent(projectId)}`;
	}

	async #request<T>(method: string, pathAndQuery: string, { body, signal }: { body?: unknown; signal?: AbortSignal }): Promise<T> {
		const url = this.#baseUrl + pathAndQuery;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
		const onOuterAbort = () => controller.abort();
		signal?.addEventListener("abort", onOuterAbort, { once: true });
		let res: Response;
		try {
			res = await fetch(url, {
				method,
				headers: {
					"content-type": "application/json",
					...(this.#authHeader !== undefined ? { authorization: this.#authHeader } : {}),
				},
				...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				signal: controller.signal,
			});
		} catch (error) {
			throw new WorkflowApiError(0, `请求失败：${String((error as Error)?.message ?? error)}`, url);
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onOuterAbort);
		}
		const json = await res.json().catch(() => null);
		if (!res.ok) {
			const message = typeof (json as { error?: unknown })?.error === "string" ? (json as { error: string }).error : `HTTP ${res.status}`;
			throw new WorkflowApiError(res.status, message, url, json);
		}
		return json as T;
	}
}
