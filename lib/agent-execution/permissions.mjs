// P2 权限隔离：AgentExecutionPolicy 的构造、产物目录推导与写路径校验。
// 对应 v1.1 评审 02 条：Worker 只能写自己的产物目录；知识库写入后置到汇总节点。
import { isAbsolute, resolve, sep } from "node:path";
import { EXECUTION_CONSTANTS } from "./types.mjs";

/** 由策略推导本 Agent 的产物目录（相对 WORKSPACE_ROOT）。 */
export function artifactDirFor(policy) {
	return [EXECUTION_CONSTANTS.RUNS_ROOT, policy.runId, policy.stepId, policy.agentId].join("/");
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

/** 构造完整执行策略：默认仅本任务产物目录可写，脚本与产物写互斥。 */
export function createAgentExecutionPolicy({ workspaceId, workspaceRoot, runId, stepId, agentId, readablePaths = ["knowledge", "source", ".opencode/skills"], allowedScripts = [], networkEnabled = false, timeoutMs = 600000 }) {
	assertIdentitySegment(runId, "runId");
	assertIdentitySegment(stepId, "stepId");
	assertIdentitySegment(agentId, "agentId");
	const artifactDir = artifactDirFor({ runId, stepId, agentId });
	if (artifactDir.includes("//")) {
		throw new Error(`运行身份无效：产物目录含空段（"${artifactDir}"）`);
	}
	return {
		workspaceId,
		workspaceRoot,
		runId,
		stepId,
		agentId,
		readablePaths,
		writablePaths: [artifactDir],
		allowedTools: ["read_workspace_file", "write_artifact", "list_artifacts", "run_allowed_script"],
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
