// P5.2.3-C4 场景4 父编排：重试期间强杀恢复。
// 断言：attempt1 失败（failed）+ attempt2 恢复完成（completed），WorkTask 恰 2 个（恢复不产生新派发），产物真实写入。
// 运行命令：node tests/p523a/t14-retry-crash-recovery.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const log = (...a) => console.log("[T14]", ...a);
const dir = await mkdtemp(join(tmpdir(), "t14-"));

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
assert.equal(r1.code, 1, "start 阶段应强杀退出（exit 1），stdout=" + r1.out.slice(0, 300));
assert.ok(runId, "应拿到 runId");
log("start 阶段强杀完成（attempt1 已失败 + attempt2 ToolCall 执行中），runId =", runId);

const r2 = await runWorker("resume", [runId]);
const resultLine = r2.out.split("\n").find((l) => l.startsWith("T14RESULT:"));
assert.ok(resultLine, "resume 阶段应输出结果 JSON，stdout=" + r2.out.slice(0, 500) + " stderr尾部见 worker.log");
const result = JSON.parse(resultLine.slice("T14RESULT:".length));
log("resume 结果:", JSON.stringify(result));

// 硬断言（验收要求检查实际 WorkTask 数量、派发记录、产物来源）
assert.equal(result.status, "completed", "重试恢复后 run 应 completed");
assert.equal(result.workTasks, 2, "WorkTask 应恰 2 个（attempt1 failed + attempt2 completed，恢复不产生新派发）");
assert.deepEqual(result.outcomes, ["failed", "completed"], "attempt1 应 failed、attempt2 应 completed");
assert.equal(result.probe, "durable-ok", "产物应由 attempt2 的恢复流程真实写入");
log("T14 通过：重试期间强杀恢复——attempt 生命周期正确、无重复派发、产物来自恢复流程");

await rm(dir, { recursive: true, force: true }).catch(() => { });
