// P5.3-A 权限边界测试矩阵（评审 P5.3-A 清单）：
// 1) 同一工作区内跨 Agent 符号链接访问（junction，无需管理员权限）
// 2) 跨 Attempt 符号链接访问
// 3) 产物根目录本身被替换（list_artifacts 越权读取入口）
// 4) Windows 非法目录标识（Policy 构造拒绝）
// 5) 工作区外 symlink（需权限，ENV-BLOCKED 时显式单列不计通过）
// 运行命令：node tests/p523a/t16-permission-boundary.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, symlink, rename, lstat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { SubagentAgentTools, setPolicyRootId, PolicyDoc } from "../../lib/workflow/subagent-tools.mjs";
import { createAgentExecutionPolicy, resolveArtifactPath } from "../../lib/agent-execution/permissions.mjs";

const log = (...a) => console.log("[T16]", ...a);
const envBlocked = [];

const dir = await mkdtemp(join(tmpdir(), "t16-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });

const models = createModels();
const registry = createRegistry();
registry.install(SubagentAgentTools);
const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
const harness = await Harness.open(storage, { models, registry }, ctx);
harness.resume();
const root = await harness.root(ctx);
setPolicyRootId(root.id);
const api = { conversationId: "conv-t16", commit: (fn) => root.commit(fn, ctx) };

// Agent A（inv0）与 Agent B（inv1）：同 Run 同 label，不同调用实例（P5.2.3-C1 实例隔离目录）
const runId = "run-t16";
const mkPolicy = (invKey) => ({
	agentId: "writer", workspaceRoot,
	writablePaths: [`xtemp/runs/${runId}/writer/${invKey}/attempt-1/writer`],
	readablePaths: [".opencode/skills"],
	allowedTools: ["read_workspace_file", "write_artifact", "list_artifacts", "run_allowed_script"],
	allowedScripts: [],
	artifactDir: `xtemp/runs/${runId}/writer/${invKey}/attempt-1/writer`,
	conversationId: "conv-t16",
});
const invA = "aaaaaaaaaaaa";
const invB = "bbbbbbbbbbbb";
await root.commit(async (tx) => {
	const doc = await tx.doc(PolicyDoc, root.id);
	doc.policies["conv-t16"] = JSON.parse(JSON.stringify(mkPolicy(invA)));
}, ctx);

const writeTool = SubagentAgentTools.tools.find((tool) => tool.name === "write_artifact");
const listTool = SubagentAgentTools.tools.find((tool) => tool.name === "list_artifacts");
assert.ok(writeTool && listTool, "工具应已注册");

// 先让 Agent A 正常写一份产物（建立产物目录）
const okWrite = await writeTool.execute({ path: "hello.md", content: "from-A" }, api, ctx);
assert.ok(okWrite.content[0].text.includes("已写入"), "Agent A 策略内写入应成功");

// ---- 场景1：同一工作区内跨 Agent 符号链接访问（junction 不需管理员权限）----
const dirA = join(workspaceRoot, `xtemp/runs/${runId}/writer/${invA}/attempt-1/writer`);
const dirB = join(workspaceRoot, `xtemp/runs/${runId}/writer/${invB}/attempt-1/writer`);
await mkdir(dirB, { recursive: true });
await writeFile(join(dirB, "b-secret.md"), "from-B", "utf8");
let junctionCreated = false;
try {
	await symlink(dirB, join(dirA, "link-to-b"), "junction");
	junctionCreated = true;
} catch {
	// junction 失败则尝试 dir symlink
	try {
		await symlink(dirB, join(dirA, "link-to-b"), "dir");
		junctionCreated = true;
	} catch (e) {
		log("场景1 环境阻塞：无法创建目录链接（", e?.code, "），标记 ENV-BLOCKED 不计通过");
		envBlocked.push("跨Agent符号链接");
	}
}
if (junctionCreated) {
	const lst = await lstat(join(dirA, "link-to-b"));
	log("场景1 夹具自检：链接已创建 isSymbolicLink =", lst.isSymbolicLink());
	await assert.rejects(
		() => writeTool.execute({ path: "link-to-b/b-secret.md", content: "hijack" }, api, ctx),
		/符号链接|越出|拒绝/,
		"经工作区内跨 Agent 链接写 Agent B 产物应被拒绝",
	);
	// B 的文件内容必须未被篡改
	assert.equal(await readFile(join(dirB, "b-secret.md"), "utf8"), "from-B", "Agent B 产物不得被改动");
	log("场景1 通过：工作区内跨 Agent 链接写入被拒，B 产物完好");
}

// ---- 场景2：跨 Attempt 符号链接访问（attempt-1 内链接 → attempt-2 目录）----
const dirAtt2 = join(workspaceRoot, `xtemp/runs/${runId}/writer/${invA}/attempt-2/writer`);
await mkdir(dirAtt2, { recursive: true });
await writeFile(join(dirAtt2, "prev.md"), "attempt-1 残留", "utf8");
let attLinkCreated = false;
try {
	await symlink(dirAtt2, join(dirA, "link-to-att2"), "junction");
	attLinkCreated = true;
} catch {
	try {
		await symlink(dirAtt2, join(dirA, "link-to-att2"), "dir");
		attLinkCreated = true;
	} catch (e) {
		log("场景2 环境阻塞：", e?.code, "，ENV-BLOCKED 不计通过");
		envBlocked.push("跨Attempt符号链接");
	}
}
if (attLinkCreated) {
	await assert.rejects(
		() => writeTool.execute({ path: "link-to-att2/prev.md", content: "overwrite" }, api, ctx),
		/符号链接|越出|拒绝/,
		"跨 Attempt 链接写入应被拒绝（重试不误用/不篡改残留）",
	);
	assert.equal(await readFile(join(dirAtt2, "prev.md"), "utf8"), "attempt-1 残留", "attempt-1 目录内容完好");
	log("场景2 通过：跨 Attempt 链接写入被拒");
}

// ---- 场景3：产物根目录本身被替换（list_artifacts 越权读取入口）----
// 将 artifactDir 改名为真实目录，再在原位置放一个指向 Agent B 目录的链接
const realDir = join(workspaceRoot, `xtemp/runs/${runId}/writer/${invA}/attempt-1/writer-real`);
await rename(dirA, realDir);
await symlink(dirB, dirA, "junction");
await assert.rejects(
	() => listTool.execute({}, api, ctx),
	/符号链接|拒绝|越出/,
	"产物根目录被链接替换后 list_artifacts 应拒绝（越权读取入口）",
);
await assert.rejects(
	() => writeTool.execute({ path: "hello.md", content: "x" }, api, ctx),
	/符号链接|拒绝/,
	"产物根目录被链接替换后 write_artifact 应拒绝",
);
// 还原（保持目录状态一致）
await rm(dirA, { recursive: true, force: true });
await rename(realDir, dirA);
log("场景3 通过：产物根目录被替换时 list/write 双工具拒绝");

// ---- 场景4：Windows 非法目录标识（Policy 构造拒绝）----
for (const [field, value] of [
	["stepId", "a:b"], ["agentId", "con"], ["stepId", "x."], ["agentId", "x "], ["stepId", "a<b"], ["runId", "nul"],
]) {
	assert.throws(
		() => createAgentExecutionPolicy({ workspaceId: "w", workspaceRoot: ".", runId: "run-ok", stepId: "s", agentId: "a", invocationKey: "dddddddddddd", attempt: 1, [field]: value }),
		new RegExp(`${field}`),
		`Windows 非法目录标识应被拒绝：${field}=${value}`,
	);
}
log("场景4 通过：Windows 非法目录标识（非法字符/结尾点空格/保留设备名）全部拒绝");

// ---- 场景4b：产物文件路径段的 Windows 规则（B0 补强：ADS 冒号注入/非法字符/保留名）----
const policyB4 = createAgentExecutionPolicy({
	workspaceId: "t16", workspaceRoot,
	runId: "run-b4", stepId: "s", agentId: "a", invocationKey: "dddddddddddd", attempt: 1,
});
for (const bad of ["file.md:ads", "a<b.md", "result.md:stream", "con.txt", "aux/x.md", "x. "]) {
	await assert.rejects(
		() => resolveArtifactPath(policyB4, bad),
		(err) => /非法字符|保留设备名|结尾|穿越段/.test(err.message),
		`产物路径段 Windows 规则应拒绝：${bad}`,
	);
}
{
	const okPath = await resolveArtifactPath(policyB4, "artifacts/结论.md", { createRoot: true });
	assert.ok(okPath.rel === "artifacts/结论.md", "合法路径不受影响");
}
log("场景4b 通过：产物路径段 ADS 冒号注入/非法字符/保留名拒绝（合法路径不受影响）");

// ---- 场景5：工作区外 symlink（需权限；ENV-BLOCKED 时显式单列）----
try {
	await symlink(join(dir, "outside"), join(dirA, "link-out"), "dir");
	await assert.rejects(
		() => writeTool.execute({ path: "link-out/x.md", content: "x" }, api, ctx),
		/符号链接|越出|拒绝/,
		"经工作区外链接写入应被拒绝",
	);
	log("场景5 通过：工作区外 symlink 写入被拒");
} catch (e) {
	if (e?.code === "EPERM" || (e?.code === "ENOENT" && String(e?.syscall ?? "") === "symlink")) {
		envBlocked.push("工作区外symlink");
		log("场景5 环境阻塞：symlink 创建无权限，ENV-BLOCKED 不计通过");
	} else {
		throw e;
	}
}

log(`T16 完成：通过场景见上；ENV-BLOCKED 项（不计通过）：${envBlocked.length ? envBlocked.join("、") : "无"}`);
await harness.close(ctx);
await rm(dir, { recursive: true, force: true }).catch(() => { });
