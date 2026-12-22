/** SDK 契约类型：与 pi-durable-bot I4 REST API 一一对应（七接口）。 */

/** 客户端构造选项。Basic 认证信息只应保存在项目服务端，不进入浏览器前端。 */
export interface WorkflowClientOptions {
	/** 服务地址，如 http://127.0.0.1:3000 */
	baseUrl: string;
	/** 默认随请求携带的项目标识（run 的归属与隔离维度） */
	projectId?: string;
	/** Basic 认证用户名（服务端 DEMO_PASSWORD 模式下为 "demo"） */
	username?: string;
	/** Basic 认证口令 */
	password?: string;
	/** 单请求超时（毫秒），默认 15000 */
	requestTimeoutMs?: number;
}

export interface StartOptions {
	/** 注册工作流 ID（脚本目录白名单内的 *.workflow.js 文件名） */
	workflowId: string;
	/** 幂等键：网络重试必须复用同一 requestId（SDK 已保证） */
	requestId?: string;
	/** 脚本参数（JSON 对象） */
	args?: Record<string, unknown>;
	/** 覆盖客户端默认 projectId */
	projectId?: string;
}

export interface StartResult {
	runId: string;
	status: string;
	duplicate: boolean;
	note?: string;
}

export interface RegisteredWorkflow {
	id: string;
	size: number;
	updatedAt: string | null;
}

export interface RunSummary {
	runId: string;
	status: string;
	projectId: string | null;
	workflowId: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface RunDetail extends RunSummary {
	args: Record<string, unknown> | null;
	owner: string | null;
	cancellation: unknown;
	journalEntries: number;
	events: number;
	result: unknown;
	error: string | null;
}

export interface WorkflowEvent {
	sequence: number;
	type: string;
	nodeId?: string;
	attempt?: number;
	status?: string;
	error?: string;
}

export interface ArtifactInfo {
	path: string;
	size: number;
}

export interface ArtifactContent {
	runId: string;
	path: string;
	content: string;
}

export interface CancelResult {
	runId: string;
	phase: string;
	cancelledTasks: number;
}

export interface ListRunsOptions {
	projectId?: string;
	limit?: number;
}

export interface RunQueryOptions {
	projectId?: string;
	/** 事件增量游标：只返回 sequence 大于该值的事件 */
	after?: number;
	/** 中止本次请求（fetch AbortSignal） */
	signal?: AbortSignal;
}

/** waitForCompletion 的终态集合（interrupted 视为终态：恢复受阻转人工）。 */
export const TERMINAL_STATUSES: readonly string[] = ["completed", "failed", "cancelled", "interrupted"];

export function isTerminalStatus(status: string): boolean {
	return TERMINAL_STATUSES.includes(status);
}

export interface WaitForCompletionOptions {
	/** 总超时（毫秒），默认 600000（10 分钟） */
	timeoutMs?: number;
	/** 轮询间隔（毫秒），默认 2000 */
	intervalMs?: number;
	/** 中止轮询（注意：停止客户端轮询不等于取消服务端任务——需要取消请显式调用 cancel） */
	signal?: AbortSignal;
}

export interface WatchEventsOptions {
	/** 起始游标（含），缺省从头开始 */
	fromSequence?: number;
	/** 轮询间隔（毫秒），默认 2000 */
	intervalMs?: number;
	/** 中止订阅 */
	signal?: AbortSignal;
}
