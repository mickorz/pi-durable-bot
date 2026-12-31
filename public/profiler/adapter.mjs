// 数据适配器（P1C-6 报告视图）：把 m-stack Profiler 的 trace 事件流映射为原型 UI 的数据模型
// 输入：/api/snapshot + /api/events（同一对话的真实采集事件）
// 输出：原型渲染函数所需的 run 结构（cards / sessions / waits / waves / segments / 聚合统计）
// 映射语义（以宿主 durable 采集为准）：
//   run        = 一个对话（traceId = conv-<会话号>）
//   card       = 一个任务/子 Agent（invocationId = task-<id>），calls=模型请求次数，model=模型累计耗时
//   session    = 一次 attempt（attempt 1 = 首派，>1 = 重派/返工）
//   wait       = 主 Agent 等待/调度等待区间（attempt 的 retry / sleeping）
//   wave       = dispatch 波次（workflow.dispatch span）
//   segment    = 阶段区间（run 全程；错误段由 faulted 推导）
// 缺失字段优雅降级：原型渲染函数对 null/undefined 显示"未提供"，不伪造数据。

export async function loadAllEvents(baseUrl = "") {
	const all = [];
	let after = 0;
	for (let page = 0; page < 20; page++) {
		const r = await fetch(`${baseUrl}/api/events?after=${after}&limit=1000`);
		if (!r.ok) break;
		const pageData = await r.json();
		all.push(...pageData.events);
		after = pageData.cursor;
		if (!pageData.hasMore) break;
	}
	return all;
}

export async function loadSnapshot(baseUrl = "") {
	const r = await fetch(`${baseUrl}/api/snapshot`);
	return r.json();
}

/** 从事件流构建原型 run 结构（单对话聚焦；多对话时每个 traceId 一个 run） */
export function toPrototypeRuns(events, snapshot) {
	const byTrace = new Map();
	for (const e of events) {
		const key = String(e.traceId ?? "assistant");
		(byTrace.get(key) ?? byTrace.set(key, []).get(key)).push(e);
	}
	const runs = [];
	for (const [traceId, evs] of byTrace) {
		runs.push(buildRun(traceId, evs));
	}
	// 按开始时间升序（run 序号）
	runs.sort((a, b) => a.start - b.start);
	runs.forEach((r, i) => (r.run = i + 1));
	return runs;
}

function buildRun(traceId, evs) {
	const epochList = evs.map((e) => e.epochMs).filter((v) => Number.isFinite(v));
	const start = epochList.length ? Math.min(...epochList) : 0;
	const end = epochList.length ? Math.max(...epochList) : start;
	const wall = Math.max(1, Math.round((end - start) / 1000));

	// ---- 按任务（invocationId）聚合卡片 ----
	const attemptSpans = evs.filter((e) => e.kind === "attempt");
	const llmEnds = evs.filter((e) => e.kind === "llm.request" && e.type === "end");
	const llmStarts = evs.filter((e) => e.kind === "llm.request" && e.type === "start");
	const toolSpans = evs.filter((e) => e.kind === "tool.execute");
	const submitSpans = evs.filter((e) => e.kind === "workflow.step");

	const taskKeyOf = (e) => {
		const inv = e.invocationId ?? "unknown";
		return inv;
	};

	// 任务列表：attempt span 的 invocationId 集合（有 attempt 的任务）+ 其他 span 的任务
	const taskKeys = new Set();
	for (const e of attemptSpans) taskKeys.add(taskKeyOf(e));
	for (const e of llmEnds) taskKeys.add(taskKeyOf(e));

	const cards = [];
	const sessions = [];
	const taskByAttemptSpan = new Map();

	for (const taskKey of taskKeys) {
		const taskLlm = llmEnds.filter((e) => taskKeyOf(e) === taskKey);
		const taskLlmAll = llmEnds.filter(() => false); // 占位
		const taskAttempt = attemptSpans.filter((e) => taskKeyOf(e) === taskKey);
		const taskTools = toolSpans.filter((e) => taskKeyOf(e) === taskKey);
		if (taskLlm.length === 0 && taskAttempt.length === 0 && taskTools.length === 0) continue;

		const epochs = [
			...taskLlm.map((e) => e.epochMs),
			...taskAttempt.map((e) => e.epochMs),
		].filter(Number.isFinite);
		const cardStart = epochs.length ? Math.min(...epochs) : start;
		const cardEnd = epochs.length ? Math.max(...epochs) : cardStart;
		const modelTime = taskLlm.reduce((a, e) => a + Number(e.durationMs ?? 0), 0);
		const toolFail = taskTools.filter((e) => e.status === "error").length;

		// attempt 序列 → sessions（首派 / 重派）
		const attemptNums = [...new Set(taskAttempt.map((e) => Number(e.attempt ?? 1)))].sort((a, b) => a - b);
		const attemptCount = Math.max(1, attemptNums.length || 1);
		const cardSessions = [];
		// 若无 attempt 明细（如纯 llm 任务），产出单 session
		const sessionSource = taskAttempt.length > 0
			? taskAttempt
			: taskLlm.slice(0, 1).map((e) => ({ epochMs: e.epochMs, attrs: { attempt: 1, outcome: "done" }, invocationId: taskKey, kind: "attempt" }));
		for (const a of sessionSource) {
			const n = Number(a.attrs?.attempt ?? 1);
			cardSessions.push({
				id: `${taskKey}-${n}`,
				card: taskKey,
				role: n === 1 ? "首派" : `重派 / 返工（第 ${n} 次尝试）`,
				start: a.epochMs,
				end: a.epochMs + Number(a.durationMs ?? 0) * 1000 || a.epochMs,
				wall: Math.round(Number(a.durationMs ?? 0)),
				status: a.attrs?.outcome === "faulted" ? "被中断" : a.attrs?.outcome === "done" ? "结束" : undefined,
				calls: null,
				model: null,
			});
		}
		sessions.push(...cardSessions);

		const card = {
			id: taskKey,
			ids: cardSessions.map((s) => s.id),
			start: cardStart,
			end: cardEnd,
			wall: Math.round((cardEnd - cardStart) / 1000),
			calls: taskLlm.length,
			model: Math.round(modelTime / 1000) || null,
			tools: taskTools.length,
			fail: toolFail,
			an: 1,
			ref: Math.max(0, attemptCount - 1),
			facts: 0,
			expire: 0,
			dispatch: attemptCount,
			note: toolFail > 0 ? `工具失败 ${toolFail} 次` : "—",
			sum: Math.round(modelTime / 1000) || cardSessions.reduce((a, s) => a + s.wall, 0) || 1,
		};
		cards.push(card);
		void taskByAttemptSpan;
	}

	// ---- waits：retry.backoff span → 主 Agent 等待记录 ----
	const retrySpans = evs.filter((e) => e.kind === "retry.backoff");
	const waits = retrySpans.map((e, i) => {
		const attrs = e.attrs ?? {};
		const dur = Number(e.durationMs ?? 0) / 1000;
		return {
			id: String(i + 1),
			start: Math.round(e.epochMs / 1000),
			duration: Math.max(1, Math.round(dur)),
			active: null,
			note: attrs.delayMs != null ? `重试退避 ${attrs.delayMs}ms（attempt ${attrs.attempt ?? "?"}）` : `重试等待（attempt ${attrs.attempt ?? "?"}）`,
		};
	});

	// ---- waves：dispatch span（workflow.dispatch）----
	const dispatchSpans = evs.filter((e) => e.kind === "workflow.step" && String(e.attrs?.dispatchKey ?? "").length > 0);
	const waves = dispatchSpans.map((e, i) => ({
		id: i + 1,
		start: Math.round(e.epochMs / 1000),
		count: 1,
		cards: String(e.attrs?.dispatchKey ?? "").slice(0, 60),
	}));

	// ---- segments：全程 + 崩溃/错误段 ----
	const faulted = evs.find((e) => String(e.attrs?.outcome ?? "") === "faulted" || e.status?.status === "error" || String(e.attrs?.errorMessage ?? "").length > 0);
	const segments = [{ name: "任务执行", start: Math.round(start / 1000), end: Math.round(end / 1000), kind: "run" }];
	if (faulted) {
		segments.push({ name: "错误段（含 faulted / 模型错误）", start: Math.round(Number(faulted.epochMs) / 1000), end: Math.round(end / 1000), kind: "error" });
	}

	// ---- 聚合统计 ----
	const llmDurations = llmEnds.map((e) => Number(e.durationMs ?? 0));
	const modelTimeSec = Math.round(llmDurations.reduce((a, b) => a + b, 0) / 1000);
	const toolFailTotal = toolSpans.filter((e) => e.status?.status === "error" || e.status === "error").length;
	const waitTotal = waits.reduce((a, w) => a + w.duration, 0);

	return {
		runId: traceId,
		title: traceId.startsWith("conv-") ? `会话 ${traceId.slice(5)}` : traceId,
		skill: "durable-workflow 任务执行",
		run: 1,
		start: Math.round(start / 1000),
		end: Math.round(end / 1000),
		elapsed: wall,
		wall,
		root: null,
		rootModel: null,
		waitCalls: waits.length,
		wait: waitTotal,
		cards: cards.sort((a, b) => b.sum - a.sum),
		sessions,
		waits,
		waves,
		segments,
		modelCalls: llmStarts.length,
		modelTime: modelTimeSec,
		toolCalls: toolSpans.length,
		toolTime: null,
		fail: toolFailTotal,
		// 近似并发（真实可算）：卡片会话跨度之和 / 墙时（含重叠，注明口径——原型同款算法）
		concurrency: Number((cards.reduce((a, c) => a + c.wall, 0) / wall).toFixed(2)) || 0,
		concurrencyNote: "会话跨度之和 / 墙时（含重叠，近似口径）",
		limit: "未提供",
		peak: "未提供",
		anRetry: 0,
		refRetry: 0,
		claimRetry: 0,
		modelErr: null,
		dist: [],
		distNote: "并发分布暂未采集",
		segmentsSourceNote: true,
		source: `Profiler 采集 · data/traces · ${evs.length} 事件`,
	};
}
