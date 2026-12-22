// P5.2.3-C2 权限闭环验证：真实工具级调用。
// 1) 符号链接逃逸拒绝（write_artifact）；2) list_artifacts 授权检查；3) 产物写与脚本执行互斥；4) 重启后实际工具调用权限仍有效。
// 运行命令：node tests/p523a/t12-permission-close.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, symlink, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { SubagentAgentTools, setPolicyRootId, PolicyDoc } from "../../lib/workflow/subagent-tools.mjs";
import { createAgentExecutionPolicy } from "../../lib/agent-execution/permissions.mjs";

const log = (...a) => console.log("[T12]", ...a);

const dir = await mkdtemp(join(tmpdir(), "t12-"));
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
const api = { conversationId: "conv-t12", commit: (fn) => root.commit(fn, ctx) };

const policyBody = {
	agentId: "worker", workspaceRoot,
	writablePaths: ["xtemp/runs/t12/writer/inv/attempt-1/worker"],
	readablePaths: [".opencode/skills"],
	allowedTools: ["read_workspace_file", "write_artifact", "list_artifacts", "run_allowed_script"],
	allowedScripts: [],
	artifactDir: "xtemp/runs/t12/writer/inv/attempt-1/worker",
	conversationId: "conv-t12",
};
await root.commit(async (tx) => {
	const doc = await tx.doc(PolicyDoc, root.id);
	doc.policies["conv-t12"] = JSON.parse(JSON.stringify(policyBody));
}, ctx);

const writeTool = SubagentAgentTools.tools.find((tool) => tool.name === "write_artifact");
const listTool = SubagentAgentTools.tools.find((tool) => tool.name === "list_artifacts");
const readTool = SubagentAgentTools.tools.find((tool) => tool.name === "read_workspace_file");
assert.ok(writeTool && listTool && readTool, "三个工具应已注册");

// ---- 1. 符号链接逃逸拒绝 ----
const outsideDir = join(dir, "outside");
await mkdir(outsideDir, { recursive: true });
await writeFile(join(outsideDir, "secret.md"), "机密内容", "utf8");
const workerDir = join(workspaceRoot, "xtemp/runs/t12/writer/inv/attempt-1/worker");
await mkdir(workerDir, { recursive: true }); // P5.3-A 夹具修正：先建父目录，避免 symlink ENOENT 误判为权限问题
const linkPath = join(workerDir, "link-to-outside");
const envBlockedSymlink = { blocked: false };
let symlinkVerified = false;
try {
	// junction 不需要管理员权限（Windows 目录链接）；失败再试 dir 型 symlink
	try {
		await symlink(outsideDir, linkPath, "junction");
	} catch {
		await symlink(outsideDir, linkPath, "dir");
	}
	// P5.3-A 新语义：path 相对产物目录；经 symlink 写工作区外文件应被真实边界校验拒绝
	await assert.rejects(
		() => writeTool.execute({ path: "link-to-outside/secret.md", content: "overwrite" }, api, ctx),
		/符号链接|越出|拒绝/,
		"经 symlink 写工作区外文件应被拒绝",
	);
	// 夹具自检：确认 symlink 真实创建成功（排除 ENOENT 误判为环境阻塞）
	const lst = await (await import("node:fs/promises")).lstat(linkPath).catch(() => null);
	assert.ok(lst?.isSymbolicLink(), "夹具自检：symlink 应已创建");
	symlinkVerified = true;
	log("场景1 通过：symlink 逃逸写入被拒绝（夹具自检通过，非环境阻塞）");
} catch (e) {
	if ((e?.code === "EPERM" || (e?.code === "ENOENT" && String(e?.syscall ?? "") === "symlink")) && !symlinkVerified) {
		envBlockedSymlink.blocked = true;
		log("场景1 实际错误:", e?.code, String(e?.message ?? "").slice(0, 120), String(e?.syscall ?? ""));
		log("场景1 环境阻塞：当前系统无权创建符号链接，标记 ENV-BLOCKED（不计通过，待有权限环境复跑）");
	} else {
		throw e;
	}
}

// ---- 2. list_artifacts 授权检查 ----
const listResult = await listTool.execute({}, api, ctx);
assert.ok(typeof listResult.content[0].text === "string", "授权内 list 应正常执行");
await root.commit(async (tx) => {
	const doc = await tx.doc(PolicyDoc, root.id);
	doc.policies["conv-t12"].allowedTools = ["read_workspace_file", "write_artifact"];
}, ctx);
await assert.rejects(
	() => listTool.execute({}, api, ctx),
	/授权清单/,
	"allowedTools 移除 list_artifacts 后应拒绝",
);
// 恢复授权
await root.commit(async (tx) => {
	const doc = await tx.doc(PolicyDoc, root.id);
	doc.policies["conv-t12"].allowedTools = [...policyBody.allowedTools];
}, ctx);
log("场景2 通过：list_artifacts 接入授权检查（默认拒绝）");

// ---- 3. 产物写与脚本执行互斥 ----
const policyWithScript = createAgentExecutionPolicy({
	workspaceId: "t12", workspaceRoot,
	runId: "run-m", stepId: "s", agentId: "a",
	invocationKey: "aaaa00000001", attempt: 1,
	allowedScripts: ["scripts/check.js"],
});
assert.ok(policyWithScript.allowedTools.includes("write_artifact") === false, "授权脚本后 allowedTools 不应含 write_artifact");
assert.ok(policyWithScript.allowedTools.includes("run_allowed_script"), "授权脚本后 run_allowed_script 应保留");
const policyNoScript = createAgentExecutionPolicy({
	workspaceId: "t12", workspaceRoot,
	runId: "run-n", stepId: "s", agentId: "a",
	invocationKey: "aaaa00000002", attempt: 1,
});
assert.ok(policyNoScript.allowedTools.includes("write_artifact"), "无脚本授权时 write_artifact 应保留");
log("场景3 通过：产物写与脚本执行授权互斥");

// ---- 4. 重启后实际工具调用权限仍有效 ----
await harness.close(ctx);
const storage2 = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
const harness2 = await Harness.open(storage2, { models, registry }, ctx);
harness2.resume();
const root2 = await harness2.root(ctx);
setPolicyRootId(root2.id);
const api2 = { conversationId: "conv-t12", commit: (fn) => root2.commit(fn, ctx) };
const writeTool2 = SubagentAgentTools.tools.find((tool) => tool.name === "write_artifact");
const own = await writeTool2.execute({ path: "after-restart.md", content: "restart-ok" }, api2, ctx);
log("场景4 写入返回:", own.content[0].text);
assert.ok(own.content[0].text.includes("已写入"), "重启后策略内写入应成功");
const persisted = await readFile(join(workspaceRoot, "xtemp/runs/t12/writer/inv/attempt-1/worker/after-restart.md"), "utf8");
assert.equal(persisted, "restart-ok", "重启后写入应真实落盘");
await assert.rejects(
	() => writeTool2.execute({ path: "../../knowledge/escape.md", content: "x" }, api2, ctx),
	/穿越段/,
	"重启后穿越逃逸写入仍应拒绝",
);
log("场景4 通过：重启后实际工具调用验证权限仍有效");
log("T12 全部通过" + (symlinkVerified ? "（含 symlink 逃逸真实断言）" : envBlockedSymlink.blocked ? "（symlink 断言 ENV-BLOCKED，不计通过）" : ""));

await harness2.close(ctx);
await rm(dir, { recursive: true, force: true });
