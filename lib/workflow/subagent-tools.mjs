// P5.2 修订：SubagentAgentTools 统一授权入口 + 真实路径校验（评审 P4 复审问题 3/4）。
// Policy 构造含 workspaceRoot；工具执行统一走 authorizeTool（allowedTools→路径授权→真实路径边界）。
// 缺 Policy 默认拒绝；AbortSignal 不进入持久化 Policy。
import { defineDoc, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { safeResolve, ensureInsideReal } from "../project-skills.mjs";
import { pathAllowed } from "../agent-execution/permissions.mjs";
import { dirname, join } from "node:path";

// 策略文档：conversationId → AgentExecutionPolicy（root 会话级；与派发记录同生命周期）
export const PolicyDoc = defineDoc({
	kind: "app.workflow-policies",
	version: 1,
	scope: "conversation",
	initial: () => ({ policies: {} }),
	// 1.8.0 必需策略：false 表示每次变更存为增量而非完整快照
	checkpointWhen: () => false,
});

/** 根会话 ID 注入（装配时由 openWorkflowRuntime 调用；工具查询 PolicyDoc 用） */
let policyRootId = null;
export function setPolicyRootId(rootId) {
	policyRootId = rootId;
}

/** 事务内写入子会话策略（供 createWorkflowStepInTx 同事务调用；policy 不得含 AbortSignal 等运行时对象） */
export async function createStepPolicyInTx(tx, rootConversationId, conversationId, policy) {
	process.stderr.write("[P5POL] 写入 policy conversationId=" + conversationId + "\n");
	const doc = await tx.doc(PolicyDoc, rootConversationId);
	doc.policies[conversationId] = JSON.parse(JSON.stringify({ ...policy, conversationId, createdAt: Date.now() }));
}

/** 按子会话 ID 读取策略；不存在返回 null（调用方默认拒绝） */
export async function getPolicyForConversation(api, conversationId, context) {
	if (policyRootId === null) return null;
	// 1.8.0 工具 api 有 commit（包装 runtime.commit）：读走 commit 事务
	return api.commit(async (tx) => {
		const doc = await tx.doc(PolicyDoc, policyRootId);
		const policy = doc?.policies[conversationId];
		return policy === undefined ? null : JSON.parse(JSON.stringify(policy));
	}, context);
}

// ---------- 统一授权入口（评审要求：不要各工具各自实现一套不一致的权限判断） ----------

/** 规范化 + 路径白名单校验：返回 { full, rel }；越界或真实路径逃逸抛错。 */
function authorizePath(policy, relativePath, prefixes, action) {
	const workspaceRoot = policy.workspaceRoot;
	if (!workspaceRoot) throw new Error("策略缺少 workspaceRoot");
	const raw = String(relativePath ?? "").trim();
	if (!raw || raw.includes("..")) throw new Error("只接受工作区内相对路径");
	const rel = raw.split("\\").join("/").replace(/^\.\//, "");
	if (!pathAllowed(rel, prefixes)) {
		throw new Error(`Agent ${policy.agentId} 越权${action} ${rel}：授权范围为 ${prefixes.join("、")}`);
	}
	const full = safeResolve(workspaceRoot, rel).full;
	return { full, rel };
}

/** 统一工具授权入口：allowedTools → 路径授权 → 返回解析结果（真实路径校验由调用方按存在性补齐）。 */
function authorizeTool(policy, toolName, args) {
	if (!policy.allowedTools.includes(toolName)) {
		throw new Error(`工具 ${toolName} 不在该 Agent 授权清单（${policy.allowedTools.join("、")}）`);
	}
	if (toolName === "run_allowed_script") {
		const rel = String(args.path ?? "").split("\\").join("/");
		if (!pathAllowed(rel, policy.allowedScripts)) {
			throw new Error(`Agent ${policy.agentId} 越权执行 ${rel}：脚本白名单为 ${policy.allowedScripts.join("、") || "（无）"}`);
		}
		return { full: safeResolve(policy.workspaceRoot, rel).full, rel };
	}
	const mode = toolName === "read_workspace_file" ? "读取" : "写入";
	const prefixes = toolName === "read_workspace_file" ? policy.readablePaths : policy.writablePaths;
	return authorizePath(policy, args.path, prefixes, mode);
}

const text = (value) => ({ content: [{ type: "text", text: value }] });

// ---------- 固定注册的子 Agent 工具扩展（评审约束 1：服务启动注册一次） ----------

const readTool = defineTool({
	name: "read_workspace_file",
	description: "读取工作区内允许阅读的文件",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	replay: "safe",
	execute: async (args, api, context) => {
		const policy = await policyOf(api, context);
		process.stdout.write("[P3POLICY] " + JSON.stringify({ agentId: policy.agentId, workspaceRoot: policy.workspaceRoot, allowedTools: policy.allowedTools, writablePaths: policy.writablePaths }) + "\n");
		const location = authorizeTool(policy, "read_workspace_file", args);
		const { readFile } = await import("node:fs/promises");
		return text(`文件：${location.rel}\n\n${await readFile(location.full, "utf8")}`);
	},
});

const writeTool = defineTool({
	name: "write_artifact",
	description: "写入本任务产物文件（只能写本 Agent 的产物目录）",
	parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
	// 覆盖写幂等：崩溃重放结果一致
	replay: "safe",
	execute: async (args, api, context) => {
		process.stderr.write("[WTCTX] context=" + typeof context + " api.commit=" + typeof api.commit + "\n");
		try {
			const policy = await policyOf(api, context);
			process.stdout.write("[P3POLICY-W] " + JSON.stringify({ workspaceRoot: policy.workspaceRoot, writablePaths: policy.writablePaths, allowedTools: policy.allowedTools }) + "\n");
			const location = authorizeTool(policy, "write_artifact", args);
			if (Buffer.byteLength(args.content, "utf8") > 256 * 1024) throw new Error("内容超过 256KB 上限");
			const { mkdir, writeFile } = await import("node:fs/promises");
			await mkdir(dirname(location.full), { recursive: true });
			await writeFile(location.full, args.content, "utf8");
			return text(`已写入 ${location.rel}（${Buffer.byteLength(args.content, "utf8")} 字节）`);
		} catch (error) {
			process.stderr.write("[WTSTACK] " + (error.stack ?? String(error)) + "\n");
			throw error;
		}
	},
});

const listTool = defineTool({
	name: "list_artifacts",
	description: "列出本任务产物目录的文件（限本任务产物目录）",
	parameters: { type: "object", properties: {}, required: [] },
	replay: "safe",
	execute: async (_args, api) => {
		const policy = await policyOf(api, context);
		const dir = join(policy.workspaceRoot, policy.artifactDir);
		const { readdir } = await import("node:fs/promises");
		const walk = async (d, base) => {
			const out = [];
			let entries;
			try { entries = await readdir(d, { withFileTypes: true }); } catch { return out; }
			for (const entry of entries) {
				const rel = base ? `${base}/${entry.name}` : entry.name;
				if (entry.isDirectory()) out.push(...await walk(join(d, entry.name), rel));
				else out.push(rel);
			}
			return out;
		};
		return text((await walk(dir, "")).join("\n") || "产物目录为空");
	},
});

const scriptTool = defineTool({
	name: "run_allowed_script",
	description: "运行策略白名单内的校验脚本（以工作区根为当前目录）",
	parameters: {
		type: "object",
		properties: { path: { type: "string" }, args: { type: "array", items: { type: "string" } } },
		required: ["path"],
	},
	execute: async (args, api, context) => {
		const policy = await policyOf(api, context);
		const scriptArgs = { path: args.path, args: args.args };
		const location = authorizeTool(policy, "run_allowed_script", scriptArgs);
		// 真实路径校验（脚本必须已存在且在真实路径边界内）+ networkEnabled 执行闸门
		const { ensureInsideReal } = await import("../project-skills.mjs");
		const { stat } = await import("node:fs/promises");
		await ensureInsideReal(policy.workspaceRoot, location.full);
		await stat(location.full);
		if (policy.networkEnabled === false) {
			throw new Error("当前策略禁用脚本执行（networkEnabled=false）");
		}
		const { spawn } = await import("node:child_process");
		const interpreter = location.rel.endsWith(".py") ? "python" : process.execPath;
		const child = spawn(interpreter, [location.full, ...(Array.isArray(scriptArgs.args) ? scriptArgs.args.map(String) : [])], {
			cwd: policy.workspaceRoot, timeout: policy.timeoutMs ?? 120000, windowsHide: true,
		});
		let output = "";
		child.stdout.on("data", (chunk) => { output += chunk; });
		child.stderr.on("data", (chunk) => { output += chunk; });
		const exit = await new Promise((settle) => {
			child.on("error", (error) => settle({ code: null, error }));
			child.on("close", (code, signal) => settle({ code, signal }));
		});
		if (exit.error) throw new Error(`脚本启动失败：${exit.error.message}`);
		if (output.length > 4000) output = `[前部截断]\n…${output.slice(-4000)}`;
		return text(`脚本：${location.rel}\n结果：${exit.signal ? "超时终止" : `退出码 ${exit.code}`}\n\n${output || "（无输出）"}`);
	},
});

// 固定注册的子 Agent 工具扩展：服务启动时 registry.install 一次（评审约束 1：不再动态创建实例）
export const SubagentAgentTools = defineExtension({
	name: "subagent-agent-tools",
	tools: [readTool, writeTool, listTool, scriptTool],
});

async function policyOf(api, context) {
	const policy = await getPolicyForConversation(api, api.conversationId, context);
	if (policy === null) throw new Error("未找到本会话的执行策略，工具调用被拒绝（默认拒绝原则）");
	return policy;
}
