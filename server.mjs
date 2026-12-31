// HTTP 服务：静态页面、JSON 接口和 SSE 推送
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join as pathJoin } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { config, Delegations, Index, Meta, Notes, openAgent, Reminders } from "./lib/agent.mjs";
import { Schedules, BackgroundJobs, Parents, scheduleInTx, manageScheduleInTx, backgroundInTx } from "./lib/v3.mjs";
import {
	MemoryDoc, SkillsDoc, decideMemoryInTx, decideSkillInTx, knowledgeStatus, personalError,
	proposeMemoryInTx, proposeSkillInTx, publicMemory, publicSkills,
} from "./lib/personal.mjs";
import { readKnowledge, searchKnowledge } from "./lib/knowledge.mjs";
import { WechatChannel, WechatState } from "./lib/wechat.mjs";
import { AttachmentError, buildUserContent, imageAt, parseAttachments, splitUserContent } from "./lib/attachments.mjs";
import { modelRefId, parseModelToken } from "./lib/models.mjs";
import { handleWorkflowApi } from "./lib/workflow-api.mjs";
import { readAllEvents, buildSnapshot, queryEvents, listRuns, assembleSpans, exportChromeTrace, growthAttribution, compactionAnalysis, detectAnomalies, diffContextSnapshots, attemptAnalysis, drillDown } from "@mickorz/trace-node";

// Agent Profiler 查询：trace spool 目录（data/traces，agent.mjs 装配时写入）；只读
const profilerSpoolDir = new URL("./data/traces/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const PROFILER_SESSION = "assistant";
const SSE_INTERVAL_MS = 500;

async function handleProfilerApi(req, res, url, method, path) {
	if (method !== "GET") throw new HttpError(405, "Profiler 查询只读");
	const { events, badLines } = readAllEvents(profilerSpoolDir, PROFILER_SESSION);
	const focusTraceId = url.searchParams.get("traceId") ?? undefined;
	if (path === "/api/snapshot") {
		const snap = buildSnapshot(events, focusTraceId);
		return sendJsonOk(res, { ...snap, badLines, partial: badLines > 0 });
	}
	if (path === "/api/runs") return sendJsonOk(res, { runs: listRuns(events) });
	if (path === "/api/profiler/analysis") {
		// P2 归因分析：增长排行（CTX-05，支持 delta/cumulative 口径切换）/ 压缩分析（CMP-03/04）/ 异常规则（CTX-08，阈值可调）/ 快照 diff（CTX-07）/ attempt 序列
		const { spans } = assembleSpans(events);
		const ctxEvents = events.filter((e) => e.kind === "context.build");
		let rules = undefined;
		const rulesParam = url.searchParams.get("rules");
		if (rulesParam) {
			try {
				const parsed = JSON.parse(rulesParam);
				rules = {
					growthTokensAtLeast: Number(parsed.growthTokensAtLeast) || undefined,
					usagePercentAtLeast: Number(parsed.usagePercentAtLeast) || undefined,
					consecutiveGrowthRounds: Number(parsed.consecutiveGrowthRounds) || undefined,
				};
			} catch { /* 非法 rules 参数走默认阈值 */ }
		}
		const growthMode = url.searchParams.get("growthMode") === "cumulative" ? "cumulative" : "delta";
		return sendJsonOk(res, {
			growth: growthAttribution(events, spans, growthMode),
			compaction: compactionAnalysis(events, spans),
			anomalies: detectAnomalies(ctxEvents, rules),
			snapshotDiff: diffContextSnapshots(ctxEvents).slice(-20),
			attempts: attemptAnalysis(events).slice(0, 20),
		});
	}
	if (path === "/api/profiler/drill") {
		// CTX-06 来源下钻：按 sourceId 检索关联事件与 span（正文不返回，NFR-09）
		const sourceId = url.searchParams.get("sourceId");
		if (!sourceId) throw new HttpError(400, "缺少 sourceId");
		const { spans } = assembleSpans(events);
		const hit = drillDown(events, spans, sourceId);
		return sendJsonOk(res, { sourceId, ...hit });
	}
	if (path === "/api/events") {
		const q = queryEvents(events, {
			after: Number(url.searchParams.get("after") ?? 0),
			limit: Math.min(1000, Number(url.searchParams.get("limit") ?? 500)),
			agentId: url.searchParams.get("agentId") ?? undefined,
			kind: url.searchParams.get("kind") ?? undefined,
			spanId: url.searchParams.get("spanId") ?? undefined,
			traceId: focusTraceId,
		});
		return sendJsonOk(res, q);
	}
	if (path === "/api/profiler/debug") {
		const sink = globalThis.__profilerSink;
		return sendJsonOk(res, { hasSink: sink != null, diagnostics: sink?.diagnostics?.() ?? null, mode: sink?.mode ?? null });
	}
	if (path === "/api/health") {
		return sendJsonOk(res, { ok: true, session: PROFILER_SESSION, spoolDir: profilerSpoolDir });
	}
	if (path === "/api/export/chrome") {
		const { spans, running } = assembleSpans(events);
		const { traceEvents } = exportChromeTrace(spans, running);
		res.writeHead(200, { "content-type": "application/json", "content-disposition": 'attachment; filename="trace.chrome.json"' });
		return res.end(JSON.stringify({ traceEvents }));
	}
	if (path === "/api/stream") {
		// SSE 批量增量（500ms；客户端断开即停，绝不反压执行进程）
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
		let cursor = Number(url.searchParams.get("after") ?? 0);
		const timer = setInterval(() => {
			try {
				const { events: fresh } = readAllEvents(profilerSpoolDir, PROFILER_SESSION);
				const q = queryEvents(fresh, { after: cursor, limit: 500 });
				cursor = q.cursor;
				res.write(`data: ${JSON.stringify({ events: q.events, cursor: q.cursor, hasMore: q.hasMore })}\n\n`);
				const snap = buildSnapshot(fresh);
				res.write(`event: snapshot\ndata: ${JSON.stringify({ cursor: snap.cursor, running: snap.running, counts: snap.counts })}\n\n`);
			} catch (err) {
				res.write(`event: error\ndata: ${JSON.stringify({ message: String(err).slice(0, 200) })}\n\n`);
			}
		}, SSE_INTERVAL_MS);
		req.on("close", () => clearInterval(timer));
		return;
	}
	throw new HttpError(404, "Profiler 接口不存在");
}

function sendJsonOk(res, data) {
	res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(JSON.stringify(data));
}

import { SubagentAgentTools } from "@mickorz/durable-workflow/subagent-tools";

const { harness, root, agentModel, modelLabel, models } = await openAgent(ctx);
const startedAt = new Date().toISOString();
const wechatEnabled = process.env.WECHAT_ENABLED === "1";
if (wechatEnabled && (!process.env.WECHAT_WEBHOOK_KEY || !process.env.WECHAT_SEND_TOKEN)) {
  throw new Error("微信启用时必须设置 WECHAT_WEBHOOK_KEY 和 WECHAT_SEND_TOKEN");
}
const wechat = wechatEnabled ? new WechatChannel({
  harness, root, agentModel, indexDoc: Index, context: ctx,
  sendURL: process.env.WECHAT_SEND_URL || "http://127.0.0.1:18790/v1/send",
  sendToken: process.env.WECHAT_SEND_TOKEN,
}) : null;
if (wechat) await wechat.start();
// 整个会话库的任务图（每个持久任务的状态），所有 SSE 连接共用一份
// 1.8.0: taskGraph(ctx) 改为 watchTaskGraph(ctx) 推模式；单一 listener 广播给多个 SSE 连接
const taskGraph = await harness.watchTaskGraph(ctx);
const graphListeners = new Set();
taskGraph.start(async () => {
	for (const listener of graphListeners) listener();
});
const publicFile = (name) => new URL(`./public/${name}`, import.meta.url);
const staticAssets = {
	"/": { file: publicFile("index.html"), type: "text/html; charset=utf-8" },
	"/style.css": { file: publicFile("style.css"), type: "text/css; charset=utf-8" },
	"/app.js": { file: publicFile("app.js"), type: "text/javascript; charset=utf-8" },
	"/v3.js": { file: publicFile("v3.js"), type: "text/javascript; charset=utf-8" },
	"/failures.js": { file: publicFile("failures.js"), type: "text/javascript; charset=utf-8" },
	"/profiler/": { file: publicFile("profiler/report.html"), type: "text/html; charset=utf-8" },
	"/profiler/index.html": { file: publicFile("profiler/report.html"), type: "text/html; charset=utf-8" },
	"/profiler/report.html": { file: publicFile("profiler/report.html"), type: "text/html; charset=utf-8" },
	"/profiler/bundle.js": { file: publicFile("profiler/bundle.js"), type: "text/javascript; charset=utf-8" },
	"/profiler/bundle.css": { file: publicFile("profiler/bundle.css"), type: "text/css; charset=utf-8" },
	"/profiler/classic.html": { file: publicFile("profiler/classic.html"), type: "text/html; charset=utf-8" },
};

class HttpError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

// 任何对外输出（页面、日志）前都抹掉 Key，防止中转把 Key 回显在报错里
const secret = process.env.LLM_API_KEY || "";
const redact = (value) => (secret.length >= 8 ? String(value).replaceAll(secret, "***") : String(value));

// 存储提交失败后 Session 不可再用，退出进程交给 Docker 或 dev.sh 拉起，重开后从存储恢复
function exitIfFatal(error) {
	if (/poisoned|SessionFailed|session_failed/i.test(`${error?.name} ${error?.message}`)) {
		console.error("存储不可用，进程退出等待重启：", redact(error.message));
		process.exit(1);
	}
}

function sendJson(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(payload);
}

async function readBody(req, limit = 100_000) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > limit) throw new HttpError(413, "请求太大");
		chunks.push(chunk);
	}
	if (size === 0) return {};
	try {
		const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "请求体必须是 JSON 对象");
		return parsed;
	} catch (error) {
		if (error instanceof HttpError) throw error;
		throw new HttpError(400, "请求不是合法 JSON");
	}
}

function authorized(req) {
	if (!config.password) return true;
	const header = req.headers.authorization || "";
	if (!header.startsWith("Basic ")) return false;
	const given = Buffer.from(Buffer.from(header.slice(6), "base64").toString("utf8"));
	const expected = Buffer.from(`demo:${config.password}`);
	return given.length === expected.length && timingSafeEqual(given, expected);
}

// 写操作只接受同源请求，挡住跨站页面借浏览器缓存的口令发请求
function sameOrigin(req) {
	const origin = req.headers.origin;
	if (!origin) return true;
	try {
		return new URL(origin).host === req.headers.host;
	} catch {
		return false;
	}
}

function secureMatch(given, expected) {
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(String(expected || ""));
  return a.length === b.length && b.length > 0 && timingSafeEqual(a, b);
}

async function getConversation(id) {
	const conversation = Number.isInteger(id) && id !== root.id ? await harness.conversation(id, ctx) : undefined;
	if (!conversation) throw new HttpError(404, "会话不存在");
	return conversation;
}

// 建会话和登记会话列表放在同一个事务里，不会出现列表里看不到的会话
const registerIn = (item) => async (tx, conversationId) => {
	(await tx.doc(Index)).items.push({ id: conversationId, createdAt: new Date().toISOString(), ...item });
};

async function updateTitle(id, title) {
	await root.commit(async (tx) => {
		const item = (await tx.doc(Index)).items.find((i) => i.id === id);
		if (item && item.title === "新对话") item.title = title;
	}, ctx);
}

const sameConversation = (a, b) => Number(a) === Number(b);

// 归档或移出列表前，先停掉这个会话还没做完的提醒、计划和后台任务。
// 列表改动放在这之后：停失败时，会话仍留在当前列表里。
async function quietConversation(id) {
	const conversation = await getConversation(id);
	const taskIds = await conversation.commit(async (tx) => {
		const ids = [];
		for (const item of (await tx.doc(Schedules, conversation.id)).items) {
			if (item.status !== "active" && item.status !== "paused") continue;
			item.status = "cancelled";
			item.revision = (item.revision ?? 0) + 1;
			if (item.jobId != null) ids.push(item.jobId);
		}
		for (const item of (await tx.doc(Reminders, conversation.id)).items) {
			if (item.status !== "scheduled") continue;
			item.status = "cancelled";
			if (item.id != null) ids.push(item.id);
		}
		for (const item of (await tx.doc(BackgroundJobs, conversation.id)).items) {
			if (item.status !== "running" || item.taskId == null) continue;
			item.status = "cancelled";
			ids.push(item.taskId);
		}
		return ids;
	}, ctx);
	for (const taskId of taskIds) {
		try {
			await harness.abortTask(taskId, ctx);
		} catch (error) {
			console.error("停止会话任务失败：", redact(error?.message || error));
		}
	}
}

async function shelveConversation(id, action) {
	const index = await harness.snapshot(Index, ctx);
	if (!(index?.items ?? []).some((item) => sameConversation(item.id, id))) {
		throw new HttpError(400, "会话不在列表里");
	}
	const wechatState = await harness.snapshot(WechatState, ctx);
	const bound = Object.values(wechatState?.bindings ?? {}).some((binding) => sameConversation(binding?.conversationId, id));
	if (bound) throw new HttpError(400, "这是微信通道正在使用的会话，不能归档或删除。");
	if (action !== "restore") await quietConversation(id);
	return root.commit(async (tx) => {
		const items = (await tx.doc(Index)).items;
		const at = items.findIndex((item) => sameConversation(item.id, id));
		if (at < 0) throw new HttpError(400, "会话不在列表里");
		if (action === "remove") {
			const [removed] = items.splice(at, 1);
			return { id: removed.id, removed: true };
		}
		const item = items[at];
		if (action === "archive") {
			if (!item.archivedAt) item.archivedAt = new Date().toISOString();
		} else {
			item.archivedAt = null;
		}
		return { id: item.id, archivedAt: item.archivedAt ?? null };
	}, ctx);
}

const contentText = (content) =>
	typeof content === "string" ? content : (content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");

// view 快照面向 UI：超长文本头尾各留一段并标注截断，避免单次 SSE 快照数 MB（模型上下文不受影响）
const clipViewText = (value, limit) => {
	const text = String(value ?? "");
	if (text.length <= limit) return text;
	const half = Math.floor(limit / 2);
	return `${text.slice(0, half)}\n…[已截断 ${text.length - limit} 字]…\n${text.slice(-half)}`;
};

// 把 Harness 的视图压成前端要的样子
async function simplifyView(conversationId, value) {
	const entries = [];
	for (const entry of value.entries ?? []) {
		const message = entry.model?.[0];
		if (!message) continue;
		if (entry.kind === "pi.user") {
			const { text, attachments } = splitUserContent(message.content);
			for (const a of attachments) {
				if (a.kind === "image" && a.index !== undefined) a.url = `/api/conversations/${conversationId}/images/${entry.id}/${a.index}`;
			}
			entries.push({ id: entry.id, kind: "user", text: clipViewText(text, 8000), attachments });
		} else if (entry.kind === "pi.assistant") {
			const parts = Array.isArray(message.content) ? message.content : [];
			entries.push({
				id: entry.id,
				kind: "assistant",
				text: clipViewText(contentText(parts), 12000),
				toolCalls: parts.filter((p) => p.type === "toolCall").map((p) => ({ id: p.id, name: p.name, args: p.arguments })),
				error: message.stopReason === "error" ? redact(message.errorMessage || "模型调用失败") : undefined,
			});
		} else if (entry.kind === "pi.tool-result") {
			entries.push({
				id: entry.id,
				kind: "tool",
				toolCallId: message.toolCallId,
				name: message.toolName,
				// 去掉 Harness 给错误结果包的 <harness> 标签，前端只显示人话
				text: clipViewText(contentText(message.content).replace(/<\/?harness>/g, "").replace(/^\s*\[error\]\s*/m, "").trim(), 4000),
				isError: Boolean(message.isError),
			});
		}
	}
	const live = value.docs?.["pi.live"] ?? {};
	const notes = (await harness.snapshot(Notes, conversationId, ctx)) ?? {};
	const reminders = (await harness.snapshot(Reminders, conversationId, ctx))?.items ?? [];
	const subagents = (await harness.snapshot(Delegations, conversationId, ctx))?.items ?? [];
	const backgroundChildren = (await harness.snapshot(BackgroundJobs, conversationId, ctx))?.items ?? [];
	const children = (await harness.snapshot(Index, ctx))?.children ?? {};
	const v3Children = (await harness.snapshot(Parents, ctx))?.children ?? {};
	// 本会话和它派出的子会话里还活着的任务
	const mine = new Set([conversationId, ...subagents.map((a) => a.conversationId),
		...backgroundChildren.map((a) => a.conversationId).filter((id) => id != null)]);
	const tasks = Object.values(taskGraph.value?.tasks ?? {})
		.filter((t) => mine.has(t.conversationId))
		.map((t) => ({
			id: t.id,
			kind: t.kind,
			status: t.state.status,
			phase: t.state.phase ?? null,
			owner: t.owner ?? null,
			background: t.background,
			conversationId: t.conversationId,
			conversations: t.conversations,
		}));
	return {
		conversationId,
		entries,
		live,
		busy: Object.keys(live).length > 0,
		inbox: value.docs?.["pi.inbox"]?.items?.length ?? 0,
		notes: { todos: notes.todos ?? [], memos: notes.memos ?? [] },
		usage: value.docs?.["pi.usage"] ?? null,
		tasks,
		reminders: [...reminders].sort((a, b) => a.at - b.at).map(({ id, text, at, status }) => ({ id, text, at, status })),
		subagents,
		parentId: children[conversationId] ?? v3Children[conversationId] ?? null,
	};
}

async function streamEvents(req, res, conversation) {
	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-store",
		connection: "keep-alive",
		"x-accel-buffering": "no",
	});
	// 先挂好清理，异步准备期间断开也能释放
	let closed = false;
	let view = null;
	let current = null;
	let unsubscribe = null;
	let unsubscribeGraph = null;
	let timer = null;
	const ping = setInterval(() => {
		if (res.writableLength === 0) res.write(": ping\n\n");
	}, 15_000);
	const cleanup = () => {
		if (closed) return;
		closed = true;
		clearInterval(ping);
		clearTimeout(timer);
		unsubscribe?.();
		unsubscribeGraph?.();
		view?.detach();
	};
	res.on("close", cleanup);

	// 同一连接同时只推一份；推送期间来的变化合并成下一份最新的。客户端读得慢时等 drain，不堆积旧快照
	let pushing = false;
	let dirty = false;
	const push = async () => {
		timer = null;
		if (closed || !view) return;
		if (pushing) {
			dirty = true;
			return;
		}
		pushing = true;
		try {
			do {
				dirty = false;
				if (!current) return;
				const payload = await simplifyView(conversation.id, current);
				if (closed) return;
				if (!res.write(`event: view\ndata: ${JSON.stringify(payload)}\n\n`)) {
					await new Promise((resolve) => res.once("drain", resolve).once("close", resolve));
				}
			} while (dirty && !closed);
		} catch (error) {
			console.error("推送失败：", redact(error.message));
			exitIfFatal(error);
		} finally {
			pushing = false;
		}
	};
	const schedule = () => {
		if (!timer && !closed) timer = setTimeout(push, 150);
	};

	// 1.8.0 的 Observation.value 固定为挂载时快照；后续更新只从 advance(call) 的 call.value 获取
	view = await harness.observeConversation(conversation.id, {
		advance: (call) => { if (call?.kind === "value") { current = call.value; schedule(); } },
		end: () => {},
	}, ctx);
	current = view.value;
	if (closed) return view.detach();
	unsubscribe = view.detach;
	const graphListener = () => schedule();
	graphListeners.add(graphListener);
	unsubscribeGraph = () => graphListeners.delete(graphListener);
	await push();
}

async function route(req, res) {
	const url = new URL(req.url, "http://localhost");
	const path = url.pathname;
	const method = req.method;
	if (method !== "GET" && !sameOrigin(req)) throw new HttpError(403, "只接受同源请求");

	// I4：Workflow REST API（/api/workflows*）——鉴权已由外层 authorized + 同源检查完成
	if (path === "/api/workflows" || path.startsWith("/api/workflows/")) {
		await handleWorkflowApi(req, res, url, method);
		return;
	}

	// Agent Profiler 查询 API（/api/profiler*）——只读本地 trace spool，鉴权同外层
	if (path.startsWith("/api/profiler") || path === "/api/snapshot" || path === "/api/runs" || path === "/api/events" || path === "/api/stream" || path === "/api/export/chrome" || path === "/api/health") {
		await handleProfilerApi(req, res, url, method, path);
		return;
	}

	const asset = method === "GET" && staticAssets[path];
	if (asset) {
		const body = await readFile(asset.file);
		res.writeHead(200, { "content-type": asset.type, "cache-control": "no-store" });
		return res.end(body);
	}
	if (method === "GET" && path === "/api/wechat/status") {
    return sendJson(res, 200, wechat ? await wechat.status() : { enabled: false });
  }
	if (method === "GET" && path === "/api/personal") {
		const [memory, skills] = await Promise.all([
			harness.snapshot(MemoryDoc, ctx),
			harness.snapshot(SkillsDoc, ctx),
		]);
		return sendJson(res, 200, { memory: publicMemory(memory), skills: publicSkills(skills), knowledge: knowledgeStatus() });
	}
	// 工具失败记录：读 data/tool-failures.jsonl，最新在前，供「失败记录」页面展示与复盘
	if (method === "GET" && path === "/api/tool-failures") {
		let failures = [];
		try {
			const raw = readFileSync(pathJoin(config.dataDir, "tool-failures.jsonl"), "utf8");
			for (const line of raw.split("\n")) {
				if (!line.trim()) continue;
				try { failures.push(JSON.parse(line)); } catch { /* 跳过损坏行 */ }
			}
		} catch {
			// 文件不存在 = 还没有失败记录
		}
		return sendJson(res, 200, { failures: failures.slice(-200).reverse() });
	}
	if (path === "/api/knowledge/search" && method === "GET") {
		try {
			const found = await searchKnowledge(url.searchParams.get("q") || "", { includeHistorical: url.searchParams.get("history") === "1" });
			return sendJson(res, 200, found);
		} catch (error) {
			if (personalError(error)) throw new HttpError(400, error.message);
			throw error;
		}
	}
	if (path === "/api/knowledge/read" && method === "GET") {
		try {
			return sendJson(res, 200, await readKnowledge(url.searchParams.get("path") || "", Number(url.searchParams.get("line") || 1)));
		} catch (error) {
			if (personalError(error)) throw new HttpError(400, error.message);
			throw error;
		}
	}
	const personal = path.match(/^\/api\/personal\/(memory|skills)(?:\/([0-9a-f-]+)\/(approve|reject))?$/);
	if (personal && method === "POST") {
		const [, kind, itemId, action] = personal;
		const body = itemId ? null : await readBody(req);
		try {
			const item = await root.commit(async (tx) => {
				if (!itemId) {
					const input = { ...body, requestId: body.requestId ?? null, source: "user", approved: true, conversationId: null };
					return kind === "memory" ? proposeMemoryInTx(tx, input) : proposeSkillInTx(tx, input);
				}
				return kind === "memory" ? decideMemoryInTx(tx, itemId, action) : decideSkillInTx(tx, itemId, action);
			}, ctx);
			return sendJson(res, itemId ? 200 : 201, { item });
		} catch (error) {
			if (personalError(error)) throw new HttpError(400, error.message);
			throw error;
		}
	}
  if (method === "GET" && path === "/api/info") {
		const meta = await harness.snapshot(Meta, ctx);
		return sendJson(res, 200, { model: modelLabel, api: config.api, pid: process.pid, startedAt, boots: meta?.boots ?? 0 });
	}
	if (method === "GET" && path === "/api/models") {
		const list = models.getModels().map((m) => ({ id: `${m.provider}/${m.id}`, name: m.name || m.id, provider: m.provider, modelId: m.id }));
		return sendJson(res, 200, list);
	}
	// 会话级模型：body.model（"provider/model"）或 body.agent.model（{ provider, modelId }）；不传用默认模型
	const resolveModelRequest = (requested) => {
		if (requested === undefined || requested === null) return agentModel;
		const ref = typeof requested === "string"
			? parseModelToken(requested)
			: (requested.provider && requested.modelId ? { provider: String(requested.provider), modelId: String(requested.modelId) } : null);
		if (!ref) throw new HttpError(400, "模型参数格式非法：应为 { provider, modelId } 或 provider/model 字符串");
		const registered = models.getModels().some((m) => m.provider === ref.provider && m.id === ref.modelId);
		if (!registered) throw new HttpError(400, `未注册的模型：${modelRefId(ref)}`);
		return ref;
	};
	if (path === "/api/conversations") {
		if (method === "GET") {
			const index = await harness.snapshot(Index, ctx);
			return sendJson(res, 200, [...(index?.items ?? [])].reverse());
		}
		if (method === "POST") {
			const body = await readBody(req);
			let modelRef;
			try {
				modelRef = resolveModelRequest(body.agent?.model ?? body.model);
			} catch (error) {
				if (error instanceof HttpError) throw error;
				throw new HttpError(400, error.message);
			}
			const cwd = typeof body.agent?.cwd === "string" && body.agent.cwd.trim() ? body.agent.cwd.trim() : undefined;
			// 普通会话不启用 Workflow 子节点的策略工具（policy 默认拒绝）；需要时由 Workflow 派发侧显式挂载
			const extensions = { remove: [SubagentAgentTools] };
			const conversation = await harness.createConversation(
				{ ownership: { kind: "ownerless" }, agent: { model: modelRef, ...(cwd ? { cwd } : {}), extensions }, init: registerIn({ title: "新对话", model: modelRefId(modelRef) }) },
				ctx,
			);
			return sendJson(res, 201, { id: conversation.id, model: modelRefId(modelRef), ...(cwd ? { cwd } : {}) });
		}
	}
	const shelf = method === "POST" && path.match(/^\/api\/conversations\/(\d+)\/(archive|restore|remove)$/);
	if (shelf) {
		return sendJson(res, 200, await shelveConversation(Number(shelf[1]), shelf[2]));
	}
	if (method === "POST" && path === "/api/crash") {
		if (process.env.NODE_ENV === "production" && process.env.ENABLE_CRASH_DEMO !== "1") throw new HttpError(403, "生产环境已禁用模拟崩溃");
		sendJson(res, 200, { ok: true });
		console.log("收到模拟崩溃请求，200ms 后退出");
		setTimeout(() => process.exit(1), 200);
		return;
	}


	// v3 管理接口：数据和任务的变更都经过 Durable 的原子事务。
	const manage = path.match(/^\/api\/conversations\/(\d+)\/(management|export\.md|schedules|background|reminders)(?:\/([0-9a-f-]+))?(?:\/(pause|resume|cancel|stop))?$/);
	if (manage) {
		const conversation = await getConversation(Number(manage[1]));
		const [, , resource, itemId, action] = manage;
		if (method === "GET" && resource === "management" && !itemId) {
			const [schedules, background, reminders] = await Promise.all([
				harness.snapshot(Schedules, conversation.id, ctx),
				harness.snapshot(BackgroundJobs, conversation.id, ctx),
				harness.snapshot(Reminders, conversation.id, ctx),
			]);
			// Durable Task 异常终结时，不应继续向用户展示为“运行中”。
			const backgroundItems = await Promise.all((background?.items ?? []).map(async (item) => {
				if (item.status !== "running" || item.taskId == null) return item;
				const task = await harness.getTask(item.taskId, ctx);
				if (task?.state.status !== "terminal") return item;
				if (task.state.outcome?.status === "completed") {
					const fresh = (await harness.snapshot(BackgroundJobs, conversation.id, ctx))?.items?.find((j) => j.id === item.id);
					if (fresh?.status !== "running") return fresh ?? item;
				}
				return { ...item, status: "failed", result: item.result || "后台任务异常终止；请检查服务日志" };
			}));
			const scheduleItems = await Promise.all((schedules?.items ?? []).map(async (item) => {
				if (item.status !== "active" || item.jobId == null) return item;
				const task = await harness.getTask(item.jobId, ctx);
				if (task?.state.status !== "terminal") return item;
				if (task.state.outcome?.status === "completed") {
					const fresh = (await harness.snapshot(Schedules, conversation.id, ctx))?.items?.find((j) => j.id === item.id);
					if (fresh?.status !== "active" || fresh?.jobId !== item.jobId) return fresh ?? item;
				}
				return { ...item, status: "failed" };
			}));
			return sendJson(res, 200, {
				schedules: scheduleItems,
				background: backgroundItems,
				reminders: reminders?.items ?? [],
			});
		}
		if (method === "GET" && resource === "export.md" && !itemId) {
			const view = await harness.observeConversation(conversation.id, { advance: () => {}, end: () => {} }, ctx);
			try {
				const entries = (await simplifyView(conversation.id, view.value)).entries;
				view.detach();
				const md = ["# Pi Durable 会话 " + conversation.id, "",
					...entries.filter((entry) => entry.kind === "user" || entry.kind === "assistant")
						.map((entry) => "## " + (entry.kind === "user" ? "用户" : "助手") + "\n\n" + entry.text + "\n")].join("\n");
				res.writeHead(200, { "content-type": "text/markdown; charset=utf-8",
					"content-disposition": 'attachment; filename="conversation-' + conversation.id + '.md"',
					"cache-control": "no-store" });
				return res.end(md);
			} finally { view.dispose(); }
		}
		if (method === "POST" && resource === "schedules" && !itemId) {
			const body = await readBody(req);
			try {
				const item = await conversation.commit((tx) =>
					scheduleInTx(tx, conversation.id, body, body.requestId ?? null), ctx);
				return sendJson(res, 201, { item });
			} catch (error) { if (/任务内容|首次执行|重复间隔|requestId/.test(error.message)) throw new HttpError(400, error.message); throw error; }
		}
		if (method === "POST" && resource === "schedules" && itemId && ["pause", "resume", "cancel"].includes(action)) {
			try {
				const item = await conversation.commit((tx) => manageScheduleInTx(tx, conversation.id, itemId, action), ctx);
				if (action !== "resume") await harness.abortTask(item.jobId, ctx);
				return sendJson(res, 200, { item });
			} catch (error) { if (/计划任务不存在|当前状态/.test(error.message)) throw new HttpError(400, error.message); throw error; }
		}
		if (method === "POST" && resource === "reminders" && itemId && action === "cancel") {
			const item = await conversation.commit(async (tx) => {
				const reminder = (await tx.doc(Reminders, conversation.id)).items.find((it) => String(it.id) === itemId);
				if (!reminder || reminder.status !== "scheduled") throw new HttpError(400, "提醒已结束或不存在");
				reminder.status = "cancelled";
				return { id: reminder.id, text: reminder.text, status: reminder.status, at: reminder.at };
			}, ctx);
			await harness.abortTask(item.id, ctx);
			return sendJson(res, 200, { item });
		}
		if (method === "POST" && resource === "background" && !itemId) {
			const body = await readBody(req);
			try {
				const item = await conversation.commit((tx) =>
					backgroundInTx(tx, conversation.id, body, body.requestId ?? null), ctx);
				return sendJson(res, 201, { item });
			} catch (error) { if (/后台任务说明|requestId/.test(error.message)) throw new HttpError(400, error.message); throw error; }
		}
		if (method === "POST" && resource === "background" && itemId && action === "stop") {
			const item = await conversation.commit(async (tx) => {
				const job = (await tx.doc(BackgroundJobs, conversation.id)).items.find((it) => it.id === itemId);
				if (!job || job.status !== "running") throw new HttpError(400, "任务已结束或不存在");
				job.status = "cancelled";
				return { ...job };
			}, ctx);
			await harness.abortTask(item.taskId, ctx);
			return sendJson(res, 200, { item });
		}
	}

	const image = method === "GET" && path.match(/^\/api\/conversations\/(\d+)\/images\/(\d+)\/(\d+)$/);
	if (image) {
		const conversation = await getConversation(Number(image[1]));
		const entryId = Number(image[2]);
		const page = await conversation.entries({ minEntryId: entryId, maxEntryId: entryId }, 1, undefined, ctx);
		const entry = page.items?.find((e) => e.id === entryId);
		const part = entry?.kind === "pi.user" ? imageAt(entry.model?.[0]?.content, Number(image[3])) : undefined;
		if (!part) throw new HttpError(404, "图片不存在");
		// 消息写入后不会再变，可以长期缓存；nosniff 防止浏览器把它当成别的类型执行
		res.writeHead(200, {
			"content-type": part.mimeType,
			"cache-control": "private, max-age=31536000, immutable",
			"x-content-type-options": "nosniff",
		});
		return res.end(Buffer.from(part.data, "base64"));
	}
	const match = path.match(/^\/api\/conversations\/(\d+)\/(events|messages|fork|abort|view)$/);
	if (match) {
		const conversation = await getConversation(Number(match[1]));
		const action = match[2];
		if (method === "GET" && action === "events") return streamEvents(req, res, conversation);
		if (method === "GET" && action === "view") {
			// 只读快照 REST 化（供轮询式 adapter 使用）：结构与 SSE 的 view 事件 payload 一致
			const view = await harness.observeConversation(conversation.id, { advance: () => {}, end: () => {} }, ctx);
			try {
				return sendJson(res, 200, await simplifyView(conversation.id, view.value));
			} finally {
				view.detach();
			}
		}
		if (method === "POST" && action === "messages") {
			// 附件以 base64 放在 JSON 里，10MB 附件编码后约 13.4MB
			const body = await readBody(req, 14_000_000);
			const text = String(body.text ?? "").trim();
			let files;
			try {
				files = parseAttachments(body.attachments);
			} catch (error) {
				if (error instanceof AttachmentError) throw new HttpError(400, error.message);
				throw error;
			}
			if (!text && !files.length) throw new HttpError(400, "消息不能为空");
			if (text.length > 8000) throw new HttpError(413, "消息太长");
			const content = buildUserContent(text, files);
			const requestId = typeof body.requestId === "string" && body.requestId ? body.requestId.slice(0, 100) : undefined;
			const submission = await conversation.submit(
				{ type: "input", content, requestId, whenBusy: body.mode === "steer" ? "steer" : "followUp" },
				ctx,
			);
			// Profiler 对话关联：直接对话（无 dispatch）的 generation task 归属最近活跃会话
			if (conversation.id != null) globalThis.__profilerSetLastConv?.(conversation.id);
			await updateTitle(conversation.id, (text || `[附件] ${files[0].name}`).slice(0, 20));
			return sendJson(res, 202, { submissionId: submission.id });
		}
		if (method === "POST" && action === "fork") {
			const body = await readBody(req);
			const entryId = Number(body.entryId);
			if (!Number.isInteger(entryId)) throw new HttpError(400, "缺少 entryId");
			const index = await harness.snapshot(Index, ctx);
			const parent = index?.items.find((i) => i.id === conversation.id);
			const fork = await conversation.fork(
				entryId,
				{
					ownership: { kind: "ownerless" },
					init: registerIn({ title: `分叉：${parent?.title ?? conversation.id}`, forkOf: conversation.id, forkAtEntry: entryId }),
				},
				ctx,
			);
			return sendJson(res, 201, { id: fork.id });
		}
		if (method === "POST" && action === "abort") {
			await conversation.abort(ctx);
			return sendJson(res, 200, { ok: true });
		}
	}
	throw new HttpError(404, "接口不存在");
}

const server = createServer(async (req, res) => {
  // 微信 webhook 独立令牌；绝不绕过普通网页/API 的 Basic Auth。
  if (req.method === "POST" && req.url?.split("?")[0] === "/channels/wechat/incoming") {
    const bearer = req.headers.authorization || "";
    if (!wechat || !secureMatch(bearer, "Bearer " + process.env.WECHAT_WEBHOOK_KEY)) {
      return sendJson(res, 401, { error: "微信通道未启用或令牌不正确" });
    }
    try {
      const result = await wechat.incoming(await readBody(req));
      return sendJson(res, 202, result);
    } catch (error) {
      const isInputError = /不合法|空消息|长度限制|消息体必须|超出长度/.test(error?.message || "");
      if (!isInputError) console.error("微信入站处理失败：", redact(error?.message || error));
      exitIfFatal(error);
      return sendJson(res, isInputError ? 400 : 503, { error: isInputError ? error.message : "微信消息暂未接收，请重试" });
    }
  }
	if (!authorized(req)) {
		res.writeHead(401, { "www-authenticate": 'Basic realm="pi-durable-assistant", charset="UTF-8"' });
		return res.end("需要口令");
	}
	try {
		await route(req, res);
	} catch (error) {
		const status = error instanceof HttpError ? error.status : 500;
		if (status === 500) console.error("请求出错：", redact(error?.stack || error));
		if (!res.headersSent) sendJson(res, status, { error: status === 500 ? "服务器出错，详情见服务器日志" : error.message });
		else res.end();
		exitIfFatal(error);
	}
});

if (process.env.NODE_ENV === "production" && !config.password) {
	throw new Error("生产环境必须设置 DEMO_PASSWORD");
}
const bindHost = config.password ? "0.0.0.0" : "127.0.0.1";
server.listen(config.port, bindHost, () => {
	console.log(`pi-durable-assistant 已启动：端口 ${config.port}，模型 ${modelLabel}，PID ${process.pid}`);
});
