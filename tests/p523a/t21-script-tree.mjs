// P5.3-B 验收 T21：脚本超时后进程树实际终止（验收检查实际执行行为，非状态字段）。
// 脚本结构：主脚本 spawn 一个 60s 孙进程并把两个 pid 写盘，自身长睡；工具超时 2s killTree；
// 验证：主脚本与孙进程均死亡（kill(pid,0) 抛 ESRCH）。
// 运行命令：node tests/p523a/t21-script-tree.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { SubagentAgentTools, setPolicyRootId, PolicyDoc } from "../../lib/workflow/subagent-tools.mjs";

const log = (...a) => console.log("[T21]", ...a);

const dir = await mkdtemp(join(tmpdir(), "t21-"));
const workspaceRoot = join(dir, "workspace");
await mkdir(join(workspaceRoot, "scripts"), { recursive: true });
await mkdir(join(workspaceRoot, "xtemp"), { recursive: true });

// 测试脚本：spawn 孙进程（睡 60s），把主/孙 pid 写盘，自身睡 60s
const SCRIPT = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const grandChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ me: process.pid, grand: grandChild.pid }));
setTimeout(() => {}, 60000);
`;
await writeFile(join(workspaceRoot, "scripts/slow.js"), SCRIPT, "utf8");

const pidFile = join(dir, "pids.json");

const models = createModels();
const registry = createRegistry();
registry.install(SubagentAgentTools);
const storage = await openNodeSqliteStorage(join(dir, "poc.sqlite"));
const harness = await Harness.open(storage, {
	models, registry,
	env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? workspaceRoot }),
}, ctx);
harness.resume();
const root = await harness.root(ctx);
setPolicyRootId(root.id);
const api = { conversationId: "conv-t21", commit: (fn) => root.commit(fn, ctx) };
await root.commit(async (tx) => {
	const doc = await tx.doc(PolicyDoc, root.id);
	doc.policies["conv-t21"] = JSON.parse(JSON.stringify({
		agentId: "worker", workspaceRoot,
		writablePaths: ["xtemp/runs/t21/w/inv/attempt-1/worker"],
		readablePaths: [],
		allowedTools: ["run_allowed_script"],
		allowedScripts: ["scripts/slow.js"],
		networkEnabled: true, // 脚本执行闸门（测试需要真实执行）
		timeoutMs: 2000, // 2s 超时触发进程树终止
		conversationId: "conv-t21",
	}));
}, ctx);

process.env.PID_FILE = pidFile;
const scriptTool = SubagentAgentTools.tools.find((tool) => tool.name === "run_allowed_script");
assert.ok(scriptTool, "run_allowed_script 应已注册");

// P5.3-B3：超时后工具报错（进程树已杀）
await assert.rejects(
	() => scriptTool.execute({ path: "scripts/slow.js" }, api, ctx),
	/脚本超时终止（进程树已杀）/,
	"超时应拒绝并终止进程树",
);

// 验证进程树实际死亡
const pids = JSON.parse(await readFile(pidFile, "utf8"));
log("记录的 pid:", JSON.stringify(pids));
const alive = (pid) => {
	try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
};
await new Promise((r) => setTimeout(r, 1500)); // 等 taskkill/kill 传播
assert.equal(alive(pids.me), false, "脚本主进程应已死亡");
assert.equal(alive(pids.grand), false, "孙进程应已死亡（进程树终止）");
log("T21 通过：脚本超时后主进程与孙进程均实际终止");

// P5.3-D 评审修正：两条脚本停止路径都验证——
// 路径A：超时（上方场景，timeoutMs 触发）；路径B：Workflow 取消传播（abortSignal 手动触发）
{
	const abortController = new AbortController();
	const cancelCtx = { ...ctx, abortSignal: abortController.signal };
	const slowExecute = (async () => {
		// 后台发起：脚本将长跑，由 abortSignal 取消
		return scriptTool.execute({ path: "scripts/slow.js" }, { ...api, commit: api.commit }, cancelCtx);
	})();
	await new Promise((r) => setTimeout(r, 800)); // 让脚本先写 pid 文件
	abortController.abort(); // Workflow 取消传播：context.abortSignal aborted → killTree
	await assert.rejects(
		() => slowExecute,
		/脚本执行被取消|超时终止/,
		"取消传播应终止脚本并报错",
	);
	const pids2 = JSON.parse(await readFile(pidFile, "utf8"));
	await new Promise((r) => setTimeout(r, 1500));
	assert.equal(alive(pids2.me), false, "取消路径下脚本主进程也应实际终止");
	assert.equal(alive(pids2.grand), false, "取消路径下孙进程也应实际终止");
	log("路径B 通过：Workflow 取消传播 → 进程树实际终止");
}

await harness.close(ctx);
await rm(dir, { recursive: true, force: true }).catch(() => { });
