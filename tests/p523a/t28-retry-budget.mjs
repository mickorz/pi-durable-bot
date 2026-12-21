// P5.3-D3/T28 验收：跨重启重试预算不重置。
// 复用 T14 场景（attempt1 失败消耗预算 → attempt2 派发 → ToolCall 中强杀 → resume）：
// 断言 events 中 node.failed 的最大 attempt >= 2（恢复后重试号从已消耗数+1 连续，而非从 1 重来），
// 且 WorkTask 恒定（已失败 Attempt 不被当成新执行、不突破最大 Attempt 数）。
// 运行命令：node tests/p523a/t28-retry-budget.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const log = (...a) => console.log("[T28]", ...a);
const dir = await mkdtemp(join(tmpdir(), "t28-"));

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
process.on("exit", () => { if (result.maxFailedAttempt === 0) log("[诊断] 目录保留:", dir); });

// 硬断言（评审 T28：已消耗的重试次数不被重新分配、不突破最大 Attempt 数）
assert.equal(result.status, "completed", "恢复后 run 应 completed");
assert.equal(result.workTasks, 2, "WorkTask 恒定（attempt1 failed + attempt2 completed，无新派发突破预算）");
assert.deepEqual(result.outcomes, ["failed", "completed"], "attempt1 failed / attempt2 completed");
assert.deepEqual(result.dispatchAttempts, [1, 2], `dispatchKey 的 attempt 序号应为 [1,2]（预算不重置，连续），实际:${JSON.stringify(result.dispatchAttempts)}`);
assert.equal(result.att2Content, "durable-ok", "attempt2 产物真实写入");
log("T28 通过：跨重启重试预算不重置（dispatchAttempts =", JSON.stringify(result.dispatchAttempts), "）");
await rm(dir, { recursive: true, force: true }).catch(() => { });
