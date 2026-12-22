// P2 权限隔离：AgentExecutionPolicy 的构造、产物目录推导与写路径校验。
// 对应 v1.1 评审 02 条：Worker 只能写自己的产物目录；知识库写入后置到汇总节点。
// P5.2.3-C1：产物目录按执行实例隔离——runs/<runId>/<stepId>/<invocationKey>/attempt-<n>/<agentId>，
// 同 Run 同 label 的不同调用/不同重试互不共享写权限，避免并行覆盖与重试误用残留产物。
import { isAbsolute, resolve, sep, join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { mkdir, realpath, lstat } from "node:fs/promises";
import { EXECUTION_CONSTANTS } from "./types.mjs";

/** Windows 保留设备名（不含扩展名时） */
const WINDOWS_RESERVED_NAMES = new Set([
	"CON", "PRN", "AUX", "NUL",
	...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
	...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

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
 * P5.2.3-B（评审 B4）/ P5.3-A：运行身份校验——默认拒绝无效身份。
 * 非空、不含路径分隔符/穿越段、不含 Windows 非法字符、不以点或空格结尾、非 Windows 保留设备名；
 * 在 Policy 构造时（即任务派发前）失败，不等模型调工具才暴露。
 */
function assertIdentitySegment(value, name) {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`运行身份无效：${name} 不能为空（Policy 默认拒绝无效身份，P5.2.3-B）`);
	}
	if (value.includes("/") || value.includes("\\") || value.includes("..")) {
		throw new Error(`运行身份无效：${name} 含路径分隔符或穿越段（"${value}"）`);
	}
	if (/[<>:"|?*]/.test(value)) {
		throw new Error(`运行身份无效：${name} 含 Windows 非法字符（"${value}"）`);
	}
	if (/[. ]$/.test(value)) {
		throw new Error(`运行身份无效：${name} 以点或空格结尾（"${value}"）`);
	}
	if (WINDOWS_RESERVED_NAMES.has(value.toUpperCase())) {
		throw new Error(`运行身份无效：${name} 是 Windows 保留设备名（"${value}"）`);
	}
}

/**
 * P5.3-A 统一产物路径解析器（评审链路：Policy 身份验证 → 产物根目录验证 → 相对路径规范化 →
 * 实例目录边界校验 → 真实路径及符号链接校验）。write_artifact / list_artifacts / 产物校验共用。
 * 真实路径边界 = 本 Agent 的 artifactDir 本身（非 workspaceRoot）：工作区内跨 Agent/跨 Attempt
 * 的符号链接解析后落在边界外，一律拒绝。
 * @param {{ workspaceRoot: string, artifactDir: string }} policy
 * @param {string} relativePath 产物目录内相对路径
 * @param {{ createRoot?: boolean }} [options] 写场景传 createRoot=true（先建产物根目录再校验）
 * @returns {Promise<{ full: string, rel: string }>}
 */
export async function resolveArtifactPath(policy, relativePath, { createRoot = false } = {}) {
	// 相对路径规范化先行（纯字符串校验，不依赖目录存在）：拒绝空/绝对/盘符/空段/穿越段；
	// 每段按 Windows 文件名规则校验（含 ADS 冒号注入与保留名）——无效输入优先拒绝
	const raw = String(relativePath ?? "").trim();
	if (raw.length === 0) throw new Error("产物路径不能为空");
	if (isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
		throw new Error(`产物路径必须是相对路径（不含盘符）：${raw}`);
	}
	const normalized = raw.split("\\").join("/").replace(/^\.?\//, "").replace(/\/+$/, "");
	const segments = normalized.split("/");
	if (segments.some((s) => s.length === 0 || s === "." || s === "..")) {
		throw new Error(`产物路径含空段或穿越段：${raw}`);
	}
	for (const segment of segments) {
		if (/[<>:"|?*]/.test(segment)) {
			throw new Error(`产物路径含 Windows 非法字符（含备用数据流冒号注入）：${raw}`);
		}
		if (/[. ]$/.test(segment)) {
			throw new Error(`产物路径段以点或空格结尾：${raw}`);
		}
		if (WINDOWS_RESERVED_NAMES.has(segment.split(".")[0].toUpperCase())) {
			throw new Error(`产物路径含 Windows 保留设备名：${raw}`);
		}
	}

	// 产物根目录验证：P5.4-A（评审 B0 遗漏）祖先链检查**前置于 mkdir**——
	// 先逐级校验已存在的部分（任何一级被符号链接替换即拒绝），再创建，创建后复查完整链
	// （workspaceRoot → artifactDir 的每一级中间目录都必须是真实目录——P5.3-C0b）
	const artifactRoot = join(policy.workspaceRoot, policy.artifactDir);
	const ancestorSegments = policy.artifactDir.split("/");
	{
		let ancestor = policy.workspaceRoot;
		for (const seg of ancestorSegments) {
			ancestor = join(ancestor, seg);
			const lst = await lstat(ancestor).catch(() => null);
			if (lst?.isSymbolicLink()) {
				throw new Error(`产物目录祖先链被符号链接替换，拒绝访问（${ancestor}）`);
			}
		}
	}
	if (createRoot) await mkdir(artifactRoot, { recursive: true });
	{
		// 创建后复查完整祖先链（mkdir -p 可能途经/解析符号链接）
		let ancestor = policy.workspaceRoot;
		for (const seg of ancestorSegments) {
			ancestor = join(ancestor, seg);
			const lst = await lstat(ancestor).catch(() => null);
			if (lst?.isSymbolicLink()) {
				throw new Error(`产物目录祖先链被符号链接替换，拒绝访问（${ancestor}）`);
			}
		}
	}
	const realRoot = await realpath(artifactRoot).catch(() => {
		throw new Error(`产物目录不可用（${policy.artifactDir}）`);
	});
	// 产物根的真实路径必须落在可信工作区的真实路径内（祖先链的最终一致性验证）
	const ignoreCase = process.platform === "win32";
	const cmpRoot = ignoreCase ? realRoot.toLowerCase() : realRoot;
	const cmpWs = ignoreCase ? (await realpath(policy.workspaceRoot)).toLowerCase() : await realpath(policy.workspaceRoot);
	if (cmpRoot !== cmpWs && !cmpRoot.startsWith(cmpWs + (ignoreCase ? sep.toLowerCase() : sep))) {
		throw new Error(`产物目录真实路径越出可信工作区（${policy.artifactDir}）`);
	}

	// 实例目录边界（构造性保证，显式断言）+ 真实路径及符号链接校验
	const full = join(artifactRoot, ...segments);
	const expectedPrefix = artifactRoot + sep;
	if (!full.startsWith(expectedPrefix)) {
		throw new Error(`产物路径越出实例目录（${normalized}）`);
	}
	await assertRealInsideArtifactRoot(artifactRoot, realRoot, full);
	return { full, rel: normalized };
}

/**
 * 真实路径及符号链接校验（边界 = artifactRoot 的 realpath）。
 * 与 workspaceRoot 版的关键差异：工作区内指向其他 Agent/Attempt 产物目录的符号链接同样被拒绝。
 */
async function assertRealInsideArtifactRoot(artifactRoot, realRoot, full) {
	let probe = dirname(full);
	let realParent = await realpath(probe).catch(() => null);
	while (realParent === null) {
		const parent = dirname(probe);
		if (parent === probe) throw new Error("拒绝经由符号链接的产物路径");
		probe = parent;
		realParent = await realpath(probe).catch(() => null);
	}
	// 解析后的祖先必须仍在产物根的真实路径内（大小写比较按平台：win32 忽略大小写，POSIX 精确匹配）
	const ignoreCase = process.platform === "win32";
	const norm = (p) => (ignoreCase ? p.toLowerCase() : p);
	const sepNorm = ignoreCase ? sep.toLowerCase() : sep;
	const rp = norm(realParent);
	const rr = norm(realRoot);
	if (rp !== rr && !rp.startsWith(rr + sepNorm)) {
		throw new Error("拒绝经由符号链接的产物路径（解析后越出本 Agent 产物目录）");
	}
	const lst = await lstat(full).catch(() => null);
	if (lst?.isSymbolicLink()) throw new Error("拒绝读写符号链接产物路径");
}

/** 构造完整执行策略：默认仅本任务产物目录可写，脚本与产物写互斥。P5.2.3-C1：invocationKey/attempt 必填（执行实例隔离）。 */
export function createAgentExecutionPolicy({ workspaceId, workspaceRoot, runId, stepId, agentId, invocationKey, attempt, readablePaths = ["knowledge", "source", ".opencode/skills"], allowedScripts = [], networkEnabled = false, timeoutMs = 600000 }) {
	assertIdentitySegment(runId, "runId");
	assertIdentitySegment(stepId, "stepId");
	assertIdentitySegment(agentId, "agentId");
	if (typeof invocationKey !== "string" || invocationKey.length === 0) {
		throw new Error(`运行身份无效：invocationKey 不能为空（执行实例隔离，P5.2.3-C1）`);
	}
	// P5.3-C0b：invocationKey 格式验证（必须由 invocationKeyOf 生成的 12 位十六进制）
	if (!/^[0-9a-f]{12}$/.test(invocationKey)) {
		throw new Error(`运行身份无效：invocationKey 必须为 12 位十六进制（实际："${invocationKey}"）`);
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

/**
 * P5.3-A：产物根目录完整性断言（list_artifacts 遍历起点专用）——
 * 目录本身被符号链接替换即拒绝（指向工作区外或其他 Agent 目录都算越权读取入口）。
 */
export async function assertArtifactRootIntact(policy) {
	const artifactRoot = join(policy.workspaceRoot, policy.artifactDir);
	// P5.4-A：与 resolveArtifactPath 同源的祖先链逐级校验（workspaceRoot → artifactDir 每一级拒 symlink）
	let ancestor = policy.workspaceRoot;
	for (const seg of policy.artifactDir.split("/")) {
		ancestor = join(ancestor, seg);
		const lst = await lstat(ancestor).catch(() => null);
		if (lst?.isSymbolicLink()) {
			throw new Error(`产物目录祖先链被符号链接替换，拒绝访问（${ancestor}）`);
		}
	}
	const lst = await lstat(artifactRoot).catch(() => null);
	if (lst?.isSymbolicLink()) {
		throw new Error(`产物目录被符号链接替换，拒绝访问（${policy.artifactDir}）`);
	}
	const [realRoot, realWs] = await Promise.all([
		realpath(artifactRoot).catch(() => null),
		realpath(policy.workspaceRoot).catch(() => null),
	]);
	if (realRoot === null) return; // 目录尚不存在：list 返回空属正常
	if (realWs === null) throw new Error("工作区不可用");
	// 大小写比较按平台条件化（P5.4-A：POSIX 精确匹配，不再无条件 toLowerCase）
	const ignoreCase = process.platform === "win32";
	const norm = (p) => (ignoreCase ? p.toLowerCase() : p);
	const rr = norm(realRoot);
	const rw = norm(realWs) + (ignoreCase ? sep.toLowerCase() : sep);
	if (rr !== rw && !rr.startsWith(rw)) {
		throw new Error(`产物目录真实路径越出工作区（${policy.artifactDir}），拒绝读取`);
	}
}

/** 校验脚本执行是否在白名单内。 */
export function assertScriptAllowed(policy, scriptPath) {
	if (!pathAllowed(scriptPath, policy.allowedScripts)) {
		throw new Error(`Agent ${policy.agentId} 越权执行 ${scriptPath}：允许的脚本前缀为 ${policy.allowedScripts.join("、") || "（无）"}`);
	}
}
