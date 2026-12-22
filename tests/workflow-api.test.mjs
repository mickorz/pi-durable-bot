// I4 Workflow REST API 验收：真实 HTTP 服务（faux 模型，无需 API Key）。
// 覆盖：七接口契约、Basic 鉴权、WORKFLOW_ENABLED 门控、单活动/停止未确认门禁、
// 幂等重放优先于门禁、项目归属严格校验、产物目录隔离与越界拒绝、脚本白名单。
// 挂起脚本（无 agent 节点，vm 内 Promise 挂起）保证 Run 确定性停留 running——取消与门禁断言无时序竞争。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const dir = await mkdtemp(path.join(tmpdir(), "t58-"));
const ws = path.join(dir, "ws");
const scriptDir = path.join(ws, ".opencode", "workflows");
await mkdir(scriptDir, { recursive: true });

// 挂起脚本：vm 内 top-level await 永不 resolve → Run 停留 running（不经模型，确定性）
await writeFile(path.join(scriptDir, "hang.workflow.js"), [
	'export const meta = { name: "hang", description: "挂起（API 测试）", phases: [{ title: "hold" }] }',
	'phase("hold")',
	'await new Promise(() => {})',
	'return {}',
].join("\n"), "utf8");
// 即时脚本：无 agent 节点，立即完成（取消后可再启动的验收载体）
await writeFile(path.join(scriptDir, "instant.workflow.js"), [
	'export const meta = { name: "instant", description: "单节点即完成（API 测试，faux 确定性）", phases: [{ title: "a" }] }',
	'phase("a")',
	'const r = await agent("说一句话", { label: "a" })',
	'return { report: r }',
].join("\n"), "utf8");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const repoRoot = path.resolve(".");

function bootServer(extraEnv) {
	const port = 32000 + Math.floor(Math.random() * 6000);
	const child = spawn(process.execPath, ["server.mjs"], {
		cwd: repoRoot,
		env: {
			...process.env,
			PORT: String(port),
			DATA_DIR: path.join(dir, "data-" + port),
			WORKSPACE_ROOT: ws,
			LLM_API: "faux",
			WECHAT_ENABLED: "",
			DEMO_PASSWORD: "",
			...extraEnv,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let log = "";
	child.stdout.on("data", (d) => { log += d; });
	child.stderr.on("data", (d) => { log += d; });
	return { child, port, base: `http://127.0.0.1:${port}`, log: () => log };
}

async function api(base, method, p, body, headers = {}) {
	const res = await fetch(base + p, {
		method,
		headers: { "content-type": "application/json", ...headers },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
	return { status: res.status, json: await res.json().catch(() => null) };
}

async function waitReady(base, headers) {
	for (let i = 0; i < 60; i++) {
		try { const r = await api(base, "GET", "/api/workflows", undefined, headers); if (r.status === 200) return true; } catch { }
		await sleep(250);
	}
	return false;
}

let main;
before(async () => {
	main = bootServer({ WORKFLOW_ENABLED: "1" });
	assert.ok(await waitReady(main.base, {}), "主服务应就绪");
});

after(async () => {
	for (const s of servers) {
		try { s.child.kill("SIGKILL"); } catch { }
	}
	await sleep(200);
	await rm(dir, { recursive: true, force: true }).catch(() => { });
});

const servers = [];

test("① GET /api/workflows 列出注册工作流", async () => {
	servers.push(main);
	const r = await api(main.base, "GET", "/api/workflows");
	assert.equal(r.status, 200);
	const ids = r.json.workflows.map((w) => w.id);
	assert.ok(ids.includes("hang.workflow.js"), `应含 hang.workflow.js，实际:${JSON.stringify(ids)}`);
	assert.ok(ids.includes("instant.workflow.js"), "应含 instant.workflow.js");
});

test("② POST 启动：参数校验 + 201 契约", async () => {
	assert.equal((await api(main.base, "POST", "/api/workflows/runs", { workflowId: "../etc/passwd" })).status, 400, "越权 workflowId 应 400");
	assert.equal((await api(main.base, "POST", "/api/workflows/runs", { workflowId: "hang.workflow.js", args: "x" })).status, 400, "args 非对象应 400");
	const r = await api(main.base, "POST", "/api/workflows/runs", { projectId: "t58", workflowId: "hang.workflow.js", requestId: "t58-001", args: { k: 1 } });
	assert.equal(r.status, 201, `首次启动应 201，实际:${JSON.stringify(r.json)}`);
	assert.equal(r.json.status, "running");
	assert.equal(r.json.duplicate, false);
	assert.ok(r.json.runId, "应返回 runId");
	main.runId = r.json.runId;
});

test("③ GET 详情：归属严格校验 + 运行中状态", async () => {
	assert.equal((await api(main.base, "GET", `/api/workflows/runs/${main.runId}`)).status, 403, "未声明 projectId 应 403");
	assert.equal((await api(main.base, "GET", `/api/workflows/runs/${main.runId}?projectId=other`)).status, 403, "归属不符应 403");
	assert.equal((await api(main.base, "GET", "/api/workflows/runs/run-nonexistent")).status, 404, "未知 run 应 404");
	const r = await api(main.base, "GET", `/api/workflows/runs/${main.runId}?projectId=t58`);
	assert.equal(r.status, 200);
	assert.equal(r.json.status, "running");
	assert.equal(r.json.workflowId, "hang.workflow.js");
	assert.equal(r.json.projectId, "t58");
	assert.deepEqual(r.json.args, { k: 1 });
	assert.ok(r.json.owner, "应返回 owner 实例");
});

test("④ 幂等重放优先于单活动门禁（同 requestId 返回原 run）", async () => {
	const r = await api(main.base, "POST", "/api/workflows/runs", { projectId: "t58", workflowId: "hang.workflow.js", requestId: "t58-001" });
	assert.equal(r.status, 200, `重放应 200，实际:${r.status}`);
	assert.equal(r.json.duplicate, true);
	assert.equal(r.json.runId, main.runId);
});

test("⑤ 单活动门禁：running 期间新启动 409", async () => {
	const r = await api(main.base, "POST", "/api/workflows/runs", { projectId: "t58", workflowId: "instant.workflow.js", requestId: "t58-blocked" });
	assert.equal(r.status, 409, `应 409，实际:${JSON.stringify(r.json)}`);
	assert.ok(r.json.error.includes("禁止启动新任务"));
});

test("⑥ GET events：节点事件序列", async () => {
	const r = await api(main.base, "GET", `/api/workflows/runs/${main.runId}/events?projectId=t58`);
	assert.equal(r.status, 200);
	assert.ok(Array.isArray(r.json.events) && r.json.events.length >= 1, "应有事件");
	assert.ok(r.json.events.some((e) => e.type === "run.started"), `应含 run.started，实际:${JSON.stringify(r.json.events)}`);
	assert.ok(r.json.events.every((e) => Number.isInteger(e.sequence)), "事件应带 sequence");
});

test("⑦ GET artifacts：产物隔离目录 + 越界拒绝", async () => {
	// 预置产物文件（模拟子 Agent 已落盘）
	const artDir = path.join(ws, "xtemp", "runs", main.runId, "manual");
	await mkdir(artDir, { recursive: true });
	await writeFile(path.join(artDir, "note.md"), "# 产物验收\n正文内容", "utf8");

	const list = await api(main.base, "GET", `/api/workflows/runs/${main.runId}/artifacts?projectId=t58`);
	assert.equal(list.status, 200);
	assert.ok(list.json.artifacts.some((a) => a.path === "manual/note.md" && a.size > 0), `应列出 note.md，实际:${JSON.stringify(list.json)}`);

	const read = await api(main.base, "GET", `/api/workflows/runs/${main.runId}/artifacts?projectId=t58&path=manual/note.md`);
	assert.equal(read.status, 200);
	assert.ok(read.json.content.includes("产物验收"), "应读回产物内容");

	assert.equal((await api(main.base, "GET", `/api/workflows/runs/${main.runId}/artifacts?projectId=t58&path=../outside.md`)).status, 403, "越出 Run 目录应 403");
	assert.equal((await api(main.base, "GET", `/api/workflows/runs/${main.runId}/artifacts?projectId=t58&path=missing.md`)).status, 404, "缺失产物应 404");
});

test("⑧ POST cancel：统一取消传播 + 终态确认 + 门禁解除", async () => {
	const r = await api(main.base, "POST", `/api/workflows/runs/${main.runId}/cancel?projectId=t58`, {});
	assert.equal(r.status, 200, `取消应 200，实际:${JSON.stringify(r.json)}`);
	assert.ok(r.json.phase, "应返回取消 phase");
	// 轮询终态（挂起脚本的 vm promise 由 engine cancel 机制裁决）
	let final = null;
	for (let i = 0; i < 30; i++) {
		const d = await api(main.base, "GET", `/api/workflows/runs/${main.runId}?projectId=t58`);
		if (["cancelled", "failed", "stop_failed", "completed"].includes(d.json?.status)) { final = d.json.status; break; }
		await sleep(1000);
	}
	assert.equal(final, "cancelled", `取消后应到 cancelled 终态，实际:${final}`);

	// 门禁解除：取消确认后可启动即时工作流
	const r2 = await api(main.base, "POST", "/api/workflows/runs", { projectId: "t58", workflowId: "instant.workflow.js", requestId: "t58-002" });
	assert.equal(r2.status, 201, `取消后应允许新启动，实际:${JSON.stringify(r2.json)}`);
	let done = null;
	for (let i = 0; i < 20; i++) {
		const d = await api(main.base, "GET", `/api/workflows/runs/${r2.json.runId}?projectId=t58`);
		if (d.json?.status && d.json.status !== "running") { done = d.json.status; break; }
		await sleep(500);
	}
	assert.equal(done, "completed", `即时工作流应 completed，实际:${done}`);
	main.instantRunId = r2.json.runId;
});

test("⑨ 跨项目幂等隔离与终态取消契约", async () => {
	// I5-P0：同 requestId 不同 projectId → 各自独立（不吞没，新 run）
	const r = await api(main.base, "POST", "/api/workflows/runs", { projectId: "other-project", workflowId: "instant.workflow.js", requestId: "t58-002" });
	assert.equal(r.status, 201, `跨项目同 requestId 应新启动，实际:${JSON.stringify(r.json)}`);
	assert.equal(r.json.duplicate, false);
	assert.notEqual(r.json.runId, main.instantRunId);
	// 等它完成，不阻塞后续历史断言
	for (let i = 0; i < 20; i++) {
		const d = await api(main.base, "GET", `/api/workflows/runs/${r.json.runId}?projectId=other-project`);
		if (d.json?.status && d.json.status !== "running") break;
		await sleep(500);
	}
	// I5-P1：终态 Run 取消 → 409（结构化 phase 映射）
	const c = await api(main.base, "POST", `/api/workflows/runs/${main.instantRunId}/cancel?projectId=t58`, {});
	assert.equal(c.status, 409, `终态取消应 409，实际:${c.status}`);
	// I5-P1：非 .workflow.js 后缀拒接（与列表白名单一致）
	assert.equal((await api(main.base, "POST", "/api/workflows/runs", { projectId: "t58", workflowId: "hang.js" })).status, 400, "后缀不符应 400");
});

test("⑩ GET 运行历史：projectId 过滤 + 倒序", async () => {
	const r = await api(main.base, "GET", "/api/workflows/runs?projectId=t58");
	assert.equal(r.status, 200);
	const ids = r.json.runs.map((x) => x.runId);
	assert.ok(ids.includes(main.runId) && ids.includes(main.instantRunId), "历史应含两次运行");
	assert.ok(r.json.runs.every((x) => x.projectId === "t58"), "过滤后应只含本项目");
	assert.ok(ids.indexOf(main.instantRunId) < ids.indexOf(main.runId), "应按创建时间倒序");
	const other = await api(main.base, "GET", "/api/workflows/runs?projectId=other");
	assert.equal(other.json.runs.length, 0, "其他项目应查不到");
});

test("⑪ 鉴权与门控：Basic 口令 + WORKFLOW_ENABLED 关闭", async () => {
	// Basic 口令服务
	const authServer = bootServer({ WORKFLOW_ENABLED: "1", DEMO_PASSWORD: "pw123" });
	servers.push(authServer);
	assert.ok(await waitReady(authServer.base, { authorization: "Basic " + Buffer.from("demo:pw123").toString("base64") }), "口令服务应就绪");
	const noAuth = await api(authServer.base, "GET", "/api/workflows");
	assert.equal(noAuth.status, 401, "无口令应 401");
	const withAuth = await api(authServer.base, "GET", "/api/workflows", undefined, { authorization: "Basic " + Buffer.from("demo:pw123").toString("base64") });
	assert.equal(withAuth.status, 200, "带口令应 200");

	// WORKFLOW_ENABLED 关闭（默认）：503
	const offServer = bootServer({ WORKFLOW_ENABLED: "" });
	servers.push(offServer);
	for (let i = 0; i < 60; i++) {
		try { const r = await api(offServer.base, "GET", "/api/workflows"); if (r.status === 503) { assert.ok(r.json.error.includes("未启用")); return; } } catch { }
		await sleep(250);
	}
	assert.fail("WORKFLOW_ENABLED 关闭时应返回 503");
});
