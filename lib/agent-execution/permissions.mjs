// P2 权限隔离：AgentExecutionPolicy 的构造、产物目录推导与写路径校验。
// 对应 v1.1 评审 02 条：Worker 只能写自己的产物目录；知识库写入后置到汇总节点。
// P5.2.3-C1：产物目录按执行实例隔离——runs/<runId>/<stepId>/<invocationKey>/attempt-<n>/<agentId>，
// 同 Run 同 label 的不同调用/不同重试互不共享写权限，避免并行覆盖与重试误用残留产物。
import { isAbsolute, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { EXECUTION_CONSTANTS } from "./types.mjs";

/**
 * P5.2.3-C1：InvocationId -> Windows 安全目录段（稳定哈希，不含冒号等非法字符）。
 * 同一 invocationId 永远映射同一 key（崩溃恢复目录一致）；不同调用/重试映射不同 key。
 */
export function invocationKeyOf(invocationId) {
	return createHash("sha1").update(String(invocationId)).digest("hex").slice(0, 12);
}

/** 由策略推导本 Agent 的产物目录（相对 WORKSPACE_ROOT）。 */
export function artifactDirFor(policy) {
	return [
		EXECUTION_CONSTANTS.RUNS_ROOT,
		policy.runId,
		policy.stepId,
		policy.invocationKey,
		`attempt-${policy.attempt}`,
		policy.agentId,
	].join("/");
}

/**
 * P5.2.3-B（评审 B4）：运行身份校验——默认拒绝无效身份。
 * 非空、不含路径分隔符/穿越段、产物目录不含空段；在 Policy 构造时（即任务派发前）失败，不等模型调工具才暴露。
 */
function assertIdentitySegment(value, name) {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`运行身份无效：${name} 不能为空（Policy 默认拒绝无效身份，P5.2.3-B）`);
	}
	if (value.includes("/") || value.includes("\\") || value.includes("..")) {
		throw new Error(`运行身份无效：${name} 含路径分隔符或穿越段（"${value}"）`);
	}
}

/** 构造完整执行策略：默认仅本任务产物目录可写，脚本与产物写互斥。P5.2.3-C1：invocationKey/attempt 必填（执行实例隔离）。 */
export function createAgentExecutionPolicy({ workspaceId, workspaceRoot, runId, stepId, agentId, invocationKey, attempt, readablePaths = ["knowledge", "source", ".opencode/skills"], allowedScripts = [], networkEnabled = false, timeoutMs = 600000 }) {
	assertIdentitySegment(runId, "runId");
	assertIdentitySegment(stepId, "stepId");
	assertIdentitySegment(agentId, "agentId");
	if (typeof invocationKey !== "string" || invocationKey.length === 0) {
		throw new Error(`运行身份无效：invocationKey 不能为空（执行实例隔离，P5.2.3-C1）`);
	}
	if (Number.isInteger(attempt) === false || attempt < 1) {
		throw new Error(`运行身份无效：attempt 必须为正整数（实际：${attempt}）`);
	}
	const artifactDir = artifactDirFor({ runId, stepId, invocationKey, attempt, agentId });
	if (artifactDir.includes("//")) {
		throw new Error(`运行身份无效：产物目录含空段（"${artifactDir}"）`);
	}
	// 产物写入与脚本执行授权互斥：允许执行脚本的 Agent 不得同时拥有产物写权限——
	// spawn 的脚本以 workspaceRoot 为 cwd 运行，若可同时写产物则可绕过写边界自我授权（P5.2.3-C2 互斥核实落地）
	const effectiveAllowedTools = allowedScripts.length > 0
		? ["read_workspace_file", "list_artifacts", "run_allowed_script"]
		: ["read_workspace_file", "write_artifact", "list_artifacts", "run_allowed_script"];
	return {
		workspaceId,
		workspaceRoot,
		runId,
		stepId,
		agentId,
		invocationKey,
		attempt,
		readablePaths,
		writablePaths: [artifactDir],
		allowedTools: effectiveAllowedTools,
		allowedScripts,
		networkEnabled,
		timeoutMs,
		artifactDir,
	};
}

/** 路径是否落在任一允许前缀内（文本层校验；真实路径层由 project-skills 的 safeResolve/ensureInsideReal 兜底）。 */
export function pathAllowed(relPath, prefixes) {
	if (!relPath || isAbsolute(relPath)) return false;
	const normalized = relPath.split(sep).join("/").replace(/^\.\//, "");
	return prefixes.some((prefix) => {
		const p = prefix.replace(/\/$/, "");
		return normalized === p || normalized.startsWith(p + "/");
	});
}

/** 校验写路径是否在该 Agent 的可写白名单内；不满足抛错（含策略标识便于定位越权方）。 */
export function assertWritable(policy, relPath) {
	if (!pathAllowed(relPath, policy.writablePaths)) {
		throw new Error(`Agent ${policy.agentId}（step ${policy.stepId}）越权写入 ${relPath}：只允许写 ${policy.writablePaths.join("、")}`);
	}
}

/** 校验脚本执行是否在白名单内。 */
export function assertScriptAllowed(policy, scriptPath) {
	if (!pathAllowed(scriptPath, policy.allowedScripts)) {
		throw new Error(`Agent ${policy.agentId} 越权执行 ${scriptPath}：允许的脚本前缀为 ${policy.allowedScripts.join("、") || "（无）"}`);
	}
}
