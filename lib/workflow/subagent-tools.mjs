// P5.2 策略持久化与子 Agent 受限工具（固定注册扩展，评审约束 1/7/8）。
// PolicyDoc 与子会话/WorkTask/DispatchDoc 同事务创建（createWorkflowStepInTx）；
// SubagentAgentTools 固定注册一次，工具执行按 conversationId 查询持久化 Policy，缺 Policy 默认拒绝。
// 真实路径校验复用 lib/project-skills 的 safeResolve/ensureInsideReal（符号链接与 junction 边界）。
import { defineDoc, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { safeResolve, ensureInsideReal } from "../project-skills.mjs";
import { pathAllowed } from "../agent-execution/permissions.mjs";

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

/** 事务内写入子会话策略（供 createWorkflowStepInTx 同事务调用） */
export async function createStepPolicyInTx(tx, rootConversationId, conversationId, policy) {
	const doc = await tx.doc(PolicyDoc, rootConversationId);
	doc.policies[conversationId] = JSON.parse(JSON.stringify({ ...policy, conversationId, createdAt: Date.now() }));
}

/** 按子会话 ID 读取策略；不存在返回 null（调用方默认拒绝） */
export async function getPolicyForConversation(api, conversationId) {
	if (policyRootId === null) return null;
	return api.commit(async (tx) => {
		const doc = await tx.doc(PolicyDoc, policyRootId);
		const policy = doc.policies[conversationId];
		return policy === undefined ? null : JSON.parse(JSON.stringify(policy));
	});
}

// ---------- 受限工具实现（策略校验 + 真实路径边界） ----------

const text = (value) => ({ content: [{ type: "text", text: value }] });

function resolveInWorkspace(workspaceRoot, relativePath) {
	const raw = String(relativePath ?? "").trim();
	if (!raw || raw.includes("..")) throw new Error("只接受工作区内相对路径");
	const full = safeResolve(workspaceRoot, raw).full;
	return { full, rel: raw };
}

async function policyOf(api) {
	const policy = await getPolicyForConversation(api, api.conversationId);
	if (policy === null) throw new Error("未找到本会话的执行策略，工具调用被拒绝（默认拒绝原则）");
	return policy;
}

const readTool = defineTool({
	name: "read_workspace_file",
	description: "读取工作区内允许阅读的文件",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	replay: "safe",
	execute: async (args, api) => {
		const policy = await policyOf(api);
		const workspaceRoot = policy.workspaceRoot;
		const { full, rel } = resolveInWorkspace(workspaceRoot, args.path);
		if (!pathAllowed(rel, policy.readablePaths)) throw new Error(`越权读取 ${rel}：可读范围为 ${policy.readablePaths.join("、")}`);
		await ensureInsideReal(workspaceRoot, full);
		const { readFile } = await import("node:fs/promises");
		return text(`文件：${rel}\n\n${await readFile(full, "utf8")}`);
	},
});

const writeTool = defineTool({
	name: "write_artifact",
	description: "写入本任务产物文件（只能写本 Agent 的产物目录）",
	parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
	// 覆盖写幂等：崩溃重放结果一致
	replay: "safe",
	execute: async (args, api) => {
		const policy = await policyOf(api);
		const workspaceRoot = policy.workspaceRoot;
		const { full, rel } = resolveInWorkspace(workspaceRoot, args.path);
		assertWritablePolicy(policy, rel);
		await ensureInsideReal(workspaceRoot, full);
		if (Buffer.byteLength(args.content, "utf8") > 256 * 1024) throw new Error("内容超过 256KB 上限");
		const { mkdir, writeFile } = await import("node:fs/promises");
		await mkdir(dirname(full), { recursive: true });
		await writeFile(full, args.content, "utf8");
		return text(`已写入 ${rel}（${Buffer.byteLength(args.content, "utf8")} 字节）`);
	},
});

const listTool = defineTool({
	name: "list_artifacts",
	description: "列出本任务产物目录的文件",
	parameters: { type: "object", properties: {}, required: [] },
	replay: "safe",
	execute: async (_args, api) => {
		const policy = await policyOf(api);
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
	execute: async (args, api) => {
		const policy = await policyOf(api);
		const workspaceRoot = policy.workspaceRoot;
		if (policy.networkEnabled === false && policy.strictNetwork === true) {
			// 首版：networkEnabled=false 时不提供脚本执行（进程级网络隔离在 P5 后续版本）
			throw new Error("当前策略未启用脚本执行");
		}
		const { full, rel } = resolveInWorkspace(workspaceRoot, args.path);
		assertScriptPolicy(policy, rel);
		await ensureInsideReal(workspaceRoot, full);
		const { spawn } = await import("node:child_process");
		const interpreter = rel.endsWith(".py") ? "python" : process.execPath;
		const child = spawn(interpreter, [full, ...(Array.isArray(args.args) ? args.args.map(String) : [])], {
			cwd: workspaceRoot, timeout: policy.timeoutMs ?? 120000, windowsHide: true,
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
		return text(`脚本：${rel}\n结果：${exit.signal ? "超时终止" : `退出码 ${exit.code}`}\n\n${output || "（无输出）"}`);
	},
});

function assertWritablePolicy(policy, rel) {
	const ok = policy.writablePaths.some((prefix) => rel === prefix || rel.startsWith(prefix + "/"));
	if (!ok) throw new Error(`Agent ${policy.agentId} 越权写入 ${rel}：只允许写 ${policy.writablePaths.join("、")}`);
}

function assertScriptPolicy(policy, rel) {
	const ok = policy.allowedScripts.some((prefix) => rel === prefix || rel.startsWith(prefix + "/"));
	if (!ok) throw new Error(`Agent ${policy.agentId} 越权执行 ${rel}：白名单为 ${policy.allowedScripts.join("、") || "（无）"}`);
}

import { dirname, join } from "node:path";

// 固定注册的子 Agent 工具扩展：服务启动时 registry.install 一次（评审约束 1：不再动态创建实例）
export const SubagentAgentTools = defineExtension({
	name: "subagent-agent-tools",
	tools: [readTool, writeTool, listTool, scriptTool],
});
