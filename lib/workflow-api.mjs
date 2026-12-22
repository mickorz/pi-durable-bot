// I4: Workflow REST API（宿主 HTTP 层）——七个接口，全部复用已冻结底座能力。
// 约束：脚本仅按注册 ID 调用（resolveAuthorizedScriptPath 白名单）；复用 server 层
// authorized/sameOrigin 鉴权（本模块在 route() 的同源检查之后挂载）；产物访问限制在
// 所属 Run 的隔离目录；单活动 Run + 停止未确认禁止新启动（API 层前置门禁）。
// 自包含错误处理（ApiError → sendJson），不依赖 server.mjs 的 HttpError（避免入口循环导入）。
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./agent.mjs";
import { startWorkflowIdempotent, cancelWorkflowRun, getWorkflowRuntime } from "../packages/durable-workflow/src/workflow/production.mjs";
import { safeResolve, ensureInsideReal } from "../packages/durable-workflow/src/project-skills.mjs";

class ApiError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

function sendJson(res, status, body) {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(JSON.stringify(body));
}

async function readBody(req) {
	let raw = "";
	for await (const chunk of req) raw += chunk;
	if (raw.length > 100_000) throw new ApiError(413, "请求体过大");
	if (!raw) return {};
	try { return JSON.parse(raw); } catch { throw new ApiError(400, "请求不是合法 JSON"); }
}

// 单活动 Run 前置门禁：存在非终态 Run（含取消进行中/停止未确认）时拒绝新启动。
// interrupted 在本底座归类为终态（恢复受阻转人工，不阻塞新任务）。
const TERMINAL_API = new Set(["completed", "failed", "cancelled", "interrupted"]);
async function findBlockingRun(persistence) {
	const runs = await persistence.listRuns();
	return runs.find((r) => {
		const terminal = TERMINAL_API.has(r.status);
		const stopPending = r.cancellation !== undefined
			&& r.status !== "completed" && r.status !== "failed" && r.status !== "cancelled";
		return !terminal || stopPending;
	}) ?? null;
}

/** 归属声明归一化：undefined/null/空串 → null（未声明）。 */
function claimProjectId(value) {
	if (value === undefined || value === null || value === "") return null;
	return String(value).slice(0, 100);
}

/** 归属校验：Run 记录了 projectId 时，请求方必须声明同一 projectId（严格模式，未声明也拒绝）。 */
function assertProjectOwnership(run, claimed) {
	const owner = claimProjectId(run?.meta?.projectId);
	if (owner === null) return;
	if (claimed === null) throw new ApiError(403, `Run 属于项目 ${owner}，请求未声明 projectId`);
	if (owner !== claimed) throw new ApiError(403, `Run 属于项目 ${owner}，与请求方 ${claimed} 不符`);
}

const RUN_ID_RE = /^run-[a-z0-9-]+$/;

/** 列出 Run 隔离产物目录下的文件（相对 run 根目录）。 */
async function walkArtifacts(base, rel = "", out = []) {
	let entries;
	try { entries = await readdir(base, { withFileTypes: true }); } catch { return out; }
	for (const e of entries) {
		const relPath = rel ? `${rel}/${e.name}` : e.name;
		if (e.isDirectory()) {
			if (rel.split("/").length >= 8) continue;
			await walkArtifacts(join(base, e.name), relPath, out);
		} else {
			const st = await stat(join(base, e.name)).catch(() => null);
			out.push({ path: relPath, size: st?.size ?? 0 });
		}
	}
	return out;
}

/**
 * 处理 /api/workflows* 七接口。返回 true 表示已应答（server route 据此短路）。
 * 鉴权前提：authorized()（Basic 口令）与 route() 的 sameOrigin（非 GET）已由外层完成。
 */
export async function handleWorkflowApi(req, res, url, method) {
	const path = url.pathname;
	try {
		if (process.env.WORKFLOW_ENABLED !== "1") {
			sendJson(res, 503, { error: "Workflow 入口未启用（WORKFLOW_ENABLED=1）" });
			return true;
		}
		const runtime = getWorkflowRuntime();
		if (runtime === null) {
			sendJson(res, 503, { error: "Workflow 运行时未装配" });
			return true;
		}
		const { persistence } = runtime;
		const query = url.searchParams;

		// ① GET /api/workflows —— 已注册工作流（脚本目录白名单内的 *.workflow.js）
		if (method === "GET" && path === "/api/workflows") {
			const entries = await readdir(runtime.defaultScriptDir, { withFileTypes: true }).catch(() => []);
			const workflows = [];
			for (const e of entries) {
				if (!e.isFile() || !e.name.endsWith(".workflow.js")) continue;
				const st = await stat(join(runtime.defaultScriptDir, e.name)).catch(() => null);
				workflows.push({ id: e.name, size: st?.size ?? 0, updatedAt: st?.mtime?.toISOString() ?? null });
			}
			sendJson(res, 200, { workflows });
			return true;
		}

		// ② POST /api/workflows/runs —— 启动（幂等：同 requestId 重放返回原 run）
		if (method === "POST" && path === "/api/workflows/runs") {
			const body = await readBody(req);
			const workflowId = String(body.workflowId ?? "").trim();
			if (!workflowId || workflowId.includes("..") || workflowId.includes("/") || workflowId.includes("\\")) {
				throw new ApiError(400, "workflowId 必须是授权 workflows 目录内的脚本文件名");
			}
			// I5-P1：列表与启动共用同一白名单规则（仅 *.workflow.js）
			if (!workflowId.endsWith(".workflow.js")) {
				throw new ApiError(400, "workflowId 必须以 .workflow.js 结尾（与注册列表一致）");
			}
			if (body.args !== undefined && (typeof body.args !== "object" || Array.isArray(body.args) || body.args === null)) {
				throw new ApiError(400, "args 必须是 JSON 对象");
			}
			const requestId = typeof body.requestId === "string" && body.requestId ? body.requestId.slice(0, 200) : `api:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
			// 幂等重放优先（I5-P0：按 projectId+requestId 组合键查重，与事务内存储键一致）：
			// 同 requestId 已有 Run 时走 startWorkflowIdempotent 的 duplicate 路径，不受单活动门禁拦截（重放不是新启动）
			const startProjectId = typeof body.projectId === "string" && body.projectId ? body.projectId.slice(0, 100) : undefined;
			const replay = await persistence.getRunByRequestId(requestId, startProjectId).catch(() => null);
			if (replay === null) {
	// 停止未确认禁止启动新任务（API 层门禁；engine 单活动约束为第二道防线）
				const blocking = await findBlockingRun(persistence);
				if (blocking) {
					throw new ApiError(409, `存在未终结的 Workflow Run：${blocking.runId}（状态 ${blocking.status}${blocking.cancellation !== undefined ? "，取消未确认" : ""}），禁止启动新任务`);
				}
			}
			let started;
			try {
				started = await startWorkflowIdempotent({
					scriptName: workflowId,
					args: body.args,
					requestId,
					cwd: config.workspaceRoot,
					...(body.projectId !== undefined ? { projectId: startProjectId } : {}),
				});
			} catch (error) {
				// resolveAuthorizedScriptPath 越权 / 脚本缺失 → 400（不暴露内部路径细节）
				throw new ApiError(400, String(error?.message ?? error).slice(0, 200));
			}
			if (started.status === "rejected_running") {
				sendJson(res, 409, { error: started.error, runId: null, duplicate: true, status: "rejected_running" });
				return true;
			}
			sendJson(res, started.duplicate ? 200 : 201, {
				runId: started.runId,
				status: started.status,
				duplicate: started.duplicate,
				...(started.duplicate ? { note: "同 requestId 重放，返回既有 Run" } : {}),
			});
			return true;
		}

		// ③ GET /api/workflows/runs —— 运行历史（?projectId 过滤 ?limit 截断）
		if (method === "GET" && path === "/api/workflows/runs") {
			const runs = await persistence.listRuns();
			const projectId = query.get("projectId");
			const limit = Math.min(Math.max(Number(query.get("limit") || 50), 1), 200);
			const items = runs
				.filter((r) => projectId === null || String(r.meta?.projectId ?? "") === String(projectId))
				.map((r) => ({
					runId: r.runId, status: r.status, projectId: r.meta?.projectId ?? null,
					workflowId: r.meta?.name ?? null, createdAt: r.createdAt, updatedAt: r.updatedAt,
				}))
				.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
				.slice(0, limit);
			sendJson(res, 200, { runs: items });
			return true;
		}

		// ④⑤⑥⑦ 单 Run 子资源：/api/workflows/runs/:id[/events|/artifacts] 与 cancel
		const single = path.match(/^\/api\/workflows\/runs\/(run-[a-z0-9-]+)(?:\/(events|artifacts|cancel))?$/);
		if (single) {
			const runId = single[1];
			const sub = single[2] ?? "";
			const run = await persistence.getRun(runId).catch(() => null);
			if (!run) throw new ApiError(404, `Run 不存在：${runId}`);
			const projectId = method === "POST"
				? claimProjectId(query.get("projectId") ?? (await readBody(req).catch(() => ({}))).projectId)
				: claimProjectId(query.get("projectId"));
			assertProjectOwnership(run, projectId);

			// ④ GET /runs/:id —— 运行详情
			if (method === "GET" && sub === "") {
				sendJson(res, 200, {
					runId: run.runId, status: run.status, projectId: run.meta?.projectId ?? null,
					workflowId: run.meta?.name ?? null, args: run.args ?? null,
					createdAt: run.createdAt, updatedAt: run.updatedAt,
					owner: run.ownership?.ownerInstanceId ?? null,
					cancellation: run.cancellation ?? null,
					journalEntries: (run.journal ?? []).length,
					events: (run.events ?? []).length,
					result: run.result ?? null,
					error: run.error ?? null,
				});
				return true;
			}
			// ⑤ GET /runs/:id/events —— 节点执行事件（?after 增量）
			if (method === "GET" && sub === "events") {
				const after = Number(query.get("after") || 0);
				const events = await persistence.readEvents(runId, Number.isFinite(after) && after >= 0 ? after : undefined);
				sendJson(res, 200, {
					runId, events: events.map((e) => {
						const item = { sequence: e.sequence, type: e.type };
						if (e.nodeId !== undefined) item.nodeId = e.nodeId;
						if (e.attempt !== undefined) item.attempt = e.attempt;
						if (e.status !== undefined) item.status = e.status;
						if (e.error !== undefined) item.error = String(e.error).slice(0, 200);
						return item;
					}),
				});
				return true;
			}
			// ⑦ GET /runs/:id/artifacts —— 产物列表 / ?path= 读取（限 Run 隔离目录内文本）
			if (method === "GET" && sub === "artifacts") {
				if (!RUN_ID_RE.test(runId)) throw new ApiError(400, "非法 runId");
				const runDir = join(config.workspaceRoot, "xtemp", "runs", runId);
				const rel = query.get("path");
				if (rel === null) {
					sendJson(res, 200, { runId, artifacts: await walkArtifacts(runDir) });
					return true;
				}
				// 单文件读取：safeResolve + ensureInsideReal 双重限定在本 Run 目录内
				let full;
				try { full = safeResolve(runDir, rel).full; } catch { throw new ApiError(403, "产物路径越出本 Run 隔离目录"); }
				try { await ensureInsideReal(runDir, full); } catch { throw new ApiError(403, "产物路径越出本 Run 隔离目录"); }
				const content = await readFile(full, "utf8").catch(() => null);
				if (content === null) throw new ApiError(404, `产物不存在：${rel}`);
				if (content.length > 512 * 1024) throw new ApiError(413, "产物过大（>512KB，文本接口仅支持小文件）");
				sendJson(res, 200, { runId, path: rel, content });
				return true;
			}
			// ⑥ POST /runs/:id/cancel —— 取消（统一取消传播）
			if (method === "POST" && sub === "cancel") {
				try {
					const sweep = await cancelWorkflowRun({ runId });
					// I5-P1：结构化 phase 映射 HTTP 状态——already-terminal（终态保护）返回 409 而非 200
					const phase = sweep.phase ?? "done";
					if (phase === "already-terminal") {
						throw new ApiError(409, `Run 已处于终态，无需取消（runId=${runId}）`);
					}
					sendJson(res, 200, {
						runId, phase,
						cancelledTasks: Array.isArray(sweep.cancelledTasks) ? sweep.cancelledTasks.length : 0,
					});
				} catch (error) {
					const message = String(error?.message ?? error);
					// 终态保护（T22）：已完成/已取消的 Run 拒绝重复取消 → 409
					throw new ApiError(/终态|已取消|已取消|already/.test(message) ? 409 : 500, message.slice(0, 200));
				}
				return true;
			}
			throw new ApiError(405, `不支持的方法/子资源组合：${method} ${sub}`);
		}

		// 前缀命中但未匹配任何接口 → 404（统一 JSON 应答，不落到 server 通用 404）
		sendJson(res, 404, { error: "Workflow 接口不存在" });
		return true;
	} catch (error) {
		const status = error instanceof ApiError ? error.status : 500;
		if (status === 500) console.error("[workflow-api] 请求出错：", error?.stack || error);
		sendJson(res, status, { error: status === 500 ? "服务器出错，详情见服务器日志" : String(error?.message ?? error) });
		return true;
	}
}
