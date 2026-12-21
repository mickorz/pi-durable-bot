// P5.2 修订：SubagentAgentTools 统一授权入口 + 真实路径校验（评审 P4 复审问题 3/4）。
// Policy 构造含 workspaceRoot；工具执行统一走 authorizeTool（allowedTools→路径授权→真实路径边界）。
// 缺 Policy 默认拒绝；AbortSignal 不进入持久化 Policy。
import { defineDoc, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { safeResolve, ensureInsideReal } from "../project-skills.mjs";
import { pathAllowed, resolveArtifactPath, assertArtifactRootIntact } from "../agent-execution/permissions.mjs";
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
let moduleWorkspaceRoot = null;
export function setModuleWorkspaceRoot(root) { moduleWorkspaceRoot = root; }
export function setPolicyRootId(rootId) {
	policyRootId = rootId;
}

/** 事务内写入子会话策略（供 createWorkflowStepInTx 同事务调用；policy 不得含 AbortSignal 等运行时对象） */
export async function createStepPolicyInTx(tx, rootConversationId, conversationId, policy) {
	const doc = await tx.doc(PolicyDoc, rootConversationId);
	doc.policies[conversationId] = JSON.parse(JSON.stringify({ ...policy, conversationId, createdAt: Date.now() }));
}

/** 按子会话 ID 读取策略；不存在返回 null（调用方默认拒绝）。context 来自工具 execute 的第三参数。 */
export async function getPolicyForConversation(api, conversationId, context) {
	if (policyRootId === null) return null;
	return api.commit(async (tx) => {
		const doc = await tx.doc(PolicyDoc, policyRootId);
		const policy = doc.policies[conversationId];
		return policy === undefined ? null : JSON.parse(JSON.stringify(policy));
	}, context);
}

// ---------- 统一授权入口 ----------

/** 规范化 + 路径白名单 + 真实路径校验：返回 { full, rel }；越界或真实路径逃逸抛错。 */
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

/** 统一工具授权入口：allowedTools → 路径授权 → 返回解析结果。 */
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

// ---------- 固定注册的子 Agent 工具扩展 ----------

const readTool = defineTool({
	name: "read_workspace_file",
	description: "读取工作区内允许阅读的文件",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	replay: "safe",
	execute: async (args, api, context) => {
		// P5.2.3-C2：移除宽松默认 Policy 回退——无策略即拒绝（默认拒绝原则，policyOf 内已抛）
		const policy = await policyOf(api, context);
		const location = authorizeTool(policy, "read_workspace_file", args);
		await ensureInsideReal(policy.workspaceRoot, location.full);
		const { readFile } = await import("node:fs/promises");
		return text(`文件：${location.rel}\n\n${await readFile(location.full, "utf8")}`);
	},
});

const writeTool = defineTool({
	name: "write_artifact",
	description: "写入本任务的产物文件。path 相对本 Agent 的产物目录（如 hello.md 或 artifacts/结论.md），无需也不可包含产物目录前缀",
	parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
	// 覆盖写幂等：崩溃重放结果一致
	replay: "safe",
	execute: async (args, api, context) => {
		const policy = await policyOf(api, context);
		// P5.2.3-C2：统一授权入口（allowedTools 检查）
		if (policy.allowedTools.includes("write_artifact") === false) {
			throw new Error(`工具 write_artifact 不在该 Agent 授权清单（${policy.allowedTools.join("、")}）`);
		}
		if (Buffer.byteLength(args.content, "utf8") > 256 * 1024) throw new Error("内容超过 256KB 上限");
		// P5.3-A：统一产物路径解析器（相对产物目录规范化 + 实例目录边界 + 以 artifactDir 为真实边界的符号链接校验）
		const { full, rel } = await resolveArtifactPath(policy, args.path, { createRoot: true });
		const { mkdir, writeFile } = await import("node:fs/promises");
		await mkdir(dirname(full), { recursive: true });
		await writeFile(full, args.content, "utf8");
		return text(`已写入 ${policy.artifactDir}/${rel}（${Buffer.byteLength(args.content, "utf8")} 字节）`);
	},
});

const listTool = defineTool({
	name: "list_artifacts",
	description: "列出本任务产物目录的文件（限本任务产物目录）",
	parameters: { type: "object", properties: {}, required: [] },
	replay: "safe",
	execute: async (_args, api, context) => {
		const policy = await policyOf(api, context);
		// P5.2.3-C2：接入统一授权入口（allowedTools 检查）；目录固定为 policy.artifactDir，无用户输入路径
		if (policy.allowedTools.includes("list_artifacts") === false) {
			throw new Error(`工具 list_artifacts 不在该 Agent 授权清单（${policy.allowedTools.join("、")}）`);
		}
		// P5.3-A：遍历起点目录本身先过完整性断言（被符号链接替换即越权读取入口）
		await assertArtifactRootIntact(policy);
		const dir = join(policy.workspaceRoot, policy.artifactDir);
		const { readdir } = await import("node:fs/promises");
		const walk = async (d, base) => {
			const out = [];
			let entries;
			try { entries = await readdir(d, { withFileTypes: true }); } catch { return out; }
			for (const entry of entries) {
				// 符号链接不递归（防目录逃逸），仅记录名字
				if (entry.isSymbolicLink()) { out.push((base ? `${base}/` : "") + entry.name + " (symlink，不展开)"); continue; }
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
		// 真实路径校验 + networkEnabled 执行闸门
		const { ensureInsideReal } = await import("../project-skills.mjs");
		const { stat } = await import("node:fs/promises");
		await ensureInsideReal(policy.workspaceRoot, location.full);
		await stat(location.full);
		if (policy.networkEnabled === false) {
			throw new Error("当前策略禁用脚本执行（networkEnabled=false）");
		}
		const { spawn } = await import("node:child_process");
		const interpreter = location.rel.endsWith(".py") ? "python" : process.execPath;
		// P5.3-B3：进程树实际终止——POSIX 用 detached 进程组 + kill(-pid)；Windows 用 taskkill /T /F
		const child = spawn(interpreter, [location.full, ...(Array.isArray(scriptArgs.args) ? scriptArgs.args.map(String) : [])], {
			cwd: policy.workspaceRoot, windowsHide: true,
			detached: process.platform !== "win32", // POSIX：独立进程组，kill(-pid) 覆盖后代
		});
		const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
		let timedOut = false;
		let cancelled = false;
		// P5.4-B 遗留③：唯一停止 Promise——工具返回/抛最终错误前显式 await，
		// 不用可能未更新的默认布尔表达尚未完成的异步停止
		let stopRequested = false;
		let stopPromise = Promise.resolve(true);
		// P5.3-C0 脚本停止确认：等待进程树实际死亡（kill(pid,0) ESRCH），而非仅发送终止指令
		const killTree = async () => {
			if (child.pid === undefined) return true;
			if (process.platform === "win32") {
				const { execFile } = await import("node:child_process");
				const code = await new Promise((res) => execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, (e) => res(e ? 1 : 0)));
				if (code !== 0) return false;
			} else {
				try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { return true; } }
			}
			const deadline = Date.now() + 2000;
			while (Date.now() < deadline) {
				try { process.kill(child.pid, 0); await sleep(100); } catch { return true; }
			}
			return false;
		};
		const requestStop = () => {
			if (stopRequested) return;
			stopRequested = true;
			stopPromise = killTree();
		};
		const onAbort = () => { cancelled = true; requestStop(); };
		context?.abortSignal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => { timedOut = true; requestStop(); }, policy.timeoutMs ?? 120000);
		let output = "";
		child.stdout.on("data", (chunk) => { output += chunk; });
		child.stderr.on("data", (chunk) => { output += chunk; });
		const exit = await new Promise((settle) => {
			child.on("error", (error) => settle({ code: null, error }));
			child.on("close", (code, signal) => settle({ code, signal }));
		});
		clearTimeout(timer);
		context?.abortSignal?.removeEventListener("abort", onAbort);
		// P5.4-B 遗留③：显式等待唯一停止 Promise 完成（停止请求与结果判断同一链路）
		const treeKillConfirmed = await stopPromise;
		if (exit.error) throw new Error(`脚本启动失败：${exit.error.message}`);
		if (output.length > 4000) output = `[前部截断]\n…${output.slice(-4000)}`;
		if (timedOut) {
			// P5.4-A：停止确认失败时不得返回成功（评审 C0-6：检查进程树终止结果）
			if (treeKillConfirmed === false) throw new Error(`脚本超时且进程树终止确认失败：${location.rel}（可能存在残留进程）`);
			throw new Error(`脚本超时终止（进程树已杀）：${location.rel}`);
		}
		if (cancelled) {
			if (treeKillConfirmed === false) throw new Error(`脚本取消且进程树终止确认失败：${location.rel}（可能存在残留进程）`);
			throw new Error("脚本执行被取消（进程树已终止）");
		}
		return text(`脚本：${location.rel}\n结果：${exit.signal ? `信号终止 ${exit.signal}` : `退出码 ${exit.code}`}\n\n${output || "（无输出）"}`);
	},
});

async function policyOf(api, context) {
	const policy = await getPolicyForConversation(api, api.conversationId, context);
	if (policy === null) throw new Error("未找到本会话的执行策略，工具调用被拒绝（默认拒绝原则）");
	return policy;
}

// 固定注册的子 Agent 工具扩展：服务启动时 registry.install 一次（评审约束 1）
export const SubagentAgentTools = defineExtension({
	name: "subagent-agent-tools",
	tools: [readTool, writeTool, listTool, scriptTool],
});
