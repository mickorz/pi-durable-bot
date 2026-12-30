// 模型接入、Documents、工具和 Harness 的组装
import { setTimeout as sleep } from "node:timers/promises";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createModels, createProvider, envApiKeyAuth } from "@earendil-works/pi-ai";
import { arr, bool, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AssistantEntry, configure, createRegistry, defineDoc, defineExtension, defineTask, defineTool, Harness, section } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { fetchPublicPage } from "./net.mjs";
import { guardCodingTools } from "./coding-guard.mjs";
import { modelRefId, resolveModelRefs } from "./models.mjs";
import { V3, notifyEvent } from "./v3.mjs";
import { Personal } from "./personal.mjs";
import { ProjectSkills } from "@mickorz/durable-workflow/project-skills";
import { WorkflowStepsExtension } from "@mickorz/durable-workflow/work-task";
import { SubagentTasksExtension } from "@ghita-m/pi-durable-subagents";
import { SubagentAgentTools } from "@mickorz/durable-workflow/subagent-tools";
import { openWorkflowRuntime, recoverWorkflowRuns, startWorkflowIdempotent, cancelWorkflowRun } from "@mickorz/durable-workflow/production";
import { createDurableTelemetryBridge, setPersistenceProfiler } from "@mickorz/durable-workflow";
import { createProfilerSink } from "@mickorz/trace-node";

export const config = {
	port: Number(process.env.PORT || 3000),
	dataDir: process.env.DATA_DIR || "./data",
	password: process.env.DEMO_PASSWORD || "",
	api: process.env.LLM_API || "openai-completions",
	baseUrl: process.env.LLM_BASE_URL || "",
	model: process.env.LLM_MODEL || "",
	models: process.env.LLM_MODELS || "",
	contextWindow: Number(process.env.LLM_CONTEXT_WINDOW || 1048576),
	workspaceRoot: process.env.WORKSPACE_ROOT || "",
	maxTokens: Number(process.env.LLM_MAX_TOKENS || 32768),
};

// 每个会话的记事本：Agent 自己维护的待办和备忘。fork 时继承分叉那一刻的内容。
export const Notes = defineDoc({
	kind: "app.notes",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({ todos: [], memos: [], applied: {} }),
	// 1.8.0 必需策略：false 表示每次变更存为增量而非完整快照；小型会话文档由 compaction 控制大小
	checkpointWhen: () => false,
});

// 会话列表：官方没有列出会话的接口，自己记一份
export const Index = defineDoc({
	kind: "app.index",
	version: 1,
	scope: "session",
	initial: () => ({ items: [] }),
	// 1.8.0 必需策略：false 表示每次变更存为增量而非完整快照；小型会话文档由 compaction 控制大小
	checkpointWhen: () => false,
});

// 进程信息：每次启动 boots + 1，用来在页面上证明进程重启过
// 本会话设的定时提醒
export const Reminders = defineDoc({
	kind: "app.reminders",
	version: 1,
	scope: "conversation",
	fork: "initial",
	initial: () => ({ items: [], applied: {} }),
	// 1.8.0 必需策略：false 表示每次变更存为增量而非完整快照；小型会话文档由 compaction 控制大小
	checkpointWhen: () => false,
});

// 本会话派出的子 Agent
export const Delegations = defineDoc({
	kind: "app.delegations",
	version: 1,
	scope: "conversation",
	fork: "initial",
	initial: () => ({ items: [] }),
	// 1.8.0 必需策略：false 表示每次变更存为增量而非完整快照；小型会话文档由 compaction 控制大小
	checkpointWhen: () => false,
});

export const Meta = defineDoc({
	kind: "app.meta",
	version: 1,
	scope: "session",
	initial: () => ({ boots: 0, lastBootAt: null }),
	// 1.8.0 必需策略：false 表示每次变更存为增量而非完整快照；小型会话文档由 compaction 控制大小
	checkpointWhen: () => false,
});

const API_LOADERS = {
	"openai-completions": async () => (await import("@earendil-works/pi-ai/api/openai-completions.lazy")).openAICompletionsApi(),
	"openai-responses": async () => (await import("@earendil-works/pi-ai/api/openai-responses.lazy")).openAIResponsesApi(),
	"anthropic-messages": async () => (await import("@earendil-works/pi-ai/api/anthropic-messages.lazy")).anthropicMessagesApi(),
};

async function createModelCatalog() {
	const models = createModels();
	const specs = resolveModelRefs({ models: config.models, model: config.model });
	if (config.api === "faux") {
		const fauxSpecs = specs.length ? specs : [{ provider: "faux", modelId: "faux-1" }];
		const providerId = fauxSpecs[0].provider;
		// faux 单个 provider 承载全部模型；不同 provider 前缀的模型加上前缀避免 id 撞车
		const fauxModels = fauxSpecs.map((spec) => ({
			id: spec.provider === providerId ? spec.modelId : modelRefId(spec),
			name: spec.modelId,
		}));
		const faux = fauxProvider({ provider: providerId, models: fauxModels });
		faux.setResponses(Array(1000).fill(fauxScript));
		models.setProvider(faux.provider);
		return { models, agentModel: { provider: providerId, modelId: fauxModels[0].id }, label: "faux（本地演示剧本）", fauxHandle: faux };
	}
	const loadApi = API_LOADERS[config.api];
	if (!loadApi) throw new Error(`不支持的 LLM_API：${config.api}`);
	if (!config.baseUrl || specs.length === 0) throw new Error("缺少 LLM_BASE_URL 或 LLM_MODEL");
	const api = await loadApi();
	const groups = new Map();
	for (const spec of specs) {
		const group = groups.get(spec.provider) ?? [];
		group.push(spec);
		groups.set(spec.provider, group);
	}
	for (const [providerId, group] of groups) {
		const provider = createProvider({
			id: providerId,
			name: providerId === "demo" ? "Demo" : providerId,
			baseUrl: config.baseUrl,
			auth: { apiKey: envApiKeyAuth("Demo API key", ["LLM_API_KEY"]) },
			models: group.map((spec) => ({
				id: spec.modelId,
				name: spec.modelId,
				api: config.api,
				provider: providerId,
				baseUrl: config.baseUrl,
				reasoning: false,
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: config.contextWindow,
				maxTokens: config.maxTokens,
				// 走未知中转，保守关闭可能不支持的字段
				...(config.api === "openai-completions" ? { compat: { supportsStore: false, supportsDeveloperRole: false } } : {}),
			})),
			api,
		});
		models.setProvider(provider);
	}
	const agentModel = specs[0];
	return { models, agentModel, label: agentModel.modelId };
}

// faux 剧本：按最后一条用户消息之后助手已经回了几次，依次列待办、等待、勾完、回答
function fauxScript(context) {
	const messages = context.messages;
	const lastUser = messages.findLastIndex((m) => m.role === "user");
	const replies = messages.slice(lastUser + 1).filter((m) => m.role === "assistant").length;
	const steps = ["第一步：查资料", "第二步：等待 10 秒", "第三步：整理结论"];
	const toolUse = { stopReason: "toolUse" };
	if (replies === 0) return fauxAssistantMessage(steps.map((text) => fauxToolCall("todo", { action: "add", text })), toolUse);
	if (replies === 1) return fauxAssistantMessage([fauxToolCall("wait_seconds", { seconds: 10, reason: "演示长任务" })], toolUse);
	if (replies === 2) return fauxAssistantMessage(steps.map((text) => fauxToolCall("todo", { action: "done", text })), toolUse);
	return fauxAssistantMessage("演示任务完成。");
}

// 1.1.0 发布版的字段是 content（README 里的 output 是更新的写法）
const text = (value) => ({ output: [{ type: "text", text: value }] });

function htmlToText(html) {
	return html
		.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
		.replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
		.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
		.replace(/\s+/g, " ")
		.trim();
}

const fetchPage = defineTool({
	name: "fetch_page",
	description: "抓取一个公开网页的正文文字（最多 6000 字）",
	parameters: obj({ url: str({ description: "http 或 https 地址" }) }),
	replay: "safe",
	execute: async (args, _api, callContext) => {
		const page = await fetchPublicPage(args.url, callContext.abortSignal);
		return text(`HTTP ${page.status}\n${htmlToText(page.text).slice(0, 6000)}`);
	},
});

const waitSeconds = defineTool({
	name: "wait_seconds",
	description: "等待一段时间再继续（1 到 120 秒），用于定时、隔一会儿再检查之类的任务",
	parameters: obj({ seconds: num(), reason: opt(str()) }),
	replay: "safe",
	execute: async (args, api, callContext) => {
		const seconds = Math.min(120, Math.max(1, Math.round(args.seconds)));
		// 截止时间存进任务备忘：崩溃重启后按原截止时间接着等，而不是从头等
		const deadline = await api.memo("deadline", Date.now() + seconds * 1000, callContext);
		while (Date.now() < deadline) {
			api.output(`还剩 ${Math.ceil((deadline - Date.now()) / 1000)} 秒\n`);
			// 点“停止”时立即结束等待
			await sleep(Math.min(1000, deadline - Date.now()), undefined, { signal: callContext.abortSignal });
		}
		return text(`已等待 ${seconds} 秒`);
	},
});

// 改记事本的工具可以安全重放：同一次调用的结果和修改在同一个事务里记下，重放时直接返回记录，不会重复写
async function applyOnce(api, callContext, change) {
	return api.commit(async (tx) => {
		const notes = await tx.doc(Notes, api.conversationId);
		notes.applied ??= {};
		if (api.callId in notes.applied) return notes.applied[api.callId];
		const result = change(notes);
		notes.applied[api.callId] = result;
		return result;
	}, callContext);
}

const todo = defineTool({
	name: "todo",
	description: "维护待办：add 新增一条，done 把匹配的一条标记完成",
	parameters: obj({ action: union([lit("add"), lit("done")]), text: str() }),
	replay: "safe",
	execute: async (args, api, callContext) => {
		const result = await applyOnce(api, callContext, (notes) => {
			if (args.action === "add") {
				notes.todos.push({ text: args.text, done: false });
				return `已添加：${args.text}`;
			}
			const item = notes.todos.find((t) => !t.done && t.text === args.text) ?? notes.todos.find((t) => !t.done && t.text.includes(args.text));
			if (!item) return `没找到待办：${args.text}`;
			item.done = true;
			return `已完成：${item.text}`;
		});
		return text(result);
	},
});

const memo = defineTool({
	name: "memo",
	description: "记在当前会话的备忘。不会带到别的会话；跨会话事实请用 propose_memory，并等用户批准",
	parameters: obj({ text: str() }),
	replay: "safe",
	execute: async (args, api, callContext) => {
		const result = await applyOnce(api, callContext, (notes) => {
			notes.memos.push(args.text);
			return `已记下：${args.text}`;
		});
		return text(result);
	},
});

const runWorkflow = defineTool({
	name: "run_workflow",
	description: "启动持久化 Workflow（默认关闭，需 WORKFLOW_ENABLED=1）。返回 runId，进度经任务中心查询。工作流在服务重启后自动恢复",
	parameters: obj({
		script: str({ description: "workflow 脚本文件名（位于 workspace 的 .opencode/workflows/ 下）" }),
		args: opt(str({ description: "JSON 格式的脚本参数" })),
	}),
	replay: "unsafe", // 启动新 Run 不可重放；幂等由 requestId 保证（重放返回已有 runId）
	execute: async (args, api) => {
		if (process.env.WORKFLOW_ENABLED !== "1") {
			return text("Workflow 入口未启用（WORKFLOW_ENABLED=1 开启）");
		}
		const scriptName = String(args.script ?? "").trim();
		if (!scriptName) return text("缺少 script 参数");
		let parsedArgs;
		if (args.args !== undefined && args.args !== "") {
			try { parsedArgs = JSON.parse(String(args.args)); } catch { return text("args 不是合法 JSON"); }
		}
		const requestId = `workflow-start:${api.conversationId}:${api.callId}`;
		const started = await startWorkflowIdempotent({ scriptName, args: parsedArgs, requestId, cwd: config.workspaceRoot });
		return text(started.duplicate
			? `Workflow 已在运行：${started.runId}（状态 ${started.status}）`
			: `Workflow 已启动：${started.runId}（进度经任务中心查询，服务重启自动恢复）`);
	},
});

// 查询 Workflow 状态与产物（P5.6-Step2 聊天入口：自然语言查询/取消/返回产物路径）
const workflowStatus = defineTool({
	name: "workflow_status",
	description: "查询持久化 Workflow 运行状态（默认关闭，需 WORKFLOW_ENABLED=1）。返回 runId 状态、各节点结果与产物文件路径",
	parameters: obj({
		runId: str({ description: "要查询的 runId（由 run_workflow 返回）" }),
	}),
	replay: "safe",
	execute: async (args) => {
		if (process.env.WORKFLOW_ENABLED !== "1") {
			return text("Workflow 入口未启用（WORKFLOW_ENABLED=1 开启）");
		}
		const { getWorkflowRuntime } = await import("@mickorz/durable-workflow/production");
		const runtime = getWorkflowRuntime();
		if (runtime === null) return text("Workflow 运行时未装配（openWorkflowRuntime）");
		const runId = String(args.runId ?? "").trim();
		if (!runId) return text("缺少 runId 参数");
		const stored = await runtime.persistence.getRun(runId).catch(() => null);
		if (!stored) return text(`未找到 run：${runId}`);
		// 产物：扫描该 run 的实例隔离产物目录，列出实际落盘文件
		const runDir = join(config.workspaceRoot, "xtemp", "runs", runId);
		const artifacts = [];
		try {
			const { readdir } = await import("node:fs/promises");
			const walk = async (base, depth = 0) => {
				if (depth > 8) return;
				let es;
				try { es = await readdir(base, { withFileTypes: true }); } catch { return; }
				for (const e of es) {
					const p = join(base, e.name);
					if (e.isDirectory()) await walk(p, depth + 1);
					else artifacts.push(p);
				}
			};
			await walk(runDir);
		} catch { }
		const lines = [
			`runId: ${runId}`,
			`状态: ${stored.status}`,
			`owner: ${stored.ownership?.ownerInstanceId ?? "无"}`,
			...(artifacts.length > 0 ? [`产物文件:`, ...artifacts.map((p) => `  ${p}`)] : ["产物文件: 无"]),
		];
		return text(lines.join("\n"));
	},
});

// 取消 Workflow（统一取消传播：core manifest 终态 + engine.cancel + WorkTask abort）
const workflowCancel = defineTool({
	name: "workflow_cancel",
	description: "取消运行中的持久化 Workflow（默认关闭，需 WORKFLOW_ENABLED=1）。统一取消传播：core 终态 + 子会话中断",
	parameters: obj({
		runId: str({ description: "要取消的 runId" }),
	}),
	replay: "unsafe", // 取消写入不可重放；幂等由 cancelWorkflowRun 内部终态保护保证
	execute: async (args) => {
		if (process.env.WORKFLOW_ENABLED !== "1") {
			return text("Workflow 入口未启用（WORKFLOW_ENABLED=1 开启）");
		}
		const runId = String(args.runId ?? "").trim();
		if (!runId) return text("缺少 runId 参数");
		const sweep = await cancelWorkflowRun({ runId });
		return text(`取消完成：runId=${runId} phase=${sweep.phase ?? "done"} cancelledTasks=${sweep.cancelledTasks?.length ?? 0}`);
	},
});

const currentTime = defineTool({
	name: "current_time",
	description: "获取当前北京时间",
	parameters: obj({}),
	replay: "safe",
	execute: async () => text(new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })),
});

// 定时提醒：后台持久任务。先睡到点，再把提醒作为 follow-up 输入投回会话，Agent 会主动开口。
// 进程重启后任务从存储里恢复，接着睡剩下的时间；关掉网页也不影响。
const ReminderTask = defineTask({
	name: "app.reminder",
	version: 1,
	initial: () => ({ phase: "sleep" }),
	phases: {
		sleep: async (task, runtime, taskContext) => {
			const ms = task.input.at - Date.now();
			if (ms > 0) await sleep(ms, undefined, { signal: runtime.signal });
			await runtime.commit(async (tx) => {
				const doc = await tx.doc(Reminders, runtime.conversationId);
				const reminder = doc.items.find((item) => item.id === task.id);
				return reminder?.status === "cancelled"
					? { status: "terminal", outcome: { status: "aborted" } }
					: { status: "running", checkpoint: { phase: "fire" } };
			}, taskContext);
		},
		fire: async (task, runtime, taskContext) => {
			let cancelled = false;
			await runtime.commit(async (tx) => {
				const item = (await tx.doc(Reminders, runtime.conversationId)).items.find((i) => i.id === task.id);
				cancelled = !item || item.status === "cancelled";
				return cancelled ? { status: "terminal", outcome: { status: "aborted" } } : undefined;
			}, taskContext);
			if (cancelled) return;
			const conversation = await runtime.conversation(runtime.conversationId, taskContext);
			// requestId 保证重启后不会重复提醒
			await conversation.submit(
				{ type: "input", content: `[定时提醒] ${task.input.text}`, whenBusy: "followUp", requestId: `reminder:${task.id}` },
				taskContext,
			);
			await runtime.commit(async (tx) => {
				const item = (await tx.doc(Reminders, runtime.conversationId)).items.find((i) => i.id === task.id);
				if (item) item.status = "fired";
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, taskContext);
			await notifyEvent({ id: "reminder:" + task.id, type: "reminder", text: "定时提醒：" + task.input.text });
		},
	},
	abort: (_task, runtime, taskContext) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext),
});

const remindMe = defineTool({
	name: "remind_me",
	description: "设一个定时提醒：到点后你会收到一条以 [定时提醒] 开头的消息，再去提醒用户。minutes 可以是小数，0.25 到 1440",
	parameters: obj({ minutes: num(), text: str({ description: "要提醒的事" }) }),
	replay: "safe",
	execute: async (args, api, callContext) => {
		const minutes = Math.min(1440, Math.max(0.25, args.minutes));
		const result = await api.commit(async (tx) => {
			const reminders = await tx.doc(Reminders, api.conversationId);
			if (api.callId in reminders.applied) return reminders.applied[api.callId];
			const at = Date.now() + Math.round(minutes * 60_000);
			// 后台任务：不算进当前回答，点“停止”也不会取消它
			const id = await tx.createTask(ReminderTask, { at, text: args.text }, { ownership: { kind: "conversation" }, background: true });
			reminders.items.push({ id, text: args.text, at, status: "scheduled" });
			const when = new Date(at).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
			return (reminders.applied[api.callId] = `已设好提醒：${when}（北京时间）提醒“${args.text}”`);
		}, callContext);
		return text(result);
	},
});

// 子 Agent：由这次工具调用拥有的子会话，独立干完一件事再把结果交回来。写法照官方 README 的 subagent 示例
const Delegate = defineExtension({
	name: "delegate",
	tools: [
		defineTool({
			name: "delegate",
			description: "派一个子 Agent 独立完成一件事（比如调研一个网页），等它做完拿回结果。适合可以单独完成、步骤较多的任务",
			parameters: obj({ task: str({ description: "交给子 Agent 的完整任务说明" }) }),
			replay: "safe",
			execute: async (args, api, callContext) => {
				const childId = await api.commit(async (tx) => {
					// 重放时找回已经建过的子会话，不会重复建
					const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
					if (existing !== undefined) return existing.id;
					const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
					const parent = await api.agent(callContext);
					await configure(tx, created.id, {
						...(parent?.model ? { model: parent.model } : {}),
						...(api.env?.cwd ? { cwd: api.env.cwd } : {}),
						extensions: { remove: [Delegate, SubagentAgentTools] },
						instructions: "你是主 Agent 派出的子 Agent，只负责完成交给你的这一件事，完成后用简短中文汇报结果。",
					});
					(await tx.doc(Delegations, api.conversationId)).items.push({ conversationId: created.id, task: args.task, status: "running" });
					const index = await tx.doc(Index);
					index.children ??= {};
					index.children[created.id] = api.conversationId;
					return created.id;
				}, callContext);
				await api.details({ conversationId: childId }, callContext);
				const child = await api.conversation(childId, callContext);
				const submission = await child.submit({ type: "input", content: args.task, requestId: `delegate:${api.taskId}` }, callContext);
				const settled = await submission.wait(callContext);
				const answer = await api.commit(async (tx) => {
					const item = (await tx.doc(Delegations, api.conversationId)).items.find((i) => i.conversationId === childId);
					if (item) item.status = "done";
					if (settled.status !== "done" || settled.type !== "input") return `子 Agent 没有完成：${settled.reason ?? settled.status}`;
					const content = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0]?.content ?? [];
					return content.filter((c) => c.type === "text").map((c) => c.text).join("") || "子 Agent 完成了，但没有文字结果";
				}, callContext);
				return text(answer);
			},
		}),
	],
});

export const Assistant = defineExtension({
	name: "assistant",
	tools: [fetchPage, waitSeconds, todo, memo, currentTime, remindMe, runWorkflow, workflowStatus, workflowCancel],
	tasks: [ReminderTask],
	sections: [
		section(
			"preamble",
			() =>
				[
					"你是“小墨的 Durable 助手”，用简体中文简洁回答。",
					"遇到多步骤任务，先用 todo 列出步骤，做完一步标记一步。",
					"当场等一会儿再继续用 wait_seconds；几分钟以后才要做的事用 remind_me 设提醒，不要用 wait_seconds 干等。",
					"收到以 [定时提醒] 开头的消息时，那是你之前设的提醒到点了，用一两句话提醒用户这件事。",
					"能独立完成、步骤较多的调研可以用 delegate 派给子 Agent；需要后台独立运行用 delegate_background。",
					"有周期性或延迟执行的需求用 schedule_task，按固定分钟间隔执行。",
					"当前会话的备忘用 memo。跨会话要记住的稳定事实用 propose_memory，那只是候选，用户批准后才会在以后的会话出现。",
					"已批准的技能先用 read_skill 读全文再执行，不要凭名称编造步骤。新流程用 propose_skill 提交，批准前不能当已生效。",
					"业务技能库在工作区 .opencode/skills 下：用 list_workspace_files 列出、read_workspace_file 读 SKILL.md 和 references（长文件用 line 参数分段续读），按步骤执行；工程 skills 目录只有小助手自己的开发规范技能，用 list_project_skills 列出、read_project_skill 读取。工作区可写 xtemp/ 子树与 knowledge/<玩法名>/ 子树（差异卡等知识库产物），用 write_workspace_file；基座与基线目录受保护不可写。未配置 WORKSPACE_ROOT 就明说不可用，不要假装读过。校验类脚本用 run_project_script：工程技能 scope=skills，工作区技能脚本（.opencode/skills 下 scripts）或一次性工具（xtemp/tools）scope=workspace，它以工作区根为当前目录。",
					"用户自己的笔记用 search_knowledge 和 read_knowledge，回答要带路径和行号。查不到就说没找到。归档不能说成现行决定。没配置知识库时不要假装查过。",
					"查公开网页用 fetch_page。",
				].join("\n"),
			{ tag: false },
		),
		section("notes", async (input, renderContext) => {
			const notes = await input.read.snapshot(Notes, input.conversationId, renderContext);
			if (!notes || (notes.todos.length === 0 && notes.memos.length === 0)) return undefined;
			const todos = notes.todos.map((t) => `${t.done ? "[x]" : "[ ]"} ${t.text}`);
			const memos = notes.memos.map((m) => `- ${m}`);
			return ["当前记事本：", ...todos, ...memos].join("\n");
		}),
	],
});

const redactKey = (value) => {
	const key = process.env.LLM_API_KEY || "";
	return key.length >= 8 ? String(value).replaceAll(key, "***") : String(value);
};

export async function openAgent(context) {
	await mkdir(config.dataDir, { recursive: true });
	const { models, agentModel, label, fauxHandle } = await createModelCatalog();
	const registry = createRegistry();
	registry.install(Assistant);
	registry.install(Delegate);
	registry.install(V3);
	registry.install(Personal);
	registry.install(ProjectSkills);
	registry.install(WorkflowStepsExtension);
	registry.install(SubagentTasksExtension);
	registry.install(SubagentAgentTools);
	registry.install(guardCodingTools(CodingTools));
	const storage = await openNodeSqliteStorage(join(config.dataDir, "agent.sqlite"));
	// 会话级 cwd 驱动执行环境：read/write/edit/bash 以会话 agent.cwd 为基准目录
	const env = (target) => new NodeExecutionEnv({ cwd: target.cwd ?? config.workspaceRoot ?? process.cwd() });
	// 可选：通过环境变量调整模型调用重试策略（应对上游限流 429/RPM；默认沿用 pi-durable 默认值）
	const retry = {
		...(process.env.LLM_RETRY_MAX ? { maxRetries: Number(process.env.LLM_RETRY_MAX) } : {}),
		...(process.env.LLM_RETRY_BASE_DELAY_MS ? { baseDelayMs: Number(process.env.LLM_RETRY_BASE_DELAY_MS) } : {}),
		...(process.env.LLM_RETRY_MAX_DELAY_MS ? { maxAgentDelayMs: Number(process.env.LLM_RETRY_MAX_DELAY_MS) } : {}),
	};
	const settings = Object.keys(retry).length ? { retry } : undefined;
	// 1.1.0 发布版还没有 README 里的 harness.closed，非致命错误从 onReport 打日志
	// Agent Profiler（P0-R5 采集策略）：原生 Telemetry 直通 TraceSink + dispatch 边界埋点；PROFILER_MODE=off 关闭（零成本）
	const profilerMode = process.env.PROFILER_MODE === "off" ? "off" : process.env.PROFILER_MODE === "full-metadata" ? "full-metadata" : "timing";
	const profilerSink = createProfilerSink({
		config: { mode: profilerMode, spoolDir: join(config.dataDir, "traces"), sessionId: "assistant", producerId: `pid-${process.pid}` },
	});
	globalThis.__profilerSink = profilerSink; // 诊断端点用
	// 对话关联（P1C-6）：dispatch 精确记录 taskId→conversation；直接对话用最近活跃会话兜底
	const taskConvMap = new Map();
	globalThis.__profilerSetTaskConv = (taskId, conversationId) => taskConvMap.set(String(taskId), String(conversationId));
	let profilerLastConv = null;
	globalThis.__profilerSetLastConv = (conversationId) => {
		profilerLastConv = String(conversationId);
	};
	const telemetry = createDurableTelemetryBridge({
		sink: profilerSink,
		identity: (attrs) => identityOf(attrs),
	});
	setPersistenceProfiler({ sink: profilerSink, buildIdentity: (attrs) => identityOf(attrs) });
	function identityOf(attrs) {
		// 对话归属优先级：span 显式 conversation.id → dispatch 映射(task.id) → 最近活跃会话 → 未关联(assistant)
		const explicitConv = attrs?.["conversation.id"] != null ? String(attrs["conversation.id"]) : null;
		const taskKey = attrs?.["task.id"] != null ? String(attrs["task.id"]) : null;
		const conv = explicitConv ?? (taskKey && taskConvMap.get(taskKey)) ?? profilerLastConv;
		const associated = conv != null;
		return {
			sessionId: "assistant",
			traceId: associated ? `conv-${conv}` : "assistant",
			runId: associated ? `conv-${conv}` : "assistant",
			agentId: String(attrs?.["task.name"] ?? attrs?.dispatchKey ?? "durable"),
			invocationId: attrs?.["task.id"] != null ? `task-${attrs["task.id"]}` : String(attrs?.dispatchKey ?? "runtime"),
			attempt: attrs?.attempt != null ? Number(attrs.attempt) : 1,
			runtime: "pi-durable",
			processInstanceId: `pid-${process.pid}`,
		};
	}
	const harness = await Harness.open(storage, { models, registry, env, ...(settings ? { settings } : {}), telemetry, onReport: (error) => console.error("Harness 报告：", redactKey(error?.message ?? error)) }, context);
	// 根会话只用来写会话库级 Document，不出现在列表里
	const root = await harness.root(context, { agent: { model: agentModel } });
	await root.commit(async (tx) => {
		const meta = await tx.doc(Meta);
		meta.boots += 1;
		meta.lastBootAt = new Date().toISOString();
	}, context);
	// P5.1 完整运行环境装配（评审 T4 顺序修正：先完整装配，再启动调度器）
	const workspaceRoot = process.env.WORKSPACE_ROOT || "";
	const workflow = await openWorkflowRuntime({ harness, root, models, workspaceRoot, modelRef: agentModel, context, defaultScriptDir: join(workspaceRoot, ".opencode/workflows") });
	// 继续上个进程没做完的任务
	harness.resume();
	// 工作流中断恢复协调（按中断原因区分：崩溃 resume/哈希不匹配 blocked/终态跳过）
	const recovery = await recoverWorkflowRuns(workflow.engine, workflow.persistence);
	if (recovery.resumed.length) console.log("Workflow 恢复：", recovery.resumed.join(", "));
	for (const skip of recovery.blocked) console.log("Workflow 跳过：", skip.runId, skip.reason ?? "");
	return { harness, root, models, agentModel, modelLabel: label, workflow, fauxHandle };
}

