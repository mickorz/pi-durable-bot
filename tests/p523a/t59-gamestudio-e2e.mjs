// I6 GameStudio 真实业务接入验收：经 GameStudio Web 后端（业务入口）发起 → 统一执行底座（真实模型 qwen-plus）
// 执行 → 节点事件 → 产物 GDD.md → 导入 GameLibrary 文档资产库。
// 验收项：真实模型、业务入口、实时事件、幂等重放（重复提交）、产物交付与导入、取消任务。
// 运行：node tests/p523a/t59-gamestudio-e2e.mjs（需 DASHSCOPE_API_KEY；GAMESTUDIO_ROOT 可覆盖，默认 E:/WorkProjects/GameStudio）
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const log = (...a) => console.log("[T59]", ...a);
const assert = (await import("node:assert/strict")).default;

const apiKey = process.env.DASHSCOPE_API_KEY;
if (!apiKey) { console.log("[T59] DASHSCOPE_API_KEY 未设置，跳过"); process.exit(0); }

const GAMESTUDIO_ROOT = process.env.GAMESTUDIO_ROOT || "E:/WorkProjects/GameStudio";
const BOT_ROOT = path.resolve(".");
const dir = await mkdtemp(path.join(tmpdir(), "t59-"));
const ws = path.join(dir, "ws");
await mkdir(path.join(ws, ".opencode", "workflows"), { recursive: true });
// 部署业务工作流脚本到执行服务白名单目录（脚本源在 GameStudio 仓库内版本化）
const scriptSrc = await readFile(path.join(GAMESTUDIO_ROOT, "packages", "game-design-workflow", "workflows", "game-design-doc.workflow.js"), "utf8");
await writeFile(path.join(ws, ".opencode", "workflows", "game-design-doc.workflow.js"), scriptSrc, "utf8");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function boot(cwd, entry, env, name) {
	const child = spawn(process.execPath, [entry], { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	child.stdout.on("data", (d) => { out += d; });
	child.stderr.on("data", (d) => { out += d; });
	return { child, out: () => out, name };
}

async function waitReady(base, probe, headers = {}) {
	for (let i = 0; i < 80; i++) {
		try {
			const res = await fetch(base + probe, { headers });
			if (res.status === 200 || res.status === 201) return true;
		} catch { }
		await sleep(250);
	}
	return false;
}

const api = (base, method, p, body) => fetch(base + p, {
	method,
	headers: { "content-type": "application/json" },
	...(body !== undefined ? { body: JSON.stringify(body) } : {}),
}).then(async (r) => [r.status, await r.json().catch(() => null)]);

// ---- 启动两个服务：统一执行底座（真实模型）+ GameStudio 接入服务 ----
const execPort = 32100 + Math.floor(Math.random() * 400);
const gsPort = 33100 + Math.floor(Math.random() * 400);
const exec = boot(BOT_ROOT, "server.mjs", {
	PORT: String(execPort), DATA_DIR: path.join(dir, "data"), WORKSPACE_ROOT: ws,
	LLM_API: "openai-completions", LLM_BASE_URL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
	LLM_MODEL: "qwen-plus", LLM_API_KEY: apiKey, LLM_CONTEXT_WINDOW: "128000", LLM_MAX_TOKENS: "8192",
	WORKFLOW_ENABLED: "1", WECHAT_ENABLED: "", DEMO_PASSWORD: "",
}, "exec");
assert.ok(await waitReady(`http://127.0.0.1:${execPort}`, "/api/workflows"), "执行服务应就绪");
log("执行服务就绪（真实模型 qwen-plus）");

const gs = boot(path.join(GAMESTUDIO_ROOT, "packages", "game-design-workflow"), "server.mjs", {
	PORT: String(gsPort), EXEC_BASE_URL: `http://127.0.0.1:${execPort}`,
}, "gamestudio");
assert.ok(await waitReady(`http://127.0.0.1:${gsPort}`, "/"), "GameStudio 接入服务应就绪");
log("GameStudio 接入服务就绪");
const GS = `http://127.0.0.1:${gsPort}`;

// ---- ① 业务入口发起（真实模型）----
const input = { gameType: "休闲解压", theme: "深海珍珠收集", gameplay: "潜入深海收集珍珠，氧气耗尽前返回水面兑换装备", platform: "Web" };
const [s1, r1] = await api(GS, "POST", "/api/game-design/runs", input);
assert.equal(s1, 201, `发起应 201，实际:${s1} ${JSON.stringify(r1)}`);
assert.ok(r1.runId, "应返回 runId");
assert.equal(r1.duplicate, false);
log("已发起 runId =", r1.runId);

// ---- ② 重复提交幂等（同参数 → 同 requestId → 不重复创建）----
const [s2, r2] = await api(GS, "POST", "/api/game-design/runs", input);
assert.equal(s2, 200);
assert.equal(r2.duplicate, true, "重复提交应 duplicate");
assert.equal(r2.runId, r1.runId, "重复提交应返回同一 runId");
log("重复提交幂等 OK");

// ---- ③ 轮询状态与实时节点事件（真实模型执行）----
let detail = null;
let events = [];
const deadline = Date.now() + 240000;
while (Date.now() < deadline) {
	const [, body] = await api(GS, "GET", `/api/game-design/runs/${r1.runId}`);
	detail = body.detail;
	events = body.events;
	if (body.terminal) break;
	await sleep(3000);
}
assert.ok(detail, "应能查询详情");
log("终态 =", detail.status, "| 事件数 =", events.length);
assert.equal(detail.status, "completed", `run 应 completed，实际:${detail.status} error:${detail.error}`);
assert.ok(events.some((e) => e.type === "node.completed"), `应含节点完成事件，实际:${JSON.stringify(events.map((e) => e.type))}`);

// ---- ④ 产物交付：GDD.md 真实内容（实例隔离目录内按文件名定位）----
const [, arts] = await api(GS, "GET", `/api/game-design/runs/${r1.runId}/artifacts`);
const gddInfo = arts.artifacts.find((a) => a.path.endsWith("GDD.md"));
assert.ok(gddInfo && gddInfo.size > 500, `应产出 GDD.md（>500B），实际:${JSON.stringify(arts.artifacts)}`);
const [, doc] = await api(GS, "GET", `/api/game-design/runs/${r1.runId}/artifacts?path=${encodeURIComponent(gddInfo.path)}`);
assert.ok(doc.content && doc.content.length > 500, `GDD 应有实质内容（${doc.content?.length ?? 0} 字）`);
assert.ok(/游戏需求文档|核心玩法/.test(doc.content), "GDD 应含需求文档结构");
log("GDD.md 交付 OK（" + doc.content.length + " 字），开头：", doc.content.slice(0, 60).replace(/\n/g, " "));

// ---- ⑤ 导入 GameLibrary 文档资产库 ----
const [s5, ex] = await api(GS, "POST", `/api/game-design/runs/${r1.runId}/export`);
assert.equal(s5, 201, `导出应 201，实际:${s5} ${JSON.stringify(ex)}`);
const savedContent = await readFile(ex.saved, "utf8");
assert.ok(savedContent.length > 500 && savedContent === doc.content, "资产库文件应与产物一致");
log("已导入文档资产库：", ex.saved);

// ---- ⑥ 取消任务（第二个 run，运行中取消）----
const [s6, r6] = await api(GS, "POST", "/api/game-design/runs", { ...input, theme: "熔岩矿洞探险" });
assert.equal(s6, 201, `第二个任务应可启动（单活动约束已解除），实际:${s6} ${JSON.stringify(r6)}`);
// 等研究节点进入执行后取消（真实模型执行中）
await sleep(4000);
const [s7, c7] = await api(GS, "POST", `/api/game-design/runs/${r6.runId}/cancel`);
log("取消响应:", s7, JSON.stringify(c7));
assert.ok(s7 === 200 || s7 === 409, "取消应正常应答（200 确认或 409 已终态）");
let final = null;
for (let i = 0; i < 60; i++) {
	const [, body] = await api(GS, "GET", `/api/game-design/runs/${r6.runId}`);
	final = body.detail?.status;
	if (final && final !== "running") break;
	await sleep(2000);
}
log("取消后终态 =", final);
assert.ok(final === "cancelled" || final === "completed", `取消后应到终态，实际:${final}`);

// ---- 收尾 ----
for (const s of [gs, exec]) { try { s.child.kill("SIGKILL"); } catch { } }
await sleep(300);
await rm(dir, { recursive: true, force: true }).catch(() => { });
log("T59 通过：GameStudio 页面入口 → 真实模型 Workflow → 事件/产物/幂等/取消/资产库导入 全链闭环");
log("业务产物（已保留）：", ex.saved);
process.exit(0);
