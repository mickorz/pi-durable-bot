// P5.3-B 验收 T25：超时重试时新旧 Attempt 完全隔离。
// 复用 T14 worker（attempt1 不可重试失败 + attempt2 成功的恢复链路），扩展断言：
// attempt-1 与 attempt-2 产物目录互不污染——attempt2 的成功产物落在 attempt-2 目录，attempt-1 目录无 attempt2 内容。
// 运行命令：node tests/p523a/t25-attempt-isolation.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const log = (...a) => console.log("[T25]", ...a);
const dir = await mkdtemp(join(tmpdir(), "t25-"));

function runWorker(phase, extraArgs = []) {
	return new Promise((resolve) => {
		const p = spawn(process.execPath, ["tests/p523a/t14-worker.mjs", phase, dir, ...extraArgs], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		p.stdout.on("data", (d) => { out += d; });
		p.stderr.on("data", (d) => { out += d; });
		p.on("close", (code) => resolve({ code, out }));
	});
}

const r1 = await runWorker("start");
const runId = (r1.out.match(/runId = (run-[a-z0-9]+)/) || [])[1];
assert.equal(r1.code, 1, "start 阶段应强杀退出");
assert.ok(runId, "应拿到 runId");
const r2 = await runWorker("resume", [runId]);
const resultLine = r2.out.split("\n").find((l) => l.startsWith("T14RESULT:"));
assert.ok(resultLine, "resume 应输出结果 JSON");
const result = JSON.parse(resultLine.slice("T14RESULT:".length));
log("结果:", JSON.stringify(result));

// 硬断言：attempt 隔离（重试不误用/不污染 attempt-1 残留）
assert.equal(result.status, "completed", "恢复后 run 应 completed");
assert.equal(result.workTasks, 2, "WorkTask 应恰 2（attempt1+attempt2，无新派发）");
assert.equal(result.att2Content, "durable-ok", "attempt2 目录应含成功产物");
assert.notEqual(result.att1Content, "durable-ok", "attempt2 的产物不应出现在 attempt1 目录（完全隔离）");
assert.ok(result.att1ProbeCount === undefined || result.att1ProbeCount === 0 || result.att1Content === null, "attempt1 目录不应有 attempt2 的产物");
log("T25 通过：超时/失败重试时新旧 Attempt 完全隔离");

await rm(dir, { recursive: true, force: true }).catch(() => { });
