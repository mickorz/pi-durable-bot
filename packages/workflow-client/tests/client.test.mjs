// I5 SDK 验收：真实 HTTP 服务（faux）+ workflow-client 全能力闭环。
// 覆盖：listWorkflows/start（含网络重试复用 requestId 语义）/listRuns/getRun/
// getEvents/watchEvents/listArtifacts/readArtifact/cancel/waitForCompletion（含超时/中止）。
// 先构建：npm run build（根目录 node_modules/.bin/tsc -p packages/workflow-client/tsconfig.json）
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
const { join } = path;
import { spawn } from "node:child_process";
import { WorkflowClient, WorkflowApiError, waitForCompletion, watchEvents } from "../dist/index.js";

const dir = await mkdtemp(path.join(tmpdir(), "t-sdk-"));
const ws = path.join(dir, "ws");
const scriptDir = path.join(ws, ".opencode", "workflows");
await mkdir(scriptDir, { recursive: true });
// 挂起脚本：确定性停留 running（waitForCompletion 超时/取消的载体）
await writeFile(path.join(scriptDir, "hang.workflow.js"), [
	'export const meta = { name: "hang", phases: [{ title: "hold" }] }',
	'phase("hold")',
	'await new Promise(() => {})',
	'return {}',
].join("\n"), "utf8");
// 单节点脚本：faux 确定性完成
await writeFile(path.join(scriptDir, "instant.workflow.js"), [
	'export const meta = { name: "instant", phases: [{ title: "a" }] }',
	'phase("a")',
	'const r = await agent("说一句话", { label: "a" })',
	'return { report: r }',
].join("\n"), "utf8");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = 38000 + Math.floor(Math.random() * 1000);
const repoRoot = path.resolve(import.meta.dirname, "../../..");
const child = spawn(process.execPath, ["server.mjs"], {
	cwd: repoRoot,
	env: {
		...process.env, PORT: String(port), DATA_DIR: path.join(dir, "data"), WORKSPACE_ROOT: ws,
		LLM_API: "faux", WORKFLOW_ENABLED: "1", WECHAT_ENABLED: "", DEMO_PASSWORD: "",
	},
	stdio: ["ignore", "pipe", "pipe"],
});

const client = new WorkflowClient({ baseUrl: `http://127.0.0.1:${port}`, projectId: "sdk-test" });

before(async () => {
	for (let i = 0; i < 60; i++) {
		try { if ((await client.listWorkflows()).length >= 2) return; } catch { }
		await sleep(250);
	}
	assert.fail("服务未就绪");
});

after(async () => {
	try { child.kill("SIGKILL"); } catch { }
	await sleep(200);
	await rm(dir, { recursive: true, force: true }).catch(() => { });
});

test("① listWorkflows 返回注册清单", async () => {
	const workflows = await client.listWorkflows();
	const ids = workflows.map((w) => w.id);
	assert.ok(ids.includes("hang.workflow.js") && ids.includes("instant.workflow.js"), `应含两个脚本，实际:${JSON.stringify(ids)}`);
	assert.ok(workflows.every((w) => Number.isInteger(w.size)));
});

test("② start 发起 + 自动携带 projectId + 幂等重放", async () => {
	const run = await client.start({ workflowId: "hang.workflow.js", requestId: "sdk-001", args: { k: 1 } });
	assert.ok(run.runId, "应返回 runId");
	assert.equal(run.status, "running");
	assert.equal(run.duplicate, false);
	globalThis.hangRunId = run.runId;
	// 同 requestId 重放 → duplicate
	const replay = await client.start({ workflowId: "hang.workflow.js", requestId: "sdk-001" });
	assert.equal(replay.duplicate, true);
	assert.equal(replay.runId, run.runId);
});

test("③ getRun/getEvents/watchEvents", async () => {
	const detail = await client.getRun(globalThis.hangRunId);
	// 实例方法等价独立函数
	const viaInstance = await client.waitForCompletion(globalThis.hangRunId, { timeoutMs: 800, intervalMs: 300 }).catch((e) => e);
	assert.equal(detail.projectId, "sdk-test", "应自动携带客户端 projectId");
	assert.equal(detail.status, "running");
	assert.deepEqual(detail.args, { k: 1 });
	const events = await client.getEvents(globalThis.hangRunId);
	assert.ok(events.some((e) => e.type === "run.started"));
	// 增量游标
	const tail = await client.getEvents(globalThis.hangRunId, { after: events[0]?.sequence ?? 0 });
	assert.ok(tail.every((e) => e.sequence > (events[0]?.sequence ?? 0)), "after 游标应过滤旧事件");
	// watchEvents：收到至少 1 条后中止
	const controller = new AbortController();
	const collected = [];
	const watcher = (async () => {
		for await (const event of watchEvents(client, globalThis.hangRunId, { signal: controller.signal })) {
			collected.push(event);
			if (collected.length >= 2) controller.abort();
		}
	})();
	await sleep(300);
	controller.abort();
	await watcher;
	assert.ok(collected.length >= 2, `watchEvents 应收到事件，实际:${collected.length}`);
});

test("④ waitForCompletion 超时语义（停止轮询不等于取消）", async () => {
	await assert.rejects(
		waitForCompletion(client, globalThis.hangRunId, { timeoutMs: 2_000, intervalMs: 500 }),
		(err) => err.name === "WaitForTimeoutError" && err.lastStatus === "running",
	);
	// 任务仍在服务端运行（单活动门禁可证）
	await assert.rejects(client.start({ workflowId: "instant.workflow.js", requestId: "sdk-blocked" }), (err) => err.status === 409);
});

test("⑤ artifacts：预置产物 + 读取 + 越界", async () => {
	const artDir = path.join(ws, "xtemp", "runs", globalThis.hangRunId, "doc");
	await mkdir(artDir, { recursive: true });
	await writeFile(path.join(artDir, "design.md"), "# 需求文档\n游戏设计内容", "utf8");
	const list = await client.listArtifacts(globalThis.hangRunId);
	assert.ok(list.some((a) => a.path === "doc/design.md" && a.size > 0), `应列出 design.md，实际:${JSON.stringify(list)}`);
	const content = await client.readArtifact(globalThis.hangRunId, "doc/design.md");
	assert.ok(content.content.includes("游戏设计内容"));
	await assert.rejects(client.readArtifact(globalThis.hangRunId, "../outside.md"), (err) => err.status === 403);
	await assert.rejects(client.readArtifact(globalThis.hangRunId, "missing.md"), (err) => err.status === 404);
});

test("⑥ cancel 取消 + waitForCompletion 到达终态 + 历史与门禁解除", async () => {
	const cancelResult = await client.cancel(globalThis.hangRunId);
	assert.ok(cancelResult.phase, "应返回取消 phase");
	const final = await waitForCompletion(client, globalThis.hangRunId, { timeoutMs: 30_000, intervalMs: 500 });
	assert.equal(final.status, "cancelled");
	// 终态后再取消 → 409
	await assert.rejects(client.cancel(globalThis.hangRunId), (err) => err instanceof WorkflowApiError && err.isConflict);
	// 门禁解除：启动即时工作流并等完成
	const run2 = await client.start({ workflowId: "instant.workflow.js", requestId: "sdk-002" });
	const done = await waitForCompletion(client, run2.runId, { timeoutMs: 30_000, intervalMs: 500 });
	assert.equal(done.status, "completed");
	assert.ok(done.result, "completed run 应有 result");
	// 历史过滤
	const history = await client.listRuns({ limit: 10 });
	assert.ok(history.length >= 2, "历史应含两次运行");
	assert.ok(history.every((r) => r.projectId === "sdk-test"), "应只含本项目");
});

test("⑧ 网络重试真实生效（评审缺陷：status 0 应重试不直抛）", async () => {
	// mini 服务：前两次 500，之后 201（start 幂等重放安全）
	const retryPort = 39000 + Math.floor(Math.random() * 500);
	const retryServer = spawn(process.execPath, [join(import.meta.dirname, "retry-server.mjs"), String(retryPort)], { stdio: ["ignore", "ignore", "ignore"] });
	try {
		for (let i = 0; i < 40; i++) {
			try {
				const probe = await fetch(`http://127.0.0.1:${retryPort}/`);
				if (probe.status === 500 || probe.status === 201) break;
			} catch { }
			await sleep(250);
		}
		const retryClient = new WorkflowClient({ baseUrl: `http://127.0.0.1:${retryPort}`, projectId: "retry" });
		const r = await retryClient.start({ workflowId: "x.workflow.js", requestId: "retry-001" });
		assert.equal(r.runId, "run-retry-ok", "5xx 两次后应重试成功");
	} finally {
		try { retryServer.kill("SIGKILL"); } catch { }
	}
	// 断网（端口无监听）：三次尝试后抛 status 0，且退避 ≥1s（证明确实重试而非直抛）
	const deadClient = new WorkflowClient({ baseUrl: "http://127.0.0.1:39999", projectId: "retry" });
	const t0 = Date.now();
	await assert.rejects(deadClient.start({ workflowId: "x.workflow.js", requestId: "retry-002" }), (err) => err.status === 0);
	assert.ok(Date.now() - t0 >= 1000, `断网应经历退避重试（实际 ${Date.now() - t0}ms）`);
});
test("⑦ 归属与契约错误映射", async () => {
	await assert.rejects(client.getRun(globalThis.hangRunId, { projectId: "other" }), (err) => err.status === 403, "归属不符应 403");
	await assert.rejects(client.getRun("run-nonexistent"), (err) => err.isNotFound, "未知 run 应 404");
	await assert.rejects(client.start({ workflowId: "hang.js", requestId: "sdk-bad" }), (err) => err.status === 400, "后缀不符应 400");
	await assert.rejects(client.getRun("../evil"), /非法 runId/, "非法 runId 应客户端侧拒绝");
});
